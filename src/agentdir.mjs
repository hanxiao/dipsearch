// Materializes a throwaway Pi agent dir per request. Keys are never written to disk:
// mcp.json references ${JINA_API_KEY} and models.json references $DIPSEARCH_BACKEND_KEY,
// both supplied through the child process env.
import fs from 'node:fs';
import path from 'node:path';

export const JINA_TOOLS_VISION = [
  'search_web',
  'read_url',
  'search_arxiv',
  'search_ssrn',
  'search_jina_blog',
  'search_images',
  'capture_screenshot_url',
  'extract_pdf',
  'sort_by_relevance',
  'deduplicate_strings',
  'guess_datetime_url',
  'primer',
];

export const JINA_TOOLS_TEXT = JINA_TOOLS_VISION.filter(
  (t) => t !== 'search_images' && t !== 'capture_screenshot_url',
);

export function buildMcpConfig(jinaMcpUrl, vision) {
  const allowed = vision ? JINA_TOOLS_VISION : JINA_TOOLS_TEXT;
  const toolExposure = {
    '*': 'hidden',
    decide: 'hidden',
    security_check: 'hidden',
    search_images: 'hidden',
    capture_screenshot_url: 'hidden',
  };
  for (const name of allowed) toolExposure[name] = 'direct';
  return {
    mcpServers: {
      jina: {
        url: jinaMcpUrl,
        headers: { Authorization: 'Bearer ${JINA_API_KEY}' },
        exposure: 'direct',
        toolExposure,
      },
    },
    autoEnableCodemode: false,
  };
}

export function buildModelsConfig(variants, imageMaxEdge) {
  const list = Object.values(variants);
  const models = list.map((v) => {
    const entry = {
      id: v.id,
      name: v.label,
      baseUrl: v.baseUrl,
      reasoning: false,
      input: v.vision ? ['text', 'image'] : ['text'],
      contextWindow: v.contextWindow,
      maxTokens: v.maxTokens,
      compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
    };
    if (v.vision) {
      const edge = imageMaxEdge || 1280;
      entry.inputLimits = {
        images: {
          resize: {
            maxWidth: edge,
            maxHeight: edge,
            maxBytes: 1500000,
            jpegQuality: 80,
          },
        },
      };
    }
    return entry;
  });
  return {
    providers: {
      dipsearch: {
        name: 'dipsearch',
        api: 'openai-completions',
        apiKey: '$DIPSEARCH_BACKEND_KEY',
        authHeader: true,
        baseUrl: list[0]?.baseUrl,
        compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
        models,
      },
    },
  };
}

export function buildSettingsConfig() {
  return {
    defaultTools: [],
    packages: [],
    skills: [],
    compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 16384 },
    images: { autoResize: true },
  };
}

export function materializeAgentDir(reqRoot, { config, variantId, imageMaxEdge, callerSystemText }) {
  const cwd = path.join(reqRoot, 'cwd');
  const agentDir = path.join(reqRoot, 'agent');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });

  fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify(buildSettingsConfig(), null, 2));
  fs.writeFileSync(
    path.join(agentDir, 'mcp.json'),
    JSON.stringify(buildMcpConfig(config.jinaMcpUrl, Boolean(config.variants[variantId]?.vision)), null, 2),
  );
  fs.writeFileSync(
    path.join(agentDir, 'models.json'),
    JSON.stringify(buildModelsConfig(config.variants, imageMaxEdge), null, 2),
  );

  let appendSystemPath = null;
  if (callerSystemText) {
    appendSystemPath = path.join(agentDir, 'APPEND_SYSTEM.md');
    fs.writeFileSync(appendSystemPath, callerSystemText, 'utf8');
  }
  return { cwd, agentDir, appendSystemPath };
}
