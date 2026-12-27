// Context-window budgeting for dipsearch. Keeps individual tool results and the full message list
// within llama-server's per-slot context window (e.g. 12,288 tokens on Cloud Run L4) without
// mutating messages on turns that already fit, preserving KV prompt caching.

const ASCII_BYTES_PER_TOKEN = 3.2;
const NON_ASCII_BYTES_PER_TOKEN = 2.0;
const AVG_BYTES_PER_TOKEN = 3.0;
const IMAGE_TOKENS = 1024;
const MESSAGE_OVERHEAD_TOKENS = 16;
const DEFAULT_TOOL_TOKENS = 200;
const BASE_TEMPLATE_TOKENS = 400;
const OUTPUT_BUDGET_FRACTION = 0.35;
const MESSAGE_BUDGET_FRACTION = 0.65;
// pi-ai's clampMaxTokensToContext subtracts this margin from the window before it lets the
// model send max_tokens (or 15% of the input, whichever is larger; 4096 wins on a 12288 slot).
const PI_CONTEXT_MARGIN_TOKENS = 4096;
const MIN_OUTPUT_TOKENS = 512;
const MIN_MESSAGE_TOKENS = 1024;

export function estimateTextTokens(text) {
  if (!text) return 0;
  const s = typeof text === 'string' ? text : String(text);
  if (!s) return 0;
  const buf = Buffer.from(s, 'utf8');
  let ascii = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] < 0x80) ascii += 1;
  }
  const nonAscii = buf.length - ascii;
  return Math.ceil(ascii / ASCII_BYTES_PER_TOKEN + nonAscii / NON_ASCII_BYTES_PER_TOKEN);
}

export function estimateToolsTokens(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  let total = 0;
  for (const t of tools) {
    if (!t) continue;
    total += estimateTextTokens(JSON.stringify({
      name: t.name || '',
      description: t.description || '',
      parameters: t.parameters || null,
    }));
  }
  return total;
}

export function estimateContentTokens(content) {
  if (typeof content === 'string') return estimateTextTokens(content);
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      total += estimateTextTokens(block.text);
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
      total += estimateTextTokens(block.thinking);
    } else if (block.type === 'image') {
      total += IMAGE_TOKENS;
    } else if (block.type === 'toolCall') {
      total += estimateTextTokens(block.name || '') + estimateTextTokens(JSON.stringify(block.arguments ?? {})) + 16;
    }
  }
  return total;
}

export function estimateMessageTokens(msg) {
  if (!msg || typeof msg !== 'object') return 0;
  let tokens = MESSAGE_OVERHEAD_TOKENS + estimateContentTokens(msg.content);
  if (typeof msg.toolName === 'string') tokens += estimateTextTokens(msg.toolName);
  return tokens;
}

export function estimateMessagesTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const msg of messages) total += estimateMessageTokens(msg);
  return total;
}

function sliceUtf8Head(str, maxBytes) {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let bytes = 0;
  let out = '';
  for (const ch of str) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > maxBytes) break;
    out += ch;
    bytes += b;
  }
  return out;
}

function sliceUtf8Tail(str, maxBytes) {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const chars = Array.from(str);
  let bytes = 0;
  let start = chars.length;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const b = Buffer.byteLength(chars[i], 'utf8');
    if (bytes + b > maxBytes) break;
    bytes += b;
    start = i;
  }
  return chars.slice(start).join('');
}

export function truncateMiddle(text, maxBytes, notice = '\n\n[... truncated to fit context window ...]\n\n') {
  const s = typeof text === 'string' ? text : String(text ?? '');
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const noticeBytes = Buffer.byteLength(notice, 'utf8');
  if (maxBytes <= noticeBytes + 64) {
    return sliceUtf8Head(s, Math.max(0, maxBytes - 3)) + (maxBytes >= 3 ? '...' : '');
  }
  const avail = maxBytes - noticeBytes;
  const headBytes = Math.floor(avail * 0.7);
  const tailBytes = avail - headBytes;
  return `${sliceUtf8Head(s, headBytes)}${notice}${sliceUtf8Tail(s, tailBytes)}`;
}

export function truncateHead(text, maxBytes, notice = '\n[... earlier tool output compacted ...]') {
  const s = typeof text === 'string' ? text : String(text ?? '');
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const noticeBytes = Buffer.byteLength(notice, 'utf8');
  if (maxBytes <= noticeBytes + 32) {
    return sliceUtf8Head(s, Math.max(0, maxBytes - 3)) + (maxBytes >= 3 ? '...' : '');
  }
  return `${sliceUtf8Head(s, maxBytes - noticeBytes)}${notice}`;
}

export function computeContextBudgets({
  contextWindow,
  maxTokens = 8192,
  systemPromptText = '',
  toolCount = 12,
  toolsTokens = null,
}) {
  const ctx = Math.max(4096, Number(contextWindow) || 12288);
  // Keep system + messages + output + pi's 4096-token margin inside the window, so pi does not
  // clamp max_tokens down to a few hundred tokens when the conversation grows.
  const resolvedToolsTokens = Number.isFinite(toolsTokens)
    ? Math.max(0, toolsTokens)
    : Math.max(0, toolCount) * DEFAULT_TOOL_TOKENS;
  const systemOverhead = estimateTextTokens(systemPromptText) + resolvedToolsTokens + BASE_TEMPLATE_TOKENS;
  const available = ctx - PI_CONTEXT_MARGIN_TOKENS - systemOverhead;
  const effectiveMaxTokens = Math.min(
    Math.max(256, Number(maxTokens) || 8192),
    Math.max(MIN_OUTPUT_TOKENS, Math.floor(available * OUTPUT_BUDGET_FRACTION)),
  );
  const messageBudget = Math.max(MIN_MESSAGE_TOKENS, Math.floor(available * MESSAGE_BUDGET_FRACTION));
  const outputReserve = effectiveMaxTokens + PI_CONTEXT_MARGIN_TOKENS;
  const maxToolResultBytes = Math.min(20000, Math.max(3000, Math.floor(messageBudget * 0.35 * AVG_BYTES_PER_TOKEN)));
  return {
    contextWindow: ctx,
    effectiveMaxTokens,
    systemOverhead,
    outputReserve,
    messageBudget,
    maxToolResultBytes,
  };
}

export function computeDeadlines(timeoutMs, defaultTimeoutMs = 510000) {
  const hardTimeoutMs = Math.max(1000, Number(timeoutMs) || defaultTimeoutMs);
  const tailReserveMs = Math.min(45000, Math.floor(hardTimeoutMs * 0.25));
  const wrapUpMs = Math.max(500, Math.min(hardTimeoutMs - tailReserveMs, Math.floor(hardTimeoutMs * 0.78)));
  return { hardTimeoutMs, wrapUpMs };
}

export function capToolResultContent(content, maxBytes) {
  if (!Array.isArray(content) || maxBytes <= 0) return { content, truncated: false };
  const textBlocks = [];
  let totalBytes = 0;
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i];
    if (block?.type === 'text' && typeof block.text === 'string') {
      const bytes = Buffer.byteLength(block.text, 'utf8');
      textBlocks.push({ index: i, bytes });
      totalBytes += bytes;
    }
  }
  if (totalBytes <= maxBytes || textBlocks.length === 0) return { content, truncated: false };

  const next = content.slice();
  const minPerBlock = Math.min(256, Math.floor(maxBytes / textBlocks.length));
  const extraPool = Math.max(0, maxBytes - minPerBlock * textBlocks.length);
  for (const tb of textBlocks) {
    const share = minPerBlock + Math.floor((extraPool * tb.bytes) / totalBytes);
    const block = next[tb.index];
    if (tb.bytes > share) {
      next[tb.index] = { ...block, text: truncateMiddle(block.text, share) };
    }
  }
  return { content: next, truncated: true };
}

function cloneMessage(msg) {
  if (!msg || typeof msg !== 'object') return msg;
  if (Array.isArray(msg.content)) {
    return { ...msg, content: msg.content.map((b) => (b && typeof b === 'object' ? { ...b } : b)) };
  }
  return { ...msg };
}

function truncateMessageText(msg, maxBytes, mode = 'middle') {
  const fn = mode === 'head' ? truncateHead : truncateMiddle;
  if (typeof msg.content === 'string') {
    if (Buffer.byteLength(msg.content, 'utf8') <= maxBytes) return false;
    msg.content = fn(msg.content, maxBytes);
    return true;
  }
  if (!Array.isArray(msg.content)) return false;
  const { content, truncated } = capToolResultContent(msg.content, maxBytes);
  if (!truncated) return false;
  if (mode === 'head') {
    for (let i = 0; i < msg.content.length; i += 1) {
      const b = msg.content[i];
      if (b?.type === 'text' && typeof b.text === 'string' && content[i]?.text !== b.text) {
        const share = Buffer.byteLength(content[i].text, 'utf8');
        content[i] = { ...b, text: truncateHead(b.text, share) };
      }
    }
  }
  msg.content = content;
  return true;
}

function messageTextBytes(msg) {
  if (typeof msg?.content === 'string') return Buffer.byteLength(msg.content, 'utf8');
  if (!Array.isArray(msg?.content)) return 0;
  let bytes = 0;
  for (const b of msg.content) {
    if (b?.type === 'text' && typeof b.text === 'string') bytes += Buffer.byteLength(b.text, 'utf8');
  }
  return bytes;
}

// Group messages into atomic units so an assistant toolCall and its toolResult(s) stay paired.
function groupUnits(messages) {
  const units = [];
  let i = 0;
  while (i < messages.length) {
    const unit = [messages[i]];
    if (messages[i]?.role === 'assistant') {
      let j = i + 1;
      while (j < messages.length && messages[j]?.role === 'toolResult') {
        unit.push(messages[j]);
        j += 1;
      }
      i = j;
    } else {
      i += 1;
    }
    units.push(unit);
  }
  return units;
}

export function fitMessagesToBudget(messages, maxTokens) {
  if (!Array.isArray(messages) || messages.length === 0 || maxTokens <= 0) return null;
  if (estimateMessagesTokens(messages) <= maxTokens) return null;

  let out = messages.map(cloneMessage);
  let lastAssistantIdx = -1;
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (out[i]?.role === 'assistant') {
      lastAssistantIdx = i;
      break;
    }
  }

  // Stage 1: compact older toolResult messages (before the latest assistant turn) oldest-first.
  // Keep 1200 bytes first so cited URLs and key findings survive; fall back to 480 bytes only if still over budget.
  for (const limit of [1200, 480]) {
    for (let i = 0; i < out.length && estimateMessagesTokens(out) > maxTokens; i += 1) {
      if (out[i]?.role === 'toolResult' && (lastAssistantIdx < 0 || i < lastAssistantIdx)) {
        truncateMessageText(out[i], limit, 'head');
      }
    }
    if (estimateMessagesTokens(out) <= maxTokens) return out;
  }

  // Stage 2: shrink remaining toolResult messages (including latest turn's parallel tool calls).
  const toolResults = out
    .map((m, idx) => ({ m, idx, bytes: m?.role === 'toolResult' ? messageTextBytes(m) : 0 }))
    .filter((x) => x.bytes > 300);
  if (toolResults.length > 0) {
    const overTokens = estimateMessagesTokens(out) - maxTokens;
    const totalToolBytes = toolResults.reduce((s, x) => s + x.bytes, 0);
    const overBytes = Math.ceil(overTokens * ASCII_BYTES_PER_TOKEN) + 256;
    const targetTotalBytes = Math.max(toolResults.length * 300, totalToolBytes - overBytes);
    for (const tr of toolResults) {
      const share = Math.max(300, Math.floor((targetTotalBytes * tr.bytes) / totalToolBytes));
      if (tr.bytes > share) truncateMessageText(tr.m, share, 'middle');
    }
  }
  if (estimateMessagesTokens(out) <= maxTokens) return out;

  // Stage 3: drop oldest intermediate turns while keeping the initial prompt and latest unit.
  const units = groupUnits(out);
  while (units.length > 2 && estimateMessagesTokens(units.flat()) > maxTokens) {
    units.splice(1, 1);
  }
  out = units.flat();
  if (estimateMessagesTokens(out) <= maxTokens) return out;

  // Stage 4: proportionally truncate remaining text blocks across user/assistant/tool messages.
  const textMsgs = out
    .map((m) => ({ m, bytes: messageTextBytes(m) }))
    .filter((x) => x.bytes > 200);
  if (textMsgs.length > 0) {
    const overTokens = estimateMessagesTokens(out) - maxTokens;
    const totalBytes = textMsgs.reduce((s, x) => s + x.bytes, 0);
    const targetBytes = Math.max(textMsgs.length * 200, totalBytes - Math.ceil(overTokens * ASCII_BYTES_PER_TOKEN) - 256);
    for (const tm of textMsgs) {
      const share = Math.max(200, Math.floor((targetBytes * tm.bytes) / totalBytes));
      if (tm.bytes > share) truncateMessageText(tm.m, share, 'middle');
    }
  }
  return out;
}
