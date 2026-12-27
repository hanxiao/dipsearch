import test from 'node:test';
import assert from 'node:assert/strict';
import { capContent, computeContextBudgets, estimateMessagesTokens, estimateTextTokens, fitMessagesToBudget, truncateText, wrapUpAfter } from '../src/context.mjs';

const text = (t) => [{ type: 'text', text: t }];
const read = (...urls) => ({ role: 'assistant', content: urls.map((url) => ({ type: 'toolCall', name: 'read_url', arguments: { url } })) });
const page = (t) => ({ role: 'toolResult', toolName: 'read_url', content: text(t) });

test('budgets leave room for the output and pi\'s margin in every window', () => {
  const budgets = (contextWindow, toolsTokens) => computeContextBudgets({ contextWindow, maxTokens: 8192, systemPrompt: 'You are a research agent.', toolsTokens });
  for (const [contextWindow, toolsTokens] of [[12288, 2400], [12288, 1600], [40960, 2400]]) {
    const b = budgets(contextWindow, toolsTokens);
    assert.ok(b.systemOverhead + b.messageBudget + b.maxOutputTokens + 4096 <= contextWindow, `over budget at ${contextWindow}`);
    assert.ok(b.maxOutputTokens >= 1500 && b.messageBudget >= 3000 && b.maxToolResultBytes >= 3000, `too tight at ${contextWindow}`);
  }
  assert.equal(budgets(40960, 2000).maxOutputTokens, 8192);
  assert.equal(budgets(40960, 2000).maxToolResultBytes, 20000);
  assert.ok(budgets(12288, 0).messageBudget > budgets(12288, 1600).messageBudget);
});

test('token estimates tell ASCII from CJK', () => {
  assert.equal(estimateTextTokens('a'.repeat(3200)), 1000);
  assert.equal(estimateTextTokens('深'.repeat(1000)), 1500);
});

test('wrap-up leaves time to write the answer', () => {
  for (const ms of [510000, 390000]) assert.ok(ms - wrapUpAfter(ms) >= 45000);
  assert.ok(wrapUpAfter(10000) > 0 && wrapUpAfter(10000) < 10000);
});

test('truncation keeps whole characters, both ends, and the byte limit', () => {
  const out = truncateText('深度搜索测试内容'.repeat(600), 1200);
  assert.ok(Buffer.byteLength(out) <= 1200 && !out.includes('\uFFFD'));
  assert.match(out, /^深度搜索[^]*truncated to fit context window[^]*测试内容$/);
});

test('capContent returns small results as they are and caps large ones', () => {
  const small = text('short result');
  assert.equal(capContent(small, 6000), small);
  assert.ok(Buffer.byteLength(capContent(text('A'.repeat(20000)), 6000)[0].text) <= 6000);
});

test('messages that fit are left alone, so the KV cache survives', () => {
  assert.equal(fitMessagesToBudget([{ role: 'user', content: text('What is Jina Reader?') }, read('https://a.test'), page('Converts URLs to Markdown.')], 7500), null);
});

test('older tool results are compacted first, without touching the originals', () => {
  const messages = [{ role: 'user', content: text('Compare models.') }, read('https://a.test'), page('OLD_ONE '.repeat(1500)), read('https://b.test'), page('OLD_TWO '.repeat(1500)), read('https://c.test'), page('LATEST')];
  const before = structuredClone(messages);
  const fitted = fitMessagesToBudget(messages, 4000);
  assert.ok(estimateMessagesTokens(fitted) <= 4000);
  assert.equal(fitted.at(-1).content[0].text, 'LATEST');
  assert.match(fitted[2].content[0].text, /earlier tool output compacted/);
  assert.deepEqual(messages, before);
});

test('parallel results in the latest turn shrink together', () => {
  const messages = [{ role: 'user', content: text('Read 4 pages.') }, read('https://a.test', 'https://b.test', 'https://c.test', 'https://d.test'), ...['A', 'B', 'C', 'D'].map((p) => page(`Page ${p} content. `.repeat(600)))];
  const { messageBudget } = computeContextBudgets({ contextWindow: 12288, maxTokens: 8192 });
  const fitted = fitMessagesToBudget(messages, messageBudget);
  assert.ok(estimateMessagesTokens(fitted) <= messageBudget);
  assert.equal(fitted.length, messages.length);
});

test('a single huge prompt is truncated', () => {
  const [fitted] = fitMessagesToBudget([{ role: 'user', content: text('Long pasted text 12345. '.repeat(3000)) }], 7000);
  assert.ok(estimateMessagesTokens([fitted]) <= 7000);
  assert.match(fitted.content[0].text, /truncated to fit context window/);
});
