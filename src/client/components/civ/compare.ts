/**
 * Two-machine overlay logic for comparing this map against a second machine's
 * snapshot (`ambit drift --snapshot`) or redacted JSON share (`ambit share --json`).
 *
 * Pure and DOM-free so both the map renderer and unit tests share one rule.
 */
import type { Item } from '../../utils/configImporter';
import { isFailing } from './layout.ts';

export type CompareStatus =
  | 'both'
  | 'only-here'
  | 'only-there'
  | 'broken-here'
  | 'broken-there'
  | 'broken-both'
  | 'neither';

export interface ComparedMachine {
  name: string;
  capturedAt?: string;
  stale?: boolean;
  serverCount?: number;
  nodes: Map<string, { state: string; lifecycle: string }>;
}

const REMOTE_REACHED_STATES = new Set(['active', 'built', 'unlocked', 'reached']);
const STALE_DAYS_MS = 14 * 86_400_000;

export const COMPARE_FILL: Record<CompareStatus, string> = {
  both: 'var(--ok)',
  'only-here': 'var(--accent)',
  'only-there': 'var(--warn)',
  'broken-here': 'var(--error)',
  'broken-there': 'var(--warn)',
  'broken-both': 'var(--error)',
  neither: 'var(--bg-canvas)',
};

export const COMPARE_SYM: Record<CompareStatus, string> = {
  both: '=',
  'only-here': '+',
  'only-there': '↓',
  'broken-here': '!',
  'broken-there': '!',
  'broken-both': '!',
  neither: '',
};

export const COMPARE_LABEL: Record<CompareStatus, string> = {
  both: 'Reached on both',
  'only-here': 'Only on this machine',
  'only-there': 'Only on other machine',
  'broken-here': 'Works there, failing here',
  'broken-there': 'Works here, failing there',
  'broken-both': 'Failing on both',
  neither: 'Unreached on both',
};

function isStaleTimestamp(iso?: string): boolean {
  if (!iso) return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && Date.now() - ms >= STALE_DAYS_MS;
}

/** Parses a machine snapshot JSON or a redacted `ambit share --json` payload. */
export function parseCompareSnapshot(
  raw: string
): { ok: true; machine: ComparedMachine } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'That file is not valid JSON.' };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'Expected a JSON object from ambit drift --snapshot or share.' };
  }
  const obj = parsed as Record<string, unknown>;

  if (obj.kind === 'ambit-machine-snapshot' && Array.isArray(obj.capabilities)) {
    const nodes = new Map<string, { state: string; lifecycle: string }>();
    let comboCount = 0;
    for (const c of obj.capabilities) {
      if (c && typeof c === 'object' && typeof (c as Record<string, unknown>).id === 'string') {
        const row = c as Record<string, unknown>;
        const id = String(row.id);
        if (id.startsWith('combo:')) comboCount++;
        nodes.set(id, {
          state: typeof row.state === 'string' ? row.state : 'locked',
          lifecycle: typeof row.lifecycle === 'string' ? row.lifecycle : 'unknown',
        });
      }
    }
    if (comboCount === 0) {
      return {
        ok: false,
        error: 'That snapshot holds no capabilities yet. Run ambit seed before capturing it.',
      };
    }
    const name =
      typeof obj.machine === 'string' && obj.machine.trim() ? obj.machine.trim() : 'Other machine';
    const capturedAt = typeof obj.captured_at === 'string' ? obj.captured_at : undefined;
    const serverCount = Array.isArray(obj.servers) ? obj.servers.length : undefined;
    return {
      ok: true,
      machine: {
        name,
        ...(capturedAt ? { capturedAt, stale: isStaleTimestamp(capturedAt) } : {}),
        ...(serverCount !== undefined ? { serverCount } : {}),
        nodes,
      },
    };
  }

  if (Array.isArray(obj.nodes)) {
    const nodes = new Map<string, { state: string; lifecycle: string }>();
    let comboCount = 0;
    for (const n of obj.nodes) {
      if (n && typeof n === 'object' && typeof (n as Record<string, unknown>).id === 'string') {
        const row = n as Record<string, unknown>;
        const id = String(row.id);
        if (id.startsWith('combo:')) comboCount++;
        nodes.set(id, {
          state: typeof row.state === 'string' ? row.state : 'locked',
          lifecycle: typeof row.lifecycle === 'string' ? row.lifecycle : 'unknown',
        });
      }
    }
    if (comboCount === 0) {
      return {
        ok: false,
        error: 'That snapshot holds no capabilities yet. Run ambit seed before capturing it.',
      };
    }
    return { ok: true, machine: { name: 'Other machine', nodes } };
  }

  return {
    ok: false,
    error: 'Unrecognized file. Use `ambit drift --snapshot <file>` or `ambit share --json`.',
  };
}

/** Classifies a local map node against the loaded second machine. */
export function compareNodeStatus(local: Item, remote: ComparedMachine): CompareStatus {
  const localReached = local.status === 'built';
  const localBroken = isFailing(local);
  const remoteNode = remote.nodes.get(local.id);
  const remoteReached = remoteNode ? REMOTE_REACHED_STATES.has(remoteNode.state) : false;
  const remoteBroken = remoteNode?.lifecycle === 'broken';

  if (localReached && remoteReached) {
    if (localBroken && remoteBroken) return 'broken-both';
    if (localBroken && !remoteBroken) return 'broken-here';
    if (!localBroken && remoteBroken) return 'broken-there';
    return 'both';
  }
  if (localReached && !remoteReached) return 'only-here';
  if (!localReached && remoteReached) return 'only-there';
  return 'neither';
}

/** Summarizes comparison counts across visible curated tree nodes. */
export function compareSummary(items: Item[], remote: ComparedMachine) {
  let both = 0;
  let onlyHere = 0;
  let onlyThere = 0;
  let brokenHere = 0;
  let brokenThere = 0;
  let brokenBoth = 0;
  for (const item of items) {
    if (item.type !== 'possibility') continue;
    const status = compareNodeStatus(item, remote);
    if (status === 'both') both++;
    else if (status === 'only-here') onlyHere++;
    else if (status === 'only-there') onlyThere++;
    else if (status === 'broken-here') brokenHere++;
    else if (status === 'broken-there') brokenThere++;
    else if (status === 'broken-both') brokenBoth++;
  }
  return { both, onlyHere, onlyThere, brokenHere, brokenThere, brokenBoth };
}
