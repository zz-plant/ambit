import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** The graph beside the code — how a git checkout has always stored it. */
export const REPO_DB_PATH = join(__dirname, '..', '..', 'toolchain-viz.db');

/** The home directory: Windows sets USERPROFILE and no HOME. The plugins transcribe this. */
function homeDir(): string {
  return process.env.HOME || process.env.USERPROFILE || '.';
}

/**
 * Where an installed copy keeps the graph: `~/.local/share/ambit/graph.db`,
 * or `$XDG_DATA_HOME/ambit/graph.db`.
 */
export function userDbPath(): string {
  const base = process.env.XDG_DATA_HOME || join(homeDir(), '.local', 'share');
  return join(base, 'ambit', 'graph.db');
}

/**
 * The graph database, written by `bootstrap.sh` and `engine.ts seed`.
 *
 * The engine, the MCP server and the visualizer API each used to carry their
 * own default — package root, `~/.config/opencode/`, and the process's cwd
 * respectively. A correctly seeded install queried over MCP therefore reported
 * an empty environment, which is the exact failure this project exists to
 * prevent. One resolver, imported by all three.
 *
 * Resolution order, and why:
 *
 *   1. AMBIT_DB or TOOLCHAIN_DB — an explicit choice always wins.
 *   2. A graph that already exists next to the code, so no one's history moves
 *      out from under them on upgrade.
 *   3. A git checkout keeps its graph in the checkout, where contributors and
 *      `bootstrap.sh` have always found it.
 *   4. Otherwise `~/.local/share/ambit/graph.db`. An installed copy must not
 *      store data inside its own install directory: under Homebrew that is the
 *      Cellar, which `brew upgrade` deletes — and the ledger, the verification
 *      evidence and the recorded deficits take months to accumulate and cannot
 *      be rebuilt by re-seeding.
 */
/**
 * Where the Claude Code hooks leave what a session did, for the engine to read
 * into whichever graph it opens next. Apart from the graph on purpose: the
 * hook runs from Claude Code's plugin cache and cannot know whether the graph
 * it should feed is an installed copy's or a checkout's. The hook scripts in
 * plugins/claude-code/ambit/scripts/spool.mjs and plugins/cursor/ambit-ledger.mjs
 * both transcribe this, and both write to this one file, which keeps the name
 * of the runtime that wrote to it first; a Cursor line says `src: "cursor"`.
 */
export function spoolPath(): string {
  if (process.env.AMBIT_SPOOL) return process.env.AMBIT_SPOOL;
  const base = process.env.XDG_STATE_HOME || join(homeDir(), '.local', 'state');
  return join(base, 'ambit', 'claude-code.jsonl');
}

/**
 * Where the OpenCode tracker leaves the configuration changes it saw, for the
 * engine to read into whichever graph it opens next. Apart from the graph for
 * the reason the Claude Code spool is: the plugin runs from OpenCode's plugins
 * directory, and a graph it guessed from there was the wrong one for a
 * checkout, and for anyone with an old `~/.config/opencode/toolchain-viz.db`,
 * the old default it kept finding beside itself. plugins/ambit-tracker.js
 * transcribes this.
 */
export function trackerSpoolPath(): string {
  if (process.env.AMBIT_TRACKER_SPOOL) return process.env.AMBIT_TRACKER_SPOOL;
  const base = process.env.XDG_STATE_HOME || join(homeDir(), '.local', 'state');
  return join(base, 'ambit', 'opencode-config.jsonl');
}

/** Warning returned when the SQLite graph path sits inside a cloud-synced folder. */
export interface SyncedFolderWarning {
  service: string;
  path: string;
  message: string;
}

const SYNCED_FOLDERS: readonly [RegExp, string][] = [
  [/\/library\/mobile documents\/|\/icloud drive\//i, 'iCloud Drive'],
  [/\/library\/cloudstorage\/dropbox|\/dropbox\//i, 'Dropbox'],
  [/\/library\/cloudstorage\/googledrive|\/google drive\//i, 'Google Drive'],
  [/\/library\/cloudstorage\/onedrive|\/onedrive\//i, 'OneDrive'],
  [/\/library\/cloudstorage\/box|\/box\//i, 'Box'],
];

const CLOUD_STORAGE_RE = /\/library\/cloudstorage\/([^/]+)/i;

function normalizeCloudStorageName(folder: string): string {
  const lower = folder.toLowerCase();
  if (lower.startsWith('dropbox')) return 'Dropbox';
  if (lower.startsWith('googledrive')) return 'Google Drive';
  if (lower.startsWith('onedrive')) return 'OneDrive';
  if (lower.startsWith('box')) return 'Box';
  return folder.replace(/[-_]/g, ' ');
}

function findSyncthingRoot(dbPath: string): boolean {
  let dir = dirname(dbPath);
  for (let i = 0; i < 16; i++) {
    if (existsSync(join(dir, '.stfolder'))) return true;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

/**
 * Checks whether a SQLite graph path sits inside a cloud-synced folder where
 * concurrent edits from two machines risk corruption or clobbered state.
 */
export function syncedFolderWarning(dbPath: string): SyncedFolderWarning | null {
  const normalized = dbPath.replace(/\\/g, '/');
  for (const [pattern, service] of SYNCED_FOLDERS) {
    if (pattern.test(normalized)) {
      return {
        service,
        path: dbPath,
        message: `SQLite graph (${dbPath}) is inside ${service}. Cloud sync can corrupt or overwrite SQLite across two machines; keep the graph local (~/.local/share/ambit/graph.db) and share per-machine snapshots with \`ambit drift --snapshot <folder>/<host>.json\`.`,
      };
    }
  }
  const cloudMatch = CLOUD_STORAGE_RE.exec(normalized);
  if (cloudMatch?.[1]) {
    const service = normalizeCloudStorageName(cloudMatch[1]);
    return {
      service,
      path: dbPath,
      message: `SQLite graph (${dbPath}) is inside ${service}. Cloud sync can corrupt or overwrite SQLite across two machines; keep the graph local (~/.local/share/ambit/graph.db) and share per-machine snapshots with \`ambit drift --snapshot <folder>/<host>.json\`.`,
    };
  }
  if (findSyncthingRoot(dbPath)) {
    return {
      service: 'Syncthing',
      path: dbPath,
      message: `SQLite graph (${dbPath}) is inside a Syncthing folder (.stfolder detected). Cloud sync can corrupt or overwrite SQLite across two machines; keep the graph local (~/.local/share/ambit/graph.db) and share per-machine snapshots with \`ambit drift --snapshot <folder>/<host>.json\`.`,
    };
  }
  return null;
}

export function resolveDbPath(opts: { create?: boolean } = {}): string {
  const explicit = process.env.AMBIT_DB || process.env.TOOLCHAIN_DB;
  if (explicit) return explicit;
  if (existsSync(REPO_DB_PATH)) return REPO_DB_PATH;
  if (existsSync(join(__dirname, '..', '..', '.git'))) return REPO_DB_PATH;

  const userPath = userDbPath();
  // A reader that must write nothing, `ambit statusline`, asks with
  // `create: false` and gets the same answer without the directory made for it.
  if (opts.create !== false) mkdirSync(dirname(userPath), { recursive: true });
  return userPath;
}
