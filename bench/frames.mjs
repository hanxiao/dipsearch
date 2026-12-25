#!/usr/bin/env node
// FRAMES mini benchmark: questions sampled from google/frames-benchmark (seed 20261224),
// answered through dipsearch and graded with an independent model.
// Usage: JINA_API_KEY=jina_... node bench/frames.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = `Usage: JINA_API_KEY=... node bench/frames.mjs [options]

  --subset <path>        question subset (default: bench/frames-mini.json)
  --out <path>           results output (default: bench/frames-mini-results.json)
  --judge-model <model>  grader model (default: gemini-4-neon)
  --judge <0|1>          grade answers with the judge model (default: 1)
  --concurrency <n>      parallel questions (default: 4)
  --timeout <ms>         per-question timeout (default: 180000)
  --port <port>          start port for dipsearch (default: 18201)
  --help                 show this help`;

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}
const OUT_PATH = arg('out', path.join(ROOT, 'bench', 'frames-mini-results.json'));
const SUBSET_PATH = arg('subset', path.join(ROOT, 'bench', 'frames-mini.json'));
const JUDGE_MODEL = arg('judge-model', 'gemini-4-neon');
const CONCURRENCY = Math.max(1, Number(arg('concurrency', '4')));
const QUESTION_TIMEOUT_MS = Number(arg('timeout', '180000'));
const JUDGE = arg('judge', '1') !== '0';
const PORT = Number(arg('port', '18201'));
const JINA_KEY = process.env.JINA_API_KEY || '';
if (!JINA_KEY) {
  console.error('JINA_API_KEY is required (run with --help for usage)');
  process.exit(1);
}
const items = JSON.parse(fs.readFileSync(SUBSET_PATH, 'utf8')).items;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealth(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (Date.now() >= deadline) throw new Error(`server at ${url} did not become healthy`);
    try { if ((await fetch(`${url}/health`)).ok) return; } catch {}
    await sleep(250);
  }
}
function modelTarget() {
  return { id: process.env.DIPSEARCH_MODEL || 'qwen4-35b-a3b', baseUrl: process.env.DIPSEARCH_BASE_URL, apiKey: process.env.DIPSEARCH_BACKEND_KEY };
}

async function runModel(target, port, save, resumeResults = []) {
  const base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, DIPSEARCH_MODEL: target.id, DIPSEARCH_BASE_URL: target.baseUrl, DIPSEARCH_BACKEND_KEY: target.apiKey, DIPSEARCH_PORT: String(port), DIPSEARCH_HOST: '127.0.0.1' };
  delete env.JINA_API_KEY;
  const logPath = path.join(ROOT, 'runtime', 'bench', `${target.id}.log`);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const log = fs.createWriteStream(logPath, { flags: 'a' });
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  try {
    await waitHealth(base);
    const results = new Array(items.length);
    const doneRows = new Set(resumeResults.filter((r) => r && !r.error && r.answer?.trim() && (!JUDGE || r.judge)).map((r) => r.row));
    items.forEach((item, i) => { if (doneRows.has(item.row)) results[i] = resumeResults.find((r) => r.row === item.row); });
    let next = 0;
    async function worker() {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        if (results[i]) continue;
        const item = items[i];
        const started = Date.now();
        const result = { row: item.row, reasoning_types: item.reasoning_types, problem: item.problem, gold: item.answer, answer: '', trace: '', stats: null, duration_ms: 0, error: null };
        try {
          const res = await fetch(`${base}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${JINA_KEY}` },
            body: JSON.stringify({ model: target.id, stream: false, messages: [{ role: 'user', content: item.problem }] }),
            signal: AbortSignal.timeout(QUESTION_TIMEOUT_MS),
          });
          const raw = await res.text();
          if (!res.ok) throw new Error(`HTTP ${res.status}: ${raw.slice(0, 300)}`);
          const d = JSON.parse(raw);
          const msg = d.choices?.[0]?.message || {};
          result.answer = msg.content || '';
          result.trace = msg.reasoning_content || '';
          result.stats = d.dipsearch?.stats || null;
        } catch (e) { result.error = e?.message || String(e); }
        result.duration_ms = Date.now() - started;
        results[i] = result;
        const done = results.filter(Boolean).length;
        console.log(`  [${target.id}] ${done}/${items.length} row ${item.row} ${result.error ? 'ERR' : `${Math.round(result.duration_ms / 1000)}s`}`);
        save(results.filter(Boolean));
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
    return results.filter(Boolean);
  } finally {
    try { child.kill('SIGTERM'); } catch {}
    await new Promise((r) => {
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} r(); }, 3000);
      child.once('exit', () => { clearTimeout(t); r(); });
    });
    log.end();
  }
}

function judgePrompt(item, response) {
  return [
    "Grade whether the model's final answer gives the same answer as the gold answer for a multi-hop question.",
    "The answer may be a name, number, date, phrase, or short list. Ignore formatting, extra explanation, citations, and hedging; judge the final answer's meaning.",
    'Return only a JSON object: {"correct": true or false, "explanation": "one short sentence"}.',
    '', 'Question:', item.problem, '', 'Gold answer:', item.gold, '', 'Model answer:', response, '', 'JSON:',
  ].join('\n');
}
function parseJudge(out) {
  let s = String(out).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  try {
    return JSON.parse(s);
  } catch {}
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(s.slice(start, end + 1));
  throw new Error(`judge returned no JSON: ${s.slice(0, 200)}`);
}
function runJudge(item, response) {
  const args = ['--print', '--model', JUDGE_MODEL, '--no-tools', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve'];
  return new Promise((resolve, reject) => {
    const child = spawn('pi', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) return reject(new Error(`judge exited ${code}: ${err.slice(-300)}`));
      try { resolve(parseJudge(out)); } catch (e) { reject(new Error(`${e.message} | stderr: ${err.slice(-200)}`)); }
    });
    child.stdin.end(judgePrompt(item, response));
  });
}
function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function percentile(xs, p) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
}
function summarize(results) {
  const answered = results.filter((r) => !r.error && r.answer?.trim());
  const scored = results.filter((r) => r.judge);
  const mean = (a, f) => (a.length ? a.reduce((s, x) => s + f(x), 0) / a.length : 0);
  const pct = (x) => +(100 * x).toFixed(1);
  const correct = scored.filter((r) => r.judge.correct).length;
  return {
    n: results.length, answered: answered.length, errors: results.length - answered.length,
    accuracy_pct: pct(correct / results.length),
    answered_accuracy_pct: pct(mean(scored, (r) => (r.judge.correct ? 1 : 0))), correct,
    median_latency_ms: Math.round(median(answered.map((r) => r.duration_ms)) || 0),
    p90_latency_ms: Math.round(percentile(answered.map((r) => r.duration_ms), 0.9) || 0),
    mean_latency_ms: Math.round(mean(answered, (r) => r.duration_ms)),
    timeouts: results.filter((r) => /timeout|aborted/i.test(r.error || '')).length,
    mean_turns: +mean(answered, (r) => r.stats?.turns || 0).toFixed(2),
    median_turns: median(answered.map((r) => r.stats?.turns || 0)),
    mean_mcp_tool_ms: Math.round(mean(answered, (r) => r.stats?.mcp_tool_ms || 0)),
    mean_llm_wall_ms: Math.round(mean(answered, (r) => (r.duration_ms || 0) - (r.stats?.mcp_tool_ms || 0))),
    mean_tool_calls: +mean(answered, (r) => r.stats?.tool_calls || 0).toFixed(2),
    mean_prompt_tokens: Math.round(mean(answered, (r) => r.stats?.prompt_tokens || 0)),
    mean_completion_tokens: Math.round(mean(answered, (r) => r.stats?.completion_tokens || 0)),
  };
}

async function judgeAll(results) {
  if (!JUDGE) return;
  console.log('  judging...');
  let idx = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, results.length) }, async () => {
      for (;;) {
        const i = idx++;
        if (i >= results.length) return;
        const r = results[i];
        if (r.error || !r.answer?.trim()) { r.judge = null; continue; }
        try {
          const judged = await runJudge(r, r.answer);
          r.judge = { correct: Boolean(judged.correct), explanation: judged.explanation || '' };
        } catch (e) { r.judge_error = e?.message || String(e); r.judge = { correct: false, explanation: r.judge_error }; }
      }
    }),
  );
}

async function main() {
  const target = modelTarget();
  const output = {
    dataset: 'google/frames-benchmark', subset: path.relative(ROOT, SUBSET_PATH), n: items.length,
    judge_model: JUDGE ? JUDGE_MODEL : null, started_at: new Date().toISOString(), models: {},
  };
  let diskModels = {};
  try { diskModels = JSON.parse(fs.readFileSync(OUT_PATH, 'utf8')).models || {}; } catch {}
  const prior = process.argv.includes('--resume') ? (diskModels[target.id]?.results || []) : [];
  console.log(`\n=== ${target.id}: ${items.length} questions on port ${PORT}${prior.length ? ` (resume: ${prior.length} prior)` : ''} ===`);
  const write = () => fs.writeFileSync(OUT_PATH, JSON.stringify(output, null, 2));
  const save = (partial) => {
    output.models = { ...diskModels, [target.id]: { summary: summarize(partial), results: partial } };
    write();
  };
  const results = await runModel(target, PORT, save, prior);
  await judgeAll(results);
  const ordered = items.map((item) => results.find((r) => r && r.row === item.row)).filter(Boolean);
  diskModels = { ...diskModels, [target.id]: { summary: summarize(ordered), results: ordered } };
  output.models = diskModels;
  write();
  console.log(JSON.stringify(output.models[target.id].summary, null, 2));
  output.finished_at = new Date().toISOString();
  write();
  console.log(`\nwrote ${OUT_PATH}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
