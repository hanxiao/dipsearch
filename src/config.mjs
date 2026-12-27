// Single active model from .env / process env. deploy/models.json holds the tuned L4 recipes;
// DIPSEARCH_MODEL picks one and DIPSEARCH_BASE_URL points at its llama-server.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG_PATH = path.join(REPO_ROOT, 'deploy', 'models.json');
const bool = (name, fallback) => (process.env[name] ?? '') === '' ? fallback : /^(1|true|yes|on)$/i.test(process.env[name]);
const num = (name, fallback, min = 0) => Math.max(min, Number(process.env[name]) || fallback);
const baseUrl = (u = String(process.env.DIPSEARCH_BASE_URL || '').trim().replace(/\/+$/, '')) => (u && !/\/v1$/.test(u) ? `${u}/v1` : u);

export function loadConfig() {
  const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  const models = catalog.variants || {};
  const modelId = process.env.DIPSEARCH_MODEL || catalog.defaultModel || Object.keys(models)[0];
  const meta = models[modelId];
  if (!meta) throw new Error(`unknown DIPSEARCH_MODEL: ${modelId} (available: ${Object.keys(models).join(', ')})`);
  return {
    modelId, modelName: meta.modelName || modelId, label: meta.label || modelId, baseUrl: baseUrl(),
    apiKey: process.env.DIPSEARCH_BACKEND_KEY || '',
    contextWindow: num('DIPSEARCH_CONTEXT_WINDOW', meta.contextWindow || 40960, 4096),
    maxTokens: num('DIPSEARCH_MAX_TOKENS', meta.maxTokens || 8192, 256),
    vision: bool('DIPSEARCH_VISION', Boolean(meta.vision)), slots: num('DIPSEARCH_SLOTS', meta.slots || 4, 1),
    aa_v5: meta.aa_v5 ?? null, thinkingLevel: process.env.DIPSEARCH_THINKING || 'off',
    jinaMcpUrl: process.env.JINA_MCP_URL || null, localTools: bool('DIPSEARCH_LOCAL_TOOLS', false),
    guardMode: process.env.DIPSEARCH_GUARD_MODE || 'enforce',
    queueTimeoutMs: num('DIPSEARCH_QUEUE_TIMEOUT_MS', 120000, 1000),
    requestTimeoutMs: num('DIPSEARCH_REQUEST_TIMEOUT_MS', 510000, 10000),
    maxTurns: num('DIPSEARCH_MAX_TURNS', 16, 1),
    host: process.env.DIPSEARCH_HOST || '127.0.0.1', port: Number(process.env.DIPSEARCH_PORT || 8091),
  };
}
