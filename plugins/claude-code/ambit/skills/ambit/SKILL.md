---
name: ambit
description: Use when the user asks which MCP servers or agent tools they have, when a tool or MCP server fails or stops answering, before revoking a credential, when checking what to add for a repo, or before calling an unfamiliar tool. Ambit maps every agent config on this machine into one local SQLite graph and answers from it.
---

# Ambit

Ambit reads the MCP configs of Claude Code (and its plugins), Codex CLI, Cursor, OpenCode, Gemini CLI, Copilot CLI, and 10 other runtimes into one local SQLite graph. It keeps three facts apart: **configured**, **verified**, and **allowed**.

## When the person types /ambit

Run `ambit` with no arguments (or `npx -y ambit-cli` when `ambit` is not installed) and show its readout directly: what it read, what is reached, verified, and failing, and the next step. Keep its numbers and wording. On the first run, state in one sentence what it reads and writes from the section below. Show the readout only when asked.

## Before you run anything, tell the user what it touches

Ambit reads local agent configs and session token logs (Claude Code, Codex, OpenCode, Amp) and writes only its own SQLite file (`~/.local/share/ambit/graph.db`). It changes no agent config without an explicit local approval, and sends nothing on its own (no telemetry). Deleting that file undoes it. This plugin also keeps a local record of which tools each session ran, for how long, and which failed, never their inputs or outputs, in `~/.local/state/ambit/claude-code.jsonl` until the next `ambit` command reads it in; `AMBIT_NO_LEDGER=1` turns that off.

If `ambit` is not on `PATH`, run `npx -y ambit-cli <command>` (Node 22.18+). Do not install it globally without the user's go-ahead.

## Which command answers which question

| The user says, or you notice | Run | Then tell them |
| :--- | :--- | :--- |
| "Which MCP servers do I have?" | `ambit status` | What is reached, verified, and failing, plus the next step. Includes enabled Claude Code plugins |
| A tool fails with an auth error, or a server stopped answering | `ambit verify --mcp <server>`, then `ambit impact <id>` | Whether it answers and what stops with it. A remote server receives one unauthenticated probe, so say so first |
| They fixed something that was failing | `ambit verify --failing` | What passes again |
| About to revoke or rotate a token | `ambit credentials` | Everything that depends on each declared credential |
| "What tools should my agent have for this project?" | `ambit repo` | Stack-matched servers from the repo's dependencies and what is already configured |
| "What should I add next?", or a missing ability keeps blocking work | `ambit next` or `ambit goal "<goal>"` | Ordered prerequisites and setup estimates |
| Repeated permission prompts | `ambit authority` | What runs unattended beside the runtime's own permission rules |

Lead with one command and what it found. Keep its numbers and wording. `--json` after any command prints structured output.

## Over MCP

The plugin registers Ambit's MCP server (`--profile=agent`, 10 planning and verification tools) and reads its briefing at session start.

- Before an unfamiliar tool, call `ambit_can` with the capability: `yes` (act), `ask` (confirm with the user), or `no` (stop; do not retry under another name).
- When something missing blocks you, `ambit_next` or `ambit_plan` says what closes it, and `ambit_propose` drafts the change.
- You can inspect and propose; you can never grant or approve (`ambit approve` and `ambit apply` are local user actions).

## The gate, if they want it

The separate `ambit-gate` plugin puts Ambit's decision in front of every tool call. It can deny what is forbidden and ask about what asks first; it never allows anything Claude Code would otherwise ask about. Suggest it only when a user has set grants and wants them enforced.

## When not to suggest it

Someone with one runtime who only wants to install a single server, or a question about one server's own API.
