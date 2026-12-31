import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { seed } from '../../testing/page';
import type { Item } from '../../utils/configImporter';
import NodeDetailPanel from '../NodeDetailPanel';
import { CompareMenu } from './CompareMenu';
import { compareNodeStatus, compareSummary, parseCompareSnapshot } from './compare';

const item = (id: string, status: Item['status'], lifecycle?: string): Item => ({
  id,
  name: id,
  type: 'possibility',
  status,
  description: '',
  meta: lifecycle ? { lifecycle } : {},
});

afterEach(() => {
  seed({ items: [], selectedItem: null, comparedMachine: null });
});

describe('two-machine map comparison', () => {
  it('parses machine snapshots and share JSON, rejects empty/unseeded and invalid inputs', () => {
    const snap = parseCompareSnapshot(
      JSON.stringify({
        schema: 1,
        kind: 'ambit-machine-snapshot',
        machine: 'work-mac',
        captured_at: '2026-01-01T10:00:00Z',
        servers: [{ name: 'github' }],
        capabilities: [{ id: 'combo:a', state: 'unlocked', lifecycle: 'verified' }],
      })
    );
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.machine.name).toBe('work-mac');
      expect(snap.machine.stale).toBe(true);
      expect(snap.machine.serverCount).toBe(1);
      expect(snap.machine.nodes.get('combo:a')).toEqual({
        state: 'unlocked',
        lifecycle: 'verified',
      });
    }

    const share = parseCompareSnapshot(
      JSON.stringify({
        nodes: [{ id: 'combo:b', state: 'active', lifecycle: 'configured' }],
      })
    );
    expect(share.ok).toBe(true);
    if (share.ok) expect(share.machine.name).toBe('Other machine');

    const emptyCaps = parseCompareSnapshot(
      JSON.stringify({ schema: 1, kind: 'ambit-machine-snapshot', capabilities: [] })
    );
    expect(emptyCaps.ok).toBe(false);
    if (!emptyCaps.ok) expect(emptyCaps.error).toContain('ambit seed');

    expect(parseCompareSnapshot('not-json').ok).toBe(false);
    expect(parseCompareSnapshot('{}').ok).toBe(false);
  });

  it('classifies broken-here, broken-there, and broken-both without painting broken nodes green', () => {
    const remote = {
      name: 'work-mac',
      nodes: new Map([
        ['combo:both', { state: 'unlocked', lifecycle: 'verified' }],
        ['combo:broken-here', { state: 'unlocked', lifecycle: 'verified' }],
        ['combo:broken-there', { state: 'unlocked', lifecycle: 'broken' }],
        ['combo:broken-both', { state: 'unlocked', lifecycle: 'broken' }],
        ['combo:there', { state: 'unlocked', lifecycle: 'configured' }],
      ]),
    };
    const items = [
      item('combo:both', 'built', 'verified'),
      item('combo:broken-here', 'built', 'broken'),
      item('combo:broken-there', 'built', 'verified'),
      item('combo:broken-both', 'built', 'broken'),
      item('combo:here', 'built', 'configured'),
      item('combo:there', 'specified'),
      item('combo:none', 'specified'),
    ];
    expect(compareNodeStatus(items[0], remote)).toBe('both');
    expect(compareNodeStatus(items[1], remote)).toBe('broken-here');
    expect(compareNodeStatus(items[2], remote)).toBe('broken-there');
    expect(compareNodeStatus(items[3], remote)).toBe('broken-both');
    expect(compareNodeStatus(items[4], remote)).toBe('only-here');
    expect(compareNodeStatus(items[5], remote)).toBe('only-there');
    expect(compareNodeStatus(items[6], remote)).toBe('neither');

    expect(compareSummary(items, remote)).toEqual({
      both: 1,
      onlyHere: 1,
      onlyThere: 1,
      brokenHere: 1,
      brokenThere: 1,
      brokenBoth: 1,
    });
  });

  it('renders CompareMenu with SVG swatches and NodeDetailPanel comparison line without placeholders', () => {
    const compared = {
      name: 'work-mac',
      stale: true,
      serverCount: 4,
      nodes: new Map([
        ['combo:both', { state: 'unlocked', lifecycle: 'verified' }],
        ['combo:broken-there', { state: 'unlocked', lifecycle: 'broken' }],
      ]),
    };
    const items = [
      item('combo:both', 'built', 'verified'),
      item('combo:broken-there', 'built', 'verified'),
    ];
    const html = renderToStaticMarkup(
      createElement(CompareMenu, {
        items,
        compared,
        hazard: 'url(#h)',
        onLoad: () => {},
        onClear: () => {},
        onClose: () => {},
      })
    );
    expect(html).toContain('work-mac');
    expect(html).toContain('4 servers');
    expect(html).toContain('over 14 days old');
    expect(html).toContain('1 failing there');
    expect(html).toContain('<svg');
    expect(html).not.toContain('undefined');
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('null');

    seed({
      items,
      selectedItem: 'combo:broken-there',
      comparedMachine: compared,
    });
    const panelHtml = renderToStaticMarkup(createElement(NodeDetailPanel));
    expect(panelHtml).toContain('Works here, failing there (work-mac)');
    expect(panelHtml).not.toContain('undefined');
    expect(panelHtml).not.toContain('NaN');
  });
});
