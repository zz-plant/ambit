import type { Migratable } from './migrate.ts';
import type { HumanInterventionRow, SessionLearningRow } from './rows.ts';
// The intervention vocabulary lives in one file: this list was here, again
// under another name in opportunities.ts, and a third time as a subset in the
// promotion suggester.
import {
  DEFAULT_WINDOW_DAYS,
  DECIDED_CAPABILITY_SQL,
  KEEPER_KINDS,
  MIDDLEWARE_KINDS,
} from './vocabulary.ts';

/**
 * Where the human is in the graph — and how much of the work still runs
 * through them.
 *
 * §6 generalised the rule "repeated friction should become infrastructure".
 * This is the report that turns that rule into a number: the human is a node
 * that supplies approvals, applications, and permission decisions, and every
 * one of those is an intervention the graph records. Counted over a window and
 * classified, the recurring ones are the parts of the environment that should
 * learn to do without the human — not the judgement worth keeping, but the
 * undocumented infrastructure that happens to be shaped like a person.
 *
 * The classification is the point. The work ledger records *what* the human
 * contributed — judgment, authority, knowledge, physical action, clerical
 * work, exception handling. Only the middleware kinds (clerical, exception,
 * physical, and authority-as-repeated-gate) are ever flagged reducible.
 * Judgment and knowledge are the reason the human is there; Ambit must not
 * recommend removing the thing it cannot supply.
 *
 * Like the recorder, this reads through the driver-agnostic surface so both
 * the Node engine and the Bun visualizer API can answer it.
 */

interface Intervention {
  kind: string;
  capability: string;
  capability_id: string;
  times: number;
  last_seen: string;
  active_seconds?: number;
  waiting_seconds?: number;
  runs_affected?: number;
}

/** The human actions session_learning records, mapped to what they are. */
const HUMAN_ACTIONS: Record<string, string> = {
  approved: 'approval',
  applied: 'application',
  'blocked:permission': 'permission block',
};

/** Human agency worth keeping. Never reducible, however often it recurs. */

const FIX_FOR: Record<string, string> = {
  approval: 'grant bounded authority for %s rather than approving each time',
  authority: 'grant bounded authority for %s rather than asking again',
  'permission block': 'grant the missing permission for %s once',
  clerical: 'the transfer is mechanical — a capability that does it end to end removes the human',
  exception: 'the case recurs — encode the handling as a capability',
  physical: 'the act recurs — automate or delegate it',
};

/**
 * How often the human intervened, and which interventions are likely reducible.
 *
 *   ambit attention          → the last week
 *   ambit attention 30       → the last 30 days
 *
 * Two sources feed the count. `session_learning` contributes approvals,
 * applications and permission blocks recorded by the governance path. The work
 * ledger contributes human_intervention rows recorded by a runtime adapter,
 * with active and waiting time. Both are counted per (capability, kind), so a
 * capability that demanded the same act three times is one recurring
 * intervention, not three accidents.
 */
function humanDigest(db: Migratable, days?: number | string) {
  const window = days && Number(days) > 0 ? Number(days) : DEFAULT_WINDOW_DAYS;

  const actions = db
    .prepare(
      `SELECT ${DECIDED_CAPABILITY_SQL} AS capability_id, s.action, s.timestamp
       FROM session_learning s
       WHERE s.action IN ('approved', 'applied', 'blocked:permission', 'failed')
         AND s.timestamp >= datetime('now', ?)
       ORDER BY s.timestamp DESC`
    )
    .all<Pick<SessionLearningRow, 'capability_id' | 'action' | 'timestamp'>>(`-${window} days`);

  const interventions = db
    .prepare(
      `SELECT actor_id, kind, capability_id, started_at, active_seconds, waiting_seconds, run_id
       FROM human_intervention
       WHERE started_at >= datetime('now', ?)
       ORDER BY started_at DESC`
    )
    .all<
      Pick<
        HumanInterventionRow,
        | 'actor_id'
        | 'kind'
        | 'capability_id'
        | 'started_at'
        | 'active_seconds'
        | 'waiting_seconds'
        | 'run_id'
      >
    >(`-${window} days`);

  if (actions.length === 0 && interventions.length === 0) {
    return {
      window_days: window,
      interventions: 0,
      note: `No human interventions recorded in the last ${window} days.`,
    };
  }

  const nameOf = new Map(
    db
      .prepare('SELECT id, name FROM capabilities')
      .all()
      .map((c: any) => [c.id, c.name])
  );

  // Count per (capability, kind), summing the ledger's time columns.
  const counts = new Map<string, Intervention>();
  const runsFor = new Map<string, Set<string>>();
  const bump = (capId: string | null, kind: string, at: string) => {
    const key = `${capId || 'human'}|${kind}`;
    if (!counts.has(key)) {
      counts.set(key, {
        kind,
        capability: capId ? nameOf.get(capId) || capId : 'the human',
        capability_id: capId || '',
        times: 0,
        last_seen: at,
      });
    }
    const c = counts.get(key)!;
    c.times++;
    if (at > c.last_seen) c.last_seen = at;
  };
  for (const a of actions) bump(a.capability_id, HUMAN_ACTIONS[a.action] || a.action, a.timestamp);
  for (const i of interventions) {
    const capId = i.capability_id || null;
    bump(capId, i.kind, i.started_at);
    const c = counts.get(`${capId || 'human'}|${i.kind}`)!;
    c.active_seconds = (c.active_seconds || 0) + (i.active_seconds || 0);
    c.waiting_seconds = (c.waiting_seconds || 0) + (i.waiting_seconds || 0);
    if (i.run_id && capId) {
      if (!runsFor.has(capId)) runsFor.set(capId, new Set());
      runsFor.get(capId)!.add(i.run_id);
    }
  }

  const all = [...counts.values()].sort((a, b) => b.times - a.times);
  for (const c of all) {
    if (c.capability_id && runsFor.has(c.capability_id))
      c.runs_affected = runsFor.get(c.capability_id)!.size;
  }

  // Reducible: a middleware kind that recurred — the same human act demanded
  // repeatedly. Judgment and knowledge are keepers no matter the count.
  const reducible = all
    .filter(i => i.times >= 2 && MIDDLEWARE_KINDS.has(i.kind) && !KEEPER_KINDS.has(i.kind))
    .map(i => ({
      ...i,
      suggested_fix: FIX_FOR[i.kind]
        ? FIX_FOR[i.kind].replace('%s', i.capability)
        : 'automate the recurring act',
    }));

  const keepers = all.filter(i => KEEPER_KINDS.has(i.kind));

  // A verification that keeps failing is a broken capability, not a grant.
  const failing = all.filter(i => i.kind === 'failed' && i.times >= 2);

  const total = all.reduce((s, i) => s + i.times, 0);
  const active = all.reduce((s, i) => s + (i.active_seconds || 0), 0);
  const waiting = all.reduce((s, i) => s + (i.waiting_seconds || 0), 0);

  return {
    window_days: window,
    interventions: total,
    active_seconds: active || undefined,
    waiting_seconds: waiting || undefined,
    top: all.slice(0, 8),
    reducible: reducible.length ? reducible : undefined,
    keepers: keepers.length ? keepers : undefined,
    broken: failing.length ? failing : undefined,
    note: reducible.length
      ? 'reducible: the same middleware act demanded repeatedly is a candidate for a bounded grant or automation, not another reminder. Judgment and knowledge are never flagged.'
      : keepers.length
        ? 'keepers: judgment and knowledge supplied by the human — not reducible, however often they recur.'
        : undefined,
  };
}

/** What a draft would cost and buy, from what the proposal already stored. */
function draftSummary(row: any) {
  let steps: any[] = [];
  let simulated: any = {};
  try {
    steps = JSON.parse(row.steps);
  } catch {}
  try {
    simulated = JSON.parse(row.simulated);
  } catch {}
  const seconds = steps.reduce((t: number, s: any) => t + (s.setup_seconds || 0), 0);
  const recurring = steps.map((s: any) => s.recurring_cost).filter(Boolean);
  const unlocks = (simulated.unblocked || []).map((u: any) => u.name);
  return {
    id: row.id,
    goal: row.goal,
    cost: seconds >= 3600 ? `${(seconds / 3600).toFixed(1)}h` : `${Math.round(seconds / 60)}m`,
    recurring: recurring.length ? recurring.join(', ') : undefined,
    privacy: steps.map((s: any) => s.privacy).find(Boolean),
    unlocks: unlocks.length ? unlocks : undefined,
    applicable: steps.length > 0 && steps.every((s: any) => s.inverse),
  };
}

/**
 * Drafts a person has not decided on, with what each would cost and buy.
 *
 * The rate at which an environment grows is the number of proposals multiplied
 * by the odds of a yes, divided by what saying yes costs. Only the last term is
 * easy to change, and most of it is the person having to open a terminal, read
 * a proposal, and reconstruct what it was for. This is that reading, done in
 * advance.
 */
function pendingDrafts(db: Migratable) {
  const rows = db
    .prepare(
      "SELECT id, goal, steps, simulated, created_at FROM proposals WHERE status = 'draft' ORDER BY created_at ASC"
    )
    .all<any>();
  return rows.map(draftSummary);
}

export { humanDigest, pendingDrafts };
