# agent-web-service

<p align="center">
  <a href="https://github.com/toddpan/agent-web-service/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/toddpan/agent-web-service/ci.yml?branch=main&style=flat-square&label=ci" alt="CI"></a>
  <a href="https://www.npmjs.com/package/agent-web-service"><img src="https://img.shields.io/npm/v/agent-web-service?style=flat-square&label=npm" alt="npm version"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D18-brightgreen?style=flat-square" alt="Node.js >= 18"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="License: MIT"></a>
</p>

Expose every CLI AI agent on your machine (**PI / Claude Code / Codex / OpenCode / ZCode**) through **one unified HTTP + SSE REST API**, managed by **1 background Hub service, 1 `oneNat` login, and 1 tunnel with per-app HTTPS mappings** — ready for [WorkBuddy / CrewMate](https://crewmate.yikaihui.com) out of the box.

- **One-line install**: automatically provisions Node.js >= 18 if missing (no `sudo` required), detects installed agent CLIs, and registers **a single** background service (`launchd` on macOS / `systemd --user` on Linux);
- **One-time binding**: run `agent-web-service login` **once per machine** — occupies **1 `oneNat` tunnel** where each enabled agent gets its own HTTPS port mapping, isolated API key, and links to the admin-maintained shared app template (zero duplicate apps);
- **Zero-relogin expansion**: install a new CLI later (e.g. `codex`, `opencode`, `pi`) and run `agent-web-service scan` to hot-sync it onto your live tunnel;
- **Verifiable parity**: all engines implement the same 101-route baseline contract, validated by **14 suites / 113 automated checks**.

> [中文说明](README.md) · [Interface Contract](docs/INTERFACE-CONTRACT.md) · [Architecture](docs/ARCHITECTURE.md) · [Changelog](CHANGELOG.md)

---

## Install

Supports **macOS, Linux, and WSL2**. Provisions Node.js >= 18 when needed, installs `agent-web-service`, starts the unified Hub service, and guides you through one-click `oneNat` binding:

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
<summary>Installer options (select engines, non-interactive, custom mirror, uninstall)</summary>

```bash
# Enable specific engines (comma-separated)
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --engine claude-code,codex,pi

# Custom oneNat server & node name
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --server https://natpass.yikaihui.com --name MyMac

# Non-interactive install (skip oneNat login prompt)
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --skip-login

# Preview plan without making changes
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --dry-run

# Stop & remove background services (keeps ~/.agent-web-service data)
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --uninstall
```

</details>

---

## Quick start

On a fresh install, the installer prompts you to bind `oneNat` immediately. You can also run these commands anytime:

```bash
# 1. Bind this machine to oneNat (once per machine — 1 browser click)
agent-web-service login

# 2. Check tunnel health, local ports, and public HTTPS API URLs for all apps
agent-web-service status

# 3. Installed another CLI later? Detect & hot-sync onto the existing tunnel (no relogin)
agent-web-service scan
```

Day-to-day commands:

```bash
agent-web-service enable codex      # Enable an app and hot-sync to oneNat
agent-web-service disable zcode     # Disable an app and remove its mapping
agent-web-service logout            # Unbind the tunnel and revoke managed keys
agent-web-service engines           # Inspect all family engines & detected CLIs
```

A lightweight local Control UI is also available at [`http://127.0.0.1:3079`](http://127.0.0.1:3079) for one-click binding, toggling apps, scanning newly installed CLIs, and copying public API endpoints.

---

## How it fits together

```text
One machine (1x agent-web-service setup + 1x agent-web-service login)
 └── agent-web-service Hub (1 background daemon, 1 oneNat tunnel)
      ├── :3082  Claude Code  ──▶ https://cc-xxxx.natpass.yikaihui.com/api/v1   ──▶ Shared App: Claude Code
      ├── :3083  Codex        ──▶ https://cdx-xxxx.natpass.yikaihui.com/api/v1  ──▶ Shared App: Codex
      ├── :3091  PI           ──▶ https://pi-xxxx.natpass.yikaihui.com/api/v1   ──▶ Shared App: PI
      ├── :3084  OpenCode     ──▶ https://oc-xxxx.natpass.yikaihui.com/api/v1   ──▶ Shared App: OpenCode
      └── :3081  ZCode        ──▶ https://zc-xxxx.natpass.yikaihui.com/api/v1   ──▶ Shared App: ZCode
                                                                                    │
                                                                                    ▼
                                                  CrewMate / WorkBuddy discovers every Node → App cleanly

(The DSH plugin runs inside the DSH host with its own dedicated tunnel, reusing the shared DSH App template.)
```

- **Unified state dir**: `~/.agent-web-service/` stores the single `config.json`, `relay-seal.key`, `onenat/relay.json`, and `onenat-client` binary.
- **Per-app credential isolation**: each running CLI engine holds its own managed API key sealed into `Mapping.Auth` on `oneNat`; shared app templates are maintained centrally by admins.

---

## Supported apps & packages

| Engine ID | App | Default Port | Data Directory | npm Package (Version) | Notes |
| --- | --- | --- | --- | --- | --- |
| `claude-code` | **Claude Code** | `3082` | `~/.claude/claude-code-web-service` | `claude-code-web-service` (`0.3.0`) | Wraps `claude` CLI; native session rename, writable default model, USD cost stats |
| `codex` | **Codex** | `3083` | `~/.codex/codex-web-service` | `codex-web-service` (`0.1.0`) | Wraps OpenAI `codex app-server` CLI |
| `pi` | **PI** | `3091` | `~/.pi/pi-web-service` | `pi-web-service` (`0.4.0`) | Wraps `pi --mode rpc`; native session `systemPrompt` |
| `opencode` | **OpenCode** | `3084` | `~/.opencode/opencode-web-service` | `opencode-cli-web-service` (`0.1.0`) | Wraps `opencode serve` (HTTP + SSE); native compact, plan mode, and interrupt |
| `zcode` | **ZCode** | `3081` | `~/.zcode/zcode-web-service` | `zcode-web-service` (`0.4.0`) | Wraps ZCode CLI / macOS App; native goal / plan / compact |
| `dsh` | **DSH** | Host-managed | Host-managed | `dsh-web-service` (`0.10.4`) | **Contract baseline plugin** (BSD-3-Clause); installed inside the DSH host with its own tunnel (`packages/dsh-web-service/INSTALL.md`) |

Internal packages (not published separately): `packages/web-service-shared`, `packages/onenat-relay`, `packages/web-service-contract` (14 suites / 113 checks).

---

## Development

```bash
npm install            # Link workspaces (zero external runtime dependencies)
npm test               # Run all tests across root & workspaces
npm run test:contract  # Run 113 contract checks per CLI plugin
npm run sync           # Sync shared modules & contract snapshots into plugins
npm run check          # Verify zero drift for shared modules & contract snapshots
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for adding new agent engines and [docs/RELEASING.md](docs/RELEASING.md) for the release process.

## License

Umbrella and `zcode` / `claude-code` / `codex` / `pi` / `opencode` plugins: **MIT** ([LICENSE](LICENSE)).
`packages/dsh-web-service`: **BSD-3-Clause** (original license preserved in package).
