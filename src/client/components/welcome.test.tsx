/**
 * The front door opens on what the product is for, and one thing to watch.
 *
 * The landing used to open on the product's name, then on an outage, which
 * sold the guardrail as the product. It now opens on what you and your agents
 * can do and what one more step would open, defines the word *ambit* where a
 * visitor first meets it, shows one number from the sample setup with a
 * button that plays it, and offers a place to paste a config. These pin that:
 * if the number stops being the one the demo draws, or the paste box goes, the
 * first screen is a pitch again.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { MCP_CLIENTS } from '../../engine/mcp-clients';
import { AGENTS } from '../hooks/useConfigImport';
import { mergeGraphs, useAmbitStore } from '../store/ambitStore';
import { demoConfigGraph, demoTreeGraph } from '../store/demo';
import { demoSnapshot } from '../utils/demoSnapshot';
import { mapFindings } from './civ/layout';
import { GROUPS } from '../../engine/cli/groups';
import WelcomeScreen, { MOMENTS, RUNTIMES, RUNTIMES_READ } from './WelcomeScreen';

const html = renderToStaticMarkup(<WelcomeScreen onExploreDemo={() => {}} onViewLoop={() => {}} />);

test('the headline asks what you can do and what one step would open, and the word is defined', () => {
  expect(html).toMatch(/<h1[^>]*>See what your agents can reach, and what to add next</);
  // Breakage is in the lede, after reach, as the half that makes widening safe.
  expect(html).not.toMatch(/<h1[^>]*>[^<]*break/i);
  expect(html).toContain('That reach is your <em>ambit</em>');
  // A line break after the em renders as "ambit ." on the front door.
  expect(html).toContain('<em>ambit</em>.</p>');
  expect(html.indexOf('next step would open')).toBeLessThan(html.indexOf('stops if a piece goes'));
});

test("the one number on the page is what the demo's best next step would open", () => {
  // Ranked as the demo's Time & cost ranks it, which is the step the map and
  // the tour then lead with.
  const { items, connections } = mergeGraphs(demoTreeGraph(), demoConfigGraph());
  const { best } = mapFindings(
    items,
    connections,
    demoSnapshot().next.map(n => n.id)
  );
  expect(best?.item.id).toBe(demoSnapshot().next[0].id);
  expect(best?.reaches).toBeGreaterThan(0);
  expect(best?.item.status).not.toBe('built');
  expect(html).toContain(`<span class="app-welcome-fact-figure">${best?.reaches}</span>`);
  expect(html).toContain(best!.item.name);
  expect(html).toContain('Watch it open');
  // The delta carries the baseline it is a delta from: "9 more" with nothing
  // to be more than left the reader to guess at a denominator.
  expect(html).toMatch(/of \d+ today, \d+ after/);
});

test('the landing opens on the paste box, and the agent row helps name it', () => {
  // The file's shape says whose it is as often as not, so pasting costs no
  // answer; the agent is named to find the file, and to place a bare block.
  expect(html).toContain('Paste a config here');
  expect(html).toContain('Which agent is it for?');
  expect(html.indexOf('Paste a config here')).toBeLessThan(html.indexOf('Which agent is it for?'));
  for (const { runtime } of AGENTS) expect(html).toContain(runtime.name);
  expect(AGENTS.find(a => a.runtime.name === 'Cursor')?.path).toBe('~/.cursor/mcp.json');
  // Codex keeps TOML, which the tab cannot read, so it is offered no path.
  expect(AGENTS.find(a => a.runtime.id === 'codex')?.path).toBeUndefined();
});

test('the landing names the runtimes it reads, so a visitor can tell it reads theirs', () => {
  for (const runtime of ['Claude Code', 'Cursor', 'OpenCode', 'Codex CLI']) {
    expect(html).toContain(runtime);
  }
});

test('the count of runtimes is the engine’s, so it cannot outlive a new reader', () => {
  // OpenCode and Claude Code have readers of their own; every other runtime
  // is one entry in the engine's client list.
  const read = ['OpenCode', 'Claude Code', ...MCP_CLIENTS.map(c => c.label)];
  expect(RUNTIMES_READ).toBe(read.length);
  for (const named of RUNTIMES) expect(read).toContain(named);
  // The lede names four and counts the rest, so the paragraph stays a
  // sentence instead of a list of every runtime in the engine.
  expect(html).toContain(`MCP configs of ${read.length} AI coding agents and MCP clients`);
  expect(RUNTIMES.length).toBeGreaterThan(3);
  expect(RUNTIMES.length).toBeLessThan(read.length);
});

test('the demo comes before the paste box, so a phone shows it on its first screen', () => {
  expect(html.indexOf('Watch it open')).toBeLessThan(html.indexOf('Paste a config here'));
});

test('a convinced visitor finds the install line and the docs without leaving for GitHub', () => {
  expect(html).toContain('npx ambit-cli');
  expect(html).toMatch(/href="[^"]*docs\/guide\/"/);
  expect(html).toMatch(/href="[^"]*docs\/faq\/"/);
});

test('the owner of an empty graph is told to seed it, not to install what they have', () => {
  // `ambit web` against a graph nothing has been read into: the person at the
  // page already has Ambit, so the visitor's npx line and sample pitch go.
  // The server render reads the store's initial state, so that is what is set.
  const seed = (state: Partial<ReturnType<typeof useAmbitStore.getState>>) => {
    Object.assign(useAmbitStore.getInitialState(), state);
    useAmbitStore.setState(state);
  };
  seed({ backend: 'live', demo: false });
  try {
    const owner = renderToStaticMarkup(
      <WelcomeScreen onExploreDemo={() => {}} onViewLoop={() => {}} onMapped={() => {}} />
    );
    expect(owner).toContain('ambit seed');
    expect(owner).toContain('Ambit has not run here');
    expect(owner).not.toContain('npx');
    expect(owner).not.toContain('Watch it open');
    expect(owner).toContain('Look at the sample setup meanwhile');
  } finally {
    seed({ backend: 'unknown' });
  }
});

test('the privacy assurance appears once, below the input and before agent help', () => {
  expect(html.match(/Read in this tab; nothing is sent\./g)).toHaveLength(1);
  const privacy = html.indexOf('Read in this tab; nothing is sent.');
  expect(privacy).toBeGreaterThan(html.indexOf('</textarea>'));
  expect(privacy).toBeLessThan(html.indexOf('Which agent is it for?'));
  expect(html).toContain('class="intake-trust"');
});

test('the landing says when a developer would run it, goal first, before the paste box', () => {
  expect(html).toContain('When you would run it');
  expect(MOMENTS[0].run).toMatch(/^ambit goal /);
  expect(html.indexOf('When you would run it')).toBeLessThan(html.indexOf('Paste a config here'));
  expect(html.indexOf('Watch it open')).toBeLessThan(html.indexOf('When you would run it'));
  // Each moment runs a verb the CLI has, so the page cannot outlive one.
  const verbs = new Set(['status', ...Object.values(GROUPS).flat()]);
  for (const { run } of MOMENTS) {
    const verb = run.split(' ')[1];
    if (verb) expect(verbs.has(verb), run).toBe(true);
    expect(html).toContain(run.replace(/"/g, '&quot;'));
  }
});
