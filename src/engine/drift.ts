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
import { configDefault } from './paths.ts';
import { claudeConfigPath, mcpServersIn } from './claude-code.ts';
import { discoverMcpClients } from './mcp-clients.ts';
import { launchOf } from './weight.ts';
import { mcpEntries, parseJsonc } from '../shared/opencode.ts';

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

export interface DriftReport {
  total_servers: number;
  multi_runtime: number;
  diverged: number;
  shadowed: number;
  servers: DriftedServer[];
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

/** Compares server definitions across runtimes and project overrides. */
export function driftReport(home = process.env.HOME || '/', cwd = process.cwd()): DriftReport {
  const entries = collectServerEntries(home, cwd);
  const byName = new Map<string, ServerEntry[]>();
  for (const e of entries) {
    if (!byName.has(e.name)) byName.set(e.name, []);
    byName.get(e.name)!.push(e);
  }

  const servers: DriftedServer[] = [];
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

    servers.push({
      name,
      status,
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

  return {
    total_servers: byName.size,
    multi_runtime: servers.length,
    diverged: servers.filter(s => s.status === 'diverged').length,
    shadowed: servers.filter(s => s.status === 'shadowed').length,
    servers,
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
