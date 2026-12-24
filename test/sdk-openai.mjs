// OpenAI SDK smoke test against a running dipsearch (default http://127.0.0.1:8091).
// Usage: JINA_API_KEY=... node test/sdk-openai.mjs
// Optional env: DIPSEARCH_URL, DIPSEARCH_MODEL.
import OpenAI from 'openai';

const baseURL = (process.env.DIPSEARCH_URL || 'http://127.0.0.1:8091').replace(/\/+$/, '') + '/v1';
const apiKey = process.env.JINA_API_KEY;
const model = process.env.DIPSEARCH_MODEL || 'muse-glimmer-1.5-30b';
if (!apiKey) {
  console.error('JINA_API_KEY is required');
  process.exit(1);
}

const client = new OpenAI({ baseURL, apiKey, maxRetries: 0, timeout: 660000 });
const question =
  process.env.DIPSEARCH_QUESTION || 'What is the latest Jina AI news? Answer in two sentences and cite the exact URL.';

function section(name) {
  console.log(`\n=== ${name} ===`);
}

async function main() {
  section('GET /v1/models');
  const models = await client.models.list();
  for (const m of models.data) {
    console.log(JSON.stringify({ id: m.id, context_window: m.context_window, vision: m.vision, slots: m.slots, aa_v5: m.aa_v5 }));
  }

  section('chat.completions non-stream');
  const t0 = Date.now();
  const completion = await client.chat.completions.create({
    model,
    messages: [
      { role: 'system', content: 'Answer briefly.' },
      { role: 'user', content: question },
    ],
  });
  const msg = completion.choices[0].message;
  console.log('finish_reason:', completion.choices[0].finish_reason);
  console.log('usage:', JSON.stringify(completion.usage));
  console.log('reasoning_content:\n' + (msg.reasoning_content || ''));
  console.log('content:\n' + msg.content);
  if (completion.dipsearch) {
    console.log('dipsearch event types:', completion.dipsearch.trace.map((e) => e.type).join(','));
    console.log('dipsearch stats:', JSON.stringify(completion.dipsearch.stats));
  }
  console.log('elapsed_ms:', Date.now() - t0);

  section('chat.completions stream (include_usage)');
  const stream = await client.chat.completions.create({
    model,
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: 'user', content: question }],
  });
  let answer = '';
  let trace = '';
  let usage = null;
  let finishReason = null;
  let eventTypes = [];
  for await (const chunk of stream) {
    if (chunk.dipsearch?.type) eventTypes.push(chunk.dipsearch.type);
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    if (choice.delta?.reasoning_content) trace += choice.delta.reasoning_content;
    if (choice.delta?.content) answer += choice.delta.content;
    if (choice.finish_reason) finishReason = choice.finish_reason;
  }
  console.log('finish_reason:', finishReason);
  console.log('usage:', JSON.stringify(usage));
  console.log('dipsearch events:', eventTypes.join(','));
  console.log('trace:\n' + trace);
  console.log('answer:\n' + answer);
  if (!answer.trim()) throw new Error('empty streamed answer');
  console.log('\nOK');
}

main().catch((e) => {
  console.error('FAILED:', e?.message || e);
  if (e?.error) console.error(JSON.stringify(e.error));
  process.exit(1);
});
