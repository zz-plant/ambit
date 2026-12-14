import { spawnSync } from 'node:child_process';
import type { Db } from '../db.ts';
import { loadTechTree } from '../paths.ts';
import { deriveLifecycles, recentRuns, usable } from './lifecycle.ts';
import { evaluatePromotions } from './promote.ts';
import { attachObject } from '../objects.ts';
import { listTools, toolServers } from '../weight.ts';
import { probeServer, probeTarget, remoteServers } from '../remote-probe.ts';
import type { CapabilityRow } from '../rows.ts';
import {
  CHECK_RUN_SQL,
  CONFIGURED,
  COUNTED_SQL,
  FAILING_SQL,
  REACHED_SQL,
  PROBE_COMMAND,
  RECOVERING,
  RECOVERING_SQL,
  recheckCommand,
} from '../vocabulary.ts';

/**
 * A check declared outside the curated model — §12.5.
 *
 * techtree.json holds the checks for capabilities Ambit ships knowledge of.
 * This holds the ones an agent registered for something it wrote itself. Same
 * runner, same evidence table, same gate: a registered skill whose check fails
 * is broken exactly like a git MCP server whose check fails.
 */
function declaredCheck(db: Db, id: string): { command: string[]; timeout_seconds: number } | null {
  let row: { command: string; timeout_seconds: number } | undefined;
  try {
    row = db
      .prepare('SELECT command, timeout_seconds FROM declared_checks WHERE capability_id = ?')
      .get<{ command: string; timeout_seconds: number }>(id);
  } catch {
    return null; // database predates the table
  }
  if (!row) return null;
  try {
    return { command: JSON.parse(row.command), timeout_seconds: row.timeout_seconds };
  } catch {
    return null;
  }
}

// ─── Verification ─────────────────────────────────────────────────────────────

/**
 * Runs a declared check and records what happened.
 *
 * Detection proves a name exists in a config file. This proves the action can
 * be performed — the difference between `installed` and `working`, and the
 * point at which "capability" means something an agent can rely on.
 *
 * Checks execute. They come from techtree.json in this repository, are
 * read-only by construction, and run only when a person asks: nothing verifies
 * on seed. Treat adding one as you would adding a package script.
 *
 * A check belongs to a node, or to one of its contract actions. A capability
 * that declares a check but no action-level ones verifies itself; a contract
 * action may declare its own — reading a repository is a weaker claim than
 * *having read a particular repository*, and the two should not be conflated.
 */
function verifyCheck(
  db: Db,
  id: string,
  name: string,
  verify: any
): {
  id: string;
  name: string;
  status: string;
  detail?: string;
  /** The check as it was run, so "verified" reads as what was proved and no more. */
  ran?: string;
  ms: number;
} {
  const started = Date.now();
  // `git --version` proves git is installed, and not that a push would
  // succeed. The word "verified" said neither; the command says which.
  const ran = Array.isArray(verify?.command)
    ? (verify.command[0] === 'sh' && verify.command[1] === '-c'
        ? String(verify.command[2] ?? '')
        : verify.command.join(' ')
      ).slice(0, 160)
    : undefined;
  let status: 'verified' | 'failed' | 'unverifiable' = 'unverifiable';
  let detail: string | undefined;

  if (!verify?.command) {
    detail = 'no check declared';
  } else {
    const [cmd, ...args] = verify.command;
    try {
      const out = spawnSync(cmd, args, {
        timeout: (verify.timeout_seconds || 10) * 1000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      // A curated check is written for `sh`. Windows without one has not failed
      // the check, it could not ask, and a failure would drop a working
      // capability from every plan.
      if (process.platform === 'win32' && cmd === 'sh' && (out.error as any)?.code === 'ENOENT') {
        detail = 'this check needs sh on the PATH, which Git Bash provides';
      } else if (out.status === 0) status = 'verified';
      else {
        status = 'failed';
        detail = (out.stderr || out.stdout || `exit ${out.status}`).toString().trim().slice(0, 160);
      }
    } catch (e: any) {
      status = 'failed';
      detail = String(e?.message || e).slice(0, 160);
    }
  }
  const ms = Date.now() - started;

  if (status !== 'unverifiable') {
    // A capability the graph has never seen cannot carry evidence, and the
    // foreign key would reject the row.
    const exists = db.prepare('SELECT 1 AS ok FROM capabilities WHERE id = ?').get(id);
    if (exists) {
      db.prepare(
        "INSERT INTO session_learning (session_id, capability_id, action, outcome_score, notes) VALUES ('verify', ?, ?, ?, ?)"
      ).run(
        id,
        status === 'verified' ? 'passed' : status,
        status === 'verified' ? 1 : 0,
        detail || null
      );
    }
  }
  return { id, name, status, detail, ...(ran ? { ran } : {}), ms };
}

/** Verifies a capability node using its own declared check. */
function verifyCapability(db: Db, nodeId: string, node: any) {
  return verifyCheck(db, `combo:${nodeId}`, node?.name || nodeId, node?.verify);
}

/** Verifies one of a capability's contract actions using its own check. */
function verifyAction(db: Db, node: any, action: any) {
  const id = `act:${node.id}/${action.id ?? action}`;
  return verifyCheck(db, id, String(action.id ?? action).replace(/_/g, ' '), action.verify);
}

/** Verification history for a capability, most recent first. */
function evidenceFor(db: Db, id: string) {
  return db
    .prepare(
      `SELECT action, outcome_score, notes, timestamp FROM session_learning
       WHERE capability_id = ? AND ${CHECK_RUN_SQL}
       ORDER BY timestamp DESC LIMIT 10`
    )
    .all(id);
}

/**
 * The check of everything whose check is failing or recovering, and nothing
 * else.
 *
 * A failing check takes a capability out of every plan until it passes
 * again, and the only way back was to name each one: a broken token took
 * three servers down, and bringing them back meant reading `ambit status` and
 * typing three commands. This runs those checks and only those, so the
 * command to type after fixing something is the same whatever it was. One
 * pass brings a capability back. A recovering one is run again as well,
 * since it is usable already and each pass is evidence toward proven. It
 * still runs only when typed: a check is a command, and nothing re-runs one
 * on its own.
 */
function failingChecks(db: Db) {
  const ids = db
    .prepare(`SELECT id FROM capabilities WHERE ${FAILING_SQL} OR ${RECOVERING_SQL} ORDER BY id`)
    .all<{ id: string }>()
    .map(r => r.id);
  const tree = loadTechTree();
  const nodes = new Map<string, any>((tree?.nodes || []).map((n: any) => [`combo:${n.id}`, n]));
  return ids.flatMap(id => {
    if (id.startsWith('act:')) {
      const [capId, actionName] = id.replace(/^act:/, '').split('/');
      const node = nodes.get(`combo:${capId}`);
      const action = node?.contract?.can?.find((a: any) => (a.id ?? a) === actionName);
      return action?.verify?.command ? [verifyAction(db, node, action)] : [];
    }
    const node = nodes.get(id);
    if (node?.verify?.command) return [verifyCapability(db, node.id, node)];
    const declared = declaredCheck(db, id);
    if (!declared) return [];
    const name = db.prepare('SELECT name FROM capabilities WHERE id = ?').get(id)?.name || id;
    return [verifyCheck(db, id, String(name), declared)];
  });
}

function runVerification(
  db: Db,
  which?: string,
  target?: string,
  options: { failing?: boolean } = {}
) {
  if (options.failing) {
    if (which) {
      return {
        error: `--failing runs every check that is failing, so it takes no capability. ambit verify ${which} runs that one.`,
      };
    }
    const results = failingChecks(db);
    // A device or service the manifest names fails a probe, which this
    // command cannot run. Named with the command that can, so "nothing is
    // failing" is never the answer while one is.
    const probed = db
      .prepare(
        `SELECT id, name FROM capabilities WHERE ${FAILING_SQL} OR ${RECOVERING_SQL} ORDER BY id`
      )
      .all<{ id: string; name: string }>()
      .filter(r => recheckCommand(r.id) === PROBE_COMMAND)
      .map(r => ({ id: r.id, name: r.name, command: PROBE_COMMAND }));
    const notRun = probed.length ? probed : undefined;
    if (!results.length) {
      return {
        checked: 0,
        verified: 0,
        failed: 0,
        results: [],
        not_run: notRun,
        note: notRun
          ? `Nothing failing or recovering has a check this command runs. ${probed.map(p => p.name).join(', ')} answers to a probe of the manifest, and ${PROBE_COMMAND} probes again.`
          : 'Nothing is failing its check or recovering from a failure.',
      };
    }
    return { ...settle(db, results, target), not_run: notRun };
  }
  // A registered skill is not in the curated model, so it is answered before
  // the model is consulted at all — otherwise `ambit verify skill:x` would say
  // no such capability about something the agent just put on the map.
  if (which?.includes(':') && !which.startsWith('combo:') && !which.startsWith('act:')) {
    const declared = declaredCheck(db, which);
    if (declared) {
      const name =
        db.prepare('SELECT name FROM capabilities WHERE id = ?').get(which)?.name || which;
      const r = verifyCheck(db, which, String(name), declared);
      const history = evidenceFor(db, which);
      deriveLifecycles(db);
      const authority = evaluatePromotions(db);
      return {
        checked: 1,
        verified: r.status === 'verified' ? 1 : 0,
        failed: r.status === 'failed' ? 1 : 0,
        results: [
          {
            ...r,
            reliability: history.length
              ? `${history.filter((h: any) => h.action === 'verified' || h.action === 'passed').length}/${history.length}`
              : undefined,
            lifecycle: db.prepare('SELECT lifecycle FROM capabilities WHERE id = ?').get(which)
              ?.lifecycle,
          },
        ],
        authority_changed:
          authority.promoted.length || authority.demoted.length ? authority : undefined,
      };
    }
  }
  if (which && recheckCommand(which) === PROBE_COMMAND) {
    return {
      error: `${which} is checked by probing the URL the infrastructure manifest gives it, which ${PROBE_COMMAND} does.`,
    };
  }
  const tree = loadTechTree();
  if (!tree?.nodes?.length) {
    return { error: 'No capability model to verify against.' };
  }
  // ambit verify act:<capability>/<action> — an action's own check.
  if (which?.startsWith('act:')) {
    const [capId, actionName] = which.replace(/^act:/, '').split('/');
    const node = (tree.nodes || []).find((n: any) => n.id === capId);
    const action = node?.contract?.can?.find((a: any) => (a.id ?? a) === actionName);
    if (!node || !action) return { error: `No action ${which} in the model.` };
    const r = verifyAction(db, node, action);
    const history = evidenceFor(db, r.id);
    const runs = history.length;
    const passes = history.filter(
      (h: any) => h.action === 'verified' || h.action === 'passed'
    ).length;
    deriveLifecycles(db);
    const authority = evaluatePromotions(db);
    (r as any).lifecycle = db
      .prepare('SELECT lifecycle FROM capabilities WHERE id = ?')
      .get(r.id)?.lifecycle;
    return {
      checked: 1,
      verified: r.status === 'verified' ? 1 : 0,
      failed: r.status === 'failed' ? 1 : 0,
      results: [{ ...r, reliability: runs ? `${passes}/${runs}` : undefined }],
      authority_changed:
        authority.promoted.length || authority.demoted.length ? authority : undefined,
    };
  }
  // A named node verifies itself even when it declares no check — the answer
  // "no check declared" is as informative as "passed", and `tt verify <name>`
  // is how you ask. Everything runs every declared node and action check.
  const nodes = (tree.nodes || []).filter((n: any) =>
    which ? n.id === which.replace(/^combo:/, '') : n.verify?.command
  );
  if (which && nodes.length === 0) {
    return { error: `No capability ${which} in the model.` };
  }
  if (nodes.length === 0) {
    return { error: 'No checks declared.' };
  }

  const results = nodes.flatMap((n: any) => {
    const own = n.verify?.command ? [verifyCapability(db, n.id, n)] : [];
    // Contract actions that carry their own check — a capability declaring a
    // check and an action declaring one are different claims about different
    // granularities, and both get run.
    const actions = (n.contract?.can || [])
      .filter((a: any) => a?.verify?.command)
      .map((a: any) => verifyAction(db, n, a));
    // A named node with no check still answers: unverifiable.
    return own.length
      ? [...own, ...actions]
      : actions.length
        ? actions
        : [verifyCapability(db, n.id, n)];
  });

  return settle(db, results, target);
}

/**
 * What a batch of check runs comes to: each one's reliability, the lifecycles
 * and grants that move on the new evidence, and what is now unavailable.
 */
function settle(db: Db, results: any[], target?: string) {
  const withReliability = results.map((r: any) => {
    const history = evidenceFor(db, r.id);
    const runs = history.length;
    const passes = history.filter(
      (h: any) => h.action === 'verified' || h.action === 'passed'
    ).length;
    return {
      ...r,
      reliability: runs ? `${passes}/${runs}` : undefined,
    };
  });

  // A check run against a named object is evidence about that object, not a
  // second claim about the verb in general. Attaching it here rather than
  // threading a parameter through every check keeps the runner unchanged: what
  // changes is what the evidence is understood to be about.
  if (target) {
    for (const r of results) attachObject(db, r.id, target);
  }

  // Evidence just changed, so what it is worth just changed too — and so has
  // what it earns. A threshold a person set in advance takes effect here
  // rather than waiting for someone to run a command named "promote".
  deriveLifecycles(db);
  const authority = evaluatePromotions(db);
  for (const r of withReliability) {
    r.lifecycle = db
      .prepare('SELECT lifecycle FROM capabilities WHERE id = ?')
      .get<Pick<CapabilityRow, 'lifecycle'>>(r.id)?.lifecycle;
  }

  // The gate, stated rather than implied: these now read as unavailable until
  // re-verified. The transition is immediate — no re-seed required — and is
  // why a check is worth declaring in the first place. A capability that was
  // never reached reads as detected or unknown rather than failing, so it is
  // not listed here; there was nothing available to lose.
  const nowUnavailable = withReliability.filter((r: any) => r.lifecycle && !usable(r.lifecycle));
  // Back on one pass, and not yet proven. Said, because a pass after a
  // failure reads as fixed and the evidence is still mixed.
  const nowRecovering = withReliability.filter((r: any) =>
    (RECOVERING as readonly string[]).includes(r.lifecycle)
  );

  return {
    checked: withReliability.length,
    verified: withReliability.filter((r: Record<string, any>) => r.status === 'verified').length,
    failed: withReliability.filter((r: Record<string, any>) => r.status === 'failed').length,
    results: withReliability,
    now_unavailable: nowUnavailable.length
      ? nowUnavailable.map((r: any) => ({ id: r.id, name: r.name, lifecycle: r.lifecycle }))
      : undefined,
    object: target,
    gate: nowUnavailable.length
      ? 'these now read as broken: configured, but their last check failed. They are excluded from plans, simulations and authority until a check passes.'
      : undefined,
    recovering: nowRecovering.length
      ? nowRecovering.map((r: any) => ({ id: r.id, name: r.name, recent: recentRuns(db, r.id) }))
      : undefined,
    // §12.6: what this evidence just earned, or just cost. Reported here
    // because a promotion nobody is told about is indistinguishable from a
    // permission that was always too wide.
    authority_changed:
      authority.promoted.length || authority.demoted.length ? authority : undefined,
  };
}

/**
 * The unproven capabilities that carry a declared check and have never run
 * it: the set one `ambit verify` turns into evidence. Counted over the nodes
 * `graphCounts` counts, so it is a part of the unproven figure and never more.
 */
function checkableNames(db: Db): string[] {
  try {
    const tree = loadTechTree();
    const withCheck = (tree.nodes || [])
      .filter((n: any) => n.verify?.command)
      .map((n: any) => `combo:${n.id}`);
    // Checks an agent registered for something it wrote count as well. This
    // read the curated model only, so a registered skill could never appear as
    // provable however many checks it carried.
    try {
      for (const r of db
        .prepare('SELECT capability_id FROM declared_checks')
        .all<{ capability_id: string }>()) {
        withCheck.push(r.capability_id);
      }
    } catch {
      /* database predates declared_checks */
    }
    if (withCheck.length) {
      const placeholders = withCheck.map(() => '?').join(',');
      return db
        .prepare(
          `SELECT name FROM capabilities WHERE id IN (${placeholders})
         AND ${COUNTED_SQL} AND ${REACHED_SQL} AND lifecycle = '${CONFIGURED}' ORDER BY name`
        )
        .all(...withCheck)
        .map((r: any) => r.name as string);
    }
  } catch {
    /* no curated model, nothing checkable */
  }
  return [];
}

/** Records one MCP server check run, on a node the graph holds. */
function recordServerRun(db: Db, id: string, passed: boolean, detail?: string) {
  const exists = db.prepare('SELECT 1 AS ok FROM capabilities WHERE id = ?').get(id);
  if (!exists) return;
  db.prepare(
    "INSERT INTO session_learning (session_id, capability_id, action, outcome_score, notes) VALUES ('verify', ?, ?, ?, ?)"
  ).run(id, passed ? 'passed' : 'failed', passed ? 1 : 0, detail || null);
}

/**
 * Smoke-tests MCP servers: each local one by starting it and asking
 * `initialize` and `tools/list`, and with `remote`, or named, each remote one
 * by one unsigned request to its URL (`remote-probe.ts`). A remote server
 * that answers and asks for a sign-in has proved nothing either way, so it
 * is reported and no run is recorded. Without `remote`, the remote servers
 * are named as not contacted, since reaching one is a request to a host.
 */
async function verifyMcpServers(
  db: Db,
  which?: string,
  timeoutMs = 15_000,
  options: { remote?: boolean } = {}
): Promise<
  | (ReturnType<typeof settle> & {
      not_contacted?: { name: string; host: string }[];
      note?: string;
    })
  | { error: string }
> {
  const matches = (s: { id: string; name: string }) => !which || s.id === which || s.name === which;
  const local = toolServers().filter(s => !s.remote && s.enabled && s.command && matches(s));
  const remote = remoteServers().filter(matches);
  const probing = Boolean(options.remote || which);
  const hostOf = (url: string) => {
    try {
      return new URL(url).host;
    } catch {
      return url.slice(0, 60);
    }
  };
  const notContacted =
    !probing && remote.length
      ? remote.map(s => ({ name: s.name, host: hostOf(s.url) }))
      : undefined;
  const note = notContacted
    ? `${notContacted.length} remote server${notContacted.length === 1 ? ' was' : 's were'} not contacted. ambit verify --mcp --remote sends each one request, with no sign-in, and records whether it answers.`
    : undefined;

  if (!local.length && !(probing && remote.length)) {
    if (which) return { error: `No enabled MCP server found for ${which}.` };
    return {
      error: notContacted
        ? `No local enabled MCP servers found to verify. ${note}`
        : 'No enabled MCP servers found to verify.',
    };
  }
  const missingEnvVars = (env: Record<string, string>) => {
    const missing: string[] = [];
    for (const val of Object.values(env)) {
      const m = val.match(/\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/);
      if (m && !val.includes(':-') && !process.env[m[1]]) missing.push(m[1]);
    }
    return [...new Set(missing)];
  };

  const localRuns = await Promise.all(
    local.map(async s => {
      const started = Date.now();
      const ans = await listTools(s, timeoutMs);
      const status = ans.ok ? ('verified' as const) : ('failed' as const);
      const unset = !ans.ok ? missingEnvVars(s.env) : [];
      const envHint = unset.length ? ` (unset env: ${unset.join(', ')})` : '';
      const detail = ans.ok
        ? `${ans.listing.tools.length} tool${ans.listing.tools.length === 1 ? '' : 's'} listed`
        : `${ans.reason}${envHint}`;
      const configFiles = [...new Set((s.locations ?? []).map(l => l.path))];
      recordServerRun(db, s.id, ans.ok, detail);
      return {
        id: s.id,
        name: s.name,
        status,
        detail,
        ...(configFiles.length ? { config_files: configFiles } : {}),
        ms: Date.now() - started,
      };
    })
  );
  const locationsByName = new Map(
    toolServers().map(s => [s.name, [...new Set((s.locations ?? []).map(l => l.path))]])
  );
  const remoteRuns = probing
    ? await Promise.all(
        remote.map(async s => {
          const started = Date.now();
          const target = probeTarget(s.url);
          const configFiles = locationsByName.get(s.name) ?? [];
          if ('refused' in target) {
            return {
              id: s.id,
              name: s.name,
              status: 'unverifiable' as const,
              detail: `not contacted: ${target.refused}`,
              ...(configFiles.length ? { config_files: configFiles } : {}),
              ms: 0,
            };
          }
          const { verdict, ran } = await probeServer(target.url, Math.min(timeoutMs, 10_000));
          const detail = `${target.url.host} ${verdict.says}${target.dropped ? ', asked without its query string' : ''}`;
          if (verdict.passes !== null) recordServerRun(db, s.id, verdict.passes, detail);
          const status =
            verdict.passes === true
              ? ('verified' as const)
              : verdict.passes === false
                ? ('failed' as const)
                : ('unverifiable' as const);
          return {
            id: s.id,
            name: s.name,
            status,
            detail,
            ran,
            ...(configFiles.length ? { config_files: configFiles } : {}),
            ms: Date.now() - started,
          };
        })
      )
    : [];
  return {
    ...settle(db, [...localRuns, ...remoteRuns]),
    ...(notContacted ? { not_contacted: notContacted, note } : {}),
  };
}

export { verifyCheck, evidenceFor, runVerification, verifyMcpServers, checkableNames };
