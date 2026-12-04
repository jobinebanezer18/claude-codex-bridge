import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { join } from 'node:path';
import { loadProject, mcpName, mcpTitle, mcpVersion, promptFor } from './project.mjs';
import { kinds, Mailbox, other, view } from './store.mjs';
import { claudeInboxFields, claudeReplyFields, claudeSendFields } from './claude-team.mjs';
import { readBridgeClaudeIdentity, requestCatalog, requestClaudeTeam, requestLive, requestProjectStatus, requestProjectWork, requestThreadManagement, resolveWorkspaceC1 } from './live.mjs';

import { connectionInstructions } from './service.mjs';
import { alias, boardFields, cancelFields, createThreadFields, directMessageFields, listThreadFields, pairThreadFields, projectId, recoveryFields, renameThreadFields, sendThreadFields, teamSendFields, teamSetFields, threadId, workFields } from './thread-tools.mjs';

export const subject = z.string().trim().min(1).max(160);
export const body = z.string().trim().min(1).max(24000);
export const sendFields = {
  kind: z.enum(kinds),
  subject,
  body,
  parentId: z.string().uuid().optional(),
  reference: z.string().trim().min(1).max(500).optional(),
  requestKey: z.string().trim().min(1).max(128),
};
const messageId = { id: z.string().uuid() };
const historyPageBytes = 8000;

function trimPreview(text, limit) {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '')}…`;
}

function historyPage(mailbox, { limit = 10, before, previewChars = 160 }) {
  const binding = mailbox.binding();
  const page = [];
  let bytes = 2;
  for (const message of mailbox.history(limit, before)) {
    const item = view(message, binding);
    if (previewChars) {
      item.body = trimPreview(message.body, previewChars);
      if (item.body !== message.body) item.bodyTruncated = true;
    } else {
      delete item.body;
      delete item.stateMeaning;
      delete item.recipient_session;
      for (const [field, value] of Object.entries(item)) {
        if (value === null || value === false) delete item[field];
      }
    }
    for (const field of ['subject', 'error', 'task_reference', 'evidence_path', 'verdict_label']) {
      if (typeof item[field] === 'string') item[field] = trimPreview(item[field], 128);
    }
    const size = Buffer.byteLength(JSON.stringify(item)) + Number(page.length > 0);
    if (bytes + size > historyPageBytes && page.length) break;
    bytes += size;
    page.push(item);
  }
  return page;
}

function registerClaudeDiscovery(register, unified) {
  register('codex_threads', 'List local Codex chats with names, exact IDs and open links.', listThreadFields, 'list');
  const { pairAsX1, ...standaloneCreate } = createThreadFields;
  register('codex_create_thread', 'Create and name a Codex chat on the user’s instruction. Reuse the request key for a retry.',
    unified ? createThreadFields : standaloneCreate, 'create');
  register('codex_send_thread', 'Send to an exact local Codex chat on the user’s instruction. Default auto steers a reachable turn or submits a follow-up and asks Codex to resume. Use live for steering only or inbox for a follow-up without a resume request.',
    sendThreadFields, 'message');
  register('codex_delivery_status', 'Check a direct message by Relay Desk ID or native Codex queue ID. Supply threadId for a targeted native lookup.',
    directMessageFields, 'direct-status');
  register('codex_queue', 'List this workspace’s Relay Desk messages in one chat’s native Codex queue without opening the chat. Returns both IDs.',
    pairThreadFields, 'direct-queue');
  register('codex_cancel_queued', 'On user request, withdraw one still-queued direct message by Relay Desk or native queue ID. This does not open the chat.',
    directMessageFields, 'direct-cancel');
  register('bridge_diagnostics', 'Show host routing and invalid local project records without opening a chat.', {}, 'diagnostics');
  register('bridge_projects', 'List Relay Desk projects in this Claude workspace.', {}, 'projects');
  register('bridge_recover', 'Resume a project, replace leads explicitly, and adopt selected handoff IDs. Supply a project ID when the current chat is unpaired.',
    { ...recoveryFields, projectId: unified ? projectId.optional() : projectId }, 'recover');
  register('bridge_claude_sessions', 'List active local Claude Code sessions, including open Antigravity sessions.', {}, 'claude-sessions');
  register('bridge_project_create', 'On user request, link this live Claude chat as C1 and an exact Codex thread as X1. Automatic delivery of queued X1 handoffs defaults to enabled.',
    { name: z.string().trim().min(1).max(120), ...pairThreadFields, automaticDelivery: z.boolean().optional() }, 'create-project');
}

function registerJsonTool(server, name, description, inputSchema, handler) {
  server.registerTool(name, { description, inputSchema }, async (input) => {
    try { return { content: [{ type: 'text', text: JSON.stringify(await handler(input)) }] }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: error.message }] }; }
  });
}

export async function serveCodexCatalog(directory) {
  const server = new McpServer({ name: `${mcpName}-catalog`, title: `${mcpTitle} Catalog`, version: mcpVersion }, {
    instructions: 'Browse local Codex chats, create a named thread, or message an exact Codex chat at the user’s request. Project pairing is optional. Use auto for routine assignments and live when the user asks for active-turn steering only.',
  });
  registerClaudeDiscovery((name, description, schema, action) => registerJsonTool(server, name, description, schema, (input) => {
    const identity = readBridgeClaudeIdentity(directory);
    const payload = action === 'create' ? { ...input, cwd: input.cwd || identity.cwd, pairAsX1: false } : input;
    return requestCatalog(directory, identity.sessionId, action, payload);
  }), false);
  await server.connect(new StdioServerTransport());
}

export async function serveClaudeMcp(directory) {
  const server = new McpServer({ name: mcpName, title: mcpTitle, version: mcpVersion }, {
    instructions: 'Use this connection to find Codex chats and manage a project you lead. Discover or recover a project before using its tools. Use auto for routine Codex assignments and live when the user asks for active-turn steering only.',
  });
  const peerTools = [
    ['bridge_claude_team', 'List named, open Claude chats in the current linked project and their live notification readiness.', {}, 'list'],
    ['bridge_claude_inbox', 'Read short previews of handoffs addressed to this exact Claude chat.', claudeInboxFields, 'inbox'],
    ['bridge_claude_status', 'Read a Claude teammate handoff by ID. The project lead can inspect delivery and replies.', messageId, 'status'],
    ['bridge_claude_acknowledge', 'Acknowledge a Claude teammate handoff addressed to this chat.', messageId, 'ack'],
    ['bridge_claude_reply', 'Answer a teammate handoff and record the reply for its sender and project lead.', claudeReplyFields, 'reply'],
    ['bridge_claude_send', 'Send a handoff to a named Claude chat in this workspace. Available to the project lead.', claudeSendFields, 'send'],
  ];
  for (const [name, description, fields, action] of peerTools) {
    registerJsonTool(server, name, description, { ...fields, projectId: projectId.optional() }, (input) => {
      const identity = readBridgeClaudeIdentity(directory);
      return requestClaudeTeam(directory, identity.sessionId, action, input);
    });
  }
  const boundActions = new Set(['list', 'create', 'message', 'direct-status', 'direct-queue', 'direct-cancel', 'recover']);
  async function selectProject(identity, allowNamedRecovery = false) {
    const records = await requestCatalog(directory, identity.sessionId, 'projects', {});
    const selection = records.find(({ c1 }) => c1.session === identity.sessionId);
    if (selection) return loadProject(join(directory, `${selection.id}.json`));
    const title = identity.name?.trim().toLowerCase();
    const named = allowNamedRecovery && title ? records.filter(({ c1 }) => c1.title?.trim().toLowerCase() === title) : [];
    return named.length === 1 ? resolveWorkspaceC1(join(directory, `${named[0].id}.json`), identity.pid) : null;
  }
  registerClaudeDiscovery((name, description, schema, action) => registerJsonTool(server, name, description, schema, async (input) => {
    const identity = readBridgeClaudeIdentity(directory);
    if (action === 'recover' && input.projectId) return requestCatalog(directory, identity.sessionId, action, input);
    const project = boundActions.has(action) ? await selectProject(identity, action === 'recover' || action === 'message') : null;
    if (project) {
      try { return await requestThreadManagement(project, identity.sessionId, action, input); }
      catch (error) {
        if (!['direct-status', 'direct-cancel'].includes(action) || error.message !== 'Direct message was not found in this scope.') throw error;
      }
    }
    if (action === 'recover') throw new Error('Choose a project ID from bridge_projects to recover an unpaired chat.');
    if (action === 'create' && input.pairAsX1) throw new Error('Create or recover the project before replacing its Codex lead.');
    const payload = action === 'create' ? { ...input, cwd: input.cwd || identity.cwd, pairAsX1: false } : input;
    return requestCatalog(directory, identity.sessionId, action, payload);
  }), true);
  registerProjectTools((name, description, schema, handler) => registerJsonTool(server, name, description, schema, async (input) => {
    const identity = readBridgeClaudeIdentity(directory);
    const selected = await selectProject(identity, true);
    if (!selected) throw new Error('This Claude chat is not paired. Use bridge_projects and bridge_recover, or create a project with bridge_project_create.');
    const project = resolveWorkspaceC1(selected.path, identity.pid);
    if (project.c1.session !== identity.sessionId) throw new Error('The Claude session changed. Retry from the active chat.');
    const mailbox = new Mailbox(project.dbPath, project);
    try {
      const result = await handler(input, { project, mailbox, session: identity.sessionId });
      mailbox.recordToolUse('c1', identity.sessionId);
      return result;
    } finally { mailbox.close(); }
  }), 'c1', false);
  await server.connect(new StdioServerTransport());
}

function registerProjectTools(register, actor, scopedOnly) {
  const recipient = other(actor).toUpperCase();
  if (actor === 'x1') {
    register('bridge_claude_team', 'List named Claude teammates and their live notification readiness.', {},
      (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'claude-team-list', input, actor));
    register('bridge_claude_send', 'Send a tracked request to one explicitly addressed Claude teammate in this project.', claudeSendFields,
      (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'claude-team-send', input, actor));
    register('bridge_claude_status', 'Check a Claude teammate handoff you sent and read its reply.', messageId,
      (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'claude-team-status', input, actor));
  }
  register('bridge_context', 'Read the current human-set brief for this project, including scope and acceptance criteria.',
    {}, (_, { project, mailbox }) => ({ project: project.project, role: actor.toUpperCase(), brief: mailbox.brief(), briefConfigured: !!mailbox.brief(), x1: loadProject(project.path).x1 }));
  register('bridge_connection_status', 'Show live Monitor readiness and the paired chat delivery state.',
    {}, (_, { project, session: currentSession }) => requestProjectStatus(project, actor, currentSession));
  register('bridge_doctor', 'Check this chat’s pairing, MCP readiness, Codex host, and live reply route.',
    {}, (_, { project, session: currentSession }) => requestProjectStatus(project, actor, currentSession, true));
  register('bridge_work', 'Show the project roster, owners, acknowledgments, open handoffs, saved verdicts, and worker reports.',
    workFields, (input, { project, session: currentSession }) => requestProjectWork(project, actor, currentSession, input));
  register('bridge_history', 'Browse a compact page of handoffs and outcomes. Use previewChars: 0 for metadata only or bridge_status for a full message. To continue, use the last item’s cursor as before.',
    { limit: z.number().int().min(1).max(100).optional().describe('Maximum items, defaults to 10. Large pages may contain fewer items.'),
      before: z.number().int().positive().optional(),
      previewChars: z.number().int().min(0).max(500).optional().describe('Maximum message preview characters, defaults to 160. Set 0 for metadata only.') },
    (input, { mailbox }) => historyPage(mailbox, input));
  register('bridge_setup', 'Read the current project’s scoped configuration and X1 reply command.',
    {}, (_, { project }) => connectionInstructions(loadProject(project.path)));
  register('bridge_team_send', 'Send by project alias. Include kind, parentId, and commit or items for pinned reviews. Urgent tries to steer and explicitly reports inbox fallback. A replacement uses a fresh requestKey and replacesRequestKey.',
    teamSendFields,
    (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'team-send', input, actor));
  if (actor === 'c1') {
    register('bridge_team_board', 'Show each project Codex chat’s current turn, native queue, wait signal, idle time, and last verdict. Recorded activity comes from local events. Set timeZone to an IANA zone for display.',
      boardFields, (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'board', input));
    register('bridge_cancel', 'On user request, withdraw a still-queued message by requestKey or direct messageId. Native queue IDs are accepted with optional threadId.',
      cancelFields, (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'cancel', input));
    if (scopedOnly) register('bridge_recover', 'Resume this project, optionally replace the Codex lead, and adopt selected handoffs. Pass a project ID from bridge_projects if this Claude chat is unpaired.',
      recoveryFields, (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'recover', input));
    register('bridge_team_set', 'Set a lead’s display alias or register a Codex worker. To replace a worker, provide its previous thread ID.',
      teamSetFields, (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'team-set', input));
    register('bridge_team_remove', 'Remove a worker alias after confirming its exact thread ID. Past work stays in project history.',
      { alias, expectedThreadId: threadId }, (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'team-remove', input));
    register('bridge_update_brief', 'Update the shared brief when the user asks.',
      { brief: z.string().trim().max(8000) },
      (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'brief', input));
    register('bridge_x1_delivery', 'Enable or pause automatic delivery of explicitly queued X1 handoffs on user request.',
      { enabled: z.boolean() },
      (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'delivery', input));
    register('bridge_resolve_delivery', 'On user request, record a confirmed receipt or explicitly retry an uncertain delivery.',
      { messageId: messageId.id, state: z.enum(['pending', 'delivered']) },
      (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'resolve', input));
    register('bridge_monitor_setup', 'Get one-time setup for a live Monitor in this C1 Antigravity tab. Set takeover to replace the same chat’s active Monitor.',
      { takeover: z.boolean().optional() }, (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'monitor', input));
    if (scopedOnly) register('codex_threads', 'Browse local Codex threads, their links, and current pairings. Use nextOffset to keep listing.',
      listThreadFields, (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'list', input));
    if (scopedOnly) register('codex_create_thread', 'On an explicit user request, create and name a new Codex thread. Set pairAsX1 to replace the project’s X1. Use the same requestKey on retry.',
      createThreadFields, (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'create', input));
    register('codex_pair_thread', 'On an explicit user request, set this project’s X1 to an existing Codex thread by exact ID. Undelivered work for the previous X1 is held in history.',
      pairThreadFields, (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'pair', input));
    if (scopedOnly) register('codex_send_thread', 'On the user’s instruction, contact any local Codex chat by exact ID. Default auto steers a reachable turn or submits a Codex follow-up and asks Codex to resume. Use live for steering only.',
      sendThreadFields, (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'message', input));
    if (scopedOnly) register('codex_delivery_status', 'Check a direct message by Relay Desk ID or native Codex queue ID.',
      directMessageFields, (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'direct-status', input));
    if (scopedOnly) register('codex_queue', 'List the Relay Desk messages still queued in one Codex chat, with both IDs.',
      pairThreadFields, (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'direct-queue', input));
    if (scopedOnly) register('codex_cancel_queued', 'On user request, withdraw one still-queued direct message by either ID.',
      directMessageFields, (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'direct-cancel', input));
    register('codex_rename_x1', 'On an explicit user request, rename this project’s current Codex X1 thread.',
      renameThreadFields, (input, { project, session: currentSession }) => requestThreadManagement(project, currentSession, 'rename', input));
  }
  register('bridge_send',
    `Enqueue a handoff for ${recipient}.${actor === 'c1' ? ' The bridge attempts automatic delivery to X1 unless it is paused.' : ''} Include scope, branch or commit, file references, and acceptance criteria as relevant. Reuse the request key if retrying. Link updates with parentId or reference.`,
    sendFields, (input, { mailbox, session: currentSession }) => view(mailbox.send(actor, input, 'pending', currentSession)));
  register('bridge_send_now', `Send directly to the active ${recipient}. Returns an error if the live route is unavailable. It never queues for later.`,
    sendFields, (input, { project, session: currentSession }) => requestLive(project, actor, currentSession, input));
  const verdictFields = {
    ...messageId, body, disposition: z.enum(['completed', 'blocked']),
    verdict: z.string().trim().min(1).max(160).optional(),
    evidencePath: z.string().trim().min(1).max(2048).optional(),
  };
  const save = (input, { mailbox, session: currentSession }) => mailbox.saveVerdict(
    actor, input.id, input.body, input.disposition, input, currentSession);
  const deliver = async (result, { project, session: currentSession }) => {
    try {
      return await requestLive(project, actor, currentSession, {
        kind: 'result', subject: result.subject, body: result.body, parentId: result.parent_id,
        requestKey: `result:${result.parent_id}`, disposition: result.disposition,
      });
    } catch (error) {
      throw new Error(`${error.message} Verdict record: ${result.id}. Check bridge_status for its delivery state.`);
    }
  };
  register('bridge_save_verdict', 'Record the verdict in Relay Desk as soon as it is written. Optionally attach its label and evidence file path. This saves the result without sending.',
    verdictFields, (input, context) => view(save(input, context)));
  register('bridge_send_saved_verdict', 'Send the existing verdict for a handoff over the live route. The id is the original request ID.',
    messageId, ({ id }, context) => deliver(context.mailbox.savedVerdict(actor, id), context));
  register('bridge_reply_now', 'Save the verdict and try live delivery. If the live route is unavailable, check the saved record before retrying.',
    verdictFields, (input, context) => deliver(save(input, context), context));
  register('bridge_inbox', 'Read handoffs and replies addressed to this chat. Use bridge_work or bridge_history for items held for a previous chat.',
    { limit: z.number().int().min(1).max(50).optional() },
    ({ limit }, { mailbox, session: currentSession }) => mailbox.inbox(actor, limit, currentSession).map((message) => view(message)));
  register('bridge_status', 'Get one full handoff. Set includeRelated to false to skip linked outcomes and rechecks.',
    { ...messageId, includeRelated: z.boolean().optional() },
    ({ id, includeRelated }, { mailbox }) => view(mailbox.status(id, includeRelated), mailbox.binding()));
  register('bridge_acknowledge', 'Confirm receipt. Acknowledging a new Codex assignment also attempts to notify the Claude lead.',
    messageId, async ({ id }, { project, mailbox, session: currentSession }) => {
      const message = mailbox.acknowledge(actor, id, currentSession);
      const receipt = view(message);
      if (actor !== 'x1' || message.sender !== 'c1' || !['assignment', 'audit', 'recheck'].includes(message.kind)) return receipt;
      try {
        const notice = await requestLive(project, actor, currentSession, {
          kind: 'update', subject: 'Codex acknowledged the handoff', body: `Codex acknowledged “${message.subject}”.`,
          parentId: id, requestKey: `receipt:${id}`,
        });
        return { ...receipt, notification: notice.state };
      } catch (error) { return { ...receipt, notification: 'recorded', notificationError: error.message }; }
    });
  register('bridge_reply',
    `Send the outcome of a request to ${recipient}. Include evidence, test results, or clear blockers. Send one result per request.`,
    { ...messageId, body, disposition: z.enum(['completed', 'blocked']) },
    (input, { mailbox, session: currentSession }) => view(mailbox.reply(actor, input.id, input.body, input.disposition, currentSession)));
}

export async function serveMcp(project, actor, session, channel, workspaceScoped = false) {
  const mode = channel ? 'channel' : 'tools';
  const mailbox = new Mailbox(project.dbPath, project);
  const role = actor === 'c1'
    ? 'You are the project lead, accountable to the human. Send assignments to the Codex lead.'
    : 'You lead the Codex workers and report progress and results to the project lead.';
  const server = new McpServer({ name: mcpName, title: mcpTitle, version: mcpVersion }, {
    instructions: `${role} This bridge links only the leaders for ${JSON.stringify(project.project)}. Read bridge_context when starting or resuming leadership. Use bridge_send_now for live handoffs and bridge_reply_now for live outcomes. Save verdicts with bridge_save_verdict when you write them. Use the queued tools only when explicitly requested. Do not reply merely to acknowledge a result. Follow the human’s scope and existing tool permissions.`,
    capabilities: channel ? { experimental: { 'claude/channel': {} } } : {},
  });

  function assertBound() {
    if (loadProject(project.path)[actor].session !== session) {
      throw new Error('This leader session was replaced. Reconnect the configured MCP server in the current project chat.');
    }
  }

  const register = (name, description, inputSchema, handler) => {
    server.registerTool(name, { description, inputSchema }, async (input) => {
      try {
        const bound = workspaceScoped ? resolveWorkspaceC1(project.path) : project;
        if (!workspaceScoped) assertBound();
        const currentSession = bound[actor].session;
        const result = await handler(input, { project: bound, mailbox, session: currentSession });
        if (workspaceScoped || (actor === 'x1' && process.env.CODEX_THREAD_ID === currentSession)) {
          mailbox.recordToolUse(actor, currentSession);
        }
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error.message }] };
      }
    });
  };
  registerProjectTools(register, actor, true);
  let timer;
  let polling = false;
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      assertBound();
      if (channel) mailbox.touch(actor, session, mode);
      const pending = channel && mailbox.next(actor);
      const message = pending && mailbox.claim(pending.id, session);
      if (!message) return;
      const current = loadProject(project.path);
      if (current[actor].session !== session) {
        mailbox.complete(message, 'pending');
        return;
      }
      try {
        await server.server.notification({
          method: 'notifications/claude/channel',
          params: {
            content: `${promptFor(project, message, mailbox.brief())}\nConfirm receipt with bridge_acknowledge.`,
            meta: { message_id: message.id, sender: message.sender, kind: message.kind },
          },
        });
        // A transport write is not a receiver acknowledgment.
        mailbox.complete(message, 'notified');
      } catch {
        mailbox.complete(message, 'uncertain', { error: 'Claude channel delivery could not be confirmed.' });
      }
    } catch (error) {
      console.error(error.message);
      clearInterval(timer);
    } finally {
      polling = false;
    }
  }

  server.server.oninitialized = () => {
    if (channel) { timer = setInterval(poll, 2000); void poll(); }
  };
  server.server.onclose = () => {
    clearInterval(timer);
  };
  if (!workspaceScoped) assertBound();
  await server.connect(new StdioServerTransport());
}
