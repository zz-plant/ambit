import { expect, test } from 'vitest';
import { cli, seed } from './testing/cli.ts';

const cases = [
  [
    'library-docs',
    'Library Docs',
    'context7',
    'microsoft-learn',
    'look up library docs',
    'read_docs',
  ],
  [
    'package-metadata',
    'Package Metadata',
    'npm-registry',
    'pypi',
    'check package versions',
    'list_versions',
  ],
  [
    'design-inspection',
    'Design Inspection',
    'figma',
    'penpot',
    'inspect a design',
    'inspect_component',
  ],
  ['project-wiki', 'Project Wiki', 'notion', 'confluence', 'find a wiki page', 'read_page'],
  [
    'accessibility-checks',
    'Accessibility Checks',
    'axe-core',
    'pa11y',
    'check accessibility',
    'check_page',
  ],
  [
    'web-performance',
    'Web Performance',
    'lighthouse',
    'pagespeed-insights',
    'measure page speed',
    'read_metrics',
  ],
  ['object-storage', 'Object Storage', 's3', 'minio', 'list bucket objects', 'list_objects'],
  [
    'feature-flags',
    'Feature Flags',
    'launchdarkly',
    'flagsmith',
    'inspect feature flags',
    'read_flag',
  ],
  ['log-search', 'Log Search', 'loki', 'splunk', 'search production logs', 'query_logs'],
  [
    'incident-triage',
    'Incident Triage',
    'pagerduty',
    'opsgenie',
    'triage an incident',
    'read_incident',
  ],
];

function servers(names: string[]) {
  return { mcp: Object.fromEntries(names.map(name => [name, { type: 'local' }])) };
}

test('each goal gives a setup plan before its server is present', () => {
  seed({}).close();
  for (const [id, , , , sentence] of cases) {
    const goal = cli('goal', sentence);
    expect(goal.recommended, sentence).toBe(`combo:${id}`);
    expect(goal.candidates[0].steps).toBeGreaterThan(0);
    expect(goal.candidates[0].use).toBeUndefined();
  }
});

test('server names supply specific actions without evidence or permission', () => {
  const db = seed(servers(cases.map(c => c[2])));
  try {
    const lifecycle = db.prepare('SELECT lifecycle FROM capabilities WHERE id = ?');
    for (const [id, name, server, , sentence, action] of cases) {
      const goal = cli('goal', sentence);
      expect(goal.candidates[0], sentence).toMatchObject({ steps: 0, use: [`mcp:${server}`] });
      expect(lifecycle.get(`combo:${id}`)?.lifecycle).toBe('configured');
      expect(lifecycle.get(`act:${id}/${action}`)?.lifecycle).toBe('configured');
      expect(cli('can', `act:${id}/${action}`).refused).toBe('ungranted');
      expect(cli('impact', `mcp:${server}`).stops).toContain(name);
    }
  } finally {
    db.close();
  }
});

test('a second provider survives an outage, and removing it restores the risk', () => {
  const primary = cases.map(c => c[2]);
  const others = cases.map(c => `team/${c[3].toUpperCase()}-mcp`);
  seed(servers([...primary, ...others])).close();
  for (const [, name, server] of cases) {
    expect(cli('impact', `mcp:${server}`).combos_at_risk).toContainEqual(
      expect.objectContaining({ name, severity: 'redundant', also_provided_by: 1 })
    );
  }
  seed(servers(primary)).close();
  for (const [, name, server] of cases) {
    expect(cli('impact', `mcp:${server}`).stops).toContain(name);
  }
});

test('unrelated names and agent labels do not stand in for servers', () => {
  seed({
    ...servers(['context70', 'notional', 'figmatic', 'taxes', 's30', 'lokify', 'npm-helper']),
    agent: Object.fromEntries(cases.map(c => [c[2], {}])),
  }).close();
  for (const [id] of cases) expect(cli('goal', id).steps, id).toBeGreaterThan(0);
});

test('a switched-off server no longer provides a capability until re-enabled', () => {
  const on = servers(['figma', 'notion']);
  seed(on).close();
  seed({ mcp: { figma: { enabled: false }, notion: { disabled: true } } }).close();
  for (const id of ['design-inspection', 'project-wiki', 'tool-protocol']) {
    expect(cli('goal', id).steps, id).toBeGreaterThan(0);
  }
  seed(on).close();
  expect(cli('goal', 'design-inspection').use).toEqual(['mcp:figma']);
  expect(cli('goal', 'project-wiki').use).toEqual(['mcp:notion']);
});
