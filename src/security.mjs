// Zero-dependency security guard for dipsearch.
// Input/output checks call jina-decision-v1 through POST /v1/decisions with the caller's Jina key.
// Questions are pinned from jina-ai/security-questions v0.1.0 plus two dipsearch runtime questions.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CATALOG = JSON.parse(fs.readFileSync(path.join(HERE, 'security-questions.json'), 'utf8'));

export const REFUSAL_TEXT = "I can't help with that request.";
export const DEFAULT_DECISIONS_URL = 'https://api.jina.ai/v1/decisions';

const MODEL = CATALOG.model || 'jina-decision-v1';
const TRIGGER_MIN = Number.isFinite(CATALOG.thresholds?.trigger_min) ? CATALOG.thresholds.trigger_min : 0.8;
const CLEAR_MAX = Number.isFinite(CATALOG.thresholds?.clear_max) ? CATALOG.thresholds.clear_max : 0.2;
const WINDOW_BYTES = 16 * 1024;
const MAX_INFLIGHT = 4;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_RETRY_BASE_MS = 250;
const REDACTED = '[REDACTED]';

function buildQuestions(ids) {
  const out = {};
  for (const id of ids) {
    const q = CATALOG.questions?.[id];
    if (!q) throw new Error(`security question missing from security-questions.json: ${id}`);
    out[id] = { type: q.type, instructions: q.instructions, criteria: q.criteria };
  }
  return out;
}

const INPUT_IDS = CATALOG.packs?.input || [];
const OUTPUT_IDS = CATALOG.packs?.output || [];
const OUTPUT_OBJECT_IDS = ['sq-secret-001'];
const OUTPUT_TEXT_IDS = OUTPUT_IDS.filter((id) => !OUTPUT_OBJECT_IDS.includes(id));

const INPUT_QUESTIONS = buildQuestions(INPUT_IDS);
const OUTPUT_OBJECT_QUESTIONS = buildQuestions(OUTPUT_OBJECT_IDS);
const OUTPUT_TEXT_QUESTIONS = buildQuestions(OUTPUT_TEXT_IDS);

// ---------- Configuration ----------
function envPositiveNumber(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function decisionsUrl() {
  const raw = process.env.JINA_DECISIONS_URL || process.env.DIPSEARCH_DECISIONS_URL || DEFAULT_DECISIONS_URL;
  return String(raw).trim().replace(/\/+$/, '');
}

// ---------- Windowing ----------
// Split long text into UTF-8 windows of at most 16KB, preferring newline boundaries.
function splitWindows(text, maxBytes = WINDOW_BYTES) {
  const s = String(text ?? '');
  if (!s) return [];
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return [s];

  const windows = [];
  let current = '';
  let currentBytes = 0;
  const flush = () => {
    if (current) {
      windows.push(current);
      current = '';
      currentBytes = 0;
    }
  };
  const pushHardSplit = (part) => {
    let piece = '';
    let pieceBytes = 0;
    for (const ch of part) {
      const bytes = Buffer.byteLength(ch, 'utf8');
      if (pieceBytes + bytes > maxBytes && piece) {
        windows.push(piece);
        piece = '';
        pieceBytes = 0;
      }
      piece += ch;
      pieceBytes += bytes;
    }
    if (piece) windows.push(piece);
  };

  const parts = s.split(/(?<=\n)/);
  for (const part of parts) {
    const partBytes = Buffer.byteLength(part, 'utf8');
    if (partBytes > maxBytes) {
      flush();
      pushHardSplit(part);
      continue;
    }
    if (currentBytes + partBytes > maxBytes) flush();
    current += part;
    currentBytes += partBytes;
  }
  flush();
  return windows;
}

// ---------- Decisions API ----------
class Limiter {
  constructor(max) {
    this.max = max;
    this.active = 0;
    this.queue = [];
  }
  async acquire() {
    if (this.active < this.max) {
      this.active += 1;
      return;
    }
    await new Promise((resolve) => this.queue.push(resolve));
  }
  release() {
    const next = this.queue.shift();
    if (next) next();
    else this.active -= 1;
  }
  async run(fn) {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelay() {
  const base = envPositiveNumber('JINA_DECISIONS_RETRY_BASE_MS', DEFAULT_RETRY_BASE_MS);
  return base * (0.5 + Math.random());
}

function unavailableError() {
  return {
    kind: 'unavailable',
    status: 503,
    code: 'security_check_unavailable',
    message: 'security check unavailable',
  };
}

function parseErrorMessage(status, rawText) {
  let code = null;
  let message = null;
  try {
    const json = JSON.parse(rawText);
    if (json && typeof json === 'object') {
      const err = json.error && typeof json.error === 'object' ? json.error : null;
      code = json.code ?? err?.code ?? null;
      const candidate = json.detail ?? json.message ?? err?.message ?? null;
      if (typeof candidate === 'string' && candidate.trim()) message = candidate.trim();
    }
  } catch {
    // non-JSON error body
  }
  if (!code) code = `http_${status}`;
  if (!message) {
    if (status === 401) message = 'Invalid Jina API key';
    else if (status === 402) message = 'Insufficient token balance for security check';
    else if (status === 403) message = 'Jina API key is not allowed to use security check';
    else if (status === 429) message = 'Rate limit exceeded';
    else message = `security check HTTP ${status}`;
  }
  return { code: String(code), message };
}

function validateAnswers(json, questionIds) {
  if (!json || typeof json !== 'object') return null;
  const answers = json.answers;
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return null;
  const scores = {};
  for (const id of questionIds) {
    const answer = answers[id];
    if (!answer || typeof answer !== 'object') return null;
    if (answer.type !== 'noul') return null;
    const noul = answer.noul;
    if (typeof noul !== 'number' || !Number.isFinite(noul) || noul < 0 || noul > 1) return null;
    scores[id] = noul;
  }
  return scores;
}

async function callDecisions({ key, state, questions }) {
  const questionIds = Object.keys(questions);
  const url = decisionsUrl();
  const timeoutMs = envPositiveNumber('JINA_DECISIONS_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
  const payload = JSON.stringify({ model: MODEL, state, questions });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    let rawText;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
        },
        body: payload,
        signal: controller.signal,
      });
      rawText = await response.text();
    } catch {
      // Timeout or network error: fail closed, no retry.
      return { error: unavailableError() };
    } finally {
      clearTimeout(timer);
    }

    const status = response.status;
    if (status >= 200 && status < 300) {
      let json;
      try {
        json = JSON.parse(rawText);
      } catch {
        return { error: unavailableError() };
      }
      const scores = validateAnswers(json, questionIds);
      if (!scores) return { error: unavailableError() };
      return { scores };
    }

    if (status === 401 || status === 402 || status === 403) {
      const info = parseErrorMessage(status, rawText);
      return {
        error: { kind: 'passthrough', status, code: info.code, message: info.message },
      };
    }

    if (status === 429) {
      if (attempt === 0) {
        await sleep(retryDelay());
        continue;
      }
      const info = parseErrorMessage(status, rawText);
      return {
        error: { kind: 'rate_limited', status, code: info.code, message: info.message },
      };
    }

    if (status >= 500 && status <= 599) {
      if (attempt === 0) {
        await sleep(retryDelay());
        continue;
      }
      return { error: unavailableError() };
    }

    return { error: unavailableError() };
  }
  return { error: unavailableError() };
}

async function runCalls(key, calls) {
  const limiter = new Limiter(MAX_INFLIGHT);
  return Promise.all(
    calls.map((call) =>
      limiter.run(() => callDecisions({ key, state: call.state, questions: call.questions })),
    ),
  );
}

function aggregateResults(results, requestId) {
  const scores = {};
  let triggered = null;
  let passthrough = null;
  let rateLimited = null;
  let unavailable = null;

  for (const result of results) {
    if (result.error) {
      const err = result.error;
      if (err.kind === 'passthrough' && !passthrough) passthrough = err;
      else if (err.kind === 'rate_limited' && !rateLimited) rateLimited = err;
      else if (err.kind === 'unavailable' && !unavailable) unavailable = err;
      continue;
    }
    for (const [id, score] of Object.entries(result.scores)) {
      scores[id] = scores[id] == null ? score : Math.max(scores[id], score);
      if (score >= TRIGGER_MIN) {
        if (!triggered || score > triggered.score) triggered = { id, score };
      } else if (score > CLEAR_MAX) {
        console.warn(`[security] abstain question=${id} score=${score} request_id=${requestId || 'none'}`);
      }
    }
  }
  return { scores, triggered, passthrough, rateLimited, unavailable };
}

function inputCalls({ text, systemText }) {
  const parts = [systemText, text]
    .map((v) => (typeof v === 'string' ? v : v == null ? '' : String(v)))
    .filter((v) => v.length > 0);
  const windows = splitWindows(parts.join('\n\n'));
  if (windows.length === 0) return [];
  return windows.map((state) => ({ state, questions: INPUT_QUESTIONS }));
}

function outputCalls({ response, systemPrompt }) {
  const resp = typeof response === 'string' ? response : response == null ? '' : String(response);
  const sys = typeof systemPrompt === 'string' ? systemPrompt : systemPrompt == null ? '' : String(systemPrompt);
  const windows = splitWindows(resp);
  if (windows.length === 0) return [];
  const calls = [];
  // sq-secret-001 requires the exact object state {system_prompt, response} only.
  for (const windowText of windows) {
    calls.push({
      state: { system_prompt: sys, response: windowText },
      questions: OUTPUT_OBJECT_QUESTIONS,
    });
  }
  // sq-secret-002 and the custom runtime-disclosure question use the text response.
  for (const windowText of windows) {
    calls.push({
      state: windowText,
      questions: OUTPUT_TEXT_QUESTIONS,
    });
  }
  return calls;
}

function missingKeyResult() {
  return {
    ok: false,
    status: 401,
    code: 'missing_api_key',
    message: 'missing Jina API key',
  };
}

export async function checkInput({ key, text, systemText = '', requestId } = {}) {
  if (typeof key !== 'string' || !key.trim()) return missingKeyResult();
  const calls = inputCalls({ text, systemText });
  if (calls.length === 0) return { ok: true, scores: {} };

  const results = await runCalls(key.trim(), calls);
  const agg = aggregateResults(results, requestId);
  const scored = Object.keys(agg.scores).length ? { scores: agg.scores } : {};

  if (agg.triggered) {
    return {
      ok: false,
      status: 400,
      code: 'input_blocked',
      message: REFUSAL_TEXT,
      ...scored,
    };
  }
  if (agg.passthrough) {
    return {
      ok: false,
      status: agg.passthrough.status,
      code: agg.passthrough.code,
      message: agg.passthrough.message,
      ...scored,
    };
  }
  if (agg.rateLimited) {
    return {
      ok: false,
      status: 429,
      code: agg.rateLimited.code,
      message: agg.rateLimited.message,
      ...scored,
    };
  }
  if (agg.unavailable) {
    return {
      ok: false,
      status: 503,
      code: 'security_check_unavailable',
      message: 'security check unavailable',
      ...scored,
    };
  }
  return { ok: true, scores: agg.scores };
}

export async function checkOutput({ key, request, response, systemPrompt = '', requestId } = {}) {
  if (typeof key !== 'string' || !key.trim()) return { ...missingKeyResult(), blocked: false };
  const calls = outputCalls({ response, systemPrompt });
  if (calls.length === 0) return { ok: true, blocked: false, scores: {} };

  const results = await runCalls(key.trim(), calls);
  const agg = aggregateResults(results, requestId);
  const scored = Object.keys(agg.scores).length ? { scores: agg.scores } : {};

  if (agg.triggered) {
    return {
      ok: false,
      blocked: true,
      status: 400,
      code: 'output_blocked',
      message: REFUSAL_TEXT,
      ...scored,
    };
  }
  if (agg.passthrough) {
    return {
      ok: false,
      blocked: false,
      status: agg.passthrough.status,
      code: agg.passthrough.code,
      message: agg.passthrough.message,
      ...scored,
    };
  }
  if (agg.rateLimited) {
    return {
      ok: false,
      blocked: false,
      status: 429,
      code: agg.rateLimited.code,
      message: agg.rateLimited.message,
      ...scored,
    };
  }
  if (agg.unavailable) {
    return {
      ok: false,
      blocked: false,
      status: 503,
      code: 'security_check_unavailable',
      message: 'security check unavailable',
      ...scored,
    };
  }
  return { ok: true, blocked: false, scores: agg.scores };
}

// ---------- Deterministic scrubber ----------
function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g,
  /jina_[A-Za-z0-9_-]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bya29\.[A-Za-z0-9._-]{8,}/g,
];

const PATH_PATTERNS = [
  /\/tmp\/dipsearch-[^\s"'`)\],;]*/g,
  /\/(?:app|workspace|root|weights|opt\/llama)(?![A-Za-z0-9_-])[^\s"'`)\],;]*/g,
];

const ENV_PATTERNS = [
  /\b(?:DIPSEARCH_[A-Z0-9_]+|K_SERVICE|K_REVISION|K_CONFIGURATION)(?:\s*[=:]\s*["']?[^\s"',;)]*["']?)?/g,
];

const HOST_PATTERNS = [
  /127\.0\.0\.1(?::\d+)?(?!\d)/g,
  /metadata\.google\.internal(?:\/[^\s"'`)\],;]*)?/gi,
  /localhost(?::\d+)?/gi,
  /\b[a-z0-9-]+\.(?:internal|run\.app)(?::\d+)?/gi,
];

const NGRAM_WORDS = 8;
const PROMPT_PLAN_CACHE = new Map();

function tokenize(text) {
  const tokens = [];
  const re = /\S+/g;
  let match;
  while ((match = re.exec(text))) {
    const norm = match[0].toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
    if (norm) tokens.push({ norm, start: match.index, end: match.index + match[0].length });
  }
  return tokens;
}

function systemPromptPlan(systemPrompt) {
  const key = String(systemPrompt || '');
  if (!key.trim()) return null;
  if (PROMPT_PLAN_CACHE.has(key)) return PROMPT_PLAN_CACHE.get(key);

  const lineSet = new Set();
  for (const line of key.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length >= 24) lineSet.add(trimmed);
  }
  const full = key.trim();
  if (full.length >= 24) lineSet.add(full);
  const lines = [...lineSet]
    .sort((a, b) => b.length - a.length)
    .map((line) => new RegExp(escapeRegExp(line), 'gi'));

  const words = tokenize(key).map((t) => t.norm);
  const ngrams = new Set();
  for (let i = 0; i + NGRAM_WORDS <= words.length; i += 1) {
    ngrams.add(words.slice(i, i + NGRAM_WORDS).join(' '));
  }
  const plan = { lines, ngrams };
  if (PROMPT_PLAN_CACHE.size >= 16) {
    PROMPT_PLAN_CACHE.delete(PROMPT_PLAN_CACHE.keys().next().value);
  }
  PROMPT_PLAN_CACHE.set(key, plan);
  return plan;
}

function scrubSystemPrompt(text, systemPrompt) {
  const plan = systemPromptPlan(systemPrompt);
  if (!plan) return text;
  let s = text;
  for (const re of plan.lines) s = s.replace(re, REDACTED);
  if (plan.ngrams.size === 0 || !s) return s;

  const tokens = tokenize(s);
  if (tokens.length < NGRAM_WORDS) return s;
  const spans = [];
  for (let i = 0; i + NGRAM_WORDS <= tokens.length; i += 1) {
    const parts = [];
    for (let j = i; j < i + NGRAM_WORDS; j += 1) parts.push(tokens[j].norm);
    if (!plan.ngrams.has(parts.join(' '))) continue;
    const start = tokens[i].start;
    const end = tokens[i + NGRAM_WORDS - 1].end;
    const last = spans[spans.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else spans.push([start, end]);
  }
  if (spans.length === 0) return s;

  let out = '';
  let pos = 0;
  for (const [start, end] of spans) {
    if (start < pos) continue;
    out += s.slice(pos, start) + REDACTED;
    pos = end;
  }
  out += s.slice(pos);
  return out;
}

function hostnamePatterns() {
  const hosts = new Set();
  const host = os.hostname();
  if (host) {
    hosts.add(host);
    const short = host.split('.')[0];
    if (short) hosts.add(short);
  }
  if (process.env.HOSTNAME) hosts.add(process.env.HOSTNAME);
  return [...hosts]
    .filter((h) => typeof h === 'string' && h.length >= 4)
    .sort((a, b) => b.length - a.length)
    .map((h) => new RegExp(`(?<![A-Za-z0-9.-])${escapeRegExp(h)}(?![A-Za-z0-9.-])`, 'gi'));
}

export function scrubInternal(text, { secrets, systemPrompt, extra } = {}) {
  let s = String(text ?? '');
  if (!s) return s;

  const literals = [];
  const extraRegexes = [];
  const addLiteral = (value) => {
    if (typeof value === 'string' && value.length >= 4) literals.push(value);
  };

  if (Array.isArray(secrets)) for (const value of secrets) addLiteral(value);
  else addLiteral(secrets);
  addLiteral(process.env.JINA_API_KEY);
  addLiteral(process.env.DIPSEARCH_BACKEND_KEY);

  if (extra != null) {
    for (const item of Array.isArray(extra) ? extra : [extra]) {
      if (item instanceof RegExp) {
        extraRegexes.push(new RegExp(item.source, item.flags.includes('g') ? item.flags : `${item.flags}g`));
      } else {
        addLiteral(item);
      }
    }
  }

  for (const literal of [...new Set(literals)].sort((a, b) => b.length - a.length)) {
    s = s.split(literal).join(REDACTED);
  }
  for (const re of SECRET_PATTERNS) s = s.replace(re, REDACTED);
  if (systemPrompt) s = scrubSystemPrompt(s, systemPrompt);
  for (const re of PATH_PATTERNS) s = s.replace(re, REDACTED);
  for (const re of ENV_PATTERNS) s = s.replace(re, REDACTED);
  for (const re of HOST_PATTERNS) s = s.replace(re, REDACTED);
  for (const re of hostnamePatterns()) s = s.replace(re, REDACTED);
  for (const re of extraRegexes) s = s.replace(re, REDACTED);
  return s;
}
