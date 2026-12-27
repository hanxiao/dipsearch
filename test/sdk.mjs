// Runs the official OpenAI and Anthropic SDKs, with and without streaming, against a live dipsearch.
// JINA_API_KEY=... node test/sdk.mjs   (optional: DIPSEARCH_URL, DIPSEARCH_QUESTION)
import assert from 'node:assert/strict';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';

const url = (process.env.DIPSEARCH_URL || 'http://127.0.0.1:8091').replace(/\/+$/, '');
const content = process.env.DIPSEARCH_QUESTION || 'What is the latest Jina AI news? Answer in two sentences and cite the exact URL.';
const options = { apiKey: process.env.JINA_API_KEY, maxRetries: 0, timeout: 660000 };
assert.ok(options.apiKey, 'JINA_API_KEY is required');
const openai = new OpenAI({ ...options, baseURL: `${url}/v1` });
const anthropic = new Anthropic({ ...options, baseURL: url });
const messages = [{ role: 'user', content }];

const checks = {
  async 'openai json'(model) {
    const { choices: [{ message, finish_reason }], usage, dipsearch } = await openai.chat.completions.create({ model, messages: [{ role: 'system', content: 'Answer briefly.' }, ...messages] });
    return { trace: message.reasoning_content, answer: message.content, finish_reason, usage, stats: dipsearch.stats };
  },
  async 'openai stream'(model) {
    const out = { trace: '', answer: '', events: [] };
    for await (const { choices: [choice], usage, dipsearch } of await openai.chat.completions.create({ model, messages, stream: true, stream_options: { include_usage: true } })) {
      out.trace += choice?.delta.reasoning_content ?? '';
      out.answer += choice?.delta.content ?? '';
      if (choice?.finish_reason) out.finish_reason = choice.finish_reason;
      if (dipsearch) out.events.push(dipsearch.type);
      if (usage) out.usage = usage;
    }
    assert.ok(out.usage && out.finish_reason);
    return out;
  },
  async 'anthropic json'(model) {
    const { content: blocks, stop_reason, usage } = await anthropic.messages.create({ model, max_tokens: 4096, system: 'Answer briefly.', messages });
    return { trace: blocks.find((b) => b.type === 'thinking')?.thinking, answer: blocks.find((b) => b.type === 'text').text, stop_reason, usage };
  },
  async 'anthropic stream'(model) {
    const out = { trace: '', answer: '', events: [] };
    for await (const event of await anthropic.messages.create({ model, max_tokens: 4096, messages, stream: true })) {
      if (event.type !== out.events.at(-1)) out.events.push(event.type);
      out.trace += event.delta?.thinking ?? '';
      out.answer += event.delta?.text ?? '';
      if (event.type === 'message_delta') Object.assign(out, { stop_reason: event.delta.stop_reason, usage: event.usage });
    }
    assert.deepEqual([out.events[0], out.events.at(-1)], ['message_start', 'message_stop']);
    return out;
  },
};

const { data: [model] } = await openai.models.list();
console.log(model);
for (const [name, check] of Object.entries(checks)) {
  const startedAt = Date.now();
  const { trace, answer, ...rest } = await check(model.id);
  console.log(`\n=== ${name}, ${Date.now() - startedAt} ms\n${trace}\n${answer}\n`, rest);
  assert.ok(answer?.trim(), `${name}: empty answer`);
}
console.log('\nOK');
