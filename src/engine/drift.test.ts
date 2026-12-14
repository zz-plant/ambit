import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getDb, migrate } from './db.ts';
import { seedEverySource } from './discovery.ts';
import { driftReport, hygieneFindings } from './drift.ts';
import { shareJsonSnapshot } from './share.ts';
import { auditMarkdown } from './audit.ts';
import { analyzeRepo } from './repo-inspect.ts';
import { capture } from './cli.ts';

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

      const gh = report.servers.find(s => s.name === 'github');
      expect(gh?.status).toBe('diverged');
      expect(gh?.differences.some(d => d.field === 'command')).toBe(true);

      const lin = report.servers.find(s => s.name === 'linear');
      expect(lin?.status).toBe('shadowed');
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
});
