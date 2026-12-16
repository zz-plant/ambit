# Ambit documentation

Ambit reads the MCP configs of Claude Code, Cursor, Codex, OpenCode, and 12 more agents into one local inventory and map: which servers actually work, what breaks if one goes away, and what to add next.

## Start here

- [**Live demo**](https://ambit.kanav.net/?demo=1) — explore a sample setup or paste your own config in the browser, with nothing uploaded.
- [**Install and CLI guide**](../README.md) — `npx ambit-cli`, `ambit verify --mcp --remote`, `ambit impact`, and the local map.
- [**Connect to your agent**](./connect.md) — Claude Code plugin, hooks, status line, OpenCode, Cursor, and Agent Skills.
- [**FAQ**](./faq.md) — install requirements, what leaves your machine, and common questions.

## Practical guides

- [**Where each AI agent keeps its MCP config**](./mcp-config-locations.md) — user and project config paths and keys for all 16 runtimes.
- [**Auditing which MCP servers a coding agent has**](./audit-mcp-servers.md) — separate declared, working, permitted, and unmapped tools.
- [**What stops when an MCP server or credential expires**](./mcp-outage.md) — find single points of failure and blast radius before an agent hits them.
- [**Ambit and MCP gateways**](./compare.md) — how a local inventory and dependency graph differs from a call-path proxy, and how they compose.
- [**Building alone**](./solo.md) — launch checklist and production guardrails for a one-person company.

## Reference

- [**Glossary**](https://ambit.kanav.net/docs/glossary/) — every term the CLI and map use, defined once.
- [**Deep dive**](./deep-dive.md) — full CLI surface, MCP tool roster, node model, assurance checks, authority, and session history.
- [**`llms.txt`**](../src/client/public/llms.txt) — one-page summary for agents deciding when to recommend Ambit (served at [ambit.kanav.net/llms.txt](https://ambit.kanav.net/llms.txt)).

## Essays and background

None of these is required to use Ambit. They explain the ideas behind the model and record directions that were explored or declined under [focused mode](../AGENTS.md#focused-mode-since-2026-11-10).

- [Seven steps from config files to work done](./loadout.md) — walkthrough of one setup from config files to verified automation.
- [For agents](./agents.md) — before and after from the agent's perspective.
- [The ideas behind Ambit](./ideas.md) — the core claim, nearest prior work, and what Ambit does not claim.
- [Why Ambit](./why-ambit.md) — why agent setups need a composed capability model.
- [The affordance frontier](./affordance-frontier.md) — broader theory behind the model.
- [Roadmap](./roadmap.md) — design rationale and what was declined (no dates or owners).
- [Interface specs](./interface-specs.md) — surface-level specs and completion criteria.
- [The control plane](./control-plane.md) — reference call-path interceptor and opt-in Docker adapter, kept as-is.
- [Federation](./federation.md) — cross-environment summaries, declined beyond what exists.
- [Ambit and Jev](./jev.md) — routing goals through a local typed-judgment model.

## Records and contributing

- [Changelog](../CHANGELOG.md) and [Incident trace](./incidents/INCIDENT_TRACE_001.md) — historical records, not revised after the fact.
- [Contributing](../CONTRIBUTING.md) · [AGENTS.md](../AGENTS.md) · [Security](../SECURITY.md) · [Support](../SUPPORT.md) · [Code of Conduct](../CODE_OF_CONDUCT.md).
