import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import type { Item } from '../../utils/configImporter';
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

describe('two-machine map comparison', () => {
  it('parses machine snapshots and share JSON, and rejects invalid inputs', () => {
    const snap = parseCompareSnapshot(
      JSON.stringify({
        schema: 1,
        kind: 'ambit-machine-snapshot',
        machine: 'work-mac',
        captured_at: '2026-12-28T10:00:00Z',
        capabilities: [{ id: 'combo:a', state: 'unlocked', lifecycle: 'verified' }],
      })
    );
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.machine.name).toBe('work-mac');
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

    expect(parseCompareSnapshot('not-json').ok).toBe(false);
    expect(parseCompareSnapshot('{}').ok).toBe(false);
  });

  it('classifies and summarizes nodes accurately', () => {
    const remote = {
      name: 'work-mac',
      nodes: new Map([
        ['combo:both', { state: 'unlocked', lifecycle: 'verified' }],
        ['combo:broken', { state: 'unlocked', lifecycle: 'verified' }],
        ['combo:there', { state: 'unlocked', lifecycle: 'configured' }],
      ]),
    };
    const items = [
      item('combo:both', 'built', 'verified'),
      item('combo:broken', 'built', 'broken'),
      item('combo:here', 'built', 'configured'),
      item('combo:there', 'specified'),
      item('combo:none', 'specified'),
    ];
    expect(compareNodeStatus(items[0], remote)).toBe('both');
    expect(compareNodeStatus(items[1], remote)).toBe('broken-here');
    expect(compareNodeStatus(items[2], remote)).toBe('only-here');
    expect(compareNodeStatus(items[3], remote)).toBe('only-there');
    expect(compareNodeStatus(items[4], remote)).toBe('neither');

    expect(compareSummary(items, remote)).toEqual({
      both: 1,
      onlyHere: 1,
      onlyThere: 1,
      brokenHere: 1,
    });
  });

  it('renders CompareMenu without placeholder strings', () => {
    const html = renderToStaticMarkup(
      createElement(CompareMenu, {
        items: [item('combo:both', 'built', 'verified')],
        compared: {
          name: 'work-mac',
          nodes: new Map([['combo:both', { state: 'unlocked', lifecycle: 'verified' }]]),
        },
        onLoad: () => {},
        onClear: () => {},
        onClose: () => {},
      })
    );
    expect(html).toContain('work-mac');
    expect(html).toContain('1 both');
    expect(html).not.toContain('undefined');
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('null');
  });
});
