import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mcpConfigFor } from '../src/agent.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'jina_testcallerkey1234567890';

const excludedTools = (url) => (new URL(url).searchParams.get('exclude_tools') || '').split(/[\s,]+/).filter(Boolean);

test('.pi/mcp.json hides and excludes deep_research', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, '.pi', 'mcp.json'), 'utf8'));
  const jina = cfg.mcpServers.jina;
  const url = new URL(jina.url);
  assert.equal(url.origin + url.pathname, 'https://mcp.jina.ai/v1');
  assert.equal(url.searchParams.get('safety_filter'), 'on');
  assert.deepEqual(excludedTools(jina.url), ['deep_research']);
  assert.equal(jina.toolExposure.deep_research, 'hidden');
  assert.equal(jina.toolExposure.security_check, 'hidden');
});

test('mcpConfigFor default hides deep_research and keeps security_check enabled', () => {
  const { servers } = mcpConfigFor({ jinaKey: KEY, vision: true });
  const { config } = servers[0];
  assert.equal(config.toolExposure.deep_research, 'hidden');
  assert.equal(config.toolExposure.security_check, 'hidden');
  const url = new URL(config.url);
  assert.equal(url.searchParams.get('safety_filter'), 'on');
  assert.deepEqual(excludedTools(config.url), ['deep_research']);
  assert.ok(!excludedTools(config.url).includes('security_check'));
  assert.equal(config.headers.Authorization, `Bearer ${KEY}`);
});

test('mcpConfigFor override URL gets deep_research without dropping safety_filter', () => {
  const { servers } = mcpConfigFor({ jinaKey: KEY, vision: true, url: 'https://mcp.jina.ai/v1?safety_filter=on' });
  const url = new URL(servers[0].config.url);
  assert.equal(url.searchParams.get('safety_filter'), 'on');
  assert.deepEqual(excludedTools(servers[0].config.url), ['deep_research']);
  assert.equal(servers[0].config.toolExposure.deep_research, 'hidden');
});

test('mcpConfigFor bare override URL adds the exclusion', () => {
  const { servers } = mcpConfigFor({ jinaKey: KEY, vision: true, url: 'https://example.com/mcp' });
  const config = servers[0].config;
  assert.equal(new URL(config.url).searchParams.get('exclude_tools'), 'deep_research');
  assert.equal(config.toolExposure.deep_research, 'hidden');
  assert.equal(config.toolExposure.security_check, 'hidden');
});

test('mcpConfigFor preserves existing exclude_tools entries and does not duplicate', () => {
  for (const url of [
    'https://mcp.jina.ai/v1?safety_filter=on&exclude_tools=decide,security_check',
    'https://mcp.jina.ai/v1?safety_filter=on&exclude_tools=deep_research&exclude_tools=decide',
    'https://mcp.jina.ai/v1?safety_filter=on&exclude_tools=decide&exclude_tools=deep_research',
  ]) {
    const { servers } = mcpConfigFor({ jinaKey: KEY, vision: true, url });
    const out = servers[0].config.url;
    const parsed = new URL(out);
    assert.equal(parsed.searchParams.get('safety_filter'), 'on');
    const tools = excludedTools(out);
    assert.equal(tools.filter((t) => t === 'deep_research').length, 1, out);
    assert.ok(tools.includes('decide'), out);
  }
  const once = mcpConfigFor({ jinaKey: KEY, vision: true, url: 'https://mcp.jina.ai/v1?exclude_tools=decide,security_check' });
  const tools = excludedTools(once.servers[0].config.url);
  assert.deepEqual(tools, ['decide', 'security_check', 'deep_research']);
});

test('mcpConfigFor vision off hides image tools and still hides deep_research', () => {
  const { servers } = mcpConfigFor({ jinaKey: KEY, vision: false });
  const te = servers[0].config.toolExposure;
  assert.equal(te.deep_research, 'hidden');
  for (const name of ['search_images', 'capture_screenshot_url', 'extract_pdf']) assert.equal(te[name], 'hidden');
  assert.equal(te.security_check, 'hidden');
  assert.ok(!excludedTools(servers[0].config.url).includes('security_check'));
});

test('mcpConfigFor keeps security_check callable and exclusion idempotent across inputs', () => {
  const first = mcpConfigFor({ jinaKey: KEY, vision: true }).servers[0].config.url;
  const second = mcpConfigFor({ jinaKey: KEY, vision: true, url: first }).servers[0].config.url;
  assert.equal(second, first);
  assert.deepEqual(excludedTools(second), ['deep_research']);
});
