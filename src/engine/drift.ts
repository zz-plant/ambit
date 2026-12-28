/**
 * Cross-runtime config drift, shadowing, and local secret/flag hygiene.
 *
 * When a developer runs Claude Code, Cursor, Codex, and OpenCode on one
 * machine, the same logical MCP server drifts: enabled in one editor and
 * disabled in another, pointing at different args or URLs, or holding a
 * plaintext API key in one config and `${VAR}` in another. Reading every
 * config into one local pass surfaces that drift without touching any file or
 * printing any secret value.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { toUtcEpoch } from '../shared/format.ts';
import { mcpEntries, parseJsonc } from '../shared/opencode.ts';
import { usable } from './assure/lifecycle.ts';
import { claudeConfigPath, mcpServersIn } from './claude-code.ts';
import type { Db } from './db.ts';
import { mcpServerName } from './failures.ts';
import { runtimeRulesBeside } from './gate.ts';
import { discoverMcpClients } from './mcp-clients.ts';
import { configDefault, recordingHint } from './paths.ts';
import { DEFAULT_WINDOW_DAYS } from './vocabulary.ts';
import { launchOf } from './weight.ts';
import { ruleCovers } from './wiring.ts';

export type DriftReliance = 'live' | 'dormant' | 'unknown';
export type DriftSeverity = 'high' | 'medium' | 'low';
export type DriftFilter = 'all' | 'live' | 'dormant';
export type DriftSort = 'priority' | 'recent' | 'name';

export interface DriftOptions {
  db?: Db;
  days?: number;
  only?: DriftFilter;
  sort?: DriftSort;
}

export interface ServerEntry {
  name: string;
  runtime: string;
  label: string;
  path: string;
  scope: 'user' | 'project';
  enabled: boolean;
  remote: boolean;
  command?: string;
  args: string[];
  url?: string;
  /** Env var names and whether each uses `${VAR}` interpolation vs a literal value. */
  env_shape: Record<string, 'ref' | 'literal'>;
}

export interface DriftDifference {
  field: 'enabled' | 'transport' | 'command' | 'url' | 'env';
  detail: string;
}

export interface DriftedServer {
  name: string;
  status: 'diverged' | 'shadowed' | 'aligned';
  reliance: DriftReliance;
  severity: DriftSeverity;
  last_used_at?: string;
  recent_failures?: number;
  lifecycle?: string;
  differences: DriftDifference[];
  entries: {
    runtime: string;
    label: string;
    path: string;
    scope: 'user' | 'project';
    enabled: boolean;
    transport: 'remote' | 'stdio';
    target: string;
    env_keys: string[];
  }[];
}

export interface PermissionDrift {
  runtime: 'claude-code';
  rule: string;
  says: 'deny' | 'ask' | 'allow';
  ambit: 'yes' | 'ask' | 'no';
  holds: string;
  capabilities: string[];
  reliance: DriftReliance;
  severity: DriftSeverity;
  last_used_at?: string;
  recent_failures?: number;
}

export interface DriftReport {
  total_servers: number;
  multi_runtime: number;
  diverged: number;
  shadowed: number;
  window_days?: number;
  ledger_active?: boolean;
  live_drifted: number;
  dormant_drifted: number;
  servers: DriftedServer[];
  permission_drift?: PermissionDrift[];
  live_permission_drift?: number;
  dormant_permission_drift?: number;
  filter?: DriftFilter;
  sort?: DriftSort;
  note?: string;
}

export interface HygieneFinding {
  severity: 'high' | 'warn';
  kind: 'plaintext_secret' | 'risky_flag';
  server: string;
  runtime: string;
  label: string;
  path: string;
  field: string;
  message: string;
}

const LABELS: Record<string, string> = {
  opencode: 'OpenCode',
  'claude-code': 'Claude Code',
  project: 'Project (.mcp.json)',
};

const ENV_REF_RE = /^\$\{[^}]+\}$/;
const SECRET_KEY_RE = /(?:TOKEN|KEY|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL|DSN|CONN|APIKEY)/i;
const SECRET_VALUE_RE =
  /^(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[bp]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16}|Bearer\s+\S{8,}|(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s]+:[^@\s]+@)/i;
const URL_CRED_RE = /^https?:\/\/[^/\s:@]+:[^/\s@]+@/i;
const URL_QUERY_SECRET_RE = /[?&](?:token|api_key|apikey|key|secret|auth)=[^&\s]+/i;
const RISKY_FLAG_RE = /^--(?:dangerously-|no-sandbox|allow-all|yolo)/i;
const PROD_DSN_RE = /(?:^|[@./_-])(?:prod|production)(?:[./_-]|$)/i;

function readJsonSafe(path: string): any {
  try {
    return existsSync(path) ? parseJsonc(readFileSync(path, 'utf8')) : null;
  } catch {
    return null;
  }
}

function envShapeOf(env: Record<string, string>): Record<string, 'ref' | 'literal'> {
  const out: Record<string, 'ref' | 'literal'> = {};
  for (const [k, v] of Object.entries(env).sort(([a], [b]) => a.localeCompare(b))) {
    out[k] = ENV_REF_RE.test(v.trim()) ? 'ref' : 'literal';
  }
  return out;
}

function rawServerEntries(
  home = process.env.HOME || '/',
  cwd = process.cwd()
): { entry: ServerEntry; rawEnv: Record<string, string> }[] {
  const out: { entry: ServerEntry; rawEnv: Record<string, string> }[] = [];

  const push = (
    runtime: string,
    label: string,
    path: string,
    name: string,
    raw: unknown,
    scope: 'user' | 'project' = 'user'
  ) => {
    const launch = launchOf(raw);
    out.push({
      entry: {
        name,
        runtime,
        label,
        path,
        scope,
        enabled: launch.enabled,
        remote: launch.remote,
        command: launch.command,
        args: launch.args,
        url: launch.url,
        env_shape: envShapeOf(launch.env),
      },
      rawEnv: launch.env,
    });
  };

  const ocPath = configDefault();
  const oc = mcpEntries(readJsonSafe(ocPath) ?? {}).bag;
  for (const [name, raw] of Object.entries(oc ?? {})) {
    const rt = process.env.AMBIT_RUNTIME || 'opencode';
    push(rt, LABELS[rt] ?? rt, ocPath, name, raw, 'user');
  }

  if (!process.env.OPENCODE_CONFIG) {
    const ccPath = claudeConfigPath();
    for (const { name, server } of mcpServersIn(readJsonSafe(ccPath))) {
      push('claude-code', 'Claude Code', ccPath, name, server, 'user');
    }
    for (const client of discoverMcpClients(home)) {
      for (const [name, raw] of Object.entries(client.config.mcp)) {
        push(client.runtime, client.label, client.path, name, raw, 'user');
      }
    }
  }

  // Project-level .mcp.json (read as data only, never executed).
  const projPath = join(cwd, '.mcp.json');
  const proj = readJsonSafe(projPath);
  const projServers = proj?.mcpServers ?? proj?.mcp;
  if (projServers && typeof projServers === 'object') {
    for (const [name, raw] of Object.entries(projServers)) {
      push('project', LABELS.project, projPath, name, raw, 'project');
    }
  }

  return out;
}

/** Collects normalized MCP server entries across runtimes and optional project `.mcp.json`. */
export function collectServerEntries(
  home = process.env.HOME || '/',
  cwd = process.cwd()
): ServerEntry[] {
  return rawServerEntries(home, cwd).map(r => r.entry);
}

function targetOf(e: ServerEntry): string {
  if (e.remote) return e.url ?? '(remote)';
  return [e.command, ...e.args].filter(Boolean).join(' ') || '(no command)';
}

const RELIANCE_RANK: Record<DriftReliance, number> = { live: 0, unknown: 1, dormant: 2 };
const SEVERITY_RANK: Record<DriftSeverity, number> = { high: 0, medium: 1, low: 2 };
const STATUS_RANK: Record<DriftedServer['status'], number> = {
  diverged: 0,
  shadowed: 1,
  aligned: 2,
};

function normalizeServerKey(name: string): string {
  return name.trim().toLowerCase().replace(/_/g, '-');
}

function newerTimestamp(
  current: string | undefined,
  candidate: string | null | undefined
): string | undefined {
  if (!candidate) return current;
  if (!current) return candidate;
  const cEpoch = toUtcEpoch(current) ?? -1;
  const nEpoch = toUtcEpoch(candidate) ?? -1;
  return nEpoch > cEpoch ? candidate : current;
}

function timestampEpoch(ts?: string): number {
  return ts ? (toUtcEpoch(ts) ?? -1) : -1;
}

interface ServerTelemetry {
  last_used_at?: string;
  recent_failures: number;
}

interface LedgerSnapshot {
  active: boolean;
  servers: Map<string, ServerTelemetry>;
  lifecycles: Map<string, string>;
  toolEvents: { action: string | null; capability_id: string | null; at: string }[];
  capabilityUses: { capability_id: string; used_at: string }[];
  failureSignals: { tool: string | null; capability_id: string | null; timestamp: string }[];
  interventions: { action: string | null; capability_id: string | null; started_at: string }[];
}

function readLedgerSnapshot(db: Db, windowDays: number): LedgerSnapshot {
  const window = `-${windowDays} days`;
  const servers = new Map<string, ServerTelemetry>();
  const lifecycles = new Map<string, string>();
  const touch = (key: string, at: string | null | undefined, failed = false) => {
    const existing = servers.get(key) ?? { recent_failures: 0 };
    existing.last_used_at = newerTimestamp(existing.last_used_at, at);
    if (failed) existing.recent_failures += 1;
    servers.set(key, existing);
  };

  let toolEvents: LedgerSnapshot['toolEvents'] = [];
  try {
    toolEvents = db
      .prepare(
        `SELECT action, capability_id, at FROM work_events
         WHERE kind = 'tool' AND datetime(at) >= datetime('now', ?)`
      )
      .all<{ action: string | null; capability_id: string | null; at: string }>(window);
    for (const ev of toolEvents) {
      const keys = new Set<string>();
      if (ev.action) {
        const srv = mcpServerName(ev.action);
        if (srv) keys.add(normalizeServerKey(srv));
      }
      if (ev.capability_id?.startsWith('mcp:')) {
        keys.add(normalizeServerKey(ev.capability_id.slice(4)));
      }
      for (const k of keys) touch(k, ev.at);
    }
  } catch {
    /* table absent on older graph */
  }

  let capabilityUses: LedgerSnapshot['capabilityUses'] = [];
  try {
    capabilityUses = db
      .prepare(
        `SELECT capability_id, used_at FROM capability_use
         WHERE datetime(used_at) >= datetime('now', ?)`
      )
      .all<{ capability_id: string; used_at: string }>(window);
    for (const u of capabilityUses) {
      if (u.capability_id.startsWith('mcp:')) {
        touch(normalizeServerKey(u.capability_id.slice(4)), u.used_at);
      }
    }
  } catch {
    /* table absent on older graph */
  }

  let failureSignals: LedgerSnapshot['failureSignals'] = [];
  try {
    failureSignals = db
      .prepare(
        `SELECT tool, capability_id, timestamp FROM failure_signals
         WHERE source != 'can' AND datetime(timestamp) >= datetime('now', ?)`
      )
      .all<{ tool: string | null; capability_id: string | null; timestamp: string }>(window);
    for (const f of failureSignals) {
      const keys = new Set<string>();
      if (f.tool) {
        const srv = mcpServerName(f.tool);
        if (srv) keys.add(normalizeServerKey(srv));
      }
      if (f.capability_id?.startsWith('mcp:')) {
        keys.add(normalizeServerKey(f.capability_id.slice(4)));
      }
      for (const k of keys) touch(k, f.timestamp, true);
    }
  } catch {
    /* table absent on older graph */
  }

  let interventions: LedgerSnapshot['interventions'] = [];
  try {
    interventions = db
      .prepare(
        `SELECT action, capability_id, started_at FROM human_intervention
         WHERE datetime(started_at) >= datetime('now', ?)`
      )
      .all<{ action: string | null; capability_id: string | null; started_at: string }>(window);
    for (const hi of interventions) {
      const keys = new Set<string>();
      if (hi.action) {
        const srv = mcpServerName(hi.action);
        if (srv) keys.add(normalizeServerKey(srv));
      }
      if (hi.capability_id?.startsWith('mcp:')) {
        keys.add(normalizeServerKey(hi.capability_id.slice(4)));
      }
      for (const k of keys) touch(k, hi.started_at);
    }
  } catch {
    /* table absent on older graph */
  }

  try {
    const rows = db
      .prepare("SELECT id, lifecycle FROM capabilities WHERE id LIKE 'mcp:%'")
      .all<{ id: string; lifecycle: string }>();
    for (const r of rows) {
      lifecycles.set(normalizeServerKey(r.id.slice(4)), r.lifecycle);
    }
  } catch {
    /* table absent */
  }

  const active =
    toolEvents.length > 0 ||
    capabilityUses.length > 0 ||
    failureSignals.length > 0 ||
    interventions.length > 0;

  return { active, servers, lifecycles, toolEvents, capabilityUses, failureSignals, interventions };
}

function serverSeverity(
  status: DriftedServer['status'],
  reliance: DriftReliance,
  lifecycle: string | undefined,
  recentFailures: number
): DriftSeverity {
  if (status === 'aligned') return 'low';
  const broken = lifecycle !== undefined && !usable(lifecycle);
  const failing = recentFailures > 0;
  if (status === 'diverged') {
    if (reliance === 'live' || broken || failing) return 'high';
    return reliance === 'unknown' ? 'medium' : 'low';
  }
  if (reliance === 'live') return broken || failing ? 'high' : 'medium';
  return 'low';
}

function permissionSeverity(
  says: PermissionDrift['says'],
  ambit: PermissionDrift['ambit'],
  reliance: DriftReliance,
  recentFailures: number
): DriftSeverity {
  const runtimePermissive = says === 'allow' && ambit !== 'yes';
  if (reliance === 'live') {
    return runtimePermissive || ambit === 'no' || recentFailures > 0 ? 'high' : 'medium';
  }
  if (reliance === 'unknown') {
    return runtimePermissive ? 'medium' : 'low';
  }
  return 'low';
}

function mcpRuleServerKey(rule: string): string | null {
  const trimmed = rule.trim();
  if (!trimmed.startsWith('mcp__')) return null;
  const bare = trimmed.replace(/__\*$/, '');
  const withTool = /^mcp__.+?__./.test(bare) ? bare : `${bare}__x`;
  const srv = mcpServerName(withTool);
  return srv ? normalizeServerKey(srv) : null;
}

function correlatePermissionRule(
  rule: string,
  capabilities: string[],
  ledger: LedgerSnapshot
): { reliance: DriftReliance; last_used_at?: string; recent_failures?: number } {
  if (!ledger.active) return { reliance: 'unknown' };

  const mcpKey = mcpRuleServerKey(rule);
  const isMcp = mcpKey !== null;
  const capSet = new Set(capabilities);
  let lastUsed: string | undefined;
  let recentFailures = 0;

  const matchesMcpCap = (capId: string | null) =>
    Boolean(isMcp && capId?.startsWith('mcp:') && normalizeServerKey(capId.slice(4)) === mcpKey);

  for (const ev of ledger.toolEvents) {
    const byTool = Boolean(ev.action && ruleCovers(rule, ev.action));
    const byCap = isMcp
      ? matchesMcpCap(ev.capability_id)
      : Boolean(ev.capability_id && capSet.has(ev.capability_id));
    if (byTool || byCap) lastUsed = newerTimestamp(lastUsed, ev.at);
  }

  for (const u of ledger.capabilityUses) {
    const matched = isMcp ? matchesMcpCap(u.capability_id) : capSet.has(u.capability_id);
    if (matched) lastUsed = newerTimestamp(lastUsed, u.used_at);
  }

  for (const f of ledger.failureSignals) {
    const byTool = Boolean(f.tool && ruleCovers(rule, f.tool));
    const byCap = isMcp
      ? !f.tool && matchesMcpCap(f.capability_id)
      : Boolean(f.capability_id && capSet.has(f.capability_id));
    if (byTool || byCap) {
      recentFailures += 1;
      lastUsed = newerTimestamp(lastUsed, f.timestamp);
    }
  }

  for (const hi of ledger.interventions) {
    const byTool = Boolean(hi.action && ruleCovers(rule, hi.action));
    const byCap = isMcp
      ? !hi.action && matchesMcpCap(hi.capability_id)
      : Boolean(hi.capability_id && capSet.has(hi.capability_id));
    if (byTool || byCap) lastUsed = newerTimestamp(lastUsed, hi.started_at);
  }

  return {
    reliance: lastUsed ? 'live' : 'dormant',
    ...(lastUsed ? { last_used_at: lastUsed } : {}),
    ...(recentFailures > 0 ? { recent_failures: recentFailures } : {}),
  };
}

function compareServersPriority(a: DriftedServer, b: DriftedServer): number {
  const aDrifted = a.status === 'aligned' ? 1 : 0;
  const bDrifted = b.status === 'aligned' ? 1 : 0;
  return (
    aDrifted - bDrifted ||
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
    RELIANCE_RANK[a.reliance] - RELIANCE_RANK[b.reliance] ||
    STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
    (b.recent_failures ?? 0) - (a.recent_failures ?? 0) ||
    timestampEpoch(b.last_used_at) - timestampEpoch(a.last_used_at) ||
    a.name.localeCompare(b.name)
  );
}

function comparePermissionPriority(a: PermissionDrift, b: PermissionDrift): number {
  return (
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
    RELIANCE_RANK[a.reliance] - RELIANCE_RANK[b.reliance] ||
    (b.recent_failures ?? 0) - (a.recent_failures ?? 0) ||
    timestampEpoch(b.last_used_at) - timestampEpoch(a.last_used_at) ||
    a.rule.localeCompare(b.rule)
  );
}

/** Compares server definitions across runtimes and project overrides, prioritized by live usage when a DB is provided. */
export function driftReport(
  home = process.env.HOME || '/',
  cwd = process.cwd(),
  options: DriftOptions = {}
): DriftReport {
  const db = options.db;
  const windowDays =
    typeof options.days === 'number' && Number.isFinite(options.days) && options.days > 0
      ? Math.floor(options.days)
      : DEFAULT_WINDOW_DAYS;
  const filter: DriftFilter = options.only ?? 'all';
  const sort: DriftSort = options.sort ?? 'priority';
  const ledger = db ? readLedgerSnapshot(db, windowDays) : undefined;

  const entries = collectServerEntries(home, cwd);
  const byName = new Map<string, ServerEntry[]>();
  for (const e of entries) {
    if (!byName.has(e.name)) byName.set(e.name, []);
    byName.get(e.name)!.push(e);
  }

  const allServers: DriftedServer[] = [];
  for (const [name, list] of [...byName.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (list.length < 2) continue;

    const differences: DriftDifference[] = [];
    const enabledStates = new Set(list.map(e => e.enabled));
    if (enabledStates.size > 1) {
      const on = list.filter(e => e.enabled).map(e => e.label);
      const off = list.filter(e => !e.enabled).map(e => e.label);
      differences.push({
        field: 'enabled',
        detail: `enabled in ${on.join(', ')}; disabled in ${off.join(', ')}`,
      });
    }

    const transports = new Set(list.map(e => (e.remote ? 'remote' : 'stdio')));
    if (transports.size > 1) {
      differences.push({
        field: 'transport',
        detail: 'mixes stdio and remote transports across runtimes',
      });
    }

    const stdioTargets = new Set(
      list.filter(e => !e.remote).map(e => [e.command ?? '', ...e.args].join(' '))
    );
    if (stdioTargets.size > 1) {
      differences.push({
        field: 'command',
        detail: 'command or arguments differ across runtimes',
      });
    }

    const remoteUrls = new Set(list.filter(e => e.remote).map(e => e.url ?? ''));
    if (remoteUrls.size > 1) {
      differences.push({
        field: 'url',
        detail: 'remote URL differs across runtimes',
      });
    }

    const envShapes = new Set(list.map(e => JSON.stringify(e.env_shape)));
    if (envShapes.size > 1) {
      differences.push({
        field: 'env',
        detail: `environment variable keys or \${VAR} vs literal style differ`,
      });
    }

    const hasProject = list.some(e => e.scope === 'project');
    const hasUser = list.some(e => e.scope === 'user');
    const status: DriftedServer['status'] =
      differences.length > 0 ? 'diverged' : hasProject && hasUser ? 'shadowed' : 'aligned';

    const key = normalizeServerKey(name);
    const tel = ledger?.servers.get(key);
    const reliance: DriftReliance = !ledger?.active
      ? 'unknown'
      : tel?.last_used_at
        ? 'live'
        : 'dormant';
    const rawLifecycle = ledger?.lifecycles.get(key);
    const lifecycle = rawLifecycle && rawLifecycle !== 'unknown' ? rawLifecycle : undefined;
    const recentFailures = tel?.recent_failures ?? 0;
    const severity = serverSeverity(status, reliance, lifecycle, recentFailures);

    allServers.push({
      name,
      status,
      reliance,
      severity,
      ...(tel?.last_used_at ? { last_used_at: tel.last_used_at } : {}),
      ...(recentFailures > 0 ? { recent_failures: recentFailures } : {}),
      ...(lifecycle ? { lifecycle } : {}),
      differences,
      entries: list.map(e => ({
        runtime: e.runtime,
        label: e.label,
        path: e.path,
        scope: e.scope,
        enabled: e.enabled,
        transport: e.remote ? 'remote' : 'stdio',
        target: targetOf(e),
        env_keys: Object.keys(e.env_shape),
      })),
    });
  }

  // Correlate Claude Code permission disagreements against the same ledger window.
  const allPermissionDrift: PermissionDrift[] = [];
  if (db && ledger) {
    try {
      const beside = runtimeRulesBeside(db, home);
      if (beside) {
        for (const row of beside.rules) {
          if (
            row.agrees !== false ||
            !row.holds ||
            (row.ambit !== 'yes' && row.ambit !== 'ask' && row.ambit !== 'no')
          )
            continue;
          const capabilities = row.capabilities ?? [];
          const correlated = correlatePermissionRule(row.rule, capabilities, ledger);
          const severity = permissionSeverity(
            row.says,
            row.ambit,
            correlated.reliance,
            correlated.recent_failures ?? 0
          );
          allPermissionDrift.push({
            runtime: 'claude-code',
            rule: row.rule,
            says: row.says,
            ambit: row.ambit,
            holds: row.holds,
            capabilities,
            reliance: correlated.reliance,
            severity,
            ...(correlated.last_used_at ? { last_used_at: correlated.last_used_at } : {}),
            ...(correlated.recent_failures ? { recent_failures: correlated.recent_failures } : {}),
          });
        }
      }
    } catch {
      /* unreadable Claude Code settings never block config drift */
    }
  }

  // Compute summary counts BEFORE applying `only` filtering.
  const totalServers = byName.size;
  const multiRuntime = allServers.length;
  const diverged = allServers.filter(s => s.status === 'diverged').length;
  const shadowed = allServers.filter(s => s.status === 'shadowed').length;
  const liveDrifted = allServers.filter(
    s => s.status !== 'aligned' && s.reliance === 'live'
  ).length;
  const dormantDrifted = allServers.filter(
    s => s.status !== 'aligned' && s.reliance === 'dormant'
  ).length;
  const livePermissionDrift = allPermissionDrift.filter(p => p.reliance === 'live').length;
  const dormantPermissionDrift = allPermissionDrift.filter(p => p.reliance === 'dormant').length;

  const matchesFilter = (r: DriftReliance) => filter === 'all' || r === filter;
  const filteredServers = allServers.filter(s => matchesFilter(s.reliance));
  const filteredPermission = allPermissionDrift.filter(p => matchesFilter(p.reliance));

  if (sort === 'name') {
    filteredServers.sort((a, b) => a.name.localeCompare(b.name));
    filteredPermission.sort((a, b) => a.rule.localeCompare(b.rule));
  } else if (sort === 'recent') {
    filteredServers.sort(
      (a, b) =>
        timestampEpoch(b.last_used_at) - timestampEpoch(a.last_used_at) ||
        compareServersPriority(a, b)
    );
    filteredPermission.sort(
      (a, b) =>
        timestampEpoch(b.last_used_at) - timestampEpoch(a.last_used_at) ||
        comparePermissionPriority(a, b)
    );
  } else {
    filteredServers.sort(compareServersPriority);
    filteredPermission.sort(comparePermissionPriority);
  }

  const note =
    db && !ledger?.active
      ? `No usage recorded in the last ${windowDays} days; reliance is unknown, not dormant. A bridge fills the ledger: ${recordingHint(db)}.`
      : undefined;

  return {
    total_servers: totalServers,
    multi_runtime: multiRuntime,
    diverged,
    shadowed,
    ...(db ? { window_days: windowDays, ledger_active: ledger?.active ?? false } : {}),
    live_drifted: liveDrifted,
    dormant_drifted: dormantDrifted,
    servers: filteredServers,
    ...(allPermissionDrift.length > 0
      ? {
          permission_drift: filteredPermission,
          live_permission_drift: livePermissionDrift,
          dormant_permission_drift: dormantPermissionDrift,
        }
      : {}),
    ...(db || options.only !== undefined ? { filter } : {}),
    ...(db || options.sort !== undefined ? { sort } : {}),
    ...(note ? { note } : {}),
  };
}

/**
 * Local-only hygiene lint for plaintext secrets and risky flags in MCP configs.
 * Never returns or logs raw secret values.
 */
export function hygieneFindings(
  home = process.env.HOME || '/',
  cwd = process.cwd()
): HygieneFinding[] {
  const findings: HygieneFinding[] = [];
  for (const { entry, rawEnv } of rawServerEntries(home, cwd)) {
    for (const [k, v] of Object.entries(rawEnv)) {
      const trimmed = v.trim();
      if (!trimmed || ENV_REF_RE.test(trimmed)) continue;
      if (SECRET_VALUE_RE.test(trimmed) || (SECRET_KEY_RE.test(k) && trimmed.length >= 8)) {
        findings.push({
          severity: 'high',
          kind: 'plaintext_secret',
          server: entry.name,
          runtime: entry.runtime,
          label: entry.label,
          path: entry.path,
          field: `env.${k}`,
          message: `Plaintext value in ${entry.name} (${entry.label}) env.${k}; use \${${k}} instead of a literal secret.`,
        });
      }
    }

    if (entry.url && (URL_CRED_RE.test(entry.url) || URL_QUERY_SECRET_RE.test(entry.url))) {
      findings.push({
        severity: 'high',
        kind: 'plaintext_secret',
        server: entry.name,
        runtime: entry.runtime,
        label: entry.label,
        path: entry.path,
        field: 'url',
        message: `Embedded credentials or token query parameter in ${entry.name} (${entry.label}) URL.`,
      });
    }

    for (const arg of entry.args) {
      if (RISKY_FLAG_RE.test(arg)) {
        findings.push({
          severity: 'warn',
          kind: 'risky_flag',
          server: entry.name,
          runtime: entry.runtime,
          label: entry.label,
          path: entry.path,
          field: 'args',
          message: `Permissive flag "${arg}" on ${entry.name} (${entry.label}).`,
        });
      } else if (arg === '/' || arg === '~' || arg === '$HOME') {
        findings.push({
          severity: 'warn',
          kind: 'risky_flag',
          server: entry.name,
          runtime: entry.runtime,
          label: entry.label,
          path: entry.path,
          field: 'args',
          message: `Broad root path "${arg}" passed to ${entry.name} (${entry.label}).`,
        });
      } else if (/(?:postgres|postgresql|mysql|mongodb):\/\//i.test(arg) && PROD_DSN_RE.test(arg)) {
        findings.push({
          severity: 'warn',
          kind: 'risky_flag',
          server: entry.name,
          runtime: entry.runtime,
          label: entry.label,
          path: entry.path,
          field: 'args',
          message: `Production database connection string passed to ${entry.name} (${entry.label}).`,
        });
      }
    }
  }
  return findings;
}
