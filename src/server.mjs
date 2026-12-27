// HTTP server. One request: parse, input guard, wait for a model slot, research, release the slot, output guard, answer.
import http from 'node:http';
import crypto from 'node:crypto';
import { loadConfig, readRepoFile } from './config.mjs';
import { createAgent } from './agent.mjs';
import { preparePrompt } from './prompt.mjs';
import { createGuard, createScrubber, guardDecision, REFUSAL_TEXT } from './security.mjs';
import { anthropic, openai } from './wire.mjs';

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const SYSTEM_PROMPT = readRepoFile('prompts/system.md').trim();

const config = loadConfig();
if (!config.baseUrl) throw new Error('DIPSEARCH_BASE_URL is required (run deploy/up.sh or set it in .env)');
const research = await createAgent(config);

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

// ---------- Model slots: first come, first served ----------
let busy = 0;
const waiting = [];

function releaseSlot() {
  const next = waiting.shift();
  if (next) next();
  else busy -= 1;
}

async function acquireSlot(signal) {
  signal.throwIfAborted();
  if (busy < config.slots) { busy += 1; return; }
  const { promise, resolve, reject } = Promise.withResolvers();
  const leave = (error) => {
    const i = waiting.indexOf(resolve);
    if (i < 0) return;
    waiting.splice(i, 1);
    reject(error);
  };
  const timer = setTimeout(leave, config.queueTimeoutMs, httpError(429, 'server busy: queue wait exceeded', 'queue_timeout'));
  signal.addEventListener('abort', () => leave(signal.reason), { once: true });
  waiting.push(resolve);
  await promise.finally(() => clearTimeout(timer)); // the releaser hands its slot over, so `busy` stays the same
}

// ---------- Completions ----------
async function readJson(req) {
  const tooLarge = () => httpError(413, 'request body exceeds 10MB limit');
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) { req.resume(); throw tooLarge(); }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw tooLarge();
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw httpError(400, 'body must be valid JSON'); }
  if (!body || typeof body !== 'object') throw httpError(400, 'body must be a JSON object');
  return body;
}

async function complete(req, res, wire) {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const jinaKey = wire.key(req.headers);
  if (!jinaKey) throw httpError(401, wire.missingKey, 'missing_api_key');
  const body = await readJson(req);
  const { system, promptText, images } = await preparePrompt(body, config);
  if (system.length > config.contextWindow * 8) throw httpError(400, 'system prompt does not fit the model context window');
  const stream = body.stream === true;

  const systemPrompt = [SYSTEM_PROMPT, system, `Current UTC date: ${new Date().toISOString().slice(0, 10)}`].filter(Boolean).join('\n\n');
  const scrub = createScrubber({ secrets: [jinaKey, process.env.JINA_API_KEY, config.apiKey], systemPrompt });
  const requested = typeof body.model === 'string' ? body.model.trim() : '';
  const model = requested && requested !== 'dipsearch' ? requested : config.modelId;
  const out = wire.writer(res, model, body);

  const record = { id: crypto.randomBytes(8).toString('hex'), format: wire.name, stream };
  const openStream = () => {
    if (res.headersSent) return;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    out.start();
  };
  // Clients and proxies drop a stream that goes quiet, in the queue or during a long answer, so send an SSE comment every 15 s.
  const keepAlive = () => { if (!gone.signal.aborted) { openStream(); res.write(': keep-alive\n\n'); } };
  let beat;
  const log = (status, outcome, fields) => console.log(JSON.stringify({
    log: 'dipsearch.request', at: new Date().toISOString(), ...record, status, outcome, duration_ms: elapsed(), ...fields,
  }));

  const gone = new AbortController();
  res.on('close', () => gone.abort());
  const guard = config.guard ? createGuard({ key: jinaKey, url: config.jinaMcpUrl }) : null;
  try {
    const input = guard && await guard.checkInput({ text: promptText, system });
    const admitted = input ? guardDecision(input, 'input') : { outcome: 'off' };
    record.guard_in = admitted.outcome;
    if (admitted.reject) {
      log(input.status, 'input_guard', { guard_in_code: input.code });
      throw httpError(input.status, input.message, input.code);
    }

    const queuedAt = Date.now();
    if (stream) beat = setInterval(keepAlive, 15000);
    if (stream && busy >= config.slots) keepAlive();
    try {
      await acquireSlot(gone.signal);
    } catch (e) {
      record.queue_ms = Date.now() - queuedAt;
      if (gone.signal.aborted) return log(499, 'client_closed_in_queue');
      log(e.status, 'queue_error', { code: e.code });
      throw httpError(e.status, e.message);
    }
    record.queue_ms = Date.now() - queuedAt;
    let run;
    try {
      if (gone.signal.aborted) return log(499, 'client_closed_in_queue');
      if (stream) openStream();
      const onTrace = (text, event) => { if (stream && !gone.signal.aborted) out.trace(scrub(text), scrub(event)); };
      run = await research({ jinaKey, systemPrompt, promptText, images, onTrace, timeoutMs: config.requestTimeoutMs, signal: gone.signal }).catch((e) => {
        const status = e.status ?? 502;
        log(status, 'agent_error', { code: e.code ?? 'agent_error', aborted: gone.signal.aborted });
        throw httpError(status, e.message);
      });
    } finally {
      releaseSlot();
    }

    const output = guard && await guard.checkOutput({ response: run.finalText, system: systemPrompt });
    const released = output ? guardDecision(output, 'output') : { outcome: 'off' };
    const { usage } = run;
    const truncated = run.stopReason === 'length';
    const stats = {
      duration_ms: run.durationMs, tool_calls: run.toolCalls, turns: run.turns, mcp_tool_ms: run.mcpToolMs,
      prompt_tokens: usage.input + usage.cacheRead + usage.cacheWrite, completion_tokens: usage.output, cached_tokens: usage.cacheRead,
    };
    log(200, 'ok', {
      model, turns: run.turns, tool_calls: run.toolCalls, tool_counts: run.toolCounts, mcp_tool_ms: run.mcpToolMs,
      stop_reason: truncated ? 'length' : 'stop', finish_reason: truncated ? 'length' : 'stop',
      final_chars: run.finalText.length, trace_chars: run.trace.length,
      prompt_tokens: stats.prompt_tokens, completion_tokens: stats.completion_tokens, cached_tokens: stats.cached_tokens,
      wrap_up: run.wrapUpTriggered, terminated_by_budget: run.terminatedByBudget, synthesis_retry: run.synthesisRetry, aborted: run.aborted,
      guard_out: released.outcome, guard_out_code: output?.code ?? null,
    });
    if (res.destroyed) return;
    const result = released.reject
      ? { answer: REFUSAL_TEXT, trace: '', events: [], truncated, usage, stats }
      : { answer: scrub(run.finalText), trace: scrub(run.trace), events: scrub(run.traceEvents), truncated, usage, stats };
    if (stream) out.finish(result);
    else sendJson(res, 200, out.json(result));
  } catch (e) {
    if (res.headersSent) { if (!res.destroyed) out.fail(scrub(e.message)); }
    else throw httpError(e.status ?? 500, scrub(e.message), e.status && e.code);
  } finally {
    clearInterval(beat);
    await guard?.close();
  }
}

// ---------- Routes ----------
const modelInfo = {
  id: config.modelId, object: 'model', owned_by: 'dipsearch', label: config.label,
  context_window: config.contextWindow, vision: config.vision, slots: config.slots, aa_v5: config.aa_v5,
};

const routes = {
  'GET /health': (req, res) => sendJson(res, 200, { status: 'ok' }),
  'GET /ping': (req, res) => res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('pone'),
  'GET /v1/models': (req, res) => sendJson(res, 200, { object: 'list', data: [modelInfo] }),
  'POST /v1/chat/completions': (req, res) => complete(req, res, openai),
  'POST /v1/messages': (req, res) => complete(req, res, anthropic),
};

http.createServer(async (req, res) => {
  const [pathname] = req.url.split('?');
  const wire = pathname.startsWith('/v1/messages') ? anthropic : openai;
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key, X-Jina-API-Key, anthropic-version, anthropic-beta');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  try {
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    if (req.method === 'GET' && pathname.startsWith('/v1/models/')) return sendJson(res, 200, modelInfo);
    const route = routes[`${req.method} ${pathname}`];
    if (!route) throw httpError(404, `not found: ${req.method} ${pathname}`);
    await route(req, res);
  } catch (e) {
    if (!res.headersSent) sendJson(res, e.status ?? 500, wire.error(e.status ?? 500, e.message, e.code));
  }
}).listen(config.port, config.host, () => {
  console.log(`dipsearch listening on http://${config.host}:${config.port} model: ${config.modelId} localTools=${config.localTools}`);
});
