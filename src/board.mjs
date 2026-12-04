import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { CodexRpc, codexHostSocket, nativeRelayIds } from './codex.mjs';
import { threadLink } from './thread-tools.mjs';

function shortLine(text, limit = 120) {
  return typeof text === 'string' ? text.trim().split('\n', 1)[0].slice(0, limit) : null;
}

function sessionActivity(path) {
  if (!path) return {};
  let file;
  try {
    file = openSync(path, 'r');
    const size = fstatSync(file).size;
    const tail = Buffer.alloc(Math.min(size, 2 * 1024 * 1024));
    const length = readSync(file, tail, 0, tail.length, size - tail.length);
    const recent = tail.subarray(0, length).toString().split('\n');
    let startedAt, endedAt, task;
    const toolCalls = new Map();
    for (const line of recent) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const data = row.payload;
      if (row.type === 'event_msg' && data?.type === 'task_started') {
        startedAt = row.timestamp;
        endedAt = null;
        task = null;
        toolCalls.clear();
      } else if (row.type === 'event_msg' && ['task_complete', 'turn_aborted', 'task_aborted'].includes(data?.type)) {
        endedAt = row.timestamp;
        toolCalls.clear();
      } else if (row.type === 'event_msg' && data?.type === 'user_message' && startedAt && !endedAt && !task) {
        task = shortLine(data.message);
      } else if (row.type === 'response_item' && data?.type === 'message' && data.role === 'user' && startedAt && !endedAt && !task) {
        task = shortLine(data.content?.find((part) => part.type === 'input_text')?.text);
      } else if (row.type === 'response_item' && data?.type === 'function_call' && startedAt && !endedAt) {
        const name = data.name || '';
        const waiting = /(?:^|[._])(?:sleep|wait)$|wait_threads$|wait_agent$/.test(name) ||
          (name.endsWith('exec_command') && /^\s*(?:(?:\/bin\/|\/usr\/bin\/)?sleep)\s/.test(commandInput(data.arguments)));
        toolCalls.set(data.call_id, waiting ? 'waiting' : 'tool');
      } else if (row.type === 'response_item' && data?.type === 'function_call_output') {
        toolCalls.delete(data.call_id);
      }
    }
    const active = startedAt && !endedAt;
    return { state: active ? 'recorded-active' : endedAt ? 'recorded-idle' : 'unknown',
      task: active ? task : null, since: active ? startedAt : endedAt,
      waiting: active && [...toolCalls.values()].includes('waiting') };
  } catch { return {}; }
  finally { if (file !== undefined) closeSync(file); }
}

function commandInput(value) {
  try { return JSON.parse(value).cmd || ''; } catch { return ''; }
}

export function boardClock(timeZone) {
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', hour12: false,
  });
  return (timestamp) => timestamp && Number.isFinite(new Date(timestamp).getTime()) ? format.format(new Date(timestamp)) : null;
}

export async function readCodexBoard(endpoints, explicit, timeZone) {
  const format = boardClock(timeZone);
  const socket = codexHostSocket(explicit);
  const rpc = new CodexRpc(socket ? ['app-server', 'proxy', '--sock', socket] : undefined);
  try {
    await rpc.start({ experimentalApi: true });
    return await Promise.all(endpoints.map(async ({ session, ...endpoint }) => {
      const [read, queue] = await Promise.allSettled([
        rpc.request('thread/read', { threadId: session, includeTurns: false }),
        rpc.request('thread/queue/list', { threadId: session, limit: 10 }),
      ]);
      const thread = read.status === 'fulfilled' ? read.value.thread : null;
      const recorded = sessionActivity(thread?.path);
      const liveState = thread?.status?.type;
      const unopened = liveState === 'notLoaded' && thread.preview === '' && (!recorded.state || recorded.state === 'unknown');
      const state = ['active', 'idle', 'systemError'].includes(liveState) && socket ? liveState :
        unopened ? 'needs-opening' : read.status === 'rejected' ? 'unavailable' : recorded.state || 'unknown';
      const active = state === 'active' || state === 'recorded-active';
      const age = recorded.since && Number.isFinite(Date.parse(recorded.since))
        ? Math.max(0, Math.floor((Date.now() - Date.parse(recorded.since)) / 60000)) : null;
      return { ...endpoint, threadId: session, link: threadLink(session), title: thread?.name || endpoint.title,
        state, ...(unopened ? { next: 'Open this chat in Codex Desktop to start its queued first assignment.' } : {}),
        ...(read.status === 'rejected' ? { activityError: read.reason.message } : {}),
        ...(active ? { task: recorded.task || null, waiting: recorded.waiting || null, activeMinutes: age } : { idleMinutes: age }),
        since: format(recorded.since),
        queue: queue.status === 'fulfilled' ? queue.value.data.map((entry) => ({ id: entry.id, queueId: entry.id,
          relayIds: nativeRelayIds(entry.input), subject: shortLine(entry.input?.find((part) => part.type === 'text')?.text) })) : null,
        queueHasMore: queue.status === 'fulfilled' && !!queue.value.nextCursor,
        ...(queue.status === 'rejected' ? { queueError: queue.reason.message } : {}),
      };
    }));
  } finally { rpc.close(); }
}
