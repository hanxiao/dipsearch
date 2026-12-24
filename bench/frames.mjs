#!/usr/bin/env node
// FRAMES mini benchmark: 12 questions sampled from google/frames-benchmark (seed 20261224),
// answered through dipsearch and graded with an independent model.
//
// Usage:
//   JINA_API_KEY=jina_... node bench/frames.mjs --backends config/backends.json
// With one deployed model, omit --backends and source .env.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUBSET = path.join(ROOT, 'measurements', 'frames-mini-12.json');
const OUT = path.join(ROOT, 'measurements', 'frames-mini-12-results.json');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const BACKENDS_PATH = arg('backends', '');
const OUT_PATH = arg('out', OUT);
const SUBSET_PATH = arg('subset', SUBSET);
const JUDGE_MODEL = arg('judge-model', 'gemini-4-neon');
const CONCURRENCY = Math.max(1, Number(arg('concurrency', '4')));
const QUESTION_TIMEOUT_MS = Number(arg('timeout', '180000'));
const JUDGE = arg('judge', '1') !== '0';
const PORT = Number(arg('port', '18201'));
const JINA_KEY = process.env.JINA_API_KEY || '';
if (!JINA_KEY) throw new Error('JINA_API_KEY is required');

const slice = JSON.parse(fs.readFileSync(SUBSET_PATH, 'utf8'));
const items = slice.items;

function modelTargets() {
  const wanted = arg('models', '');
  const list = wanted ? wanted.split(',').map((s) => s.trim()).filter(Boolean) : null;
  if (BACKENDS_PATH) {
    const cfg = JSON.parse(fs.readFileSync(path.resolve(ROOT, BACKENDS_PATH), 'utf8'));
    const variants = cfg.variants || {};
    return (list || Object.keys(variants)).map((id) => ({
      id,
      baseUrl: variants[id].baseUrl,
      apiKey: cfg.apiKey,
    }));
  }
  return [
    {
      id: process.env.DIPSEARCH_MODEL || 'qwen4-35b-a3b',
      baseUrl: process.env.DIPSEARCH_BASE_URL,
      apiKey: process.env.DIPSEARCH_BACKEND_KEY,
    },
  ];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealth(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${url}/health`);
      if (r.ok) return;
    } catch {}
    await sleep(250);
  }
  throw new Error(`server at ${url} did not become healthy`);
}

async function runModel(target, port, save) {
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    DIPSEARCH_MODEL: target.id,
    DIPSEARCH_BASE_URL: target.baseUrl,
    DIPSEARCH_BACKEND_KEY: target.apiKey,
    DIPSEARCH_PORT: String(port),
    DIPSEARCH_HOST: '127.0.0.1',
  };
  delete env.JINA_API_KEY;
  const logPath = path.join(ROOT, 'runtime', 'bench', `${target.id}.log`);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const log = fs.createWriteStream(logPath, { flags: 'a' });
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  try {
    await waitHealth(base);
    const results = new Array(items.length);
    let next = 0;
    async function worker() {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        const item = items[i];
        const started = Date.now();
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
          results[i] = {
            row: item.row,
            reasoning_types: item.reasoning_types,
            problem: item.problem,
            gold: item.answer,
            answer: msg.content || '',
            trace: msg.reasoning_content || '',
            stats: d.dipsearch?.stats || null,
            duration_ms: Date.now() - started,
            error: null,
          };
        } catch (e) {
          results[i] = {
            row: item.row,
            reasoning_types: item.reasoning_types,
            problem: item.problem,
            gold: item.answer,
            answer: '',
            trace: '',
            stats: null,
            duration_ms: Date.now() - started,
            error: e?.message || String(e),
          };
        }
        console.log(`  [${target.id}] ${results.filter(Boolean).length}/${items.length} row ${item.row} ${results[i].error ? 'ERR' : `${Math.round(results[i].duration_ms / 1000)}s`}`);
        save(results.filter(Boolean));
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
    return results.filter(Boolean);
  } finally {
    try {
      child.kill('SIGTERM');
    } catch {}
    await new Promise((r) => {
      const t = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
        r();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(t);
        r();
      });
    });
    log.end();
  }
}

function judgePrompt(item, response) {
  return `Grade whether the model's final answer gives the same answer as the gold answer for a multi-hop question.
The answer may be a name, number, date, phrase, or short list. Ignore formatting, extra explanation, citations, and hedging; judge the final answer's meaning.
Return only a JSON object: {"correct": true or false, "explanation": "one short sentence"}.

Question:
${item.problem}

Gold answer:
${item.gold}

Model answer:
${response}

JSON:`;
}

function parseJudge(out) {
  let s = String(out).trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  try {
    return JSON.parse(s);
  } catch {}
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(s.slice(start, end + 1));
  throw new Error(`judge returned no JSON: ${s.slice(0, 200)}`);
}

function runJudge(item, response) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'pi',
      [
        '--print',
        '--model',
        JUDGE_MODEL,
        '--no-tools',
        '--no-session',
        '--no-extensions',
        '--no-skills',
        '--no-prompt-templates',
        '--no-themes',
        '--no-context-files',
        '--no-approve',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) return reject(new Error(`judge exited ${code}: ${err.slice(-300)}`));
      try {
        resolve(parseJudge(out));
      } catch (e) {
        reject(new Error(`${e.message} | stderr: ${err.slice(-200)}`));
      }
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

function summarize(results) {
  const answered = results.filter((r) => !r.error && r.answer?.trim());
  const scored = results.filter((r) => r.judge);
  const mean = (a, f) => (a.length ? a.reduce((s, x) => s + f(x), 0) / a.length : 0);
  const pct = (x) => +(100 * x).toFixed(1);
  const correct = scored.filter((r) => r.judge.correct).length;
  return {
    n: results.length,
    answered: answered.length,
    errors: results.length - answered.length,
    accuracy_pct: pct(correct / results.length),
    answered_accuracy_pct: pct(mean(scored, (r) => (r.judge.correct ? 1 : 0))),
    correct,
    median_latency_ms: Math.round(median(answered.map((r) => r.duration_ms)) || 0),
    mean_latency_ms: Math.round(mean(answered, (r) => r.duration_ms)),
    mean_tool_calls: +mean(answered, (r) => r.stats?.tool_calls || 0).toFixed(2),
    mean_prompt_tokens: Math.round(mean(answered, (r) => r.stats?.prompt_tokens || 0)),
    mean_completion_tokens: Math.round(mean(answered, (r) => r.stats?.completion_tokens || 0)),
  };
}

async function main() {
  const targets = modelTargets();
  const output = {
    dataset: 'google/frames-benchmark',
    subset: path.relative(ROOT, SUBSET_PATH),
    n: items.length,
    judge_model: JUDGE ? JUDGE_MODEL : null,
    started_at: new Date().toISOString(),
    models: {},
  };
  let diskModels = {};
  try {
    diskModels = JSON.parse(fs.readFileSync(OUT_PATH, 'utf8')).models || {};
  } catch {}
  let port = PORT;
  for (const target of targets) {
    console.log(`\n=== ${target.id}: ${items.length} questions on port ${port} ===`);
    const save = (partial) => {
      output.models = { ...diskModels, [target.id]: { summary: summarize(partial), results: partial } };
      fs.writeFileSync(OUT_PATH, JSON.stringify(output, null, 2));
    };
    const results = await runModel(target, port++, save);
    if (JUDGE) {
      console.log('  judging...');
      let idx = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, results.length) }, async () => {
          for (;;) {
            const i = idx++;
            if (i >= results.length) return;
            const r = results[i];
            if (r.error || !r.answer?.trim()) {
              r.judge = null;
              continue;
            }
            try {
              r.verdict = await runJudge(r, r.answer);
              r.judge = {
                correct: Boolean(r.verdict.correct),
                explanation: r.verdict.explanation || '',
              };
            } catch (e) {
              r.judge_error = e?.message || String(e);
              r.judge = { correct: false, explanation: r.judge_error };
            }
          }
        }),
      );
    }
    diskModels = { ...diskModels, [target.id]: { summary: summarize(results), results } };
    output.models = diskModels;
    fs.writeFileSync(OUT_PATH, JSON.stringify(output, null, 2));
    console.log(JSON.stringify(output.models[target.id].summary, null, 2));
  }
  output.finished_at = new Date().toISOString();
  fs.writeFileSync(OUT_PATH, JSON.stringify(output, null, 2));
  console.log(`\nwrote ${OUT_PATH}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
