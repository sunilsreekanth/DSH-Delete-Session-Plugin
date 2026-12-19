// Focused, disposable tests for the Host deletion service. No real DSH
// profile or session data is touched: every test builds a temporary store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHardDeleteService } from '../index.js';

async function exists(path) {
  try { await access(path); return true; } catch { return false; }
}

/** Opaque synthetic cwd carried by fake headers; these tests never resolve it on disk. */
const FAKE_CWD = 'synthetic-project';

/** Build a fake Host context around real temp directories and realistic services. */
async function fixture(headers, options = {}) {
  const parent = await mkdtemp(join(tmpdir(), 'dsh-sdh-test-'));
  const root = join(parent, 'sessions');
  const snapshots = [];
  const files = new Map();
  for (const header of headers) {
    const project = join(root, 'project-' + (header.id.includes('child') ? 'p' : 'p'));
    const sessionDir = join(project, header.id);
    await mkdir(sessionDir, { recursive: true });
    const log = join(sessionDir, 'session.v4.jsonl.zstd');
    await writeFile(log, 'synthetic log for ' + header.id, 'utf8');
    files.set(header.id, { project, sessionDir, log });
    snapshots.push({ header, revision: 'r1', location: { kind: 'jsonl', path: log }, sizeBytes: 30 });
  }
  const persistence = {
    root, config: { root },
    coldLogMemo: new Map(headers.map(h => [h.id, {}])),
    listedHeaders: new Map(headers.map(h => [files.get(h.id).log, {}])),
    migrationPreparations: new Map(),
    list: async () => snapshots.map(snapshot => ({ ...snapshot })),
  };
  const registry = {
    archivedSessionIds: [], pinnedSessionIds: [],
    events: [],
    workspaces: [],
    list() { return this.workspaces; },
    async unarchiveSession(id) {
      this.events.push(['unarchive', id]); this.archivedSessionIds = this.archivedSessionIds.filter(x => x !== id);
      if (this.archivedSessionIds.includes(id)) throw new Error('unarchive failed');
    },
    async unpinSession(id) {
      this.events.push(['unpin', id]); this.pinnedSessionIds = this.pinnedSessionIds.filter(x => x !== id);
    },
    headers: new Map(headers.map(h => [h.id, h])),
    sessionPaths: new Map(headers.map(h => [h.id, join(root, 'project-p')])),
    missingSessionPaths: new Set(), invalidSessionPaths: new Map(),
  };
  for (const header of headers) {
    const record = { path: FAKE_CWD, title: 'Project', sessionIds: [header.id], createdAt: '', updatedAt: '' };
    const workspace = {
      record,
      get sessionIds() { return record.sessionIds; },
      async detachSession(id) {
        registry.events.push(['detach', id]);
        record.sessionIds = record.sessionIds.filter(x => x !== id);
      },
    };
    registry.workspaces.push(workspace);
  }
  const cacheDeleted = [];
  const emitted = [];
  const detachCalls = [];
  const agents = new Map(), stored = new Map();
  const liveSessions = {
    get: id => stored.get(id),
    liveEntryFor(session) {
      if (!stored.has(session.id)) throw new Error('not live');
      return { detach() { stored.delete(session.id); detachCalls.push(session.id); } };
    },
  };
  const services = new Map([
    ['sessionPersistence', persistence], ['workspaceRegistry', registry], ['agents', { get: id => agents.get(id) }],
    ['sessions', liveSessions],
    ['sessionProjectionCache', { table: { delete: async id => { cacheDeleted.push(id); return true; } }, checkpointRowsForHeader: () => ({ title: { val: 'A saved title' } }) }],
  ]);
  const ctx = {
    sessionPersistence: persistence, workspaceRegistry: registry,
    get: name => services.get(name),
    emit: (...args) => emitted.push(args),
    logger: { warn() {} },
  };
  return {
    parent, root, persistence, registry, ctx, files, agents, stored, liveSessions, cacheDeleted, emitted, detachCalls,
    service: createHardDeleteService(ctx, options),
    cleanup: () => rm(parent, { recursive: true, force: true }),
  };
}

const header = (id, extra = {}) => ({ id, version: 4, createdAt: 100, isSeeded: false, cwd: FAKE_CWD, ...extra });

test('cold parent with a cold child: status is deletable, delete removes both and all references', async () => {
  const f = await fixture([header('parent-1'), header('child-1', { parentSession: 'parent-1', origin: 'subagent' })]);
  try {
    // Put both ids in registry state to ensure cleanup covers archive, pin, and accounting.
    f.registry.archivedSessionIds = ['parent-1'];
    f.registry.pinnedSessionIds = ['child-1'];
    f.registry.workspaces[1].record.sessionIds = ['child-1'];
    const status = await f.service.statusOf('parent-1');
    assert.equal(status.exists, true);
    assert.equal(status.deletable, true);
    assert.deepEqual(status.descendants, ['child-1']);
    assert.equal(status.archived, true);
    assert.equal(status.title, 'A saved title');
    const result = await f.service.deleteSession('parent-1', true);
    assert.deepEqual(result.deleted, ['parent-1', 'child-1']);
    assert.equal(result.subSessions, 1);
    assert.equal(result.complete, true);
    assert.deepEqual(result.residue, []);
    assert.deepEqual(result.warnings, []);
    assert.equal(await exists(f.files.get('parent-1').log), false);
    assert.equal(await exists(f.files.get('child-1').log), false);
    assert.equal(await exists(f.files.get('parent-1').sessionDir), false);
    assert.equal(await exists(f.files.get('child-1').sessionDir), false);
    // Staging directory is created outside the store and pruned after success.
    assert.equal(await exists(join(f.parent, '.dsh-session-hard-delete-staging')), false);
    assert.equal(await f.persistence.list().then(r => r.length), 2, 'fake list is static; real list rescans directories');
    assert.deepEqual(f.registry.workspaces[0].record.sessionIds, []);
    assert.deepEqual(f.registry.workspaces[1].record.sessionIds, []);
    assert.deepEqual(f.registry.archivedSessionIds, []);
    assert.deepEqual(f.registry.pinnedSessionIds, []);
    assert.deepEqual(f.registry.events, [['detach', 'parent-1'], ['detach', 'child-1'], ['unarchive', 'parent-1'], ['unpin', 'child-1']]);
    assert.deepEqual(f.cacheDeleted, ['parent-1', 'child-1']);
    assert.equal(f.persistence.coldLogMemo.size, 0);
    assert.equal(f.persistence.listedHeaders.size, 0);
    assert.equal(f.registry.headers.size, 0);
    assert.deepEqual(f.emitted.map(e => e[1]), ['parent-1', 'child-1']);
    assert.equal(await exists(dirname(f.root)), true);
  } finally { await f.cleanup(); }
});

test('confirmation must be the boolean true and a missing session is reported', async () => {
  const f = await fixture([header('solo-1')]);
  try {
    await assert.rejects(f.service.deleteSession('solo-1', false), e => e.code === 'CONFIRMATION_REQUIRED' && e.status === 400);
    await assert.rejects(f.service.deleteSession('solo-1', 'true'), e => e.code === 'CONFIRMATION_REQUIRED');
    await assert.rejects(f.service.deleteSession('missing', true), e => e.code === 'NOT_FOUND' && e.status === 404);
    await assert.rejects(f.service.statusOf(''), e => e.code === 'INVALID_SESSION');
    assert.equal(await exists(f.files.get('solo-1').log), true);
    assert.deepEqual(f.registry.events, []);
  } finally { await f.cleanup(); }
});

test('a running session is refused without touching files, detaching, or registry', async () => {
  const f = await fixture([header('idle-1'), header('busy-1')]);
  try {
    f.agents.set('idle-1', { status: 'idle' });
    f.agents.set('busy-1', { status: 'running' });
    assert.equal((await f.service.statusOf('busy-1')).reason, 'running');
    await assert.rejects(f.service.deleteSession('busy-1', true), e => e.code === 'SESSION_RUNNING' && e.status === 409);
    assert.equal(await exists(f.files.get('busy-1').log), true);
    assert.equal(await exists(f.files.get('idle-1').log), true);
    assert.deepEqual(f.detachCalls, []);
    assert.deepEqual(f.registry.events, []);
    assert.deepEqual(f.cacheDeleted, []);
  } finally { await f.cleanup(); }
});

test('an idle resident session is detached and deleted; without a release capability it is refused', async () => {
  const f = await fixture([header('idle-1')]);
  try {
    f.agents.set('idle-1', { status: 'idle' });
    f.stored.set('idle-1', { id: 'idle-1' });
    const status = await f.service.statusOf('idle-1');
    assert.equal(status.deletable, true);
    assert.equal(status.reason, null);
    const result = await f.service.deleteSession('idle-1', true);
    assert.deepEqual(result.detached, ['idle-1']);
    assert.equal(result.wasResident, true);
    assert.deepEqual(result.deleted, ['idle-1']);
    assert.deepEqual(f.detachCalls, ['idle-1']);
    assert.equal(f.stored.has('idle-1'), false);
    assert.equal(await exists(f.files.get('idle-1').sessionDir), false);
    assert.deepEqual(f.registry.events, [['detach', 'idle-1']]);
    assert.deepEqual(f.cacheDeleted, ['idle-1']);

    const g = await fixture([header('stuck-1')]);
    try {
      g.stored.set('stuck-1', { id: 'stuck-1' });
      delete g.liveSessions.liveEntryFor;
      assert.equal((await g.service.statusOf('stuck-1')).reason, 'open');
      await assert.rejects(g.service.deleteSession('stuck-1', true), e => e.code === 'SESSION_OPEN' && e.status === 409);
      assert.equal(await exists(g.files.get('stuck-1').log), true);
      assert.deepEqual(g.detachCalls, []);
      assert.deepEqual(g.cacheDeleted, []);
    } finally { await g.cleanup(); }
  } finally { await f.cleanup(); }
});

test('a running descendant blocks the whole parent deletion; a stuck resident one does too', async () => {
  const f = await fixture([header('root-a'), header('sub-a', { parentSession: 'root-a' }), header('deep-a', { parentSession: 'sub-a' })]);
  try {
    f.agents.set('deep-a', { status: 'running' });
    const status = await f.service.statusOf('root-a');
    assert.equal(status.deletable, false);
    assert.equal(status.reason, 'running');
    await assert.rejects(f.service.deleteSession('root-a', true), e => e.code === 'SESSION_RUNNING');
    for (const id of ['root-a', 'sub-a', 'deep-a']) assert.equal(await exists(f.files.get(id).log), true);
    f.agents.delete('deep-a');
    f.stored.set('sub-a', { id: 'sub-a' });
    // A normal resident child would make the parent deletable; force the
    // no-release-capability branch to prove the parent refuses as a unit.
    delete f.liveSessions.liveEntryFor;
    assert.equal((await f.service.statusOf('root-a')).reason, 'open');
    await assert.rejects(f.service.deleteSession('root-a', true), e => e.code === 'SESSION_OPEN');
    for (const id of ['root-a', 'sub-a', 'deep-a']) assert.equal(await exists(f.files.get(id).log), true);
    assert.deepEqual(f.detachCalls, []);
    assert.deepEqual(f.registry.events, []);
  } finally { await f.cleanup(); }
});

test('an artifact path that is not the session’s own encoded directory is refused before any rename', async () => {
  const f = await fixture([header('aaa'), header('bbb')]);
  try {
    // Corrupt the first snapshot so it points at bbb's directory.
    const original = f.persistence.list;
    f.persistence.list = async () => {
      const rows = await original();
      return rows.map(row => row.header.id === 'aaa' ? { ...row, location: { kind: 'jsonl', path: f.files.get('bbb').log } } : row);
    };
    await assert.rejects(f.service.deleteSession('aaa', true), e => e.code === 'UNEXPECTED_LAYOUT' && e.status === 500);
    for (const id of ['aaa', 'bbb']) assert.equal(await exists(f.files.get(id).log), true);
    assert.deepEqual(f.registry.events, []);
    assert.equal(await exists(join(f.parent, '.dsh-session-hard-delete-staging')), false);
  } finally { await f.cleanup(); }
});

test('staging is invisible to a listing that scans real directories, and a failed second rename rolls back the first', async () => {
  // 'two' is a child of 'one', so both belong to the same deletion.
  const f = await fixture([header('one'), header('two', { parentSession: 'one' })]);
  try {
    // Remove the second directory behind the fake listing's back: validating
    // 'one' and renaming it succeeds, then 'two' fails to rename with ENOENT.
    await rm(f.files.get('two').sessionDir, { recursive: true, force: true });
    assert.equal(await exists(f.files.get('two').sessionDir), false, 'second directory is gone before deletion');
    assert.equal(await exists(f.files.get('one').sessionDir), true, 'first directory still exists');
    await assert.rejects(f.service.deleteSession('one', true), e => e.code === 'STAGE_FAILED');
    // The first directory was staged and then renamed back by rollback.
    assert.equal(await exists(f.files.get('one').log), true);
    assert.equal((await readdir(f.files.get('one').sessionDir)).includes('session.v4.jsonl.zstd'), true);
    assert.deepEqual(f.registry.events, []);
    // No data or empty staging directory was left behind.
    assert.equal(await exists(join(f.parent, '.dsh-session-hard-delete-staging')), false);
  } finally { await f.cleanup(); }
});

test('an OS erase failure is reported as incomplete with the exact leftover staging path, never as clean success', async () => {
  const f = await fixture([header('locked-1')], {
    remove: async () => { const error = new Error('simulated sharing violation'); error.code = 'EBUSY'; throw error; },
  });
  try {
    const result = await f.service.deleteSession('locked-1', true);
    assert.deepEqual(result.deleted, ['locked-1']);
    assert.equal(result.complete, false);
    assert.equal(result.residue.length, 1);
    assert.equal(result.residue[0].id, 'locked-1');
    assert.equal(await exists(result.residue[0].path), true, 'the staged directory really remains on disk');
    assert.equal(result.residue[0].path.startsWith(join(f.parent, '.dsh-session-hard-delete-staging')), true);
    assert.equal(await exists(f.files.get('locked-1').sessionDir), false, 'the active store path is already gone');
    assert.equal(result.warnings.some(w => w.includes('simulated sharing violation')), true);
    assert.equal(f.registry.archivedSessionIds.includes('locked-1'), false);
    assert.equal(f.stored.has('locked-1'), false);
  } finally { await f.cleanup(); }
});
