// dipsearch server: Node 22 plain ESM, no web framework.
// Routes: POST /v1/chat/completions, POST /v1/messages, GET /v1/models, GET /v1/models/:id,
// GET /health, GET /ping, GET / (local dev UI only).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig, REPO_ROOT } from './config.mjs';
import { composeSystemPrompt, createAgent } from './agent.mjs';
import { preparePrompt } from './prompt.mjs';
import { checkInput, checkOutput, REFUSAL_TEXT, scrubInternal } from './security.mjs';

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const SYSTEM_PROMPT_PATH = path.join(REPO_ROOT, 'prompts', 'system.md');
const SYSTEM_PROMPT_TEXT = fs.readFileSync(SYSTEM_PROMPT_PATH, 'utf8');
const WEB_INDEX_PATH = path.join(REPO_ROOT, 'web', 'index.html');
const ALLOW_DEFAULT_KEY = process.env.DIPSEARCH_ALLOW_DEFAULT_KEY === '1';
const PUBLIC_MODELS = ['jina-deepsearch-v1', 'jina-deepsearch-v2'];
const SEARCH_TOOL = /^(search_web|search_arxiv|search_ssrn|search_jina_blog|search_images)$/;
const READ_TOOL = /^(read_url|capture_screenshot_url|extract_pdf|guess_datetime_url)$/;

const config = loadConfig();
if (!config.baseUrl) throw new Error('DIPSEARCH_BASE_URL is required (run deploy/up.sh or set it in .env)');
const agent = await createAgent(config);

// ---------- Semaphore ----------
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

const semaphore = new Semaphore(config.slots);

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
  sendJson(res, status, { error: { message, type, param: null, code }, message });
}

function anthropicError(res, status, message, type = 'invalid_request_error') {
  sendJson(res, status, { type: 'error', error: { type, message }, message });
}

function sendError(res, format, status, message, opts = {}) {
  if (format === 'anthropic') {
    const type =
      status === 401 ? 'authentication_error' : status === 404 ? 'not_found_error' : status === 402 ? 'permission_error' : status === 429 ? 'rate_limit_error' : status >= 500 ? 'api_error' : 'invalid_request_error';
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

function requestedModel(body) {
  const m = body?.model;
  if (m == null || m === '' || m === 'dipsearch') return null;
  return typeof m === 'string' ? m : '';
}

function isCompatModel(requested) {
  if (config.compat) {
    if (requested == null) return true;
    return PUBLIC_MODELS.includes(requested) || requested.startsWith('jina-deepsearch-');
  }
  return requested != null && requested.startsWith('jina-deepsearch-');
}

function resolveVariant(model) {
  if (model == null || model === '' || model === 'dipsearch') return config;
  if (typeof model !== 'string') return null;
  if (PUBLIC_MODELS.includes(model) || model.startsWith('jina-deepsearch-')) return config;
  const id = model.startsWith('dipsearch/') ? model.slice('dipsearch/'.length) : model;
  if (id === config.modelId || id === config.modelName) return config;
  return null;
}

function echoModelFor(requested) {
  if (requested == null) return config.compat ? 'jina-deepsearch-v2' : config.modelId;
  if (PUBLIC_MODELS.includes(requested) || requested.startsWith('jina-deepsearch-')) return requested;
  if (requested.startsWith('dipsearch/')) return requested.slice('dipsearch/'.length);
  return requested;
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

function securityMessage(guard, fallback = 'request blocked by security policy') {
  if (!guard) return fallback;
  if (guard.status === 401) return 'Invalid Jina API key';
  if (guard.status === 402) return 'Insufficient token balance for security check';
  if (guard.status === 403) return 'Jina API key is not allowed to use security check';
  if (guard.status === 429) return 'Rate limit exceeded';
  if (guard.status === 503) return 'security check unavailable, request blocked';
  if (guard.blocked) return guard.message || fallback;
  return guard.message || fallback;
}

function sanitizeStructured(value, secrets, systemPrompt) {
  if (value == null) return value;
  if (typeof value === 'string') return scrubInternal(value, { secrets, systemPrompt });
  if (Array.isArray(value)) return value.map((v) => sanitizeStructured(v, secrets, systemPrompt));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitizeStructured(v, secrets, systemPrompt);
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

function securityStrategy() {
  return {
    secrets: [process.env.JINA_API_KEY, config.apiKey].filter(Boolean),
    extra: INTERNAL_TERMS,
  };
}

function queryText(value) {
  if (Array.isArray(value)) return value.map((v) => String(v)).join(' ');
  if (value == null) return '';
  return String(value);
}

async function guardInput({ key, prepared, fullPrompt, format, res }) {
  if (config.guardMode === 'off') return true;
  let guard;
  try {
    guard = await checkInput({
      key,
      text: prepared.promptText,
      systemText: prepared.system || '',
      requestId: crypto.randomUUID(),
    });
  } catch (e) {
    guard = { ok: false, status: 503, code: 'security_check_unavailable' };
  }
  if (guard && guard.ok) return true;
  const status = guard?.status || (guard?.blocked ? 400 : 503);
  const message = securityMessage(guard, 'request blocked by security policy');
  sendError(res, format, status, message, { code: guard?.code || 'security_policy_blocked' });
  return false;
}

async function guardOutput({ key, prepared, ans, fullPrompt }) {
  if (config.guardMode === 'off') return { blocked: false, unavailable: false, answer: ans };
  let guard;
  try {
    guard = await checkOutput({
      key,
      request: prepared.promptText,
      response: ans,
      systemPrompt: fullPrompt,
      requestId: crypto.randomUUID(),
    });
  } catch (e) {
    guard = { ok: false, status: 503, code: 'security_check_unavailable' };
  }
  if (guard && guard.ok) return { blocked: false, unavailable: false, answer: ans };
  return {
    blocked: Boolean(guard?.blocked),
    unavailable: !guard?.blocked,
    status: guard?.status || (guard?.blocked ? 400 : 503),
    code: guard?.code || 'security_policy_blocked',
    message: securityMessage(guard),
    answer: REFUSAL_TEXT,
  };
}

// ---------- Core run ----------
async function runVariant({ format, variant, body, headers, key, res, prepared, requested, stream }) {
  const redact = redactor([key, config.apiKey, process.env.JINA_API_KEY]);
  const imageMaxEdge = parseImageMaxEdge(headers);
  if (Number.isNaN(imageMaxEdge)) {
    throw Object.assign(new Error('X-Dipsearch-Image-Max-Edge must be an integer between 256 and 2048'), { status: 400 });
  }
  const fullPrompt = composeSystemPrompt(SYSTEM_PROMPT_TEXT, prepared.system || null);
  const clean = (text) => scrubInternal(text, { ...securityStrategy(), systemPrompt: fullPrompt });

  if (!(await guardInput({ key, prepared, fullPrompt, format, res }))) return;

  const slot = semaphore.acquire(config.queueTimeoutMs);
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
    throw Object.assign(new Error(e.code === 'QUEUE_TIMEOUT' ? 'server busy: queue wait exceeded' : redact(e.message)), {
      status: e.code === 'QUEUE_TIMEOUT' ? 429 : 500,
    });
  }
  res.off('close', onClose);
  if (clientGone || res.destroyed) {
    release();
    return;
  }

  let finished = false;
  let aborted = false;
  let pi = null;
  const cleanup = () => {
    release?.();
    release = null;
  };
  const onClientClose = () => {
    if (finished) return;
    aborted = true;
    pi?.abort();
  };
  res.on('close', onClientClose);

  const startedCreated = Math.floor(Date.now() / 1000);
  const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
  const messageId = `msg_${crypto.randomBytes(12).toString('hex')}`;
  const legacy = format === 'openai' && isCompatModel(requested);
  const legacyId = String(Date.now());
  const legacyFingerprint = `fp_${crypto.randomBytes(8).toString('hex')}`;
  const responseModel = echoModelFor(requested);

  let anthropicBlockIndex = -1;
  let anthropicThinkingOpen = false;
  let anthropicTextOpen = false;
  const visitedURLs = [];
  const readURLs = [];
  const seenUrls = new Set();
  const addUrl = (u) => {
    if (typeof u !== 'string' || !/^https?:\/\//i.test(u)) return;
    if (seenUrls.has(u)) return;
    seenUrls.add(u);
    visitedURLs.push(u);
    readURLs.push(u);
  };

  const openAiInitial = {
    id: completionId,
    object: 'chat.completion.chunk',
    created: startedCreated,
    model: responseModel,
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
      if (legacy) {
        writeSseData(res, {
          id: legacyId,
          object: 'chat.completion.chunk',
          created: startedCreated,
          model: responseModel,
          system_fingerprint: legacyFingerprint,
          choices: [{ index: 0, delta: { role: 'assistant', content: ' thinking', type: 'think' }, logprobs: null, finish_reason: null }],
        });
      } else {
        writeSseData(res, openAiInitial);
      }
    } else {
      writeSseEvent(res, 'message_start', {
        type: 'message_start',
        message: {
          id: messageId,
          type: 'message',
          role: 'assistant',
          model: responseModel,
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
    const safeText = clean(String(text ?? ''));
    const safeStructured = structured ? sanitizeStructured(structured, securityStrategy(), fullPrompt) : null;
    if (safeStructured?.type === 'tool_start' && safeStructured.args) {
      if (READ_TOOL.test(safeStructured.name || '') && safeStructured.args.url) addUrl(safeStructured.args.url);
    }
    if (format === 'openai') {
      if (legacy) {
        const delta = { content: safeText, type: 'think' };
        if (safeStructured?.type === 'tool_start' && SEARCH_TOOL.test(safeStructured.name || '') && safeStructured.args?.query) {
          delta.query = queryText(safeStructured.args.query);
        }
        if (safeStructured?.type === 'tool_start' && READ_TOOL.test(safeStructured.name || '') && safeStructured.args?.url) {
          delta.url = safeStructured.args.url;
        }
        writeSseData(res, {
          id: legacyId,
          object: 'chat.completion.chunk',
          created: startedCreated,
          model: responseModel,
          system_fingerprint: legacyFingerprint,
          choices: [{ index: 0, delta, logprobs: null, finish_reason: null }],
        });
      } else {
        const delta = { content: '', reasoning_content: safeText };
        const chunk = {
          id: completionId,
          object: 'chat.completion.chunk',
          created: startedCreated,
          model: responseModel,
          choices: [{ index: 0, delta, finish_reason: null }],
        };
        if (safeStructured) chunk.dipsearch = safeStructured;
        writeSseData(res, chunk);
      }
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
      if (anthropicThinkingOpen && safeText) {
        writeSseEvent(res, 'content_block_delta', {
          type: 'content_block_delta',
          index: anthropicBlockIndex,
          delta: { type: 'thinking_delta', thinking: safeText },
        });
      }
    }
  };

  let result;
  try {
    pi = agent.run({
      jinaKey: key,
      jinaMcpUrl: config.jinaMcpUrl,
      imageMaxEdge: imageMaxEdge || null,
      systemPromptText: SYSTEM_PROMPT_TEXT,
      callerSystemText: prepared.system || null,
      promptText: prepared.promptText,
      images: prepared.images,
      onTrace,
    });
    result = await pi.promise;
  } catch (e) {
    const message = clean(redact(e.message || String(e)));
    finished = true;
    res.off('close', onClientClose);
    cleanup();
    if (!stream) {
      throw Object.assign(new Error(message), { status: 502 });
    }
    if (!res.destroyed) {
      if (format === 'openai') {
        if (legacy) {
          writeSseData(res, {
            id: legacyId,
            object: 'chat.completion.chunk',
            created: startedCreated,
            model: responseModel,
            system_fingerprint: legacyFingerprint,
            choices: [{ index: 0, delta: { content: `Error: ${message}`, type: 'text' }, logprobs: null, finish_reason: 'stop' }],
          });
        } else {
          writeSseData(res, { error: { message, type: 'server_error', param: null, code: null } });
          res.write('data: [DONE]\n\n');
        }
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
  const outputGuard = await guardOutput({ key, prepared, ans: rawAnswer, fullPrompt });
  if (outputGuard.unavailable && !stream) {
    throw Object.assign(new Error('security check unavailable, request blocked'), {
      status: outputGuard.status || 503,
      code: outputGuard.code || 'security_check_unavailable',
    });
  }
  const ans = outputGuard.blocked || outputGuard.unavailable ? REFUSAL_TEXT : scrubInternal(rawAnswer, securityStrategy());
  const traceOut =
    outputGuard.blocked || outputGuard.unavailable ? '' : scrubInternal(result.trace || '', { ...securityStrategy(), systemPrompt: fullPrompt });
  const usage = usageOpenAI(result.usage);

  if (!stream) {
    if (format === 'openai') {
      if (legacy) {
        sendJson(res, 200, {
          id: legacyId,
          object: 'chat.completion',
          created: startedCreated,
          model: responseModel,
          system_fingerprint: legacyFingerprint,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: ans, type: 'text', annotations: [] },
              logprobs: null,
              finish_reason: finishReason,
            },
          ],
          usage,
          visitedURLs,
          readURLs,
          numURLs: visitedURLs.length,
        });
      } else {
        sendJson(res, 200, {
          id: completionId,
          object: 'chat.completion',
          created: startedCreated,
          model: responseModel,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: ans, reasoning_content: traceOut },
              finish_reason: finishReason,
            },
          ],
          usage,
          dipsearch: { trace: outputGuard.blocked || outputGuard.unavailable ? [] : result.traceEvents, trace_text: traceOut, stats },
        });
      }
    } else {
      const content = [];
      if (traceOut) content.push({ type: 'thinking', thinking: traceOut, signature: 'dipsearch' });
      content.push({ type: 'text', text: ans });
      sendJson(res, 200, {
        id: messageId,
        type: 'message',
        role: 'assistant',
        model: responseModel,
        content,
        stop_reason: finishReason === 'length' ? 'max_tokens' : 'end_turn',
        stop_sequence: null,
        usage: usageAnthropic(result.usage),
        dipsearch: { trace: outputGuard.blocked || outputGuard.unavailable ? [] : result.traceEvents, stats },
      });
    }
    return;
  }

  if (res.destroyed) return;

  if (format === 'openai') {
    if (legacy) {
      writeSseData(res, {
        id: legacyId,
        object: 'chat.completion.chunk',
        created: startedCreated,
        model: responseModel,
        system_fingerprint: legacyFingerprint,
        choices: [{ index: 0, delta: { content: ans, type: 'text' }, logprobs: null, finish_reason: finishReason }],
        usage,
        visitedURLs,
        readURLs,
        numURLs: visitedURLs.length,
        annotations: [],
      });
      res.end();
      return;
    }
    for (const piece of chunkString(ans, 200)) {
      writeSseData(res, {
        id: completionId,
        object: 'chat.completion.chunk',
        created: startedCreated,
        model: responseModel,
        choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
      });
    }
    const includeUsage = body.stream_options?.include_usage === true;
    const finalChunk = {
      id: completionId,
      object: 'chat.completion.chunk',
      created: startedCreated,
      model: responseModel,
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
        model: responseModel,
        choices: [],
        usage,
      });
    }
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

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

  const requested = requestedModel(body);
  if (requested === '') {
    sendError(res, format, 400, 'model must be a string', { code: 'invalid_model' });
    return;
  }
  const variant = resolveVariant(requested);
  if (!variant) {
    sendError(res, format, 404, `unknown model: ${body.model ?? '(missing)'}`, { code: 'model_not_found' });
    return;
  }

  let prepared;
  try {
    prepared = await preparePrompt(body, { format, variant });
  } catch (e) {
    sendError(res, format, e.status || 400, e.message);
    return;
  }

  const stream = body.stream === true;
  try {
    await runVariant({ format, variant, body, headers: req.headers, key, res, prepared, requested, stream });
  } catch (e) {
    const message = redactor([key, config.apiKey])(e.message || String(e));
    sendError(res, format, e.status || 500, message, { code: e.code || null });
  }
}

const PUBLIC_MODEL_META = {
  'jina-deepsearch-v1': { created: 1686935002 },
  'jina-deepsearch-v2': { created: 1717987200 },
};

function publicModelObject(id) {
  return {
    id,
    object: 'model',
    created: PUBLIC_MODEL_META[id]?.created ?? 0,
    owned_by: 'jina-ai',
  };
}

function handleModels(res) {
  if (config.compat) {
    sendJson(res, 200, { object: 'list', data: PUBLIC_MODELS.map(publicModelObject) });
    return;
  }
  sendJson(res, 200, {
    object: 'list',
    data: [
      {
        id: config.modelId,
        object: 'model',
        created: 0,
        owned_by: 'dipsearch',
        label: config.label,
        context_window: config.contextWindow,
        vision: config.vision,
        slots: config.slots,
        aa_v5: config.aa_v5,
      },
    ],
  });
}

function handleModelDetail(res, id) {
  if (config.compat) {
    if (!PUBLIC_MODELS.includes(id)) {
      sendError(res, 'openai', 404, `unknown model: ${id}`, { code: 'model_not_found' });
      return;
    }
    sendJson(res, 200, publicModelObject(id));
    return;
  }
  if (id !== config.modelId && id !== config.modelName && id !== `dipsearch/${config.modelId}`) {
    sendError(res, 'openai', 404, `unknown model: ${id}`, { code: 'model_not_found' });
    return;
  }
  sendJson(res, 200, {
    id: config.modelId,
    object: 'model',
    created: 0,
    owned_by: 'dipsearch',
    label: config.label,
    context_window: config.contextWindow,
    vision: config.vision,
    slots: config.slots,
    aa_v5: config.aa_v5,
  });
}

function handleHealth(res) {
  if (config.compat) {
    sendJson(res, 200, { status: 'ok' });
    return;
  }
  sendJson(res, 200, {
    status: 'ok',
    service: 'dipsearch',
    model: config.modelId,
    variants: {
      [config.modelId]: {
        slots: config.slots,
        busy: semaphore.busy,
        queued: semaphore.queued,
        vision: config.vision,
        aa_v5: config.aa_v5,
      },
    },
  });
}

function handleIndex(res) {
  if (!config.devUi || !fs.existsSync(WEB_INDEX_PATH)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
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
    if (req.method === 'GET' && p === '/ping') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('pone');
      return;
    }
    if (req.method === 'GET' && p === '/v1/models') return handleModels(res);
    if (req.method === 'GET' && p.startsWith('/v1/models/')) {
      return handleModelDetail(res, decodeURIComponent(p.slice('/v1/models/'.length)));
    }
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
  console.log(`dipsearch listening on http://${config.host}:${config.port} model: ${config.modelId} compat=${config.compat} localTools=${config.localTools}`);
});
