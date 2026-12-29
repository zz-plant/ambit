<div align="center">

# Ambit

**Local-only MCP health, drift, and blast-radius diagnostics across all your coding agents.**

Built for developers juggling multiple runtimes (Claude Code, Cursor, Codex, OpenCode) and a pile of MCP servers. Ambit reads [16 agent configs](#what-it-reads) into one local SQLite graph with zero telemetry and nothing uploaded, so you can see what actually works, what drifted, how much context your tool schemas burn, and what breaks if a server or API key goes down.

[![CI](https://img.shields.io/github/actions/workflow/status/zz-plant/ambit/ci.yml?branch=main&style=flat-square&label=tests)](https://github.com/zz-plant/ambit/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/zz-plant/ambit?style=flat-square&color=7aa2f7)](https://github.com/zz-plant/ambit/releases/latest)
[![Node](https://img.shields.io/badge/node-%3E%3D22.18-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-informational?style=flat-square)](./LICENSE)
[![Glama Score](https://glama.ai/mcp/servers/zz-plant/ambit/badges/score.svg)](https://glama.ai/mcp/servers/zz-plant/ambit)

[**Try the live demo**](https://ambit.kanav.net/?demo=1) · [Get started](#get-started) · [Connect to an agent](#connect-it-to-your-agent) · [FAQ](./docs/faq.md) · [Docs](https://ambit.kanav.net/docs/)

<br>

<img src="docs/assets/capability-graph-demo.gif" alt="Ambit showing one developer setup as a map: Embeddings, a next step, is selected and simulating it rings in blue the two capabilities it would make reachable; then Shell Execution is switched off, what depends on it turns red, and nine working capabilities would stop; a second view colors the tools that interrupt a person most often, and a proposed config change waits for approval" width="920">

<sub>Inspect what each server provides, test what breaks if a dependency fails, and see what one more step opens.</sub>

```bash
npx ambit-cli verify --mcp             # start each local server and check that it answers
npx ambit-cli weigh                    # measure how many context tokens each server burns
npx ambit-cli impact <id>              # trace blast radius for a server or credential
```

Or `brew install zz-plant/tap/ambit && ambit`, or [open the hosted demo](https://ambit.kanav.net/?demo=1) with nothing installed.

`ambit drift` and `ambit verify --remote` are on `main` and come with the release after 0.7.1.

</div>

---

## When you'd reach for it

| Question | Command | What it answers |
| :--- | :--- | :--- |
| Which configured servers actually answer right now? | `ambit verify --mcp` | Live health checks for local MCP servers, and for remote ones with `--remote` (next release), with config paths and unset `${VAR}` hints |
| Where did my configs drift across editors? | `ambit drift` (next release) | Servers enabled in one runtime and off in another, differing args/URLs, `.mcp.json` shadows, and plaintext secrets |
| How much context do my MCP servers burn? | `ambit weigh` | Per-runtime and per-server token cost of tool schemas, flagging servers carried but never called |
| What breaks if this server or API key goes away? | `ambit impact <id>` / `ambit credentials` | Downstream capabilities that stop working, shared-key single points of failure, and key-rotation blast radius |
| Which server can help with a task? | `ambit goal "check accessibility"` | The [capability](./docs/deep-dive.md#tasks-and-their-servers) that fits, which servers provide it or what setup remains |
| What is active in this repo? | `ambit repo` | Stack-matched suggestions plus active global vs. `.mcp.json` scope and shadowed servers |
| What can run without asking, and what happened? | `ambit authority` / `ambit audit --format=md` | Per-action permissions beside Claude Code's rules, plus a local Markdown or redacted (`ambit share --redact`) audit snapshot |

Ambit separates three facts that config files blur: **configured**, **working**, and **allowed**. A server in JSON may fail its check, and a working server may still require confirmation.

---

## What it looks like

### `ambit status`

<!-- example: ambit status -->
```console
$ ambit status

    15 of 56 reached, and 20 of your own · 0 verified · 8 with a single provider
    ────────────────────────────────────────────────────────────────────────
    verified        0
  › unverified     15  11 provable now · 4 with no check
    failing         0
    entries        24  from your config, and 4 built into the runtime
    last check  never

    Provable now  Automated Tests, Browser Automation, Code Intelligence, Continuous Delivery, Data Access, File Editing, Local Runtime, Shell Execution and 3 more

    By domain
      ████░░░░░░ ai-ml     5/13
      ██████░░░░ backend   7/12
      ████░░░░░░ devops    4/11
    …

    Next  ambit verify · turns 11 of the unverified into evidence
```
<!-- /example -->

### `ambit impact`

<!-- example: ambit impact mcp:playwright -->
```console
$ ambit impact mcp:playwright

    If playwright went away
    ───────────────────────
  › Stops working  Automated Tests, Browser Automation, Continuous Delivery, Observability · and the 3 actions they confer
    Survives  Tool Protocol (12 other providers)
```
<!-- /example -->

Both blocks are captured from real engine runs and checked in CI. Every command also supports `--json` for scripts, and two commands exit non-zero for gating:

```bash
ambit verify shell-execution --exit-code  # 1 unless every check that ran passed
ambit can shell-execution --exit-code     # 0 go ahead, 1 ask, 2 stop
```

Run `ambit help` for the first-session commands, `ambit help <command>` for flags, `ambit help <word>` for any term, or `ambit help --all` for the full CLI.

---

## Get started

| Way in | Command / link |
| :--- | :--- |
| **CLI (no install)** | `npx ambit-cli` (Node 22.18+) or `npm install -g ambit-cli` |
| **Homebrew** | `brew install zz-plant/tap/ambit && ambit` (macOS and Linux) |
| **Browser (zero upload)** | [Open the hosted demo](https://ambit.kanav.net/?demo=1), or paste/tick your own MCP config in the tab |
| **From source** | `git clone https://github.com/zz-plant/ambit.git && cd ambit && ./bootstrap.sh web` |
| **Codespaces** | [![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/zz-plant/ambit?quickstart=1) (empty container, no host configs) |

### What it reads

Ambit reads the user-level MCP configs of **OpenCode, Claude Code** (including enabled plugins), **Cursor, Windsurf, Gemini CLI, Claude Desktop, Codex CLI, Cline, Roo Code, Continue, Zed, VS Code, Copilot CLI, Amp, Goose, and Kiro**; project-level MCP files in your current directory (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `.gemini/settings.json`, `opencode.json`, `.amp/settings.json`, `.kiro/settings/mcp.json`, read by server name, kind and enabled status only); skill directories (`~/.agents/skills`, `~/.opencode/skills`, `~/.config/opencode/skills`); and local models on disk for **Ollama** and **LM Studio**. See [Where each AI agent keeps its MCP config](./docs/mcp-config-locations.md) for every path.

It writes only to its own local SQLite file (`~/.local/share/ambit/graph.db` for an installed copy). It modifies no agent config unless you explicitly approve and run `ambit apply`. Deleting that database removes everything Ambit recorded.

> **Windows note:** npm installs cleanly on Windows, though `./bootstrap.sh` does not run there, `ambit weigh` cannot launch `.cmd` wrappers like `npx`, and `sh`-based checks need Git Bash or another `sh` on `PATH`.

---

## Connect it to your agent

Your agents can query the same local graph over MCP or via an Agent Skill:

- **Claude Code plugin:**
  ```bash
  claude plugin marketplace add zz-plant/ambit
  claude plugin install ambit@ambit
  ```
- **Claude Code (MCP only):**
  ```bash
  claude mcp add ambit -- ambit mcp --profile=agent
  ```
- **OpenCode / Cursor:** `ambit connect opencode` or `ambit connect cursor`
- **Any Agent Skills client (Codex, Cursor, Gemini CLI, Copilot):** `npx skills add zz-plant/ambit`

`--profile=agent` exposes the ten planning and verification tools in ~4.4 KB of context. See [the reference](./docs/deep-dive.md#the-full-cli-surface) for Claude Code hooks (`ambit-gate`, `ambit statusline`), OpenCode v1/v2 JSON, Cursor ledger hooks, and `ambit_can`.

---

## The map

`ambit web` serves a local UI on loopback with five views: **Map** (your setup placed on a dependency tree, with outage and unlock simulations), **My Setup** (every discovered server, check strip, toggle, and repo/env scan), **Time & cost** (optional session history), **Audit**, and **Proposals**.

<div align="center">
<img src="docs/assets/screenshot-config.png" alt="The My Setup view: MCP servers, agents, and models read from local config, one row each, with what the engine has proved about them and the capabilities each provides" width="900">
<br><sub>My Setup: every server, agent, and model found on the machine, its check history, and what it provides.</sub>
</div>

<br>

<div align="center">
<a href="https://ambit.kanav.net/?demo=1"><img src="docs/assets/map-closeup.png" alt="Part of the sample setup's map, with three numbered marks. 1: Embeddings, a next step, marked 10 minutes. 2: lines run from it to Local Embeddings and Vector Store. 3: Browser Automation, striped red" width="900"></a>
<br><sub>Part of the map in the live demo: <b>1</b> a step that takes about 10 minutes, <b>2</b> the two things it would open up, <b>3</b> a tool that's set up but failing its check.</sub>
</div>

<br>

<div align="center">
<img src="docs/assets/screenshot-tree.png" alt="The Ambit capability map: tools and skills drawn as connected nodes in themed eras" width="900">
<br><sub>Map: filled nodes are reached, bright rings are one step away, dashed nodes have a missing prerequisite.</sub>
</div>

To share a sanitized snapshot of your map without leaking paths, commands, URLs, or credentials, run `ambit share --redact`.

---

## Configured is not working

Ambit tracks structural configuration (`state`) and live health (`lifecycle`) separately:

- **Reached** means a configured server or tool satisfies a capability and its required prerequisites are met.
- **Verified** means its declared check passed (`ambit verify`). Unverified capabilities stay usable; a failing check marks a capability **broken** and excludes it from plans, goals, and authority checks until it passes again (returning as **recovering** until five consecutive checks pass).
- **Single points of failure** are capabilities with one provider, accounting for shared API credentials that fail together (`ambit credentials`).

Ambit is not an MCP gateway, a package manager, a config syncer, or a quota tracker. It sits beside your agents to tell you what is configured, what works, and what depends on what. See [Ambit and MCP gateways](./docs/compare.md) for how it fits beside gateways and other tools, and the [Glossary](https://ambit.kanav.net/docs/glossary/) for every term it uses.

---

## Security invariants

Because Ambit reads developer toolchains and can apply approved config changes, four invariants are enforced and tested ([`SECURITY.md`](./SECURITY.md)):

1. **Loopback only.** The local API binds `127.0.0.1`.
2. **Origin and Host allowlist.** Cross-origin or foreign-host requests return `403` before routing; write routes require the local API token.
3. **No entry creation over HTTP.** The web UI can toggle existing entries, never create new MCP entries (which carry executable commands).
4. **No unasked egress.** Zero telemetry; nothing opens a network socket unless you run a command that explicitly asks for it ([FAQ: what leaves my machine](./docs/faq.md#does-anything-leave-my-machine)).

---

## Documentation

- [Connect to your agent](./docs/connect.md): Claude Code plugin, hooks, status line, OpenCode, Cursor, Agent Skills.
- [FAQ](./docs/faq.md): install, privacy, empty session reports, and common questions.
- [Where each AI agent keeps its MCP config](./docs/mcp-config-locations.md) · [What breaks if an MCP server goes down](./docs/mcp-outage.md) · [Auditing an agent's MCP servers](./docs/audit-mcp-servers.md) · [Ambit and MCP gateways](./docs/compare.md).
- [Deep dive](./docs/deep-dive.md): full CLI, MCP tool roster, data model, and map reference.
- [Clinical agent example](./examples/clinical-agent/): a made-up hospital setup, and what stops when its chart lookup goes down.
- [All docs](./docs/) · [Security](./SECURITY.md) · [Contributing](./CONTRIBUTING.md) · [Support](./SUPPORT.md) · [`llms.txt`](https://ambit.kanav.net/llms.txt).

---

## Related projects

- **Ambit** (this repository) maps which tools an agent can reach and which it may use without asking.
- **[tear-health](https://github.com/zz-plant/tear-health)** tests what a clinical AI agent does when the chart changes partway through a task.
- **[Ethotechnics](https://github.com/zz-plant/ethotechnics.org)** publishes draft standards for the institution around the agent: [stopping and waiting (STD-01)](https://ethotechnics.org/standards/std-01-temporal-rights), [appeals (STD-02)](https://ethotechnics.org/standards/std-02-contestability-recourse), [delegation records (STD-07)](https://ethotechnics.org/standards/std-07-revisable-delegation-record) and [expiring authority (STD-08)](https://ethotechnics.org/standards/std-08-delegation).

---

## Contributing

Ambit is in [focused mode](./AGENTS.md#focused-mode-since-2026-11-10): it welcomes bug fixes, config-reader fixes when an agent changes its format, and improvements to the core graph, checks, and MCP server, and declines new integrations added for completeness.

If Ambit misread your setup or a model is wrong, open an [issue](https://github.com/zz-plant/ambit/issues/new/choose) (optionally attaching `ambit share --redact`). See [CONTRIBUTING.md](./CONTRIBUTING.md) for local setup and CI checks.

---

## License

[MIT](./LICENSE) © Kanav Jain
