/**
 * What breaks if something goes away.
 *
 * Providers, the credentials they present, blast radius, and the single points
 * of failure a naive count would miss — two providers presenting one key are
 * not redundancy, and that is exactly the case a count calls safe.
 */
import { usable } from '../assurance.ts';
import { discoverSharedCredentialHints } from '../credential-hints.ts';
import type { Db } from '../db.ts';
import { PROVISION_EDGES } from '../ontology.ts';
import { PROVEN_SQL, REACHED_SQL } from '../vocabulary.ts';
import type { CapabilityRow } from '../rows.ts';

/** The columns the fragility reports read off a node. */
type CapNode = Pick<CapabilityRow, 'id' | 'name' | 'state' | 'kind' | 'lifecycle'>;

// ─── Impact Analysis ─────────────────────────────────────────────────────────

/**
 * Who supplies each capability.
 *
 * A capability with three providers survives losing one. Nothing consulted
 * these edges, so every analysis treated each provider as though it were the
 * only one — which inflates loss exactly where there is redundancy, the case
 * you most want to distinguish from a single point of failure.
 */
function providersOf(db: Db): Map<string, string[]> {
  // Selected by kind rather than by matching three English sentences. The
  // prose match was silent when it failed: an adapter writing 'Provided by
  // this server' contributed a provider the redundancy analysis could not see,
  // so a capability with two providers still reported as a single point of
  // failure and its loss still read as critical.
  const rows = db
    .prepare(
      `SELECT from_capability f, to_capability t FROM dependencies
       WHERE kind IN (${PROVISION_EDGES.map(() => '?').join(', ')})`
    )
    .all(...PROVISION_EDGES);
  const map = new Map<string, string[]>();
  for (const r of rows) {
    if (!map.has(r.t)) map.set(r.t, []);
    if (!map.get(r.t)!.includes(r.f)) map.get(r.t)!.push(r.f);
  }
  return map;
}

/**
 * What to reach for: the providers of a capability that are configured and
 * not failing their check, those a check has passed first, with how many
 * there are in all.
 *
 * "Already reached" told an agent the capability exists and not which of its
 * six providers to call. Availability is `usable`, as everywhere (rule 6).
 */
function workingProviders(db: Db, capability: string, limit = 5) {
  const rows = db
    .prepare(
      `SELECT id, lifecycle, ${PROVEN_SQL} AS proven FROM capabilities
       WHERE ${REACHED_SQL} AND id IN (
         SELECT from_capability FROM dependencies
         WHERE to_capability = ? AND kind IN (${PROVISION_EDGES.map(() => '?').join(', ')}))
       ORDER BY proven DESC, id`
    )
    .all<{ id: string; lifecycle: string; proven: number }>(capability, ...PROVISION_EDGES)
    .filter(r => usable(r.lifecycle));
  return { ids: rows.slice(0, limit).map(r => r.id), of: rows.length };
}

/**
 * What each provider authenticates with.
 *
 * Empty for a graph that declares no credentials, which is what keeps every
 * analysis below identical to what it returned before they existed.
 */
function credentialsOf(db: Db): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const r of db
    .prepare("SELECT from_capability f, to_capability t FROM dependencies WHERE kind = 'uses'")
    .all()) {
    if (!map.has(r.f)) map.set(r.f, []);
    if (!map.get(r.f)!.includes(r.t)) map.get(r.f)!.push(r.t);
  }
  return map;
}

/**
 * The credentials every one of these providers depends on.
 *
 * Redundancy assumes providers fail independently, and providers presenting the
 * same token do not: revoking it takes all of them at once. So the question a
 * count of providers cannot answer is whether anything is held *in common* —
 * the intersection, not the union.
 *
 * The intersection rather than any shared credential, because partial sharing
 * is genuinely not a single point of failure. Given providers holding {A},
 * {A,B} and {B}, losing A leaves the third still working and losing B leaves
 * the first — the capability survives either. Only a credential all of them
 * present takes it down alone, and reporting the chained case as fragile would
 * be the same overstatement in the other direction.
 */
function sharedCredentials(providers: string[], credsOf: Map<string, string[]>): string[] {
  if (providers.length === 0) return [];
  return (credsOf.get(providers[0]) || []).filter(c =>
    providers.every(p => (credsOf.get(p) || []).includes(c))
  );
}

type Edge = {
  from_capability: string;
  to_capability: string;
  is_hard_requisite: number;
  kind: string;
};

/**
 * Everything that stops if `capId` goes, however many hops down.
 *
 * The map's outage simulation and this walk one rule, so the panel's count
 * and `ambit impact` agree: a node stops when a required prerequisite stops,
 * or when every one of its providers has. Providing is the one relation where
 * another provider can stand in. A hard requirement has no substitute, and an
 * optional one never stops anything.
 */
function outageCascade(
  edges: Edge[],
  providers: Map<string, string[]>,
  capId: string
): Set<string> {
  const out = new Map<string, Edge[]>();
  for (const e of edges) {
    if (!out.has(e.from_capability)) out.set(e.from_capability, []);
    out.get(e.from_capability)!.push(e);
  }
  const gone = new Set([capId]);
  const queue = [capId];
  while (queue.length) {
    for (const e of out.get(queue.shift()!) || []) {
      if (gone.has(e.to_capability)) continue;
      const stops = (PROVISION_EDGES as string[]).includes(e.kind)
        ? (providers.get(e.to_capability) || [e.from_capability]).every(p => gone.has(p))
        : Boolean(e.is_hard_requisite);
      if (stops) {
        gone.add(e.to_capability);
        queue.push(e.to_capability);
      }
    }
  }
  gone.delete(capId);
  return gone;
}

/**
 * What would actually be lost if this went away.
 *
 * Only the loss of the *last* provider takes a capability down by way of its
 * providers; anything less is a reduction in redundancy, which matters but is
 * not the same claim. A capability that requires this one goes down with it
 * whatever supplies it: Version Control has three providers and still stops
 * without Shell Execution, which this called redundant by counting them.
 */
function analyzeImpact(db: Db, capId: string) {
  const cap = db
    .prepare('SELECT id, name, maturity_score FROM capabilities WHERE id = ?')
    .get(capId);
  if (!cap) {
    // An unknown id used to come back as a well-formed empty report — the same
    // shape a real capability with no dependents produces. A typo therefore
    // read as "nothing depends on this", which is the most dangerous possible
    // wrong answer from a blast-radius command.
    const needle = capId.includes(':') ? capId.slice(capId.indexOf(':') + 1) : capId;
    const near = db
      .prepare(
        `SELECT id FROM capabilities
         WHERE kind != 'action' AND (id LIKE ? OR lower(name) LIKE ?)
         ORDER BY length(id) LIMIT 5`
      )
      .all(`%${needle}%`, `%${needle.toLowerCase()}%`) as { id: string }[];
    return near.length
      ? { error: `No capability "${capId}" in this graph.`, did_you_mean: near.map(r => r.id) }
      : { error: `No capability "${capId}" in this graph.`, hint: 'ambit graph lists every id.' };
  }

  // A credential supplies nothing along an edge: its holders point at it. What
  // it holds up is what revoking it would end, the answer `ambit credentials`
  // gives, so the impact of a key is that answer and not an empty list.
  const kind = db.prepare('SELECT kind FROM capabilities WHERE id = ?').get(capId)?.kind;
  if (kind === 'credential') {
    const { ends, weakens } = revocation(db, capId);
    return {
      capability: cap.name,
      decayed: [
        ...ends.map(name => ({ name, becomes_unavailable: true })),
        ...weakens.map(w => ({
          name: w.name,
          becomes_unavailable: false,
          also_provided_by: w.without,
        })),
      ],
      combos_at_risk: [],
    };
  }

  // Only edges along which this node supplies something. A `uses` edge runs
  // from a consumer to the credential it presents, so a server's own key was
  // reported as something that decays when the server goes.
  const deps = db
    .prepare(
      "SELECT from_capability, to_capability, is_hard_requisite, kind FROM dependencies WHERE COALESCE(kind, '') != 'uses'"
    )
    .all<Edge>();
  const allCaps = db
    .prepare('SELECT id, name, maturity_score, state, kind FROM capabilities')
    .all();
  const capMap = new Map<string, Record<string, any>>(allCaps.map(c => [c.id, c]));
  const providers = providersOf(db);
  const credsOf = credentialsOf(db);

  const remaining = (target: string) => (providers.get(target) || []).filter(p => p !== capId);
  /**
   * Whether what survives this loss is actually independent. Two providers left
   * standing is not resilience if one revocation takes both, and the count on
   * its own cannot say which case you are in.
   */
  const nominal = (others: string[]) => {
    const shared = sharedCredentials(others, credsOf);
    if (others.length < 2 || shared.length === 0) return undefined;
    return capMap.get(shared[0])?.name || shared[0];
  };

  const stops = outageCascade(deps, providers, capId);
  const supplies = (d: Edge) => (PROVISION_EDGES as string[]).includes(d.kind);

  const decayed = deps
    .filter(d => d.from_capability === capId)
    .map(d => {
      const t = capMap.get(d.to_capability);
      const others = supplies(d) ? remaining(d.to_capability) : [];
      return {
        name: t?.name || d.to_capability,
        becomes_unavailable: stops.has(d.to_capability),
        also_provided_by: others.length || undefined,
        but_all_share: nominal(others),
      };
    });

  // Keyed by capability, not by edge. Iterating edges reported the same combo
  // once per prerequisite — "Version Control" four times for one risk.
  const risk = new Map<
    string,
    { name: string; severity: string; also_provided_by?: number; but_all_share?: string }
  >();
  for (const d of deps) {
    if (!d.to_capability.startsWith('combo:')) continue;
    if (d.from_capability !== capId) continue;
    const combo = capMap.get(d.to_capability);
    const others = supplies(d) ? remaining(d.to_capability) : [];
    const sole = stops.has(d.to_capability);
    const shared = nominal(others);
    risk.set(d.to_capability, {
      name: combo?.name || d.to_capability,
      // `nominal` rather than `redundant` where what is left over shares a
      // credential. Saying redundant there is the overstatement this whole
      // change exists to remove — the survivors are not independent, so the
      // count that makes them look safe is the reason they are not.
      severity: sole ? 'critical' : shared ? 'nominal' : others.length ? 'redundant' : 'warning',
      also_provided_by: others.length || undefined,
      but_all_share: shared,
    });
  }

  // The whole cascade, as the map's outage simulation counts it: what works
  // now and would not. An action goes with the capability that confers it, so
  // actions are counted and not listed.
  const reached = [...stops].map(id => capMap.get(id)).filter(c => c && c.state !== 'locked');
  const actions = reached.filter(c => c!.kind === 'action').length;
  const stopped = reached
    .filter(c => c!.kind !== 'action')
    .map(c => c!.name)
    .sort();

  return {
    capability: cap.name,
    decayed,
    combos_at_risk: [...risk.values()],
    stops: stopped.length ? stopped : undefined,
    actions_stopped: actions || undefined,
  };
}

/**
 * Capabilities with exactly one provider — where redundancy is absent rather
 * than merely thin. This is the question `tt bottlenecks` is often asked to
 * answer and does not: it ranks by how much depends on something, which is
 * leverage, not fragility.
 */
function singlePointsOfFailure(db: Db) {
  const providers = providersOf(db);
  const names = new Map(
    db
      .prepare('SELECT id, name, state, kind, lifecycle FROM capabilities')
      .all<CapNode>()
      .map(c => [c.id, c] as const)
  );
  const credsOf = credentialsOf(db);
  const out: any[] = [];
  for (const [target, list] of providers) {
    const t = names.get(target);
    if (!t || t.state === 'locked' || !usable(t.lifecycle)) continue; // not available; nothing to lose
    // An action conferred by a capability has one provider by definition, not
    // by fragility, and listing all of them would bury the real answers. An
    // action a *person* supplies is a different matter — one provider there is
    // exactly the finding, because only that person can do it.
    if (t.kind === 'action' && names.get(list[0])?.kind === 'capability') continue;
    // A runtime contributes every entry read out of its config, so each of
    // them has the runtime as its one provider by construction. Listing them
    // made the report say that most of a machine was one provider from lost,
    // which is true of the runtime and informative about nothing else. The
    // runtime's own loss is what `ambit impact runtime:<name>` answers.
    if (list.length === 1 && names.get(list[0])?.kind === 'runtime') continue;

    if (list.length === 1) {
      out.push({
        capability: t.name,
        id: target,
        sole_provider: names.get(list[0])?.name || list[0],
        provider_id: list[0],
      });
      continue;
    }

    // Several providers, and something they all present. The count says the
    // capability is redundant and it is not: this is the case that would
    // otherwise be excluded from this report by the very fact that makes it
    // fragile.
    const shared = sharedCredentials(list, credsOf);
    for (const cred of shared) {
      out.push({
        capability: t.name,
        id: target,
        providers: list.map(p => names.get(p)?.name || p),
        sole_credential: names.get(cred)?.name || cred,
        credential_id: cred,
      });
    }
  }
  return out.length
    ? out
    : { note: 'Every reached capability has more than one provider, or none are recorded.' };
}

/**
 * What revoking each credential would cost.
 *
 * The inverse of `tt spof`: that asks which capabilities are fragile, this asks
 * which secret they are all hanging from. Rotating a token is a routine act,
 * and the useful thing to know before doing it is which capabilities stop —
 * not which providers, since a provider going down matters only where nothing
 * else supplies what it supplied.
 *
 * `ends` is the strong claim and is deliberately narrow: the credential is
 * presented by *every* provider of that capability, so revoking it leaves
 * nothing. `weakens` is everything else the credential touches, where the
 * capability survives on another provider.
 */
/**
 * What revoking one credential would do: who holds it, the reached capabilities
 * every provider of which presents it (those end), and the ones some provider
 * reaches without it (those weaken). One computation for `ambit credentials`
 * and `ambit impact credential:…`, so the two cannot disagree.
 */
function revocation(
  db: Db,
  credId: string,
  context = {
    providers: providersOf(db),
    credsOf: credentialsOf(db),
    nodes: new Map(
      db
        .prepare('SELECT id, name, state, kind, lifecycle FROM capabilities')
        .all<CapNode>()
        .map(c => [c.id, c] as const)
    ),
  }
) {
  const { providers, credsOf, nodes } = context;
  const holders = [...credsOf.entries()].filter(([, cs]) => cs.includes(credId)).map(([p]) => p);
  const ends: string[] = [];
  const weakens: { name: string; without: number }[] = [];
  for (const [target, list] of providers) {
    const t = nodes.get(target);
    // Availability read the same way `tt spof` reads it, so the two surfaces
    // cannot disagree about what a revocation would cost. A capability whose
    // check is already failing is not something this credential is holding up.
    if (!t || t.state === 'locked' || !usable(t.lifecycle)) continue;
    // Same exclusion `tt spof` makes: an action conferred by a capability
    // goes down with it by definition, and listing both doubles every entry.
    if (t.kind === 'action' && nodes.get(list[0])?.kind === 'capability') continue;
    if (!list.some(p => (credsOf.get(p) || []).includes(credId))) continue;
    if (sharedCredentials(list, credsOf).includes(credId)) ends.push(t.name);
    else {
      const without = list.filter(p => !(credsOf.get(p) || []).includes(credId)).length;
      weakens.push({ name: t.name, without });
    }
  }
  return { holders, ends, weakens };
}

function credentialReport(db: Db) {
  const creds = db
    .prepare(
      "SELECT id, name, description FROM capabilities WHERE kind = 'credential' ORDER BY name"
    )
    .all<Pick<CapabilityRow, 'id' | 'name' | 'description'>>();
  if (creds.length === 0) {
    let hints: ReturnType<typeof discoverSharedCredentialHints> | null = null;
    try {
      hints = discoverSharedCredentialHints();
    } catch {
      hints = null;
    }
    return {
      note: 'No credentials declared. Add a `credentials` block naming which providers share one.',
      ...(hints && hints.shared.length > 0
        ? {
            possible_shared_env_vars: hints.shared,
            suggested_credentials_block: { credentials: hints.suggested_credentials_block },
          }
        : {}),
    };
  }
  const context = {
    providers: providersOf(db),
    credsOf: credentialsOf(db),
    nodes: new Map(
      db
        .prepare('SELECT id, name, state, kind, lifecycle FROM capabilities')
        .all<CapNode>()
        .map(c => [c.id, c] as const)
    ),
  };
  const nameOf = (id: string) => context.nodes.get(id)?.name || id;

  return creds.map(cred => {
    const { holders, ends, weakens } = revocation(db, cred.id, context);
    return {
      credential: cred.name,
      id: cred.id,
      held_by: holders.map(nameOf),
      ends,
      weakens: weakens.map(w => w.name),
      note: ends.length
        ? `Revoking this ends ${ends.length} reached ${ends.length === 1 ? 'capability' : 'capabilities'}.`
        : undefined,
    };
  });
}

export {
  providersOf,
  workingProviders,
  sharedCredentials,
  outageCascade,
  analyzeImpact,
  singlePointsOfFailure,
  credentialReport,
  type Edge,
};
