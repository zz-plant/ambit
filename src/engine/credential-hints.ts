/**
 * Detects environment variable *names* referenced by more than one MCP server,
 * so `ambit credentials` can suggest a `credentials` block to declare.
 *
 * No secret value is ever read, stored, or returned: only key names in `env`
 * and `${VAR}` / `{env:VAR}` placeholder names are inspected. The graph still
 * treats credentials as declared-only (src/engine/seed/declared.ts); this
 * module only surfaces candidates for a person to confirm.
 */
import { existsSync, readFileSync } from 'node:fs';
import { mcpEntries, parseJsonc } from '../shared/opencode.ts';
import { claudeConfigPath, mcpServersIn } from './claude-code.ts';
import { clientConfigs } from './mcp-clients.ts';
import { configDefault } from './paths.ts';

const CRED_VAR_NAME = /^[A-Z][A-Z0-9_]*(?:TOKEN|KEY|SECRET|PAT|PASSWORD|AUTH|CREDENTIAL)$/;
const PLACEHOLDER = /(?:\$\{|{env:)([A-Z][A-Z0-9_]+)\}/g;

export interface SharedCredentialHint {
  env_var: string;
  servers: string[];
}

function extractCredentialVarNames(server: any): string[] {
  const vars = new Set<string>();
  const scanText = (text: unknown) => {
    if (typeof text !== 'string') return;
    for (const match of text.matchAll(PLACEHOLDER)) {
      if (CRED_VAR_NAME.test(match[1])) vars.add(match[1]);
    }
  };

  if (server?.env && typeof server.env === 'object') {
    for (const [k, v] of Object.entries(server.env)) {
      if (CRED_VAR_NAME.test(k)) vars.add(k);
      scanText(v);
    }
  }
  if (server?.headers && typeof server.headers === 'object') {
    for (const v of Object.values(server.headers)) scanText(v);
  }
  if (Array.isArray(server?.args)) {
    for (const arg of server.args) scanText(arg);
  }
  if (Array.isArray(server?.command)) {
    for (const part of server.command) scanText(part);
  }
  return [...vars];
}

function addServers(byVar: Map<string, Set<string>>, servers: Record<string, unknown> | null) {
  if (!servers || typeof servers !== 'object') return;
  for (const [name, server] of Object.entries<any>(servers)) {
    const id = `mcp:${name}`;
    for (const v of extractCredentialVarNames(server)) {
      let set = byVar.get(v);
      if (!set) {
        set = new Set();
        byVar.set(v, set);
      }
      set.add(id);
    }
  }
}

/**
 * Scan user-level MCP configs for credential env var names referenced by 2+
 * distinct MCP servers. Never reads or returns secret values.
 */
export function discoverSharedCredentialHints(home = process.env.HOME || '/'): {
  shared: SharedCredentialHint[];
  suggested_credentials_block: Record<string, { name: string; used_by: string[]; note: string }>;
} {
  const byVar = new Map<string, Set<string>>();

  // OpenCode user config
  const ocPath = configDefault();
  if (existsSync(ocPath)) {
    try {
      const { bag } = mcpEntries(parseJsonc(readFileSync(ocPath, 'utf8')));
      addServers(byVar, bag as Record<string, unknown> | null);
    } catch {
      // Unparseable config is skipped.
    }
  }

  // Claude Code user + local-scope config
  if (!process.env.OPENCODE_CONFIG) {
    const ccPath = claudeConfigPath();
    if (existsSync(ccPath)) {
      try {
        const parsed = JSON.parse(readFileSync(ccPath, 'utf8'));
        const bag: Record<string, unknown> = {};
        for (const { name, server } of mcpServersIn(parsed)) {
          if (!bag[name]) bag[name] = server;
        }
        addServers(byVar, bag);
      } catch {
        // Unparseable config is skipped.
      }
    }

    // All other user-level MCP clients
    for (const client of clientConfigs(home)) {
      addServers(byVar, client.servers);
    }
  }

  const shared: SharedCredentialHint[] = [];
  const suggested_credentials_block: Record<
    string,
    { name: string; used_by: string[]; note: string }
  > = {};

  for (const [env_var, ids] of [...byVar.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const servers = [...ids].sort();
    if (servers.length < 2) continue;
    shared.push({ env_var, servers });
    const key = env_var.toLowerCase().replace(/_/g, '-');
    suggested_credentials_block[key] = {
      name: env_var,
      used_by: servers,
      note: `Shared ${env_var} across ${servers.length} MCP servers`,
    };
  }

  return { shared, suggested_credentials_block };
}
