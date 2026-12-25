// One Pi SDK session per request. Pi runs the research loop, its native MCP extension calls Jina,
// and its built-in read/bash/edit/write tools use a throwaway cwd per request. No keys live in env
// for bash: the backend key is bound in ModelRuntime and the Jina key in the MCP config closure.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAgentSession,
  createBashToolDefinition,
  createMcpExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { REPO_ROOT } from './config.mjs';

const MCP_TEMPLATE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.pi', 'mcp.json'), 'utf8'));
const REQUEST_TIMEOUT_MS = 600000;
const IMAGE_RESIZE = { maxWidth: 1280, maxHeight: 1280, maxBytes: 1500000, jpegQuality: 80 };

function stripToolPrefix(name) {
  return String(name || '').replace(/^mcp__jina__/, '');
}

function oneLine(s, max) {
  const flat = String(s).replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max) + '…' : flat;
}

function resultText(result) {
  if (result == null) return '';
  if (typeof result === 'string') return result;
  if (Array.isArray(result.content)) {
    return result.content
      .map((c) => (typeof c === 'string' ? c : c?.type === 'text' ? c.text || '' : ''))
      .join('\n');
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

function publicToolArgs(name, args) {
  if (!args || typeof args !== 'object') return {};
  if (/^(search_web|search_arxiv|search_ssrn|search_jina_blog|search_images)$/.test(name)) {
    const out = {};
    for (const k of ['query', 'q', 'num', 'tbs']) if (args[k] != null) out[k] = args[k];
    return out;
  }
  if (/^(read_url|capture_screenshot_url|extract_pdf|guess_datetime_url)$/.test(name)) {
    return args.url ? { url: args.url } : {};
  }
  if (name === 'sort_by_relevance' || name === 'deduplicate_strings') return {};
  return {};
}

function mcpConfigFor({ jinaKey, vision, url }) {
  const base = MCP_TEMPLATE.mcpServers?.jina || {};
  const toolExposure = { ...(base.toolExposure || {}), primer: 'hidden' };
  if (!vision) {
    for (const name of ['search_images', 'capture_screenshot_url', 'extract_pdf']) {
      toolExposure[name] = 'hidden';
    }
  }
  return {
    servers: [
      {
        name: 'jina',
        source: '.pi/mcp.json',
        config: {
          ...base,
          url: url || base.url,
          headers: { ...(base.headers || {}), Authorization: `Bearer ${jinaKey}` },
          toolExposure,
        },
      },
    ],
    autoEnableCodemode: false,
    errors: [],
  };
}

export function composeSystemPrompt(systemPromptText, callerSystemText = null) {
  return [
    String(systemPromptText || '').trim(),
    callerSystemText ? String(callerSystemText).trim() : '',
    `Current UTC date: ${new Date().toISOString().slice(0, 10)}`,
  ].filter(Boolean).join('\n\n');
}

function scrubEnv(ctx) {
  const env = { ...ctx.env };
  for (const key of Object.keys(env)) {
    if (/^(JINA_|DIPSEARCH_)/.test(key)) delete env[key];
  }
  return { ...ctx, env };
}

export async function createAgent(config) {
  const runtime = await ModelRuntime.create({
    authPath: path.join(os.tmpdir(), 'dipsearch-empty-auth.json'),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  runtime.registerProvider('dipsearch', {
    name: 'dipsearch',
    api: 'openai-completions',
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    authHeader: true,
    models: [
      {
        type: 'chat',
        id: config.modelName,
        name: config.label,
        reasoning: false,
        input: config.vision ? ['text', 'image'] : ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: config.contextWindow,
        maxTokens: config.maxTokens,
        compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
        ...(config.vision ? { inputLimits: { images: { resize: IMAGE_RESIZE } } } : {}),
      },
    ],
  });
  const baseModel = runtime.getModel('dipsearch', config.modelName);
  if (!baseModel) throw new Error(`model ${config.modelName} was not registered`);

  function run({
    jinaKey,
    promptText,
    images,
    systemPromptText,
    callerSystemText,
    imageMaxEdge,
    jinaMcpUrl,
    onTrace,
    timeoutMs = REQUEST_TIMEOUT_MS,
  }) {
    const startedAt = Date.now();
    const reqDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dipsearch-'));
    const state = {
      trace: '',
      traceEvents: [],
      finalText: '',
      lastAssistantStopReason: null,
      lastErrorMessage: null,
      toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      aborted: false,
      finished: false,
      pendingTool: new Map(),
    };
    let session = null;
    let unsubscribe = null;
    let timeoutTimer = null;

    const promise = (async () => {
      try {
        const model =
          config.vision && imageMaxEdge
            ? {
                ...baseModel,
                inputLimits: {
                  images: {
                    resize: {
                      ...IMAGE_RESIZE,
                      maxWidth: imageMaxEdge,
                      maxHeight: imageMaxEdge,
                    },
                  },
                },
              }
            : baseModel;
        const settingsManager = SettingsManager.inMemory({
          defaultTools: config.localTools ? ['read', 'bash', 'edit', 'write'] : [],
          compaction: {
            enabled: true,
            reserveTokens: Math.min(8192, Math.floor(config.contextWindow * 0.2)),
            keepRecentTokens: Math.min(12288, Math.floor(config.contextWindow * 0.3)),
          },
          images: { autoResize: true },
        });
        const mcpConfig = mcpConfigFor({ jinaKey, vision: config.vision, url: jinaMcpUrl });
        const fullPrompt = composeSystemPrompt(systemPromptText, callerSystemText);
        const loader = new DefaultResourceLoader({
          cwd: reqDir,
          agentDir: reqDir,
          settingsManager,
          extensionFactories: [
            (pi) => {
              pi.on('before_agent_start', () => ({ systemPrompt: fullPrompt }));
            },
            createMcpExtension({ loadConfig: () => mcpConfig, logPath: path.join(reqDir, 'mcp.log') }),
          ],
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          systemPrompt: fullPrompt,
          appendSystemPromptOverride: () => [],
        });
        await loader.reload();
        const built = await createAgentSession({
          cwd: reqDir,
          agentDir: reqDir,
          model,
          thinkingLevel: config.thinkingLevel || 'off',
          modelRuntime: runtime,
          resourceLoader: loader,
          settingsManager,
          sessionManager: SessionManager.inMemory(reqDir),
          ...(config.localTools
            ? {
                customTools: [createBashToolDefinition(reqDir, { exposeSessionEnvironment: false, spawnHook: scrubEnv })],
              }
            : { noTools: 'builtin', customTools: [] }),
        });
        session = built.session;

        const emitTrace = (text, structured) => {
          if (text) {
            state.trace += text;
            onTrace?.(text, structured || null);
          }
          if (structured) state.traceEvents.push(structured);
        };
        const usageOf = (msg) => {
          const u = msg?.usage;
          if (!u || typeof u !== 'object') return;
          if (Number.isFinite(u.input)) state.usage.input += u.input;
          if (Number.isFinite(u.output)) state.usage.output += u.output;
          if (Number.isFinite(u.cacheRead)) state.usage.cacheRead += u.cacheRead;
          if (Number.isFinite(u.cacheWrite)) state.usage.cacheWrite += u.cacheWrite;
        };

        unsubscribe = session.subscribe((rec) => {
          if (rec.type === 'message_update') {
            const ev = rec.assistantMessageEvent;
            if (ev?.type === 'thinking_delta' && ev.delta) emitTrace(ev.delta, null);
            return;
          }
          if (rec.type === 'tool_execution_start') {
            state.toolCalls += 1;
            const name = stripToolPrefix(rec.toolName);
            const safeArgs = publicToolArgs(name, rec.args);
            let argsStr = '';
            try {
              argsStr = JSON.stringify(safeArgs);
            } catch {
              argsStr = '{}';
            }
            if (argsStr.length > 300) argsStr = argsStr.slice(0, 300) + '…';
            emitTrace(`\n→ ${name} ${argsStr}\n`, { type: 'tool_start', name, args: safeArgs });
            state.pendingTool.set(rec.toolCallId, { name, startedAt: Date.now() });
            return;
          }
          if (rec.type === 'tool_execution_end') {
            const name = stripToolPrefix(rec.toolName) || state.pendingTool.get(rec.toolCallId)?.name || 'tool';
            const duration = Number.isFinite(rec.durationMs)
              ? rec.durationMs
              : Date.now() - (state.pendingTool.get(rec.toolCallId)?.startedAt || Date.now());
            state.pendingTool.delete(rec.toolCallId);
            const ok = !rec.isError;
            const txt = resultText(rec.result);
            const size = typeof txt === 'string' ? txt.length : String(txt).length;
            emitTrace(`← ${duration}ms ${ok ? 'ok' : 'error'} ${size} chars\n`, {
              type: 'tool_end',
              name,
              ok,
              durationMs: duration,
              chars: size,
            });
            return;
          }
          if (rec.type === 'message_end') {
            const msg = rec.message;
            if (msg?.role !== 'assistant') return;
            usageOf(msg);
            if (msg.stopReason) state.lastAssistantStopReason = msg.stopReason;
            let text = '';
            if (typeof msg.content === 'string') text = msg.content;
            else if (Array.isArray(msg.content)) {
              text = msg.content
                .filter((b) => b?.type === 'text' && typeof b.text === 'string')
                .map((b) => b.text)
                .join('');
            }
            if (text.trim()) state.finalText = text;
            if (msg.stopReason === 'error' && msg.errorMessage) state.lastErrorMessage = msg.errorMessage;
          }
        });

        await session.bindExtensions({});
        timeoutTimer = setTimeout(() => {
          state.aborted = true;
          session?.abort().catch(() => {});
        }, timeoutMs);
        timeoutTimer.unref?.();

        await session.prompt(promptText, images && images.length ? { images } : undefined);
        if (state.lastErrorMessage && !state.finalText && state.lastAssistantStopReason === 'error') {
          throw new Error(state.lastErrorMessage);
        }
        state.finished = true;
        return resultPayload();
      } catch (e) {
        state.finished = true;
        throw e instanceof Error ? e : new Error(String(e));
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        unsubscribe?.();
        try {
          await session?.extensionRunner?.emit({ type: 'session_shutdown', reason: 'quit' });
        } catch {}
        try {
          session?.dispose();
        } catch {}
        try {
          fs.rmSync(reqDir, { recursive: true, force: true });
        } catch {}
      }
    })();

    function resultPayload() {
      const total = state.usage.input + state.usage.output + state.usage.cacheRead + state.usage.cacheWrite;
      return {
        finalText: state.finalText,
        trace: state.trace,
        traceEvents: state.traceEvents,
        stopReason: state.lastAssistantStopReason === 'length' ? 'length' : 'stop',
        rawStopReason: state.lastAssistantStopReason,
        aborted: state.aborted,
        toolCalls: state.toolCalls,
        usage: { ...state.usage, total },
        durationMs: Date.now() - startedAt,
      };
    }

    function abort() {
      if (state.finished) return;
      state.aborted = true;
      session?.abort().catch(() => {});
    }

    return { promise, abort };
  }

  return { run };
}

export { stripToolPrefix };
