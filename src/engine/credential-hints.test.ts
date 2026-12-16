import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { discoverSharedCredentialHints } from './credential-hints.ts';

let dir: string;
const origEnv = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ambit-cred-hints-'));
  process.env.HOME = dir;
  delete process.env.OPENCODE_CONFIG;
  delete process.env.CLAUDE_CONFIG;
  delete process.env.CURSOR_MCP_CONFIG;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  process.env = { ...origEnv };
});

test('detects shared credential env var names across runtimes without leaking secret values', () => {
  const claudeFile = join(dir, '.claude.json');
  writeFileSync(
    claudeFile,
    JSON.stringify({
      mcpServers: {
        github: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_TOKEN: 'ghp_super_secret_value', NODE_ENV: 'production' },
        },
        solo: {
          command: 'npx',
          args: ['solo-mcp'],
          env: { SOLO_API_KEY: 'sk-solo-only' },
        },
      },
    })
  );
  process.env.CLAUDE_CONFIG = claudeFile;

  const cursorFile = join(dir, 'cursor.json');
  writeFileSync(
    cursorFile,
    JSON.stringify({
      mcpServers: {
        'gh-actions': {
          url: 'https://mcp.example.com/gh',
          headers: { Authorization: `Bearer \${GITHUB_TOKEN}` },
        },
        embeddings: {
          command: 'npx',
          env: { OPENAI_API_KEY: 'sk-live-12345', NODE_ENV: 'production' },
        },
        summarizer: {
          command: 'npx',
          env: { OPENAI_API_KEY: 'sk-live-12345' },
        },
      },
    })
  );
  process.env.CURSOR_MCP_CONFIG = cursorFile;

  const result = discoverSharedCredentialHints(dir);

  expect(result.shared).toEqual([
    { env_var: 'GITHUB_TOKEN', servers: ['mcp:gh-actions', 'mcp:github'] },
    { env_var: 'OPENAI_API_KEY', servers: ['mcp:embeddings', 'mcp:summarizer'] },
  ]);
  expect(result.suggested_credentials_block['github-token']).toEqual({
    name: 'GITHUB_TOKEN',
    used_by: ['mcp:gh-actions', 'mcp:github'],
    note: 'Shared GITHUB_TOKEN across 2 MCP servers',
  });

  // Security invariant: no secret value ever appears in the output.
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain('ghp_super_secret_value');
  expect(serialized).not.toContain('sk-live-12345');
  expect(serialized).not.toContain('sk-solo-only');
  expect(serialized).not.toContain('NODE_ENV');
});
