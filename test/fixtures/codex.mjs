#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const queueFile = process.env.FIXTURE_BOARD_QUEUE;
const readQueue = () => JSON.parse(readFileSync(queueFile, 'utf8'));
if (process.argv[2] === 'queue' && queueFile) {
  const entries = readQueue();
  entries.push({ id: randomUUID(), threadId: process.argv[4], input: [{ type: 'text', text: process.argv[6] }] });
  writeFileSync(queueFile, JSON.stringify(entries));
  process.exit(0);
}

if (process.argv[2] === 'queue' && process.env.FIXTURE_NATIVE_QUEUE) {
  if (process.env.FIXTURE_REQUIRE_RESUME && !process.argv.slice(7).includes('--resume')) process.exit(1);
  appendFileSync(process.env.FIXTURE_NATIVE_QUEUE, process.argv[6]);
  process.exit(0);
}

const lines = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const thread = (id) => ({ id, cwd: process.cwd(), status: { type: process.env.FIXTURE_CODEX_STATE || 'idle' } });
for await (const line of lines) {
  const { method, id, params } = JSON.parse(line);
  const respond = (result) => send({ id, result });
  if (queueFile && method === 'thread/queue/list') {
    respond({ data: readQueue().filter((item) => item.threadId === params.threadId), nextCursor: null });
    continue;
  }
  if (queueFile && method === 'thread/queue/delete') {
    const entries = readQueue();
    const keep = entries.filter((item) => !(item.threadId === params.threadId && item.id === params.queuedSubmissionId));
    writeFileSync(queueFile, JSON.stringify(keep));
    respond({ deleted: entries.length !== keep.length });
    continue;
  }
  if (queueFile && method === 'thread/read') {
    const row = JSON.parse(readFileSync(process.env.FIXTURE_CATALOG, 'utf8')).find((item) => item.id === params.threadId);
    respond({ thread: { ...thread(params.threadId), ...row } });
    continue;
  }
  if (process.env.FIXTURE_CATALOG && ['thread/list', 'thread/start', 'thread/inject_items', 'thread/name/set'].includes(method)) {
    const file = process.env.FIXTURE_CATALOG;
    const catalog = JSON.parse(readFileSync(file,'utf8'));
    if (method === 'thread/list') {
      if (process.env.FIXTURE_REQUIRE_EXACT_THREAD_LOOKUP &&
          !(params.includedThreadIds?.length === 1 && params.limit === 1 && params.currentAccountOnly && !params.archived)) {
        send({ id, error: { message: 'The fixture rejected an unbounded lookup.' } });
        continue;
      }
      const matching = catalog.filter((row) => !row.hidden && !!row.archived === !!params.archived &&
        (!params.includedThreadIds || params.includedThreadIds.includes(row.id)));
      respond({ data: matching, nextCursor: null });
    }
    if (method === 'thread/start') {
      const created = { ...thread(randomUUID()), cwd: params.cwd, updatedAt: Date.now() / 1000, hidden: true };
      catalog.push(created);
      writeFileSync(file,JSON.stringify(catalog));
      respond({ thread: created });
    }
    if (method === 'thread/inject_items') respond({});
    if (method === 'thread/name/set') {
      catalog.find(row=>row.id===params.threadId).name = params.name;
      writeFileSync(file,JSON.stringify(catalog));
      respond({});
    }
    continue;
  }
  if (method === 'initialize') respond({});
  if (method === 'thread/resume' && process.env.FIXTURE_NATIVE_QUEUE) {
    send({ id, error: { message: 'thread already has an active writer' } });
  } else if (method === 'thread/read' || method === 'thread/resume') {
    respond({ thread: thread(params.threadId) });
  }
  if (method === 'thread/turns/list') {
    respond({ data: [{ id: 'test-turn', status: 'inProgress' }] });
  }
  if (method === 'turn/steer') {
    if (process.env.FIXTURE_STEER_LOG) appendFileSync(process.env.FIXTURE_STEER_LOG, 'steer\n');
    if (params.expectedTurnId !== 'test-turn' || !params.input[0].text.includes('LIVE-TEST')) {
      send({ id, error: { message: 'Wrong turn or input' } });
      continue;
    }
    respond({ turnId: 'test-turn' });
    send({ method: 'turn/completed', params: {
      threadId: params.threadId, turn: { id: 'test-turn', status: 'completed' },
    } });
  }
  if (method === 'turn/start') {
    const turnId = 'test-turn';
    if (!params.input[0].text.includes('Relay Desk handoff for')) {
      send({ id, error: { message: 'Missing bridge envelope' } });
      continue;
    }
    respond({ turn: { id: turnId } });
    if (process.env.FIXTURE_CODEX_LIVE) continue;
    send({ method: 'item/completed', params: {
      threadId: params.threadId, turnId, item: { type: 'agentMessage', phase: 'final_answer', text: 'Verified on the fixture commit.' },
    } });
    send({ method: 'turn/completed', params: {
      threadId: params.threadId, turn: { id: turnId, status: process.env.FIXTURE_TURN_STATE || 'completed' },
    } });
  }
}
