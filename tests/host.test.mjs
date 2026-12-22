import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const mockCodex = `#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';

const [command, ...args] = process.argv.slice(2);
if (command === 'mcp') {
  console.log(JSON.stringify([
    { name: 'browser', transport: { type: 'stdio' } },
    { name: 'drive', transport: { type: 'streamable_http' } },
  ]));
  process.exit();
}

assert.equal(command, 'app-server');
if (!process.env.PDF_HOST_TEST_LIST) {
  assert(args.includes('model="' + (process.env.EXPECTED_MODEL || 'gpt-6.3-astra') + '"'));
  assert(args.includes('model_reasoning_effort="' + (process.env.EXPECTED_EFFORT || 'medium') + '"'));
  assert(args.includes('mcp_servers.browser={enabled=false,command="/usr/bin/false"}'));
  assert(args.includes('mcp_servers.drive={enabled=false,url="http://127.0.0.1:1/mcp"}'));
  assert.equal(process.env.CODEX_EXEC_SERVER_URL, 'none');
}
const features = Object.fromEntries(args.filter((arg) => /^features\\..*=false$/.test(arg))
  .map((arg) => [arg.slice('features.'.length, -'=false'.length), false]));
features.code_mode = { enabled: false };
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const event = (method, params) => send({ method, params: { threadId: 'thread', turnId: 'turn', ...params } });
const done = (status, items = []) => event('turn/completed', { turn: { id: 'turn', status, items } });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  switch (method) {
    case 'initialize':
      if (!process.env.PDF_HOST_TEST_LIST) assert.equal(params.capabilities.experimentalApi, true);
      reply({});
      break;
    case 'model/list': {
      const supportedReasoningEfforts = ['low', 'max', 'ultra', 'persistent'].map((reasoningEffort) => ({ reasoningEffort }));
      reply({ data: [
        { model: 'gpt-6-luna', displayName: 'GPT-6-Luna', hidden: false, supportedReasoningEfforts },
        { model: 'gpt-reserve', displayName: 'GPT-Reserve', hidden: true, supportedReasoningEfforts },
      ], nextCursor: null });
      break;
    }
    case 'config/read':
      reply({ config: {
        features, web_search: 'disabled',
        mcp_servers: { browser: { enabled: Boolean(process.env.PDF_HOST_TEST_ENABLED_MCP) } },
      } });
      break;
    case 'thread/start':
      assert.equal(params.approvalPolicy, 'never');
      assert.deepEqual(params.environments, []);
      assert(args.includes('permissions.' + params.permissions + '.filesystem={":root"="deny"}'));
      reply({
        thread: { id: 'thread', ephemeral: true },
        activePermissionProfile: { id: params.permissions },
        approvalPolicy: 'never',
      });
      break;
    case 'turn/start': {
      assert.deepEqual(params.environments, []);
      reply({ turn: { id: 'turn' } });
      if (params.input[0].text === 'approval') {
        send({ id: 'approval', method: 'item/commandExecution/requestApproval', params: {} });
        break;
      }
      event('item/agentMessage/delta', { itemId: 'message', delta: 'Краткий ' });
      if (params.input[0].text === 'cancel') break;
      event('item/agentMessage/delta', { itemId: 'message', delta: 'ответ' });
      done('completed', [{ type: 'agentMessage', id: 'message', phase: 'final_answer', text: 'Краткий ответ' }]);
      break;
    }
    case 'turn/interrupt':
      assert.equal(params.turnId, 'turn');
      reply({});
      done('interrupted');
      break;
  }
}
`;

function frame(message) {
  const payload = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length);
  return Buffer.concat([header, payload]);
}

async function* decodeFrames(source) {
  let buffer = Buffer.alloc(0);
  for await (const bytes of source) {
    buffer = Buffer.concat([buffer, bytes]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE()) {
      const length = buffer.readUInt32LE();
      yield JSON.parse(buffer.toString('utf8', 4, 4 + length));
      buffer = buffer.subarray(4 + length);
    }
  }
}

async function createHost(t, extraEnv = {}) {
  const temporary = await mkdtemp(join(tmpdir(), 'pdf-native-test-'));
  const command = join(temporary, 'codex.mjs');
  await writeFile(command, mockCodex, { mode: 0o700 });
  const host = spawn(process.execPath, [fileURLToPath(new URL('../host/host.mjs', import.meta.url))], {
    env: { ...process.env, ...extraEnv, PDF_ASSISTANT_CODEX: command },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(host, 'close');
  t.after(async () => {
    host.stdin.end();
    await closed;
    await rm(temporary, { recursive: true, force: true });
  });
  const replies = decodeFrames(host.stdout);
  return {
    host,
    send: (message) => host.stdin.write(frame(message)),
    read: async () => (await replies.next()).value,
  };
}

test('decodes fragmented messages, streams answers, and accepts a second turn', { timeout: 5_000 }, async (t) => {
  const { host, send, read } = await createHost(t);
  const request = frame({ type: 'run', id: 'first', prompt: 'Текст для разбора' });
  host.stdin.write(request.subarray(0, 9));
  host.stdin.write(request.subarray(9));
  assert.deepEqual(await read(), { type: 'delta', id: 'first', text: 'Краткий ' });
  assert.deepEqual(await read(), { type: 'delta', id: 'first', text: 'ответ' });
  assert.deepEqual(await read(), { type: 'done', id: 'first', text: 'Краткий ответ' });
  send({ type: 'run', id: 'second', prompt: 'Краткий пересказ следующей части' });
  await read();
  await read();
  assert.deepEqual(await read(), { type: 'done', id: 'second', text: 'Краткий ответ' });
});

test('uses high effort for synthesis', { timeout: 5000 }, async t => {
  const { send, read } = await createHost(t, { EXPECTED_EFFORT: 'high' });
  send({ type: 'run', id: 'final', prompt: 'Объедини заметки', synthesis: true });
  await read();
  await read();
  assert.equal((await read()).type, 'done');
});

test('uses the model and effort from the settings', { timeout: 5000 }, async t => {
  const { send, read } = await createHost(t, { EXPECTED_MODEL: 'gpt-6-luna', EXPECTED_EFFORT: 'max' });
  send({ type: 'run', id: 'custom', prompt: 'Текст', settings: { model: 'gpt-6-luna', effort: 'max' } });
  await read();
  await read();
  assert.equal((await read()).type, 'done');
  send({ type: 'run', id: 'unsafe', prompt: 'Текст', settings: { model: 'x"\nweb_search="live', effort: 'max' } });
  assert.match((await read()).message, /Неверная модель/);
});

test('lists visible models without agent-only effort levels', { timeout: 5000 }, async t => {
  const { send, read } = await createHost(t, { PDF_HOST_TEST_LIST: '1' });
  send({ type: 'models', id: 'list' });
  const reply = await read();
  assert.equal(reply.type, 'models');
  assert.deepEqual(reply.models, [{ model: 'gpt-6-luna', name: 'GPT-6-Luna', efforts: ['low', 'max'] }]);
  assert.deepEqual(reply.defaults.long, { model: 'gpt-6.3-astra', effort: 'high' });
});

test('cancels a running Codex turn and rejects an interactive approval', { timeout: 5_000 }, async (t) => {
  const { send, read } = await createHost(t);
  send({ type: 'run', id: 'stop', prompt: 'cancel' });
  assert.equal((await read()).type, 'delta');
  send({ type: 'cancel', id: 'stop' });
  assert.deepEqual(await read(), { type: 'cancelled', id: 'stop' });
  send({ type: 'run', id: 'approve', prompt: 'approval' });
  const reply = await read();
  assert.equal(reply.type, 'error');
  assert.equal(reply.id, 'approve');
  assert.match(reply.message, /внешний инструмент/);
});

test('rejects enabled MCP before sending a prompt', { timeout: 5_000 }, async (t) => {
  const { send, read } = await createHost(t, { PDF_HOST_TEST_ENABLED_MCP: '1' });
  send({ type: 'run', id: 'unsafe-config', prompt: 'Книжный контекст' });
  const reply = await read();
  assert.equal(reply.type, 'error');
  assert.match(reply.message, /отключение инструментов/);
});

test('keeps the current request alive after a concurrent request or unrelated cancel', { timeout: 5_000 }, async (t) => {
  const { send, read } = await createHost(t);
  send({ type: 'run', id: 'first', prompt: 'cancel' });
  assert.equal((await read()).type, 'delta');
  send({ type: 'cancel', id: 'second' });
  send({ type: 'run', id: 'second', prompt: 'Другой вопрос' });
  const busy = await read();
  assert.equal(busy.type, 'error');
  assert.equal(busy.id, 'second');
  assert.match(busy.message, /уже выполняет/);
  send({ type: 'cancel', id: 'first' });
  assert.deepEqual(await read(), { type: 'cancelled', id: 'first' });
  send({ type: 'ping' });
  assert.deepEqual(await read(), { type: 'pong' });
});
