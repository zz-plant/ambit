---
name: ambit
description: Use when the user asks which MCP servers or agent tools they have, when a tool or MCP server fails or stops answering, before revoking a credential, when checking what to add for a repo, or before calling an unfamiliar tool. Ambit maps every agent config on this machine into one local SQLite graph and answers from the command line, with no MCP connection required.
---

# Ambit

Ambit reads the MCP configs of Claude Code (and its plugins), Codex CLI, Cursor, OpenCode, Gemini CLI, Copilot CLI, and 10 other runtimes into one local SQLite graph. It keeps three facts apart: **configured**, **verified**, and **allowed**. This skill uses the `ambit` CLI directly, with no MCP connection needed.

## Before you run anything, tell the user what it touches

Ambit reads local agent configs and session token logs (Claude Code, Codex, OpenCode, Amp) and writes only its own SQLite file (`~/.local/share/ambit/graph.db`). It changes no agent config without an explicit local approval, and sends nothing over the network unless a command asks for it (no telemetry). Deleting that file undoes it.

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

## Checking before an unfamiliar tool

```bash
ambit can "<the tool's name>" --exit-code --record
```

Name the tool as the runtime names it (`Bash(git push origin main)`, `mcp__github__create_issue`, or a capability such as `shell-execution`). Exit `0` means go ahead, `1` means ask the user first, `2` means stop. `--record` logs a refusal as a deficit; do not retry the same call under another name.

Before a multi-step task, `ambit briefing --task="<task>"` lists the capabilities it touches, whether each passed its last check, whether it is allowed, and which providers to use.

## What you can and cannot do

You can inspect the graph and draft a change with `ambit propose <capability>`. You can never grant or approve: `ambit approve` and `ambit apply` are local user actions.

## When not to suggest it

Someone with one runtime who only wants to install a single server, or a question about one server's own API.
