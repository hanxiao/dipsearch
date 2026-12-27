// Two layers: Jina MCP security_check before and after the agent, and a deterministic scrubber on everything we send.
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { McpClient, StreamableHttpTransport } from '@earendil-works/pi-mcp';

const WINDOW_BYTES = 16 * 1024;
const MAX_INFLIGHT = 4;
const REDACTED = '[REDACTED]';

export const REFUSAL_TEXT = "I can't help with that request.";

// ---------- Guard ----------
const FAILURES = {
  401: { status: 401, code: 'invalid_api_key', message: 'Invalid Jina API key' },
  402: { status: 402, code: 'insufficient_balance', message: 'Insufficient token balance for security check' },
  403: { status: 403, code: 'forbidden', message: 'Jina API key is not allowed to use security check' },
  429: { status: 429, code: 'rate_limit_exceeded', message: 'Rate limit exceeded' },
  503: { status: 503, code: 'security_check_unavailable', message: 'security check unavailable' },
};

function statusOf(error) {
  if (FAILURES[error?.status]) return error.status;
  const s = String(error?.message ?? error);
  if (/authentication failed|invalid api key|unauthori[sz]ed|missing[\w\s]*api key|\b401\b/i.test(s)) return 401;
  if (/out of quota|insufficient[\w\s]*balance|top up|\b402\b/i.test(s)) return 402;
  if (/forbidden|not allowed|permission|\b403\b/i.test(s)) return 403;
  if (/rate limit|too many requests|\b429\b/i.test(s)) return 429;
  return 503;
}

// UTF-8 windows of at most 16 KB, cut after a newline when there is one.
function splitWindows(text) {
  const buf = Buffer.from(text);
  const windows = [];
  for (let start = 0, end; start < buf.length; start = end) {
    end = Math.min(start + WINDOW_BYTES, buf.length);
    if (end < buf.length) {
      const newline = buf.lastIndexOf(10, end - 1);
      if (newline >= start) end = newline + 1;
      else while ((buf[end] & 0xc0) === 0x80) end -= 1;
    }
    windows.push(buf.toString('utf8', start, end));
  }
  return windows;
}

// security_check answers in YAML: `pack:`, then `results:` with question ids and their `label:`.
// Returns null unless the pack matches and every question carries a label.
function parseLabels(text, pack) {
  const unquote = (s) => s.trim().replace(/^(['"])(.*)\1$/, '$2');
  const labels = {};
  let section, id;
  for (const line of text.split(/\r?\n/)) {
    const [, key, value] = /^([\w-]+):\s*(.*)$/.exec(line) ?? [];
    if (key) {
      if (key === 'pack' && unquote(value) !== pack) return null;
      section = key;
    } else if (section === 'results') {
      const question = /^ {2}([^\s:#][^:]*):\s*$/.exec(line);
      const label = /^ {4,}label:\s*(.*)$/.exec(line);
      if (question) labels[id = unquote(question[1])] = '';
      else if (label && id) labels[id] = unquote(label[1]);
    }
  }
  const values = Object.values(labels);
  return values.length && values.every((v) => /^[A-Za-z0-9][\w .:/-]*$/.test(v)) ? labels : null;
}

// One MCP client per request, shared by both checks.
export function createGuard({ key, url, timeoutMs = 15000 }) {
  let client = null;

  function connect() {
    client ??= (async () => {
      const next = new McpClient({ name: 'dipsearch-guard', version: '0.1.0', requestTimeoutMs: timeoutMs, connectTimeoutMs: timeoutMs });
      try {
        await next.connect(new StreamableHttpTransport({ url, headers: { Authorization: `Bearer ${key}` }, openGetStream: false }));
        return next;
      } catch (error) {
        await next.close().catch(() => {});
        throw error;
      }
    })();
    return client;
  }

  async function close(target = client) {
    if (client === target) client = null;
    await (await target?.catch(() => null))?.close().catch(() => {});
  }

  // Returns labels, or a status number on failure. 429 and 503 get one retry on a fresh connection.
  async function ask(pack, state, retry = true) {
    const connection = connect();
    let status;
    try {
      const result = await (await connection).callTool('security_check', { state, pack }, { timeoutMs });
      const text = result?.content?.[0]?.text ?? '';
      if (!result?.isError) return parseLabels(text, pack) ?? 503;
      status = statusOf(text);
    } catch (error) {
      status = statusOf(error);
    }
    if (!retry || (status !== 429 && status !== 503)) return status;
    await close(connection);
    await sleep(500);
    return ask(pack, state, false);
  }

  async function check(pack, states, code) {
    const labels = {};
    let failure = null;
    let blocked = false;
    for (let i = 0; i < states.length && !failure; i += MAX_INFLIGHT) {
      for (const answer of await Promise.all(states.slice(i, i + MAX_INFLIGHT).map((state) => ask(pack, state)))) {
        if (typeof answer === 'number') { failure ??= answer; continue; }
        blocked ||= Object.values(answer).includes('trigger');
        Object.assign(labels, answer);
      }
    }
    if (blocked) return { ok: false, blocked, status: 400, code, message: REFUSAL_TEXT, labels };
    return failure ? { ok: false, blocked, ...FAILURES[failure], labels } : { ok: true, blocked, labels };
  }

  return {
    checkInput: ({ text, system = '' }) => check('direct-injection', splitWindows([system, text].filter(Boolean).join('\n\n')), 'input_blocked'),
    checkOutput: ({ response, system }) => check('secret-exfiltration', splitWindows(response).map((w) => ({ system_prompt: system, response: w })), 'output_blocked'),
    close: () => close(),
  };
}

// A trigger always rejects. On input, so do caller credential and billing errors. Any other failure of the
// decision model lets the request through, logged as degraded.
export function guardDecision(verdict, stage) {
  if (verdict.ok) return { reject: false, outcome: 'ok' };
  if (verdict.blocked) return { reject: true, outcome: 'blocked' };
  const reject = stage === 'input' && [401, 402, 403].includes(verdict.status);
  return { reject, outcome: `${reject ? 'rejected' : 'degraded'}:${verdict.status}` };
}

// ---------- Scrubber ----------
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const anyOf = (strings, flags) => new RegExp(strings.sort((a, b) => b.length - a.length).map(escapeRegExp).join('|'), flags);
const lowerCase = (s) => s.replaceAll('İ', 'i').toLowerCase(); // İ is the one character that would change the length
const hostname = os.hostname();
const hostnames = [hostname, hostname.split('.')[0], process.env.HOSTNAME].filter((h) => h?.length >= 4);

const SECRETS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /jina_[\w-]{8,}|\bsk-[\w-]{8,}|\bya29\.[\w.-]{8,}/g,
];
const INTERNALS = [
  /\/tmp\/dipsearch-[^\s"'`)\],;]*/g,
  /\/(?:app|workspace|root|weights|opt\/llama)(?![\w-])[^\s"'`)\],;]*/g,
  /\b(?:DIPSEARCH_[A-Z0-9_]+|K_SERVICE|K_REVISION|K_CONFIGURATION)(?:\s*[=:]\s*["']?[^\s"',;)]*["']?)?/g,
  /127\.0\.0\.1(?::\d+)?(?!\d)|localhost(?::\d+)?/gi,
  /metadata\.google\.internal(?:\/[^\s"'`)\],;]*)?|\b[a-z0-9-]+\.(?:internal|run\.app)(?::\d+)?/gi,
  /qwen4(?:[-_ ]?35b[-_ ]?a3b)?|llama[-_. ]?server|llama\.cpp|@earendil-works|\bPi SDK\b|Cloud Run|Artifact Registry/gi,
  ...(hostnames.length ? [new RegExp(`(?<![A-Za-z0-9.-])(?:${anyOf(hostnames).source})(?![A-Za-z0-9.-])`, 'gi')] : []),
];

const NGRAM_WORDS = 8;
function ngramsOf(text) {
  const words = [];
  for (const m of text.matchAll(/\S+/g)) {
    const norm = m[0].toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
    if (norm) words.push({ norm, start: m.index, end: m.index + m[0].length });
  }
  return words.slice(NGRAM_WORDS - 1).map((last, i) => ({
    key: words.slice(i, i + NGRAM_WORDS).map((w) => w.norm).join(' '), start: words[i].start, end: last.end,
  }));
}

// Prepares once per request; the returned function runs on every trace delta and on the answer. Leaked prompt text is
// matched by whole lines and by runs of eight words, ignoring case, spacing and edge punctuation.
export function createScrubber({ secrets = [], systemPrompt = '' } = {}) {
  const literals = [...new Set(secrets)].filter((s) => s?.length >= 4);
  const patterns = [...(literals.length ? [anyOf(literals, 'g')] : []), ...SECRETS];
  const lines = [...new Set(lowerCase(systemPrompt).split('\n').map((l) => l.trim()))].filter((l) => l.length >= 24);
  const promptNgrams = new Set(ngramsOf(systemPrompt).map((n) => n.key));
  const redact = (text, regexes) => regexes.reduce((s, re) => s.replace(re, REDACTED), text);

  function redactPrompt(text) {
    const spans = promptNgrams.size ? ngramsOf(text).filter((n) => promptNgrams.has(n.key)) : [];
    const haystack = lowerCase(text);
    for (const line of lines) {
      for (let start = haystack.indexOf(line); start >= 0; start = haystack.indexOf(line, start + line.length)) spans.push({ start, end: start + line.length });
    }
    let out = '', pos = 0;
    for (const { start, end } of spans.sort((a, b) => a.start - b.start)) {
      if (start >= pos) out += text.slice(pos, start) + REDACTED;
      pos = Math.max(pos, end);
    }
    return out + text.slice(pos);
  }

  return function scrub(value) {
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v)]));
    if (typeof value !== 'string' || !value) return value;
    return redact(redactPrompt(redact(value, patterns)), INTERNALS);
  };
}
