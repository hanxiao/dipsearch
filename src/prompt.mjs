// Normalizes OpenAI / Anthropic request bodies into one Pi prompt:
// system text (append), flattened history, current question, and images.

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_FETCH_TIMEOUT_MS = 15000;
const MAX_SYSTEM_APPEND = 8000;

function textFromContent(content) {
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: '', images: [] };
  const texts = [];
  const images = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' || part.type === 'input_text') {
      if (typeof part.text === 'string') texts.push(part.text);
    } else if (part.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      if (url) images.push({ kind: 'url', url });
    } else if (part.type === 'image') {
      const src = part.source || {};
      if (src.type === 'base64' && src.data) {
        images.push({ kind: 'base64', data: src.data, mimeType: src.media_type || 'image/png' });
      } else if (src.type === 'url' && src.url) {
        images.push({ kind: 'url', url: src.url });
      } else if (part.data && part.mimeType) {
        images.push({ kind: 'base64', data: part.data, mimeType: part.mimeType });
      }
    } else if (part.type === 'tool_use') {
      texts.push(`[tool_use ${part.name || ''} ${JSON.stringify(part.input ?? {})}]`);
    } else if (part.type === 'tool_result') {
      const inner = textFromContent(part.content);
      texts.push(`[tool_result] ${inner.text}`);
    }
  }
  return { text: texts.join('\n'), images };
}

async function loadImage(img, timeoutMs) {
  if (img.kind === 'base64') {
    return { type: 'image', data: img.data, mimeType: img.mimeType || 'image/png' };
  }
  const url = img.url;
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
  if (m) {
    if (!m[2]) throw Object.assign(new Error('image data URL must be base64 encoded'), { status: 400 });
    return { type: 'image', data: m[3], mimeType: m[1] || 'image/png' };
  }
  if (!/^https?:\/\//i.test(url)) {
    throw Object.assign(new Error('unsupported image URL'), { status: 400 });
  }
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw Object.assign(new Error(`failed to fetch image: ${e.name === 'TimeoutError' ? 'timeout' : e.message}`), { status: 400 });
  }
  if (!res.ok) throw Object.assign(new Error(`failed to fetch image: HTTP ${res.status}`), { status: 400 });
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_IMAGE_BYTES) throw Object.assign(new Error('image exceeds 10MB limit'), { status: 400 });
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > MAX_IMAGE_BYTES) throw Object.assign(new Error('image exceeds 10MB limit'), { status: 400 });
    chunks.push(Buffer.from(chunk));
  }
  const buf = Buffer.concat(chunks);
  const mime = (res.headers.get('content-type') || 'image/png').split(';')[0].trim();
  return { type: 'image', data: buf.toString('base64'), mimeType: mime };
}

// format: 'openai' | 'anthropic'. Returns { system, promptText, images, error? }.
export async function preparePrompt(body, { format, variant }) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (messages.length === 0) throw Object.assign(new Error('messages is required'), { status: 400 });

  const systemParts = [];
  if (typeof body.system === 'string') systemParts.push(body.system);
  else if (Array.isArray(body.system)) {
    for (const b of body.system) if (b?.type === 'text' && b.text) systemParts.push(b.text);
  }

  const history = [];
  let lastUserIdx = -1;
  for (let i = 0; i < messages.length; i++) {
    const role = messages[i]?.role;
    if (role === 'user') lastUserIdx = i;
  }
  if (lastUserIdx === -1) throw Object.assign(new Error('a user message is required'), { status: 400 });

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const role = msg?.role;
    if (role === 'system' || role === 'developer') {
      const t = textFromContent(msg.content).text;
      if (t) systemParts.push(t);
      continue;
    }
    if (i === lastUserIdx) continue;
    const { text, images } = textFromContent(msg?.content);
    const imgNote = images.length ? ' [image omitted]' : '';
    const label = role === 'assistant' ? 'Assistant' : role === 'tool' ? 'Tool' : 'User';
    history.push(`${label}: ${text}${imgNote}`.trim());
  }

  const current = textFromContent(messages[lastUserIdx]?.content);
  const images = [];
  for (const img of current.images) {
    images.push(await loadImage(img, IMAGE_FETCH_TIMEOUT_MS));
  }
  if (images.length > 0 && !variant?.vision) {
    throw Object.assign(new Error(`model ${variant?.id || ''} is text only and does not accept images`), { status: 400 });
  }

  let question = current.text.trim();
  if (!question && images.length > 0) question = 'Analyze the attached image(s).';
  if (!question) throw Object.assign(new Error('empty user message'), { status: 400 });

  let promptText = question;
  if (history.length > 0) {
    promptText = `<conversation_history>\n${history.join('\n\n')}\n</conversation_history>\n\n${question}`;
  }

  let system = systemParts.join('\n\n').trim();
  if (Array.isArray(body.tools) && body.tools.length > 0) system = '';
  if (system.length > MAX_SYSTEM_APPEND) system = '';

  return { system, promptText, images };
}
