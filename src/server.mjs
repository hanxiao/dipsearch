// dipsearch server: Node 22 plain ESM, no web framework.
// Routes: POST /v1/chat/completions, POST /v1/messages, GET /v1/models, GET /v1/models/:id,
// GET /health, GET /ping.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig, REPO_ROOT } from './config.mjs';
import { composeSystemPrompt, createAgent } from './agent.mjs';
import { preparePrompt } from './prompt.mjs';
import { createGuard, inputGuardAction, outputGuardAction, REFUSAL_TEXT, scrubInternal } from './security.mjs';

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const SYSTEM_PROMPT_TEXT = fs.readFileSync(path.join(REPO_ROOT, 'prompts', 'system.md'), 'utf8');

const config = loadConfig();
if (!config.baseUrl) throw new Error('DIPSEARCH_BASE_URL is required (run deploy/up.sh or set it in .env)');
const variant = { ...config, id: config.modelId };
const agent = await createAgent(config);

// ---------- Semaphore ----------
class Semaphore {
  constructor(max) {
    this.max = max;
    this.active = 0;
    this.queue = [];
  }
  acquire(timeoutMs) {
    let entry = null;
    const release = () => {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) {
        clearTimeout(next.timer);
        next.grant();
      }
    };
    const promise = new Promise((resolve, reject) => {
      const grant = () => {
        this.active += 1;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          release();
        });
      };
      if (this.active < this.max && this.queue.length === 0) return grant();
      entry = {
        grant, reject,
        timer: setTimeout(() => {
          const i = this.queue.indexOf(entry);
          if (i >= 0) this.queue.splice(i, 1);
          reject(Object.assign(new Error('server busy, try again later'), { code: 'QUEUE_TIMEOUT' }));
        }, timeoutMs),
      };
      this.queue.push(entry);
    });
    const remove = () => {
      const i = this.queue.indexOf(entry);
      if (i >= 0) {
        this.queue.splice(i, 1);
        clearTimeout(entry.timer);
      }
    };
    return { promise, cancel: () => entry && remove() };
  }
}

const semaphore = new Semaphore(config.slots);

// ---------- HTTP helpers ----------
function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key, X-Jina-API-Key, anthropic-version, anthropic-beta');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}

function sendJson(res, status, obj) {
  if (res.headersSent) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function sendError(res, format, status, message, opts = {}) {
  if (format === 'anthropic') {
    const type =
      status === 401 ? 'authentication_error' : status === 404 ? 'not_found_error' : status === 402 ? 'permission_error' : status === 429 ? 'rate_limit_error' : status >= 500 ? 'api_error' : 'invalid_request_error';
    sendJson(res, status, { type: 'error', error: { type, message }, message });
  } else {
    const type = status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : status >= 500 ? 'server_error' : 'invalid_request_error';
    sendJson(res, status, { error: { message, type, param: null, code: opts.code ?? null }, message });
  }
}

async function readBody(req) {
  const tooLarge = () => Object.assign(new Error('request body exceeds 10MB limit'), { status: 413 });
  if (Number(req.headers['content-length'] || 0) > MAX_BODY_BYTES) {
    req.resume();
    throw tooLarge();
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      req.destroy();
      throw tooLarge();
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function extractJinaKey(headers, format) {
  let key = '';
  if (format === 'anthropic') {
    const x = headers['x-api-key'];
    if (typeof x === 'string' && x.trim()) key = x.trim();
  } else {
    const auth = headers['authorization'];
    if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) key = auth.replace(/^Bearer\s+/i, '').trim();
  }
  if (!key) {
    const fallback = headers['x-jina-api-key'];
    if (typeof fallback === 'string' && fallback.trim()) key = fallback.trim();
  }
  return key;
}

function requestedModel(body) {
  const m = body?.model;
  if (typeof m !== 'string') return null;
  const trimmed = m.trim();
  if (!trimmed || trimmed === 'dipsearch') return null;
  return trimmed;
}

function usageOpenAI(u) {
  const promptTokens = u.input + u.cacheRead + u.cacheWrite;
  return { prompt_tokens: promptTokens, completion_tokens: u.output, total_tokens: promptTokens + u.output, prompt_tokens_details: { cached_tokens: u.cacheRead } };
}

function usageAnthropic(u) {
  return { input_tokens: u.input, output_tokens: u.output, cache_read_input_tokens: u.cacheRead, cache_creation_input_tokens: u.cacheWrite };
}

function statsOf(result) {
  const u = result.usage;
  return {
    duration_ms: result.durationMs,
    tool_calls: result.toolCalls,
    turns: result.turns,
    mcp_tool_ms: result.mcpToolMs,
    prompt_tokens: u.input + u.cacheRead + u.cacheWrite,
    completion_tokens: u.output,
    cached_tokens: u.cacheRead,
  };
}

const writeSseData = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
const writeSseEvent = (res, event, obj) => res.write(`event: ${event}\ndata: ${JSON.stringify(obj)}\n\n`);

function securityMessage(guard, fallback = 'request blocked by security policy') {
  if (!guard) return fallback;
  if (guard.status === 401) return 'Invalid Jina API key';
  if (guard.status === 402) return 'Insufficient token balance for security check';
  if (guard.status === 403) return 'Jina API key is not allowed to use security check';
  if (guard.status === 429) return 'Rate limit exceeded';
  if (guard.status === 503) return 'security check unavailable, request blocked';
  return guard.message || fallback;
}

function sanitizeStructured(value, opts) {
  if (value == null) return value;
  if (typeof value === 'string') return scrubInternal(value, opts);
  if (Array.isArray(value)) return value.map((v) => sanitizeStructured(v, opts));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitizeStructured(v, opts);
    return out;
  }
  return value;
}

const INTERNAL_TERMS = [
  /qwen4(?:[-_ ]?35b[-_ ]?a3b)?/gi,
  /llama[-_. ]?server/gi,
  /llama\.cpp/gi,
  /@earendil-works/gi,
  /\bPi SDK\b/gi,
  /Cloud Run/gi,
  /Artifact Registry/gi,
];

function securityStrategy(key) {
  return { secrets: [key, process.env.JINA_API_KEY, config.apiKey].filter(Boolean), extra: INTERNAL_TERMS };
}

function logRequest(record) {
  console.log(JSON.stringify({ log: 'dipsearch.request', at: new Date().toISOString(), ...record }));
}

async function guardInput({ guard, prepared, format, res }) {
  if (config.guardMode === 'off') return { ok: true, outcome: 'off' };
  const unavailable = { ok: false, status: 503, code: 'security_check_unavailable' };
  const verdict = await guard.checkInput({ text: prepared.promptText, systemText: prepared.system || '' }).catch(() => unavailable);
  const decision = inputGuardAction(verdict);
  if (decision.action === 'proceed') return { ok: true, outcome: decision.outcome, code: decision.code || null };
  const status = decision.status || (verdict?.blocked ? 400 : 503);
  sendError(res, format, status, securityMessage(verdict, 'request blocked by security policy'), { code: decision.code || 'security_policy_blocked' });
  return { ok: false, status, outcome: decision.outcome, code: decision.code || null };
}

// Only an explicit trigger refuses the answer; a decision-model failure keeps it, still scrubbed.
async function guardOutput({ guard, ans, fullPrompt }) {
  if (config.guardMode === 'off') return { blocked: false, answer: ans, outcome: 'off' };
  const unavailable = { ok: false, status: 503, code: 'security_check_unavailable' };
  const verdict = await guard.checkOutput({ response: ans, systemPrompt: fullPrompt }).catch(() => unavailable);
  const decision = outputGuardAction(verdict);
  if (decision.action === 'refuse') return { blocked: true, answer: REFUSAL_TEXT, outcome: decision.outcome, status: decision.status, code: decision.code };
  return { blocked: false, answer: ans, outcome: decision.outcome, status: decision.status || null, code: decision.code || null };
}

// ---------- Core run ----------
async function runVariant(args) {
  const guard = config.guardMode === 'off' ? null : createGuard({ key: args.key, url: config.jinaMcpUrl || undefined });
  try { return await runWithGuard(args, guard); } finally { await guard?.close(); }
}

async function runWithGuard({ format, body, key, res, prepared, requested, stream, reqStartedAt }, guard) {
  const reqId = crypto.randomBytes(8).toString('hex');
  const fullPrompt = composeSystemPrompt(SYSTEM_PROMPT_TEXT, prepared.system || null);
  const scrub = { ...securityStrategy(key), systemPrompt: fullPrompt };
  const clean = (text) => scrubInternal(text, scrub);

  const inputCheck = await guardInput({ guard, prepared, format, res });
  if (!inputCheck.ok) {
    logRequest({
      id: reqId, format, stream, status: inputCheck.status, outcome: 'input_guard',
      duration_ms: Date.now() - reqStartedAt, guard_in: inputCheck.outcome, guard_in_code: inputCheck.code || null,
    });
    return;
  }

  const queueStartedAt = Date.now();
  const slot = semaphore.acquire(config.queueTimeoutMs);
  let clientGone = false;
  const onClose = () => { clientGone = true; slot.cancel(); };
  res.on('close', onClose);
  let release;
  try {
    release = await slot.promise;
  } catch (e) {
    res.off('close', onClose);
    const timedOut = e.code === 'QUEUE_TIMEOUT';
    const status = timedOut ? 429 : 500;
    logRequest({
      id: reqId, format, stream, status, outcome: 'queue_error', code: timedOut ? 'queue_timeout' : (e.code || 'queue_error'),
      duration_ms: Date.now() - reqStartedAt, queue_ms: Date.now() - queueStartedAt, guard_in: inputCheck.outcome,
    });
    throw Object.assign(new Error(timedOut ? 'server busy: queue wait exceeded' : clean(e.message || String(e))), { status });
  }
  res.off('close', onClose);
  if (clientGone || res.destroyed) {
    release();
    logRequest({ id: reqId, format, stream, status: 499, outcome: 'client_closed_in_queue', duration_ms: Date.now() - reqStartedAt, queue_ms: Date.now() - queueStartedAt, guard_in: inputCheck.outcome });
    return;
  }
  const queueMs = Date.now() - queueStartedAt;

  const remainingMs = config.requestTimeoutMs - (Date.now() - reqStartedAt);
  if (remainingMs < 15000) {
    release();
    logRequest({ id: reqId, format, stream, status: 429, outcome: 'no_time_after_queue', duration_ms: Date.now() - reqStartedAt, queue_ms: queueMs, guard_in: inputCheck.outcome });
    throw Object.assign(new Error('server busy: insufficient time remaining before request timeout'), { status: 429 });
  }

  let finished = false;
  let aborted = false;
  let pi = null;
  const cleanup = () => { release?.(); release = null; };
  const onClientClose = () => {
    if (finished) return;
    aborted = true;
    pi?.abort();
  };
  res.on('close', onClientClose);

  const created = Math.floor(Date.now() / 1000);
  const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
  const messageId = `msg_${crypto.randomBytes(12).toString('hex')}`;
  const responseModel = requested ?? config.modelId;

  let anthropicBlockIndex = -1;
  let anthropicThinkingOpen = false;
  let anthropicTextOpen = false;
  const modernChunk = (delta, finish = null, extra = {}) =>
    writeSseData(res, { id: completionId, object: 'chat.completion.chunk', created, model: responseModel, choices: [{ index: 0, delta, finish_reason: finish }], ...extra });

  if (stream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (format === 'openai') {
      modernChunk({ role: 'assistant', content: '', reasoning_content: '' });
    } else {
      writeSseEvent(res, 'message_start', {
        type: 'message_start', message: { id: messageId, type: 'message', role: 'assistant', model: responseModel, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
      });
    }
  }

  const onTrace = (text, structured) => {
    if (!stream || aborted) return;
    const safeText = clean(String(text ?? ''));
    const safeStructured = structured ? sanitizeStructured(structured, scrub) : null;
    if (format === 'openai') {
      modernChunk({ content: '', reasoning_content: safeText }, null, safeStructured ? { dipsearch: safeStructured } : {});
    } else {
      if (!anthropicThinkingOpen && !anthropicTextOpen) {
        anthropicBlockIndex += 1;
        anthropicThinkingOpen = true;
        writeSseEvent(res, 'content_block_start', { type: 'content_block_start', index: anthropicBlockIndex, content_block: { type: 'thinking', thinking: '', signature: '' } });
      }
      if (anthropicThinkingOpen && safeText) writeSseEvent(res, 'content_block_delta', { type: 'content_block_delta', index: anthropicBlockIndex, delta: { type: 'thinking_delta', thinking: safeText } });
    }
  };

  let result;
  try {
    pi = agent.run({
      jinaKey: key, jinaMcpUrl: config.jinaMcpUrl, systemPromptText: SYSTEM_PROMPT_TEXT,
      callerSystemText: prepared.system || null, promptText: prepared.promptText,
      images: prepared.images, onTrace, timeoutMs: remainingMs, maxTurns: config.maxTurns,
    });
    result = await pi.promise;
  } catch (e) {
    const message = clean(e.message || String(e));
    finished = true;
    res.off('close', onClientClose);
    cleanup();
    logRequest({
      id: reqId, format, stream, status: e.status || 502, outcome: 'agent_error', code: e.code || 'agent_error',
      duration_ms: Date.now() - reqStartedAt, queue_ms: queueMs, guard_in: inputCheck.outcome, aborted,
    });
    if (!stream) throw Object.assign(new Error(message), { status: e.status || 502 });
    if (!res.destroyed) {
      if (format === 'openai') {
        writeSseData(res, { error: { message, type: 'server_error', param: null, code: null } });
        res.write('data: [DONE]\n\n');
      } else {
        writeSseEvent(res, 'error', { type: 'error', error: { type: 'api_error', message } });
      }
      res.end();
    }
    return;
  }

  finished = true;
  res.off('close', onClientClose);
  cleanup();

  const stats = statsOf(result);
  const finishReason = result.stopReason === 'length' ? 'length' : 'stop';
  const rawAnswer = result.finalText || '';
  const outputGuard = await guardOutput({ guard, ans: rawAnswer, fullPrompt });
  const blocked = outputGuard.blocked;
  const ans = blocked ? REFUSAL_TEXT : clean(outputGuard.answer ?? rawAnswer);
  const traceOut = blocked ? '' : clean(result.trace || '');
  const usage = usageOpenAI(result.usage);
  logRequest({
    id: reqId, format, stream, status: 200, outcome: 'ok',
    duration_ms: Date.now() - reqStartedAt, queue_ms: queueMs,
    model: responseModel, turns: result.turns, tool_calls: result.toolCalls, tool_counts: result.toolCounts || {},
    mcp_tool_ms: result.mcpToolMs, stop_reason: result.stopReason, finish_reason: finishReason,
    final_chars: rawAnswer.length, trace_chars: (result.trace || '').length,
    prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens, cached_tokens: stats.cached_tokens,
    wrap_up: Boolean(result.wrapUpTriggered), terminated_by_budget: Boolean(result.terminatedByBudget),
    synthesis_retry: Boolean(result.synthesisRetry), aborted: result.aborted,
    guard_in: inputCheck.outcome, guard_out: outputGuard.outcome, guard_out_code: outputGuard.code || null,
  });

  if (!stream) {
    const trace = blocked ? [] : result.traceEvents;
    if (format === 'openai') {
      sendJson(res, 200, {
        id: completionId, object: 'chat.completion', created, model: responseModel,
        choices: [{ index: 0, message: { role: 'assistant', content: ans, reasoning_content: traceOut }, finish_reason: finishReason }],
        usage, dipsearch: { trace, trace_text: traceOut, stats },
      });
    } else {
      const content = [];
      if (traceOut) content.push({ type: 'thinking', thinking: traceOut, signature: 'dipsearch' });
      content.push({ type: 'text', text: ans });
      sendJson(res, 200, {
        id: messageId, type: 'message', role: 'assistant', model: responseModel, content,
        stop_reason: finishReason === 'length' ? 'max_tokens' : 'end_turn', stop_sequence: null,
        usage: usageAnthropic(result.usage), dipsearch: { trace, stats },
      });
    }
    return;
  }

  if (res.destroyed) return;

  if (format === 'openai') {
    if (ans) modernChunk({ content: ans });
    const includeUsage = body.stream_options?.include_usage === true;
    const finalExtra = { dipsearch: { type: 'final', stats } };
    if (!includeUsage) finalExtra.usage = usage;
    modernChunk({}, finishReason, finalExtra);
    if (includeUsage) {
      writeSseData(res, { id: completionId, object: 'chat.completion.chunk', created, model: responseModel, choices: [], usage });
    }
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  if (anthropicThinkingOpen) {
    writeSseEvent(res, 'content_block_delta', { type: 'content_block_delta', index: anthropicBlockIndex, delta: { type: 'signature_delta', signature: 'dipsearch' } });
    writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: anthropicBlockIndex });
    anthropicThinkingOpen = false;
  }
  anthropicBlockIndex += 1;
  anthropicTextOpen = true;
  writeSseEvent(res, 'content_block_start', { type: 'content_block_start', index: anthropicBlockIndex, content_block: { type: 'text', text: '' } });
  if (ans) {
    writeSseEvent(res, 'content_block_delta', { type: 'content_block_delta', index: anthropicBlockIndex, delta: { type: 'text_delta', text: ans } });
  }
  writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: anthropicBlockIndex });
  writeSseEvent(res, 'message_delta', {
    type: 'message_delta', delta: { stop_reason: finishReason === 'length' ? 'max_tokens' : 'end_turn', stop_sequence: null },
    usage: usageAnthropic(result.usage),
  });
  writeSseEvent(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

// ---------- Route handlers ----------
async function handleCompletion(req, res, format) {
  const reqStartedAt = Date.now();
  const key = extractJinaKey(req.headers, format);
  if (!key) {
    const msg = format === 'anthropic'
      ? 'missing Jina API key: send x-api-key or X-Jina-API-Key'
      : 'missing Jina API key: send Authorization: Bearer <key> or X-Jina-API-Key';
    sendError(res, format, 401, msg, { code: 'missing_api_key' });
    return;
  }
  let raw;
  try {
    raw = await readBody(req);
  } catch (e) {
    sendError(res, format, e.status || 400, e.message);
    return;
  }
  let body;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    sendError(res, format, 400, 'body must be valid JSON');
    return;
  }
  if (!body || typeof body !== 'object') {
    sendError(res, format, 400, 'body must be a JSON object');
    return;
  }
  const requested = requestedModel(body);
  let prepared;
  try {
    prepared = await preparePrompt(body, { variant });
  } catch (e) {
    sendError(res, format, e.status || 400, e.message);
    return;
  }
  const stream = body.stream === true;
  try {
    await runVariant({ format, body, key, res, prepared, requested, stream, reqStartedAt });
  } catch (e) {
    sendError(res, format, e.status || 500, scrubInternal(e.message || String(e), securityStrategy(key)), { code: e.code || null });
  }
}

function modelInfo() {
  return {
    id: config.modelId, object: 'model', owned_by: 'dipsearch', label: config.label,
    context_window: config.contextWindow, vision: config.vision, slots: config.slots, aa_v5: config.aa_v5,
  };
}

const handleModels = (res) => sendJson(res, 200, { object: 'list', data: [modelInfo()] });
const handleModelDetail = (res) => sendJson(res, 200, modelInfo());
const handleHealth = (res) => sendJson(res, 200, { status: 'ok' });

// ---------- Server ----------
const server = http.createServer(async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (req.method === 'GET' && p === '/health') return handleHealth(res);
    if (req.method === 'GET' && p === '/ping') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('pone');
      return;
    }
    if (req.method === 'GET' && p === '/v1/models') return handleModels(res);
    if (req.method === 'GET' && p.startsWith('/v1/models/')) return handleModelDetail(res);
    if (req.method === 'POST' && p === '/v1/chat/completions') return await handleCompletion(req, res, 'openai');
    if (req.method === 'POST' && p === '/v1/messages') return await handleCompletion(req, res, 'anthropic');
    sendError(res, p.startsWith('/v1/messages') ? 'anthropic' : 'openai', 404, `not found: ${req.method} ${p}`);
  } catch (e) {
    if (!res.headersSent) {
      sendError(res, p.startsWith('/v1/messages') ? 'anthropic' : 'openai', e?.status || 500, e?.message || String(e));
    } else {
      try { res.end(); } catch {}
    }
  }
});

server.listen(config.port, config.host, () => {
  console.log(`dipsearch listening on http://${config.host}:${config.port} model: ${config.modelId} localTools=${config.localTools}`);
});
