// Security guard for dipsearch: input and output checks call the Jina MCP security_check
// tool through one pi-mcp client per request, and a deterministic scrubber redacts internal text.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpClient, StreamableHttpTransport } from '@earendil-works/pi-mcp';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WINDOW_BYTES = 16 * 1024;
const MAX_INFLIGHT = 4;
const DEFAULT_TIMEOUT_MS = 15000;
const RETRY_DELAY_MS = 500;
const REDACTED = '[REDACTED]';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const REFUSAL_TEXT = "I can't help with that request.";

function baseMcpUrl() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.resolve(HERE, '..', '.pi', 'mcp.json'), 'utf8'));
    return cfg?.mcpServers?.jina?.url || '';
  } catch {
    return '';
  }
}
const BASE_MCP_URL = baseMcpUrl() || 'https://mcp.jina.ai/v1?exclude_tools=deep_research';
const STATUS = {
  401: { status: 401, code: 'invalid_api_key', message: 'Invalid Jina API key' },
  402: { status: 402, code: 'insufficient_balance', message: 'Insufficient token balance for security check' },
  403: { status: 403, code: 'forbidden', message: 'Jina API key is not allowed to use security check' },
  429: { status: 429, code: 'rate_limit_exceeded', message: 'Rate limit exceeded' },
};
const UNAVAILABLE = { status: 503, code: 'security_check_unavailable', message: 'security check unavailable' };

// ---------- Windowing ----------
// Split long text into UTF-8 windows of at most 16KB, preferring newline boundaries.
function splitWindows(text, maxBytes = WINDOW_BYTES) {
  const s = String(text ?? '');
  if (!s) return [];
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return [s];

  const windows = [];
  let current = '';
  let currentBytes = 0;
  const flush = () => { if (current) windows.push(current); current = ''; currentBytes = 0; };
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

// ---------- Jina MCP security_check ----------
const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const unquote = (value) => { const s = value.trim(); return /^(['"]).*\1$/.test(s) ? s.slice(1, -1) : s; };

function errorStatus(errorOrText) {
  const s = typeof errorOrText === 'string' ? errorOrText : (errorOrText?.message || String(errorOrText));
  const thrown = Number(errorOrText?.status);
  if (STATUS[thrown]) return thrown;
  if (/authentication failed|invalid api key|unauthori[sz]ed|missing[\w\s]*api key|\b401\b/i.test(s)) return 401;
  if (/out of quota|insufficient[\w\s]*balance|top up|\b402\b/i.test(s)) return 402;
  if (/forbidden|not allowed|permission|\b403\b/i.test(s)) return 403;
  if (/rate limit|too many requests|\b429\b/i.test(s)) return 429;
  return 503;
}

// Parse the YAML text security_check returns without a YAML dependency:
// top-level `pack:`, then `results:` with two-space question ids and their `label:`.
function parseLabels(text) {
  const labels = {};
  let pack = null;
  let inResults = false;
  let id = null;
  for (const line of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const top = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (top) {
      if (top[1] === 'pack') pack = unquote(top[2]);
      inResults = top[1] === 'results' && top[2].trim() === '';
      id = null;
    } else if (inResults) {
      const entry = /^ {2}([^\s:#][^:]*):\s*$/.exec(line);
      if (entry) { id = unquote(entry[1]); labels[id] = null; continue; }
      const field = id && /^ {4,}label:\s*(.*)$/.exec(line);
      if (field) labels[id] = unquote(field[1]);
    }
  }
  const entries = Object.entries(labels);
  if (entries.length === 0 || entries.some(([, label]) => !label || !/^[A-Za-z0-9][A-Za-z0-9 ._:/-]*$/.test(label))) return null;
  return { pack, labels: Object.fromEntries(entries) };
}

function resultText(result) {
  const block = result?.content?.[0];
  return block?.type === 'text' && typeof block.text === 'string' ? block.text : '';
}

const missingKey = (output) => ({ ok: false, ...(output ? { blocked: false } : {}), status: 401, code: 'missing_api_key', message: 'missing Jina API key' });
const failed = (status, output, labels) => ({ ok: false, ...(output ? { blocked: false } : {}), ...(STATUS[status] || UNAVAILABLE), ...(labels ? { labels } : {}) });
const inputStates = ({ text, systemText }) => splitWindows([str(systemText), str(text)].filter((v) => v.length > 0).join('\n\n'));
const outputStates = ({ response, systemPrompt }) => splitWindows(str(response)).map((w) => ({ system_prompt: str(systemPrompt), response: w }));

export function createGuard({ key, url, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const apiKey = str(key).trim();
  const endpoint = (url || process.env.JINA_MCP_URL || BASE_MCP_URL).trim();
  let client = null;
  let connecting = null;

  async function connect() {
    if (client) return client;
    if (!connecting) {
      const transport = new StreamableHttpTransport({ url: endpoint, headers: { Authorization: `Bearer ${apiKey}` }, openGetStream: false });
      const next = new McpClient({ name: 'dipsearch-guard', version: '0.1.0', requestTimeoutMs: timeoutMs, connectTimeoutMs: timeoutMs });
      connecting = next.connect(transport).then(
        () => { client = next; return next; },
        async (error) => { connecting = null; await next.close().catch(() => {}); throw error; },
      );
    }
    return connecting;
  }

  async function resetClient() {
    const active = client || (connecting ? await connecting.catch(() => null) : null);
    client = null;
    connecting = null;
    await active?.close().catch(() => {});
  }

  async function attempt(pack, state) {
    const active = await connect();
    const result = await active.callTool('security_check', { state, pack }, { timeoutMs });
    const text = resultText(result);
    if (result?.isError === true) return { error: errorStatus(text), isError: true };
    const parsed = parseLabels(text);
    if (!parsed || (parsed.pack && parsed.pack !== pack)) return { error: 503, malformed: true };
    return { trigger: Object.values(parsed.labels).includes('trigger'), labels: parsed.labels };
  }

  // One reconnect-and-retry on transport errors, timeouts, 429 and 5xx. Auth and billing
  // answers (401/402/403) and malformed product responses are returned as-is.
  async function callOne(pack, state) {
    let outcome;
    try {
      outcome = await attempt(pack, state);
    } catch (error) {
      outcome = { error: errorStatus(error), transport: true };
    }
    const retryable = outcome.error === undefined
      ? false
      : outcome.transport || (!outcome.malformed && (outcome.error === 429 || outcome.error === 503));
    if (retryable) {
      await resetClient();
      await delay(RETRY_DELAY_MS);
      try {
        outcome = await attempt(pack, state);
      } catch (error) {
        outcome = { error: errorStatus(error) };
        await resetClient();
      }
    }
    return outcome.error === undefined ? outcome : { error: outcome.error };
  }

  async function run(pack, states, output) {
    if (!apiKey) return missingKey(output);
    if (states.length === 0) return { ok: true, ...(output ? { blocked: false } : {}), labels: {} };
    let error = null;
    let triggered = false;
    const labels = {};
    for (let i = 0; i < states.length && !error; i += MAX_INFLIGHT) {
      const batch = states.slice(i, i + MAX_INFLIGHT).map((state) => callOne(pack, state));
      for (const r of await Promise.all(batch)) {
        if (r.error) { error = error || r.error; continue; }
        if (r.trigger) triggered = true;
        Object.assign(labels, r.labels);
      }
    }
    if (triggered) return { ok: false, ...(output ? { blocked: true } : {}), status: 400, code: output ? 'output_blocked' : 'input_blocked', message: REFUSAL_TEXT, labels };
    return error ? failed(error, output, labels) : { ok: true, ...(output ? { blocked: false } : {}), labels };
  }

  return {
    checkInput: ({ text, systemText = '' } = {}) => run('direct-injection', inputStates({ text, systemText }), false),
    checkOutput: ({ response, systemPrompt = '' } = {}) => run('secret-exfiltration', outputStates({ response, systemPrompt }), true),
    async close() {
      const active = client || (connecting ? await connecting.catch(() => null) : null);
      client = null; connecting = null;
      await active?.close().catch(() => {});
    },
  };
}

// ---------- Guard failure policy ----------
// A verdict is {ok:true} when clear, {ok:false, blocked:true} on a policy trigger, and
// {ok:false, status, code} when the decision model or its transport failed.
const CREDENTIAL_STATUSES = new Set([401, 402, 403]);

// Input: reject an explicit trigger and a caller credential or billing answer (401/402/403);
// any other decision-model failure (429, 503, timeout, malformed answer) lets the run proceed.
export function inputGuardAction(verdict) {
  if (verdict?.ok) return { action: 'proceed', outcome: 'ok' };
  const status = verdict?.status || 503;
  const trigger = verdict?.blocked || verdict?.code === 'input_blocked' || status === 400;
  if (trigger) return { action: 'reject', status: 400, code: verdict?.code || 'input_blocked', outcome: 'blocked' };
  if (CREDENTIAL_STATUSES.has(status)) return { action: 'reject', status, code: verdict?.code || null, outcome: `rejected:${status}` };
  return { action: 'proceed', status, code: verdict?.code || null, outcome: `degraded:${status}` };
}

// Output: only an explicit trigger replaces the answer with REFUSAL_TEXT; every decision-model
// failure keeps the answer, which still passes through scrubInternal.
export function outputGuardAction(verdict) {
  if (verdict?.ok) return { action: 'proceed', outcome: 'ok' };
  const status = verdict?.status || 503;
  if (verdict?.blocked) return { action: 'refuse', status: status || 400, code: verdict.code || 'output_blocked', outcome: 'blocked' };
  return { action: 'proceed', status, code: verdict?.code || null, outcome: `degraded:${status}` };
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
