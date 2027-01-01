# Agent-in-Box

Local-first AI workspace. The host Router delegates persistent tasks to Workers running inside VMs or on SSH hosts.

## Where changes belong

- `apps/desktop` is the Electron shell; `apps/web` is the React UI. `services/control-plane` (NestJS) owns scheduling, leases, approvals, persistence and the Model Broker.
- `services/vm-supervisor` and `services/guest-agent` are Go entry points; implementations live under `internal/`. Keep host QEMU/QMP management separate from guest execution.
- Use `@agent-in-box/*` package exports across workspaces. Start with `packages/domain` for domain types, `packages/protocol` for wire contracts and `packages/agent-runtime` for Pi integration. For RPC changes, check both endpoints and compatibility with already-installed runtimes.

## Execution and security

- Router tools are structured operations, not host shell, filesystem or VM input access. Preserve per-target serialization, leases, approvals and completion evidence checks.
- SSH is a peer execution target, not a tool on a local VM. Run Worker Pi on the remote host; skip the local VM Supervisor. Project `guestWorkspacePath` overrides target `defaultWorkspacePath`; keep tool roots and working directories aligned.
- By default, keep provider keys on the host and issue scoped, short-lived Broker tokens. SSH direct mode requires explicit opt-in. Redact credentials from logs and diagnostics. Preserve support for private HTTP model gateways.
- Keep first-time model, VM and SSH setup usable without technical knowledge. Edit and save URL, key and models together per provider; prefer discovered models over hardcoded examples. Check layout with the real web styles and reset loaded.

## Development and verification

Run from the repository root with Node >=22.19, pnpm 11.22.0 and Go >=1.26. Install with `pnpm install --frozen-lockfile`. Use `pnpm dev` for web + control plane or `pnpm dev:desktop` for Electron.

- Build shared packages with `pnpm build:packages` before focused tests in a fresh checkout or after shared changes. Example: `pnpm --filter @agent-in-box/web test src/api-stream.test.ts`.
- Go: `go test ./internal/guestagent/...` for a focused run; `go test -race ./...` on Linux/WSL for race checks. `pnpm test:workspace` excludes Go; `pnpm test` includes it.
- Before a PR, run the CI checks in order: `pnpm build && pnpm check:bundle && pnpm format:check && pnpm lint && pnpm typecheck && pnpm typecheck:test && pnpm test:workspace`.
- Leave live VM, SSH and model gateway verification to the user. Do not hand-edit release versions or `CHANGELOG.md`; release-please manages them.

## Read before sensitive changes

See `docs/02-technical-design.md` for architecture, `docs/06-storage-guide.md` for persistence, `docs/07-privacy.md` for data handling, `docs/08-onboarding-and-plugin-platform.md` for plugin permissions and `docs/09-release-acceptance-and-upgrade.md` for protocol migrations and release checks.
