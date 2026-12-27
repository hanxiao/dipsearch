// End to end: the real server between a scripted model and a mock Jina MCP.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { listen, mockMcp, readBody, textResult, verdict } from './mock.mjs';

const KEY = 'jina_callerkey1234567890';
const RESEARCH_TOOLS = ['search_web', 'read_url', 'security_check', 'deep_research'];
let llama, mcp, server, base;
const prompts = [];

const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason }], usage: { prompt_tokens: 100, completion_tokens: 20 } })}\n\n`;

// Calls one tool, then answers. "stubborn" never stops calling tools; "slow" never answers.
async function model(req, res) {
  const body = await readBody(req);
  prompts.push(body);
  const question = JSON.stringify(body.messages.find((m) => m.role === 'user').content);
  if (question.includes('slow')) return;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (question.includes('stubborn') || !body.messages.some((m) => m.role === 'tool')) {
    const call = { index: 0, id: `c${prompts.length}`, type: 'function', function: { name: 'mcp__jina__read_url', arguments: '{"url":"http://localhost:1/page"}' } };
    res.write(chunk({ role: 'assistant', tool_calls: [call] }) + chunk({}, 'tool_calls'));
  } else res.write(chunk({ role: 'assistant', content: `Answer ${KEY} https://jina.ai` }) + chunk({}, 'stop'));
  res.end('data: [DONE]\n\n');
}

before(async () => {
  llama = await listen(model);
  mcp = await mockMcp(({ name, arguments: { pack, state } }) => (name === 'security_check'
    ? textResult(verdict(pack, JSON.stringify(state).includes('evil') ? { 'sq-direct-001': 'trigger' } : {}))
    : textResult('page text '.repeat(5000))), RESEARCH_TOOLS);
  const probe = await listen(() => {});
  base = probe.url;
  await probe.close();
  server = spawn(process.execPath, ['src/server.mjs'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, DIPSEARCH_MODEL: '', DIPSEARCH_BASE_URL: llama.url, DIPSEARCH_PORT: new URL(base).port, DIPSEARCH_SLOTS: '1', DIPSEARCH_MAX_TURNS: '2', JINA_MCP_URL: mcp.url },
  });
  await once(server.stdout, 'data');
});
after(async () => { server.kill(); await llama.close(); await mcp.close(); });

const post = (path, content, extra = {}, init = {}) => fetch(base + path, {
  method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'x-api-key': KEY }, body: JSON.stringify({ messages: [{ role: 'user', content }], ...extra }), ...init,
});
const events = async (res) => (await res.text()).split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));

test('OpenAI: JSON and stream carry the same scrubbed answer, trace and usage', async () => {
  const json = await (await post('/v1/chat/completions', 'news')).json();
  const { content, reasoning_content: trace } = json.choices[0].message;
  assert.equal(content, 'Answer [REDACTED] https://jina.ai');
  assert.match(trace, /→ read_url \{"url":"http:\/\/\[REDACTED\]\/page"\}\n← \d+ms ok \d+ chars/);
  assert.deepEqual(json.dipsearch.trace.map((e) => e.type), ['tool_start', 'tool_end']);
  assert.ok(!JSON.stringify(json).includes('localhost'));
  assert.equal(json.usage.completion_tokens, 40);

  const chunks = await events(await post('/v1/chat/completions', 'news', { stream: true, stream_options: { include_usage: true } }));
  assert.equal(chunks.map((c) => c.choices[0]?.delta.content ?? '').join(''), content);
  assert.equal(chunks.at(-1).usage.completion_tokens, 40);
  assert.equal(chunks.at(-2).choices[0].finish_reason, 'stop');
});

test('Anthropic: JSON and stream follow the block protocol', async () => {
  const json = await (await post('/v1/messages', 'news')).json();
  assert.deepEqual(json.content.map((b) => b.type), ['thinking', 'text']);
  assert.equal(json.stop_reason, 'end_turn');
  const types = (await events(await post('/v1/messages', 'news', { stream: true }))).map((e) => e.type).filter((t, i, all) => t !== all[i - 1]);
  const block = ['content_block_start', 'content_block_delta', 'content_block_stop'];
  assert.deepEqual(types, ['message_start', ...block, ...block, 'message_delta', 'message_stop']);
});

test('the model sees only research tools, and no path to a file it cannot read', async () => {
  prompts.length = 0;
  await post('/v1/chat/completions', 'news');
  assert.deepEqual(prompts[0].tools.map((t) => t.function.name), ['mcp__jina__search_web', 'mcp__jina__read_url']);
  assert.ok(!JSON.stringify(prompts[1].messages).includes('Full output'));
});

test('a model that keeps calling tools is stopped soon after the budget', async () => {
  prompts.length = 0;
  assert.equal((await post('/v1/chat/completions', 'stubborn')).status, 502);
  assert.ok(prompts.length <= 5, `${prompts.length} model calls`);
});

test('bad requests get an error in the caller\'s format', async () => {
  for (const [status, res] of [
    [400, await post('/v1/chat/completions', 'evil')],
    [400, await post('/v1/messages', ' ')],
    [400, await post('/v1/chat/completions', [{ type: 'image_url', image_url: 'http://169.254.169.254/x' }])],
    [400, await post('/v1/chat/completions', 'x', {}, { body: '{' })],
    [401, await post('/v1/messages', 'x', {}, { headers: {} })],
    [404, await fetch(`${base}//`)],
  ]) {
    assert.equal(res.status, status);
    assert.ok((await res.json()).error.message);
  }
  assert.equal((await fetch(`${base}/health`)).status, 200);
});

test('a stream that finds every slot taken waits in line and then gets its answer', async () => {
  const holder = new AbortController();
  const held = post('/v1/chat/completions', 'slow', { stream: true }, { signal: holder.signal });
  await (await held).body.getReader().read(); // the slot is taken
  const queued = await post('/v1/messages', 'news', { stream: true });
  assert.equal(queued.status, 200);
  const text = queued.text();
  holder.abort();
  assert.match(await text, /message_start[^]*\n: keep-alive\n\n[^]*Answer[^]*message_stop/);
});

test('a client that leaves frees its slot', async () => {
  const slow = new AbortController();
  const pending = post('/v1/chat/completions', 'slow', { stream: true }, { signal: slow.signal }).then((r) => r.text());
  setTimeout(() => slow.abort(), 500);
  await assert.rejects(pending);
  assert.equal((await post('/v1/chat/completions', 'news')).status, 200);
});
