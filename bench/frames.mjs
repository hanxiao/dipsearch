#!/usr/bin/env node
// FRAMES mini benchmark: answers a question subset through a private dipsearch server and grades it with an independent model.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const ROOT = path.resolve(import.meta.dirname, '..');
const USAGE = `Usage: JINA_API_KEY=... node bench/frames.mjs [options]

  --subset <path>        question subset (default: bench/frames-mini.json)
  --out <path>           results output (default: bench/frames-mini-results.json)
  --judge-model <model>  grader model (default: gemini-4-neon)
  --judge <0|1>          grade answers with the judge model (default: 1)
  --concurrency <n>      parallel questions (default: 4)
  --timeout <ms>         per-question timeout (default: 180000)
  --port <port>          port for dipsearch (default: 18201)
  --resume               keep finished answers from the output file
  --help                 show this help`;

const { values: args } = parseArgs({
  options: {
    subset: { type: 'string', default: path.join(ROOT, 'bench/frames-mini.json') },
    out: { type: 'string', default: path.join(ROOT, 'bench/frames-mini-results.json') },
    'judge-model': { type: 'string', default: 'gemini-4-neon' }, judge: { type: 'string', default: '1' },
    concurrency: { type: 'string', default: '4' }, timeout: { type: 'string', default: '180000' }, port: { type: 'string', default: '18201' },
    resume: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h', default: false },
  },
});
if (args.help) { console.log(USAGE); process.exit(0); }
const { JINA_API_KEY, ...serverEnv } = process.env;
if (!JINA_API_KEY) { console.error('JINA_API_KEY is required (run with --help for usage)'); process.exit(1); }

const JUDGE = args.judge !== '0';
const MODEL = process.env.DIPSEARCH_MODEL || 'qwen4-35b-a3b';
const BASE = `http://127.0.0.1:${args.port}`;
const { items } = JSON.parse(fs.readFileSync(args.subset, 'utf8'));

async function pool(size, list, work) {
  const queue = list.entries();
  await Promise.all(Array.from({ length: Math.max(1, size) }, async () => { for (const [i, item] of queue) await work(item, i); }));
}

async function startServer() {
  const logPath = path.join(ROOT, 'runtime', 'bench', `${MODEL}.log`);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const log = fs.openSync(logPath, 'a');
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT, env: { ...serverEnv, DIPSEARCH_MODEL: MODEL, DIPSEARCH_PORT: args.port, DIPSEARCH_HOST: '127.0.0.1' }, stdio: ['ignore', log, log],
  });
  for (let i = 0; i < 120; i += 1) {
    if (child.exitCode !== null) break;
    if (await fetch(`${BASE}/health`).then((r) => r.ok, () => false)) return child;
    await sleep(250);
  }
  child.kill();
  throw new Error(`dipsearch did not start; see ${logPath}`);
}

async function answer({ row, reasoning_types, problem, answer: gold }) {
  const result = { row, reasoning_types, problem, gold, answer: '', trace: '', stats: null, duration_ms: 0, error: null };
  const startedAt = Date.now();
  try {
    const res = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${JINA_API_KEY}` }, signal: AbortSignal.timeout(Number(args.timeout)),
      body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: problem }] }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
    const { choices: [{ message }], dipsearch } = JSON.parse(text);
    Object.assign(result, { answer: message.content, trace: message.reasoning_content, stats: dipsearch.stats });
  } catch (e) { result.error = e.message; }
  result.duration_ms = Date.now() - startedAt;
  return result;
}

async function judge({ problem, gold, answer: response }) {
  const prompt = [
    "Grade whether the model's final answer gives the same answer as the gold answer for a multi-hop question.",
    "The answer may be a name, number, date, phrase, or short list. Ignore formatting, extra explanation, citations, and hedging; judge the final answer's meaning.",
    'Return only a JSON object: {"correct": true or false, "explanation": "one short sentence"}.',
    '', 'Question:', problem, '', 'Gold answer:', gold, '', 'Model answer:', response, '', 'JSON:',
  ].join('\n');
  const flags = ['--no-tools', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve'];
  const child = spawn('pi', ['--print', '--model', args['judge-model'], ...flags], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { err += c; });
  child.stdin.end(prompt);
  const [code] = await once(child, 'close');
  if (code !== 0) throw new Error(`judge exited ${code}: ${err.slice(-300)}`);
  const json = /\{[^]*\}/.exec(out);
  if (!json) throw new Error(`judge returned no JSON: ${out.slice(0, 200)}`);
  const { correct, explanation = '' } = JSON.parse(json[0]);
  return { correct: Boolean(correct), explanation };
}

function summarize(results) {
  const answered = results.filter((r) => !r.error && r.answer?.trim());
  const scored = results.filter((r) => r.judge);
  const correct = scored.filter((r) => r.judge.correct).length;
  const mean = (f, digits = 0) => +(answered.reduce((sum, r) => sum + (f(r) || 0), 0) / (answered.length || 1)).toFixed(digits);
  const median = (f) => {
    const s = answered.map((r) => f(r) || 0).sort((a, b) => a - b);
    return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : null;
  };
  const latencies = answered.map((r) => r.duration_ms).sort((a, b) => a - b);
  return {
    n: results.length, answered: answered.length, errors: results.length - answered.length,
    accuracy_pct: +((100 * correct) / results.length).toFixed(1), answered_accuracy_pct: +((100 * correct) / (scored.length || 1)).toFixed(1), correct,
    median_latency_ms: Math.round(median((r) => r.duration_ms)), p90_latency_ms: latencies[Math.floor(0.9 * (latencies.length - 1))] ?? 0,
    mean_latency_ms: mean((r) => r.duration_ms), timeouts: results.filter((r) => /timeout|aborted/i.test(r.error || '')).length,
    mean_turns: mean((r) => r.stats?.turns, 2), median_turns: median((r) => r.stats?.turns),
    mean_mcp_tool_ms: mean((r) => r.stats?.mcp_tool_ms), mean_llm_wall_ms: mean((r) => r.duration_ms - (r.stats?.mcp_tool_ms || 0)),
    mean_tool_calls: mean((r) => r.stats?.tool_calls, 2),
    mean_prompt_tokens: mean((r) => r.stats?.prompt_tokens), mean_completion_tokens: mean((r) => r.stats?.completion_tokens),
  };
}

let models = {};
try { models = JSON.parse(fs.readFileSync(args.out, 'utf8')).models ?? {}; } catch {}
const finished = (r) => !r.error && r.answer?.trim() && (!JUDGE || r.judge);
const prior = new Map((args.resume ? models[MODEL]?.results ?? [] : []).filter(finished).map((r) => [r.row, r]));
const results = items.map((item) => prior.get(item.row));
const output = {
  dataset: 'google/frames-benchmark', subset: path.relative(ROOT, path.resolve(args.subset)), n: items.length,
  judge_model: JUDGE ? args['judge-model'] : null, started_at: new Date().toISOString(), models,
};
const save = () => {
  const done = results.filter(Boolean);
  models[MODEL] = { summary: summarize(done), results: done };
  fs.writeFileSync(args.out, JSON.stringify(output, null, 2));
};

console.log(`${MODEL}: ${items.length} questions on port ${args.port}${prior.size ? `, ${prior.size} already done` : ''}`);
const server = await startServer();
try {
  await pool(Number(args.concurrency), items, async (item, i) => {
    if (results[i]) return;
    const r = results[i] = await answer(item);
    console.log(`  ${results.filter(Boolean).length}/${items.length} row ${r.row} ${r.error ? `ERR ${r.error}` : `${Math.round(r.duration_ms / 1000)}s`}`);
    save();
  });
} finally {
  server.kill();
}
if (JUDGE) {
  console.log('  judging');
  await pool(4, results, async (r) => {
    if (r.judge) return;
    r.judge = null;
    if (r.error || !r.answer?.trim()) return;
    try { r.judge = await judge(r); } catch (e) { r.judge_error = e.message; r.judge = { correct: false, explanation: e.message }; }
  });
}
output.finished_at = new Date().toISOString();
save();
console.log(models[MODEL].summary, `\nwrote ${args.out}`);
