# agent-web-service

<p align="center">
  <a href="https://github.com/toddpan/agent-web-service/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/toddpan/agent-web-service/ci.yml?branch=main&style=flat-square&label=ci" alt="CI"></a>
  <a href="https://www.npmjs.com/package/agent-web-service"><img src="https://img.shields.io/npm/v/agent-web-service?style=flat-square&label=npm" alt="npm version"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D18-brightgreen?style=flat-square" alt="Node.js >= 18"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="License: MIT"></a>
</p>

Turn the CLI AI agents installed on your machine (**PI / Claude Code / Codex / OpenCode / ZCode**) into **one unified HTTP + SSE Web Service API**.

Two independent capabilities:

1. **Local / LAN Web Service APIs (core feature — works out of the box, no `oneNat` required)**:
   - Installs a single lightweight background service, auto-detects installed agent CLIs, and serves each one behind the same 101-route REST + SSE API (including OpenAI-compatible `/api/v1/chat/completions`, built-in `/api/v1/docs`, and API key management);
   - **Zero accounts, zero cloud dependencies — start calling your local APIs immediately after install.**
2. **Public Internet Mapping (optional · `oneNat`)**:
   - Whenever you want to expose those local APIs to the public internet (or connect them to [CrewMate / WorkBuddy](https://crewmate.yikaihui.com)), run `agent-web-service login` **once per machine**;
   - Uses **1 `oneNat` tunnel** for the entire machine, giving each enabled app its own HTTPS endpoint and isolated API key (linked to admin-maintained shared app templates — zero duplicate apps). Installing a new CLI later only takes `agent-web-service scan` to hot-sync with no re-login.

> [中文说明](README.md) · [Interface Contract](docs/INTERFACE-CONTRACT.md) · [Architecture](docs/ARCHITECTURE.md) · [Changelog](CHANGELOG.md)

---

## Install

Supports **macOS, Linux, and WSL2**. Automatically provisions Node.js >= 18 when missing (no `sudo` required) and starts your local Web Service APIs right away:

```bash
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash
```

Mirror CDN or already have Node.js >= 18:

```bash
# jsDelivr CDN mirror
curl -fsSL https://cdn.jsdelivr.net/npm/agent-web-service@latest/scripts/install.sh | bash

# Direct npm install
npm install -g agent-web-service@latest
agent-web-service setup
```

<details>
<summary>Installer options (select engines, bind oneNat during install, mirror, uninstall)</summary>

```bash
# Enable specific engines (comma-separated)
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --engine claude-code,codex,pi,antigravity

# Install AND bind oneNat for public HTTPS access in one step
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --login

# Preview plan without making changes
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --dry-run

# Stop & remove background services (keeps ~/.agent-web-service data)
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --uninstall
```

</details>

---

## 1. Use Local Web Service APIs Directly (No `oneNat` Needed)

Right after installation, every detected agent CLI is exposed on its local port. The data plane enforces authentication by default, so **grab an API key before your first call** (key plaintext lives in each engine's data directory `api-keys.json`; take the first entry with `status:active`. A fresh install has **no `config.json`** — do not read its `apiKeys` field):

```bash
# 1. Inspect local API URLs and status for all engines
agent-web-service status

# 2. Grab the first usable API key (example: Claude Code; swap the directory for other engines)
KEY=($(python3 -c "import json,os; ks=[k for k in json.load(open(os.path.expanduser('~/.claude/claude-code-web-service/api-keys.json')))['keys'] if k.get('status')=='active' and k.get('plaintext')]; print(ks[0]['plaintext'] if ks else '')"))

# 3. Health check (example: Claude Code on default port 3082)
curl http://127.0.0.1:3082/api/v1/healthz

# 4. Call the OpenAI-compatible chat endpoint with the key (streaming SSE or not)
curl -X POST http://127.0.0.1:3082/api/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"Hello, summarize this directory"}]}'
```

> No key yet, or want to create/rotate one? Open the engine's **API key settings page** (`http://127.0.0.1:<port>/api/v1/settings/api-keys`, loopback only) to create and copy one in a click; key file locations are also listed there and in `agent-web-service status` output.

- **Interactive API Docs**: `http://127.0.0.1:<port>/api/v1/docs` (full 101-route contract + `/api/v1/openapi.json`)
- **API Key Settings**: `http://127.0.0.1:<port>/api/v1/settings/api-keys`
- **Local Control UI**: [`http://127.0.0.1:3079`](http://127.0.0.1:3079)

Everyday local commands:

```bash
agent-web-service status            # List local API URLs, ports, and running status
agent-web-service scan              # Detect & start newly installed agent CLIs (codex / opencode / pi / agy / …)
agent-web-service enable codex      # Enable an engine's Web Service
agent-web-service disable zcode     # Disable an engine's Web Service
agent-web-service start --engine pi # Run a single engine in the foreground
```

### Deployment shape & security boundary (unified Hub)

- `agent-web-service setup` registers exactly **one** background service: macOS launchd `com.agent-web-service.hub`, Linux systemd `agent-web-service.service` (falls back to a nohup process when no user/system systemd is available). The per-engine launchd labels from older docs (e.g. `com.pi.webservice`, `com.codex.webservice`, `com.antigravity.webservice`) **exist only in legacy single-engine deployments**; under the Hub they are absent by design — troubleshoot the Hub first.
- Each engine's `config.json` under its data directory (e.g. `~/.pi/pi-web-service/`) is **lazily created**: the service only reads it at startup and writes it on the first config change (port/remote toggles etc.), so **a fresh install has no such file** — never treat it as guaranteed to exist (in particular, do not read its `apiKeys` field for keys; key plaintext lives in `api-keys.json`).
- Admin-plane security model (per-engine `/api-keys*`, `/settings/api-keys`, `/model-config/*`, `/onenat-relay/*`): **cross-origin requests are always 403**; the admin token is always verified against the `admin-token` file (48-hex, lazily created) in each engine's data directory — wrong token → 401 (`ADMIN_UNAUTHORIZED`), repeated failures → 429 (`RATE_LIMITED`). **For the `pi` and `zcode` engines the admin token is enforced on every request, loopback included** (aligned with the `dsh` security model: the loopback restriction is necessary but not sufficient — other local users/processes, SSRF chains, or reverse-proxy pass-through can still reach loopback); the other engines exempt loopback requests from the token and require `adminRemoteAccess:true` + `X-Admin-Token` for non-loopback access. The `pi` engine is stricter still: its admin plane is **loopback-only** (`adminRemoteAccess` is always ignored, non-loopback → 403). The Hub's own admin API (`127.0.0.1:3079`) is likewise loopback-only.

---

## 2. Optional: Expose APIs to the Public Internet via `oneNat`

Need remote HTTPS access or WorkBuddy / CrewMate integration? Run **one command**:

```bash
# Once per machine — 1 browser approval maps every enabled app onto 1 tunnel
agent-web-service login
```

```text
One machine (1 background Hub + 1 oneNat tunnel)
 ├── :3082  Claude Code  ──▶ https://cc-xxxx.natpass.yikaihui.com/api/v1   ──▶ Shared App: Claude Code
 ├── :3083  Codex        ──▶ https://cdx-xxxx.natpass.yikaihui.com/api/v1  ──▶ Shared App: Codex
 ├── :3091  PI           ──▶ https://pi-xxxx.natpass.yikaihui.com/api/v1   ──▶ Shared App: PI
 ├── :3084  OpenCode     ──▶ https://oc-xxxx.natpass.yikaihui.com/api/v1   ──▶ Shared App: OpenCode
 ├── :3085  Antigravity  ──▶ https://ag-xxxx.natpass.yikaihui.com/api/v1   ──▶ Shared App: Antigravity
 └── :3081  ZCode        ──▶ https://zc-xxxx.natpass.yikaihui.com/api/v1   ──▶ Shared App: ZCode
```

- **Hot-sync without re-login**: `scan` / `enable` / `disable` automatically updates public mappings over the live tunnel;
- **Per-app credential isolation**: each app's managed API key is sealed into its own `Mapping.Auth` on `oneNat`;
- **Unbind anytime**: `agent-web-service logout` revokes public access while keeping all local APIs running.
- *(The DSH plugin keeps its own dedicated tunnel inside the DSH host, reusing the shared DSH template.)*

---

## Supported Apps & Default Ports

| Engine ID | App | Default Local API | Data Directory | npm Package (Version) | Notes |
| --- | --- | --- | --- | --- | --- |
| `claude-code` | **Claude Code** | `http://127.0.0.1:3082/api/v1` | `~/.claude/claude-code-web-service` | `claude-code-web-service` (`0.4.0`) | Wraps `claude` CLI; native session rename, writable default model, USD cost stats |
| `codex` | **Codex** | `http://127.0.0.1:3083/api/v1` | `~/.codex/codex-web-service` | `codex-web-service` (`0.2.0`) | Wraps OpenAI `codex app-server` CLI |
| `pi` | **PI** | `http://127.0.0.1:3091/api/v1` | `~/.pi/pi-web-service` | `pi-web-service` (`0.5.0`) | Wraps `pi --mode rpc`; native session `systemPrompt` |
| `antigravity` | **Antigravity** | `http://127.0.0.1:3085/api/v1` | `~/.antigravity/antigravity-web-service` | `antigravity-web-service` (`0.1.1`) | Wraps the Google **agy** CLI (stream-json headless multi-turn); auto-approves tool permissions by default (config `skipPermissions:false`) |
| `opencode` | **OpenCode** | `http://127.0.0.1:3084/api/v1` | `~/.opencode/opencode-web-service` | `opencode-cli-web-service` (`0.1.1`) | Wraps `opencode serve` (HTTP + SSE); native compact, plan mode, and interrupt |
| `zcode` | **ZCode** | `http://127.0.0.1:3081/api/v1` | `~/.zcode/zcode-web-service` | `zcode-web-service` (`0.5.0`) | Wraps ZCode CLI / macOS App; native goal / plan / compact |
| `dsh` | **DSH** | Host-managed (`3080`) | Host-managed | `dsh-web-service` (`0.11.0`) | **Contract baseline plugin** (BSD-3-Clause); installed inside the DSH host (`packages/dsh-web-service/INSTALL.md`) |

All CLI engines pass the **15-suite / 126-check family contract suite** (`packages/web-service-contract`).
> Counting note: **126** is the number of checks in the shared family contract suite (`packages/web-service-contract`, same table verified per plugin). Each engine plugin's `npm test` total = 126 contract checks + that plugin's own unit tests, so the two numbers measure different things (e.g. pi: `npm test` runs 195 = 126 family contract checks + the plugin's own unit tests; see the counting note in `packages/pi-web-service/README.md`).

---

## Development

```bash
npm install            # Link workspaces (zero external runtime dependencies)
npm test               # Run all tests across root & workspaces
npm run test:contract  # Run 126 family contract checks per CLI plugin (plugin npm test total = 126 contract + own unit tests)
npm run sync           # Sync shared modules & contract snapshots into plugins
npm run check          # Verify zero drift for shared modules & contract snapshots
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for adding new agent engines and [docs/RELEASING.md](docs/RELEASING.md) for the release process.

## License

Umbrella and `zcode` / `claude-code` / `codex` / `pi` / `opencode` / `antigravity` plugins: **MIT** ([LICENSE](LICENSE)).
`packages/dsh-web-service`: **BSD-3-Clause** (original license preserved in package).
