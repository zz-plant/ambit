import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getDb, migrate } from './db.ts';
import { seedEverySource } from './discovery.ts';
import { driftReport, hygieneFindings, portabilityFindings, rawServerEntries } from './drift.ts';
import { shareJsonSnapshot } from './share.ts';
import { auditMarkdown } from './audit.ts';
import { analyzeRepo } from './repo-inspect.ts';
import { capture } from './cli.ts';
import { PLAIN } from './cli/output.ts';
import { renderDrift } from './cli/reports.ts';
import { addEvent, beginRun, recordToolUse, recordUse } from './telemetry.ts';
import { captureFailure, mcpServerName } from './failures.ts';
import { grantAuthority } from './assurance.ts';
import { ruleCovers } from './wiring.ts';

const dirs: string[] = [];

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'ambit-drift-'));
  dirs.push(root);
  const home = join(root, 'home');
  const cwd = join(root, 'repo');
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  mkdirSync(join(home, '.cursor'), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return { root, home, cwd };
}

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
  delete process.env.OPENCODE_CONFIG;
});

describe('cross-runtime drift and hygiene', () => {
  it('detects diverged, shadowed, and aligned servers across runtimes and .mcp.json', () => {
    const { home, cwd } = makeTempEnv();
    const ocPath = join(home, '.config', 'opencode', 'opencode.json');
    process.env.OPENCODE_CONFIG = ocPath;

    writeFileSync(
      ocPath,
      JSON.stringify({
        mcp: {
          github: { type: 'local', command: ['npx', '-y', '@mcp/github'], enabled: true },
          linear: { type: 'remote', url: 'https://mcp.linear.app/sse', enabled: true },
        },
      })
    );

    // Clear OPENCODE_CONFIG so driftReport inspects all runtimes beside OpenCode.
    delete process.env.OPENCODE_CONFIG;
    const origHome = process.env.HOME;
    process.env.HOME = home;
    try {
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({
          mcpServers: {
            github: { command: 'npx', args: ['-y', '@mcp/github', '--read-only'] },
            linear: { url: 'https://mcp.linear.app/sse' },
          },
        })
      );

      writeFileSync(
        join(cwd, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            linear: { url: 'https://mcp.linear.app/sse' },
          },
        })
      );

      const report = driftReport(home, cwd);
      expect(report.total_servers).toBe(2);
      expect(report.multi_runtime).toBe(2);
      expect(report.diverged).toBe(1);
      expect(report.shadowed).toBe(1);
      expect(report.live_drifted).toBe(0);
      expect(report.dormant_drifted).toBe(0);

      const gh = report.servers.find(s => s.name === 'github');
      expect(gh?.status).toBe('diverged');
      expect(gh?.reliance).toBe('unknown');
      expect(gh?.differences.some(d => d.field === 'command')).toBe(true);

      const lin = report.servers.find(s => s.name === 'linear');
      expect(lin?.status).toBe('shadowed');
      expect(lin?.reliance).toBe('unknown');
    } finally {
      process.env.HOME = origHome;
    }
  });

  it('flags plaintext secrets and risky flags without leaking secret values', () => {
    const { home, cwd } = makeTempEnv();
    const origHome = process.env.HOME;
    process.env.HOME = home;
    const fakeSecret = 'sk-test-1234567890abcdef123456';
    try {
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({
          mcpServers: {
            leaky: {
              command: 'npx',
              args: ['--no-sandbox', '/'],
              env: {
                OPENAI_API_KEY: fakeSecret,
                SAFE_TOKEN: `$` + `{SAFE_TOKEN}`,
              },
            },
          },
        })
      );

      const findings = hygieneFindings(home, cwd);
      expect(
        findings.some(f => f.kind === 'plaintext_secret' && f.field === 'env.OPENAI_API_KEY')
      ).toBe(true);
      expect(findings.some(f => f.field === 'env.SAFE_TOKEN')).toBe(false);
      expect(findings.some(f => f.kind === 'risky_flag')).toBe(true);
      for (const f of findings) {
        expect(f.message).not.toContain(fakeSecret);
      }
    } finally {
      process.env.HOME = origHome;
    }
  });

  it('produces redacted JSON share snapshots, markdown audits, and repo active_scope', () => {
    const { home, cwd } = makeTempEnv();
    const origHome = process.env.HOME;
    process.env.HOME = home;
    try {
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({
          mcpServers: {
            postgres: { command: 'npx', args: ['-y', '@mcp/postgres'] },
          },
        })
      );
      writeFileSync(
        join(cwd, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            postgres: { command: 'npx', args: ['-y', '@mcp/postgres'] },
          },
        })
      );

      const db = getDb(':memory:');
      migrate(db);
      seedEverySource(db);

      const snap = shareJsonSnapshot(db, { redact: true });
      expect(typeof snap.summary.redacted_names).toBe('number');
      expect(Array.isArray(snap.nodes)).toBe(true);
      expect(Array.isArray(snap.edges)).toBe(true);
      expect(snap.summary.nodes).toBe(snap.nodes.length);

      const md = auditMarkdown(db, 30, home, cwd);
      expect(md).toContain('# Ambit Local Audit');
      expect(md).toContain('## Discovered MCP Servers');
      expect(md).toContain('postgres');

      const repo = analyzeRepo(cwd, home, db);
      expect(repo.active_scope?.global_servers).toBeGreaterThanOrEqual(1);
      expect(repo.active_scope?.project_servers).toEqual(['postgres']);
      expect(repo.active_scope?.shadowed).toEqual(['postgres']);

      const cliDrift = capture(db, ['drift']);
      expect(typeof cliDrift.total_servers).toBe('number');

      const cliShare = capture(db, ['share', '--redact', '--json']);
      expect(typeof cliShare.summary.redacted_names).toBe('number');

      db.close();
    } finally {
      process.env.HOME = origHome;
    }
  });

  it('extracts MCP server names consistently and exports ruleCovers', () => {
    expect(mcpServerName('mcp__github__create_issue')).toBe('github');
    expect(mcpServerName('mcp__my_server__list_items')).toBe('my-server');
    expect(mcpServerName('linear/create_issue')).toBe('linear');
    expect(mcpServerName('mcp_slack_post_message')).toBe('slack');
    expect(mcpServerName('Bash')).toBeNull();

    expect(ruleCovers('mcp__github__*', 'mcp__github__create_issue')).toBe(true);
    expect(ruleCovers('mcp__github__*', 'mcp__slack__post_message')).toBe(false);
    expect(ruleCovers('Bash(git push:*)', 'Bash', 'git push origin main')).toBe(true);
  });

  it('keeps reliance unknown when the ledger is empty (never labels absent telemetry as dormant)', () => {
    const { home, cwd } = makeTempEnv();
    const origHome = process.env.HOME;
    process.env.HOME = home;
    try {
      writeFileSync(
        join(home, '.config', 'opencode', 'opencode.json'),
        JSON.stringify({
          mcp: {
            github: { type: 'local', command: ['npx', '-y', '@mcp/github'], enabled: true },
          },
        })
      );
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({
          mcpServers: {
            github: { command: 'npx', args: ['-y', '@mcp/github', '--read-only'] },
          },
        })
      );

      const db = getDb(':memory:');
      migrate(db);
      seedEverySource(db);

      const report = driftReport(home, cwd, { db });
      expect(report.ledger_active).toBe(false);
      expect(report.live_drifted).toBe(0);
      expect(report.dormant_drifted).toBe(0);
      expect(report.note).toContain('unknown');
      expect(report.servers[0]?.reliance).toBe('unknown');
      expect(report.servers[0]?.severity).toBe('medium');

      // Filtering to dormant on an empty ledger never turns unknown into dormant.
      const dormantOnly = driftReport(home, cwd, { db, only: 'dormant' });
      expect(dormantOnly.servers).toEqual([]);

      const plain = renderDrift(report, PLAIN).join('\n');
      expect(plain).not.toContain('\x1b[');
      expect(plain).toContain('usage unknown');
      expect(plain).toContain('not dormant');
      expect(plain).toContain('› github');

      db.close();
    } finally {
      process.env.HOME = origHome;
    }
  });

  it('prioritizes live reliance across work_events, capability_use, failure_signals, window bounds, filters, and sorts', () => {
    const { home, cwd } = makeTempEnv();
    const origHome = process.env.HOME;
    const origCwd = process.cwd();
    process.env.HOME = home;
    try {
      // Configure four multi-runtime servers:
      // - github: diverged, used 1 day ago via work_events (mcp__github__create_issue -> combo:*)
      // - sentry: diverged, had a non-can failure signal 2 days ago (and capability_use 15 days ago)
      // - linear: shadowed by .mcp.json, used via capability_use 3 days ago
      // - slack:  diverged, never used in window (dormant)
      // - docs:   aligned across runtimes
      writeFileSync(
        join(home, '.config', 'opencode', 'opencode.json'),
        JSON.stringify({
          mcp: {
            github: { type: 'local', command: ['npx', '-y', '@mcp/github'], enabled: true },
            sentry: { type: 'local', command: ['npx', '-y', '@mcp/sentry'], enabled: true },
            linear: { type: 'remote', url: 'https://mcp.linear.app/sse', enabled: true },
            slack: { type: 'local', command: ['npx', '-y', '@mcp/slack'], enabled: true },
            docs: { type: 'remote', url: 'https://docs.example.com/mcp', enabled: true },
          },
        })
      );
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({
          mcpServers: {
            github: { command: 'npx', args: ['-y', '@mcp/github', '--read-only'] },
            sentry: { command: 'npx', args: ['-y', '@mcp/sentry', '--org=acme'] },
            slack: { command: 'npx', args: ['-y', '@mcp/slack', '--readonly'] },
            docs: { url: 'https://docs.example.com/mcp' },
          },
        })
      );
      writeFileSync(
        join(cwd, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            linear: { url: 'https://mcp.linear.app/sse' },
          },
        })
      );

      const db = getDb(':memory:');
      migrate(db);
      seedEverySource(db);

      const run = beginRun(db, { id: 'run-drift-test', source: 'claude-code-hook' });
      const ts = (daysAgo: number) =>
        new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');

      // 1. github: invoked via work_events + recordToolUse (which writes combo:* into capability_use, not mcp:github)
      addEvent(db, run.run, {
        kind: 'tool',
        action: 'mcp__github__create_issue',
        actor: 'agent',
        at: ts(1),
      });
      recordToolUse(db, run.run, 'mcp__github__create_issue', {
        source: 'claude-code',
        at: ts(1),
      });

      // 2. sentry: direct capability_use 15 days ago (outside 7d window) + non-can failure 2 days ago
      recordUse(db, run.run, 'mcp:sentry', { source: 'opencode', at: ts(15) });
      captureFailure(db, {
        source: 'claude-code',
        tool: 'mcp__sentry__search_issues',
        errorKind: 'timeout',
        at: ts(2),
      });

      // 3. linear: direct capability_use 12 days ago (live in 30d, dormant in 7d)
      recordUse(db, run.run, 'mcp:linear', { source: 'opencode', at: ts(12) });

      // 4. slack: only a synthetic `can` refusal (source = 'can') — must NOT count as live usage!
      captureFailure(db, {
        source: 'can',
        tool: 'mcp__slack__post_message',
        errorKind: 'permission_denied',
        capabilityId: 'mcp:slack',
        at: ts(1),
      });

      const full = driftReport(home, cwd, { db, days: 30 });
      expect(full.ledger_active).toBe(true);
      expect(full.window_days).toBe(30);
      expect(full.diverged).toBe(3);
      expect(full.shadowed).toBe(1);
      expect(full.live_drifted).toBe(3);
      expect(full.dormant_drifted).toBe(1);

      const byName = new Map(full.servers.map(s => [s.name, s]));
      expect(byName.get('github')?.reliance).toBe('live');
      expect(byName.get('github')?.severity).toBe('high');
      expect(byName.get('sentry')?.reliance).toBe('live');
      expect(byName.get('sentry')?.recent_failures).toBe(1);
      expect(byName.get('sentry')?.severity).toBe('high');
      expect(byName.get('linear')?.reliance).toBe('live');
      expect(byName.get('linear')?.severity).toBe('medium');
      expect(byName.get('slack')?.reliance).toBe('dormant');
      expect(byName.get('slack')?.severity).toBe('low');
      expect(byName.get('slack')?.recent_failures).toBeUndefined();
      expect(byName.get('docs')?.status).toBe('aligned');

      // Priority order: high live diverged (sentry/github) before medium live shadowed (linear) before low dormant (slack) before aligned (docs).
      const namesPriority = full.servers.map(s => s.name);
      expect(namesPriority.indexOf('github')).toBeLessThan(namesPriority.indexOf('linear'));
      expect(namesPriority.indexOf('linear')).toBeLessThan(namesPriority.indexOf('slack'));
      expect(namesPriority.indexOf('slack')).toBeLessThan(namesPriority.indexOf('docs'));

      // Window boundary: 7 days turns linear (12d ago) into dormant while github (1d) and sentry (2d failure) stay live.
      const sevenDay = driftReport(home, cwd, { db, days: 7 });
      expect(sevenDay.live_drifted).toBe(2);
      expect(sevenDay.dormant_drifted).toBe(2);
      expect(sevenDay.servers.find(s => s.name === 'linear')?.reliance).toBe('dormant');

      // Filtering preserves pre-filter summary counts.
      const liveOnly = driftReport(home, cwd, { db, days: 7, only: 'live' });
      expect(liveOnly.live_drifted).toBe(2);
      expect(liveOnly.dormant_drifted).toBe(2);
      expect(liveOnly.servers.map(s => s.name).sort()).toEqual(['github', 'sentry']);

      const dormantOnly = driftReport(home, cwd, { db, days: 7, only: 'dormant' });
      expect(dormantOnly.live_drifted).toBe(2);
      expect(dormantOnly.dormant_drifted).toBe(2);
      expect(dormantOnly.servers.every(s => s.reliance === 'dormant')).toBe(true);

      // Sort modes: recent and name.
      const byRecent = driftReport(home, cwd, { db, days: 30, sort: 'recent' });
      expect(byRecent.servers[0]?.name).toBe('github');
      expect(byRecent.servers[1]?.name).toBe('sentry');
      expect(byRecent.servers[2]?.name).toBe('linear');

      const byAlpha = driftReport(home, cwd, { db, days: 30, sort: 'name' });
      expect(byAlpha.servers.map(s => s.name)).toEqual([
        'docs',
        'github',
        'linear',
        'sentry',
        'slack',
      ]);

      // CLI flags and validation.
      process.chdir(cwd);
      try {
        expect(
          capture(db, ['drift', '--live', '--days=7'])
            .servers.map((s: any) => s.name)
            .sort()
        ).toEqual(['github', 'sentry']);
        expect(capture(db, ['drift', '--dormant', '--days=7']).filter).toBe('dormant');
        expect(capture(db, ['drift', '--sort=name']).servers.map((s: any) => s.name)).toEqual([
          'docs',
          'github',
          'linear',
          'sentry',
          'slack',
        ]);
        expect(capture(db, ['drift', '--live', '--dormant']).error).toContain('not both');
        expect(capture(db, ['drift', '--only=bogus']).error).toContain('Invalid --only');
        expect(capture(db, ['drift', '--sort=bogus']).error).toContain('Invalid --sort');
        expect(capture(db, ['drift', '--days=0']).error).toContain('Invalid --days');
        expect(capture(db, ['drift', '--unknown-flag']).error).toContain('Unknown flag');
      } finally {
        process.chdir(origCwd);
      }

      // PLAIN rendering has Rule 18 badges (!, ›, ·, ✓) and zero ANSI codes.
      const rendered = renderDrift(full, PLAIN).join('\n');
      expect(rendered).not.toContain('\x1b[');
      expect(rendered).toContain('3 live · 1 dormant (30d)');
      expect(rendered).toContain('! github');
      expect(rendered).toContain('› linear');
      expect(rendered).toContain('· slack');
      expect(rendered).toContain('✓ docs');

      db.close();
    } finally {
      process.env.HOME = origHome;
    }
  });

  it('correlates Claude Code permission disagreements as live vs dormant and renders Permission drift', () => {
    const { home, cwd } = makeTempEnv();
    const origHome = process.env.HOME;
    process.env.HOME = home;
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(
        join(home, '.claude', 'settings.json'),
        JSON.stringify({
          permissions: {
            allow: ['Bash', 'Write'],
          },
        })
      );

      const db = getDb(':memory:');
      migrate(db);
      seedEverySource(db);

      // Declare Ambit grants that disagree with Claude Code's allow rules.
      grantAuthority(db, {
        capability: 'combo:shell-execution',
        mode: 'forbidden',
        action: 'execute',
      });
      grantAuthority(db, {
        capability: 'combo:file-editing',
        mode: 'confirm',
        action: 'execute',
      });

      const run = beginRun(db, { id: 'run-perm-drift', source: 'claude-code-hook' });
      addEvent(db, run.run, { kind: 'tool', action: 'Bash', actor: 'agent' });

      const report = driftReport(home, cwd, { db, days: 30 });
      expect(report.ledger_active).toBe(true);
      expect(report.live_permission_drift).toBe(1);
      expect(report.dormant_permission_drift).toBe(1);
      expect(report.permission_drift?.length).toBe(2);

      const bash = report.permission_drift?.find(p => p.rule === 'Bash');
      const write = report.permission_drift?.find(p => p.rule === 'Write');
      expect(bash?.reliance).toBe('live');
      expect(bash?.severity).toBe('high');
      expect(write?.reliance).toBe('dormant');
      expect(write?.severity).toBe('low');

      // Live filter keeps only Bash permission drift while preserving counts.
      const liveOnly = driftReport(home, cwd, { db, days: 30, only: 'live' });
      expect(liveOnly.live_permission_drift).toBe(1);
      expect(liveOnly.dormant_permission_drift).toBe(1);
      expect(liveOnly.permission_drift?.map(p => p.rule)).toEqual(['Bash']);

      const plain = renderDrift(report, PLAIN).join('\n');
      expect(plain).not.toContain('\x1b[');
      expect(plain).toContain('Permission drift');
      expect(plain).toContain('! Bash');
      expect(plain).toContain('· Write');

      db.close();
    } finally {
      process.env.HOME = origHome;
    }
  });

  it('flags missing paths, hardcoded user/version-manager paths, and unset env vars', () => {
    const { home, cwd } = makeTempEnv();
    const origHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const missingBin = join(home, '.nvm/versions/node/v22.9.0/bin/missing-mcp');
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({
          mcpServers: {
            broken: {
              command: missingBin,
              args: ['/Users/otherperson/scripts/server.js'],
              env: {
                API_KEY: '$' + '{UNSET_PORTABILITY_KEY}',
                PRESENT_KEY: '$' + '{SET_PORTABILITY_KEY}',
              },
            },
            disabled: {
              command: '/nonexistent/disabled-bin',
              disabled: true,
            },
          },
        })
      );

      const findings = portabilityFindings(home, cwd, { SET_PORTABILITY_KEY: 'ok' });
      expect(findings.some(f => f.kind === 'missing_path' && f.field === 'command')).toBe(true);
      expect(findings.some(f => f.kind === 'missing_path' && f.field === 'args')).toBe(true);
      expect(
        findings.some(
          f => f.kind === 'non_portable_path' && f.message.includes('version-pinned runtime path')
        )
      ).toBe(true);
      expect(
        findings.some(f => f.kind === 'non_portable_path' && f.message.includes('otherperson'))
      ).toBe(true);
      expect(
        findings.some(f => f.kind === 'unset_env' && f.field === 'env.UNSET_PORTABILITY_KEY')
      ).toBe(true);
      expect(findings.some(f => f.field === 'env.SET_PORTABILITY_KEY')).toBe(false);
      expect(findings.some(f => f.server === 'disabled')).toBe(false);

      const report = driftReport(home, cwd);
      expect(report.portability?.length).toBeGreaterThan(0);
      const rendered = renderDrift(report, PLAIN).join('\n');
      expect(rendered).toContain('Portability');
    } finally {
      process.env.HOME = origHome;
    }
  });

  it('treats {env:VAR} as ref, inspects remote headers, checks PATH, and scopes Claude Code projects and plugins', () => {
    const { home, cwd } = makeTempEnv();
    const origHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const binDir = join(home, 'bin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, 'present-mcp'), '#!/bin/sh\n');
      const pluginRoot = join(home, '.claude', 'plugins', 'cache', 'demo', 'myplugin', '1.0.0');
      mkdirSync(join(pluginRoot, '.claude-plugin'), { recursive: true });
      mkdirSync(join(home, '.claude', 'plugins'), { recursive: true });
      writeFileSync(
        join(pluginRoot, '.mcp.json'),
        JSON.stringify({ mcpServers: { docs: { url: 'https://docs.example.com/mcp' } } })
      );
      writeFileSync(
        join(home, '.claude', 'settings.json'),
        JSON.stringify({ enabledPlugins: { 'myplugin@demo': true } })
      );
      writeFileSync(
        join(home, '.claude', 'plugins', 'installed_plugins.json'),
        JSON.stringify({ plugins: { 'myplugin@demo': [{ installPath: pluginRoot }] } })
      );

      writeFileSync(
        join(home, '.config', 'opencode', 'opencode.json'),
        JSON.stringify({
          mcp: {
            github: {
              type: 'local',
              command: ['present-mcp'],
              env: { GITHUB_TOKEN: '{env:GITHUB_TOKEN}' },
            },
            remoteLeaky: {
              type: 'remote',
              url: 'https://api.example.com/mcp',
              headers: {
                Authorization: 'Bearer sk-literal-secret-1234567890',
                'X-Extra': 'Bearer $' + '{UNSET_HEADER_TOKEN}',
              },
            },
          },
        })
      );
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({
          mcpServers: {
            github: {
              command: 'missing-cli-tool',
              env: { GITHUB_TOKEN: '$' + '{GITHUB_TOKEN}' },
            },
          },
          projects: {
            '/tmp/only-on-one-mac': {
              mcpServers: { localproj: { command: 'npx', args: ['-y', '@mcp/local'] } },
            },
          },
        })
      );

      const entries = rawServerEntries(home, cwd);
      const localProj = entries.find(e => e.entry.name === 'localproj');
      expect(localProj?.entry.scope).toBe('project');
      expect(entries.some(e => e.entry.name === 'plugin-myplugin-docs')).toBe(true);

      const ocGh = entries.find(e => e.entry.name === 'github' && e.entry.runtime === 'opencode');
      expect(ocGh?.entry.env_shape.GITHUB_TOKEN).toBe('ref');

      const hygiene = hygieneFindings(home, cwd);
      expect(hygiene.some(f => f.field === 'env.GITHUB_TOKEN')).toBe(false);
      expect(
        hygiene.some(f => f.field === 'header.Authorization' && f.kind === 'plaintext_secret')
      ).toBe(true);
      expect(hygiene.some(f => f.field === 'header.X-Extra')).toBe(false);

      const port = portabilityFindings(home, cwd, { PATH: binDir, GITHUB_TOKEN: 'ok' });
      expect(
        port.some(
          p => p.kind === 'missing_command' && p.server === 'github' && p.runtime === 'claude-code'
        )
      ).toBe(true);
      expect(port.some(p => p.kind === 'missing_command' && p.runtime === 'opencode')).toBe(false);
      expect(
        port.some(p => p.kind === 'unset_env' && p.field === 'header.X-Extra.UNSET_HEADER_TOKEN')
      ).toBe(true);
    } finally {
      process.env.HOME = origHome;
    }
  });
});
