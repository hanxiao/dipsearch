import test from 'node:test';
import assert from 'node:assert/strict';
import { mcpConfigFor } from '../src/agent.mjs';
import { loadConfig, readRepoFile } from '../src/config.mjs';

const configFor = (options) => mcpConfigFor({ jinaKey: 'k', ...options }).servers[0].config;
const excluded = (url) => new URL(url).searchParams.get('exclude_tools').split(',');

test('deep_research is excluded once from any MCP URL, and other parameters survive', () => {
  const base = 'https://mcp.jina.ai/v1';
  for (const [url, tools] of [
    [undefined, ['deep_research']],
    ['https://example.com/mcp', ['deep_research']],
    [`${base}?safety_filter=on&exclude_tools=decide,security_check`, ['decide', 'security_check', 'deep_research']],
    [`${base}?safety_filter=on&exclude_tools=deep_research&exclude_tools=decide`, ['deep_research', 'decide']],
    [`${base}?safety_filter=on&exclude_tools=decide&exclude_tools=deep_research`, ['decide', 'deep_research']],
  ]) {
    const out = configFor({ url }).url;
    assert.deepEqual(excluded(out), tools);
    assert.equal(configFor({ url: out }).url, out);
    if (url?.includes('safety_filter')) assert.equal(new URL(out).searchParams.get('safety_filter'), 'on');
  }
  assert.ok(!readRepoFile('.pi/mcp.json').includes('safety_filter'));
});

test('research tools are direct, the rest hidden, and image tools follow the request', () => {
  const visual = ['search_images', 'capture_screenshot_url', 'extract_pdf'];
  for (const showImageTools of [false, true]) {
    const { exposure, toolExposure, headers } = configFor({ showImageTools });
    assert.equal(headers.Authorization, 'Bearer k');
    assert.equal(exposure, 'direct');
    for (const name of ['search_web', 'read_url', 'search_arxiv', 'search_ssrn', 'search_jina_blog']) assert.equal(toolExposure[name], undefined, name);
    for (const name of ['deep_research', 'sort_by_relevance', 'deduplicate_strings', 'guess_datetime_url', 'decide', 'security_check', 'primer']) assert.equal(toolExposure[name], 'hidden', name);
    for (const name of visual) assert.equal(toolExposure[name], showImageTools ? 'direct' : 'hidden', name);
  }
});

test('local tools are off unless DIPSEARCH_LOCAL_TOOLS=1', (t) => {
  const saved = process.env.DIPSEARCH_LOCAL_TOOLS;
  t.after(() => { if (saved === undefined) delete process.env.DIPSEARCH_LOCAL_TOOLS; else process.env.DIPSEARCH_LOCAL_TOOLS = saved; });
  delete process.env.DIPSEARCH_LOCAL_TOOLS;
  assert.equal(loadConfig().localTools, false);
  process.env.DIPSEARCH_LOCAL_TOOLS = '1';
  assert.equal(loadConfig().localTools, true);
});
