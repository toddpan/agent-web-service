# agent-web-service

The unified project of the `*-web-service` plugin family: exposing agent hosts
(**ZCode / Claude Code / Codex / DSH**) as **one shared HTTP + SSE REST API**. This
repository is the family's monorepo umbrella — contract suite, shared modules and the
plugin packages in one place — plus a unified launcher CLI, `agent-web-service`.

- One route table (101 baseline routes), one response-envelope and shape contract,
  implemented per host;
- Consistency is **verifiable**: the contract suite runs **14 suites / 113 checks**
  against every CLI-type plugin;
- Shared modules (system-prompt store, model-config admin face, oneNat public relay)
  are maintained once here and distributed **byte-identically** into each plugin.

> [中文说明](README.md)

## Packages

| Directory | Host | Version | npm package | Standalone repo | Capability notes |
| --- | --- | --- | --- | --- | --- |
| `packages/zcode-web-service` | ZCode | 0.4.0 | `zcode-web-service` | `toddpan/zcode-web-service` | goal/plan/compact implemented natively over the ZCode protocol; app-registration (APP task index) is ZCode-specific; `PUT /models/default` returns 501; teamMode never supported |
| `packages/claude-code-web-service` | Claude Code | 0.3.0 | `claude-code-web-service` | `toddpan/claude-code-web-service` | True session rename (`/rename`); global default model writable (`config.defaultModel`); stats include real USD cost `costUsd`; goal/teamMode/app-registration unsupported by the host (501 / always false) |
| `packages/codex-web-service` | Codex | 0.1.0 | `codex-web-service` | `toddpan/codex-web-service` | Wraps the OpenAI Codex CLI (`codex app-server`) into the same HTTP + SSE API |
| `packages/pi-web-service` | PI | 0.4.0 | `pi-web-service` | `toddpan/pi-web-service` | Wraps PI (`pi --mode rpc`) into the same HTTP + SSE API; session systemPrompt applies natively via expected-state + child restart; also keeps WorkBuddy node onboarding and the legacy `/onenat/*` line |
| `packages/dsh-web-service` | DSH (DeepSeek Harness) | 0.10.4 | `dsh-web-service` | `toddpan/dsh-webapi` | **Contract baseline plugin** (BSD-3-Clause); ships as a DSH plugin; systemPrompt / teamMode / goal / global default model natively supported |
| `packages/web-service-shared` | — (shared module) | 0.1.0 | (not published) | — | Session-level system-prompt store & routes, `/model-config` admin face, relay-key adapter |
| `packages/onenat-relay` | — (shared module) | 0.1.0 | (not published) | — | oneNat public relay: device-code binding, managed tunnel, admin routes, settings page fragment, terminal CLI |
| `packages/web-service-contract` | — (contract suite) | 0.1.1 | (not published) | — | Contract conformance suite baselined on dsh-web-service@0.10.4 (113 checks) |

The authoritative source for semantic differences is each package README's
"语义差异" (semantic differences) section plus `docs/INTERFACE-CONTRACT.md`; the table
above is a quick reference only.

## Quick start

### One-line online install (recommended)

```bash
# Requires Node >= 18 and npm. Detects local agent CLIs (zcode / claude / codex),
# installs the umbrella plus matching plugin packages globally, registers a
# resident service (macOS launchd / Linux systemd --user) and health-checks.
curl -fsSL "$(npm view agent-web-service dist.tarball)" | tar -xzO package/scripts/install.sh | bash -s --

# Useful variants:
#   pick engines (comma separated)  ... | bash -s -- --engine claude-code
#   all three plugins               ... | bash -s -- --engine all
#   expose to LAN (careful)         ... | bash -s -- --remote
#   preview only                    ... | bash -s -- --dry-run
#   stop & remove services (data kept) ... | bash -s -- --uninstall
```

### Manual install

```bash
# Install the umbrella globally (pulls the three CLI-type plugins as dependencies)
npm i -g agent-web-service

# See which engines are usable on this machine (agent CLI detected, ports, data dirs)
agent-web-service engines

# Start one engine's web service (extra args pass through to its server/service.mjs)
agent-web-service start --engine claude-code --port 3082

# Without --engine, the first engine whose agent CLI is detected is used
agent-web-service start

# Health probe (reads each data dir's config.json port, GET /healthz)
agent-web-service status

# oneNat public relay (interactive device-code login; stdio inherited)
agent-web-service onenat zcode login

# Run the contract suite for every CLI-type plugin (113 checks each)
agent-web-service contract
```

Data dirs and default ports: zcode → `~/.zcode/zcode-web-service` (3081),
claude-code → `~/.claude/claude-code-web-service` (3082),
codex → `~/.codex/codex-web-service` (3083),
pi → `~/.pi/pi-web-service` (3091),
opencode → `~/.opencode/opencode-web-service` (3084),
dsh → managed by the DSH host (plugin form; cannot be `start`-ed here — see
`packages/dsh-web-service/INSTALL.md`).

## How "interface parity" is verified

1. **Contract suite**: `packages/web-service-contract` baselines on
   dsh-web-service@0.10.4 and checks the route table (101 routes), response envelope
   and shape contracts (systemPrompt / teamMode / questions.source / model-config /
   OpenAPI / onenat-relay …) — **14 suites / 113 checks**. Re-run inside any plugin:
   `node test/contract/run.mjs --target .`
2. **Byte-identical shared modules**: `packages/web-service-shared/src` and
   `packages/onenat-relay/src` are distributed into each plugin's `server/shared/` and
   `server/onenat-relay/`; `npm run check` compares byte-by-byte and flags any
   hand-edit of vendored copies.
3. **Contract snapshot drift check**: each plugin's `test/contract/` is a
   self-contained snapshot of the contract package; `npm run check` regenerates it and
   compares file-by-file.

## Repository layout

```text
agent-web-service/
├── bin/agent-web-service.mjs      # Unified launcher CLI (thin shell)
├── lib/engines.mjs                # Engine table (data-driven: host/pkg/port/data dir/CLI detection)
├── scripts/                       # import-plugins / sync-* / check-sync / test-all / contract-all
├── packages/
│   ├── zcode-web-service/         # Imported plugin package (with vendored shared modules & contract snapshot)
│   ├── claude-code-web-service/
│   ├── codex-web-service/         # Codex CLI plugin
│   ├── pi-web-service/            # PI CLI plugin
│   ├── opencode-cli-web-service/  # opencode CLI plugin
│   ├── dsh-web-service/           # Baseline plugin, vendored as-is (BSD-3-Clause, not a workspace member)
│   ├── web-service-shared/        # Host-agnostic shared modules (single source of truth)
│   ├── onenat-relay/              # oneNat relay shared module (single source of truth)
│   └── web-service-contract/      # Contract conformance suite
├── test/                          # Umbrella tests (engine table, CLI, smoke, scripts, contract shape)
├── docs/                          # INTERFACE-CONTRACT / ARCHITECTURE / RELEASING / PROVENANCE
├── README.md / README.en.md / CHANGELOG.md / LICENSE
└── .github/workflows/ci.yml       # Node 20/22/24 matrix (fully offline)
```

## Development

```bash
npm install           # workspace links (zero external dependencies, offline)
npm test              # node --test: root test/ + every workspace package
npm run test:contract # 113 contract checks per imported CLI-type plugin
npm run sync          # re-distribute shared modules & contract snapshots
npm run check         # drift check (shared modules + contract snapshots)
npm run engines       # agent-web-service engines
```

Import/refresh plugin packages from their standalone repos (read-only on the source,
idempotent, updates `docs/PROVENANCE.md`):

```bash
node scripts/import-plugins.mjs zcode-web-service=../zcode-web-service           # worktree mode
node scripts/import-plugins.mjs dsh-web-service=../dsh-webapi --archive          # committed HEAD only
```

**Adding a new host plugin** (say `foo-web-service`): follow the checklist in
`docs/ARCHITECTURE.md` — implement the programmatic entries from contract section 4
(`server/app.mjs`, `test/fake-engine.mjs`, `test/harness.mjs`), `server/onenat-cli.mjs`,
`npm test = node --test`; then register it in the root workspaces/dependencies, the
engine table and this README, and run `npm run sync && npm run check && npm test`
until 113/113.

## Relationship with the plugin packages

The launcher is a **unified entry point only**; it does not replace each plugin's own
installation path — launchd, install.sh, config.json fields, skills directories are
documented in each package's own README (`packages/<pkg>/README.md`). The plugin
packages are still published to npm from their standalone repos; this monorepo is the
unified view and the main venue for further development (see `docs/RELEASING.md`).

## License

Umbrella and the zcode / claude-code / codex plugins: MIT (see LICENSE).
`packages/dsh-web-service`: BSD-3-Clause, its own LICENSE file is preserved in the
package.
