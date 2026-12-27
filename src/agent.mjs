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
import {
  capToolResultContent,
  computeContextBudgets,
  computeDeadlines,
  estimateToolsTokens,
  fitMessagesToBudget,
} from './context.mjs';

const MCP_TEMPLATE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.pi', 'mcp.json'), 'utf8'));
const DEFAULT_REQUEST_TIMEOUT_MS = 510000;
const WRAP_UP_REASON =
  'Research budget reached. Stop calling tools and write the final answer now from the sources already gathered, citing exact URLs.';
const IMAGE_RESIZE = { maxWidth: 1280, maxHeight: 1280, maxBytes: 1500000, jpegQuality: 80 };
const stripToolPrefix = (name) => String(name || '').replace(/^mcp__jina__/, '');

function publicToolArgs(name, args) {
  if (!args || typeof args !== 'object') return {};
  if (/^(search_web|search_arxiv|search_ssrn|search_jina_blog|search_images)$/.test(name)) {
    return Object.fromEntries(['query', 'q', 'num', 'tbs'].filter((k) => args[k] != null).map((k) => [k, args[k]]));
  }
  if (/^(read_url|capture_screenshot_url|extract_pdf|guess_datetime_url)$/.test(name) && args.url) return { url: args.url };
  return {};
}

function excludeDeepResearch(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const existing = parsed.searchParams.getAll('exclude_tools').flatMap((v) => v.split(/[\s,]+/)).filter(Boolean);
    if (!existing.includes('deep_research')) existing.push('deep_research');
    parsed.searchParams.delete('exclude_tools');
    parsed.searchParams.set('exclude_tools', existing.join(','));
    return parsed.toString();
  } catch {
    const sep = rawUrl.includes('?') ? '&' : '?';
    return /[?&]exclude_tools=/.test(rawUrl) ? rawUrl : `${rawUrl}${sep}exclude_tools=deep_research`;
  }
}

const VISUAL_TOOLS = ['search_images', 'capture_screenshot_url', 'extract_pdf'];
const ALWAYS_HIDDEN_TOOLS = ['deep_research', 'sort_by_relevance', 'deduplicate_strings', 'guess_datetime_url'];

export function mcpConfigFor({ jinaKey, vision, hasImages = false, url }) {
  const base = MCP_TEMPLATE.mcpServers?.jina || {};
  const toolExposure = { ...(base.toolExposure || {}) };
  for (const name of ALWAYS_HIDDEN_TOOLS) toolExposure[name] = 'hidden';
  const visualExposure = vision && hasImages ? 'direct' : 'hidden';
  for (const name of VISUAL_TOOLS) toolExposure[name] = visualExposure;
  const config = {
    ...base,
    url: excludeDeepResearch(url || base.url),
    headers: { ...(base.headers || {}), Authorization: `Bearer ${jinaKey}` },
    toolExposure,
  };
  return { servers: [{ name: 'jina', source: '.pi/mcp.json', config }], autoEnableCodemode: false, errors: [] };
}

export function composeSystemPrompt(systemPromptText, callerSystemText = null) {
  const caller = callerSystemText ? String(callerSystemText).trim() : '';
  return [String(systemPromptText || '').trim(), caller, `Current UTC date: ${new Date().toISOString().slice(0, 10)}`]
    .filter(Boolean).join('\n\n');
}

function scrubEnv(ctx) {
  const env = { ...ctx.env };
  for (const key of Object.keys(env)) if (/^(JINA_|DIPSEARCH_)/.test(key)) delete env[key];
  return { ...ctx, env };
}

export async function createAgent(config) {
  const runtime = await ModelRuntime.create({
    authPath: path.join(os.tmpdir(), 'dipsearch-empty-auth.json'),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const baseBudgets = computeContextBudgets({
    contextWindow: config.contextWindow,
    maxTokens: config.maxTokens,
  });
  runtime.registerProvider('dipsearch', {
    name: 'dipsearch',
    api: 'openai-completions',
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    authHeader: true,
    models: [{
      type: 'chat', id: config.modelName, name: config.label, reasoning: true,
      input: config.vision ? ['text', 'image'] : ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: config.contextWindow, maxTokens: baseBudgets.effectiveMaxTokens,
      // The qwen chat template reasons by default; pass enable_thinking from Pi's thinking
      // level so `off` spends the whole output budget on the answer instead of reasoning.
      compat: {
        supportsDeveloperRole: false,
        supportsReasoningEffort: false,
        thinkingFormat: 'chat-template',
        chatTemplateKwargs: { enable_thinking: { $var: 'thinking.enabled' } },
      },
      ...(config.vision ? { inputLimits: { images: { resize: IMAGE_RESIZE } } } : {}),
    }],
  });
  const model = runtime.getModel('dipsearch', config.modelName);
  if (!model) throw new Error(`model ${config.modelName} was not registered`);

  function run({
    jinaKey, promptText, images, systemPromptText, callerSystemText, jinaMcpUrl, onTrace,
    timeoutMs = config.requestTimeoutMs || DEFAULT_REQUEST_TIMEOUT_MS,
    maxTurns = config.maxTurns || 16,
  }) {
    const startedAt = Date.now();
    const { hardTimeoutMs, wrapUpMs } = computeDeadlines(timeoutMs, config.requestTimeoutMs || DEFAULT_REQUEST_TIMEOUT_MS);
    const reqDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dipsearch-'));
    const state = {
      trace: '', traceEvents: [], finalText: '', stopReason: null, error: null,
      toolCalls: 0, turns: 0, mcpToolMs: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      aborted: false, finished: false, pendingTool: new Map(),
      toolCounts: {}, wrapUpTriggered: false, terminatedByBudget: false, synthesisRetry: false,
    };
    let session = null;
    let unsubscribe = null;
    let timeoutTimer = null;
    let timedOut = false;
    let wrapUpTurn = null;

    const promise = (async () => {
      try {
        const settingsManager = SettingsManager.inMemory({
          defaultTools: config.localTools ? ['read', 'bash', 'edit', 'write'] : [],
          // Pi's background compaction calls the model outside the context hook and can send
          // a prompt larger than the slot window; fitMessagesToBudget compacts instead.
          compaction: { enabled: false },
          images: { autoResize: true },
        });
        const mcpConfig = mcpConfigFor({ jinaKey, vision: config.vision, hasImages: Boolean(images && images.length), url: jinaMcpUrl });
        const fullPrompt = composeSystemPrompt(systemPromptText, callerSystemText);
        const resolveBudgets = (pi) => {
          const activeNames = new Set(pi.getActiveTools?.() || []);
          const activeTools = (pi.getAllTools?.() || []).filter((t) => activeNames.has(t.name));
          return computeContextBudgets({
            contextWindow: config.contextWindow,
            maxTokens: config.maxTokens,
            systemPromptText: fullPrompt,
            toolCount: activeTools.length || 12,
            toolsTokens: activeTools.length > 0 ? estimateToolsTokens(activeTools) : null,
          });
        };
        const loader = new DefaultResourceLoader({
          cwd: reqDir, agentDir: reqDir, settingsManager,
          extensionFactories: [
            (pi) => {
              pi.on('before_agent_start', () => ({ systemPrompt: fullPrompt }));
              pi.on('tool_call', () => {
                const elapsed = Date.now() - startedAt;
                const overTime = elapsed >= wrapUpMs;
                const overTurns = maxTurns > 0 && state.turns >= maxTurns;
                if (!overTime && !overTurns) return undefined;
                if (wrapUpTurn === null) wrapUpTurn = state.turns;
                state.wrapUpTriggered = true;
                // Drop every tool from the next request so the model answers from what it has.
                try { pi.setActiveTools?.([]); } catch {}
                if (state.turns >= wrapUpTurn + 2) {
                  state.terminatedByBudget = true;
                  return {
                    block: true,
                    reason: 'Research budget exhausted. Stopping tool execution.',
                    terminate: true,
                  };
                }
                return { block: true, reason: WRAP_UP_REASON };
              });
              pi.on('tool_result', (event) => {
                const { maxToolResultBytes } = resolveBudgets(pi);
                const { content, truncated } = capToolResultContent(event.content, maxToolResultBytes);
                return truncated ? { content } : undefined;
              });
              pi.on('context', (event) => {
                const { messageBudget } = resolveBudgets(pi);
                const fitted = fitMessagesToBudget(event.messages, messageBudget);
                return fitted ? { messages: fitted } : undefined;
              });
            },
            createMcpExtension({ loadConfig: () => mcpConfig, logPath: path.join(reqDir, 'mcp.log') }),
          ],
          noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        });
        await loader.reload();
        const built = await createAgentSession({
          cwd: reqDir, agentDir: reqDir, model, thinkingLevel: config.thinkingLevel || 'off',
          modelRuntime: runtime, resourceLoader: loader, settingsManager,
          sessionManager: SessionManager.inMemory(reqDir),
          ...(config.localTools
            ? { customTools: [createBashToolDefinition(reqDir, { exposeSessionEnvironment: false, spawnHook: scrubEnv })] }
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

        unsubscribe = session.subscribe((rec) => {
          if (rec.type === 'message_update') {
            const ev = rec.assistantMessageEvent;
            if (ev?.type === 'thinking_delta' && ev.delta) emitTrace(ev.delta, null);
            return;
          }
          if (rec.type === 'tool_execution_start') {
            state.toolCalls += 1;
            const name = stripToolPrefix(rec.toolName);
            state.toolCounts[name] = (state.toolCounts[name] || 0) + 1;
            const safeArgs = publicToolArgs(name, rec.args);
            let argsStr = JSON.stringify(safeArgs);
            if (argsStr.length > 300) argsStr = argsStr.slice(0, 300) + '…';
            emitTrace(`\n→ ${name} ${argsStr}\n`, { type: 'tool_start', name, args: safeArgs });
            state.pendingTool.set(rec.toolCallId, { name, startedAt: Date.now() });
            return;
          }
          if (rec.type === 'tool_execution_end') {
            const pending = state.pendingTool.get(rec.toolCallId);
            const name = stripToolPrefix(rec.toolName) || pending?.name || 'tool';
            const duration = Number.isFinite(rec.durationMs) ? rec.durationMs : Date.now() - (pending?.startedAt || Date.now());
            state.pendingTool.delete(rec.toolCallId);
            state.mcpToolMs += duration;
            const r = rec.result;
            const size = typeof r === 'string' ? r.length
              : Array.isArray(r?.content) ? r.content.reduce((n, c) => n + String(c?.text ?? c ?? '').length, 0)
                : r == null ? 0 : JSON.stringify(r).length;
            const ok = !rec.isError;
            emitTrace(`← ${duration}ms ${ok ? 'ok' : 'error'} ${size} chars\n`, {
              type: 'tool_end', name, ok, durationMs: duration, chars: size,
            });
            return;
          }
          if (rec.type === 'message_end') {
            const msg = rec.message;
            if (msg?.role !== 'assistant') return;
            state.turns += 1;
            state.stopReason = msg.stopReason || null;
            if (msg.stopReason === 'error' && msg.errorMessage) state.error = msg.errorMessage;
          }
        });

        await session.bindExtensions({});
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          state.aborted = true;
          session?.abort().catch(() => {});
        }, hardTimeoutMs);
        timeoutTimer.unref?.();

        await session.prompt(promptText, images && images.length ? { images } : undefined);
        state.finalText = session.getLastAssistantText() || '';
        // A turn that ended with no answer text (e.g. the model spent its output budget on
        // reasoning) gets one tool-less synthesis attempt while time remains.
        if (!state.finalText && !state.aborted && !timedOut && hardTimeoutMs - (Date.now() - startedAt) > 8000) {
          state.synthesisRetry = true;
          try {
            session.setActiveToolsByName([]);
            await session.prompt(WRAP_UP_REASON);
          } catch (e) {
            state.error = state.error || (e?.message || String(e));
          }
          state.finalText = session.getLastAssistantText() || '';
        }
        if (timedOut && !state.finalText) {
          throw Object.assign(new Error('research request timed out before completion'), { status: 504 });
        }
        if (state.error && !state.finalText && state.stopReason === 'error') throw new Error(state.error);
        state.usage = session.getSessionStats().tokens;
        state.finished = true;
        return resultPayload();
      } catch (e) {
        if (timedOut) {
          const partial = session?.getLastAssistantText?.() || state.finalText || '';
          if (partial) {
            state.finalText = partial;
            state.usage = session?.getSessionStats?.().tokens || state.usage;
            state.finished = true;
            return resultPayload();
          }
          state.finished = true;
          throw Object.assign(new Error('research request timed out before completion'), { status: 504 });
        }
        state.finished = true;
        throw e instanceof Error ? e : new Error(String(e));
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        unsubscribe?.();
        try { await session?.extensionRunner?.emit({ type: 'session_shutdown', reason: 'quit' }); } catch {}
        try { session?.dispose(); } catch {}
        try { fs.rmSync(reqDir, { recursive: true, force: true }); } catch {}
      }
    })();

    function resultPayload() {
      return {
        finalText: state.finalText, trace: state.trace, traceEvents: state.traceEvents,
        stopReason: state.stopReason === 'length' ? 'length' : 'stop', aborted: state.aborted,
        toolCalls: state.toolCalls, toolCounts: state.toolCounts, turns: state.turns, mcpToolMs: state.mcpToolMs,
        wrapUpTriggered: state.wrapUpTriggered, terminatedByBudget: state.terminatedByBudget,
        synthesisRetry: state.synthesisRetry, usage: state.usage, durationMs: Date.now() - startedAt,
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
