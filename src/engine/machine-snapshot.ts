/**
 * Secret-free machine snapshots and cross-machine drift comparison.
 *
 * Developers using two machines (work and personal, desk and travel) need to
 * answer "what differs between MacBook A and MacBook B?" without copying
 * SQLite files into cloud storage or leaking secrets, commands, or grants.
 *
 * Snapshots carry normalized MCP server shapes (home paths rewritten to `~`,
 * credentialed URLs and secret-shaped args redacted, env vars recorded only as
 * key names and ref/literal style plus whether a referenced var is set),
 * capabilities with their state and lifecycle, local model names, and skill
 * names. Nothing in a snapshot executes on import (AGENTS.md rule 7).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { arch, platform } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { usable } from './assure/lifecycle.ts';
import type { Db } from './db.ts';
import { extractPlaceholders, rawServerEntries } from './drift.ts';
import { localModelStores } from './local-models.ts';
import { machineId, machineName } from './sync.ts';
import { PROVEN, REACHED_STATES } from './vocabulary.ts';

export const SNAPSHOT_SCHEMA = 1;
export const SNAPSHOT_KIND = 'ambit-machine-snapshot' as const;

export interface SnapshotEnvEntry {
  style: 'ref' | 'literal';
  var_name?: string;
  set?: boolean;
}

export interface SnapshotServer {
  name: string;
  runtime: string;
  label: string;
  enabled: boolean;
  transport: 'remote' | 'stdio';
  command?: string;
  args: string[];
  url?: string;
  env: Record<string, SnapshotEnvEntry>;
  headers?: Record<string, SnapshotEnvEntry>;
}

export interface SnapshotCapability {
  id: string;
  name: string;
  kind: string;
  domain: string;
  state: string;
  lifecycle: string;
}

export interface MachineSnapshot {
  schema: typeof SNAPSHOT_SCHEMA;
  kind: typeof SNAPSHOT_KIND;
  machine: string;
  machine_id?: string;
  platform: string;
  arch: string;
  captured_at: string;
  runtimes: string[];
  servers: SnapshotServer[];
  capabilities: SnapshotCapability[];
  local_models: { label: string; provider: string; models: string[] }[];
  skills: string[];
  db_out_of_sync?: boolean;
}

export interface DriftIgnoreConfig {
  servers?: string[];
  capabilities?: string[];
  skills?: string[];
  models?: string[];
}

export interface MachineServerSummary {
  name: string;
  runtimes: string[];
  enabled: boolean;
  transport: 'remote' | 'stdio';
  target: string;
}

export interface MachineServerDiff {
  name: string;
  differences: string[];
  local: MachineServerSummary[];
  remote: MachineServerSummary[];
}

export interface MachineDriftReport {
  local_machine: string;
  remote_machine: string;
  remote_captured_at: string;
  remote_age_days?: number;
  remote_stale?: boolean;
  remote_source: string;
  other_machines?: string[];
  db_out_of_sync?: boolean;
  gui_env_caveat?: string;
  summary: {
    servers_only_remote: number;
    servers_only_local: number;
    servers_diverged: number;
    env_missing_local: number;
    capabilities_only_remote: number;
    capabilities_only_local: number;
    capabilities_broken_here: number;
    capabilities_unverified_here: number;
    skills_only_remote: number;
    models_only_remote: number;
    ignored_count: number;
  };
  servers: {
    only_remote: MachineServerSummary[];
    only_local: MachineServerSummary[];
    diverged: MachineServerDiff[];
  };
  env_missing: { var_name: string; servers: string[] }[];
  capabilities: {
    only_remote: { id: string; name: string }[];
    only_local: { id: string; name: string }[];
    broken_here: { id: string; name: string; remote_lifecycle: string; local_lifecycle: string }[];
    unverified_here: {
      id: string;
      name: string;
      remote_lifecycle: string;
      local_lifecycle: string;
    }[];
  };
  skills: { only_remote: string[]; only_local: string[] };
  local_models: { only_remote: string[]; only_local: string[] };
  ignored: string[];
}

const SECRET_EMBEDDED_RE =
  /(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[bp]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16}|Bearer\s+\S{8,}|(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s]+:[^@\s]+@)/i;
const ENV_REF_VALUE_RE = /^(?:\$\{[^}]+\}|\{env:[^}]+\})$/;
const SECRET_FLAG_EQ_RE =
  /^(--?[a-z0-9_-]*(?:token|key|secret|password|pass|auth|credential|dsn|header)[a-z0-9_-]*)=(.+)$/i;
const SECRET_FLAG_NAME_RE =
  /^(?:--?(?:api-?key|token|secret|password|pass|auth|credential|dsn|header)|-H)$/i;
const HEADER_PAIR_RE = /^([A-Za-z0-9-]+)\s*:\s*(.+)$/;
const EMBEDDED_URL_RE = /https?:\/\/[^\s"']+/gi;
const URL_CRED_RE = /^(https?:\/\/)[^/\s:@]+:[^/\s@]+@/i;
const QUERY_SECRET_RE = /([?&](?:token|api_key|apikey|key|secret|auth)=)[^&\s]+/gi;
const STALE_SNAPSHOT_DAYS = 14;
const GUI_RUNTIMES = new Set(['cursor', 'windsurf', 'claude-desktop', 'vscode', 'zed']);

/** Rewrites paths containing the given home directory to start with `~`. */
export function normalizeHomePath(value: string, home: string): string {
  const cleanHome = home.replace(/\/+$/, '');
  if (!cleanHome || cleanHome === '/') return value;
  if (value === cleanHome) return '~';
  if (value.startsWith(`${cleanHome}/`)) return `~${value.slice(cleanHome.length)}`;
  return value.replaceAll(`${cleanHome}/`, '~/');
}

/** Strips userinfo credentials and redacts secret-bearing query params from a URL. */
export function sanitizeUrl(url: string): string {
  return url.replace(URL_CRED_RE, '$1').replace(QUERY_SECRET_RE, '$1<redacted>');
}

function sanitizeHeaderValue(raw: string): string {
  const pair = HEADER_PAIR_RE.exec(raw);
  if (pair) {
    const [, name, val] = pair;
    if (ENV_REF_VALUE_RE.test(val.trim())) return raw;
    return `${name}: <redacted>`;
  }
  return ENV_REF_VALUE_RE.test(raw.trim()) ? raw : '<redacted>';
}

/** Redacts secret-shaped arguments, flag-embedded secrets, URLs, and home paths. */
export function sanitizeArg(arg: string, home: string): string {
  const eqMatch = SECRET_FLAG_EQ_RE.exec(arg);
  if (eqMatch) {
    const [, flag, val] = eqMatch;
    if (/^--?header$/i.test(flag)) {
      return `${flag}=${sanitizeHeaderValue(val)}`;
    }
    if (!ENV_REF_VALUE_RE.test(val.trim())) {
      return `${flag}=<redacted>`;
    }
  }
  if (SECRET_EMBEDDED_RE.test(arg)) return '<redacted>';
  if (/^https?:\/\//i.test(arg)) return sanitizeUrl(arg);
  const withUrls = arg.replace(EMBEDDED_URL_RE, m => sanitizeUrl(m));
  return normalizeHomePath(withUrls, home);
}

/** Sanitizes an argument list, also redacting values that follow secret-taking flags. */
export function sanitizeArgs(args: string[], home: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const cur = args[i];
    const prev = i > 0 ? args[i - 1] : '';
    if (SECRET_FLAG_NAME_RE.test(prev) && cur && !cur.startsWith('-')) {
      if (/^(?:--?header|-H)$/i.test(prev)) {
        out.push(sanitizeHeaderValue(cur));
      } else if (ENV_REF_VALUE_RE.test(cur.trim())) {
        out.push(cur);
      } else {
        out.push('<redacted>');
      }
      continue;
    }
    out.push(sanitizeArg(cur, home));
  }
  return out;
}

function envBlockSnapshot(
  raw: Record<string, string>,
  shape: Record<string, 'ref' | 'literal'> | undefined,
  env: NodeJS.ProcessEnv
): Record<string, SnapshotEnvEntry> {
  const out: Record<string, SnapshotEnvEntry> = {};
  for (const [k, v] of Object.entries(raw).sort(([a], [b]) => a.localeCompare(b))) {
    const refs = extractPlaceholders(v);
    const style = refs.length > 0 ? 'ref' : (shape?.[k] ?? 'literal');
    if (style === 'ref') {
      const varName = refs[0] ?? k;
      out[k] = {
        style: 'ref',
        var_name: varName,
        set: Boolean(env[varName]),
      };
    } else {
      out[k] = { style: 'literal' };
    }
  }
  return out;
}

function normalizeServerKey(name: string): string {
  return name.trim().toLowerCase().replace(/_/g, '-');
}

function targetOfServer(s: SnapshotServer): string {
  if (s.transport === 'remote') return s.url ?? '(remote)';
  return [s.command, ...s.args].filter(Boolean).join(' ') || '(no command)';
}

/** Builds a secret-free snapshot of the current machine's user-level setup. */
export function captureMachineSnapshot(
  db: Db,
  home = process.env.HOME || '/',
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env
): MachineSnapshot {
  const servers: SnapshotServer[] = [];
  const runtimeSet = new Set<string>();

  for (const { entry, rawEnv, rawHeaders } of rawServerEntries(home, cwd)) {
    if (entry.scope !== 'user') continue;
    runtimeSet.add(entry.runtime);

    const envEntries = envBlockSnapshot(rawEnv, entry.env_shape, env);
    const headerEntries = Object.keys(rawHeaders).length
      ? envBlockSnapshot(rawHeaders, entry.header_shape, env)
      : undefined;

    servers.push({
      name: entry.name,
      runtime: entry.runtime,
      label: entry.label,
      enabled: entry.enabled,
      transport: entry.remote ? 'remote' : 'stdio',
      ...(entry.command ? { command: sanitizeArg(entry.command, home) } : {}),
      args: sanitizeArgs(entry.args, home),
      ...(entry.url ? { url: sanitizeUrl(entry.url) } : {}),
      env: envEntries,
      ...(headerEntries ? { headers: headerEntries } : {}),
    });
  }

  servers.sort((a, b) => a.name.localeCompare(b.name) || a.runtime.localeCompare(b.runtime));

  const capabilities = db
    .prepare(
      `SELECT id, name, kind, domain, state, lifecycle FROM capabilities
       WHERE kind != 'action' ORDER BY id`
    )
    .all<SnapshotCapability>();

  const dbMcpIds = new Set(
    capabilities.filter(c => c.id.startsWith('mcp:')).map(c => normalizeServerKey(c.id.slice(4)))
  );
  const dbOutOfSync = servers.some(s => s.enabled && !dbMcpIds.has(normalizeServerKey(s.name)));

  const skills = capabilities
    .filter(c => c.id.startsWith('skill:'))
    .map(c => c.id.slice('skill:'.length))
    .sort();

  const localModels = localModelStores(home);

  return {
    schema: SNAPSHOT_SCHEMA,
    kind: SNAPSHOT_KIND,
    machine: machineName(),
    machine_id: machineId(db),
    platform: platform(),
    arch: arch(),
    captured_at: new Date().toISOString(),
    runtimes: [...runtimeSet].sort(),
    servers,
    capabilities,
    local_models: localModels,
    skills,
    ...(dbOutOfSync ? { db_out_of_sync: true } : {}),
  };
}

/** Writes a machine snapshot JSON file, creating parent directories if needed. */
export function writeMachineSnapshot(
  db: Db,
  outPath: string,
  home = process.env.HOME || '/',
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env
) {
  const snapshot = captureMachineSnapshot(db, home, cwd, env);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(snapshot, null, 2));
  const modelCount = snapshot.local_models.reduce((sum, s) => sum + s.models.length, 0);
  return {
    wrote: outPath,
    machine: snapshot.machine,
    machine_id: snapshot.machine_id,
    servers: snapshot.servers.length,
    capabilities: snapshot.capabilities.length,
    local_models: modelCount,
    skills: snapshot.skills.length,
    ...(snapshot.db_out_of_sync ? { db_out_of_sync: true } : {}),
    note: snapshot.db_out_of_sync
      ? 'Secret-free snapshot written. Some enabled servers are missing from the local graph DB; run `ambit seed` first so capabilities and skills match disk.'
      : 'Secret-free snapshot written. Home paths are normalized to ~ and env vars carry only names, styles, and set/unset status.',
  };
}

function splitList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

/** Loads ignore patterns from AMBIT_DRIFT_IGNORE, ~/.config/ambit/drift-ignore.json, and CLI flag. */
export function loadIgnoreConfig(
  home = process.env.HOME || '/',
  cliIgnore?: string
): DriftIgnoreConfig {
  const config: Required<DriftIgnoreConfig> = {
    servers: [],
    capabilities: [],
    skills: [],
    models: [],
  };

  const file =
    process.env.AMBIT_DRIFT_IGNORE || join(home, '.config', 'ambit', 'drift-ignore.json');
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (Array.isArray(parsed)) {
        const list = parsed.filter(
          (x): x is string => typeof x === 'string' && x.trim().length > 0
        );
        config.servers.push(...list);
        config.capabilities.push(...list);
      } else if (parsed && typeof parsed === 'object') {
        for (const key of ['servers', 'capabilities', 'skills', 'models'] as const) {
          if (Array.isArray(parsed[key])) {
            config[key].push(
              ...parsed[key].filter((x: unknown): x is string => typeof x === 'string')
            );
          }
        }
      }
    } catch {
      /* malformed ignore file is skipped */
    }
  }

  for (const pat of splitList(cliIgnore)) {
    config.servers.push(pat);
    config.capabilities.push(pat);
    config.skills.push(pat);
    config.models.push(pat);
  }

  return config;
}

/** Case-insensitive exact or `*` glob matcher. */
export function matchesIgnore(name: string, patterns: string[] = []): boolean {
  const target = name.toLowerCase();
  for (const pat of patterns) {
    const clean = pat.trim().toLowerCase();
    if (!clean) continue;
    if (!clean.includes('*')) {
      if (target === clean) return true;
      continue;
    }
    const escaped = clean.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    if (new RegExp(`^${escaped}$`).test(target)) return true;
  }
  return false;
}

function isValidSnapshot(value: unknown): value is MachineSnapshot {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return v.kind === SNAPSHOT_KIND && v.schema === SNAPSHOT_SCHEMA && Array.isArray(v.servers);
}

/** Loads a machine snapshot from a file or the newest other-machine snapshot in a directory. */
export function loadMachineSnapshot(
  pathOrDir: string,
  localMachine: string,
  options: { localMachineId?: string; targetMachine?: string } = {}
):
  | { ok: true; snapshot: MachineSnapshot; source: string; other_machines?: string[] }
  | { ok: false; error: string } {
  if (!existsSync(pathOrDir)) {
    return { ok: false, error: `Snapshot path does not exist: ${pathOrDir}` };
  }
  const isSelf = (snap: MachineSnapshot) => {
    if (snap.machine_id && options.localMachineId) {
      return snap.machine_id === options.localMachineId;
    }
    return snap.machine === localMachine;
  };
  const st = statSync(pathOrDir);
  if (st.isDirectory()) {
    const candidates: { snapshot: MachineSnapshot; source: string }[] = [];
    for (const file of readdirSync(pathOrDir)) {
      if (!file.endsWith('.json')) continue;
      const full = join(pathOrDir, file);
      try {
        if (!statSync(full).isFile()) continue;
        const parsed = JSON.parse(readFileSync(full, 'utf8'));
        if (isValidSnapshot(parsed) && !isSelf(parsed)) {
          candidates.push({ snapshot: parsed, source: full });
        }
      } catch {
        /* ignore unreadable or unrelated json files */
      }
    }
    if (!candidates.length) {
      return {
        ok: false,
        error: `No snapshot from another machine found in ${pathOrDir}.`,
      };
    }
    candidates.sort((a, b) => b.snapshot.captured_at.localeCompare(a.snapshot.captured_at));

    let chosen = candidates[0];
    if (options.targetMachine) {
      const wanted = options.targetMachine.trim().toLowerCase();
      const match =
        candidates.find(c => c.snapshot.machine.toLowerCase() === wanted) ??
        candidates.find(
          c =>
            c.snapshot.machine.toLowerCase().includes(wanted) ||
            basename(c.source, '.json').toLowerCase() === wanted
        );
      if (!match) {
        const names = [...new Set(candidates.map(c => c.snapshot.machine))].sort().join(', ');
        return {
          ok: false,
          error: `No snapshot matching "${options.targetMachine}" in ${pathOrDir}. Available: ${names}.`,
        };
      }
      chosen = match;
    }

    const others = [
      ...new Set(
        candidates
          .filter(c => c.source !== chosen.source)
          .map(c => c.snapshot.machine)
          .filter(m => m !== chosen.snapshot.machine)
      ),
    ].sort();

    return {
      ok: true,
      snapshot: chosen.snapshot,
      source: chosen.source,
      ...(others.length ? { other_machines: others } : {}),
    };
  }

  try {
    const parsed = JSON.parse(readFileSync(pathOrDir, 'utf8'));
    if (!isValidSnapshot(parsed)) {
      return {
        ok: false,
        error: `${pathOrDir} is not a valid Ambit machine snapshot (schema ${SNAPSHOT_SCHEMA}).`,
      };
    }
    return { ok: true, snapshot: parsed, source: pathOrDir };
  } catch (e: any) {
    return { ok: false, error: `Could not read ${pathOrDir}: ${e?.message || e}` };
  }
}

function canonicalTarget(s: SnapshotServer): string {
  const raw = targetOfServer(s);
  if (s.transport === 'remote') return raw;
  return raw.replace(/(?:^|\s)\/(?:opt\/homebrew|usr\/local)\/bin\//g, m =>
    m.replace(/\/(?:opt\/homebrew|usr\/local)\/bin\//, '<brew>/bin/')
  );
}

function summarizeGroup(list: SnapshotServer[]): MachineServerSummary[] {
  const bySignature = new Map<string, { server: SnapshotServer; runtimes: Set<string> }>();
  for (const s of list) {
    const target = targetOfServer(s);
    const envSig = JSON.stringify(
      Object.entries(s.env)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, v.style])
    );
    const sig = `${s.enabled}|${s.transport}|${target}|${envSig}`;
    const existing = bySignature.get(sig);
    if (existing) {
      existing.runtimes.add(s.runtime);
    } else {
      bySignature.set(sig, { server: s, runtimes: new Set([s.runtime]) });
    }
  }
  return [...bySignature.values()]
    .map(({ server, runtimes }) => ({
      name: server.name,
      runtimes: [...runtimes].sort(),
      enabled: server.enabled,
      transport: server.transport,
      target: targetOfServer(server),
    }))
    .sort((a, b) => a.runtimes.join(',').localeCompare(b.runtimes.join(',')));
}

function primarySignature(list: SnapshotServer[]) {
  const enabled = new Set(list.map(s => s.enabled));
  const transports = new Set(list.map(s => s.transport));
  const targets = new Set(list.map(s => canonicalTarget(s)));
  const runtimes = [...new Set(list.map(s => s.runtime))].sort();
  const envStyles = new Set<string>();
  const headerStyles = new Set<string>();
  for (const s of list) {
    for (const [k, v] of Object.entries(s.env)) envStyles.add(`${k}:${v.style}`);
    for (const [k, v] of Object.entries(s.headers ?? {})) headerStyles.add(`${k}:${v.style}`);
  }
  return {
    enabled: [...enabled].sort().join(','),
    transports: [...transports].sort().join(','),
    targets: [...targets].sort().join('|'),
    runtimes,
    envStyles: [...envStyles].sort().join(','),
    headerStyles: [...headerStyles].sort().join(','),
  };
}

/** Returns true when a comparison report contains any non-ignored drift. */
export function hasMachineDrift(report: MachineDriftReport): boolean {
  const s = report.summary;
  return (
    s.servers_only_remote > 0 ||
    s.servers_only_local > 0 ||
    s.servers_diverged > 0 ||
    s.env_missing_local > 0 ||
    s.capabilities_only_remote > 0 ||
    s.capabilities_only_local > 0 ||
    s.capabilities_broken_here > 0 ||
    s.capabilities_unverified_here > 0 ||
    s.skills_only_remote > 0 ||
    s.models_only_remote > 0 ||
    report.skills.only_local.length > 0 ||
    report.local_models.only_local.length > 0
  );
}

const isReached = (state: string) => (REACHED_STATES as readonly string[]).includes(state);
const isProven = (lifecycle: string) => (PROVEN as readonly string[]).includes(lifecycle);

function modelList(snapshot: MachineSnapshot): string[] {
  const out: string[] = [];
  for (const store of snapshot.local_models ?? []) {
    for (const model of store.models) {
      out.push(`${store.label}: ${model}`);
    }
  }
  return out.sort();
}

/** Compares this machine's snapshot against another machine's snapshot. */
export function compareMachines(
  local: MachineSnapshot,
  remote: MachineSnapshot,
  ignore: DriftIgnoreConfig = {},
  remoteSource = '',
  options: { localEnv?: NodeJS.ProcessEnv; otherMachines?: string[] } = {}
): MachineDriftReport {
  const ignored: string[] = [];

  const groupServers = (list: SnapshotServer[]) => {
    const map = new Map<string, SnapshotServer[]>();
    for (const s of list) {
      const key = normalizeServerKey(s.name);
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(s);
    }
    return map;
  };

  const localServers = groupServers(local.servers);
  const remoteServers = groupServers(remote.servers);
  const allServerKeys = [...new Set([...localServers.keys(), ...remoteServers.keys()])].sort();

  const onlyRemote: MachineServerSummary[] = [];
  const onlyLocal: MachineServerSummary[] = [];
  const diverged: MachineServerDiff[] = [];
  const envMissingMap = new Map<string, Set<string>>();
  let touchesGuiRuntime = false;

  for (const key of allServerKeys) {
    const loc = localServers.get(key) ?? [];
    const rem = remoteServers.get(key) ?? [];
    const displayName = rem[0]?.name ?? loc[0]?.name ?? key;
    if (matchesIgnore(displayName, ignore.servers) || matchesIgnore(key, ignore.servers)) {
      ignored.push(`server:${displayName}`);
      continue;
    }

    // Track referenced env vars (from env and headers) set on remote and unset locally,
    // including for servers that exist only on the remote machine.
    const remoteSetVars = new Set<string>();
    const localUnsetVars = new Set<string>();
    for (const s of rem) {
      for (const entry of [...Object.values(s.env), ...Object.values(s.headers ?? {})]) {
        if (entry.style === 'ref' && entry.var_name && entry.set === true) {
          remoteSetVars.add(entry.var_name);
        }
      }
    }
    for (const s of loc) {
      for (const entry of [...Object.values(s.env), ...Object.values(s.headers ?? {})]) {
        if (entry.style === 'ref' && entry.var_name && entry.set === false) {
          localUnsetVars.add(entry.var_name);
        }
      }
    }
    for (const varName of remoteSetVars) {
      const missingInLocalBlock = localUnsetVars.has(varName);
      const missingInLocalEnv = !loc.length && options.localEnv && !options.localEnv[varName];
      if (missingInLocalBlock || missingInLocalEnv) {
        if (!envMissingMap.has(varName)) envMissingMap.set(varName, new Set());
        envMissingMap.get(varName)!.add(displayName);
        if ([...rem, ...loc].some(s => GUI_RUNTIMES.has(s.runtime))) {
          touchesGuiRuntime = true;
        }
      }
    }

    if (!loc.length) {
      onlyRemote.push(...summarizeGroup(rem));
      continue;
    }
    if (!rem.length) {
      onlyLocal.push(...summarizeGroup(loc));
      continue;
    }

    const ls = primarySignature(loc);
    const rs = primarySignature(rem);
    const differences: string[] = [];
    if (ls.enabled !== rs.enabled) differences.push('enabled state differs');
    if (ls.transports !== rs.transports) differences.push('transport differs');
    if (ls.targets !== rs.targets) differences.push('command, args, or URL differ');
    if (ls.runtimes.join(',') !== rs.runtimes.join(',')) {
      differences.push(
        `runtimes differ (here: ${ls.runtimes.join(', ')}; there: ${rs.runtimes.join(', ')})`
      );
    }
    if (ls.envStyles !== rs.envStyles) differences.push('env var keys or style differ');
    if (ls.headerStyles !== rs.headerStyles) differences.push('headers differ');

    if (differences.length) {
      diverged.push({
        name: displayName,
        differences,
        local: summarizeGroup(loc),
        remote: summarizeGroup(rem),
      });
    }
  }

  // Curated combo capabilities.
  const localCaps = new Map(
    local.capabilities.filter(c => c.id.startsWith('combo:')).map(c => [c.id, c])
  );
  const remoteCaps = new Map(
    remote.capabilities.filter(c => c.id.startsWith('combo:')).map(c => [c.id, c])
  );
  const allCapIds = [...new Set([...localCaps.keys(), ...remoteCaps.keys()])].sort();

  const capsOnlyRemote: { id: string; name: string }[] = [];
  const capsOnlyLocal: { id: string; name: string }[] = [];
  const capsBrokenHere: MachineDriftReport['capabilities']['broken_here'] = [];
  const capsUnverifiedHere: MachineDriftReport['capabilities']['unverified_here'] = [];

  for (const id of allCapIds) {
    const lc = localCaps.get(id);
    const rc = remoteCaps.get(id);
    const name = rc?.name ?? lc?.name ?? id;
    const bareId = id.replace(/^combo:/, '');
    if (
      matchesIgnore(id, ignore.capabilities) ||
      matchesIgnore(bareId, ignore.capabilities) ||
      matchesIgnore(name, ignore.capabilities)
    ) {
      ignored.push(id);
      continue;
    }

    const lReached = lc ? isReached(lc.state) : false;
    const rReached = rc ? isReached(rc.state) : false;

    if (rReached && !lReached) {
      capsOnlyRemote.push({ id, name });
    } else if (lReached && !rReached) {
      capsOnlyLocal.push({ id, name });
    } else if (lReached && rReached && lc && rc) {
      if (usable(rc.lifecycle) && !usable(lc.lifecycle)) {
        capsBrokenHere.push({
          id,
          name,
          remote_lifecycle: rc.lifecycle,
          local_lifecycle: lc.lifecycle,
        });
      } else if (isProven(rc.lifecycle) && usable(lc.lifecycle) && !isProven(lc.lifecycle)) {
        capsUnverifiedHere.push({
          id,
          name,
          remote_lifecycle: rc.lifecycle,
          local_lifecycle: lc.lifecycle,
        });
      }
    }
  }

  // Skills.
  const localSkills = new Set(local.skills ?? []);
  const remoteSkills = new Set(remote.skills ?? []);
  const skillsOnlyRemote: string[] = [];
  const skillsOnlyLocal: string[] = [];
  for (const s of [...new Set([...localSkills, ...remoteSkills])].sort()) {
    if (matchesIgnore(s, ignore.skills)) {
      ignored.push(`skill:${s}`);
      continue;
    }
    if (remoteSkills.has(s) && !localSkills.has(s)) skillsOnlyRemote.push(s);
    else if (localSkills.has(s) && !remoteSkills.has(s)) skillsOnlyLocal.push(s);
  }

  // Local models.
  const localModels = new Set(modelList(local));
  const remoteModels = new Set(modelList(remote));
  const modelsOnlyRemote: string[] = [];
  const modelsOnlyLocal: string[] = [];
  for (const m of [...new Set([...localModels, ...remoteModels])].sort()) {
    const bare = m.split(': ').slice(1).join(': ');
    if (matchesIgnore(m, ignore.models) || matchesIgnore(bare, ignore.models)) {
      ignored.push(`model:${m}`);
      continue;
    }
    if (remoteModels.has(m) && !localModels.has(m)) modelsOnlyRemote.push(m);
    else if (localModels.has(m) && !remoteModels.has(m)) modelsOnlyLocal.push(m);
  }

  const envMissing = [...envMissingMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([var_name, servers]) => ({ var_name, servers: [...servers].sort() }));

  const capturedMs = Date.parse(remote.captured_at);
  const ageDays = Number.isFinite(capturedMs)
    ? Math.max(0, Math.floor((Date.now() - capturedMs) / 86_400_000))
    : undefined;
  const remoteStale = ageDays !== undefined && ageDays >= STALE_SNAPSHOT_DAYS;
  const guiEnvCaveat =
    local.platform === 'darwin' && envMissing.length > 0 && touchesGuiRuntime
      ? 'On macOS, GUI apps (Cursor, Claude Desktop, Windsurf, VS Code) do not inherit ~/.zshrc env vars unless set via launchctl or their own config.'
      : undefined;

  return {
    local_machine: local.machine,
    remote_machine: remote.machine,
    remote_captured_at: remote.captured_at,
    ...(ageDays !== undefined ? { remote_age_days: ageDays } : {}),
    ...(remoteStale ? { remote_stale: true } : {}),
    remote_source: remoteSource,
    ...(options.otherMachines?.length ? { other_machines: options.otherMachines } : {}),
    ...(local.db_out_of_sync ? { db_out_of_sync: true } : {}),
    ...(guiEnvCaveat ? { gui_env_caveat: guiEnvCaveat } : {}),
    summary: {
      servers_only_remote: onlyRemote.length,
      servers_only_local: onlyLocal.length,
      servers_diverged: diverged.length,
      env_missing_local: envMissing.length,
      capabilities_only_remote: capsOnlyRemote.length,
      capabilities_only_local: capsOnlyLocal.length,
      capabilities_broken_here: capsBrokenHere.length,
      capabilities_unverified_here: capsUnverifiedHere.length,
      skills_only_remote: skillsOnlyRemote.length,
      models_only_remote: modelsOnlyRemote.length,
      ignored_count: ignored.length,
    },
    servers: {
      only_remote: onlyRemote,
      only_local: onlyLocal,
      diverged,
    },
    env_missing: envMissing,
    capabilities: {
      only_remote: capsOnlyRemote,
      only_local: capsOnlyLocal,
      broken_here: capsBrokenHere,
      unverified_here: capsUnverifiedHere,
    },
    skills: { only_remote: skillsOnlyRemote, only_local: skillsOnlyLocal },
    local_models: { only_remote: modelsOnlyRemote, only_local: modelsOnlyLocal },
    ignored: ignored.sort(),
  };
}
