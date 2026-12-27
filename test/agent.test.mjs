import test from 'node:test';
import assert from 'node:assert/strict';
import { mcpConfigFor } from '../src/agent.mjs';
import { loadConfig } from '../src/config.mjs';

const server = (config) => mcpConfigFor(config).servers[0].config;

test('mcpConfigFor hides self-recursive and post-processing tools and drops safety_filter', () => {
  const config = server({ jinaKey: 'k', vision: true, hasImages: false, url: 'https://mcp.jina.ai/v1' });
  const parsed = new URL(config.url);
  assert.equal(parsed.origin + parsed.pathname, 'https://mcp.jina.ai/v1');
  assert.equal(parsed.searchParams.get('safety_filter'), null);
  assert.equal(parsed.searchParams.get('exclude_tools'), 'deep_research');
  for (const name of ['deep_research', 'sort_by_relevance', 'deduplicate_strings', 'guess_datetime_url', 'decide', 'security_check', 'primer']) {
    assert.equal(config.toolExposure[name], 'hidden', name);
  }
  for (const name of ['search_web', 'read_url', 'search_arxiv', 'search_ssrn', 'search_jina_blog']) {
    assert.notEqual(config.toolExposure[name], 'hidden', name);
    assert.equal(config.exposure, 'direct');
  }
});

test('mcpConfigFor exposes image and PDF tools only when the caller attaches an image', () => {
  const visual = ['search_images', 'capture_screenshot_url', 'extract_pdf'];
  for (const [vision, hasImages, expected] of [[true, false, 'hidden'], [true, true, 'direct'], [false, true, 'hidden'], [false, false, 'hidden']]) {
    const config = server({ jinaKey: 'k', vision, hasImages });
    for (const name of visual) assert.equal(config.toolExposure[name], expected, `${name} vision=${vision} hasImages=${hasImages}`);
  }
});

test('loadConfig disables Pi built-in tools by default and honors DIPSEARCH_LOCAL_TOOLS=1', () => {
  const saved = { ...process.env };
  try {
    delete process.env.DIPSEARCH_LOCAL_TOOLS;
    assert.equal(loadConfig().localTools, false);
    process.env.DIPSEARCH_LOCAL_TOOLS = '1';
    assert.equal(loadConfig().localTools, true);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});
