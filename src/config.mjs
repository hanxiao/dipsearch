// One active model, picked by DIPSEARCH_MODEL from the recipes in deploy/models.json. Env overrides everything.
import fs from 'node:fs';

export const readRepoFile = (name) => fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

const { env } = process;
const bool = (name, fallback) => (env[name] ? /^(1|true|yes|on)$/i.test(env[name]) : fallback);
const num = (name, fallback, min) => Math.max(min, Number(env[name]) || fallback);

export function loadConfig() {
  const { defaultModel, variants } = JSON.parse(readRepoFile('deploy/models.json'));
  const modelId = env.DIPSEARCH_MODEL || defaultModel;
  const model = variants[modelId];
  if (!model) throw new Error(`unknown DIPSEARCH_MODEL: ${modelId} (available: ${Object.keys(variants).join(', ')})`);
  const baseUrl = (env.DIPSEARCH_BASE_URL || '').trim().replace(/\/+$/, '');
  return {
    modelId, label: model.label, aa_v5: model.aa_v5,
    baseUrl: baseUrl && !baseUrl.endsWith('/v1') ? `${baseUrl}/v1` : baseUrl,
    apiKey: env.DIPSEARCH_BACKEND_KEY || '',
    contextWindow: num('DIPSEARCH_CONTEXT_WINDOW', model.contextWindow, 4096),
    maxTokens: num('DIPSEARCH_MAX_TOKENS', 8192, 256),
    slots: num('DIPSEARCH_SLOTS', 4, 1),
    vision: bool('DIPSEARCH_VISION', model.vision),
    thinkingLevel: env.DIPSEARCH_THINKING || 'off',
    localTools: bool('DIPSEARCH_LOCAL_TOOLS', false),
    guard: env.DIPSEARCH_GUARD_MODE !== 'off',
    jinaMcpUrl: env.JINA_MCP_URL || JSON.parse(readRepoFile('.pi/mcp.json')).mcpServers.jina.url,
    maxTurns: num('DIPSEARCH_MAX_TURNS', 16, 1),
    queueTimeoutMs: num('DIPSEARCH_QUEUE_TIMEOUT_MS', 120000, 1000),
    requestTimeoutMs: num('DIPSEARCH_REQUEST_TIMEOUT_MS', 510000, 10000),
    host: env.DIPSEARCH_HOST || '127.0.0.1',
    port: num('DIPSEARCH_PORT', 8091, 1),
  };
}
