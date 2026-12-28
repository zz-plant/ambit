import { readFileSync, existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configDefault } from './paths.ts';
import { claudeCodeSeedInput, readClaudeCode } from './claude-code.ts';
import { localModelStores } from './local-models.ts';
import { discoverMcpClients, discoverProjectMcpClients } from './mcp-clients.ts';
import {
  mcpEntries,
  normalizeOpencode,
  opencodeAuthority,
  parseJsonc,
} from '../shared/opencode.ts';
import { BUILT_INS, mcpEnabled } from '../shared/runtimes.ts';
import type { Db } from './db.ts';
import { deriveLifecycles } from './assurance.ts';
import { recordFrontier } from './ledger.ts';
import { nodeWriter, parseMapping, retireUndeclared } from './seed/writers.ts';
import { seedTechTree } from './seed/techtree.ts';
import {
  seedActors,
  seedAuthority,
  seedCatalog,
  seedCredentials,
  seedEconomics,
} from './seed/declared.ts';
import {
  attributeToRuntime,
  seedCombos,
  seedDependencies,
  seedInfrastructure,
  seedLocalModels,
  seedModels,
} from './seed/structure.ts';

/**
 * What one seed read: the runtime as a person knows it, and the servers it
 * listed, or for a local model server the models found in its folder.
 */
export interface SeedSource {
  label: string;
  servers: string[];
  models?: string[];
}

/** The `schema_meta` key the sources of the last seed are kept under. */
export const SEED_SOURCES_KEY = 'seed-sources';

/**
 * The sources the last seed read, or null for a graph seeded before they were
 * recorded. An empty list is an answer: nothing of the person's was found.
 */
export function seedSources(db: any): SeedSource[] | null {
  try {
    const row = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(SEED_SOURCES_KEY);
    return row ? JSON.parse(row.value) : null;
  } catch {
    return null;
  }
}

// ─── Seed ─────────────────────────────────────────────────────────────────────

/**
 * The agent config, in the shape the passes below read.
 *
 * OpenCode's own format is the default input, in either major version and with
 * or without comments (`src/shared/opencode.ts`). The permission a runtime
 * states for a shell command reaches the graph as the runtime's authority, as
 * the Claude Code reader's `defaultMode` does, unless the file carries an
 * `authority` block of Ambit's own, which a person wrote on purpose and wins.
 * Only when OpenCode is the runtime being seeded: an adapter that seeds another
 * runtime through this function states that runtime's authority itself.
 */
function readAgentConfig(cp: string): Record<string, any> {
  if (!existsSync(cp)) return {};
  const raw = parseJsonc(readFileSync(cp, 'utf8'));
  const config = normalizeOpencode(raw);
  if ((process.env.AMBIT_RUNTIME || 'opencode') === 'opencode' && !config.authority) {
    const authority = opencodeAuthority(raw);
    if (authority) config.authority = authority;
  }
  return config;
}

/**
 * Writers that stamp the ontological kind, so no seeder can omit it.
 *
 * Kind is derived from the same inputs the backfill uses rather than passed in
 * at each of the ~15 call sites: one definition, and a new seeder cannot
 * disagree with the migration about what it just wrote.
 */
function seedFromConfig(db: Db, configPath?: string, mappingStr?: string, record = true) {
  const cp = configPath || configDefault();
  // A missing config used to abort the seed entirely, which left the database
  // with no tables at all — every first run without OpenCode installed ended in
  // a raw SQLite error from the next query. The curated capability model does
  // not come from the config, so seed it anyway: the graph is then a valid,
  // empty-of-your-stuff frontier rather than nothing.
  const config = readAgentConfig(cp);
  const mapping = parseMapping(mappingStr);

  let count = 0;
  const contributed: string[] = [];
  const insert = nodeWriter(db);

  for (const [key, cfg] of Object.entries<any>(mapping.config_keys || {})) {
    const entries = config[key] || {};
    for (const [name, val] of Object.entries<any>(entries)) {
      const type = cfg.type || 'tool';
      // The source inventory lists all servers. Only an enabled declaration
      // contributes to the graph, so switching off the last one retires it.
      if (type === 'mcp' && !mcpEnabled(val)) continue;
      const domain = cfg.domain || cfg.domain_map?.[val[cfg.domain_field || 'type']] || 'infra';
      const desc =
        (cfg.desc_field
          ? val[cfg.desc_field] || ''
          : cfg.desc_template
            ? cfg.desc_template.replace('{type}', val.type || type)
            : '') || '';
      insert.run(`${type}:${name}`, name, domain, desc.slice(0, 80), type, 'unlocked', 0.5);
      contributed.push(`${type}:${name}`);
      count++;
    }
  }

  for (const dirPattern of mapping.skill_dirs || []) {
    const dir = dirPattern.replace(/^~/, process.env.HOME || '/');
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      // Not entry.isDirectory(): a Dirent reports false for a symlink, and
      // symlinking skills into a runtime's directory is how they get shared
      // between runtimes. That silently skipped 23 of 47 skills in a real
      // Hermes install, all of them pointing at the same shared directory
      // OpenCode reads — precisely the capabilities two runtimes have in
      // common. existsSync follows the link.
      if (!existsSync(join(dir, entry.name, 'SKILL.md'))) continue;
      insert.run(
        `skill:${entry.name}`,
        entry.name,
        'meta',
        'Agent skill',
        'skill',
        'unlocked',
        0.55
      );
      contributed.push(`skill:${entry.name}`);
      count++;
    }
  }

  for (const b of BUILT_INS) {
    insert.run(b.id, b.name, b.domain, b.description, b.kind, 'active', b.maturity);
    db.prepare("UPDATE capabilities SET state = 'active' WHERE id = ?").run(b.id);
    count++;
  }

  count += seedModels(db, config, insert);
  count += seedLocalModels(db, insert);
  count += attributeToRuntime(db, insert, contributed);
  seedDependencies(db, config);
  count += seedTechTree(db, insert);
  count += seedCombos(db, config, mapping, insert);
  count += seedActors(db, config, mapping, insert);
  count += seedInfrastructure(db, insert);
  count += seedCredentials(db, config, mapping, insert);
  seedAuthority(db, config);
  seedEconomics(db, config);
  seedCatalog(db, config);

  // What this runtime's config declared last time and no longer does is
  // retired, and the tree is placed again without it. A seed that only added
  // left a server removed from the config reached, and a rollback, which
  // re-seeds, moved nothing back.
  const source = `runtime:${process.env.AMBIT_RUNTIME || 'opencode'}`;
  if (retireUndeclared(db, source, insert.seen)) seedTechTree(db, insert);

  // After the graph is complete and before the frontier is recorded, because
  // lifecycle is derived from both providers and evidence.
  deriveLifecycles(db);
  if (record) recordFrontier(db);

  return count;
}

/** One config a seed pass reads, and the runtime it is read as. */
interface SeedPass {
  runtime: string;
  label: string;
  path: string;
  servers: string[];
  mapping?: string;
  temporary?: boolean;
}

/** The server names an OpenCode config lists, or none when it cannot be read. */
function opencodeServers(path: string): string[] {
  try {
    const { bag } = mcpEntries(parseJsonc(readFileSync(path, 'utf8')));
    return bag ? Object.keys(bag) : [];
  } catch {
    return [];
  }
}

/**
 * Every agent config on the machine, each seeded in turn as its own runtime,
 * so a server two runtimes list is one capability with two providers:
 * opencode.json if present, then, unless OPENCODE_CONFIG is set or a mapping
 * is passed, a Claude Code install and every client `discoverMcpClients`
 * finds. With none of them it seeds the curated capability model alone. What
 * was read is kept under `SEED_SOURCES_KEY`.
 *
 * `ambit seed` runs it, and so do `ambit apply` and `ambit rollback`: an apply
 * that re-seeded OpenCode's file alone left a server it wrote into Claude
 * Code's unseen until the next seed.
 */
function seedEverySource(db: Db, mappingOverride?: string) {
  const cfg = configDefault();
  const explicit = Boolean(process.env.OPENCODE_CONFIG || mappingOverride);
  const sources: SeedPass[] = [];

  if (existsSync(cfg)) {
    sources.push({
      runtime: process.env.AMBIT_RUNTIME || 'opencode',
      label: 'OpenCode',
      path: cfg,
      servers: opencodeServers(cfg),
      mapping: mappingOverride,
    });
  }
  if (!explicit) {
    const projectSeeds = discoverProjectMcpClients();
    const projectByRuntime = new Map<string, Record<string, unknown>>();
    for (const proj of projectSeeds) {
      projectByRuntime.set(proj.runtime, {
        ...(projectByRuntime.get(proj.runtime) || {}),
        ...proj.config.mcp,
      });
    }

    // If a project opencode.json exists alongside a user opencode config, merge
    // its server names (name + kind only) into a temporary seed copy so the
    // single OpenCode pass sees both without mutating the user's file.
    const projectOpencode = projectByRuntime.get('opencode');
    if (projectOpencode && sources.length > 0 && sources[0].runtime === 'opencode') {
      const merged = readAgentConfig(sources[0].path);
      merged.mcp = { ...projectOpencode, ...(merged.mcp || {}) };
      const tmp = join(tmpdir(), `ambit-opencode-project-seed-${process.pid}.json`);
      writeFileSync(tmp, JSON.stringify(merged));
      sources[0].path = tmp;
      sources[0].servers = Object.keys(merged.mcp);
      sources[0].temporary = true;
      projectByRuntime.delete('opencode');
    }

    const fragment = readClaudeCode();
    if (fragment) {
      const projectClaude = projectByRuntime.get('claude-code');
      if (projectClaude) {
        for (const [name, def] of Object.entries<any>(projectClaude)) {
          if (!fragment.mcp[name])
            fragment.mcp[name] = { type: def.type, enabled: mcpEnabled(def) };
        }
        projectByRuntime.delete('claude-code');
      }
      const { config, mapping } = claudeCodeSeedInput(fragment);
      const tmp = join(tmpdir(), `ambit-claude-code-seed-${process.pid}.json`);
      writeFileSync(tmp, JSON.stringify(config));
      sources.push({
        runtime: 'claude-code',
        label: 'Claude Code',
        path: tmp,
        servers: Object.keys(fragment.mcp),
        mapping: JSON.stringify(mapping),
        temporary: true,
      });
    }
    for (const client of discoverMcpClients()) {
      const projectExtra = projectByRuntime.get(client.runtime);
      if (projectExtra) {
        client.config.mcp = { ...projectExtra, ...client.config.mcp };
        projectByRuntime.delete(client.runtime);
      }
      const tmp = join(tmpdir(), `ambit-${client.runtime}-seed-${process.pid}.json`);
      writeFileSync(tmp, JSON.stringify(client.config));
      sources.push({
        runtime: client.runtime,
        label: client.label,
        path: tmp,
        servers: Object.keys(client.config.mcp),
        mapping: JSON.stringify(client.mapping),
        temporary: true,
      });
    }
    // Project-level configs for runtimes that had no user-level config file.
    for (const proj of projectSeeds) {
      if (!projectByRuntime.has(proj.runtime)) continue;
      projectByRuntime.delete(proj.runtime);
      const tmp = join(tmpdir(), `ambit-${proj.runtime}-project-seed-${process.pid}.json`);
      writeFileSync(tmp, JSON.stringify(proj.config));
      sources.push({
        runtime: proj.runtime,
        label: proj.label,
        path: tmp,
        servers: Object.keys(proj.config.mcp),
        mapping: JSON.stringify(proj.mapping),
        temporary: true,
      });
    }
  }

  let count = 0;
  const previousRuntime = process.env.AMBIT_RUNTIME;
  if (sources.length === 0) {
    count = seedFromConfig(db, undefined, mappingOverride);
  } else {
    sources.forEach((source, index) => {
      process.env.AMBIT_RUNTIME = source.runtime;
      try {
        count += seedFromConfig(db, source.path, source.mapping, index === sources.length - 1);
      } finally {
        if (source.temporary) rmSync(source.path, { force: true });
      }
    });
  }
  if (previousRuntime === undefined) delete process.env.AMBIT_RUNTIME;
  else process.env.AMBIT_RUNTIME = previousRuntime;

  // The model servers' folders are read by every pass above; listed here so
  // the read-out names what was found on disk beside what was configured.
  const read: SeedSource[] = [
    ...sources.map(({ label, servers }) => ({ label, servers })),
    ...localModelStores().map(({ label, models }) => ({ label, servers: [], models })),
  ];
  db.prepare(
    `INSERT INTO schema_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, applied_at = datetime('now')`
  ).run(SEED_SOURCES_KEY, JSON.stringify(read));
  return { sources, read, count };
}

export { seedEverySource, seedFromConfig };
