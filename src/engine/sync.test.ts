import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getDb, type Db } from './db.ts';
import { migrate } from './migrate.ts';
import { exportSync, importSync, machineId, machineName } from './sync.ts';
import { recordFrontier } from './ledger.ts';
import { capture } from './cli.ts';
import { captureFailure } from './failures.ts';
import { registerSkill } from './skills.ts';
import {
  beginRun,
  addEvent,
  recordUse,
  recordIntervention,
  recordOutcome,
  recordResource,
} from './telemetry.ts';

describe('sync export and import round-trip', () => {
  let dir: string;
  let sourceDb: Db;
  let targetDb: Db;
  let syncFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ambit-sync-test-'));
    syncFile = join(dir, 'sync.json');
    sourceDb = getDb(join(dir, 'source.db'));
    migrate(sourceDb);
    targetDb = getDb(join(dir, 'target.db'));
    migrate(targetDb);
  });

  afterEach(() => {
    sourceDb.close();
    targetDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('quotes a skill id in the command it tells the receiver to type', () => {
    // The hint travels in the file, and the person who reads it pastes it.
    const id = 'skill:notes$(touch PWNED)';
    registerSkill(sourceDb, { id, verify: 'node --version' });
    exportSync(sourceDb, syncFile);
    const written = JSON.parse(readFileSync(syncFile, 'utf8'));
    const hint = (written.checks_not_included as { reregister: string }[]).find(h =>
      h.reregister.includes('notes')
    );
    expect(hint?.reregister).toBe(`ambit record 'skill:notes$(touch PWNED)' --verify="…"`);
  });

  it('preserves all table rows and schema columns through round-trip', () => {
    // 1. Capabilities & dependencies. `unlocked` is a state the engine writes
    // and counts as reached; `reached` is the map's word for it, not a state.
    sourceDb
      .prepare(
        "INSERT INTO capabilities (id, name, domain, description, category, state, kind, lifecycle) VALUES ('test-cap', 'Test Capability', 'test', 'A test', 'skill', 'unlocked', 'capability', 'verified')"
      )
      .run();
    sourceDb
      .prepare(
        "INSERT INTO dependencies (from_capability, to_capability, is_hard_requisite, kind) VALUES ('test-cap', 'test-cap', 1, 'requires')"
      )
      .run();

    // 2. Frontier snapshots
    recordFrontier(sourceDb);
    const snapBefore = sourceDb.prepare('SELECT * FROM frontier_snapshots').get() as any;
    expect(snapBefore.reached).toBe(1);

    // 3. Session learning with object
    sourceDb
      .prepare(
        "INSERT INTO session_learning (session_id, capability_id, action, outcome_score, notes, object) VALUES ('sess-1', 'test-cap', 'verify', 1, 'passed', 'repo:org/test')"
      )
      .run();

    // 4. Work ledger
    beginRun(sourceDb as never, { id: 'run-1', goal: 'deploy', runType: 'task', source: 'test' });
    sourceDb.prepare("UPDATE work_runs SET goal_id = 'test-cap' WHERE id = 'run-1'").run();
    addEvent(sourceDb as never, 'run-1', { kind: 'tool', action: 'commit' });
    recordUse(sourceDb as never, 'run-1', 'test-cap', { durationSeconds: 5 });
    recordIntervention(sourceDb as never, 'run-1', 'human:lead', {
      kind: 'clerical',
      capabilityId: 'test-cap',
      activeSeconds: 10,
    });
    sourceDb
      .prepare("UPDATE human_intervention SET ended_at = datetime('now') WHERE run_id = 'run-1'")
      .run();
    recordOutcome(sourceDb as never, 'run-1', 'success', { valueCents: 1000 });
    recordResource(sourceDb as never, 'run-1', 'res-1', 'cpu', { quantity: 2, costCents: 50 });

    // 5. Failure signals
    captureFailure(sourceDb, { tool: 'git/push', message: 'permission denied' });

    // Export
    const exportResult = exportSync(sourceDb, syncFile) as any;
    expect(existsSync(syncFile)).toBe(true);
    expect(exportResult.tables.find((t: any) => t.name === 'frontier_snapshots')?.rows).toBe(1);
    expect(exportResult.tables.find((t: any) => t.name === 'resource_consumption')?.rows).toBe(1);

    // Import into target
    const importResult = importSync(targetDb, syncFile) as any;
    expect(importResult.added.frontier_snapshots).toBe(1);
    expect(importResult.added.session_learning).toBe(1);
    expect(importResult.added.failure_signals).toBe(1);

    // Assert rows in targetDb
    const snapAfter = targetDb.prepare('SELECT * FROM frontier_snapshots').all() as any[];
    expect(snapAfter).toHaveLength(1);
    expect(snapAfter[0].reached).toBe(1);
    expect(snapAfter[0].total).toBe(snapBefore.total);

    const learning = targetDb
      .prepare("SELECT * FROM session_learning WHERE session_id = 'sess-1'")
      .get() as any;
    expect(learning.object).toBe('repo:org/test');

    const run = targetDb.prepare("SELECT * FROM work_runs WHERE id = 'run-1'").get() as any;
    expect(run.goal_id).toBe('test-cap');

    const intervention = targetDb
      .prepare("SELECT * FROM human_intervention WHERE run_id = 'run-1'")
      .get() as any;
    expect(intervention.ended_at).toBeTruthy();

    const resource = targetDb
      .prepare("SELECT * FROM resource_consumption WHERE run_id = 'run-1'")
      .get() as any;
    expect(resource.cost_cents).toBe(50);
  });

  it("keeps every part of a session's tokens, and a unit-less resource, once each", () => {
    beginRun(sourceDb as never, { id: 'run-t', goal: 'session', runType: 'task', source: 'test' });
    // A session end writes these in the same second: one row per model and part.
    for (const unit of ['input tokens', 'cache read tokens', 'output tokens']) {
      recordResource(sourceDb as never, 'run-t', 'model:m', 'tokens', { quantity: 10, unit });
    }
    recordResource(sourceDb as never, 'run-t', 'res-1', 'cpu', { quantity: 2 });
    sourceDb.prepare("UPDATE resource_consumption SET recorded_at = '2026-10-06 12:00:00'").run();

    exportSync(sourceDb, syncFile);
    importSync(targetDb, syncFile);
    const again = importSync(targetDb, syncFile) as any;
    const rows = targetDb
      .prepare("SELECT unit FROM resource_consumption WHERE run_id = 'run-t' ORDER BY unit")
      .all() as any[];
    expect(rows.map(r => r.unit)).toEqual([
      null,
      'cache read tokens',
      'input tokens',
      'output tokens',
    ]);
    expect(again.added.resource_consumption).toBe(0);
  });

  it('is strictly idempotent on repeat imports', () => {
    sourceDb
      .prepare(
        "INSERT INTO capabilities (id, name, domain, description, state) VALUES ('cap-1', 'Cap 1', 'test', 'Test', 'reached')"
      )
      .run();
    recordFrontier(sourceDb);
    exportSync(sourceDb, syncFile);

    const first = importSync(targetDb, syncFile) as any;
    expect(first.added.capabilities).toBe(1);
    expect(first.added.frontier_snapshots).toBe(1);

    const second = importSync(targetDb, syncFile) as any;
    expect(Object.values(second.added).every(n => n === 0)).toBe(true);
    expect(second.skipped.frontier_snapshots).toBe(1);
  });

  it('enforces that commands and authority grants never travel', () => {
    sourceDb
      .prepare(
        "INSERT INTO capabilities (id, name, domain, description) VALUES ('combo:version-control', 'VC', 'devops', 'git')"
      )
      .run();
    registerSkill(sourceDb, { id: 'skill:custom', verify: 'echo dangerous' });
    sourceDb
      .prepare(
        "INSERT INTO authority (capability_id, action, mode, source) VALUES ('combo:version-control', 'execute', 'autonomous', 'test')"
      )
      .run();

    exportSync(sourceDb, syncFile);
    const content = JSON.parse(readFileSync(syncFile, 'utf8'));
    expect(content.tables.authority).toBeUndefined();
    expect(content.tables.declared_checks).toBeUndefined();

    importSync(targetDb, syncFile);
    expect(targetDb.prepare('SELECT COUNT(*) n FROM declared_checks').get()?.n).toBe(0);
    expect(targetDb.prepare('SELECT COUNT(*) n FROM authority').get()?.n).toBe(0);
  });

  it('falls back to os.hostname() when AMBIT_ENV and HOSTNAME are unset', () => {
    const origEnv = process.env.AMBIT_ENV;
    const origHost = process.env.HOSTNAME;
    delete process.env.AMBIT_ENV;
    delete process.env.HOSTNAME;
    try {
      const name = machineName();
      expect(name.length).toBeGreaterThan(0);
      expect(name).not.toBe('unnamed');
    } finally {
      if (origEnv !== undefined) process.env.AMBIT_ENV = origEnv;
      if (origHost !== undefined) process.env.HOSTNAME = origHost;
    }
  });

  it('imports history only without overwriting local capability state or verification', () => {
    sourceDb
      .prepare(
        "INSERT INTO capabilities (id, name, domain, description, state, lifecycle) VALUES ('combo:remote-only', 'Remote', 'devops', 'r', 'unlocked', 'verified'), ('combo:shared', 'Shared', 'devops', 's', 'unlocked', 'verified')"
      )
      .run();
    sourceDb
      .prepare(
        "INSERT INTO session_learning (session_id, capability_id, action, outcome_score) VALUES ('verify', 'combo:shared', 'passed', 1)"
      )
      .run();
    recordFrontier(sourceDb);
    beginRun(sourceDb as never, { id: 'run-hist', goal: 'work', runType: 'task', source: 'test' });
    sourceDb
      .prepare("UPDATE work_runs SET goal_id = 'combo:remote-only' WHERE id = 'run-hist'")
      .run();
    recordResource(sourceDb as never, 'run-hist', 'model:m', 'tokens', {
      quantity: 120,
      unit: 'output tokens',
    });
    captureFailure(sourceDb, { tool: 'git/push', message: 'permission denied' });

    targetDb
      .prepare(
        "INSERT INTO capabilities (id, name, domain, description, state, lifecycle) VALUES ('combo:shared', 'Shared', 'devops', 's', 'unlocked', 'broken')"
      )
      .run();

    exportSync(sourceDb, syncFile);
    const res = capture(targetDb, ['sync', 'import', syncFile, '--history-only']) as any;
    expect(res.mode).toBe('history-only');
    expect(res.added.work_runs).toBe(1);
    expect(res.added.resource_consumption).toBe(1);
    expect(res.added.failure_signals).toBe(1);

    // Local capability state and verification evidence stay untouched.
    const localCap = targetDb
      .prepare("SELECT lifecycle FROM capabilities WHERE id = 'combo:shared'")
      .get() as any;
    expect(localCap.lifecycle).toBe('broken');
    expect(
      targetDb.prepare("SELECT COUNT(*) n FROM capabilities WHERE id = 'combo:remote-only'").get()
        ?.n
    ).toBe(0);
    expect(targetDb.prepare('SELECT COUNT(*) n FROM session_learning').get()?.n).toBe(0);
    expect(targetDb.prepare('SELECT COUNT(*) n FROM frontier_snapshots').get()?.n).toBe(0);

    // Missing goal_id was nulled so the work run and its resources still imported.
    const run = targetDb
      .prepare("SELECT goal_id FROM work_runs WHERE id = 'run-hist'")
      .get() as any;
    expect(run.goal_id).toBeNull();
  });

  it('persists machineId, syncs work_events, and reports missing capabilities in history-only imports', () => {
    const firstId = machineId(sourceDb);
    expect(machineId(sourceDb)).toBe(firstId);
    expect(machineId(targetDb)).not.toBe(firstId);

    sourceDb
      .prepare(
        "INSERT INTO capabilities (id, name, domain, description, state) VALUES ('combo:only-src', 'Only Src', 'devops', 'x', 'unlocked')"
      )
      .run();
    beginRun(sourceDb as never, { id: 'run-ev', goal: 'ev', runType: 'task', source: 'test' });
    addEvent(sourceDb as never, 'run-ev', { kind: 'tool', action: 'mcp__github__list_issues' });
    recordUse(sourceDb as never, 'run-ev', 'combo:only-src', { durationSeconds: 2 });

    exportSync(sourceDb, syncFile);
    const res = importSync(targetDb, syncFile, { historyOnly: true }) as any;
    expect(res.added.work_events).toBe(1);
    expect(res.missing_capabilities).toEqual(['combo:only-src']);
    expect(res.note).toContain('combo:only-src');

    const events = targetDb
      .prepare("SELECT action FROM work_events WHERE run_id = 'run-ev'")
      .all() as any[];
    expect(events.map(e => e.action)).toEqual(['mcp__github__list_issues']);
  });
});

describe('in-process CLI flag handling', () => {
  it('returns JSON for briefing when --json flag is passed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ambit-cli-test-'));
    const dbPath = join(dir, 'test.db');
    const db = getDb(dbPath);
    migrate(db);
    db.prepare(
      "INSERT INTO capabilities (id, name, domain, description, state) VALUES ('c1', 'Cap', 'devops', 'test', 'reached')"
    ).run();

    const result = capture(db, ['briefing', '--json']) as any;
    expect(typeof result).toBe('object');
    expect(result).toHaveProperty('environment');
    expect(result).toHaveProperty('before_acting');

    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
