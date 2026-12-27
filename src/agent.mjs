// One Pi session per request: Pi runs the research loop and its MCP extension calls Jina. Keys never reach the
// environment of local tools: the backend key lives in ModelRuntime, the Jina key in the MCP config.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAgentSession, createBashToolDefinition, createMcpExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { readRepoFile } from './config.mjs';
import { capContent, computeContextBudgets, estimateToolsTokens, fitMessagesToBudget, wrapUpAfter } from './context.mjs';

const JINA_MCP = JSON.parse(readRepoFile('.pi/mcp.json')).mcpServers.jina;
const VISUAL_TOOLS = ['search_images', 'capture_screenshot_url', 'extract_pdf'];
const SHOWN_ARGS = ['query', 'q', 'num', 'tbs', 'url'];
const WRAP_UP = 'Research budget reached. Stop calling tools and write the final answer now from the sources already gathered, citing exact URLs.';

// Whatever URL is configured, deep_research stays excluded so dipsearch never calls itself.
export function mcpConfigFor({ jinaKey, url = JINA_MCP.url, showImageTools = false }) {
  const endpoint = new URL(url);
  const excluded = endpoint.searchParams.getAll('exclude_tools').flatMap((v) => v.split(/[\s,]+/)).filter(Boolean);
  endpoint.searchParams.set('exclude_tools', [...new Set([...excluded, 'deep_research'])].join(','));
  const toolExposure = { ...JINA_MCP.toolExposure };
  if (showImageTools) for (const name of VISUAL_TOOLS) toolExposure[name] = 'direct';
  const config = { ...JINA_MCP, url: endpoint.href, headers: { Authorization: `Bearer ${jinaKey}` }, toolExposure };
  return { servers: [{ name: 'jina', source: '.pi/mcp.json', config }], autoEnableCodemode: false, errors: [] };
}

const withoutSecrets = (ctx) => ({ ...ctx, env: Object.fromEntries(Object.entries(ctx.env).filter(([k]) => !/^(JINA|DIPSEARCH)_/.test(k))) });

export async function createAgent(config) {
  const { contextWindow, maxTokens, localTools, vision } = config;
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(os.tmpdir(), 'dipsearch-empty-auth.json'), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  });
  modelRuntime.registerProvider('dipsearch', {
    name: 'dipsearch', api: 'openai-completions', baseUrl: config.baseUrl, authHeader: true,
    apiKey: config.apiKey || 'none', // Pi refuses to call a backend without one, even if the backend needs none
    models: [{
      type: 'chat', id: config.modelId, name: config.label, reasoning: true, contextWindow,
      maxTokens: computeContextBudgets({ contextWindow, maxTokens }).maxOutputTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      input: vision ? ['text', 'image'] : ['text'],
      ...(vision && { inputLimits: { images: { resize: { maxWidth: 1280, maxHeight: 1280, maxBytes: 1500000, jpegQuality: 80 } } } }),
      // Qwen's template reasons unless told not to; `off` must spend the output budget on the answer.
      compat: {
        supportsDeveloperRole: false, supportsReasoningEffort: false, thinkingFormat: 'chat-template',
        chatTemplateKwargs: { enable_thinking: { $var: 'thinking.enabled' } },
      },
    }],
  });
  const model = modelRuntime.getModel('dipsearch', config.modelId);

  // Resolves with the answer, or with whatever was written when time ran out. Rejects with 504 if that is nothing.
  return async function research({ jinaKey, systemPrompt, promptText, images, onTrace, timeoutMs, signal }) {
    const startedAt = Date.now();
    const wrapUpMs = wrapUpAfter(timeoutMs);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dipsearch-'));
    const spilled = [];
    const run = {
      finalText: '', trace: '', traceEvents: [], stopReason: null, turns: 0, toolCalls: 0, toolCounts: {}, mcpToolMs: 0,
      wrapUpTriggered: false, terminatedByBudget: false, synthesisRetry: false, aborted: false,
    };
    let session, error, wrapUpTurn, timedOut = false;

    const stop = () => { run.aborted = true; session?.abort().catch(() => {}); };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    signal.addEventListener('abort', stop);

    const emit = (text, event) => {
      run.trace += text;
      if (event) run.traceEvents.push(event);
      onTrace(text, event);
    };

    const budgetExtension = (pi) => {
      const budgets = () => {
        const active = new Set(pi.getActiveTools());
        return computeContextBudgets({ contextWindow, maxTokens, systemPrompt, toolsTokens: estimateToolsTokens(pi.getAllTools().filter((t) => active.has(t.name))) });
      };
      pi.on('before_agent_start', () => ({ systemPrompt }));
      pi.on('tool_call', () => {
        if (Date.now() - startedAt < wrapUpMs && run.turns < config.maxTurns) return undefined;
        run.wrapUpTriggered = true;
        wrapUpTurn ??= run.turns;
        pi.setActiveTools([]); // the next request offers no tools, so the model has to answer
        return { block: true, reason: WRAP_UP };
      });
      pi.on('tool_result', (event) => {
        let { content } = event;
        // Pi saves results over 20 KB to the temp dir and points the model there, which only helps if it can read files.
        if (event.details?.fullOutputPath) {
          spilled.push(event.details.fullOutputPath);
          if (!localTools) content = content.map((b) => (b.type === 'text' ? { ...b, text: b.text.replace(/\n\n\[Full output: [^\n]*\]$/, '') } : b));
        }
        content = capContent(content, budgets().maxToolResultBytes);
        return content === event.content ? undefined : { content };
      });
      pi.on('context', ({ messages }) => {
        const fitted = fitMessagesToBudget(messages, budgets().messageBudget);
        return fitted ? { messages: fitted } : undefined;
      });
    };

    const onEvent = (event) => {
      const name = event.toolName?.replace(/^mcp__jina__/, '');
      if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'thinking_delta') {
        emit(event.assistantMessageEvent.delta);
      } else if (event.type === 'tool_execution_start') {
        const args = Object.fromEntries(SHOWN_ARGS.filter((k) => event.args?.[k] != null).map((k) => [k, event.args[k]]));
        const shown = JSON.stringify(args);
        run.toolCalls += 1;
        run.toolCounts[name] = (run.toolCounts[name] || 0) + 1;
        emit(`\n→ ${name} ${shown.length > 300 ? `${shown.slice(0, 300)}…` : shown}\n`, { type: 'tool_start', name, args });
      } else if (event.type === 'tool_execution_end') {
        const { durationMs = 0, isError, result } = event;
        const chars = (result?.content ?? []).reduce((n, c) => n + (c.text?.length ?? 0), 0);
        run.mcpToolMs += durationMs;
        emit(`← ${durationMs}ms ${isError ? 'error' : 'ok'} ${chars} chars\n`, { type: 'tool_end', name, ok: !isError, durationMs, chars });
      } else if (event.type === 'message_end' && event.message?.role === 'assistant') {
        run.turns += 1;
        run.stopReason = event.message.stopReason;
        if (!run.terminatedByBudget) error = event.message.errorMessage && new Error(event.message.errorMessage);
        // Pi skips the tool_call hook for tools that are gone, so a model that keeps calling them is stopped here.
        if (run.stopReason === 'toolUse' && run.turns >= wrapUpTurn + 2) {
          run.terminatedByBudget = true;
          error = new Error('model kept calling tools past the research budget');
          session.abort().catch(() => {});
        }
      }
    };

    try {
      const settingsManager = SettingsManager.inMemory({
        defaultTools: localTools ? ['read', 'bash', 'edit', 'write'] : [],
        compaction: { enabled: false }, // it would call the model outside the context hook; fitMessagesToBudget compacts instead
        images: { autoResize: true },
      });
      const mcpConfig = mcpConfigFor({ jinaKey, url: config.jinaMcpUrl, showImageTools: vision && images.length > 0 });
      const resourceLoader = new DefaultResourceLoader({
        cwd, agentDir: cwd, settingsManager, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        extensionFactories: [budgetExtension, createMcpExtension({ loadConfig: () => mcpConfig, logPath: path.join(cwd, 'mcp.log') })],
      });
      await resourceLoader.reload();
      ({ session } = await createAgentSession({
        cwd, agentDir: cwd, model, thinkingLevel: config.thinkingLevel, modelRuntime, resourceLoader, settingsManager,
        sessionManager: SessionManager.inMemory(cwd),
        ...(localTools ? { customTools: [createBashToolDefinition(cwd, { exposeSessionEnvironment: false, spawnHook: withoutSecrets })] } : { noTools: 'builtin' }),
      }));
      session.subscribe(onEvent);
      await session.bindExtensions({});

      const ask = async (text, options) => {
        if (run.aborted) return;
        await session.prompt(text, options).catch((e) => { error ??= e; });
        run.finalText = session.getLastAssistantText() || '';
      };
      await ask(promptText, images.length ? { images } : undefined);
      // A turn can end with no text, for example when reasoning used up the output budget. Ask once more, without tools.
      if (!run.finalText && !run.terminatedByBudget && !run.aborted && timeoutMs - (Date.now() - startedAt) > 8000) {
        run.synthesisRetry = true;
        session.setActiveToolsByName([]);
        await ask(WRAP_UP);
      }
      if (!run.finalText && timedOut) throw Object.assign(new Error('research request timed out before completion'), { status: 504 });
      if (!run.finalText && error && !run.aborted) throw error;
      return { ...run, usage: session.getSessionStats().tokens, durationMs: Date.now() - startedAt };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      await session?.extensionRunner?.emit({ type: 'session_shutdown', reason: 'quit' }).catch(() => {});
      session?.dispose();
      for (const file of [cwd, ...spilled]) fs.rmSync(file, { recursive: true, force: true });
    }
  };
}
