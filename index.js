/**
 * Host half of Permanent session delete.
 *
 * Adds two same-origin, authenticated JSON routes under
 * /api/session-hard-delete. The client uses them to decide whether the
 * right-click action is available and to perform it after confirmation.
 *
 * Scope: DSH 0.3.0-rc.3's JSONL session persistence, its workspace registry,
 * and its projection cache. No third-party modules, install scripts, or
 * background work are used. The plugin keeps no copy of deleted data.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const ROUTE_PREFIX = '/api/session-hard-delete';
const GUARD_HEADER = 'x-dsh-session-hard-delete';
const MAX_BODY_BYTES = 16 * 1024;
const STAGING_DIR = '.dsh-session-hard-delete-staging';

/** Wait for the Host services this bundle extends before apply() runs. */
export const inject = ['webServer', 'sessionPersistence', 'workspaceRegistry'];

class DeleteError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'SessionHardDeleteError';
    this.status = status;
    this.code = code;
  }
}

/** Mirror the backend's reversible path-segment encoding for the directory check. */
function encodeSegment(raw) {
  if (raw.length === 0) throw new DeleteError(400, 'INVALID_SESSION', 'The session id is empty.');
  if (raw === '.') return '~002E';
  if (raw === '..') return '~002E~002E';
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0');
  }
  return out;
}

/** Whether an id could be a session id at all (it must also exist in persistence). */
function validSessionId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f]/.test(value);
}

/**
 * Stateful read/delete operations over the live Host services. Exported for
 * focused tests with fake services; `apply()` uses it with the real context.
 */
export function createHardDeleteService(ctx, options = {}) {
  const persistence = ctx.sessionPersistence;
  const registry = ctx.workspaceRegistry;
  const removePath = options.remove ?? rm;
  let queue = Promise.resolve();

  /** Serialize deletions from this plugin so a parent and child cannot race each other. */
  function exclusive(operation) {
    const result = queue.then(operation, operation);
    queue = result.then(() => undefined, () => undefined);
    return result;
  }

  const agentOf = id => ctx.get('agents')?.get?.(id);
  const storedSessionOf = id => ctx.get('sessions')?.get?.(id);

  function agentBusy(id) {
    const agent = agentOf(id);
    return agent !== undefined && agent.status !== 'idle';
  }

  /** True when DSH still holds this session in memory, whether idle or working. */
  function liveSession(id) {
    return agentOf(id) !== undefined || storedSessionOf(id) !== undefined;
  }

  /**
   * The detach capability for an idle resident Session, or null when this DSH
   * build does not expose one. `liveEntryFor` is the same capability DSH's own
   * Session consumers use for reference-owned disposal.
   */
  function residentEntry(id) {
    const sessions = ctx.get('sessions');
    const session = storedSessionOf(id);
    if (session === undefined || typeof sessions?.liveEntryFor !== 'function') return null;
    try {
      const entry = sessions.liveEntryFor(session);
      return typeof entry?.detach === 'function' ? entry : null;
    } catch { return null; }
  }

  /** All persisted descendants of root, at any depth. */
  function descendantsOf(rootId, snapshots) {
    const children = new Map();
    for (const snapshot of snapshots) {
      const parent = snapshot?.header?.parentSession;
      if (typeof parent !== 'string') continue;
      const list = children.get(parent);
      if (list === undefined) children.set(parent, [snapshot.header.id]);
      else list.push(snapshot.header.id);
    }
    const found = [];
    const seen = new Set([rootId]);
    const pending = [...(children.get(rootId) ?? [])];
    while (pending.length > 0) {
      const id = pending.shift();
      if (seen.has(id)) continue;
      seen.add(id);
      found.push(id);
      pending.push(...(children.get(id) ?? []));
    }
    return found;
  }

  async function statusOfUnlocked(sessionId) {
    if (!validSessionId(sessionId)) throw new DeleteError(400, 'INVALID_SESSION', 'A valid session id is required.');
    const snapshots = await persistence.list();
    const byId = new Map(snapshots.map(snapshot => [snapshot.header.id, snapshot]));
    if (!byId.has(sessionId)) {
      return { sessionId, exists: false, deletable: false, descendants: [], archived: false, pinned: false, reason: 'not-found' };
    }
    const descendants = descendantsOf(sessionId, snapshots);
    const targets = [sessionId, ...descendants];
    const archivedIds = registry.archivedSessionIds ?? [];
    const pinnedIds = registry.pinnedSessionIds ?? [];
    let reason = null;
    if (targets.some(agentBusy)) reason = 'running';
    else if (targets.some(id => liveSession(id) && residentEntry(id) === null)) reason = 'open';
    return {
      sessionId,
      exists: true,
      deletable: reason === null,
      descendants,
      archived: archivedIds.includes(sessionId),
      pinned: pinnedIds.includes(sessionId),
      reason,
      title: projectionTitle(ctx.get('sessionProjectionCache'), byId.get(sessionId)),
    };
  }

  function statusOf(sessionId) {
    return exclusive(() => statusOfUnlocked(sessionId));
  }

  /**
   * Rename each session directory out of the persistence root. On return the
   * sessions are invisible to every listing and still on disk under staging.
   */
  async function stage(targets, snapshotsById) {
    const root = persistence.root ?? (typeof persistence.config?.root === 'string' ? resolve(persistence.config.root) : null);
    if (typeof root !== 'string' || !isAbsolute(root)) {
      throw new DeleteError(500, 'UNSUPPORTED_LAYOUT', 'This DSH version does not expose a local JSONL session root.');
    }
    const stagingRoot = join(dirname(root), STAGING_DIR);
    const staged = [];
    try {
      await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
      for (const id of targets) {
        const snapshot = snapshotsById.get(id);
        const location = snapshot?.location;
        if (location?.kind !== 'jsonl' || typeof location.path !== 'string') {
          throw new DeleteError(500, 'UNSUPPORTED_LAYOUT', 'A session has no local JSONL artifact.');
        }
        const from = dirname(location.path);
        const expected = join(root, relative(root, from).split(sep)[0] ?? '', encodeSegment(id));
        // Strong containment checks before renaming anything.
        if (from !== expected || basename(from) !== encodeSegment(id)) {
          throw new DeleteError(500, 'UNEXPECTED_LAYOUT', 'Refusing to delete a path that is not this session’s own directory.');
        }
        const inside = relative(root, from);
        if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) {
          throw new DeleteError(500, 'UNEXPECTED_LAYOUT', 'Refusing to delete outside the session store.');
        }
        const to = join(stagingRoot, `${id}-${Date.now()}-${randomUUID()}`);
        await rename(from, to);
        staged.push({ id, from, to });
      }
      return staged;
    } catch (error) {
      await rollbackStaged(staged);
      await removeEmptyStaging(stagingRoot);
      if (error instanceof DeleteError) throw error;
      throw new DeleteError(500, 'STAGE_FAILED', `Could not detach the session log for deletion: ${errorMessage(error)}`);
    }
  }

  async function rollbackStaged(staged) {
    for (const entry of [...staged].reverse()) {
      try { await rename(entry.to, entry.from); } catch { /* best effort: preserve the original failure */ }
    }
  }

  async function removeEmptyStaging(stagingRoot) {
    try {
      if ((await readdir(stagingRoot)).length === 0) await rmdir(stagingRoot);
    } catch { /* absent or not empty */ }
  }

  /** Remove registry references: workspace accounting, archive set, and pins. */
  async function forgetInRegistry(ids) {
    for (const workspace of registry.list()) {
      for (const id of ids) {
        // `record` is the raw durable account; `sessionIds` is its filtered
        // projection. Check both so an already-hidden stale slot is removed too.
        const accounted = workspace.record?.sessionIds?.includes(id) || workspace.sessionIds.includes(id);
        if (typeof workspace.detachSession === 'function' && accounted) {
          await workspace.detachSession(id);
        }
      }
    }
    const archived = new Set(registry.archivedSessionIds ?? []);
    const pinned = new Set(registry.pinnedSessionIds ?? []);
    for (const id of ids) {
      if (archived.has(id) && typeof registry.unarchiveSession === 'function') await registry.unarchiveSession(id);
      if (pinned.has(id) && typeof registry.unpinSession === 'function') await registry.unpinSession(id);
    }
  }

  /** Best-effort removal of derived in-process caches; durable truth is already gone. */
  async function forgetDerived(id) {
    const warnings = [];
    const cache = ctx.get('sessionProjectionCache');
    try {
      if (cache?.table && typeof cache.table.delete === 'function') await cache.table.delete(id);
    } catch (error) {
      warnings.push(`projection checkpoint: ${errorMessage(error)}`);
    }
    try {
      persistence.coldLogMemo?.delete?.(id);
      persistence.migrationPreparations?.delete?.(id);
      if (persistence.listedHeaders instanceof Map) persistence.listedHeaders.clear();
      registry.headers?.delete?.(id);
      registry.sessionPaths?.delete?.(id);
      registry.missingSessionPaths?.delete?.(id);
      registry.invalidSessionPaths?.delete?.(id);
    } catch (error) {
      warnings.push(`in-memory caches: ${errorMessage(error)}`);
    }
    // The query index reconciles against persistence.list() on its next search;
    // this signal lets client-side status maps drop the id as well.
    try { ctx.emit?.('api-session/removed', id); } catch { /* signal only */ }
    return warnings;
  }

  async function removeStaged(staged) {
    const errors = [];
    for (const entry of staged) {
      try { await removePath(entry.to, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
      catch (error) { errors.push({ id: entry.id, path: entry.to, message: errorMessage(error) }); }
    }
    // Prune now-empty staging/project directories, never the store root itself.
    try {
      const stagingRoot = dirname(staged[0]?.to ?? '');
      if (staged.length > 0 && basename(stagingRoot) === STAGING_DIR) {
        await removeEmptyStaging(stagingRoot);
      }
    } catch { /* optional housekeeping */ }
    return errors;
  }

  async function deleteUnlocked(sessionId, confirm) {
    if (confirm !== true) throw new DeleteError(400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation is required.');
    const status = await statusOfUnlocked(sessionId);
    if (!status.exists) throw new DeleteError(404, 'NOT_FOUND', 'That session no longer exists.');
    if (!status.deletable) {
      throw new DeleteError(409, status.reason === 'running' ? 'SESSION_RUNNING' : 'SESSION_OPEN',
        status.reason === 'running'
          ? 'This session is running. Wait for it to finish before deleting it.'
          : 'This session is open. Close it before deleting it permanently.');
    }
    const snapshots = await persistence.list();
    const byId = new Map(snapshots.map(snapshot => [snapshot.header.id, snapshot]));
    const ids = [sessionId, ...status.descendants];
    const releases = [];
    for (const id of ids) {
      if (!liveSession(id)) continue;
      const entry = residentEntry(id);
      if (entry === null) {
        throw new DeleteError(409, 'SESSION_OPEN', 'This session is held open by DSH in a way this plugin cannot release safely. Restart DSH and try again.');
      }
      releases.push({ id, entry });
    }
    // Wind down idle resident Sessions first so their store entries, projection
    // checkpoints, event connections, and write handles are released cleanly.
    const detached = [];
    for (const release of releases) {
      release.entry.detach();
      detached.push(release.id);
    }
    // Let the disposal listeners enqueue their cache/UI bookkeeping before the
    // directory moves and our own cache delete is sequenced behind them.
    if (detached.length > 0) await new Promise(resolve => setImmediate(resolve));
    const staged = await stage(ids, byId);
    // From here the logs are already hidden from listings; finish cleanup and
    // report any residue rather than pretending the data came back.
    let registryError = null;
    try { await forgetInRegistry(ids); }
    catch (error) { registryError = errorMessage(error); }
    const warnings = [];
    if (registryError !== null) warnings.push(`workspace registry: ${registryError}`);
    for (const id of ids) warnings.push(...await forgetDerived(id));
    const residue = await removeStaged(staged);
    for (const item of residue) warnings.push(`staged data for ${item.id}: ${item.message}`);
    return {
      deleted: ids, mainSession: sessionId, subSessions: ids.length - 1, detached, wasResident: detached.length > 0,
      // `complete: false` means DSH no longer references the Session, but the
      // operating system refused to erase at least one staged directory. The
      // Client must surface this as a failure with the exact leftover path.
      complete: residue.length === 0,
      residue: residue.map(item => ({ id: item.id, path: item.path })),
      warnings,
    };
  }

  function deleteSession(sessionId, confirm) {
    return exclusive(() => deleteUnlocked(sessionId, confirm));
  }

  return { statusOf, deleteSession };
}

function projectionTitle(cache, snapshot) {
  if (!cache || !snapshot?.header) return undefined;
  try {
    const rows = cache.checkpointRowsForHeader?.(snapshot.header, { acceptLowerFormatVersion: true });
    const title = rows?.title?.val;
    return typeof title === 'string' && title.length > 0 ? title : undefined;
  } catch { return undefined; }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function sendJson(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(text),
    ...extraHeaders,
  });
  res.end(text);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new DeleteError(413, 'BODY_TOO_LARGE', 'The request body is too large.');
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  let value;
  try { value = JSON.parse(text); }
  catch { throw new DeleteError(400, 'INVALID_JSON', 'The request body must be valid JSON.'); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new DeleteError(400, 'INVALID_JSON', 'The request body must be a JSON object.');
  }
  return value;
}

/** Register the plugin's only external surface. All resources are effects of this plugin. */
export function apply(ctx) {
  const service = createHardDeleteService(ctx);
  const guarded = handler => async (req, res) => {
    try {
      if (req.headers[GUARD_HEADER] !== '1') throw new DeleteError(403, 'FORBIDDEN', 'Missing plugin request header.');
      await handler(req, res);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      if (status >= 500) ctx.logger?.warn?.('session-hard-delete: %s', errorMessage(error));
      if (!res.headersSent) {
        sendJson(res, status, {
          ok: false,
          error: { code: typeof error?.code === 'string' ? error.code : 'INTERNAL', message: errorMessage(error) },
        }, status === 405 ? { allow: 'GET' } : {});
      } else if (!res.writableEnded) res.end();
    }
  };

  const statusRoute = {
    kind: 'exact',
    path: `${ROUTE_PREFIX}/status`,
    auth: 'required',
    handler: guarded(async (req, res) => {
      if (req.method !== 'GET') { sendJson(res, 405, { ok: false, error: { code: 'METHOD', message: 'Use GET.' } }, { allow: 'GET' }); return; }
      const url = new URL(req.url ?? '/', 'http://localhost');
      const status = await service.statusOf(url.searchParams.get('sessionId'));
      sendJson(res, 200, { ok: true, status });
    }),
  };

  const deleteRoute = {
    kind: 'exact',
    path: `${ROUTE_PREFIX}/delete`,
    auth: 'required',
    handler: guarded(async (req, res) => {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: { code: 'METHOD', message: 'Use POST.' } }, { allow: 'POST' }); return; }
      if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        throw new DeleteError(415, 'CONTENT_TYPE', 'Use application/json.');
      }
      const body = await readJsonBody(req);
      const result = await service.deleteSession(body.sessionId, body.confirm);
      sendJson(res, 200, { ok: true, ...result });
    }),
  };

  ctx.effect(() => ctx.webServer.register(statusRoute), 'session-hard-delete: status route');
  ctx.effect(() => ctx.webServer.register(deleteRoute), 'session-hard-delete: delete route');
}
