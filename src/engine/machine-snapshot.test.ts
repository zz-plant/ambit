import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { capture } from './cli.ts';
import { PLAIN } from './cli/output.ts';
import { renderMachineDrift } from './cli/reports.ts';
import { type Db, getDb } from './db.ts';
import {
  type MachineSnapshot,
  captureMachineSnapshot,
  compareMachines,
  hasMachineDrift,
  loadIgnoreConfig,
  loadMachineSnapshot,
  matchesIgnore,
  normalizeHomePath,
  sanitizeArg,
  sanitizeArgs,
  sanitizeUrl,
  writeMachineSnapshot,
} from './machine-snapshot.ts';
import { migrate } from './migrate.ts';

describe('machine snapshots and cross-machine drift', () => {
  let root: string;
  let db: Db;
  let origHome: string | undefined;
  let origEnv: string | undefined;
  let origIgnore: string | undefined;
  let origOpenCodeConfig: string | undefined;
  let origOllamaModels: string | undefined;
  let origLmStudioModels: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ambit-snap-'));
    db = getDb(join(root, 'local.db'));
    migrate(db);
    origHome = process.env.HOME;
    origEnv = process.env.AMBIT_ENV;
    origIgnore = process.env.AMBIT_DRIFT_IGNORE;
    origOpenCodeConfig = process.env.OPENCODE_CONFIG;
    origOllamaModels = process.env.OLLAMA_MODELS;
    origLmStudioModels = process.env.AMBIT_LMSTUDIO_MODELS;
    delete process.env.OPENCODE_CONFIG;
    delete process.env.AMBIT_DRIFT_IGNORE;
    delete process.env.OLLAMA_MODELS;
    delete process.env.AMBIT_LMSTUDIO_MODELS;
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
    process.env.HOME = origHome;
    if (origEnv === undefined) delete process.env.AMBIT_ENV;
    else process.env.AMBIT_ENV = origEnv;
    if (origIgnore === undefined) delete process.env.AMBIT_DRIFT_IGNORE;
    else process.env.AMBIT_DRIFT_IGNORE = origIgnore;
    if (origOpenCodeConfig === undefined) delete process.env.OPENCODE_CONFIG;
    else process.env.OPENCODE_CONFIG = origOpenCodeConfig;
    if (origOllamaModels === undefined) delete process.env.OLLAMA_MODELS;
    else process.env.OLLAMA_MODELS = origOllamaModels;
    if (origLmStudioModels === undefined) delete process.env.AMBIT_LMSTUDIO_MODELS;
    else process.env.AMBIT_LMSTUDIO_MODELS = origLmStudioModels;
  });

  it('normalizes home paths and redacts secrets in URLs and args', () => {
    expect(normalizeHomePath('/Users/alice/dev/mcp.js', '/Users/alice')).toBe('~/dev/mcp.js');
    expect(normalizeHomePath('/Users/alice', '/Users/alice')).toBe('~');
    expect(normalizeHomePath('/opt/homebrew/bin/node', '/Users/alice')).toBe(
      '/opt/homebrew/bin/node'
    );

    expect(sanitizeUrl('https://user:pass@mcp.example.com/sse?token=abc123&ok=1')).toBe(
      'https://mcp.example.com/sse?token=<redacted>&ok=1'
    );
    expect(sanitizeArg('sk-test-1234567890abcdef123456', '/Users/alice')).toBe('<redacted>');
    expect(sanitizeArg('/Users/alice/tools/server.js', '/Users/alice')).toBe('~/tools/server.js');
  });

  it('captures a secret-free snapshot and round-trips through write/load', () => {
    const home = join(root, 'home');
    mkdirSync(
      join(home, '.ollama', 'models', 'manifests', 'registry.ollama.ai', 'library', 'qwen3'),
      {
        recursive: true,
      }
    );
    writeFileSync(
      join(
        home,
        '.ollama',
        'models',
        'manifests',
        'registry.ollama.ai',
        'library',
        'qwen3',
        'latest'
      ),
      '{}'
    );
    const fakeSecret = 'sk-secret-value-123456789012';
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          github: {
            command: 'node',
            args: [join(home, 'bin', 'gh-mcp.js')],
            env: {
              GITHUB_TOKEN: '$' + '{GITHUB_TOKEN}',
              OPENAI_API_KEY: fakeSecret,
            },
          },
          linear: {
            url: 'https://user:pw@mcp.linear.app/sse?api_key=topsecret',
          },
        },
      })
    );
    db.prepare(
      "INSERT INTO capabilities (id, name, domain, description, kind, state, lifecycle) VALUES ('combo:version-control', 'Version Control', 'devops', 'git', 'capability', 'unlocked', 'verified'), ('skill:review', 'review', 'meta', 'skill', 'skill', 'unlocked', 'configured')"
    ).run();

    process.env.AMBIT_ENV = 'macbook-a';
    const outFile = join(root, 'sync', 'macbook-a.json');
    const written = writeMachineSnapshot(db, outFile, home, root, { GITHUB_TOKEN: 'present' });
    expect(written.machine).toBe('macbook-a');
    expect(written.servers).toBe(2);
    expect(written.local_models).toBe(1);
    expect(written.skills).toBe(1);

    const raw = readFileSync(outFile, 'utf8');
    expect(raw).not.toContain(fakeSecret);
    expect(raw).not.toContain('topsecret');
    expect(raw).not.toContain('user:pw@');
    expect(raw).not.toContain('present');

    const parsed = JSON.parse(raw);
    const gh = parsed.servers.find((s: any) => s.name === 'github');
    expect(gh.args).toEqual(['~/bin/gh-mcp.js']);
    expect(gh.env.GITHUB_TOKEN).toEqual({ style: 'ref', var_name: 'GITHUB_TOKEN', set: true });
    expect(gh.env.OPENAI_API_KEY).toEqual({ style: 'literal' });

    const loaded = loadMachineSnapshot(outFile, 'macbook-b');
    expect(loaded.ok).toBe(true);

    const fromDir = loadMachineSnapshot(join(root, 'sync'), 'macbook-b');
    expect(fromDir.ok && fromDir.snapshot.machine).toBe('macbook-a');

    const sameDir = loadMachineSnapshot(join(root, 'sync'), 'macbook-a');
    expect(sameDir.ok).toBe(false);
  });

  it('compares servers, unset env vars, capabilities, skills, local models, and ignores', () => {
    const local: MachineSnapshot = {
      schema: 1 as const,
      kind: 'ambit-machine-snapshot' as const,
      machine: 'personal-mac',
      platform: 'darwin',
      arch: 'arm64',
      captured_at: '2026-12-28T10:00:00.000Z',
      runtimes: ['claude-code'],
      servers: [
        {
          name: 'github',
          runtime: 'claude-code',
          label: 'Claude Code',
          enabled: true,
          transport: 'stdio' as const,
          command: 'npx',
          args: ['-y', '@mcp/github'],
          env: { GITHUB_TOKEN: { style: 'ref' as const, var_name: 'GITHUB_TOKEN', set: false } },
        },
        {
          name: 'homelab',
          runtime: 'claude-code',
          label: 'Claude Code',
          enabled: true,
          transport: 'remote' as const,
          args: [],
          url: 'https://homelab.local/mcp',
          env: {},
        },
        {
          name: 'slack',
          runtime: 'claude-code',
          label: 'Claude Code',
          enabled: true,
          transport: 'stdio' as const,
          command: 'npx',
          args: ['-y', '@mcp/slack', '--old'],
          env: {},
        },
      ],
      capabilities: [
        {
          id: 'combo:version-control',
          name: 'Version Control',
          kind: 'capability',
          domain: 'devops',
          state: 'unlocked',
          lifecycle: 'broken',
        },
        {
          id: 'combo:web-research',
          name: 'Web Research',
          kind: 'capability',
          domain: 'data',
          state: 'unlocked',
          lifecycle: 'configured',
        },
        {
          id: 'combo:local-runtime',
          name: 'Local Runtime',
          kind: 'capability',
          domain: 'ai-ml',
          state: 'unlocked',
          lifecycle: 'verified',
        },
      ],
      local_models: [{ label: 'Ollama', provider: 'local-ollama', models: ['llama3:8b'] }],
      skills: ['personal-skill'],
    };

    const remote: MachineSnapshot = {
      schema: 1 as const,
      kind: 'ambit-machine-snapshot' as const,
      machine: 'work-mac',
      platform: 'darwin',
      arch: 'arm64',
      captured_at: '2026-12-28T11:00:00.000Z',
      runtimes: ['claude-code'],
      servers: [
        {
          name: 'github',
          runtime: 'claude-code',
          label: 'Claude Code',
          enabled: true,
          transport: 'stdio' as const,
          command: 'npx',
          args: ['-y', '@mcp/github'],
          env: { GITHUB_TOKEN: { style: 'ref' as const, var_name: 'GITHUB_TOKEN', set: true } },
        },
        {
          name: 'jira',
          runtime: 'claude-code',
          label: 'Claude Code',
          enabled: true,
          transport: 'remote' as const,
          args: [],
          url: 'https://jira.corp.internal/mcp',
          env: {},
        },
        {
          name: 'slack',
          runtime: 'claude-code',
          label: 'Claude Code',
          enabled: true,
          transport: 'stdio' as const,
          command: 'npx',
          args: ['-y', '@mcp/slack', '--new'],
          env: {},
        },
      ],
      capabilities: [
        {
          id: 'combo:version-control',
          name: 'Version Control',
          kind: 'capability',
          domain: 'devops',
          state: 'unlocked',
          lifecycle: 'verified',
        },
        {
          id: 'combo:web-research',
          name: 'Web Research',
          kind: 'capability',
          domain: 'data',
          state: 'unlocked',
          lifecycle: 'reliable',
        },
        {
          id: 'combo:issue-tracking',
          name: 'Issue Tracking',
          kind: 'capability',
          domain: 'product',
          state: 'unlocked',
          lifecycle: 'verified',
        },
      ],
      local_models: [{ label: 'Ollama', provider: 'local-ollama', models: ['qwen3:30b'] }],
      skills: ['corp-deploy'],
    };

    expect(matchesIgnore('corp-jira', ['corp-*'])).toBe(true);
    expect(matchesIgnore('github', ['corp-*'])).toBe(false);

    const report = compareMachines(
      local,
      remote,
      { servers: ['jira', 'homelab'] },
      'work-mac.json'
    );
    expect(report.summary.servers_only_remote).toBe(0);
    expect(report.summary.servers_only_local).toBe(0);
    expect(report.summary.ignored_count).toBe(2);
    expect(report.summary.servers_diverged).toBe(1);
    expect(report.servers.diverged[0].name).toBe('slack');
    expect(report.env_missing).toEqual([{ var_name: 'GITHUB_TOKEN', servers: ['github'] }]);
    expect(report.capabilities.broken_here.map(c => c.name)).toEqual(['Version Control']);
    expect(report.capabilities.unverified_here.map(c => c.name)).toEqual(['Web Research']);
    expect(report.capabilities.only_remote.map(c => c.name)).toEqual(['Issue Tracking']);
    expect(report.capabilities.only_local.map(c => c.name)).toEqual(['Local Runtime']);
    expect(report.skills.only_remote).toEqual(['corp-deploy']);
    expect(report.local_models.only_remote).toEqual(['Ollama: qwen3:30b']);

    const rendered = renderMachineDrift(report, PLAIN).join('\n');
    expect(rendered).toContain('Machine drift: personal-mac vs work-mac');
    expect(rendered).toContain('GITHUB_TOKEN');
    expect(rendered).toContain('Version Control');
    expect(rendered).toContain('slack');
    expect(rendered).not.toContain('\x1b[');
  });

  it('supports CLI --snapshot, --against, and ignore config files', () => {
    const home = join(root, 'cli-home');
    mkdirSync(join(home, '.config', 'ambit'), { recursive: true });
    process.env.HOME = home;
    process.env.AMBIT_ENV = 'desk-mac';

    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          shared: { command: 'npx', args: ['-y', '@mcp/shared'] },
          workonly: { url: 'https://work.example.com/mcp' },
        },
      })
    );
    const snapA = join(root, 'desk.json');
    const saved = capture(db, ['drift', `--snapshot=${snapA}`]);
    expect(saved.wrote).toBe(snapA);

    process.env.AMBIT_ENV = 'travel-mac';
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          shared: { command: 'npx', args: ['-y', '@mcp/shared'] },
        },
      })
    );
    writeFileSync(
      join(home, '.config', 'ambit', 'drift-ignore.json'),
      JSON.stringify({ servers: ['work*'] })
    );
    expect(loadIgnoreConfig(home).servers).toEqual(['work*']);

    const diff = capture(db, ['drift', `--against=${snapA}`]);
    expect(diff.local_machine).toBe('travel-mac');
    expect(diff.remote_machine).toBe('desk-mac');
    expect(diff.summary.servers_only_remote).toBe(0);
    expect(diff.summary.ignored_count).toBe(1);

    const localSnap = captureMachineSnapshot(db, home, root);
    expect(localSnap.machine).toBe('travel-mac');
  });

  it('redacts flag-embedded secrets, normalizes embedded home paths, and checks remote headers and only_remote env vars', () => {
    const args = sanitizeArgs(
      [
        '--token=ghp_123456789012345678901234',
        '--api-key',
        'unprefixed-raw-secret',
        '-H',
        'Authorization: Bearer my-secret-token',
        '--dsn=postgres://admin:supersecret@db.internal/app',
        '--config=/Users/alice/.mcp.json',
      ],
      '/Users/alice'
    );
    expect(args).toEqual([
      '--token=<redacted>',
      '--api-key',
      '<redacted>',
      '-H',
      'Authorization: <redacted>',
      '--dsn=<redacted>',
      '--config=~/.mcp.json',
    ]);

    const local: MachineSnapshot = {
      schema: 1,
      kind: 'ambit-machine-snapshot',
      machine: 'm-series',
      machine_id: 'id-local',
      platform: 'darwin',
      arch: 'arm64',
      captured_at: new Date().toISOString(),
      runtimes: ['cursor'],
      servers: [
        {
          name: 'node-mcp',
          runtime: 'cursor',
          label: 'Cursor',
          enabled: true,
          transport: 'stdio',
          command: '/opt/homebrew/bin/node',
          args: ['~/server.js'],
          env: {},
        },
        {
          name: 'api-mcp',
          runtime: 'cursor',
          label: 'Cursor',
          enabled: true,
          transport: 'remote',
          args: [],
          url: 'https://api.example.com/mcp',
          env: {},
          headers: { Authorization: { style: 'ref', var_name: 'API_HDR_TOKEN', set: false } },
        },
      ],
      capabilities: [],
      local_models: [],
      skills: [],
    };
    const remote: MachineSnapshot = {
      schema: 1,
      kind: 'ambit-machine-snapshot',
      machine: 'intel-mac',
      machine_id: 'id-remote',
      platform: 'darwin',
      arch: 'x86_64',
      captured_at: '2026-01-01T00:00:00.000Z',
      runtimes: ['cursor'],
      servers: [
        {
          name: 'node-mcp',
          runtime: 'cursor',
          label: 'Cursor',
          enabled: true,
          transport: 'stdio',
          command: '/usr/local/bin/node',
          args: ['~/server.js'],
          env: {},
        },
        {
          name: 'api-mcp',
          runtime: 'cursor',
          label: 'Cursor',
          enabled: true,
          transport: 'remote',
          args: [],
          url: 'https://api.example.com/mcp',
          env: {},
          headers: { Authorization: { style: 'ref', var_name: 'API_HDR_TOKEN', set: true } },
        },
        {
          name: 'linear',
          runtime: 'cursor',
          label: 'Cursor',
          enabled: true,
          transport: 'remote',
          args: [],
          url: 'https://mcp.linear.app/sse',
          env: { LINEAR_KEY: { style: 'ref', var_name: 'LINEAR_KEY', set: true } },
        },
      ],
      capabilities: [],
      local_models: [],
      skills: [],
    };

    const report = compareMachines(local, remote, {}, 'intel.json', {
      localEnv: {},
      otherMachines: ['studio-mac'],
    });
    // Homebrew prefix normalized: /opt/homebrew/bin/node matches /usr/local/bin/node.
    expect(report.summary.servers_diverged).toBe(0);
    expect(report.remote_stale).toBe(true);
    expect(report.other_machines).toEqual(['studio-mac']);
    expect(report.gui_env_caveat).toContain('GUI apps');
    expect(report.env_missing).toEqual([
      { var_name: 'API_HDR_TOKEN', servers: ['api-mcp'] },
      { var_name: 'LINEAR_KEY', servers: ['linear'] },
    ]);
    expect(hasMachineDrift(report)).toBe(true);

    const rendered = renderMachineDrift(report, PLAIN).join('\n');
    expect(rendered).toContain('days old');
    expect(rendered).toContain('--machine=<name>');
    expect(rendered).toContain('GUI apps');
  });

  it('uses machine_id to avoid self-comparison and supports --machine and --exit-code', () => {
    const dir = join(root, 'snaps');
    mkdirSync(dir, { recursive: true });
    const home = join(root, 'id-home');
    mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    process.env.AMBIT_ENV = 'mac-old-hostname';
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { shared: { command: 'npx', args: ['-y', '@mcp/s'] } } })
    );
    writeMachineSnapshot(db, join(dir, 'self.json'), home, root);

    // Simulate macOS changing hostname on Wi-Fi while machine_id stays identical.
    process.env.AMBIT_ENV = 'mac-new-hostname';
    const local = captureMachineSnapshot(db, home, root);
    const none = loadMachineSnapshot(dir, local.machine, { localMachineId: local.machine_id });
    expect(none.ok).toBe(false);

    // Add two other machines and select one explicitly.
    writeFileSync(
      join(dir, 'box-a.json'),
      JSON.stringify({
        ...local,
        machine: 'box-a',
        machine_id: 'id-a',
        captured_at: '2026-12-20T00:00:00Z',
      })
    );
    writeFileSync(
      join(dir, 'box-b.json'),
      JSON.stringify({
        ...local,
        machine: 'box-b',
        machine_id: 'id-b',
        captured_at: '2026-12-27T00:00:00Z',
      })
    );
    const picked = loadMachineSnapshot(dir, local.machine, {
      localMachineId: local.machine_id,
      targetMachine: 'box-a',
    });
    expect(picked.ok).toBe(true);
    if (picked.ok) {
      expect(picked.snapshot.machine).toBe('box-a');
      expect(picked.other_machines).toEqual(['box-b']);
    }

    const clean = capture(db, ['drift', `--against=${join(dir, 'box-b.json')}`, '--exit-code']);
    expect(hasMachineDrift(clean)).toBe(false);
    process.exitCode = undefined;
  });
});
