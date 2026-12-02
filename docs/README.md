# Ambit documentation

Ambit reads the MCP configs of Claude Code, Cursor, OpenCode and thirteen more agents into one local map: every server, which ones work, what one more step would open, and what breaks if a piece goes. Run it once to see what you have, and again after any change: a piece whose check has stopped passing shows up as failing.

- **Try it**: [the live demo](https://ambit.kanav.net/?demo=1), a sample setup, with nothing to install.
- **Install it, or connect it to Claude Code or OpenCode**: [Get started](../README.md).
- **See what it reads, and what leaves your machine**: [the FAQ](./faq.md).
- **Audit what your agent already has**: [Auditing an MCP server setup](./audit-mcp-servers.md).
- **Find the single points of failure**: [What breaks if a server goes](./mcp-outage.md).
- **Compare it with a gateway**: [Ambit and MCP gateways](./compare.md).

The claim underneath is that what an agent setup can do is not written in any config file: it is composed, a configured piece may not work, and none of it says what the setup is allowed to do. [Seven steps from config files to work done](./loadout.md) walks one setup through using it, and [The ideas behind Ambit](./ideas.md) is the argument on one page.

## What it reads and answers today

- [Building alone](./solo.md) — for a one-person company: the checklist between you and launch, what an agent may do to production without asking, and how you hear when it breaks.
- [FAQ](./faq.md) — the short answers, each pointing at the longer one.
- [Where each AI agent keeps its MCP config](./mcp-config-locations.md) — the files and keys, user and project, for Claude Code, Claude Desktop, Cursor, Windsurf, Gemini CLI, Codex CLI, OpenCode, Cline, Roo Code, Continue, Zed, VS Code, Copilot CLI, Amp, Goose and Kiro, and which of them Ambit reads.
- [What stops when an MCP server or credential expires](./mcp-outage.md) — single points of failure in an agent setup, and how to find them before an agent does.
- [Auditing which MCP servers a coding agent has](./audit-mcp-servers.md) — what is declared, what works, what may run without asking, and what was used but never declared.
- [Ambit and MCP gateways](./compare.md) — which questions a gateway on the call path answers, which ones Ambit answers, and how the two compose.
- [Glossary](https://ambit.kanav.net/docs/glossary/) — every word the map and the CLI use, defined once, from the same file the app reads.
- [Ambit reference](./deep-dive.md) — the long-form reference: nodes, how a setup reaches further, assurance checks, authority contracts, the session history, delegation records, every MCP tool, and the map in full.
- [llms.txt](../src/client/public/llms.txt) — the project on one page for an agent deciding whether to recommend it, served at [ambit.kanav.net/llms.txt](https://ambit.kanav.net/llms.txt).

## Why it exists

- [Seven steps from config files to work done](./loadout.md) — one person's setup, from an agent supervised call by call to a class of work done without them, with the command for each step.
- [For agents](./agents.md) — the same journey from the agent's side: its sessions before and after Ambit, what it and the person each do as the ambit widens, and how to suggest it honestly.
- [The ideas behind Ambit](./ideas.md) — the claim, what is new in it, its nearest prior work, and what it does not claim.

## Background and design notes

None of these is needed to use Ambit. They are the reasoning behind it, and the record of directions that were designed and some that were declined. Ambit is in [focused mode](../AGENTS.md#focused-mode-since-2026-11-10), so read them as history and argument, not as a list of what comes next.

- [Why Ambit](./why-ambit.md) — the argument for building it: what one agent stack looked like, why what it can do is composed, and why growing that reach needs governing.
- [The affordance frontier](./affordance-frontier.md) — the theory under that argument, tested against robotics and brain-computer interfaces, with candidate applications in shared work, institutional access and economic agency.
- [Roadmap](./roadmap.md) — design rationale, section by section: what each part decided, what it still lacks, and which parts are declined. Nothing in it has a date or an owner.
- [Interface specs](./interface-specs.md) — changes to the surfaces, each with its data, completion criteria and what has shipped.
- [The control plane](./control-plane.md) — the interceptor that runs a step only if the graph says it may, and its opt-in Docker adapter, kept as it is.
- [Federation](./federation.md) — signed summaries across environments, declined beyond what exists.
- [Ambit and Jev](./jev.md) — how TypeSafe's Jev and its local clones sit on the map, how a goal routes through one, and where its probabilities stop.

## What changed, and what was said at the time

- [Changelog](../CHANGELOG.md) — what changed per release, and why.
- [Incident trace](./incidents/INCIDENT_TRACE_001.md) — one blocked execution traced end to end, with the terminal recording of it.

Both record what was said when it was written, so neither is revised afterwards.

## Changing it

Workflow and the checks CI runs: [CONTRIBUTING](../CONTRIBUTING.md). The invariants a change must not break: [AGENTS](../AGENTS.md). Reporting a vulnerability: [SECURITY](../SECURITY.md). Every other question: [SUPPORT](../SUPPORT.md). How to behave while doing it: [Code of Conduct](../CODE_OF_CONDUCT.md).
