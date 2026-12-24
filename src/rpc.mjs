// One `pi --mode rpc --no-session` child per request.
// Strict JSONL framing on stdout: raw bytes split on LF only, optional CR stripped.
import { spawn } from 'node:child_process';

const REQUEST_TIMEOUT_MS = 600000;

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

export function startPiRequest({
  piBin = 'pi',
  variantId,
  cwd,
  env,
  systemPromptText,
  appendSystemPath,
  promptText,
  images,
  onTrace,
  timeoutMs = REQUEST_TIMEOUT_MS,
}) {
  const args = [
    '--mode', 'rpc',
    '--no-session',
    '--no-builtin-tools',
    '--no-extensions',
    '-e', 'builtin:mcp',
    '--no-skills',
    '--no-prompt-templates',
    '--no-themes',
    '--no-context-files',
    '--no-approve',
    '--model', `dipsearch/${variantId}`,
    '--system-prompt', systemPromptText,
    '--thinking', 'off',
  ];
  if (appendSystemPath) args.push('--append-system-prompt', appendSystemPath);

  const startedAt = Date.now();
  const child = spawn(piBin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });

  const state = {
    trace: '',
    traceEvents: [],
    finalText: '',
    lastAssistantStopReason: null,
    assistantMessages: 0,
    toolCalls: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    aborted: false,
    finished: false,
    stderr: '',
    pendingTool: new Map(),
  };

  let settle;
  const promise = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });

  let stdoutBuf = Buffer.alloc(0);
  let stderrBuf = '';
  const STDERR_CAP = 16384;
  const timers = [];

  function emitTrace(text, structured) {
    if (text) {
      state.trace += text;
      onTrace?.(text, structured || null);
    }
    if (structured) state.traceEvents.push(structured);
  }

  function usageOf(msg) {
    const u = msg?.usage;
    if (!u || typeof u !== 'object') return;
    if (Number.isFinite(u.input)) state.usage.input += u.input;
    if (Number.isFinite(u.output)) state.usage.output += u.output;
    if (Number.isFinite(u.cacheRead)) state.usage.cacheRead += u.cacheRead;
    if (Number.isFinite(u.cacheWrite)) state.usage.cacheWrite += u.cacheWrite;
  }

  function resultPayload(extra = {}) {
    const total = state.usage.input + state.usage.output + state.usage.cacheRead + state.usage.cacheWrite;
    return {
      finalText: state.finalText,
      trace: state.trace,
      traceEvents: state.traceEvents,
      stopReason: state.lastAssistantStopReason === 'length' ? 'length' : 'stop',
      rawStopReason: state.lastAssistantStopReason,
      aborted: state.aborted,
      toolCalls: state.toolCalls,
      usage: {
        input: state.usage.input,
        output: state.usage.output,
        cacheRead: state.usage.cacheRead,
        cacheWrite: state.usage.cacheWrite,
        total,
      },
      durationMs: Date.now() - startedAt,
      ...extra,
    };
  }

  function clearTimers() {
    for (const t of timers) clearTimeout(t);
    timers.length = 0;
  }

  function closeChild() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.stdin.end();
    } catch {}
    const t1 = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
    }, 2000);
    const t2 = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, 5000);
    t1.unref?.();
    t2.unref?.();
    timers.push(t1, t2);
  }

  function finish(extra) {
    if (state.finished) return;
    state.finished = true;
    clearTimers();
    closeChild();
    settle.resolve(resultPayload(extra));
  }

  function fail(message) {
    if (state.finished) return;
    state.finished = true;
    clearTimers();
    closeChild();
    settle.reject(Object.assign(new Error(message), { stderr: state.stderr }));
  }

  function handleRecord(rec) {
    if (!rec || typeof rec !== 'object') return;
    const type = rec.type;
    if (type === 'response' && rec.command === 'prompt') {
      if (!rec.success) {
        fail(rec.error || 'prompt rejected');
      } else if (rec.data?.disposition === 'handled') {
        finish();
      }
      return;
    }
    if (type === 'message_update') {
      const ev = rec.assistantMessageEvent;
      if (ev?.type === 'thinking_delta' && ev.delta) {
        emitTrace(ev.delta, null);
      }
      return;
    }
    if (type === 'tool_execution_start') {
      state.toolCalls += 1;
      const name = stripToolPrefix(rec.toolName);
      let argsStr = '';
      try {
        argsStr = JSON.stringify(rec.args ?? {});
      } catch {
        argsStr = '{}';
      }
      if (argsStr.length > 300) argsStr = argsStr.slice(0, 300) + '…';
      const text = `\n→ ${name} ${argsStr}\n`;
      emitTrace(text, { type: 'tool_start', name, args: rec.args ?? null });
      state.pendingTool.set(rec.toolCallId, { name, startedAt: Date.now() });
      return;
    }
    if (type === 'tool_execution_end') {
      const name = stripToolPrefix(rec.toolName) || state.pendingTool.get(rec.toolCallId)?.name || 'tool';
      const duration = Number.isFinite(rec.durationMs)
        ? rec.durationMs
        : Date.now() - (state.pendingTool.get(rec.toolCallId)?.startedAt || Date.now());
      state.pendingTool.delete(rec.toolCallId);
      const ok = !rec.isError;
      const txt = resultText(rec.result);
      const size = typeof txt === 'string' ? txt.length : String(txt).length;
      const preview = oneLine(txt, 120);
      const text = `← ${duration}ms ${ok ? 'ok' : 'error'} ${size} chars${preview ? ': ' + preview : ''}\n`;
      emitTrace(text, { type: 'tool_end', name, ok, durationMs: duration, chars: size, preview });
      return;
    }
    if (type === 'message_end') {
      const msg = rec.message;
      if (msg?.role !== 'assistant') return;
      state.assistantMessages += 1;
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
      if (msg.stopReason === 'error' && msg.errorMessage) {
        state.lastErrorMessage = msg.errorMessage;
      }
      return;
    }
    if (type === 'agent_settled') {
      if (state.lastErrorMessage && !state.finalText && state.lastAssistantStopReason === 'error') {
        fail(state.lastErrorMessage);
      } else {
        finish();
      }
      return;
    }
  }

  child.stdout.on('data', (chunk) => {
    stdoutBuf = stdoutBuf.length ? Buffer.concat([stdoutBuf, chunk]) : chunk;
    for (;;) {
      const idx = stdoutBuf.indexOf(0x0a);
      if (idx === -1) break;
      let line = stdoutBuf.subarray(0, idx);
      stdoutBuf = stdoutBuf.subarray(idx + 1);
      if (line.length && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
      if (!line.length) continue;
      let rec;
      try {
        rec = JSON.parse(line.toString('utf8'));
      } catch {
        continue;
      }
      try {
        handleRecord(rec);
      } catch (e) {
        fail(e?.message || String(e));
      }
    }
  });

  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
    if (stderrBuf.length > STDERR_CAP) stderrBuf = stderrBuf.slice(-STDERR_CAP);
  });

  child.on('error', (err) => {
    fail(`failed to spawn pi: ${err.message}`);
  });

  child.on('exit', (code, signal) => {
    state.stderr = stderrBuf;
    if (state.finished) {
      clearTimers();
      return;
    }
    // Process exited before agent_settled. Resolve only if we already have a final answer.
    const tail = state.stderr.trim().split('\n').slice(-5).join(' | ');
    if (state.finalText && !state.lastErrorMessage) {
      finish();
    } else {
      fail(`pi exited early (code=${code} signal=${signal})${tail ? ': ' + tail : ''}`);
    }
  });

  const timeoutTimer = setTimeout(() => {
    if (state.finished) return;
    abort('timeout');
    fail(`request timed out after ${Math.round(timeoutMs / 1000)}s`);
  }, timeoutMs);
  timeoutTimer.unref?.();
  timers.push(timeoutTimer);

  function abort(kind = 'client') {
    if (state.finished) return;
    state.aborted = true;
    try {
      child.stdin.write('{"type":"abort"}\n');
    } catch {}
    try {
      child.stdin.end();
    } catch {}
    const t1 = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
    }, 2000);
    const t2 = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, 5000);
    t1.unref?.();
    t2.unref?.();
    timers.push(t1, t2);
    if (kind === 'timeout') return;
    finish({ aborted: true });
  }

  // Send the prompt immediately after spawn; the child reads stdin once its runtime is ready.
  try {
    const cmd = { id: 'prompt-1', type: 'prompt', message: promptText };
    if (images && images.length) cmd.images = images;
    child.stdin.write(JSON.stringify(cmd) + '\n');
  } catch (e) {
    fail(`failed to write prompt: ${e.message}`);
  }

  return { promise, abort };
}

export { stripToolPrefix };
