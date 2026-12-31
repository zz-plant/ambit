import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Db } from './db.ts';
import { FAILING_SQL, REACHED_SQL, graphCounts, reachPhrase } from './vocabulary.ts';
import { singlePointsOfFailure } from './inference.ts';
import { clientConfigs } from './mcp-clients.ts';
import { parseJsonc } from '../shared/opencode.ts';
import { checkableNames } from './assurance.ts';
import { carryById } from './weight.ts';
import { carryByRuntime } from '../shared/carry.ts';
import { resolveDbPath, type SyncedFolderWarning, syncedFolderWarning } from '../shared/db-path.ts';
import {
  type HygieneFinding,
  type PortabilityFinding,
  hygieneFindings,
  portabilityFindings,
} from './drift.ts';
import { type SetupStep, claudePluginEnabled, setupSteps } from './wiring.ts';

export interface DoctorRuntime {
  runtime: string;
  label: string;
  path: string;
  /** Whether an entry here starts Ambit's server, and what it points at is there to start. */
  has_ambit: boolean;
  /** An entry that starts Ambit from a path that is gone: the agent sees a server that never connects. */
  ambit_unreachable?: { entry: string; missing: string };
}

export interface DoctorBloat {
  runtime: string;
  tokens: number;
  servers: number;
  ceiling: number;
}

export interface DoctorReport {
  /** Null until any check has proved or failed something: there is nothing to grade. */
  score: number | null;
  grade: 'A' | 'B' | 'C' | 'D' | 'F' | null;
  summary: string;
  /** "9 of 46 capabilities reached, and 9 of your own", as every surface says it. */
  reach: string;
  capabilities: {
    total: number;
    reached: number;
    proven: number;
    failing: number;
    degraded: { id: string; name: string; domain: string }[];
  };
  spofs: { capability: string; provider: string }[];
  runtimes_detected: DoctorRuntime[];
  bloat?: DoctorBloat[];
  hygiene?: HygieneFinding[];
  portability?: PortabilityFinding[];
  synced_db_warning?: SyncedFolderWarning;
  recommendations: string[];
}

/** Every string an entry starts a process with: its command, as a word or a list, and its args. */
function wordsOf(entry: unknown): string[] {
  if (!entry || typeof entry !== 'object') return [];
  const e = entry as { command?: unknown; args?: unknown };
  return [e.command, e.args].flat().filter((w): w is string => typeof w === 'string');
}

/**
 * The entries that start Ambit's MCP server, under whatever name they were
 * given, and for each the absolute path it names that is no longer there.
 *
 * Only the name `ambit` was looked for. An entry written by hand under another
 * name, pointing at a checkout since moved, read as "not connected" and was
 * answered with `ambit connect`, which adds a second entry and leaves the dead
 * one failing at the start of every session.
 */
function ambitEntries(
  servers: Record<string, unknown> | null | undefined
): { name: string; missing?: string }[] {
  const found: { name: string; missing?: string }[] = [];
  for (const [name, entry] of Object.entries(servers ?? {})) {
    const words = wordsOf(entry);
    const runsMcp = words.includes('mcp');
    const starts =
      name === 'ambit' ||
      (runsMcp && words.some(w => /(^|[\\/])(ambit(-cli)?|cli\.js)$/.test(w))) ||
      (words.includes('--experimental-sqlite') &&
        words.some(w => /src[\\/]mcp[\\/]server\.ts$/.test(w)));
    if (!starts) continue;
    const missing = words.find(w => isAbsolute(w) && !existsSync(w));
    found.push(missing ? { name, missing } : { name });
  }
  return found;
}

/** What a runtime's entries say about Ambit: connected when one can start, and the first that cannot. */
function ambitIn(servers: Record<string, unknown> | null | undefined) {
  const entries = ambitEntries(servers);
  const dead = entries.find(e => e.missing);
  return {
    has_ambit: entries.some(e => !e.missing),
    ...(dead ? { ambit_unreachable: { entry: dead.name, missing: dead.missing as string } } : {}),
  };
}

/** The server tables of a parsed JSON config, in each place a runtime keeps one. */
function serverTables(raw: string): Record<string, unknown> | null {
  try {
    const parsed = parseJsonc(raw);
    return {
      ...parsed?.mcpServers,
      ...parsed?.mcp,
      ...parsed?.mcp?.servers,
      ...parsed?.context_servers,
      ...parsed?.experimental?.modelContextProtocolServers,
    };
  } catch {
    return null;
  }
}

/**
 * Detect installed agent runtimes and check if Ambit is connected.
 *
 * OpenCode and Claude Code have readers of their own; every other runtime is
 * the one discovery reads, through `clientConfigs`, so a runtime added there
 * is detected here too. This kept a list of its own and knew seven.
 */
export function detectRuntimes(home = process.env.HOME || '/'): DoctorRuntime[] {
  const own: { runtime: string; label: string; paths: string[] }[] = [
    {
      runtime: 'claude-code',
      label: 'Claude Code',
      paths: [join(home, '.claude.json')],
    },
    {
      runtime: 'opencode',
      label: 'OpenCode',
      paths: [
        join(home, '.config', 'opencode', 'opencode.json'),
        join(home, '.config', 'opencode', 'opencode.jsonc'),
      ],
    },
  ];

  const detected: DoctorRuntime[] = [];
  for (const c of own) {
    const p = c.paths.find(candidatePath => existsSync(candidatePath));
    if (!p) continue;
    let seen: ReturnType<typeof ambitIn> = { has_ambit: false };
    try {
      const raw = readFileSync(p, 'utf8');
      const tables = serverTables(raw);
      // Not valid JSON: a TOML table by the one name is all that can be read.
      seen = tables ? ambitIn(tables) : { has_ambit: /\[mcp_servers\.ambit\]/i.test(raw) };
    } catch {
      // unreadable file
    }
    // The plugin registers the server itself, in no file this reads.
    if (c.runtime === 'claude-code' && claudePluginEnabled(home, 'ambit@ambit'))
      seen = { ...seen, has_ambit: true };
    detected.push({ runtime: c.runtime, label: c.label, path: p, ...seen });
  }
  for (const c of clientConfigs(home)) {
    detected.push({
      runtime: c.runtime,
      label: c.label,
      path: c.path,
      ...ambitIn(c.servers),
    });
  }
  return detected;
}

/** What is still missing on this machine, from its runtimes as this module detects them. */
export function setupGaps(home = process.env.HOME || '/'): SetupStep[] {
  return setupSteps(detectRuntimes(home), home);
}

/**
 * The grade, from what a person can act on.
 *
 * It was 35 points for the share of the whole curated tree reached, 45 for
 * proven out of everything reached, and up to 20 off for single providers.
 * The first fell whenever the tree grew, the second counted nodes that declare
 * no check and can never be proven, and the third charged every setup for the
 * built-in tools (Shell Execution has one provider by nature), so a machine
 * whose every check passed scored under 30, an F.
 *
 * Now: 60 for proven out of what can be proven (proven, failing, and what has
 * a check and has not run it), 30 for redundancy, five off for each capability
 * one server or model holds up alone, 10 for Ambit being connected to a
 * runtime, and 15 off for each failing check.
 */
function computeScore(
  proven: number,
  failing: number,
  provable: number,
  spofCount: number,
  hasConnectedRuntime: boolean
): { score: number; grade: 'A' | 'B' | 'C' | 'D' | 'F' } {
  const base = proven + failing + provable;
  const evidence = base ? Math.round((proven / base) * 60) : 0;
  const redundancy = Math.max(0, 30 - spofCount * 5);
  const connection = hasConnectedRuntime ? 10 : 0;
  const score = Math.max(0, Math.min(100, evidence + redundancy + connection - failing * 15));

  let grade: 'A' | 'B' | 'C' | 'D' | 'F' = 'F';
  if (score >= 90) grade = 'A';
  else if (score >= 75) grade = 'B';
  else if (score >= 60) grade = 'C';
  else if (score >= 45) grade = 'D';

  return { score, grade };
}

/** Runs the full environment diagnostic audit. */
export function runDoctor(
  db: Db,
  home?: string,
  options?: { dbPath?: string; env?: NodeJS.ProcessEnv }
): DoctorReport {
  const counts = graphCounts(db);
  const rawSpofs = singlePointsOfFailure(db);
  const spofs = Array.isArray(rawSpofs) ? rawSpofs : [];
  const runtimes = detectRuntimes(home);

  let degraded: { id: string; name: string; domain: string }[] = [];
  try {
    degraded = db
      .prepare(
        `SELECT id, name, domain FROM capabilities
         WHERE ${REACHED_SQL} AND ${FAILING_SQL} ORDER BY name`
      )
      .all<any>();
  } catch {
    // a database too old to answer: nothing named
  }

  const hasConnected = runtimes.some(r => r.has_ambit);
  // Nearly half the score is how much is proven, so a setup no check had run
  // on yet scored 5 and was graded F on its first look: a fresh, working
  // machine told it was failing. With no evidence either way there is no
  // grade, and the summary says what would give it one.
  const evidence = counts.proven + counts.failing > 0;
  // A capability a built-in tool holds up alone is no one's to fix: every
  // runtime ships one shell and one editor.
  const fixable = spofs.filter(s => !String(s.provider_id ?? '').startsWith('tool:'));
  const provable = checkableNames(db).length;
  const graded = computeScore(
    counts.proven,
    counts.failing,
    provable,
    fixable.length,
    hasConnected
  );
  const score = evidence ? graded.score : null;
  const grade = evidence ? graded.grade : null;

  // It also reported a token-thrash risk in dollars: 32,000 tokens per failing
  // check, 12,000 "prevented" per proven one, at $3 a million. Nothing measured
  // any of it, so it is gone, as the same figure went from the receipt and the
  // loop page (AGENTS.md rule 16).

  const recommendations: string[] = [];
  // First, because nothing below reaches an agent whose server cannot start.
  for (const r of runtimes) {
    if (!r.ambit_unreachable) continue;
    recommendations.push(
      `${r.label} starts Ambit as "${r.ambit_unreachable.entry}" from ${r.ambit_unreachable.missing}, which is not there, so the server never connects and the agent has no briefing to read. Remove that entry from ${r.path}, then run "ambit connect"`
    );
  }
  if (counts.failing > 0) {
    recommendations.push(
      `Fix ${counts.failing} failing capabilities: run "ambit verify --failing" to re-run their declared checks`
    );
  }
  // Only what a check can still prove: most reached nodes declare none, and
  // telling someone who just ran every check to run them again sends them
  // round in a circle.
  if (provable > 0) {
    recommendations.push(
      `Verify ${provable} unverified ${provable === 1 ? 'capability' : 'capabilities'}: run "ambit verify" to turn configured into verified`
    );
  }
  for (const step of setupSteps(runtimes, home ?? process.env.HOME ?? '/')) {
    recommendations.push(`${step.says}: run "${step.command}"`);
  }
  // The head counts every single provider; this counts the ones a person can
  // do something about, and says which the difference is, since the two
  // numbers sat four lines apart and read as a contradiction.
  if (fixable.length > 0) {
    const builtIn = spofs.length - fixable.length;
    const of = builtIn ? ` of the ${spofs.length} with a single provider` : '';
    const rest = builtIn
      ? `; the other ${builtIn} ${builtIn === 1 ? 'rests' : 'rest'} on a tool every runtime ships`
      : '';
    recommendations.push(
      `${fixable.length}${of} ${fixable.length === 1 ? 'rests' : 'rest'} on one server or model alone${rest}. "ambit status" lists them, and a second provider for any of them raises the grade`
    );
  }

  const bloat: DoctorBloat[] = [];
  try {
    const carried = carryById(db);
    if (carried.size > 0) {
      const byRuntime = carryByRuntime(
        [...carried.values()].map(c => ({ tokens: c.tokens, runtimes: c.runtimes }))
      );
      for (const r of byRuntime) {
        if (r.tokens > 15000) {
          bloat.push({
            runtime: r.runtime,
            tokens: r.tokens,
            servers: r.servers,
            ceiling: 15000,
          });
        }
      }
    }
  } catch {
    // skip if carryById fails or table missing
  }

  for (const b of bloat) {
    recommendations.push(
      `Context bloat: ${b.runtime} carries ${(b.tokens / 1000).toFixed(1)}K tokens of tool schemas per session. Run "ambit weigh" to inspect heaviest tools`
    );
  }

  const resolvedHome = home ?? process.env.HOME ?? '/';
  const syncedDbWarning = syncedFolderWarning(options?.dbPath ?? resolveDbPath({ create: false }));
  if (syncedDbWarning) {
    recommendations.push(syncedDbWarning.message);
  }

  const hygiene = hygieneFindings(resolvedHome);
  const highHygiene = hygiene.filter(h => h.severity === 'high').length;
  if (highHygiene > 0) {
    recommendations.push(
      `Plaintext secrets: ${highHygiene} ${highHygiene === 1 ? 'entry holds' : 'entries hold'} a literal credential in config JSON. Run "ambit drift" or replace with \${VAR} references`
    );
  }

  const portability = portabilityFindings(resolvedHome, process.cwd(), options?.env ?? process.env);
  const missingPaths = portability.filter(
    p => p.kind === 'missing_path' || p.kind === 'missing_command'
  ).length;
  if (missingPaths > 0) {
    recommendations.push(
      `Broken paths: ${missingPaths} MCP server ${missingPaths === 1 ? 'entry points' : 'entries point'} at a missing path or command not found on PATH. Run "ambit drift" to inspect them`
    );
  }

  recommendations.push('See it on the map: run "ambit web"');

  const reach = reachPhrase(db);
  const summary = evidence
    ? `${grade} (${score}/100) : ${reach}, ${counts.proven} verified, ${counts.failing} failing`
    : `Not graded yet: ${reach}, and no check has run, so nothing is verified or failing. ambit verify runs them.`;

  return {
    score,
    grade,
    summary,
    reach,
    capabilities: {
      total: counts.total,
      reached: counts.reached,
      proven: counts.proven,
      failing: counts.failing,
      degraded,
    },
    spofs: spofs.map(s => ({
      capability: String(s.capability || s.name || ''),
      provider: String(s.provider || ''),
    })),
    runtimes_detected: runtimes,
    bloat: bloat.length ? bloat : undefined,
    hygiene: hygiene.length ? hygiene : undefined,
    portability: portability.length ? portability : undefined,
    ...(syncedDbWarning ? { synced_db_warning: syncedDbWarning } : {}),
    recommendations,
  };
}
