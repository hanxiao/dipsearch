// Single active model, configured through .env / process env. deploy/models.json is the catalog of
// tuned L4 recipes; DIPSEARCH_MODEL picks one and DIPSEARCH_BASE_URL points at its llama-server.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG_PATH = path.join(REPO_ROOT, 'deploy', 'models.json');

function normalizeBaseUrl(baseUrl) {
  let u = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!u) return u;
  if (!/\/v1$/.test(u)) u += '/v1';
  return u;
}

function envBool(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  return /^(1|true|yes|on)$/i.test(raw);
}

export function loadConfig() {
  const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  const models = catalog.models || catalog.variants || {};
  const modelId = process.env.DIPSEARCH_MODEL || catalog.defaultModel || Object.keys(models)[0];
  const meta = models[modelId];
  if (!meta) {
    throw new Error(`unknown DIPSEARCH_MODEL: ${modelId} (available: ${Object.keys(models).join(', ')})`);
  }
  const envBase = process.env[`DIPSEARCH_BASE_URL_${modelId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`];
  const baseUrl = normalizeBaseUrl(process.env.DIPSEARCH_BASE_URL || envBase || '');
  return {
    id: modelId,
    modelId,
    modelName: meta.modelName || modelId,
    label: meta.label || modelId,
    baseUrl,
    apiKey: process.env.DIPSEARCH_BACKEND_KEY || '',
    contextWindow: Math.max(4096, Number(process.env.DIPSEARCH_CONTEXT_WINDOW) || meta.contextWindow || 40960),
    maxTokens: Math.max(256, Number(process.env.DIPSEARCH_MAX_TOKENS) || meta.maxTokens || 8192),
    vision: envBool('DIPSEARCH_VISION', Boolean(meta.vision)),
    slots: Math.max(1, Number(process.env.DIPSEARCH_SLOTS) || meta.slots || 4),
    aa_v5: meta.aa_v5 ?? null,
    thinkingLevel: process.env.DIPSEARCH_THINKING || 'off',
    jinaMcpUrl: process.env.JINA_MCP_URL || null,
    localTools: envBool('DIPSEARCH_LOCAL_TOOLS', true),
    compat: envBool('DIPSEARCH_COMPAT', false),
    devUi: envBool('DIPSEARCH_DEV_UI', !envBool('DIPSEARCH_COMPAT', false)),
    guardMode: process.env.DIPSEARCH_GUARD_MODE || 'enforce',
    queueTimeoutMs: Math.max(1000, Number(process.env.DIPSEARCH_QUEUE_TIMEOUT_MS) || 120000),
    host: process.env.DIPSEARCH_HOST || '127.0.0.1',
    port: Number(process.env.DIPSEARCH_PORT || 8091),
  };
}
