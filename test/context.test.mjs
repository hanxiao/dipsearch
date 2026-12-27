import test from 'node:test';
import assert from 'node:assert/strict';
import {
  capToolResultContent,
  computeContextBudgets,
  computeDeadlines,
  estimateMessagesTokens,
  estimateTextTokens,
  fitMessagesToBudget,
  truncateMiddle,
} from '../src/context.mjs';

test('computeContextBudgets scales down for 12288 L4 context window and keeps 40960 defaults', () => {
  const l4 = computeContextBudgets({
    contextWindow: 12288,
    maxTokens: 8192,
    systemPromptText: 'You are a research agent.',
    toolCount: 10,
  });
  assert.ok(l4.effectiveMaxTokens >= 1500 && l4.effectiveMaxTokens <= 4300, `unexpected maxTokens ${l4.effectiveMaxTokens}`);
  assert.ok(l4.messageBudget >= 3000 && l4.messageBudget < 5000, `unexpected messageBudget ${l4.messageBudget}`);
  assert.ok(l4.maxToolResultBytes >= 3000 && l4.maxToolResultBytes <= 8000, `unexpected maxToolResultBytes ${l4.maxToolResultBytes}`);

  const wide = computeContextBudgets({
    contextWindow: 40960,
    maxTokens: 8192,
    systemPromptText: 'You are a research agent.',
    toolCount: 10,
  });
  assert.equal(wide.effectiveMaxTokens, 8192);
  assert.equal(wide.maxToolResultBytes, 20000);
});

test('computeContextBudgets leaves room for pi clamp margin and the advertised max_tokens', () => {
  const PI_MARGIN = 4096;
  for (const [contextWindow, toolCount, toolsTokens] of [[12288, 12, null], [12288, 5, 1600], [40960, 12, null]]) {
    const b = computeContextBudgets({ contextWindow, maxTokens: 8192, systemPromptText: 'You are a research agent.', toolCount, toolsTokens });
    assert.ok(b.systemOverhead + b.messageBudget + b.effectiveMaxTokens + PI_MARGIN <= contextWindow, `over budget at ctx ${contextWindow}`);
    assert.ok(b.effectiveMaxTokens >= 1500, `too little output room at ctx ${contextWindow}`);
  }
  const noTools = computeContextBudgets({ contextWindow: 12288, maxTokens: 8192, systemPromptText: 'You are a research agent.', toolCount: 0, toolsTokens: 0 });
  const withTools = computeContextBudgets({ contextWindow: 12288, maxTokens: 8192, systemPromptText: 'You are a research agent.', toolCount: 5, toolsTokens: 1600 });
  assert.ok(noTools.messageBudget > withTools.messageBudget);
});

test('estimateTextTokens distinguishes ASCII prose/JSON from CJK UTF-8', () => {
  const ascii = 'a'.repeat(3200);
  const cjk = '深'.repeat(1000); // 3000 UTF-8 bytes
  assert.equal(estimateTextTokens(ascii), 1000);
  assert.equal(estimateTextTokens(cjk), 1500);
});

test('computeDeadlines leaves synthesis headroom before hard abort', () => {
  const full = computeDeadlines(510000);
  assert.equal(full.hardTimeoutMs, 510000);
  assert.ok(full.wrapUpMs >= 360000 && full.wrapUpMs <= 465000, `unexpected wrapUpMs ${full.wrapUpMs}`);
  assert.ok(full.hardTimeoutMs - full.wrapUpMs >= 45000);

  const afterQueue = computeDeadlines(390000);
  assert.equal(afterQueue.hardTimeoutMs, 390000);
  assert.ok(afterQueue.hardTimeoutMs - afterQueue.wrapUpMs >= 45000);

  const short = computeDeadlines(10000);
  assert.equal(short.hardTimeoutMs, 10000);
  assert.ok(short.wrapUpMs > 0 && short.wrapUpMs < short.hardTimeoutMs);
});

test('truncateMiddle preserves UTF-8 code points and head/tail markers', () => {
  const cjk = '深度搜索测试内容'.repeat(600);
  const out = truncateMiddle(cjk, 1200);
  assert.ok(Buffer.byteLength(out, 'utf8') <= 1200);
  assert.ok(out.includes('truncated to fit context window'));
  assert.ok(!out.includes('\uFFFD'), 'must not break UTF-8 characters');
  assert.ok(out.startsWith('深度搜索'));
  assert.ok(out.endsWith('测试内容'));
});

test('capToolResultContent passes small outputs unchanged and caps oversized 20KB MCP reads', () => {
  const small = [{ type: 'text', text: 'short result' }];
  const r1 = capToolResultContent(small, 6000);
  assert.equal(r1.truncated, false);
  assert.equal(r1.content, small);

  const huge = [{ type: 'text', text: 'A'.repeat(20000) }];
  const r2 = capToolResultContent(huge, 6000);
  assert.equal(r2.truncated, true);
  assert.ok(Buffer.byteLength(r2.content[0].text, 'utf8') <= 6000);
  assert.ok(r2.content[0].text.includes('truncated to fit context window'));
});

test('fitMessagesToBudget returns null when under budget (KV cache preserved)', () => {
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: 'What is Jina Reader?' }] },
    { role: 'assistant', content: [{ type: 'toolCall', name: 'search_web', arguments: { query: 'Jina Reader' } }] },
    { role: 'toolResult', toolName: 'search_web', content: [{ type: 'text', text: 'Jina Reader converts URLs to Markdown.' }] },
  ];
  assert.equal(fitMessagesToBudget(msgs, 7500), null);
});

test('fitMessagesToBudget compacts older tool results first and keeps latest turn intact', () => {
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: 'Compare recent embedding models.' }] },
    { role: 'assistant', content: [{ type: 'toolCall', name: 'read_url', arguments: { url: 'https://example.com/1' } }] },
    { role: 'toolResult', toolName: 'read_url', content: [{ type: 'text', text: 'OLD_ONE '.repeat(1500) }] },
    { role: 'assistant', content: [{ type: 'toolCall', name: 'read_url', arguments: { url: 'https://example.com/2' } }] },
    { role: 'toolResult', toolName: 'read_url', content: [{ type: 'text', text: 'OLD_TWO '.repeat(1500) }] },
    { role: 'assistant', content: [{ type: 'toolCall', name: 'read_url', arguments: { url: 'https://example.com/3' } }] },
    { role: 'toolResult', toolName: 'read_url', content: [{ type: 'text', text: 'LATEST_RESULT_PAYLOAD' }] },
  ];
  const budget = 4000;
  assert.ok(estimateMessagesTokens(msgs) > budget);
  const fitted = fitMessagesToBudget(msgs, budget);
  assert.ok(fitted);
  assert.ok(estimateMessagesTokens(fitted) <= budget);
  assert.equal(fitted[fitted.length - 1].content[0].text, 'LATEST_RESULT_PAYLOAD');
  assert.ok(fitted[2].content[0].text.includes('earlier tool output compacted'));
  // Original messages must not be mutated in place.
  assert.ok(msgs[2].content[0].text.length > 5000);
});

test('fitMessagesToBudget shrinks parallel tool results in current turn to stay under 12288 budget', () => {
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: 'Research 4 pages in parallel.' }] },
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', name: 'read_url', arguments: { url: 'https://a.test' } },
        { type: 'toolCall', name: 'read_url', arguments: { url: 'https://b.test' } },
        { type: 'toolCall', name: 'read_url', arguments: { url: 'https://c.test' } },
        { type: 'toolCall', name: 'read_url', arguments: { url: 'https://d.test' } },
      ],
    },
    { role: 'toolResult', toolName: 'read_url', content: [{ type: 'text', text: 'Page A content. '.repeat(600) }] },
    { role: 'toolResult', toolName: 'read_url', content: [{ type: 'text', text: 'Page B content. '.repeat(600) }] },
    { role: 'toolResult', toolName: 'read_url', content: [{ type: 'text', text: 'Page C content. '.repeat(600) }] },
    { role: 'toolResult', toolName: 'read_url', content: [{ type: 'text', text: 'Page D content. '.repeat(600) }] },
  ];
  const { messageBudget } = computeContextBudgets({ contextWindow: 12288, maxTokens: 8192, toolCount: 10 });
  assert.ok(estimateMessagesTokens(msgs) > messageBudget);
  const fitted = fitMessagesToBudget(msgs, messageBudget);
  assert.ok(fitted);
  assert.ok(estimateMessagesTokens(fitted) <= messageBudget, `got ${estimateMessagesTokens(fitted)} > ${messageBudget}`);
  assert.equal(fitted.length, msgs.length);
});

test('fitMessagesToBudget trims huge single user prompt without crashing', () => {
  const hugePrompt = 'Long pasted document text with numbers 12345. '.repeat(1500);
  const msgs = [{ role: 'user', content: [{ type: 'text', text: hugePrompt }] }];
  const budget = 7000;
  assert.ok(estimateTextTokens(hugePrompt) > budget);
  const fitted = fitMessagesToBudget(msgs, budget);
  assert.ok(fitted);
  assert.ok(estimateMessagesTokens(fitted) <= budget);
  assert.ok(fitted[0].content[0].text.includes('truncated to fit context window'));
});
