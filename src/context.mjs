// Keeps tool results and the message list inside one llama-server slot. Messages that already fit are
// left untouched, so the KV prompt cache survives.
const ASCII_BYTES_PER_TOKEN = 3.2;
const IMAGE_TOKENS = 1024;
// pi-ai subtracts this margin from the window before it lets the model send max_tokens.
const PI_CONTEXT_MARGIN = 4096;
const TRUNCATED = '\n\n[... truncated to fit context window ...]\n\n';
const COMPACTED = '\n[... earlier tool output compacted ...]';

const bytesOf = (s) => Buffer.byteLength(s, 'utf8');
const isText = (block) => block?.type === 'text' && typeof block.text === 'string';

export function estimateTextTokens(text) {
  const bytes = bytesOf(text);
  if (bytes === text.length) return Math.ceil(bytes / ASCII_BYTES_PER_TOKEN);
  let ascii = 0;
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) < 0x80) ascii += 1;
  return Math.ceil(ascii / ASCII_BYTES_PER_TOKEN + (bytes - ascii) / 2);
}

export const estimateToolsTokens = (tools) => tools.reduce((sum, { name, description, parameters }) =>
  sum + estimateTextTokens(JSON.stringify({ name, description, parameters })), 0);

function blockTokens(block) {
  if (isText(block)) return estimateTextTokens(block.text);
  if (block?.type === 'thinking') return estimateTextTokens(block.thinking ?? '');
  if (block?.type === 'image') return IMAGE_TOKENS;
  if (block?.type === 'toolCall') return estimateTextTokens(block.name) + estimateTextTokens(JSON.stringify(block.arguments ?? {})) + 16;
  return 0;
}

function messageTokens({ content, toolName }) {
  const body = typeof content === 'string' ? estimateTextTokens(content) : (content ?? []).reduce((sum, b) => sum + blockTokens(b), 0);
  return 16 + body + estimateTextTokens(toolName ?? '');
}

export const estimateMessagesTokens = (messages) => messages.reduce((sum, m) => sum + messageTokens(m), 0);

// Cut at a UTF-8 character boundary, keeping the first or last maxBytes.
function head(buf, maxBytes) {
  let end = Math.min(maxBytes, buf.length);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.toString('utf8', 0, end);
}
function tail(buf, maxBytes) {
  let start = buf.length - maxBytes;
  while ((buf[start] & 0xc0) === 0x80) start += 1;
  return buf.toString('utf8', start);
}

// keepTail keeps 70% from the start and 30% from the end; otherwise only the start survives.
export function truncateText(text, maxBytes, keepTail = true) {
  if (bytesOf(text) <= maxBytes) return text;
  const buf = Buffer.from(text);
  const notice = keepTail ? TRUNCATED : COMPACTED;
  const room = maxBytes - notice.length;
  if (room <= 64) return `${head(buf, Math.max(0, maxBytes - 3))}...`;
  if (!keepTail) return head(buf, room) + notice;
  const headBytes = Math.floor(room * 0.7);
  return head(buf, headBytes) + notice + tail(buf, room - headBytes);
}

// Shares maxBytes across text blocks in proportion to their size. Returns the same array when it fits.
export function capContent(content, maxBytes, keepTail = true) {
  if (typeof content === 'string') return truncateText(content, maxBytes, keepTail);
  const sizes = (content ?? []).map((b) => (isText(b) ? bytesOf(b.text) : 0));
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total <= maxBytes) return content;
  const count = content.filter(isText).length;
  const floor = Math.min(256, Math.floor(maxBytes / count));
  const pool = maxBytes - floor * count;
  return content.map((b, i) => (isText(b) ? { ...b, text: truncateText(b.text, floor + Math.floor((pool * sizes[i]) / total), keepTail) } : b));
}

export function computeContextBudgets({ contextWindow, maxTokens, systemPrompt = '', toolsTokens = 2400 }) {
  const systemOverhead = estimateTextTokens(systemPrompt) + toolsTokens + 400;
  const available = contextWindow - PI_CONTEXT_MARGIN - systemOverhead;
  const messageBudget = Math.max(1024, Math.floor(available * 0.65));
  return {
    systemOverhead,
    messageBudget,
    maxOutputTokens: Math.min(maxTokens, Math.max(512, Math.floor(available * 0.35))),
    maxToolResultBytes: Math.min(20000, Math.max(3000, Math.floor(messageBudget * 0.35 * 3))),
  };
}

// When to stop researching: leaves at least 22% of the run, or 45 s if that is longer, to write the answer.
export const wrapUpAfter = (timeoutMs) => Math.floor(Math.min(timeoutMs - Math.min(45000, timeoutMs * 0.25), timeoutMs * 0.78));

export function fitMessagesToBudget(messages, maxTokens) {
  let over = estimateMessagesTokens(messages) - maxTokens;
  if (over <= 0) return null;
  let out = [...messages];
  const textBytes = ({ content }) => (typeof content === 'string' ? bytesOf(content) : (content ?? []).reduce((n, b) => n + (isText(b) ? bytesOf(b.text) : 0), 0));
  const cap = (i, maxBytes, keepTail) => {
    const next = { ...out[i], content: capContent(out[i].content, maxBytes, keepTail) };
    over -= messageTokens(out[i]) - messageTokens(next);
    out[i] = next;
  };
  const shrink = (matches, floor) => {
    const picked = out.map((m, i) => ({ i, bytes: matches(m) ? textBytes(m) : 0 })).filter((x) => x.bytes > floor);
    const total = picked.reduce((n, x) => n + x.bytes, 0);
    const target = Math.max(picked.length * floor, total - Math.ceil(over * ASCII_BYTES_PER_TOKEN) - 256);
    for (const { i, bytes } of picked) cap(i, Math.max(floor, Math.floor((target * bytes) / total)));
  };
  const isResult = (m) => m.role === 'toolResult';

  // 1. Compact tool results from before the latest assistant turn, oldest first. 1200 bytes keeps the cited
  //    URLs and key findings; 480 is the fallback.
  const latestTurn = out.findLastIndex((m) => m.role === 'assistant');
  for (const limit of [1200, 480]) {
    for (let i = 0; i < latestTurn && over > 0; i += 1) if (isResult(out[i])) cap(i, limit, false);
  }
  // 2. Shrink every remaining tool result, including the latest turn's parallel calls.
  if (over > 0) shrink(isResult, 300);
  // 3. Drop the oldest turns, keeping the first prompt, the latest turn, and call/result pairs together.
  if (over > 0) {
    const turns = [];
    for (const m of out) if (isResult(m) && turns.at(-1)?.[0].role === 'assistant') turns.at(-1).push(m); else turns.push([m]);
    while (turns.length > 2 && over > 0) over -= estimateMessagesTokens(turns.splice(1, 1)[0]);
    out = turns.flat();
  }
  // 4. Truncate whatever text is left.
  if (over > 0) shrink(() => true, 200);
  return out;
}
