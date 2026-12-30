import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import ipaddrModule from "ipaddr.js";
import { normalizeSshHost } from "@agent-in-box/domain";
import { PersistenceError } from "../persistence/errors";
import type { SshCoreOptions } from "./tokens";

interface IpAddress {
  kind(): "ipv4" | "ipv6";
  range(): string;
  isIPv4MappedAddress?(): boolean;
  toIPv4Address?(): IpAddress;
  match(other: IpAddress, prefix: number): boolean;
}

interface IpAddrModule {
  isValid(value: string): boolean;
  parse(value: string): IpAddress;
  parseCIDR(value: string): [IpAddress, number];
}

const ipaddr = ipaddrModule as unknown as IpAddrModule;

// User-configured SSH endpoints commonly live on LAN/private/Tailscale networks or
// loopback. Those are allowed, while link-local metadata (169.254.169.254 / fe80::),
// multicast, unspecified and reserved ranges are always refused.
const BLOCKED = [
  "0.0.0.0/8",
  "169.254.0.0/16",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "100::/64",
  "2001:db8::/32",
  "fe80::/10",
  "ff00::/8",
].map((cidr) => ipaddr.parseCIDR(cidr));

const EXTRA_ALLOWED_V4 = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "127.0.0.0/8",
].map((cidr) => ipaddr.parseCIDR(cidr));
const EXTRA_ALLOWED_V6 = ["fc00::/7", "::1/128"].map((cidr) => ipaddr.parseCIDR(cidr));

function normalizeIp(value: string): IpAddress | null {
  if (!ipaddr.isValid(value)) return null;
  let parsed = ipaddr.parse(value);
  if (parsed.kind() === "ipv6" && parsed.isIPv4MappedAddress?.()) {
    parsed = parsed.toIPv4Address!();
  }
  return parsed;
}

export function isAllowedSshDestinationAddress(address: string): boolean {
  const parsed = normalizeIp(address);
  if (!parsed) return false;
  for (const [network, prefix] of BLOCKED) {
    if (parsed.kind() === network.kind() && parsed.match(network, prefix)) return false;
  }
  if (parsed.kind() === "ipv4") {
    return (
      parsed.range() === "unicast" ||
      EXTRA_ALLOWED_V4.some(([network, prefix]) => parsed.match(network, prefix))
    );
  }
  return (
    parsed.range() === "unicast" ||
    EXTRA_ALLOWED_V6.some(([network, prefix]) => parsed.match(network, prefix))
  );
}

function normalizeResolved(value: string): ResolvedSshAddress | null {
  const parsed = normalizeIp(value);
  if (!parsed) return null;
  const address = parsed.toString();
  if (!net.isIP(address)) return null;
  return { address, family: net.isIP(address) === 4 ? 4 : 6 };
}

export interface ResolvedSshAddress {
  address: string;
  family: 4 | 6;
}

/**
 * Resolve and validate every candidate address, then connect only to these pinned
 * numeric IPs. Host key trust is still keyed by the configured hostname and port.
 */
export async function resolveSshTargetAddresses(
  rawHost: string,
  options: SshCoreOptions = {},
): Promise<ResolvedSshAddress[]> {
  let host: string;
  try {
    host = normalizeSshHost(rawHost);
  } catch (error) {
    throw new PersistenceError(
      "validation_failed",
      error instanceof Error ? error.message : "SSH 主机地址无效",
    );
  }
  const literalFamily = net.isIP(host);
  let rawCandidates: string[];
  if (literalFamily !== 0) {
    rawCandidates = [host];
  } else {
    try {
      const results = options.lookup
        ? await options.lookup(host, { all: true, verbatim: true })
        : await dnsLookup(host, { all: true, verbatim: true });
      if (!Array.isArray(results) || results.length === 0) throw new Error("empty dns answer");
      rawCandidates = results.map((entry) => entry.address);
    } catch {
      throw new PersistenceError("unavailable", `无法解析 SSH 主机地址：${host}`);
    }
  }
  const out: ResolvedSshAddress[] = [];
  const seen = new Set<string>();
  for (const candidate of rawCandidates) {
    const normalized = normalizeResolved(candidate);
    if (!normalized || !isAllowedSshDestinationAddress(normalized.address)) {
      throw new PersistenceError(
        "validation_failed",
        `SSH 目标解析到不允许的地址（禁止链路本地/metadata/组播/保留地址）：${candidate}`,
      );
    }
    if (!seen.has(normalized.address)) {
      seen.add(normalized.address);
      out.push(normalized);
    }
  }
  return out;
}
