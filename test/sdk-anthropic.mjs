// Anthropic SDK smoke test against a running dipsearch (default http://127.0.0.1:8091).
// Usage: JINA_API_KEY=... node test/sdk-anthropic.mjs
// Optional env: DIPSEARCH_URL, DIPSEARCH_MODEL.
import Anthropic from '@anthropic-ai/sdk';

const baseURL = (process.env.DIPSEARCH_URL || 'http://127.0.0.1:8091').replace(/\/+$/, '');
const apiKey = process.env.JINA_API_KEY;
const model = process.env.DIPSEARCH_MODEL || 'muse-glimmer-1.5-30b';
if (!apiKey) {
  console.error('JINA_API_KEY is required');
  process.exit(1);
}

const client = new Anthropic({ baseURL, apiKey, maxRetries: 0, timeout: 660000 });
const question =
  process.env.DIPSEARCH_QUESTION || 'What is the latest Jina AI news? Answer in two sentences and cite the exact URL.';

function section(name) {
  console.log(`\n=== ${name} ===`);
}

const EXPECTED_ORDER = [
  'message_start',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
  'message_delta',
  'message_stop',
];

async function main() {
  section('messages non-stream');
  const t0 = Date.now();
  const msg = await client.messages.create({
    model,
    max_tokens: 4096,
    system: 'Answer briefly.',
    messages: [{ role: 'user', content: question }],
  });
  console.log('stop_reason:', msg.stop_reason);
  console.log('usage:', JSON.stringify(msg.usage));
  for (const block of msg.content) {
    if (block.type === 'thinking') console.log('thinking:\n' + block.thinking + '\n(signature: ' + block.signature + ')');
    else if (block.type === 'text') console.log('text:\n' + block.text);
  }
  console.log('elapsed_ms:', Date.now() - t0);

  section('messages stream');
  const stream = await client.messages.create({
    model,
    max_tokens: 4096,
    stream: true,
    messages: [{ role: 'user', content: question }],
  });
  const order = [];
  let trace = '';
  let answer = '';
  let message = null;
  let textBlockOpen = false;
  let thinkingOpen = false;
  let signature = '';
  for await (const ev of stream) {
    order.push(ev.type);
    if (!EXPECTED_ORDER.includes(ev.type)) throw new Error(`unexpected SSE event type: ${ev.type}`);
    if (ev.type === 'message_start') message = ev.message;
    if (ev.type === 'content_block_start') {
      if (ev.content_block.type === 'thinking') thinkingOpen = true;
      if (ev.content_block.type === 'text') textBlockOpen = true;
    }
    if (ev.type === 'content_block_delta') {
      if (ev.delta.type === 'thinking_delta') trace += ev.delta.thinking;
      else if (ev.delta.type === 'text_delta') answer += ev.delta.text;
      else if (ev.delta.type === 'signature_delta') signature = ev.delta.signature;
    }
    if (ev.type === 'content_block_stop') {
      if (thinkingOpen) thinkingOpen = false;
      if (textBlockOpen) textBlockOpen = false;
    }
    if (ev.type === 'message_delta') {
      console.log('stop_reason:', ev.delta.stop_reason);
      console.log('usage:', JSON.stringify(ev.usage));
    }
  }
  console.log('event order:', order.join(' -> '));
  console.log('thinking signature:', signature || '(none)');
  console.log('trace:\n' + trace);
  console.log('answer:\n' + answer);
  if (order[0] !== 'message_start') throw new Error('stream did not start with message_start');
  if (order[order.length - 1] !== 'message_stop') throw new Error('stream did not end with message_stop');
  if (!answer.trim()) throw new Error('empty streamed answer');
  console.log('\nOK');
}

main().catch((e) => {
  console.error('FAILED:', e?.message || e);
  if (e?.error) console.error(JSON.stringify(e.error));
  process.exit(1);
});
