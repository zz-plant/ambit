import React from 'react';
import { useAmbitStore } from '../store/ambitStore';
import type { Connection, Item } from '../utils/configImporter';
import { canSwitchMcp, flipMcp } from '../utils/configSwitch';
import { typeLabel, statusLabel, metaKeyLabel, isRuntimeNode } from '../utils/labels';
import {
  blocksOf,
  blockedBy,
  collapseTo,
  costOf,
  gapOf,
  isFailing,
  isProvision,
  isRecovering,
  outageImpact,
  outageRemedy,
  outageSentence,
  outageSplit,
  readableSeconds,
  recentRuns,
  routeTo,
  unlockCascade,
} from './civ/layout';
import { useCopied } from '../hooks/useCopied';
import type { AuthorityLadder } from '../../shared/api';
import { COMPARE_LABEL, compareNodeStatus } from './civ/compare';
import { KeystoneMark } from './civ/marks';
import { EraLadderPanel } from './EraLadder';
import { FocusControls } from './FocusControls';
import { HistoryStrip } from './figures';
import { Term } from './Term';
import { toUtcEpoch } from '../../shared/format';
import { carryDetail, carryOf, carryTokens } from '../utils/carry';
import { runsOf, verifyCommand } from '../utils/checkHistory';
import { typeColor, typeSymbol } from '../utils/typeColors';
import { Command } from './Command';

/** The rungs a grant climbs, bottom first, as the panel draws them. */
const RUNGS = ['ungranted', 'confirm', 'threshold', 'autonomous', 'budgeted'] as const;
type Rung = (typeof RUNGS)[number];
const RUNG_LABEL: Record<Rung, string> = {
  ungranted: 'No grant',
  confirm: 'Asks',
  threshold: 'Threshold',
  autonomous: 'Without asking',
  budgeted: 'Ceiling',
};
/**
 * What a rung means, said when it is pressed. The ladder drew five labelled
 * segments, which read as a switch, and a press on "Without asking" did
 * nothing. A grant moves one rung at a time, by the command under the ladder.
 */
const RUNG_MEANING: Record<Rung, string> = {
  ungranted: 'No grant: nobody has decided yet whether it may run.',
  confirm: 'Asks: it runs only when a person approves the run.',
  threshold:
    'Threshold: it asks until it has the passing checks and successful uses a person set, then stops asking.',
  autonomous:
    'Without asking: it runs unattended until a check fails, which puts it back to asking.',
  budgeted:
    'Ceiling: it runs unattended, and is refused once its spend passes the most a person set for the period.',
};

/** How many steps of a route the panel lists before it counts the rest. */
const ROUTE_SHOWN = 8;

/**
 * A prerequisite's edge, in the legend's words and not the data model's. The
 * rows used to print `hard-dep` and `soft-dep`, the one place the internal
 * vocabulary reached a reader.
 */
const prerequisiteLabel = (conn: Connection) =>
  conn.type === 'soft-dep' ? 'optional' : 'required';

/**
 * A command as a line of code with a copy control at its end: the check, the
 * setup plan and the grant's next rung are the same row. The grant's was a
 * filled blue button under the failing check's, so a failing node showed two
 * primary actions and the second was not the one to take first.
 */
function CommandRow({
  text,
  copied,
  onCopy,
}: {
  text: string;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <div className="sp-cli-row">
      <code className="sp-cli-cmd">
        <Command text={text} />
      </code>
      <button
        type="button"
        className={`sp-cli-copy-btn ${copied ? 'sp-cli-copy-btn--copied' : ''}`}
        onClick={onCopy}
        aria-label={`Copy command ${text}`}
      >
        {copied ? 'Copied ✓' : 'Copy'}
      </button>
    </div>
  );
}

interface NodeDetailPanelProps {
  /** Show a neighbour where it lives: a node on the map, an entry in My Setup. */
  onShow?: (id: string) => void;
  /** The map's items when they are not the store's: a past observation, scrubbed to. */
  items?: Item[];
  /**
   * When those items were observed. The panel says so, and offers nothing
   * that acts on the graph as it is now: a simulation, the config switch.
   */
  asOf?: string;
}

/**
 * One direction of a node's edges: what it needs, or what it enables. Keyed
 * with the colour the map draws that direction in, and hidden when empty.
 */
function LinkList({
  title,
  edge,
  links,
  onShow,
}: {
  title: string;
  edge: 'needs' | 'enables';
  links: { node: Item; note?: string }[];
  onShow: (id: string) => void;
}) {
  if (links.length === 0) return null;
  return (
    <div className="sp-links">
      <div className="sp-section-label">
        <span className={`sp-edge-dot sp-edge-dot--${edge}`} aria-hidden="true" />
        {title} ({links.length})
      </div>
      <div className="sp-link-list">
        {links.map(({ node, note }) => (
          <button type="button" key={node.id} className="sp-link" onClick={() => onShow(node.id)}>
            <span className="sp-link-dot" style={{ background: typeColor(node.type) }} />
            <span className="sp-link-name">{node.name}</span>
            {note && <span className="sp-link-type">{note}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

export function NodeDetailPanel({ onShow, items: pastItems, asOf }: NodeDetailPanelProps = {}) {
  /** The button that starts and ends a simulation, which keeps the keyboard. */
  const simButton = React.useRef<HTMLButtonElement>(null);
  const storeItems = useAmbitStore(s => s.items);
  const items = pastItems ?? storeItems;
  const connections = useAmbitStore(s => s.connections);
  const selectedId = useAmbitStore(s => s.selectedItem);
  const selectedEra = useAmbitStore(s => s.selectedEra);
  const selectItem = useAmbitStore(s => s.selectItem);
  const collapsed = useAmbitStore(s => s.collapsed);
  const collapseDepth = useAmbitStore(s => s.collapseDepth);
  const collapseDirection = useAmbitStore(s => s.collapseDirection);
  const setCollapsed = useAmbitStore(s => s.setCollapsed);
  const setCollapseDepth = useAmbitStore(s => s.setCollapseDepth);
  const setCollapseDirection = useAmbitStore(s => s.setCollapseDirection);
  const simulatedNodeId = useAmbitStore(s => s.simulatedNodeId);
  const startOutage = useAmbitStore(s => s.startOutageSimulation);
  const startAcquisition = useAmbitStore(s => s.startAcquisitionSimulation);
  const startGap = useAmbitStore(s => s.startGapSimulation);
  const clearSim = useAmbitStore(s => s.clearSimulation);
  const backend = useAmbitStore(s => s.backend);
  const comparedMachine = useAmbitStore(s => s.comparedMachine);
  const configMcp = useAmbitStore(s => s.configMcp);
  const toggleMcpEnabled = useAmbitStore(s => s.toggleMcpEnabled);

  const item = items.find(i => i.id === selectedId);
  const [copiedCmd, copy] = useCopied();
  const [toggling, setToggling] = React.useState(false);
  const [toggleError, setToggleError] = React.useState<string | null>(null);
  // The rung whose meaning is showing, for the node it was pressed on: a
  // different node opens with none.
  const [rungPick, setRungPick] = React.useState<{ node: string; rung: Rung } | null>(null);

  // An era header opens its ladder in the same panel, where a node would be,
  // counted from the same observation as the header it was opened from.
  if (!item) {
    return selectedEra === null ? null : (
      <EraLadderPanel
        era={selectedEra}
        onShow={onShow ?? selectItem}
        items={pastItems}
        asOf={asOf}
      />
    );
  }

  const color = typeColor(item.type);
  // What a focus on this node would leave on the map. Only a node the map draws
  // has a neighbourhood: an entry of My Setup has no place on it.
  const onMap = collapseTo(items, connections, item.id, collapseDepth, collapseDirection);

  const lifecycle = item.meta?.lifecycle as string | undefined;
  const lastChecked = item.meta?.lastChecked as string | undefined;
  const agoLabel = (ts?: string) => {
    if (!ts) return undefined;
    const epoch = toUtcEpoch(ts);
    if (epoch === undefined) return undefined;
    const ms = Date.now() - epoch;
    if (!(ms >= 0)) return undefined;
    const mins = Math.round(ms / 60000);
    if (mins < 60) return `${mins}m ago`;
    if (mins < 60 * 24) return `${Math.round(mins / 60)}h ago`;
    return `${Math.round(mins / (60 * 24))}d ago`;
  };
  // Gate on the label, not the timestamp: a `lastChecked` the writing and
  // reading clocks disagree about is truthy and names no interval.
  const checkedAgo = agoLabel(lastChecked);
  // One passing run is a weaker claim than forty-seven of fifty, and the line
  // used to read the same for both.
  const reliability = item.meta?.reliability as { passed: number; total: number } | undefined;
  const runs =
    reliability && reliability.total > 1
      ? ` · ${reliability.passed} of ${reliability.total} runs passed`
      : '';
  // The runs behind that count, in order. None recorded means no strip.
  const history = runsOf(item);
  const authority = item.meta?.authority as
    | { execute: string; observe?: string; ungranted?: boolean; ladder?: AuthorityLadder }
    | undefined;
  const ladder = authority?.ladder;
  const blocks = blocksOf(item);
  const carry = carryOf(item);
  const failures =
    (item.meta?.failures as
      | { class: string; signal: string; times: number; last: string }[]
      | undefined) ?? [];
  const actions =
    (item.meta?.actions as
      | { id: string; name: string; mode: string; ungranted?: boolean }[]
      | undefined) ?? [];
  const daysSinceChange = item.meta?.daysSinceChange as number | undefined;
  const structure = (item.meta?.structure as string[] | undefined) ?? [];
  const people = (item.meta?.people as string[] | undefined) ?? [];
  const devices = (item.meta?.devices as string[] | undefined) ?? [];
  const who = (names: string[]) => (names.length ? ` (${names.join(', ')})` : '');
  const JOINT_CLAUSE: Record<string, string> = {
    institutional: `A person must approve it${who(people)}`,
    cognitive: `A person supplies it${who(people)}`,
    'machine-composed-human': 'A person and a machine supply it together',
    physical: `It runs on a device${who(devices)}`,
    economic: 'One way to acquire it costs money every month',
  };
  const jointClauses = structure.map(d => JOINT_CLAUSE[d]).filter(Boolean);
  // The verdict on whether it works, stated as loudly as the answer deserves.
  // A passing check is good news and stays one quiet line. Never checked and
  // failing are the findings the panel exists for: "configured is not working"
  // used to be muted grey under a green "Reached", so the header contradicted
  // the only sentence that mattered. Recovering is said too: a pass after a
  // failure reads as fixed, and the record behind it is still mixed.
  const verdict: { tone: 'ok' | 'warn' | 'bad'; title: string; body?: string } | undefined =
    item.status !== 'built' || !lifecycle
      ? undefined
      : lifecycle === 'reliable'
        ? {
            tone: 'ok',
            title: `✓ Check passing consistently${checkedAgo ? ` · last run ${checkedAgo}` : ''}${runs}`,
          }
        : lifecycle === 'verified'
          ? {
              tone: 'ok',
              title: `✓ Check passed${checkedAgo ? ` · last run ${checkedAgo}` : ''}${runs}`,
            }
          : isFailing(item)
            ? {
                tone: 'bad',
                title: 'Configured, but not working',
                body: `The last check failed${checkedAgo ? ` ${checkedAgo}` : ''}${runs}. Anything that needs it is unavailable until it passes.`,
              }
            : isRecovering(item)
              ? {
                  tone: 'warn',
                  title: `Recovering${recentRuns(item) ? `, ${recentRuns(item)}` : ''}`,
                  body: `The last check passed${checkedAgo ? ` ${checkedAgo}` : ''}, after one that failed, so anything that needs it can use it again. It reads as proven once its last five runs pass.`,
                }
              : lifecycle === 'configured'
                ? {
                    tone: 'warn',
                    title: 'Configured, never checked',
                    body: 'No check has shown this works yet, and the command below runs one.',
                  }
                : undefined;
  // The header's status takes the verdict's colour, so "Reached" is green only
  // when something proved it.
  const statusTone = item.status !== 'built' ? item.status : verdict ? verdict.tone : item.status;
  const verifyCmd = verifyCommand(item);

  const byId = new Map(items.map(i => [i.id, i]));
  // One hop each way, the same two sets the map colours: what this needs, and
  // what it enables. They were one list with an edge word on each row.
  const incoming = connections
    .filter(c => c.to === item.id && byId.has(c.from))
    .map(c => ({ node: byId.get(c.from)!, conn: c }));
  // What supplies a capability is not something it requires. Listed together,
  // every provider read as a required need, and Shell Execution needed Shell
  // Execution: the command entry that supplies it carries the same name.
  const needs = incoming.filter(({ conn }) => !isProvision(conn));
  const suppliers = incoming.filter(({ conn }) => isProvision(conn));
  const suppliedByMeta = Array.isArray(item.meta?.providers)
    ? (item.meta.providers as string[])
        .map(id => byId.get(id))
        .filter((n): n is Item => Boolean(n))
        .map(node => ({ node }))
    : [];
  const allSuppliers = [
    ...suppliers,
    ...suppliedByMeta.filter(m => !suppliers.some(s => s.node.id === m.node.id)),
  ];
  const enables = connections
    .filter(c => c.from === item.id && byId.has(c.to))
    .map(c => ({ node: byId.get(c.to)!, conn: c }));
  const neighbors = [...incoming, ...enables];

  // The header already says whether a node is reached or being retired. The
  // one thing it cannot say is that a node has no edges at all.
  const isolated = neighbors.length === 0 && !isRuntimeNode(item);

  // Only a config entry names something the config apply route can edit.
  const enabled = item.status === 'built';

  const isKeystone = enables.length >= 3 || isRuntimeNode(item);

  // The transitive answers, stated before the simulations that draw them. The
  // panel used to offer `ambit impact` to copy into a terminal, though the
  // page could answer it: the same walks the simulations run. For a reached
  // node, what stops and what only loses a provider; for one that is not,
  // what stands in the way and what reaching it would reach.
  const split = item.status === 'built' ? outageSplit(items, connections, item.id) : null;
  const gap = item.status === 'built' ? null : gapOf(items, connections, item.id);
  const cascade = item.status === 'built' ? 0 : unlockCascade(items, connections, item.id).size;
  const plural = (n: number) => (n === 1 ? 'capability' : 'capabilities');

  // Details lists only facts that exist and that nothing above has stated. A
  // local MCP server has no url, and a row reading "Url undefined" is noise;
  // false and 0 are real values, so they stay. Lifecycle and the check time are
  // the evidence line, state and next are the status in the header, the era is
  // the column the node sits in, and the setup cost is written as a duration.
  const isStated = (v: unknown) =>
    v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0);
  const saidElsewhere = new Set([
    'lifecycle',
    'lastChecked',
    'state',
    'next',
    'era',
    'eraName',
    'setupSeconds',
    'providers',
    'credentials',
    'reliability',
    'history',
    'authority',
    'failures',
    'actions',
    'daysSinceChange',
    'blocks',
    'carry',
  ]);
  const details = Object.entries(item.meta).filter(
    ([k, v]) => !saidElsewhere.has(k) && isStated(v)
  );
  const setup = item.status === 'built' ? '' : costOf(item);

  return (
    <div className="star-panel" data-occludes-map>
      <div className="sp-grab-bar" aria-hidden="true" />
      <div className="sp-hdr">
        <span className="sp-sig" style={{ color }} aria-hidden="true">
          {typeSymbol(item.type)}
        </span>
        <div className="sp-title-group">
          <div className="sp-designation">{item.name}</div>
          <div className="sp-class">
            {item.type === 'possibility' ? (
              <Term name="combo">{typeLabel(item.type)}</Term>
            ) : item.type === 'mcp-server' ? (
              <Term name="tool-server">{typeLabel(item.type)}</Term>
            ) : (
              typeLabel(item.type)
            )}{' '}
            ·{' '}
            <span className={`sp-status sp-status--${statusTone}`}>
              {statusLabel(item.status, item)}
            </span>
          </div>
        </div>
        <button
          type="button"
          className="sp-close"
          onClick={() => selectItem(null)}
          aria-label="Close details"
        >
          ✕
        </button>
      </div>

      {/* What it is, before what was found about it: this sat under the grant
          and its actions, so a first reader met five facts about a name
          nothing had explained. */}
      {item.description && <div className="sp-desc">{item.description}</div>}

      {comparedMachine &&
        item.type === 'possibility' &&
        !asOf &&
        (() => {
          const cmp = compareNodeStatus(item, comparedMachine);
          const tone =
            cmp === 'broken-here' || cmp === 'broken-both'
              ? 'error'
              : cmp === 'only-there' || cmp === 'broken-there'
                ? 'warn'
                : cmp === 'both'
                  ? 'ok'
                  : cmp === 'only-here'
                    ? 'accent'
                    : 'muted';
          return (
            <p className={`sp-compare sp-compare--${tone}`}>
              {COMPARE_LABEL[cmp]} ({comparedMachine.name})
            </p>
          );
        })()}

      {asOf && (
        <p className="sp-asof" role="status">
          As of {asOf}. A past moment records no grants or providers, so simulations are off until
          you go back to now.
        </p>
      )}

      {isKeystone && (
        <p className="sp-keystone">
          {/* The map's wedge, where a star said the same in a second shape. */}
          <svg
            className="sp-keystone-mark"
            width="12"
            height="10"
            viewBox="-6 -5 12 10"
            aria-hidden="true"
          >
            <KeystoneMark />
          </svg>
          <span>
            <Term name="keystone" /> · {enables.length} other{' '}
            {enables.length === 1 ? 'capability depends' : 'capabilities depend'} on this
          </span>
        </p>
      )}

      {verdict?.tone === 'ok' && <p className="sp-evidence">{verdict.title}</p>}
      {verdict && verdict.tone !== 'ok' && (
        <div className={`sp-verdict sp-verdict--${verdict.tone}`} role="status">
          <p className="sp-verdict-title">{verdict.title}</p>
          <p className="sp-verdict-body">{verdict.body}</p>
          <button
            type="button"
            className="sp-verdict-btn"
            onClick={() => copy('verify', verifyCmd)}
            aria-label={`Copy command ${verifyCmd}`}
          >
            <code>
              <Command text={verifyCmd} />
            </code>
            <span>{copiedCmd === 'verify' ? 'Copied ✓' : 'Copy'}</span>
          </button>
        </div>
      )}
      {history.length > 0 && (
        <div className="sp-history">
          <span className="sp-section-label">Recent checks</span>
          <HistoryStrip runs={history} of={item.name} />
        </div>
      )}

      {/* The panel's actions in one row: a simulation and focus side by side,
          the sentences each one depends on above and below them. */}
      <div className="sp-act-row">
        {/* The impact in one line, then the simulation that draws it: an outage
          for a reached node; the gap, and an unlock, for one that is not. */}
        {(() => {
          // A past observation stores no providers, so it has no impact to
          // state and nothing to simulate.
          if (asOf) return null;
          const isSimulated = simulatedNodeId === item.id;
          // Only what was working is said to stop; the banner says the same.
          const impact = split ? outageImpact(items, split) : null;
          const outage = impact
            ? outageSentence('this', impact, true, verdict?.tone === 'bad')
            : null;
          // An outage that stops nothing is a question worth asking, not an
          // alarm: the red button said danger under "nothing else would stop".
          const stops = impact?.stopped.length ?? 0;
          const remedy = outageRemedy(items, item.id);
          const missing = gap ? [...gap.missing] : [];
          const route = missing.length > 1 ? routeTo(items, connections, item.id) : [];
          // The direct ones are named first: they are what to reach, the rest is
          // what those need in turn. The ladder for the node's era says it the
          // same way, from the same function.
          const { names: named, more } = gap
            ? blockedBy(items, connections, item.id, gap)
            : { names: [], more: 0 };

          return (
            <div className="sp-sim-group">
              {item.status === 'built' ? (
                <p className="sp-impact">
                  {outage?.before}
                  {outage?.count && <strong>{outage.count}</strong>}
                  {outage?.after}
                  {/* Where something would stop, the sentence ends on whether
                      this could survive losing a provider. */}
                  {stops > 0 && remedy ? ` ${remedy}` : ''}
                </p>
              ) : missing.length ? (
                <>
                  <p className="sp-impact">
                    Blocked by {named.join(', ')}
                    {more > 0 ? ` and ${more} more` : ''}
                    {gap?.seconds ? `, about ${readableSeconds(gap.seconds)} of setup first` : ''}.
                  </p>
                  {/* More than one step: say the order, the way the map numbers it. */}
                  {route.length > 1 && (
                    <ol className="sp-route" aria-label={`The steps to ${item.name}, in order`}>
                      {route.slice(0, ROUTE_SHOWN).map(id => {
                        const step = items.find(i => i.id === id);
                        return (
                          <li key={id}>
                            <span>{step?.name ?? id}</span>
                            {step && costOf(step) && (
                              <span className="sp-route-cost">{costOf(step)}</span>
                            )}
                          </li>
                        );
                      })}
                      {route.length > ROUTE_SHOWN && (
                        <li className="sp-route-more">and {route.length - ROUTE_SHOWN} more</li>
                      )}
                    </ol>
                  )}
                </>
              ) : (
                <p className="sp-impact">
                  {cascade
                    ? `Prerequisites met. Unlocking it would make ${cascade} more ${plural(cascade)} reachable.`
                    : 'Prerequisites met. Unlocking it reaches nothing further on its own.'}
                </p>
              )}
              {/* One button whatever it starts or ends, so the press that
                  starts a simulation leaves the keyboard on the button that
                  ends it. Two buttons in turn, each replaced the other, and
                  the focus fell to the page. */}
              {!isSimulated && item.status !== 'built' && missing.length > 0 && (
                <button
                  type="button"
                  className="sp-action-btn sp-action-btn--gap"
                  onClick={() => {
                    startGap(item.id);
                    // This button goes when the steps show; the one that ends them stays.
                    requestAnimationFrame(() => simButton.current?.focus());
                  }}
                >
                  Show the steps on the map
                </button>
              )}
              <button
                ref={simButton}
                type="button"
                className={`sp-action-btn ${
                  isSimulated
                    ? 'sp-action-btn--sim'
                    : item.status === 'built'
                      ? stops
                        ? 'sp-action-btn--outage'
                        : ''
                      : 'sp-action-btn--unlock'
                }`}
                onClick={
                  isSimulated
                    ? clearSim
                    : item.status === 'built'
                      ? () => startOutage(item.id)
                      : () => startAcquisition(item.id)
                }
              >
                {isSimulated
                  ? 'End simulation'
                  : item.status === 'built'
                    ? 'Simulate an outage'
                    : 'Simulate unlocking this'}
              </button>
            </div>
          );
        })()}

        {onMap && (
          <FocusControls
            on={collapsed}
            depth={collapseDepth}
            direction={collapseDirection}
            hidden={onMap.hidden}
            onToggle={() => setCollapsed(!collapsed)}
            onDepth={setCollapseDepth}
            onDirection={setCollapseDirection}
            onClear={() => setCollapsed(false)}
          />
        )}
      </div>

      {/* Whether it may act, apart from whether it can: the engine's effective
          mode, which no web surface used to show, and then the finer answer,
          per action, which is the one an agent acts on. */}
      {authority && (
        <p className="sp-authority">
          {authority.ungranted
            ? 'No grant yet: an agent asking to run it is refused until someone grants one'
            : authority.execute === 'autonomous'
              ? 'Runs without asking'
              : authority.execute === 'confirm'
                ? 'Asks before acting'
                : 'Forbidden to act'}
          {authority.observe && authority.observe !== authority.execute
            ? ` · ${
                authority.observe === 'autonomous'
                  ? 'looks without asking'
                  : authority.observe === 'confirm'
                    ? 'asks before looking'
                    : 'may not look'
              }`
            : ''}
        </p>
      )}
      {/* The second tree: where its grant stands and what moves it one rung.
          Up takes a person's command or a threshold one set; down takes one
          failing check and nobody. A refusal is on no rung. */}
      {ladder && (
        <div className="sp-grant">
          {ladder.rung === 'forbidden' ? (
            <p className="sp-grant-note">{ladder.note}</p>
          ) : (
            <>
              <ol className="sp-grant-rungs" aria-label="How far its grant has climbed">
                {RUNGS.map((r, i) => {
                  const at = RUNGS.indexOf(ladder.rung as Rung);
                  const shown = rungPick?.node === item.id && rungPick.rung === r;
                  return (
                    <li
                      key={r}
                      className={`sp-grant-rung ${i === at ? 'is-on' : i < at ? 'is-past' : ''}`}
                      aria-current={i === at ? 'step' : undefined}
                    >
                      <button
                        type="button"
                        className="sp-grant-rung-btn"
                        aria-pressed={shown}
                        onClick={() => setRungPick(shown ? null : { node: item.id, rung: r })}
                      >
                        {RUNG_LABEL[r]}
                      </button>
                    </li>
                  );
                })}
              </ol>
              <p className="sp-grant-meaning" aria-live="polite">
                {rungPick?.node === item.id ? RUNG_MEANING[rungPick.rung] : ''}
              </p>
            </>
          )}
          {ladder.rung !== 'forbidden' && ladder.note && (
            <p className="sp-grant-note">{ladder.note}</p>
          )}
          {/* The command is shown, as the failing check's is: "copy the
              command" named none, so what it would do was a hover away and
              no tap reached it. */}
          {ladder.next && (
            <>
              <p className="sp-grant-note">{ladder.next.label}:</p>
              <CommandRow
                text={ladder.next.command}
                copied={copiedCmd === 'ladder'}
                onCopy={() => copy('ladder', ladder.next!.command)}
              />
            </>
          )}
        </div>
      )}
      {/* What has been asked for while this was missing: the pressure the map
          draws as the part fill inside a next step. */}
      {blocks > 0 && item.status !== 'built' && (
        <p className="sp-blocks">
          <Term name="asked-for">Asked for</Term> {blocks}×: work was blocked because it was
          missing.
        </p>
      )}
      {/* What its tool list costs in context every session, as `ambit weigh`
          last measured it. A server never weighed says nothing: that is not a
          weight of zero. Today's figure, so a past moment does not show it. */}
      {carry && !asOf && (
        <p className="sp-carry">
          <Term name="carry-weight">Carry weight</Term>: {carryTokens(carry)}. {carryDetail(carry)}.
        </p>
      )}
      {/* What it takes besides the agent, from the domains the engine derives
          from structure. Each clause names who, so "needs a person" says which
          person. Absent structure prints nothing. */}
      {jointClauses.length > 0 && (
        <div className="sp-joint">
          <span className="sp-joint-hd">
            <Term name="joint">Joint capability</Term>
          </span>
          <ul>
            {jointClauses.map(c => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </div>
      )}
      {actions.length > 0 && (
        <ul className="sp-actions" aria-label="What it may do">
          {actions.map(a => (
            <li key={a.id} className={`sp-action sp-action--${a.mode}`}>
              <span className="sp-action-name">{a.name.replace(/_/g, ' ')}</span>
              <span className="sp-action-mode">
                {a.ungranted
                  ? 'no grant yet'
                  : a.mode === 'autonomous'
                    ? 'without asking'
                    : a.mode === 'confirm'
                      ? 'asks'
                      : 'forbidden'}
              </span>
            </li>
          ))}
        </ul>
      )}

      {/*
        The one edit the browser may make to a real config, and only to an
        entry that is already there: `enabled: true|false`. Creating an entry
        stays a hand edit, because an MCP entry carries a command the runtime
        executes — see the security posture in AGENTS.md. Offered only where it
        means something: an entry the config names, with an engine behind the
        page to write it back. The route answers ok for a name it has no entry
        for, so an entry another runtime declared would flip and flip back.
      */}
      {!asOf && canSwitchMcp(item, backend, configMcp) && (
        <div className="sp-toggle-row">
          <div>
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              className={`sp-switch ${enabled ? 'sp-switch--on' : ''}`}
              disabled={toggling}
              onClick={async () => {
                setToggling(true);
                setToggleError(null);
                setToggleError(await flipMcp(item, toggleMcpEnabled));
                setToggling(false);
              }}
            >
              <span className="sp-switch-knob" aria-hidden="true" />
              {/* The label names what the switch controls; the knob and
                  aria-checked carry the state, which the header states once. */}
              <span className="sp-switch-label">Enabled in your config</span>
            </button>
          </div>
          <p className="sp-toggle-note">
            {toggleError ??
              (enabled
                ? 'Switching this off writes enabled: false to your agent config. Restart the runtime for it to take effect.'
                : 'Switched off in your agent config. After switching it back on, restart the runtime.')}
          </p>
        </div>
      )}

      {/* Classified by the engine from what the runtime said: a 401 is a
          permission, a missing binary is a tool. "Check failing" says what;
          this says why. */}
      {failures.length > 0 && (
        <div className="sp-failures">
          <div className="sp-section-label">Failing lately</div>
          {failures.map(f => (
            <p key={`${f.class}/${f.signal}`} className="sp-failure">
              {f.signal} · {f.class} · {f.times}×
              {agoLabel(f.last) ? ` · last ${agoLabel(f.last)}` : ''}
            </p>
          ))}
        </div>
      )}

      {isolated && <p className="sp-note">Connected to nothing else on this map.</p>}

      {/* The one command the page cannot run for you: a check executes, so
          it runs only where a person types it. */}
      {!(verdict && verdict.tone !== 'ok') && (
        <div className="sp-cli-actions">
          <div className="sp-section-label">Check it</div>
          <CommandRow
            text={verifyCmd}
            copied={copiedCmd === 'verify'}
            onCopy={() => copy('verify', verifyCmd)}
          />
        </div>
      )}

      {/* Review setup plan: where it runs and what it would do before taking it on. */}
      {item.status !== 'built' && (
        <div className="sp-cli-actions">
          <div className="sp-section-label">Review setup plan</div>
          <CommandRow
            text={`ambit goal ${item.id} --paths`}
            copied={copiedCmd === 'plan'}
            onCopy={() => copy('plan', `ambit goal ${item.id} --paths`)}
          />
        </div>
      )}

      <LinkList
        title="Needs"
        edge="needs"
        links={needs.map(({ node, conn }) => ({ node, note: prerequisiteLabel(conn) }))}
        onShow={onShow ?? selectItem}
      />
      <LinkList
        title="Provided by"
        edge="needs"
        links={allSuppliers.map(({ node }) => ({ node }))}
        onShow={onShow ?? selectItem}
      />
      <LinkList
        title="Enables"
        edge="enables"
        links={enables.map(({ node }) => ({ node }))}
        onShow={onShow ?? selectItem}
      />

      {(setup ||
        details.length > 0 ||
        (daysSinceChange !== undefined && daysSinceChange >= 14)) && (
        <div className="sp-attrs">
          <div className="sp-section-label">Details</div>
          {setup && (
            <div className="sp-attr-row">
              <span className="sp-attr-key">Setup time</span>
              <span className="sp-attr-val">{setup}</span>
            </div>
          )}
          {daysSinceChange !== undefined && daysSinceChange >= 14 && (
            <div className="sp-attr-row">
              <span className="sp-attr-key">
                <Term name="decay">Config unchanged</Term>
              </span>
              <span className="sp-attr-val">{daysSinceChange} days</span>
            </div>
          )}
          {details.map(([k, v]) => (
            <div key={k} className="sp-attr-row">
              <span className="sp-attr-key">
                {k === 'maturity' ? <Term name="maturity" /> : metaKeyLabel(k)}
              </span>
              <span className="sp-attr-val" title={String(v)}>
                {String(v)}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default NodeDetailPanel;
