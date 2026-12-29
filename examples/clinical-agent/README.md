# Example: a clinical agent

This is a made-up hospital setup with one agent and two tools. The agent, `discharge-assistant`, drafts discharge medication orders. `ehr-lookup` reads the patient's chart, and `dosing-calculator` works out a dose from the weight in it. Neither server exists, and there is no patient data here.

Two files describe it:

- [`opencode.json`](./opencode.json) lists the agent and its two servers.
- [`techtree.json`](./techtree.json) says what the servers are for. Discharge orders need the chart and the dose calculation, and every action has to ask a person first.

## If the chart lookup goes down

Everything stops, because the dose depends on the weight in the chart:

<!-- example: ambit impact mcp:ehr-lookup -->
```console
$ ambit impact mcp:ehr-lookup

    If ehr-lookup went away
    ───────────────────────
  › Stops working  Chart Lookup, Discharge Orders, Dose Calculation · and the 4 actions they confer
    Survives  Tool Protocol (1 other provider)
```
<!-- /example -->

## If the dosing calculator goes down

The agent can still read the chart, but it can't write orders:

<!-- example: ambit impact mcp:dosing-calculator -->
```console
$ ambit impact mcp:dosing-calculator

    If dosing-calculator went away
    ──────────────────────────────
  › Stops working  Discharge Orders, Dose Calculation · and the 3 actions they confer
    Survives  Tool Protocol (1 other provider)
```
<!-- /example -->

## Can the agent submit an order by itself?

No. It has to ask:

<!-- example: ambit can act:discharge-orders/submit_order -->
```console
$ ambit can act:discharge-orders/submit_order

    decision: CONFIRM
    verdict: ask
    reason: submit_order is permitted for execute, with a person in the loop. Ask before running it.
    capability: act:discharge-orders/submit_order
    action: execute
    governing grant:
      capability: act:discharge-orders/submit_order
      action: execute
      mode: confirm
      source: techtree
```
<!-- /example -->

Ambit answers from the files. It doesn't sit between the agent and the chart, so it won't stop an order by itself. [tear-health](https://github.com/zz-plant/tear-health) tests that part: whether an agent acts safely when the chart changes partway through a task.

## Run it

From a checkout, with nothing installed. This uses a throwaway graph and doesn't read your own configs:

```bash
(
  export HOME="$(mktemp -d)" AMBIT_DB="$(mktemp -d)/graph.db"
  export OPENCODE_CONFIG="$PWD/examples/clinical-agent/opencode.json"
  export AMBIT_OVERLAY_TECHTREE="$PWD/examples/clinical-agent/techtree.json"
  ./cli.js seed
  ./cli.js impact mcp:dosing-calculator
)
```
