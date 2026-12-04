import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { entry } from './project.mjs';
import { sendToCodexThread, withdrawNativeMessage } from './codex.mjs';
import { threadLink } from './thread-tools.mjs';
import { boardClock } from './board.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const quote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const leaseMs = 120000;

const receiptDirectory = (directory) => join(directory, 'direct-receipts');
const receiptFile = (directory, id) => join(receiptDirectory(directory), `${id}.json`);
const validId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function readDirectReceipt(directory, id, threadId) {
  if (typeof id !== 'string' || !validId.test(id)) throw new Error('Use the Relay Desk message ID.');
  const path = receiptFile(directory, id);
  const info = lstatSync(path);
  if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error('Relay Desk requires a private direct-receipt file.');
  }
  const receipt = JSON.parse(readFileSync(path, 'utf8'));
  if (receipt.threadId !== threadId) throw new Error('Run this from the addressed Codex chat.');
  return receipt.token;
}

export function directDispatches(db, directory, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const time = boardClock(timeZone);
  db.exec(`
    CREATE TABLE IF NOT EXISTS direct_dispatches (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      request_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      state TEXT NOT NULL,
      error TEXT,
      ack_hash TEXT NOT NULL,
      lease_until INTEGER,
      updated_at INTEGER NOT NULL,
      UNIQUE (scope, request_key)
    );
    CREATE TABLE IF NOT EXISTS direct_reports (
      dispatch_id TEXT PRIMARY KEY,
      disposition TEXT NOT NULL,
      report TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS direct_notices (
      dispatch_id TEXT NOT NULL,
      event TEXT NOT NULL,
      state TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (dispatch_id, event)
    );
  `);
  const additions = { direct_dispatches: { subject: 'TEXT', worker_alias: 'TEXT', accepted_state: 'TEXT',
    claude_project_id: 'TEXT', metadata_json: 'TEXT', replaced_by: 'TEXT', ack_at: 'INTEGER', native_queue_id: 'TEXT' }, direct_reports: { details_json: 'TEXT' } };
  for (const [table, columns] of Object.entries(additions)) {
    for (const [column, type] of Object.entries(columns)) {
      if (db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column)) continue;
      try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`); }
      catch (error) {
        if (!db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column)) throw error;
      }
    }
  }

  const byId = db.prepare('SELECT * FROM direct_dispatches WHERE id = ?');
  const byKey = db.prepare('SELECT * FROM direct_dispatches WHERE scope = ? AND request_key = ?');
  const notices = db.prepare('SELECT event, state, updated_at FROM direct_notices WHERE dispatch_id = ?');
  const noticeState = (row) => row.state === 'sending' && row.updated_at < Date.now() - 30000 ? 'uncertain' : row.state;
  function inScope(row, scope, workspaceScope) {
    return row && (row.scope === scope || row.claude_project_id === scope ||
      (workspaceScope && row.scope === workspaceScope && !row.claude_project_id));
  }
  function view(row, briefRevision) {
    const metadata = row.metadata_json ? JSON.parse(row.metadata_json) : null;
    const report = db.prepare('SELECT rowid AS order_id, disposition, report, created_at, details_json FROM direct_reports WHERE dispatch_id = ?').get(row.id);
    const outcome = report && { disposition: report.disposition, report: report.report, created_at: report.created_at, time: time(report.created_at) };
    if (report?.details_json) {
      const relevant = db.prepare(`SELECT d.id, d.thread_id, r.rowid AS order_id, r.created_at,
        json_extract(item.value, '$.verdict') AS verdict FROM direct_reports r
        JOIN direct_dispatches d ON d.id = r.dispatch_id, json_each(r.details_json) item
        WHERE d.claude_project_id = ? AND d.id <> ? AND json_extract(item.value, '$.commit') = ?
        ORDER BY r.created_at DESC, d.rowid DESC LIMIT 10`);
      outcome.verdicts = JSON.parse(report.details_json).map((item) => {
        const others = relevant.all(row.claude_project_id, row.id, item.commit);
        const newer = others.find((entry) => entry.created_at > report.created_at ||
          (entry.created_at === report.created_at && entry.order_id > report.order_id));
        const conflict = others.find((entry) => entry.thread_id !== row.thread_id && entry.verdict !== item.verdict);
        return { ...item, ...(newer ? { overtakenBy: newer.id } : {}), ...(conflict ? {
          conflictingVerdict: { id: conflict.id, threadId: conflict.thread_id, verdict: conflict.verdict },
        } : {}) };
      });
      if (briefRevision && metadata?.briefRevision && metadata.briefRevision !== briefRevision) outcome.briefChanged = true;
    }
    return {
      id: row.id, threadId: row.thread_id, link: threadLink(row.thread_id), state: row.state,
      error: row.error, requestKey: row.request_key, updatedAt: row.updated_at, updatedTime: time(row.updated_at), timeZone,
      subject: row.subject, workerAlias: row.worker_alias,
      ...(row.native_queue_id ? { queueId: row.native_queue_id } : {}),
      acceptedState: row.accepted_state, acknowledged: row.state === 'delivered',
      delivery: { state: row.state === 'delivered' ? 'acknowledged' : row.state === 'live-accepted' ? 'delivered' :
        row.state === 'codex-inbox' ? 'queued' : row.state, acknowledgedAt: row.ack_at ?? null },
      ...(metadata ? { task: metadata } : {}), ...(row.replaced_by ? { replacedByRequestKey: row.replaced_by } : {}),
      notifications: Object.fromEntries(notices.all(row.id).map((notice) => [notice.event, noticeState(notice)])),
      outcome: outcome ?? null,
    };
  }

  function recover() {
    const now = Date.now();
    db.prepare(`
      UPDATE direct_dispatches SET state = 'uncertain', updated_at = ?, lease_until = NULL,
        error = 'The direct send ended without a host receipt. Check the target chat before retrying.'
      WHERE state = 'sending' AND lease_until <= ?
    `).run(now, now);
  }

  async function withdraw(row, socket, { threadId, replacementKey, nativeId } = {}) {
    if (threadId && row.thread_id !== threadId) throw new Error('The dispatch belongs to a different Codex chat.');
    if (row.state === 'cancelled') {
      if (replacementKey && row.replaced_by !== replacementKey) throw new Error('This dispatch already has a different withdrawal record.');
      return view(row);
    }
    if (row.state !== 'failed' && row.state !== 'codex-inbox') throw new Error(`This dispatch is ${row.state}. Only a still-queued or failed send can be withdrawn.`);
    if (row.state === 'codex-inbox' && !(await withdrawNativeMessage(row.thread_id, row.id, socket, nativeId))) {
      throw new Error('This dispatch is no longer in the native Codex queue. Check the recipient before replacing it.');
    }
    const cancelled = db.prepare(`UPDATE direct_dispatches SET state='cancelled', replaced_by=?, updated_at=?
      WHERE id=? AND state=? RETURNING *`).get(replacementKey ?? null, Date.now(), row.id, row.state);
    if (!cancelled) throw new Error('The dispatch changed during withdrawal. Check its delivery record.');
    return view(cancelled);
  }

  return {
    async send(scope, endpoint, { message, delivery, requestKey, workerAlias, claudeProjectId, metadata }, socket) {
      recover();
      const fingerprintFor = (mode) => digest(JSON.stringify([endpoint.session, mode, socket || null, message]));
      const fingerprint = fingerprintFor(delivery);
      const key = requestKey || fingerprint;
      let id = randomUUID();
      const token = randomBytes(24).toString('base64url');
      const ackHash = digest(token);
      const now = Date.now();
      const inserted = db.prepare(`
        INSERT INTO direct_dispatches (id, scope, request_key, fingerprint, thread_id, state, ack_hash, lease_until, updated_at, subject, worker_alias, claude_project_id, metadata_json)
        VALUES (?, ?, ?, ?, ?, 'sending', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(scope, request_key) DO NOTHING
      `).run(id, scope, key, fingerprint, endpoint.session, ackHash, now + leaseMs, now,
        message.split('\n', 1)[0].slice(0, 160), workerAlias ?? null, claudeProjectId ?? null, metadata ? JSON.stringify(metadata) : null);
      if (!inserted.changes) {
        const existing = byKey.get(scope, key);
        const canChangeRoute = existing.state === 'failed' && existing.accepted_state === null &&
          delivery !== 'live' && existing.fingerprint === fingerprintFor('live');
        if (existing.fingerprint !== fingerprint && !canChangeRoute) throw new Error('That request key was used for another direct send.');
        id = existing.id;
        const claimed = db.prepare(`UPDATE direct_dispatches SET state = 'sending', error = NULL,
          fingerprint = ?, ack_hash = ?, updated_at = ?, lease_until = ?
          WHERE id = ? AND state = 'failed' AND accepted_state IS NULL AND fingerprint = ?`)
          .run(fingerprint, ackHash, now, now + leaseMs, id, existing.fingerprint);
        if (!claimed.changes) return view(byId.get(id));
      }
      const folder = receiptDirectory(directory);
      const temporary = join(folder, `${randomUUID()}.tmp`);
      try {
        mkdirSync(folder, { mode: 0o700, recursive: true });
        const owner = lstatSync(folder);
        if (!owner.isDirectory() || owner.uid !== process.getuid() || (owner.mode & 0o077)) {
          throw new Error('Unsafe receipt directory.');
        }
        try {
          writeFileSync(temporary, JSON.stringify({ threadId: endpoint.session, token }), { mode: 0o600, flag: 'wx' });
          renameSync(temporary, receiptFile(directory, id));
        } finally { rmSync(temporary, { force: true }); }
      } catch {
        db.prepare(`
          UPDATE direct_dispatches SET state = 'failed', error = ?, updated_at = ?, lease_until = NULL
          WHERE id = ? AND state = 'sending' AND ack_hash = ?
        `).run('The private receipt file could not be created. Nothing was sent.', Date.now(), id, ackHash);
        return view(byId.get(id));
      }
      const command = (verb) => [process.execPath, entry, verb, directory, id].map(quote).join(' ');
      const envelope = [
        message,
        `Relay Desk message ID: ${id}`,
        `To acknowledge receipt in this Codex chat, run: ${command('codex-acknowledge')}`,
        metadata?.items?.length
          ? `To report these pinned review items, run ${command('codex-verdict')} with a JSON object containing body and verdicts. Each verdict has key, commit, verdict, evidencePath and optional note. Use one entry per review item.`
          : `To report the outcome to the sender, run ${command('codex-report')} completed with the report on standard input. Use blocked for an unresolved blocker.`,
      ].join('\n\n');
      let state, error = null;
      try {
        state = (await sendToCodexThread(endpoint, envelope, delivery, socket)).state;
      } catch (cause) {
        const known = cause.code === 'CODEX_NO_ACTIVE_TURN';
        state = known ? 'failed' : 'uncertain';
        error = known
          ? 'The selected live route is unavailable. Nothing was queued. Retry the same message and request key with delivery set to auto or inbox.'
          : 'Codex did not confirm this direct send. Check the target chat or shared host before retrying.';
      }
      db.prepare(`
        UPDATE direct_dispatches SET accepted_state = ?,
          state = CASE WHEN state = 'sending' THEN ? ELSE state END,
          error = CASE WHEN state = 'sending' THEN ? ELSE error END,
          updated_at = ?, lease_until = NULL
        WHERE id = ? AND ack_hash = ?
      `).run(['live-accepted', 'codex-inbox'].includes(state) ? state : null, state, error, Date.now(), id, ackHash);
      return view(byId.get(id));
    },

    work(scope, { limit, workerBefore = Number.MAX_SAFE_INTEGER, includeClosed, briefRevision }) {
      recover();
      const rows = db.prepare(`SELECT d.rowid AS cursor, d.* FROM direct_dispatches d
        LEFT JOIN direct_reports r ON d.id = r.dispatch_id
        WHERE d.scope = ? AND d.rowid < ? AND (? OR r.disposition IS NULL OR r.disposition = 'blocked')
        ORDER BY d.rowid DESC LIMIT ?`).all(scope, workerBefore, Number(includeClosed), limit + 1);
      const items = rows.slice(0, limit).map((row) => ({ ...view(row, briefRevision), cursor: row.cursor }));
      return { items, nextBefore: rows.length > limit ? items.at(-1).cursor : null };
    },

    status(scope, id, briefRevision, workspaceScope) {
      recover();
      const row = byId.get(id);
      if (!inScope(row, scope, workspaceScope)) throw new Error('Direct message was not found in this scope.');
      return view(row, briefRevision);
    },

    resolve(scope, id, workspaceScope) {
      const row = byId.get(id);
      return inScope(row, scope, workspaceScope) ? view(row) : null;
    },

    resolveQueue(scope, queueId, workspaceScope, threadId) {
      const rows = db.prepare(`SELECT * FROM direct_dispatches WHERE native_queue_id=? AND (? IS NULL OR thread_id=?)`)
        .all(queueId, threadId ?? null, threadId ?? null).filter((row) => inScope(row, scope, workspaceScope));
      if (rows.length > 1) throw new Error('This native queue ID matched multiple chats. Supply the exact threadId.');
      return rows.length ? view(rows[0]) : null;
    },

    rememberQueueId(dispatch, queueId) {
      db.prepare('UPDATE direct_dispatches SET native_queue_id=? WHERE id=? AND native_queue_id IS NULL').run(queueId, dispatch.id);
    },

    queueThreads(scope, workspaceScope) {
      return db.prepare(`SELECT thread_id FROM direct_dispatches WHERE state='codex-inbox'
        AND (scope=? OR claude_project_id=? OR (scope=? AND claude_project_id IS NULL))
        GROUP BY thread_id ORDER BY MAX(updated_at) DESC`).all(scope, scope, workspaceScope ?? null).map((row) => row.thread_id);
    },

    workerProject(thread, id, token) {
      const row = byId.get(id);
      if (!row?.claude_project_id || row.thread_id !== thread || row.ack_hash !== digest(token) || row.state === 'cancelled') {
        throw new Error('Use a Relay Desk dispatch receipt addressed to this Codex chat in a linked project.');
      }
      return row.claude_project_id;
    },

    projectThreads(scope) {
      return db.prepare(`SELECT thread_id AS session FROM direct_dispatches WHERE scope = ?
        GROUP BY thread_id ORDER BY MAX(updated_at) DESC LIMIT 16`).all(scope);
    },

    latestVerdict(scope, thread, briefRevision) {
      const row = db.prepare(`SELECT d.* FROM direct_reports r JOIN direct_dispatches d ON d.id=r.dispatch_id
        WHERE d.scope=? AND d.thread_id=? ORDER BY r.created_at DESC, d.rowid DESC LIMIT 1`).get(scope, thread);
      if (!row) return null;
      const { outcome } = view(row, briefRevision);
      const { report, verdicts, ...details } = outcome;
      return { id: row.id, subject: row.subject, ...details, summary: report.trim().split('\n', 1)[0].slice(0, 140),
        ...(verdicts ? { verdictCount: verdicts.length, verdicts: verdicts.slice(0, 5).map(({ note, evidencePath, ...item }) => item) } : {}) };
    },

    async cancel(scope, requestKey, socket, options = {}) {
      recover();
      const row = byKey.get(scope, requestKey) || (options.workspaceScope && byKey.get(options.workspaceScope, requestKey));
      return inScope(row, scope, options.workspaceScope) ? withdraw(row, socket, options) : null;
    },

    async cancelById(scope, id, socket, options = {}) {
      recover();
      const row = byId.get(id);
      if (!inScope(row, scope, options.workspaceScope)) throw new Error('Direct message was not found in this scope.');
      return withdraw(row, socket, options);
    },

    nextOfflineReply(projectId) {
      const row = db.prepare(`SELECT d.* FROM direct_reports r
        JOIN direct_dispatches d ON d.id = r.dispatch_id
        LEFT JOIN direct_notices n ON n.dispatch_id = d.id AND n.event = 'reply'
        WHERE d.claude_project_id = ? AND (n.state IS NULL OR n.state = 'offline')
        ORDER BY r.created_at, d.rowid LIMIT 1`).get(projectId);
      return row ? view(row) : null;
    },

    async notifyClaude(id, event, sendNotice) {
      const row = byId.get(id);
      if (!row.claude_project_id) return { ...view(row), notification: 'recorded' };
      const claimed = db.prepare(`INSERT INTO direct_notices VALUES (?, ?, 'sending', ?)
        ON CONFLICT(dispatch_id, event) DO UPDATE SET state = 'sending', updated_at = excluded.updated_at
        WHERE direct_notices.state = 'offline'`).run(id, event, Date.now());
      if (!claimed.changes) {
        const result = view(byId.get(id));
        return { ...result, notification: result.notifications[event] };
      }
      let state;
      try { state = await sendNotice(row.claude_project_id); }
      catch { state = 'uncertain'; }
      db.prepare('UPDATE direct_notices SET state = ?, updated_at = ? WHERE dispatch_id = ? AND event = ? AND state = ?')
        .run(state, Date.now(), id, event, 'sending');
      return { ...view(byId.get(id)), notification: state };
    },

    acknowledge(threadId, id, token) {
      const row = db.prepare(`
        UPDATE direct_dispatches SET state = 'delivered', updated_at = ?, error = NULL, lease_until = NULL,
          ack_at = COALESCE(ack_at, ?)
        WHERE id = ? AND thread_id = ? AND ack_hash = ? AND state <> 'cancelled'
        RETURNING *
      `).get(Date.now(), Date.now(), id, threadId, digest(token));
      if (!row) throw new Error('This receipt does not match the addressed Codex chat.');
      return view(row);
    },

    report(threadId, id, token, disposition, body, verdicts) {
      const row = byId.get(id);
      if (!row || row.state === 'cancelled' || row.thread_id !== threadId || row.ack_hash !== digest(token)) {
        throw new Error('This report does not match the addressed Codex chat.');
      }
      const items = row.metadata_json ? JSON.parse(row.metadata_json).items : null;
      if (items?.length && !verdicts) throw new Error('Use codex-verdict to report each pinned review item.');
      if (verdicts && (!items?.length || verdicts.length !== items.length || new Set(verdicts.map((item) => item.key)).size !== verdicts.length ||
          verdicts.some((item) => !items.some((pin) => pin.key === item.key && pin.commit === item.commit)))) {
        throw new Error('Verdicts must match each review item key and commit from the assignment.');
      }
      const details = verdicts ? JSON.stringify(verdicts) : null;
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`
          INSERT INTO direct_reports (dispatch_id, disposition, report, created_at, details_json)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT(dispatch_id) DO NOTHING
        `).run(id, disposition, body, Date.now(), details);
        const saved = db.prepare('SELECT disposition, report, details_json FROM direct_reports WHERE dispatch_id = ?').get(id);
        if (saved.disposition !== disposition || saved.report !== body || saved.details_json !== details) {
          throw new Error('This direct dispatch already has a different final report.');
        }
        db.prepare("UPDATE direct_dispatches SET state = 'delivered', error = NULL, lease_until = NULL, updated_at = ?, ack_at=COALESCE(ack_at,?) WHERE id = ?")
          .run(Date.now(), Date.now(), id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return view(byId.get(id));
    },
  };
}
