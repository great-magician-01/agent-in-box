import net from "node:net";
import { Inject, Injectable, Logger, Optional, type OnModuleDestroy } from "@nestjs/common";
import type { Channel, Client } from "ssh2";
import { listenOnFetchSafePort } from "../http/fetch-safe-port";
import { PersistenceError } from "../persistence/errors";
import { SSH_OPTIONS, type SshCoreOptions } from "./tokens";

export interface OpenTunnelInput {
  controlClient: Client;
  remoteWorkerPort: number;
  preferredLocalWorkerPort?: number | null;
  preferredModelPort?: number | null;
  preferredWorkspacePort?: number | null;
  modelLocalPort: number;
  workspaceLocalPort: number;
  onUnexpectedClose?: () => void;
}

export interface OpenTunnelResult {
  localWorkerPort: number;
  remoteModelPort: number;
  remoteWorkspacePort: number;
  close(): Promise<void>;
}

interface TunnelSession {
  server: net.Server;
  sockets: Set<net.Socket>;
  channels: Set<Channel>;
  reverseLocals: Set<net.Socket>;
  boundPorts: Map<number, number>;
  close: () => Promise<void>;
}

@Injectable()
export class SshTunnelService implements OnModuleDestroy {
  private readonly logger = new Logger(SshTunnelService.name);
  private readonly sessions = new Map<string, TunnelSession>();

  constructor(@Optional() @Inject(SSH_OPTIONS) _options: SshCoreOptions = {}) {
    void _options;
  }

  onModuleDestroy(): void {
    for (const targetId of Array.from(this.sessions.keys())) {
      void this.close(targetId);
    }
  }

  async close(targetId: string): Promise<void> {
    const session = this.sessions.get(targetId);
    if (!session) return;
    this.sessions.delete(targetId);
    await session.close();
  }

  async open(targetId: string, input: OpenTunnelInput): Promise<OpenTunnelResult> {
    await this.close(targetId);
    const { controlClient } = input;
    const sockets = new Set<net.Socket>();
    const channels = new Set<Channel>();
    const reverseLocals = new Set<net.Socket>();
    const boundPorts = new Map<number, number>();
    let closed = false;

    const destroyAll = (): void => {
      for (const s of sockets) s.destroy();
      sockets.clear();
      for (const c of channels) c.destroy();
      channels.clear();
      for (const s of reverseLocals) s.destroy();
      reverseLocals.clear();
    };

    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => sockets.delete(socket));
      if (closed) {
        socket.destroy();
        return;
      }
      controlClient.forwardOut(
        "127.0.0.1",
        0,
        "127.0.0.1",
        input.remoteWorkerPort,
        (err, channel) => {
          if (err || !channel || closed) {
            socket.destroy();
            return;
          }
          channels.add(channel);
          channel.on("close", () => {
            channels.delete(channel);
            socket.destroy();
          });
          channel.on("error", () => socket.destroy());
          socket.on("close", () => {
            try {
              channel.close();
            } catch {
              // ignore
            }
          });
          socket.pipe(channel);
          channel.pipe(socket);
        },
      );
    });
    server.on("error", (error) => {
      this.logger.warn(`SSH 本地转发监听器错误 (${targetId}): ${error.message}`);
    });

    const listenOnce = (port: number): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => reject(err);
        server.once("error", onError);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", onError);
          resolve();
        });
      });

    const listenEphemeral = (): Promise<number> =>
      listenOnFetchSafePort(server, {
        host: "127.0.0.1",
        onBlocked: () => {
          for (const s of sockets) s.destroy();
          sockets.clear();
        },
      });

    try {
      if (input.preferredLocalWorkerPort) {
        try {
          await listenOnce(input.preferredLocalWorkerPort);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
          await listenEphemeral();
        }
      } else {
        await listenEphemeral();
      }
    } catch (error) {
      destroyAll();
      server.close();
      throw new PersistenceError(
        "unavailable",
        `无法在宿主回环监听本地转发端口：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      controlClient.off("tcp connection", onTcpConnection);
      destroyAll();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // Force server close even when half-open sockets linger.
        setTimeout(resolve, 1_000).unref?.();
      });
      for (const port of boundPorts.keys()) {
        try {
          controlClient.unforwardIn("127.0.0.1", port, () => undefined);
        } catch {
          // already disconnected
        }
      }
      try {
        controlClient.end();
      } catch {
        // already closed
      }
    };

    const onTcpConnection = (
      details: { destPort?: number },
      accept: (() => Channel) | undefined,
      reject: () => void,
    ): void => {
      const destPort = details.destPort ?? 0;
      const localPort = boundPorts.get(destPort);
      if (!localPort || !accept || closed) {
        reject();
        return;
      }
      const channel = accept();
      const local = net.connect(localPort, "127.0.0.1");
      channels.add(channel);
      reverseLocals.add(local);
      const cleanup = (): void => {
        channels.delete(channel);
        reverseLocals.delete(local);
        channel.destroy();
        local.destroy();
      };
      channel.on("close", cleanup);
      channel.on("error", cleanup);
      local.on("close", cleanup);
      local.on("error", cleanup);
      local.on("connect", () => {
        channel.pipe(local);
        local.pipe(channel);
      });
    };

    controlClient.on("tcp connection", onTcpConnection);

    const bindReverse = (preferred: number | null | undefined): Promise<number> =>
      new Promise<number>((resolve, reject) => {
        const attempt = (port: number, isRetry: boolean): void => {
          controlClient.forwardIn("127.0.0.1", port, (err, boundPort) => {
            if (!err && boundPort) {
              resolve(boundPort);
              return;
            }
            if (!isRetry) {
              attempt(0, true);
              return;
            }
            reject(err ?? new Error("远端 sshd 拒绝反向端口转发"));
          });
        };
        attempt(preferred ?? 0, preferred === undefined || preferred === null);
      });

    try {
      const [remoteModelPort, remoteWorkspacePort] = await Promise.all([
        bindReverse(input.preferredModelPort),
        bindReverse(input.preferredWorkspacePort),
      ]);
      boundPorts.set(remoteModelPort, input.modelLocalPort);
      boundPorts.set(remoteWorkspacePort, input.workspaceLocalPort);

      const addr = server.address();
      const localWorkerPort =
        typeof addr === "object" && addr ? addr.port : (input.preferredLocalWorkerPort ?? 0);
      const session: TunnelSession = {
        server,
        sockets,
        channels,
        reverseLocals,
        boundPorts,
        close,
      };
      this.sessions.set(targetId, session);
      controlClient.once("close", () => {
        const wasOpen = !closed;
        void close().then(() => {
          if (wasOpen) input.onUnexpectedClose?.();
        });
      });
      return {
        localWorkerPort,
        remoteModelPort,
        remoteWorkspacePort,
        close,
      };
    } catch (error) {
      await close();
      throw new PersistenceError(
        "unavailable",
        `建立 SSH 反向隧道失败（请确认远端 sshd 允许回环 TCP 转发 AllowTcpForwarding / PermitListen）：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
