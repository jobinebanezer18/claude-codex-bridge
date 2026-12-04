import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { codexHostSocket, codexThreads, createNamedCodexThread, deliverCodex, findCodexThread, readCodexQueues, renameCodexThread } from './codex.mjs';
import { boardClock, readCodexBoard } from './board.mjs';
import { claudeInboxFields, claudeReplyFields, claudeSendFields, claudeTeam, namedClaudePeers } from './claude-team.mjs';
import { directDispatches } from './dispatch.mjs';
import { liveClaudeIdentities, serveLive } from './live.mjs';
import { claudeServerCommand, entry, initialize, loadProject, mcpCommand, mcpName, mcpVersion, rebind, serverName } from './project.mjs';
import { actors, Mailbox, teamKey, view } from './store.mjs';
import { setupCommand } from './setup.mjs';
import { boardFields, cancelFields, createThreadFields, directMessageFields, listThreadFields, pairThreadFields, projectId, recoveryFields, renameThreadFields, sendThreadFields, teamSendFields, teamSetFields, threadLink, workFields, workerVerdict } from './thread-tools.mjs';

const exec = promisify(execFile);
const uuid = z.string().uuid();
const endpoint = z.object({ session: uuid, cwd: z.string().min(1), title: z.string().max(500).optional() });
const shellQuote = (s) => "'" + s.replaceAll("'", "'\"'\"'") + "'";

export function connectionInstructions(project) {
  const claudeName = mcpName;
  const c1 = JSON.stringify({ type: 'stdio', ...claudeServerCommand(dirname(project.path)) });
  const x1 = mcpCommand(project, 'x1');
  return {
    claudeName,
    setupCommand: setupCommand(project),
    x1ReplyCommand: `${shellQuote(process.execPath)} ${shellQuote(entry)} x1-reply ${shellQuote(project.path)}`,
    claudeFolder: project.c1.cwd,
    claudeCommand: `cd ${shellQuote(project.c1.cwd)} && claude mcp add-json --scope local ${claudeName} ${shellQuote(c1)}`,
    codexConfig: `[mcp_servers.${serverName}]\ncommand = ${JSON.stringify(x1.command)}\nargs = ${JSON.stringify(x1.args)}`,
  };
}

export async function claudeSessions(directory) {
  const { stdout: ps } = await exec('/bin/ps', ['-axo', 'pid=,comm='], { timeout: 4000, maxBuffer: 4 * 1024 * 1024 });
  const livePids = new Set(ps.split('\n').flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(?:.*\/)?claude(?:-code)?$/i);
    return match ? [Number(match[1])] : [];
  }));
  const sessions = new Map();
  for (const row of liveClaudeIdentities(directory)) {
    if (!row.sessionId || !row.cwd || !livePids.has(row.pid)) continue;
    sessions.set(row.sessionId, {
      session: row.sessionId, cwd: row.cwd, title: row.name || 'Unnamed Claude session',
      time: row.startedAt, status: row.status, presence: 'live',
      source: row.kind, pid: row.pid,
    });
  }
  return [...sessions.values()].sort((a, b) => b.time - a.time);
}

function projectData(project, id, runner) {
  const { project: name, c1, x1 } = project;
  return { id, name, c1, x1, running: !!runner?.enabled, deliveryError: runner?.error || null, deliveryWaiting: !!runner?.waiting };
}

export async function startBridge({ directory }) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  let configuredTimeZone;
  try { configuredTimeZone = JSON.parse(readFileSync(join(directory, 'bridge-settings.json'), 'utf8')).timeZone; }
  catch (error) { if (error.code !== 'ENOENT') console.error('Could not read Relay Desk display settings.'); }
  const displayTimeZone = process.env.BRIDGE_TIME_ZONE || configuredTimeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const runners = new Map();
  const running = new Set();
  const pathFor = (id) => join(directory, `${id}.json`);
  const invalidProjects = new Map();
  const listProjects = () => {
    invalidProjects.clear();
    return readdirSync(directory)
      .filter((entry) => entry.endsWith('.json') && uuid.safeParse(entry.slice(0, -5)).success)
      .flatMap((entry) => {
        const id = entry.slice(0, -5);
        try { return [projectData(loadProject(pathFor(id)), id, runners.get(id))]; }
        catch (error) { invalidProjects.set(id, error.message); return []; }
      }).sort((a, b) => a.name.localeCompare(b.name));
  };

  function checkAvailability(candidates, currentId) {
    for (const project of listProjects()) {
      if (project.id === currentId) continue;
      for (const key of actors) {
        if (project[key].session === candidates[key]?.session) {
          throw new Error(`${key.toUpperCase()} is already assigned to ${project.name}.`);
        }
      }
      if (candidates.x1 && hasWorker(project.id, candidates.x1.session)) {
        throw new Error(`That Codex thread is a worker on ${project.name}.`);
      }
    }
  }

  function hasWorker(id, threadId) {
    const project = loadProject(pathFor(id));
    return mailboxRead(project, (mailbox) => mailbox.team(project).some((member) => member.role === 'worker' && member.session === threadId));
  }

  function mailboxRead(project, fn) {
    const mailbox = new Mailbox(project.dbPath, project);
    try { return fn(mailbox); } finally { mailbox.close(); }
  }

  function switchPair(id, key, selected, expectedC1, expectedX1) {
    const project = loadProject(pathFor(id));
    if (expectedC1 && project.c1.session !== expectedC1) throw new Error('C1 changed during this request.');
    if (expectedX1 && project.x1.session !== expectedX1) throw new Error('X1 changed during this request. Review the new pairing before replacing it.');
    checkAvailability({ [key]: selected }, id);
    if (project[key].session === selected.session) return project;
    return rebind(project, key, selected, { announce: true });
  }

  const operations = new DatabaseSync(join(directory, 'thread-operations.sqlite'));
  operations.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS thread_operations (
      scope TEXT NOT NULL,
      request_key TEXT NOT NULL,
      options TEXT NOT NULL,
      result TEXT,
      PRIMARY KEY (scope, request_key)
    );
  `);

  const direct = directDispatches(operations, directory, displayTimeZone);
  const claude = claudeTeam(operations);
  const livePeers = (project) => namedClaudePeers(project, liveClaudeIdentities(directory));

  function sendClaude(project, id, sender, dispatchId, payload) {
    const input = z.object(claudeSendFields).parse(payload);
    const targets = livePeers(project).filter((peer) => teamKey(peer.name.trim()) === teamKey(input.to));
    if (targets.length !== 1) throw new Error('Choose one uniquely named, open Claude chat in this project workspace.');
    const [target] = targets;
    const message = claude.send(id, sender, dispatchId, target, input);
    const liveRouteReady = target.sessionId === project.c1.session ? live.ready(project, id) : live.peerStatus(project, id, target)?.state === 'ready';
    return { ...message, liveRouteReady };
  }

  function claudeTeamList(project, id) {
    return livePeers(project).map((peer) => ({ name: peer.name, sessionId: peer.sessionId,
      activity: peer.status, lead: peer.sessionId === project.c1.session, liveRoute: live.peerStatus(project, id, peer)?.state || 'unregistered' }));
  }

  function manageClaudeTeam(identity, action, input) {
    const matches = listProjects().filter((project) => project.c1.cwd === identity.cwd &&
      (!input?.projectId || project.id === input.projectId));
    if (matches.length !== 1 || identity.entrypoint !== 'claude-vscode' || identity.kind !== 'interactive' || !identity.name) {
      throw new Error('Use a named Antigravity chat in one linked project workspace. Supply projectId if needed.');
    }
    const id = matches[0].id;
    const project = loadProject(pathFor(id));
    const lead = identity.sessionId === project.c1.session;
    if (action === 'list') return claudeTeamList(project, id);
    if (action === 'inbox') return claude.inbox(id, identity.sessionId, z.object(claudeInboxFields).parse(input).limit);
    if (action === 'status') return claude.read(id, identity.sessionId, uuid.parse(input?.id), lead);
    if (action === 'ack') return claude.accept(id, identity.sessionId, uuid.parse(input?.id));
    if (action === 'reply') {
      const { id: message, body } = z.object(claudeReplyFields).parse(input);
      return claude.accept(id, identity.sessionId, message, body);
    }
    if (action === 'send' && lead) return sendClaude(project, id, identity.sessionId, null, input);
    throw new Error('Only the project lead can initiate a Claude teammate handoff from Claude.');
  }

  function projectWork(project, id, input) {
    const fields = z.object(workFields).parse(input);
    return mailboxRead(project, (mailbox) => {
      const team = mailbox.team(project).map((person) => ({ ...person,
        ...(person.role === 'project-lead' ? {} : { link: threadLink(person.session) }),
      }));
      return { project: project.project, team, handoffs: mailbox.work(fields),
        workers: direct.work(id, { ...fields, briefRevision: briefRevision(mailbox) }) };
    });
  }

  function briefRevision(mailbox) {
    return createHash('sha256').update(mailbox.brief()).digest('hex').slice(0, 16);
  }

  function codexRoster(project) {
    return mailboxRead(project, (mailbox) => mailbox.team(project)
      .filter(({ role }) => role !== 'project-lead')
      .map((member) => member.role === 'codex-lead' ? { ...member, alias: member.alias || 'X1' } : member));
  }

  async function teamBoard(project, id, input = {}) {
    const { timeZone = displayTimeZone } = z.object(boardFields).parse(input);
    const format = boardClock(timeZone);
    const registered = codexRoster(project);
    const known = new Set(registered.map(({ session }) => session));
    const revision = mailboxRead(project, briefRevision);
    const rows = await readCodexBoard([...registered, ...direct.projectThreads(id).filter(({ session }) => !known.has(session))], project.codexSocket, timeZone);
    const workers = rows.flatMap((row) => {
      if (!row.alias && !row.title) return [];
      const inferred = row.title?.match(/\b(x[1-9]\d*)$/i)?.[1].toUpperCase();
      if (!row.alias && inferred && registered.some((member) => teamKey(member.alias) === teamKey(inferred))) return [];
      const lastVerdict = direct.latestVerdict(id, row.threadId, revision) || mailboxRead(project, (mailbox) =>
        mailbox.db.prepare(`SELECT result.id, result.subject, result.verdict_label AS verdict, result.evidence_path AS evidencePath,
          result.disposition, result.created_at FROM messages result JOIN messages request ON request.id=result.parent_id
          WHERE result.kind='result' AND result.sender='x1' AND request.recipient_session=?
          ORDER BY result.created_at DESC, result.rowid DESC LIMIT 1`).get(row.threadId));
      if (!lastVerdict) return [{ ...row, alias: row.alias || inferred || row.title, lastVerdict: null }];
      const { created_at, ...verdict } = lastVerdict;
      return [{ ...row, alias: row.alias || inferred || row.title, lastVerdict: { ...verdict, time: format(created_at) } }];
    });
    return { project: project.project, timeZone, asOf: format(Date.now()), workers };
  }

  async function catalog(socket) {
    const rows = await codexThreads(socket);
    const ids = new Set(rows.map((thread) => thread.session));
    const history = operations.prepare('SELECT scope, request_key, result FROM thread_operations WHERE result IS NOT NULL').all();
    for (const { scope, request_key: key, result: stored } of history) {
      const result = JSON.parse(stored);
      if (!result.thread) continue;
      if (ids.has(result.thread.session)) {
        if (!result.wasListed) {
          operations.prepare('UPDATE thread_operations SET result = ? WHERE scope = ? AND request_key = ?')
            .run(JSON.stringify({ ...result, wasListed: true }), scope, key);
        }
      } else if (result.ready && !result.wasListed) {
        ids.add(result.thread.session);
        rows.push({ ...result.thread, time: result.thread.time, presence: 'saved', archived: false });
      }
    }
    return rows.sort((a, b) => (b.time || 0) - (a.time || 0));
  }

  async function codexEndpoint(threadId, socket) {
    const thread = await findCodexThread(threadId, socket);
    if (thread) return thread;
    const justCreated = operations.prepare(`SELECT 1 FROM thread_operations
      WHERE json_extract(result, '$.thread.session') = ? AND json_extract(result, '$.ready') = 1
        AND COALESCE(json_extract(result, '$.wasListed'), 0) = 0 LIMIT 1`).get(threadId);
    if (thread === undefined || justCreated) {
      return (await catalog(socket)).find((row) => row.session === threadId && row.cwd && !row.archived);
    }
    return null;
  }

  function ownedQueueEntry(scope, workspaceScope, entry) {
    if (entry.relayIds.length !== 1) return null;
    const dispatch = direct.resolve(scope, entry.relayIds[0], workspaceScope);
    if (dispatch?.threadId !== entry.threadId || dispatch.state !== 'codex-inbox') return null;
    direct.rememberQueueId(dispatch, entry.id);
    return { relayId: dispatch.id, queueId: entry.id, threadId: entry.threadId, requestKey: dispatch.requestKey, subject: dispatch.subject };
  }

  async function directTarget(scope, workspaceScope, socket, fields) {
    const exact = direct.resolve(scope, fields.messageId, workspaceScope);
    if (exact) {
      if (fields.threadId && exact.threadId !== fields.threadId) throw new Error('The dispatch belongs to a different Codex chat.');
      return { relayId: exact.id, threadId: exact.threadId };
    }
    const remembered = direct.resolveQueue(scope, fields.messageId, workspaceScope, fields.threadId);
    if (remembered) return { relayId: remembered.id, threadId: remembered.threadId, queueId: remembered.queueId };
    const known = direct.queueThreads(scope, workspaceScope);
    const threads = fields.threadId ? known.filter((id) => id === fields.threadId) : known;
    if (!threads.length) throw new Error('Direct message was not found in this scope.');
    if (threads.length > 24) throw new Error('Supply the exact threadId to find a native Codex queue ID.');
    const queues = await readCodexQueues(threads, socket);
    const candidates = queues.flatMap((queue) => (queue.data ?? []).filter(({ id }) => id === fields.messageId)
      .map((item) => ownedQueueEntry(scope, workspaceScope, item)).filter(Boolean));
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) throw new Error('This native queue ID matched multiple chats. Supply the exact threadId.');
    if (fields.threadId && queues[0]?.error) throw new Error(queues[0].error);
    throw new Error('Direct message was not found in this scope.');
  }

  async function manageThread(id, action, payload, expectedC1, identity, expectedX1) {
    const project = id ? loadProject(pathFor(id)) : null;
    const workspaceScope = identity?.cwd ? `workspace:${identity.cwd}` : undefined;
    const scope = id || workspaceScope || `workspace:${identity?.sessionId}`;
    if (expectedC1 && project?.c1.session !== expectedC1) throw new Error('This C1 pairing has changed.');
    if (expectedX1 && project?.x1.session !== expectedX1) throw new Error('The Codex lead changed.');
    if (action === 'claude-team-list') return claudeTeamList(project, id);
    if (action === 'claude-team-send') return sendClaude(project, id, expectedX1 || expectedC1, null, payload);
    if (action === 'claude-team-status') return claude.read(id, expectedX1 || expectedC1, uuid.parse(payload?.id), !!expectedC1);
    if (action === 'diagnostics') {
      const projects = listProjects();
      return {
        projects: projects.length,
        invalidProjects: [...invalidProjects].map(([projectId, error]) => ({ projectId, error })),
        codexHost: codexHostSocket(project?.codexSocket) ? 'shared-socket' : 'local-profile',
      };
    }
    if (action === 'board') return teamBoard(project, id, payload);
    if (action === 'direct-status' || action === 'direct-cancel') {
      const fields = z.object(directMessageFields).parse(payload);
      const target = await directTarget(scope, workspaceScope, project?.codexSocket, fields);
      if (action === 'direct-cancel') {
        return direct.cancelById(scope, target.relayId, project?.codexSocket, {
          workspaceScope, threadId: target.threadId, nativeId: target.queueId,
        });
      }
      const result = direct.status(scope, target.relayId, project && mailboxRead(project, briefRevision), workspaceScope);
      return target.queueId ? { ...result, queueId: target.queueId } : result;
    }
    if (action === 'direct-queue') {
      const { threadId } = z.object(pairThreadFields).parse(payload);
      if (!direct.queueThreads(scope, workspaceScope).includes(threadId)) return { threadId, queued: [] };
      const [queue] = await readCodexQueues([threadId], project?.codexSocket);
      if (queue.error) throw new Error(queue.error);
      return { threadId, queued: queue.data.map((item) => ownedQueueEntry(scope, workspaceScope, item)).filter(Boolean) };
    }
    if (action === 'cancel') {
      const { requestKey, messageId, threadId } = z.object(cancelFields).parse(payload);
      if (!!requestKey === !!messageId) throw new Error('Supply exactly one requestKey or messageId.');
      if (messageId) {
        const target = await directTarget(scope, workspaceScope, project.codexSocket, { messageId, threadId });
        return direct.cancelById(scope, target.relayId, project.codexSocket, {
          workspaceScope, threadId: target.threadId, nativeId: target.queueId,
        });
      }
      const result = await direct.cancel(id, requestKey, project.codexSocket, { workspaceScope, threadId });
      if (result) return result;
      if (threadId && threadId !== project.x1.session) throw new Error('No matching Relay Desk request key was found for this chat.');
      return mailboxRead(project, (mailbox) => view(mailbox.cancelPending(requestKey, expectedC1), mailbox.binding()));
    }
    if (action === 'projects') {
      const cwd = identity?.cwd && realpathSync(identity.cwd);
      return listProjects().filter((entry) => entry.c1.cwd === cwd);
    }
    if (action === 'recover') {
      const fields = z.object({ ...recoveryFields, projectId: projectId.optional() }).parse(payload);
      const selectedId = id || projectId.parse(fields.projectId);
      const selected = project || loadProject(pathFor(selectedId));
      if (!identity?.cwd || realpathSync(identity.cwd) !== selected.c1.cwd) {
        throw new Error('Run recovery from the project’s Claude workspace.');
      }
      const next = {};
      if (identity.sessionId !== selected.c1.session) {
        if (fields.previousClaudeSession !== selected.c1.session) {
          throw new Error('Confirm the previous Claude session ID from bridge_projects before replacing it.');
        }
        if (liveClaudeIdentities(directory).some((record) => record.sessionId === selected.c1.session)) {
          throw new Error('The previous Claude lead is still live. Close it before replacing it.');
        }
        next.c1 = endpoint.parse({ session: identity.sessionId, cwd: selected.c1.cwd, title: identity.name });
      }
      if (fields.codexThreadId && fields.codexThreadId !== selected.x1.session) {
        if (fields.previousCodexThreadId !== selected.x1.session) {
          throw new Error('Confirm the current Codex lead’s thread ID before replacing it.');
        }
        next.x1 = (await catalog(selected.codexSocket)).find((thread) => thread.session === fields.codexThreadId && thread.cwd && !thread.archived);
        if (!next.x1) throw new Error('Choose a non-archived Codex thread with a workspace.');
        next.x1 = endpoint.parse({ ...next.x1, cwd: realpathSync(next.x1.cwd) });
      }
      checkAvailability(next, selectedId);
      const recovered = mailboxRead(selected, (mailbox) => mailbox.recoverBinding(selected, next, fields.transferIds));
      return { ...projectData(recovered.project, selectedId, runners.get(selectedId)), adopted: recovered.adopted,
        work: projectWork(recovered.project, selectedId, {}), setup: connectionInstructions(recovered.project) };
    }
    if (action === 'claude-sessions') return claudeSessions(directory);
    if (action === 'create-project') {
      const { name, threadId, automaticDelivery = true } = z.object({
        name: z.string().trim().min(1).max(120), ...pairThreadFields, automaticDelivery: z.boolean().optional(),
      }).parse(payload);
      const x1 = (await catalog()).find((row) => row.session === threadId && !row.archived && row.cwd);
      if (!x1) throw new Error('Choose a non-archived Codex thread with a workspace.');
      const c1 = endpoint.parse({ session: identity?.sessionId, cwd: identity?.cwd, title: identity?.name });
      checkAvailability({ c1, x1 });
      const projectId = randomUUID();
      const created = initialize(pathFor(projectId), { project: name, c1, x1 });
      mailboxRead(created, (mailbox) => {
        mailbox.announce(created);
        mailbox.setAutoWake(automaticDelivery);
      });
      if (automaticDelivery) runners.set(projectId, { enabled: true, active: false });
      return { ...projectData(created, projectId, runners.get(projectId)), setup: connectionInstructions(created) };
    }
    if (action === 'brief') {
      const { brief } = z.object({ brief: z.string().trim().max(8000) }).parse(payload);
      return { brief: mailboxRead(project, (mailbox) => mailbox.saveBrief(brief)) };
    }
    if (action === 'delivery') {
      const { enabled } = z.object({ enabled: z.boolean() }).parse(payload);
      const runner = runners.get(id) || { active: false };
      mailboxRead(project, (mailbox) => mailbox.setAutoWake(enabled));
      runner.enabled = enabled;
      runner.error = null;
      runner.waiting = false;
      runner.retryAt = 0;
      runners.set(id, runner);
      return projectData(project, id, runner);
    }
    if (action === 'resolve') {
      const { messageId, state } = z.object({ messageId: uuid, state: z.enum(['pending', 'delivered']) }).parse(payload);
      if (runners.get(id)?.active) throw new Error('Wait for the current delivery to finish.');
      return mailboxRead(project, (mailbox) => view(mailbox.resolve(messageId, state)));
    }
    if (action === 'team-set') {
      const fields = z.object(teamSetFields).parse(payload);
      if (fields.threadId) {
        const thread = (await catalog(project.codexSocket)).find((item) => item.session === fields.threadId && item.cwd && !item.archived);
        if (!thread) throw new Error('Choose a non-archived local Codex worker thread.');
        const conflicts = listProjects().some((item) => item.id !== id &&
          (item.x1.session === fields.threadId || hasWorker(item.id, fields.threadId)));
        if (conflicts) throw new Error('This thread is assigned to a different project.');
      }
      return mailboxRead(project, (mailbox) => mailbox.setTeamAlias(project, fields));
    }
    if (action === 'team-remove') {
      const fields = z.object({ alias, expectedThreadId: uuid }).parse(payload);
      return mailboxRead(project, (mailbox) => mailbox.removeWorker(project, fields.alias, fields.expectedThreadId));
    }
    if (action === 'list') {
      const { query, offset = 0, limit = 25 } = z.object(listThreadFields).parse(payload);
      const projects = new Map(listProjects().map((item) => [item.x1.session, item]));
      const text = query?.toLowerCase();
      const threads = (await catalog(project?.codexSocket)).filter((item) => !text ||
        [item.title, item.cwd, item.session].join(' ').toLowerCase().includes(text));
      return {
        threads: threads.slice(offset, offset + limit).map((thread) => ({
          ...thread, link: threadLink(thread.session),
          pairedProject: projects.get(thread.session)?.name ?? null,
        })),
        total: threads.length,
        nextOffset: offset + limit < threads.length ? offset + limit : null,
        currentX1: project?.x1.session ?? null,
      };
    }
    if (action === 'message' || action === 'team-send') {
      const team = action === 'team-send' ? z.object(teamSendFields).parse(payload) : null;
      const lookupWorker = () => codexRoster(project).find((person) => teamKey(person.alias) === teamKey(team.alias));
      const registered = team && lookupWorker();
      let assignee = registered;
      if (team && !registered) {
        const matches = (await teamBoard(project, id)).workers.filter((row) => teamKey(row.alias) === teamKey(team.alias));
        if (matches.length !== 1) throw new Error('Use a unique project alias or register the worker by exact chat ID.');
        assignee = { session: matches[0].threadId, alias: matches[0].alias, role: 'worker' };
      }
      if (expectedX1 && assignee?.role !== 'worker') throw new Error('The Codex lead delegates to workers.');
      const fields = z.object(sendThreadFields).parse(assignee ? { ...team, threadId: assignee.session } : payload);
      const socket = codexHostSocket(project?.codexSocket);
      const thread = await codexEndpoint(fields.threadId, socket);
      if (!thread) throw new Error('A non-archived local Codex thread with that ID was not found.');
      if (expectedC1 && loadProject(pathFor(id)).c1.session !== expectedC1) throw new Error('The project lead changed.');
      if (expectedX1 && loadProject(pathFor(id)).x1.session !== expectedX1) throw new Error('The Codex lead changed.');
      if (registered && lookupWorker()?.session !== thread.session) throw new Error('The worker alias changed. Refresh before sending.');
      const claudeProjectId = expectedC1 ? id : identity && listProjects().find((candidate) => candidate.c1.session === identity.sessionId)?.id;
      let metadata;
      if (team?.kind || team?.items || team?.commit || team?.parentId || team?.subject || team?.replacesRequestKey) {
        const items = team.items || (team.commit ? [{ key: 'review', commit: team.commit }] : []);
        if (['audit', 'recheck'].includes(team.kind) && !items.length) throw new Error('Pin the audit or recheck to a commit or review items.');
        if (team.items && team.commit) throw new Error('Use a single commit or a list of individually pinned review items.');
        if (new Set(items.map((item) => item.key)).size !== items.length) throw new Error('Each review item needs a unique key.');
        if (team.parentId && !operations.prepare('SELECT 1 FROM direct_dispatches WHERE scope=? AND id=?').get(id, team.parentId) &&
            !mailboxRead(project, (mailbox) => mailbox.find(team.parentId))) throw new Error('The parent message is outside this project or missing.');
        const details = { kind: team.kind || 'assignment', parentId: team.parentId, items, replacesRequestKey: team.replacesRequestKey };
        fields.message = [team.subject || `Relay Desk ${details.kind}`, fields.message, JSON.stringify(details)].join('\n\n');
        metadata = { ...details, briefRevision: mailboxRead(project, briefRevision) };
      }
      if (team?.replacesRequestKey) {
        if (team.replacesRequestKey === fields.requestKey) throw new Error('A replacement needs a new request key.');
        const prior = operations.prepare('SELECT metadata_json FROM direct_dispatches WHERE scope=? AND request_key=?').get(scope, fields.requestKey);
        if (prior && JSON.parse(prior.metadata_json || '{}').replacesRequestKey !== team.replacesRequestKey) {
          throw new Error('The replacement key is already used for another request.');
        }
        const withdrawn = await direct.cancel(scope, team.replacesRequestKey, socket, { threadId: thread.session, replacementKey: fields.requestKey });
        if (!withdrawn) throw new Error('The original dispatch request key was not found in this project.');
      }
      const result = await direct.send(scope, thread, { ...fields, delivery: team?.urgent ? 'auto' : fields.delivery,
        workerAlias: assignee?.alias, claudeProjectId, metadata }, socket);
      if (!team?.urgent || result.state === 'cancelled') return result;
      if (result.acceptedState !== 'codex-inbox') return { ...result, urgent: true,
        steering: result.acceptedState === 'live-accepted' ? 'steered' : 'unconfirmed' };
      const activity = await readCodexBoard([thread], socket, 'UTC').then(([row]) => row.state, () => 'unknown');
      return { ...result, urgent: true, steering: 'queued-without-steering', activity,
        queuedBehindActiveTurn: activity === 'unknown' ? null : activity === 'active' || activity === 'recorded-active' };
    }
    if (action === 'pair') {
      if (!project) throw new Error('Choose a Relay Desk project first.');
      const { threadId } = z.object(pairThreadFields).parse(payload);
      const thread = (await catalog(project?.codexSocket)).find((row) => row.session === threadId && !row.archived && row.cwd);
      if (!thread) throw new Error('Choose a non-archived Codex thread with a workspace.');
      const updated = switchPair(id, 'x1', thread, expectedC1, project.x1.session);
      return { ...projectData(updated, id, runners.get(id)), link: threadLink(threadId) };
    }
    if (action === 'rename') {
      if (!project) throw new Error('Choose a Relay Desk project first.');
      const { title } = z.object(renameThreadFields).parse(payload);
      await renameCodexThread(project.x1, title, project.codexSocket);
      const current = loadProject(pathFor(id));
      if (current.x1.session === project.x1.session) {
        rebind(current, 'x1', { ...current.x1, title });
      }
      for (const row of operations.prepare('SELECT scope,request_key,result FROM thread_operations WHERE result IS NOT NULL').all()) {
        const result = JSON.parse(row.result);
        if (result.thread?.session !== project.x1.session) continue;
        result.thread.title = title;
        operations.prepare('UPDATE thread_operations SET result = ? WHERE scope = ? AND request_key = ?')
          .run(JSON.stringify(result), row.scope, row.request_key);
      }
      return { thread: { ...project.x1, title, link: threadLink(project.x1.session) } };
    }
    if (action !== 'create') throw new Error('Unknown Codex thread operation.');
    const { title, cwd = project?.c1.cwd, requestKey, pairAsX1 = false } = z.object(createThreadFields).parse(payload);
    if (!cwd) throw new Error('Choose a workspace for the new Codex thread.');
    if (pairAsX1 && !project) throw new Error('Choose a project to pair the new thread.');
    const creationScope = id || 'directory';
    const options = JSON.stringify({ title, cwd, pairAsX1 });
    const record = operations.prepare('SELECT options,result FROM thread_operations WHERE scope = ? AND request_key = ?');
    const before = record.get(creationScope, requestKey);
    if (before) {
      if (before.options !== options) throw new Error('That request key belongs to a different thread request.');
      if (before.result) return JSON.parse(before.result);
      throw new Error('A create request is in progress or its outcome is unknown. Run codex_threads before trying again.');
    }
    if (pairAsX1 && mailboxRead(project, (mailbox) => actors.some((key) => mailbox.dispatching(key)))) {
      throw new Error('Wait for the current handoff before changing X1.');
    }
    operations.prepare('INSERT INTO thread_operations (scope, request_key, options) VALUES (?, ?, ?)').run(creationScope, requestKey, options);
    const save = (result) => {
      operations.prepare('UPDATE thread_operations SET result = ? WHERE scope = ? AND request_key = ?')
        .run(JSON.stringify(result), creationScope, requestKey);
      return result;
    };
    let thread;
    let ready = false;
    try {
      thread = await createNamedCodexThread(cwd, title, (created) => {
        thread = created;
        save({ thread: created, paired: false, issue: 'Codex started the thread. Setup outcome is still being checked.' });
      }, project?.codexSocket);
      ready = true;
      if (pairAsX1) switchPair(id, 'x1', thread, expectedC1, project.x1.session);
      const activation = codexHostSocket(project?.codexSocket) ? 'ready-for-assignment' : 'needs-opening';
      return save({ thread, paired: pairAsX1, ready, activation,
        ...(activation === 'needs-opening' ? { next: 'Open this chat in Codex Desktop to start a queued first assignment.' } : {}) });
    } catch (error) {
      if (thread) return save({ thread, paired: false, ready, issue: error.message });
      if (!/timed out|disconnected|connection closed|app server exited/i.test(error.message)) {
        operations.prepare('DELETE FROM thread_operations WHERE scope = ? AND request_key = ?').run(creationScope, requestKey);
      }
      throw error;
    }
  }

  for (const item of listProjects()) {
    const project = loadProject(pathFor(item.id));
    if (mailboxRead(project, (mailbox) => mailbox.autoWake())) {
      runners.set(item.id, { enabled: true, active: false });
    }
  }

  let live;
  try {
    live = await serveLive({
      directory,
      resolveProject: (id) => loadProject(pathFor(uuid.parse(id))),
      manageThread,
      projectWork,
      workerReceipt(thread, message, token) {
        const dispatch = direct.acknowledge(uuid.parse(thread), uuid.parse(message), z.string().regex(/^[A-Za-z0-9_-]{32}$/).parse(token));
        return direct.notifyClaude(dispatch.id, 'acknowledgment', (origin) => live.notifyCodexResponse(origin, 'acknowledgment', dispatch));
      },
      workerReport(thread, message, token, disposition, body, verdicts) {
        const structured = verdicts === undefined ? null : workerVerdict.parse({ body, verdicts });
        const dispatch = direct.report(uuid.parse(thread), uuid.parse(message), z.string().regex(/^[A-Za-z0-9_-]{32}$/).parse(token),
          z.enum(['completed', 'blocked']).parse(disposition), z.string().trim().min(1).max(24000).parse(body), structured?.verdicts);
        return direct.notifyClaude(dispatch.id, 'reply', (origin) => live.notifyCodexResponse(origin, 'reply', dispatch));
      },
      manageClaudeTeam,
      workerClaudeTeam(thread, token, action, input) {
        const sender = uuid.parse(thread);
        const dispatchId = uuid.parse(input?.dispatchId);
        const projectId = direct.workerProject(sender, dispatchId, z.string().regex(/^[A-Za-z0-9_-]{32}$/).parse(token));
        const project = loadProject(pathFor(projectId));
        if (action === 'send') return sendClaude(project, projectId, sender, dispatchId, input);
        if (action === 'status') return claude.read(projectId, sender, uuid.parse(input?.id));
        if (action === 'list') return claudeTeamList(project, projectId);
        throw new Error('Choose a supported Claude teammate operation.');
      },
      async projectStatus(project, id, doctor) {
        const status = mailboxRead(project, (mailbox) => ({
          ...projectData(project, id, runners.get(id)),
          relayVersion: mcpVersion,
          monitorReady: live.ready(project, id),
          monitor: live.monitorStatus(project, id),
          readiness: Object.fromEntries(actors.map((key) => [key, mailbox.readiness(key, project[key])])),
        }));
        if (!doctor) return status;
        const host = codexHostSocket(project.codexSocket) ? 'shared-socket' : 'local-profile';
        try {
          const thread = (await catalog(project.codexSocket)).find((row) => row.session === project.x1.session);
          const liveSteering = host === 'local-profile'
            ? { state: 'unavailable', reason: 'No shared Codex App Server socket is available to steer a Desktop turn.' }
            : { state: thread?.status ?? 'unknown', reason: null };
          return { ...status, codex: { host, found: !!thread, archived: thread?.archived ?? null,
            presence: thread?.presence ?? null, liveSteering } };
        } catch (error) {
          return { ...status, codex: { host, error: error.message } };
        }
      },
    });
  } catch (error) {
    operations.close();
    throw error;
  }

  async function pump(id, runner) {
    runner.active = true;
    try {
      const project = loadProject(pathFor(id));
      const next = mailboxRead(project, (mailbox) => mailbox.next('x1'));
      if (!next) return;
      const result = await deliverCodex(project, next.id);
      runner.error = result.error || null;
      runner.waiting = result.state === 'busy' || result.state === 'pending';
      if (result.error) runner.retryAt = Date.now() + 30000;
      else if (runner.waiting) runner.retryAt = Date.now() + 10000;
    } catch (error) {
      runner.error = error.message;
      runner.waiting = true;
      runner.retryAt = Date.now() + 30000;
    } finally {
      runner.active = false;
    }
  }

  const claudePumps = new Set();
  async function pumpClaude(project, id, peerMessages) {
    await live.deliverQueuedClaude(project, id);
    const reply = direct.nextOfflineReply(id);
    if (reply && live.ready(project, id)) {
      await direct.notifyClaude(reply.id, 'reply', (origin) => live.notifyCodexResponse(origin, 'reply', reply));
    }
    if (!peerMessages.length) return;
    const peers = livePeers(project);
    for (const message of peerMessages) {
      const target = peers.find((peer) => peer.sessionId === message.recipient);
      if (!target) {
        if (peers.some((peer) => teamKey(peer.name.trim()) === teamKey(message.name.trim())) && claude.claim(id, message.id)) {
          claude.finish(id, message.id, 'held');
        }
        continue;
      }
      live.recheckPeer(project, id, target);
      const ready = target.sessionId === project.c1.session ? live.ready(project, id) : live.peerStatus(project, id, target)?.state === 'ready';
      if (!ready || !claude.claim(id, message.id)) continue;
      try {
        const sent = await live.notifyClaudePeer(project, id, target, message);
        claude.finish(id, message.id, sent ? 'notified' : 'pending');
      } catch { claude.finish(id, message.id, 'uncertain'); }
    }
  }

  const timer = setInterval(() => {
    for (const item of listProjects()) {
      if (claudePumps.has(item.id)) continue;
      const project = loadProject(pathFor(item.id));
      live.recheckClaude(project, item.id);
      const peerMessages = claude.pending(item.id);
      if (!live.ready(project, item.id) && !peerMessages.length) continue;
      claudePumps.add(item.id);
      const task = pumpClaude(project, item.id, peerMessages)
        .catch((error) => { console.error(error.message); })
        .finally(() => claudePumps.delete(item.id));
      running.add(task);
      void task.finally(() => running.delete(task));
    }
    for (const [id, runner] of runners) {
      if (runner.enabled && !runner.active && !(runner.retryAt > Date.now())) {
        const task = pump(id, runner);
        running.add(task);
        void task.finally(() => running.delete(task));
      }
    }
  }, 2000);

  return {
    async close() {
      clearInterval(timer);
      await live.close();
      await Promise.allSettled(running);
      operations.close();
    },
  };
}
