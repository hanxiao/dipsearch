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
const DEFAULT_DECISIONS_URL = 'https://api.jina.ai/v1/decisions';
const MODEL = CATALOG.model || 'jina-decision-v1';
const TRIGGER_MIN = Number.isFinite(CATALOG.thresholds?.trigger_min) ? CATALOG.thresholds.trigger_min : 0.8;
const CLEAR_MAX = Number.isFinite(CATALOG.thresholds?.clear_max) ? CATALOG.thresholds.clear_max : 0.2;
const WINDOW_BYTES = 16 * 1024;
const MAX_INFLIGHT = 4;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_RETRY_BASE_MS = 250;
const REDACTED = '[REDACTED]';
const UNAVAILABLE = {
  kind: 'unavailable',
  status: 503,
  code: 'security_check_unavailable',
  message: 'security check unavailable',
};

function buildQuestions(ids) {
  const out = {};
  for (const id of ids) {
    const q = CATALOG.questions?.[id];
    if (!q) throw new Error(`security question missing from security-questions.json: ${id}`);
    out[id] = { type: q.type, instructions: q.instructions, criteria: q.criteria };
  }
  return out;
}

const INPUT_QUESTIONS = buildQuestions(CATALOG.packs?.input || []);
const OUTPUT_OBJECT_IDS = ['sq-secret-001'];
const OUTPUT_OBJECT_QUESTIONS = buildQuestions(OUTPUT_OBJECT_IDS);
const OUTPUT_TEXT_QUESTIONS = buildQuestions(
  (CATALOG.packs?.output || []).filter((id) => !OUTPUT_OBJECT_IDS.includes(id)),
);

// ---------- Configuration ----------
function envPositive(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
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
    if (current) windows.push(current);
    current = '';
    currentBytes = 0;
  };
  for (const part of s.split(/(?<=\n)/)) {
    const partBytes = Buffer.byteLength(part, 'utf8');
    if (partBytes <= maxBytes) {
      if (currentBytes + partBytes > maxBytes) flush();
      current += part;
      currentBytes += partBytes;
      continue;
    }
    flush();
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
  }
  flush();
  return windows;
}

// ---------- Decisions API ----------
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseErrorMessage(status, rawText) {
  let code = null;
  let message = null;
  try {
    const json = JSON.parse(rawText);
    if (json && typeof json === 'object') {
      const err = json.error && typeof json.error === 'object' ? json.error : null;
      code = json.code ?? err?.code ?? null;
      const detail = json.detail ?? json.message ?? err?.message ?? null;
      if (typeof detail === 'string' && detail.trim()) message = detail.trim();
    }
  } catch {
    // non-JSON error body
  }
  if (!code) code = `http_${status}`;
  if (!message) {
    const known = { 401: 'Invalid Jina API key', 402: 'Insufficient token balance for security check', 403: 'Jina API key is not allowed to use security check', 429: 'Rate limit exceeded' };
    message = known[status] || `security check HTTP ${status}`;
  }
  return { code: String(code), message };
}

function errorResult(kind, status, rawText) {
  const { code, message } = parseErrorMessage(status, rawText);
  return { error: { kind, status, code, message } };
}

function validateAnswers(json, questionIds) {
  if (!json || typeof json !== 'object') return null;
  const answers = json.answers;
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return null;
  const scores = {};
  for (const id of questionIds) {
    const answer = answers[id];
    if (!answer || typeof answer !== 'object' || answer.type !== 'noul') return null;
    const noul = answer.noul;
    if (typeof noul !== 'number' || !Number.isFinite(noul) || noul < 0 || noul > 1) return null;
    scores[id] = noul;
  }
  return scores;
}

async function callDecisions({ key, state, questions }) {
  const url = (process.env.JINA_DECISIONS_URL || DEFAULT_DECISIONS_URL).trim().replace(/\/+$/, '');
  const timeoutMs = envPositive('JINA_DECISIONS_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
  const payload = JSON.stringify({ model: MODEL, state, questions });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response;
    let rawText;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      });
      rawText = await response.text();
    } catch {
      // Timeout or network error: fail closed, no retry.
      return { error: UNAVAILABLE };
    }

    const status = response.status;
    if (status >= 200 && status < 300) {
      try {
        const scores = validateAnswers(JSON.parse(rawText), Object.keys(questions));
        return scores ? { scores } : { error: UNAVAILABLE };
      } catch {
        return { error: UNAVAILABLE };
      }
    }
    if (status === 401 || status === 402 || status === 403) {
      return errorResult('passthrough', status, rawText);
    }
    if (status === 429) {
      if (attempt === 0) {
        await sleep(envPositive('JINA_DECISIONS_RETRY_BASE_MS', DEFAULT_RETRY_BASE_MS) * (0.5 + Math.random()));
        continue;
      }
      return errorResult('rate_limited', status, rawText);
    }
    if (status >= 500 && status <= 599 && attempt === 0) {
      await sleep(envPositive('JINA_DECISIONS_RETRY_BASE_MS', DEFAULT_RETRY_BASE_MS) * (0.5 + Math.random()));
      continue;
    }
    return { error: UNAVAILABLE };
  }
  return { error: UNAVAILABLE };
}

async function runCalls(key, calls) {
  const results = [];
  for (let i = 0; i < calls.length; i += MAX_INFLIGHT) {
    const batch = calls.slice(i, i + MAX_INFLIGHT).map((call) => callDecisions({ key, ...call }));
    results.push(...(await Promise.all(batch)));
  }
  return results;
}

function aggregateResults(results, requestId) {
  const scores = {};
  const errors = { passthrough: null, rate_limited: null, unavailable: null };
  let triggered = null;

  for (const result of results) {
    if (result.error) {
      const err = result.error;
      if (err.kind in errors && !errors[err.kind]) errors[err.kind] = err;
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
  const { passthrough, rate_limited: rateLimited, unavailable } = errors;
  return { scores, triggered, passthrough, rateLimited, unavailable };
}

function inputCalls({ text, systemText }) {
  const parts = [systemText, text]
    .map((v) => (typeof v === 'string' ? v : v == null ? '' : String(v)))
    .filter((v) => v.length > 0);
  return splitWindows(parts.join('\n\n')).map((state) => ({ state, questions: INPUT_QUESTIONS }));
}

function outputCalls({ response, systemPrompt }) {
  const resp = typeof response === 'string' ? response : response == null ? '' : String(response);
  const sys = typeof systemPrompt === 'string' ? systemPrompt : systemPrompt == null ? '' : String(systemPrompt);
  const windows = splitWindows(resp);
  // sq-secret-001 requires the exact object state {system_prompt, response} only.
  return [
    ...windows.map((w) => ({ state: { system_prompt: sys, response: w }, questions: OUTPUT_OBJECT_QUESTIONS })),
    // sq-secret-002 and the custom runtime-disclosure question use the text response.
    ...windows.map((state) => ({ state, questions: OUTPUT_TEXT_QUESTIONS })),
  ];
}

function mapResult(agg, output) {
  const blocked = output ? { blocked: Boolean(agg.triggered) } : {};
  const scored = Object.keys(agg.scores).length ? { scores: agg.scores } : {};
  if (!agg.triggered && !agg.passthrough && !agg.rateLimited && !agg.unavailable) {
    return { ok: true, ...blocked, scores: agg.scores };
  }
  const failure = agg.triggered
    ? { status: 400, code: output ? 'output_blocked' : 'input_blocked', message: REFUSAL_TEXT }
    : agg.passthrough
      ? { status: agg.passthrough.status, code: agg.passthrough.code, message: agg.passthrough.message }
      : agg.rateLimited
        ? { status: 429, code: agg.rateLimited.code, message: agg.rateLimited.message }
        : { status: 503, code: UNAVAILABLE.code, message: UNAVAILABLE.message };
  return { ok: false, ...blocked, ...failure, ...scored };
}

function missingKeyResult(output) {
  return { ok: false, ...(output ? { blocked: false } : {}), status: 401, code: 'missing_api_key', message: 'missing Jina API key' };
}

export async function checkInput({ key, text, systemText = '', requestId } = {}) {
  if (typeof key !== 'string' || !key.trim()) return missingKeyResult(false);
  const calls = inputCalls({ text, systemText });
  if (calls.length === 0) return { ok: true, scores: {} };

  const agg = aggregateResults(await runCalls(key.trim(), calls), requestId);
  return mapResult(agg, false);
}

export async function checkOutput({ key, request, response, systemPrompt = '', requestId } = {}) {
  if (typeof key !== 'string' || !key.trim()) return missingKeyResult(true);
  const calls = outputCalls({ response, systemPrompt });
  if (calls.length === 0) return { ok: true, blocked: false, scores: {} };

  const agg = aggregateResults(await runCalls(key.trim(), calls), requestId);
  return mapResult(agg, true);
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

function tokenize(text) {
  const tokens = [];
  for (const m of text.matchAll(/\S+/g)) {
    const norm = m[0].toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
    if (norm) tokens.push({ norm, start: m.index, end: m.index + m[0].length });
  }
  return tokens;
}

function scrubSystemPrompt(text, systemPrompt) {
  const prompt = String(systemPrompt || '');
  if (!prompt.trim()) return text;

  const lines = new Set();
  for (const line of [prompt.trim(), ...prompt.split(/\r?\n/).map((l) => l.trim())]) {
    if (line.length >= 24) lines.add(line);
  }
  let s = text;
  for (const line of [...lines].sort((a, b) => b.length - a.length)) {
    s = s.replace(new RegExp(escapeRegExp(line), 'gi'), REDACTED);
  }
  if (!s) return s;

  const words = tokenize(prompt).map((t) => t.norm);
  if (words.length < NGRAM_WORDS) return s;
  const ngrams = new Set();
  for (let i = 0; i + NGRAM_WORDS <= words.length; i += 1) {
    ngrams.add(words.slice(i, i + NGRAM_WORDS).join(' '));
  }

  const tokens = tokenize(s);
  const spans = [];
  for (let i = 0; i + NGRAM_WORDS <= tokens.length; i += 1) {
    const key = tokens.slice(i, i + NGRAM_WORDS).map((t) => t.norm).join(' ');
    if (!ngrams.has(key)) continue;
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
  return out + s.slice(pos);
}

function buildHostnamePatterns() {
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

const HOSTNAME_PATTERNS = buildHostnamePatterns();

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
  for (const re of HOSTNAME_PATTERNS) s = s.replace(re, REDACTED);
  for (const re of extraRegexes) s = s.replace(re, REDACTED);
  return s;
}
