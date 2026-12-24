// dipsearch server: Node 22 plain ESM, no web framework.
// Routes: POST /v1/chat/completions, POST /v1/messages, GET /v1/models, GET /health, GET /.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig, REPO_ROOT } from './config.mjs';
import { materializeAgentDir } from './agentdir.mjs';
import { preparePrompt } from './prompt.mjs';
import { startPiRequest } from './rpc.mjs';

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const QUEUE_TIMEOUT_MS = 60000;
const SYSTEM_PROMPT_PATH = path.join(REPO_ROOT, 'prompts', 'system.md');
const SYSTEM_PROMPT_TEXT = fs.readFileSync(SYSTEM_PROMPT_PATH, 'utf8');
const WEB_INDEX_PATH = path.join(REPO_ROOT, 'web', 'index.html');
const RUNTIME_DIR = process.env.DIPSEARCH_RUNTIME_DIR || path.join(REPO_ROOT, 'runtime');
const ALLOW_DEFAULT_KEY = process.env.DIPSEARCH_ALLOW_DEFAULT_KEY === '1';

const config = loadConfig();

// ---------- Semaphore (per variant, slots from config) ----------
class Semaphore {
  constructor(max) {
    this.max = max;
    this.active = 0;
    this.queue = [];
  }
  get busy() {
    return this.active;
  }
  get queued() {
    return this.queue.length;
  }
  acquire(timeoutMs) {
    let entry = null;
    const makeRelease = () => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.active -= 1;
        const next = this.queue.shift();
        if (next) {
          clearTimeout(next.timer);
          next.grant();
        }
      };
    };
    const promise = new Promise((resolve, reject) => {
      const grant = () => {
        this.active += 1;
        resolve(makeRelease());
      };
      if (this.active < this.max && this.queue.length === 0) {
        grant();
        return;
      }
      entry = {
        grant,
        reject,
        timer: setTimeout(() => {
          const i = this.queue.indexOf(entry);
          if (i >= 0) this.queue.splice(i, 1);
          reject(Object.assign(new Error('server busy, try again later'), { code: 'QUEUE_TIMEOUT' }));
        }, timeoutMs),
      };
      this.queue.push(entry);
    });
    return {
      promise,
      cancel: () => {
        if (!entry) return;
        const i = this.queue.indexOf(entry);
        if (i >= 0) {
          this.queue.splice(i, 1);
          clearTimeout(entry.timer);
        }
      },
    };
  }
}

const semaphores = new Map();
for (const v of Object.values(config.variants)) {
  semaphores.set(v.id, new Semaphore(v.slots));
}

// ---------- HTTP helpers ----------
function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, x-api-key, X-Jina-API-Key, X-Dipsearch-Image-Max-Edge, anthropic-version, anthropic-beta',
  );
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}

function sendJson(res, status, obj) {
  if (res.headersSent) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function openaiError(res, status, message, type = 'invalid_request_error', code = null) {
  sendJson(res, status, { error: { message, type, param: null, code } });
}

function anthropicError(res, status, message, type = 'invalid_request_error') {
  sendJson(res, status, { type: 'error', error: { type, message } });
}

function sendError(res, format, status, message, opts = {}) {
  if (format === 'anthropic') {
    const type =
      status === 401 ? 'authentication_error' : status === 404 ? 'not_found_error' : status === 429 ? 'rate_limit_error' : status >= 500 ? 'api_error' : 'invalid_request_error';
    anthropicError(res, status, message, type);
  } else {
    const type = status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : status >= 500 ? 'server_error' : 'invalid_request_error';
    openaiError(res, status, message, type, opts.code ?? null);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_BODY_BYTES) {
      reject(Object.assign(new Error('request body exceeds 10MB limit'), { status: 413 }));
      req.resume();
      return;
    }
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body exceeds 10MB limit'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', (e) => reject(e));
  });
}

function redactor(secrets) {
  const list = secrets.filter((s) => typeof s === 'string' && s.length >= 4);
  return (input) => {
    let s = String(input ?? '');
    for (const sec of list) {
      if (s.includes(sec)) s = s.split(sec).join('[REDACTED]');
    }
    return s;
  };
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
  if (!key && ALLOW_DEFAULT_KEY && process.env.JINA_API_KEY) key = process.env.JINA_API_KEY;
  return key;
}

function parseImageMaxEdge(headers) {
  const raw = headers['x-dipsearch-image-max-edge'];
  if (raw == null || raw === '') return null;
  const s = Array.isArray(raw) ? raw[0] : String(raw);
  if (!/^\d+$/.test(s.trim())) return NaN;
  const n = Number(s.trim());
  if (n < 256 || n > 2048) return NaN;
  return n;
}

function resolveVariant(model) {
  if (typeof model !== 'string' || !model) return null;
  const id = model.startsWith('dipsearch/') ? model.slice('dipsearch/'.length) : model;
  return config.variants[id] || null;
}

function usageOpenAI(u) {
  const promptTokens = u.input + u.cacheRead + u.cacheWrite;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: u.output,
    total_tokens: promptTokens + u.output,
    prompt_tokens_details: { cached_tokens: u.cacheRead },
  };
}

function usageAnthropic(u) {
  return {
    input_tokens: u.input,
    output_tokens: u.output,
    cache_read_input_tokens: u.cacheRead,
    cache_creation_input_tokens: u.cacheWrite,
  };
}

function statsOf(result) {
  return {
    duration_ms: result.durationMs,
    tool_calls: result.toolCalls,
    prompt_tokens: result.usage.input + result.usage.cacheRead + result.usage.cacheWrite,
    completion_tokens: result.usage.output,
    cached_tokens: result.usage.cacheRead,
  };
}

function chunkString(text, size = 200) {
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

function writeSseData(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function writeSseEvent(res, event, obj) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(obj)}\n\n`);
}

// ---------- Core run ----------
async function runVariant({ format, variant, body, headers, key, res, stream }) {
  const redact = redactor([key, config.apiKey, process.env.JINA_API_KEY]);
  const imageMaxEdge = parseImageMaxEdge(headers);
  if (Number.isNaN(imageMaxEdge)) {
    throw Object.assign(new Error('X-Dipsearch-Image-Max-Edge must be an integer between 256 and 2048'), { status: 400 });
  }
  let prepared;
  try {
    prepared = await preparePrompt(body, { format, variant });
  } catch (e) {
    throw Object.assign(e, { status: e.status || 400 });
  }

  const sem = semaphores.get(variant.id);
  const slot = sem.acquire(QUEUE_TIMEOUT_MS);
  let clientGone = false;
  const onClose = () => {
    clientGone = true;
    slot.cancel();
  };
  res.on('close', onClose);
  let release;
  try {
    release = await slot.promise;
  } catch (e) {
    res.off('close', onClose);
    throw Object.assign(new Error(e.code === 'QUEUE_TIMEOUT' ? 'server busy: queue wait exceeded 60s' : redact(e.message)), {
      status: e.code === 'QUEUE_TIMEOUT' ? 429 : 500,
    });
  }
  res.off('close', onClose);
  if (clientGone || res.destroyed) {
    release();
    return;
  }

  const reqDir = path.join(RUNTIME_DIR, 'requests', `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  const { cwd, agentDir, appendSystemPath } = materializeAgentDir(reqDir, {
    config,
    variantId: variant.id,
    imageMaxEdge: imageMaxEdge || null,
    callerSystemText: prepared.system || null,
  });

  const childEnv = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    DIPSEARCH_BACKEND_KEY: config.apiKey || '',
    JINA_API_KEY: key,
  };

  let finished = false;
  let aborted = false;
  let pi = null;
  const cleanup = () => {
    release?.();
    release = null;
    try {
      fs.rmSync(reqDir, { recursive: true, force: true });
    } catch {}
  };

  const onClientClose = () => {
    if (finished) return;
    aborted = true;
    pi?.abort('client');
  };
  res.on('close', onClientClose);

  const startedCreated = Math.floor(Date.now() / 1000);
  const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
  const messageId = `msg_${crypto.randomBytes(12).toString('hex')}`;

  // Streaming state
  let anthropicBlockIndex = -1;
  let anthropicThinkingOpen = false;
  let anthropicTextOpen = false;

  const openAiInitial = {
    id: completionId,
    object: 'chat.completion.chunk',
    created: startedCreated,
    model: variant.id,
    choices: [{ index: 0, delta: { role: 'assistant', content: '', reasoning_content: '' }, finish_reason: null }],
  };

  if (stream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (format === 'openai') {
      writeSseData(res, openAiInitial);
    } else {
      writeSseEvent(res, 'message_start', {
        type: 'message_start',
        message: {
          id: messageId,
          type: 'message',
          role: 'assistant',
          model: variant.id,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      });
    }
  }

  const onTrace = (text, structured) => {
    if (!stream || aborted) return;
    if (format === 'openai') {
      const delta = { reasoning_content: text };
      const chunk = {
        id: completionId,
        object: 'chat.completion.chunk',
        created: startedCreated,
        model: variant.id,
        choices: [{ index: 0, delta, finish_reason: null }],
      };
      if (structured) chunk.dipsearch = structured;
      writeSseData(res, chunk);
    } else {
      if (!anthropicThinkingOpen && !anthropicTextOpen) {
        anthropicBlockIndex += 1;
        anthropicThinkingOpen = true;
        writeSseEvent(res, 'content_block_start', {
          type: 'content_block_start',
          index: anthropicBlockIndex,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        });
      }
      if (anthropicThinkingOpen && text) {
        writeSseEvent(res, 'content_block_delta', {
          type: 'content_block_delta',
          index: anthropicBlockIndex,
          delta: { type: 'thinking_delta', thinking: text },
        });
      }
    }
  };

  let result;
  try {
    pi = startPiRequest({
      piBin: config.piBin,
      variantId: variant.id,
      cwd,
      env: childEnv,
      systemPromptText: SYSTEM_PROMPT_TEXT,
      appendSystemPath,
      promptText: prepared.promptText,
      images: prepared.images,
      onTrace,
    });
    result = await pi.promise;
  } catch (e) {
    const message = redact(e.message || String(e));
    finished = true;
    res.off('close', onClientClose);
    cleanup();
    if (!stream) {
      throw Object.assign(new Error(message), { status: 502 });
    }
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
  const ans = result.finalText || '';
  const usage = usageOpenAI(result.usage);

  if (!stream) {
    if (format === 'openai') {
      sendJson(res, 200, {
        id: completionId,
        object: 'chat.completion',
        created: startedCreated,
        model: variant.id,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: ans, reasoning_content: result.trace },
            finish_reason: finishReason,
          },
        ],
        usage,
        dipsearch: { trace: result.traceEvents, trace_text: result.trace, stats },
      });
    } else {
      const content = [];
      if (result.trace) content.push({ type: 'thinking', thinking: result.trace, signature: 'dipsearch' });
      content.push({ type: 'text', text: ans });
      sendJson(res, 200, {
        id: messageId,
        type: 'message',
        role: 'assistant',
        model: variant.id,
        content,
        stop_reason: finishReason === 'length' ? 'max_tokens' : 'end_turn',
        stop_sequence: null,
        usage: usageAnthropic(result.usage),
        dipsearch: { trace: result.traceEvents, stats },
      });
    }
    return;
  }

  if (res.destroyed) return;

  if (format === 'openai') {
    for (const piece of chunkString(ans, 200)) {
      writeSseData(res, {
        id: completionId,
        object: 'chat.completion.chunk',
        created: startedCreated,
        model: variant.id,
        choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
      });
    }
    const includeUsage = body.stream_options?.include_usage === true;
    const finalChunk = {
      id: completionId,
      object: 'chat.completion.chunk',
      created: startedCreated,
      model: variant.id,
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      dipsearch: { type: 'final', stats },
    };
    if (!includeUsage) finalChunk.usage = usage;
    writeSseData(res, finalChunk);
    if (includeUsage) {
      writeSseData(res, {
        id: completionId,
        object: 'chat.completion.chunk',
        created: startedCreated,
        model: variant.id,
        choices: [],
        usage,
      });
    }
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  // Anthropic streaming: close thinking block, then text block, then message_delta / message_stop.
  if (anthropicThinkingOpen) {
    writeSseEvent(res, 'content_block_delta', {
      type: 'content_block_delta',
      index: anthropicBlockIndex,
      delta: { type: 'signature_delta', signature: 'dipsearch' },
    });
    writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: anthropicBlockIndex });
    anthropicThinkingOpen = false;
  }
  anthropicBlockIndex += 1;
  anthropicTextOpen = true;
  writeSseEvent(res, 'content_block_start', {
    type: 'content_block_start',
    index: anthropicBlockIndex,
    content_block: { type: 'text', text: '' },
  });
  for (const piece of chunkString(ans, 200)) {
    writeSseEvent(res, 'content_block_delta', {
      type: 'content_block_delta',
      index: anthropicBlockIndex,
      delta: { type: 'text_delta', text: piece },
    });
  }
  writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: anthropicBlockIndex });
  writeSseEvent(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: finishReason === 'length' ? 'max_tokens' : 'end_turn', stop_sequence: null },
    usage: usageAnthropic(result.usage),
  });
  writeSseEvent(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

// ---------- Route handlers ----------
async function handleCompletion(req, res, format) {
  const key = extractJinaKey(req.headers, format);
  if (!key) {
    const msg =
      format === 'anthropic'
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

  const variant = resolveVariant(body.model);
  if (!variant) {
    sendError(res, format, 404, `unknown model: ${body.model ?? '(missing)'}`, { code: 'model_not_found' });
    return;
  }

  const stream = body.stream === true;
  try {
    await runVariant({ format, variant, body, headers: req.headers, key, res, stream });
  } catch (e) {
    const message = redactor([key, config.apiKey])(e.message || String(e));
    sendError(res, format, e.status || 500, message);
  }
}

function handleModels(res) {
  const data = Object.values(config.variants).map((v) => ({
    id: v.id,
    object: 'model',
    created: 0,
    owned_by: 'dipsearch',
    label: v.label,
    context_window: v.contextWindow,
    vision: v.vision,
    slots: v.slots,
    aa_v5: v.aa_v5,
  }));
  sendJson(res, 200, { object: 'list', data });
}

function handleHealth(res) {
  const variants = {};
  for (const v of Object.values(config.variants)) {
    const s = semaphores.get(v.id);
    variants[v.id] = { slots: v.slots, busy: s.busy, queued: s.queued, vision: v.vision, aa_v5: v.aa_v5 };
  }
  sendJson(res, 200, { status: 'ok', service: 'dipsearch', variants });
}

function handleIndex(res) {
  if (!fs.existsSync(WEB_INDEX_PATH)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('web/index.html not found');
    return;
  }
  const html = fs.readFileSync(WEB_INDEX_PATH);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': html.length });
  res.end(html);
}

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
    if (req.method === 'GET' && p === '/v1/models') return handleModels(res);
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return handleIndex(res);
    if (req.method === 'POST' && p === '/v1/chat/completions') return await handleCompletion(req, res, 'openai');
    if (req.method === 'POST' && p === '/v1/messages') return await handleCompletion(req, res, 'anthropic');
    sendError(res, p.startsWith('/v1/messages') ? 'anthropic' : 'openai', 404, `not found: ${req.method} ${p}`);
  } catch (e) {
    const message = e?.message || String(e);
    if (!res.headersSent) {
      sendError(res, p.startsWith('/v1/messages') ? 'anthropic' : 'openai', e?.status || 500, message);
    } else {
      try { res.end(); } catch {}
    }
  }
});

server.listen(config.port, config.host, () => {
  const ids = Object.keys(config.variants).join(', ') || '(none)';
  console.log(`dipsearch listening on http://${config.host}:${config.port} variants: ${ids}`);
});
