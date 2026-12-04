import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { teamKey } from './store.mjs';

export const claudeSendFields = {
  to: z.string().trim().min(1).max(100),
  subject: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(12000),
  requestKey: z.string().trim().min(1).max(128),
};
export const claudeInboxFields = { limit: z.number().int().min(1).max(10).default(5) };
export const claudeReplyFields = { id: z.string().uuid(), body: z.string().trim().min(1).max(12000) };

export function namedClaudePeers(project, identities) {
  return identities.filter((identity) => identity.entrypoint === 'claude-vscode' && identity.kind === 'interactive' &&
    identity.cwd === project.c1.cwd && identity.name?.trim() && identity.procStart);
}

export function claudePeerRoute(project, id, identity) {
  if (project.c1.session === identity.sessionId) return { project, id };
  const name = createHash('sha256').update(teamKey(identity.name.trim())).digest('hex').slice(0, 16);
  return { project: { ...project, c1: { ...project.c1, session: identity.sessionId, title: identity.name } }, id: `${id}-${name}` };
}

export function claudeTeam(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS claude_team_messages (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, sender TEXT NOT NULL, source_id TEXT,
    recipient TEXT NOT NULL, name TEXT NOT NULL, request_key TEXT NOT NULL,
    subject TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL,
    result TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    UNIQUE (project, sender, request_key)
  );
  CREATE INDEX IF NOT EXISTS claude_team_recipient ON claude_team_messages(project, recipient, state, updated_at);`);
  const byId = db.prepare('SELECT * FROM claude_team_messages WHERE id = ? AND project = ?');
  const view = ({ request_key, project, ...row }) => row;
  return {
    send(project, sender, sourceId, target, input) {
      const now = Date.now();
      const id = randomUUID();
      db.prepare(`INSERT INTO claude_team_messages VALUES (?,?,?,?,?,?,?,?,?,'pending',NULL,?,?)
        ON CONFLICT(project,sender,request_key) DO NOTHING`)
        .run(id, project, sender, sourceId, target.sessionId, target.name, input.requestKey, input.subject, input.body, now, now);
      const row = db.prepare('SELECT * FROM claude_team_messages WHERE project=? AND sender=? AND request_key=?').get(project, sender, input.requestKey);
      if (row.recipient !== target.sessionId || row.source_id !== sourceId || row.subject !== input.subject || row.body !== input.body) {
        throw new Error('That request key belongs to a different Claude message or chat.');
      }
      return view(row);
    },
    inbox(project, recipient, limit) {
      return db.prepare(`SELECT id, sender, source_id, subject, state, created_at, substr(body,1,160) AS preview
        FROM claude_team_messages WHERE project=? AND recipient=? AND state<>'replied'
        ORDER BY CASE WHEN state='acknowledged' THEN 1 ELSE 0 END, created_at DESC LIMIT ?`).all(project, recipient, limit);
    },
    read(project, identity, id, lead = false) {
      const row = byId.get(id, project);
      if (!row || (!lead && row.recipient !== identity && row.sender !== identity)) throw new Error('This Claude handoff is unavailable to this chat.');
      return view(row);
    },
    accept(project, recipient, id, result) {
      const row = byId.get(id, project);
      if (!row || row.recipient !== recipient) throw new Error('Only the addressed Claude chat can acknowledge or answer this handoff.');
      if (row.result && result && row.result !== result) throw new Error('This handoff already has a different answer.');
      if (row.state === 'replied' || (row.state === 'acknowledged' && !result)) return view(row);
      return view(db.prepare(`UPDATE claude_team_messages SET state=?, result=?, updated_at=?
        WHERE id=? AND project=? AND recipient=? RETURNING *`)
        .get(result ? 'replied' : 'acknowledged', result ?? null, Date.now(), id, project, recipient));
    },
    pending(project) {
      db.prepare("UPDATE claude_team_messages SET state='uncertain', updated_at=? WHERE project=? AND state='sending' AND updated_at<?")
        .run(Date.now(), project, Date.now() - 30000);
      return db.prepare(`SELECT m.* FROM claude_team_messages m WHERE m.project=? AND m.state='pending'
        AND m.id=(SELECT first.id FROM claude_team_messages first WHERE first.project=m.project AND first.recipient=m.recipient
          AND first.state='pending' ORDER BY first.created_at, first.rowid LIMIT 1)
        ORDER BY m.created_at, m.rowid LIMIT 30`).all(project);
    },
    claim(project, id) {
      return !!db.prepare("UPDATE claude_team_messages SET state='sending', updated_at=? WHERE id=? AND project=? AND state='pending'")
        .run(Date.now(), id, project).changes;
    },
    finish(project, id, state) {
      db.prepare("UPDATE claude_team_messages SET state=?, updated_at=? WHERE id=? AND project=? AND state='sending'")
        .run(state, Date.now(), id, project);
    },
  };
}
