// Config: config/backends.json when present, otherwise environment variables.
// Shape: { "apiKey": "...", "variants": { "<id>": { label, baseUrl, modelName,
//   contextWindow, maxTokens, vision, slots, aa_v5 } } }
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CONFIG_PATH = process.env.DIPSEARCH_CONFIG || path.join(REPO_ROOT, 'config', 'backends.json');

const DEFAULTS = {
  'muse-glimmer-1.5-30b': {
    label: 'Muse-Glimmer-1.5-30B',
    modelName: 'muse-glimmer-1.5-30b',
    contextWindow: 131072,
    maxTokens: 8192,
    vision: false,
    slots: 4,
    aa_v5: 34,
  },
  'qwen4-35b-a3b': {
    label: 'Qwen4-35B-A3B',
    modelName: 'qwen4-35b-a3b',
    contextWindow: 131072,
    maxTokens: 8192,
    vision: true,
    slots: 4,
    aa_v5: null,
  },
  'nanbeige4.3-3b': {
    label: 'Nanbeige4.3-3B',
    modelName: 'nanbeige4.3-3b',
    contextWindow: 131072,
    maxTokens: 8192,
    vision: false,
    slots: 4,
    aa_v5: null,
  },
};

function envBaseUrl(id) {
  const key = `DIPSEARCH_BASE_URL_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  return process.env[key];
}

export function normalizeBaseUrl(baseUrl) {
  let u = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!u) return u;
  if (!/\/v1$/.test(u)) u += '/v1';
  return u;
}

function normalizeVariant(id, raw = {}) {
  const def = DEFAULTS[id] || {};
  const merged = { ...def, ...raw };
  return {
    id,
    label: merged.label || id,
    modelName: merged.modelName || id,
    baseUrl: normalizeBaseUrl(merged.baseUrl),
    contextWindow: Number(merged.contextWindow) || 131072,
    maxTokens: Number(merged.maxTokens) || 8192,
    vision: Boolean(merged.vision),
    slots: Math.max(1, Number(merged.slots) || 4),
    aa_v5: merged.aa_v5 ?? null,
  };
}

export function loadConfig() {
  let file = null;
  if (fs.existsSync(CONFIG_PATH)) {
    file = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  }
  const variants = {};
  if (file && file.variants && typeof file.variants === 'object') {
    for (const [id, raw] of Object.entries(file.variants)) {
      variants[id] = normalizeVariant(id, raw);
    }
  } else {
    for (const id of Object.keys(DEFAULTS)) {
      const baseUrl = envBaseUrl(id);
      if (baseUrl) variants[id] = normalizeVariant(id, { baseUrl });
    }
  }
  const apiKey = process.env.DIPSEARCH_BACKEND_KEY || file?.apiKey || '';
  return {
    variants,
    apiKey,
    jinaMcpUrl: process.env.JINA_MCP_URL || 'https://mcp.jina.ai/v1',
    host: process.env.DIPSEARCH_HOST || '127.0.0.1',
    port: Number(process.env.DIPSEARCH_PORT || 8091),
    piBin: process.env.DIPSEARCH_PI_BIN || 'pi',
  };
}
