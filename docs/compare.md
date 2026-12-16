# Ambit and MCP gateways

An MCP gateway sits on the path of every tool call and decides whether it goes ahead. Ambit sits beside the agent, reads its configs into one local map, and says what the setup can do, whether it works, and what breaks if a piece goes. The two answer different questions and work together.

## MCP gateways and governance proxies

A gateway sits between an agent and its MCP servers, on the path every tool call takes. Each call passes through it, and depending on the product it can allow the call, refuse it, hold it for a person, and log what happened. [Lunar's MCPX](https://docs.lunar.dev/mcpx) is a gateway in that sense, with scoped permissions and an audit trail. [AgentWard](https://github.com/agentward-ai/agentward) proxies each call and can allow it, block it or hold it for approval, and logs all three. [Obsigno](https://pypi.org/project/obsigno/) proxies calls to allow or deny them and records each decision in a signed ledger; it calls itself an evidence layer, not a general gateway. [Diagrid's Catalyst](https://www.diagrid.io/blog/governing-mcp-access-across-the-enterprise) puts a policy proxy in front of each MCP server.

A gateway answers **may this call go ahead, now?** It sees calls as they happen, so it knows what was attempted.

A third kind, discovery tools, answers which servers exist at all: [Akto](https://www.akto.io/blog/mcp-discovery-tools) finds MCP servers across an organization's networks, cloud and registries.

## The runtime's own permission mode

Before any gateway, the runtime decides. Claude Code's permission rules and modes, auto mode among them, decide what runs without asking, with its sandbox as the boundary for shell commands, and Codex CLI has its approval policy and sandbox. They sit on the call path too, built in, and most sessions run under them with no gateway at all. Ambit does not replace them: `ambit authority` lists Claude Code's rules beside your grants in Ambit and says which holds where they disagree.

## Ambit

Ambit works beside the agent and does not need to be on the call path. It reads the configs of Claude Code (and its plugins), Cursor, Codex CLI, OpenCode, Windsurf, Gemini CLI, Claude Desktop, and nine other runtimes into one local SQLite graph, and answers four practical questions:

- **What is configured across my editors?** Every MCP server, skill, and local model in one inventory, deduplicated across runtimes and mapped onto what the pieces add up to.
- **Does it actually work?** A capability with a declared check is verified or failing, and a failing one is left out of every plan and permission decision until it passes. `ambit verify --mcp --remote` probes each local or remote server directly.
- **What breaks if one piece goes away?** [The blast radius](./mcp-outage.md) of a server, model, or shared credential: what stops, and what survives through another provider.
- **What should I add next?** Ranked by repo dependencies (`ambit repo`), missing prerequisites (`ambit goal`), or recurring blocks (`ambit next`).

Ambit also has an opt-in brake (`ambit gate` for Claude Code, which can only deny or ask, never allow) and a frozen reference [control plane](./control-plane.md), but the core tool is the local inventory, health checks, and dependency map.

## Side by side

| | A gateway | Ambit |
| :--- | :--- | :--- |
| Where it runs | On the path of every tool call | Beside the agent; reads configs and records work |
| What it sees | Calls as they are made | The whole setup, including what was never called |
| Main question | May this call go ahead? | What can this setup do, does it work, and what breaks if a piece goes? |
| Approvals | Per call, as it happens | Per change to the setup, as a signed, reviewable proposal |
| Where data lives | Varies: some run on your machine, others as a hosted or self-hosted service | One local SQLite file; nothing leaves except through a command you typed |

## Using both

They compose. A gateway decides call by call; Ambit says which calls are worth allowing without asking, from evidence that a capability has passed its check and been used without trouble. A person sets the threshold once, and the grant widens when the evidence reaches it and narrows again on one failing check.

To try Ambit, [open the hosted demo](https://ambit.kanav.net/?demo=1), or run `npx ambit-cli` on your machine (`brew install zz-plant/tap/ambit` keeps the command). [Where each AI agent keeps its MCP config](./mcp-config-locations.md) lists what it reads.
