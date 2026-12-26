/**
 * Failures the runtime already reports, turned into deficits nobody had to
 * remember to record. Roadmap §12.2.
 *
 * `ambit record` has always existed and has always depended on a person or an
 * agent stopping to use it. That is the wrong moment to ask: work is blocked,
 * the human is watching, and recording the block is the least urgent thing in
 * the room. So the ledger stayed empty, and every report that reads it —
 * deficits, attention, opportunities — opened by saying nothing had been
 * observed.
 *
 * Nothing here reads free text for meaning. The signals are the ones a runtime
 * states outright: a non-zero exit with a shell's own message for a missing
 * binary, an MCP error kind, a permission refusal. Anything else is recorded as
 * `unclassified` rather than guessed at, because a wrong classification is
 * worse than an honest count.
 */
import type { Db } from './db.ts';
import { loadTechTree, recordingHint } from './paths.ts';
import { type BLOCK_CLASSES, blockedAction } from './plan/deficits.ts';
import { builtInTool } from './tool-names.ts';
import { DEFAULT_WINDOW_DAYS } from './vocabulary.ts';

type BlockClass = (typeof BLOCK_CLASSES)[number];

/**
 * What a runtime hands over. Every field is optional because every runtime
 * reports a different subset, and a signal with only an exit code is still
 * worth counting.
 */
interface RawFailure {
  /** Which bridge observed it — `opencode`, `claude-code`, `api`. */
  source?: string;
  sessionId?: string;
  /** When it failed, for a failure recorded after the fact; now when absent. */
  at?: string;
  /** The tool or command that failed, as the runtime names it. */
  tool?: string;
  exitCode?: number | null;
  /** stderr, an MCP error message, a runtime's refusal text. */
  message?: string;
  /** An error kind the runtime states rather than one inferred from text. */
  errorKind?: string;
  /** A capability id, when the caller already knows it. */
  capabilityId?: string;
}

/**
 * The signals, in the order they are tested, each with the §6 class it means.
 *
 * These match what a shell, a package manager or an MCP client *emits*, not
 * what a failure is about. `command not found` is a missing tool whatever the
 * command was trying to do; `EACCES` is a permission whoever asked for it.
 * Order matters only where two could match — a permission error mentioning a
 * missing file is a permission error.
 */
const SIGNALS: Array<{ re: RegExp; signal: string; class: BlockClass }> = [
  {
    re: /\bcommand not found\b|\bnot found\b.*\bcommand\b/i,
    signal: 'command-not-found',
    class: 'tool',
  },
  { re: /\bENOENT\b|no such file or directory/i, signal: 'enoent', class: 'tool' },
  {
    re: /\bexecutable file not found\b|is not recognized as an internal/i,
    signal: 'no-executable',
    class: 'tool',
  },
  {
    re: /\bEACCES\b|permission denied|operation not permitted/i,
    signal: 'permission-denied',
    class: 'permission',
  },
  {
    re: /\b(401|403)\b|unauthorized|forbidden|requires? authentication|invalid (api )?key|not authoris?ed/i,
    signal: 'unauthorized',
    class: 'permission',
  },
  {
    re: /\bECONNREFUSED\b|connection refused|\bEHOSTUNREACH\b|\bENOTFOUND\b|could not resolve host/i,
    signal: 'unreachable',
    class: 'infrastructure',
  },
  {
    re: /\bETIMEDOUT\b|\btimed? ?out\b|deadline exceeded/i,
    signal: 'timeout',
    class: 'infrastructure',
  },
  {
    re: /\b(429|5\d\d)\b|rate limit|too many requests|service unavailable|internal server error/i,
    signal: 'upstream-error',
    class: 'reliability',
  },
  {
    re: /\bENOSPC\b|no space left|out of memory|\bOOM\b/i,
    signal: 'resource-exhausted',
    class: 'infrastructure',
  },
  {
    re: /tool .* not found|unknown tool|no such tool|method not found/i,
    signal: 'no-such-tool',
    class: 'tool',
  },
];

/**
 * The class an error kind states outright, when a runtime states one.
 *
 * A runtime that names its own error is a better source than a regex over its
 * message, so these are checked first.
 */
const ERROR_KINDS: Record<string, BlockClass> = {
  permission_denied: 'permission',
  permission: 'permission',
  unauthorized: 'permission',
  forbidden: 'permission',
  not_found: 'tool',
  tool_not_found: 'tool',
  missing_tool: 'tool',
  network: 'infrastructure',
  unreachable: 'infrastructure',
  timeout: 'infrastructure',
  rate_limit: 'reliability',
  server_error: 'reliability',
};

/**
 * What kind of failure this is, or nothing.
 *
 * Returns null for a failure whose shape says nothing — a test that failed, a
 * compile error, an agent's own mistake. Those are work, not capability
 * deficits, and counting them would drown the signal this exists to find.
 */
function classifySignal(input: RawFailure): { class: BlockClass; signal: string } | null {
  const kind = input.errorKind?.toLowerCase().replace(/[\s-]/g, '_');
  if (kind && ERROR_KINDS[kind]) return { class: ERROR_KINDS[kind], signal: kind };
  const text = input.message || '';
  if (text) {
    for (const s of SIGNALS) {
      if (s.re.test(text)) return { class: s.class, signal: s.signal };
    }
  }
  // A non-zero exit with nothing to read is a failure Ambit cannot classify.
  // 127 is the exception every shell agrees on: the command does not exist.
  if (input.exitCode === 127) return { class: 'tool', signal: 'command-not-found' };
  return null;
}

/** Cached so a session recording forty signals compiles the model's patterns once. */
let detectors: Array<{ id: string; res: RegExp[] }> | null = null;

/**
 * The MCP server name encoded in a tool name, normalized to hyphenated form, or null.
 *
 * Matches:
 * - Claude Code: `mcp__github__create_issue` -> `github`
 * - OpenCode / URI: `github/create_issue`, `mcp:github:create_issue`, `mcp/github/create_issue` -> `github`
 * - Single underscore: `mcp_github_create_issue` -> `github`
 */
function mcpServerName(tool: string): string | null {
  if (!tool) return null;
  const mcpClaude = /^mcp__([^_]+(?:_[^_]+)*?)__/.exec(tool);
  const mcpSlashOrColon = /^(?:mcp[:/])?([a-zA-Z0-9_-]+)[:/][a-zA-Z0-9_-]+$/.exec(tool);
  const mcpUnderscore = /^mcp_([a-zA-Z0-9-]+)_[a-zA-Z0-9_-]+$/.exec(tool);
  const serverCandidate = mcpClaude?.[1] || mcpSlashOrColon?.[1] || mcpUnderscore?.[1];
  return serverCandidate ? serverCandidate.replace(/_/g, '-') : null;
}

/**
 * The capability a tool belongs to, or the entry that supplies it.
 *
 * In order: an MCP tool is its server's entry; a runtime's own tool is what
 * its name means (`builtInTool` in tool-names.ts), and nothing else, so
 * Cursor's `grep_search` is a read of the files here and never Web Research;
 * a tool a runtime registered is its own entry (`tool:steward`); and anything
 * else is matched by the curated model's own `detect` vocabulary.
 *
 * That last is the same matching that turns a config file into a graph, pointed
 * at a tool name instead. Reusing it means attribution cannot drift from
 * detection: if `\bgit\b` is what makes a git MCP server Version Control, it is
 * also what makes a failing `git push` a Version Control deficit.
 */
function attribute(db: Db, tool?: string): string | null {
  if (!tool) return null;
  const known = (id: string) =>
    Boolean(db.prepare('SELECT 1 AS ok FROM capabilities WHERE id = ?').get(id));
  const serverCandidate = mcpServerName(tool);
  if (serverCandidate) {
    const id = `mcp:${serverCandidate}`;
    if (known(id)) return id;
  }
  const own = builtInTool(tool);
  if (own) return known(own.means) ? own.means : null;
  if (known(`tool:${tool.toLowerCase()}`)) return `tool:${tool.toLowerCase()}`;
  if (!detectors) {
    try {
      detectors = (loadTechTree().nodes || [])
        .filter((n: any) => n.detect?.any?.length)
        .map((n: any) => ({
          id: `combo:${n.id}`,
          res: n.detect.any.map((p: string) => new RegExp(p, 'i')),
        }));
    } catch {
      detectors = [];
    }
  }
  for (const d of detectors ?? []) {
    if (d.res.some(re => re.test(tool)) && known(d.id)) return d.id;
  }
  return null;
}

/**
 * Records one observed failure, and — when it can be attributed — the deficit
 * that goes with it.
 *
 * Two writes on purpose. The signal is always kept, so the unattributed count
 * is honest; the `session_learning` row is written only when there is a real
 * capability to hang it on, so `ambit status` and `ambit deficits` keep meaning
 * what they meant. Best-effort throughout: telemetry must never take down the
 * session that produced it.
 */
function captureFailure(db: Db, input: RawFailure) {
  const classified = classifySignal(input);
  if (!classified) return { recorded: false, reason: 'no capability signal in this failure' };

  const capability =
    (input.capabilityId &&
      db.prepare('SELECT 1 AS ok FROM capabilities WHERE id = ?').get(input.capabilityId) &&
      input.capabilityId) ||
    attribute(db, input.tool);

  db.prepare(
    `INSERT INTO failure_signals (source, session_id, tool, class, signal, capability_id, detail, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`
  ).run(
    input.source || 'unknown',
    input.sessionId || null,
    input.tool || null,
    classified.class,
    classified.signal,
    capability,
    (input.message || '').slice(0, 300) || null,
    input.at ?? null
  );

  if (capability) {
    db.prepare(
      `INSERT INTO session_learning (session_id, capability_id, action, outcome_score, notes)
       VALUES (?, ?, ?, 0, ?)`
    ).run(
      input.sessionId || 'observed',
      capability,
      blockedAction(classified.class),
      `${classified.signal}${input.tool ? ` · ${input.tool}` : ''}`
    );
  }

  return {
    recorded: true,
    class: classified.class,
    signal: classified.signal,
    capability: capability || 'unattributed',
  };
}

/**
 * What has been failing, without anyone having recorded anything.
 *
 * The unattributed half is deliberately prominent: a tool failing repeatedly
 * that the model cannot name is a gap in the model, and hiding it would make
 * Ambit look more complete than it is.
 */
function signalReport(db: Db, days = DEFAULT_WINDOW_DAYS) {
  const window = `-${Number(days) > 0 ? Number(days) : DEFAULT_WINDOW_DAYS} days`;
  const total = db
    .prepare("SELECT COUNT(*) AS n FROM failure_signals WHERE timestamp >= datetime('now', ?)")
    .get(window);
  if (!total?.n) {
    return {
      note: `No failure signals observed. A bridge fills the ledger by itself: ${recordingHint(db)}.`,
      observed: 0,
    };
  }
  const byClass = db
    .prepare(
      `SELECT class, signal, COUNT(*) AS times FROM failure_signals
       WHERE timestamp >= datetime('now', ?)
       GROUP BY class, signal ORDER BY times DESC`
    )
    .all(window);
  const unattributed = db
    .prepare(
      `SELECT tool, class, COUNT(*) AS times, MAX(timestamp) AS last_seen FROM failure_signals
       WHERE capability_id IS NULL AND timestamp >= datetime('now', ?)
       GROUP BY tool, class ORDER BY times DESC LIMIT 10`
    )
    .all(window);
  return {
    observed: total.n,
    window_days: Number(days) || 30,
    by_signal: byClass,
    unattributed: unattributed.length ? unattributed : undefined,
    note: unattributed.length
      ? 'Unattributed signals are tools the curated model does not know. Repeated ones are a gap in the model, not in the environment.'
      : undefined,
  };
}

/**
 * Records the deficit behind a refusal, wherever the refusal was asked for.
 *
 * The MCP tool recorded one and the CLI did not, so the same question had
 * different consequences depending on which surface asked it — and the CLI is
 * where a person asks on an agent's behalf, which is exactly the case worth
 * counting. Both call this now.
 */
function recordRefusal(
  db: Db,
  decision: {
    verdict?: string;
    capability?: string;
    action?: string;
    reason?: string;
    missing?: string[];
  },
  tool?: string
) {
  if (decision.verdict !== 'no') return undefined;
  const recorded = captureFailure(db, {
    source: 'can',
    tool: tool || decision.action,
    errorKind: decision.missing?.length ? 'missing_tool' : 'permission_denied',
    message: decision.reason,
    capabilityId: decision.capability,
  });
  return recorded.recorded ? recorded.class : false;
}

/**
 * What one request to a remote MCP server came back with, as the network
 * stated it: a status and its headers, whether the body was JSON-RPC, or the
 * error code the connection failed with. `src/engine/remote-probe.ts` makes
 * the request and reports this; what it means is decided below (rule 8).
 */
interface ProbeAnswer {
  status?: number;
  contentType?: string;
  /** The body parsed as a JSON-RPC message, a result or an error. */
  jsonrpc?: boolean;
  /** The host a redirect named. */
  redirectHost?: string;
  /** Node's code for a connection that failed (`ENOTFOUND`, `ECONNREFUSED`). */
  errorCode?: string;
  timedOut?: boolean;
}

/** What a probe's answer means for the server: `passes` is null where it proves nothing either way. */
interface ProbeVerdict {
  outcome:
    | 'answered'
    | 'asks-sign-in'
    | 'refused'
    | 'redirects'
    | 'not-found'
    | 'not-mcp'
    | 'server-error'
    | 'unreachable'
    | 'timed-out'
    | 'unclassified';
  passes: boolean | null;
  says: string;
}

const UNREACHABLE: Record<string, string> = {
  ENOTFOUND: 'its host name does not resolve',
  EAI_AGAIN: 'its host name did not resolve',
  ECONNREFUSED: 'nothing is listening there',
  ECONNRESET: 'the connection was reset',
  EHOSTUNREACH: 'its host cannot be reached',
  ENETUNREACH: 'its network cannot be reached',
  CERT_HAS_EXPIRED: 'its TLS certificate has expired',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'its TLS certificate is self-signed',
  ERR_TLS_CERT_ALTNAME_INVALID: 'its TLS certificate names another host',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'its TLS certificate cannot be verified',
};

/**
 * What a remote server's answer says about it. A JSON-RPC reply, or a stream
 * of them, is a server that answers. A refusal to an unsigned request says the
 * server is there and wants the sign-in its runtime holds, which this request
 * never carries, so it proves nothing about that sign-in and is no pass. A
 * missing endpoint, a server error, a page that is not MCP and a host that
 * cannot be reached are failures. Anything else is said as it came and
 * counted as neither.
 */
function classifyProbe(answer: ProbeAnswer): ProbeVerdict {
  if (answer.timedOut) return { outcome: 'timed-out', passes: false, says: 'no answer in time' };
  if (answer.errorCode) {
    const why = UNREACHABLE[answer.errorCode];
    return why
      ? { outcome: 'unreachable', passes: false, says: why }
      : {
          outcome: 'unclassified',
          passes: null,
          says: `the request failed with ${answer.errorCode}`,
        };
  }
  const status = answer.status ?? 0;
  const type = (answer.contentType || '').toLowerCase();
  if (status === 401) {
    return {
      outcome: 'asks-sign-in',
      passes: null,
      says: 'answers and asks for a sign-in, which this check does not send',
    };
  }
  if (status === 403) {
    return { outcome: 'refused', passes: null, says: 'answers 403 to a request with no sign-in' };
  }
  if (status >= 300 && status < 400) {
    return {
      outcome: 'redirects',
      passes: null,
      says: answer.redirectHost ? `redirects to ${answer.redirectHost}` : `redirects (${status})`,
    };
  }
  if (status >= 500) {
    return { outcome: 'server-error', passes: false, says: `server error (${status})` };
  }
  // A JSON-RPC error is an answer too: a server on the stateless revision of
  // the protocol refuses `initialize`, and one that wants a session first
  // says so in JSON-RPC with a 400.
  if (answer.jsonrpc || (status < 300 && type.includes('text/event-stream'))) {
    return { outcome: 'answered', passes: true, says: 'answers as an MCP server' };
  }
  if (status === 404 || status === 410) {
    return {
      outcome: 'not-found',
      passes: false,
      says: `no MCP endpoint at that path (${status})`,
    };
  }
  if (type.includes('text/html')) {
    return { outcome: 'not-mcp', passes: false, says: 'answers with a web page, not MCP' };
  }
  return {
    outcome: 'unclassified',
    passes: null,
    says: `answers ${status}${type ? ` ${type.split(';')[0]}` : ''}`,
  };
}

export {
  classifySignal,
  classifyProbe,
  mcpServerName,
  attribute,
  captureFailure,
  recordRefusal,
  signalReport,
  type ProbeAnswer,
  type ProbeVerdict,
  type RawFailure,
};
