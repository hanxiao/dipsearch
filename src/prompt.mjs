// Normalizes OpenAI / Anthropic request bodies into one Pi prompt: system text (append),
// flattened history, current question, and images.
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_FETCH_TIMEOUT_MS = 15000;
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

function textFromContent(content) {
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: '', images: [] };
  const texts = [], images = [];
  for (const p of content) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'text' && typeof p.text === 'string') texts.push(p.text);
    else if (p.type === 'image_url') {
      const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
      if (url) images.push({ kind: 'url', url });
    } else if (p.type === 'image') {
      const s = p.source || {};
      if (s.type === 'base64' && s.data) images.push({ kind: 'base64', data: s.data, mimeType: s.media_type || 'image/png' });
      else if (s.type === 'url' && s.url) images.push({ kind: 'url', url: s.url });
      else if (p.data && p.mimeType) images.push({ kind: 'base64', data: p.data, mimeType: p.mimeType });
    }
  }
  return { text: texts.join('\n'), images };
}

const privateV4 = (h) => {
  const p = h.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = p;
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0)) || a >= 224;
};

const privateHost = (host) => {
  const h = String(host).replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!h || /^(localhost|metadata|::|::1)$/.test(h) || /\.(localhost|internal|local|metadata)$/.test(h)) return true;
  if (privateV4(h)) return true;
  const m = /(?:^|:)ffff:(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/.exec(h);
  if (m) return m[3] ? privateV4(m[3]) : privateV4([(parseInt(m[1], 16) >> 8), (parseInt(m[1], 16) & 255), (parseInt(m[2], 16) >> 8), (parseInt(m[2], 16) & 255)].join('.'));
  return h.includes(':') && (/^f[cd]/.test(h) || /^fe[89ab]/.test(h) || /^ff/.test(h));
};

async function loadImage(img, timeoutMs) {
  if (img.kind === 'base64') return { type: 'image', data: img.data, mimeType: img.mimeType || 'image/png' };
  const data = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(img.url);
  if (data) {
    if (!data[2]) throw badRequest('image data URL must be base64 encoded');
    return { type: 'image', data: data[3], mimeType: data[1] || 'image/png' };
  }
  let parsed;
  try { parsed = new URL(img.url); } catch { throw badRequest('unsupported image URL'); }
  if (!/^https?:$/.test(parsed.protocol)) throw badRequest('unsupported image URL');
  if (privateHost(parsed.hostname)) throw badRequest('image URL host is not allowed');
  let res;
  try { res = await fetch(parsed, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) }); }
  catch (e) { throw badRequest(`failed to fetch image: ${e.name === 'TimeoutError' ? 'timeout' : e.message}`); }
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) throw badRequest('image redirects are not allowed');
  if (!res.ok) throw badRequest(`failed to fetch image: HTTP ${res.status}`);
  if (Number(res.headers.get('content-length') || 0) > MAX_IMAGE_BYTES) throw badRequest('image exceeds 10MB limit');
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > MAX_IMAGE_BYTES) throw badRequest('image exceeds 10MB limit');
    chunks.push(Buffer.from(chunk));
  }
  return { type: 'image', data: Buffer.concat(chunks).toString('base64'), mimeType: (res.headers.get('content-type') || 'image/png').split(';')[0].trim() };
}

export async function preparePrompt(body, { variant }) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) throw badRequest('messages is required');
  const systemParts = typeof body.system === 'string' ? [body.system]
    : Array.isArray(body.system) ? body.system.filter((b) => b?.type === 'text' && b.text).map((b) => b.text) : [];
  const lastUserIdx = messages.findLastIndex((m) => m?.role === 'user');
  if (lastUserIdx === -1) throw badRequest('a user message is required');
  const history = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i], role = msg?.role;
    if (role === 'system' || role === 'developer') { const { text } = textFromContent(msg.content); if (text) systemParts.push(text); }
    else if (i !== lastUserIdx) {
      const { text, images } = textFromContent(msg?.content);
      history.push(`${role === 'assistant' ? 'Assistant' : role === 'tool' ? 'Tool' : 'User'}: ${text}${images.length ? ' [image omitted]' : ''}`.trim());
    }
  }
  const current = textFromContent(messages[lastUserIdx]?.content);
  const images = await Promise.all(current.images.map((img) => loadImage(img, IMAGE_FETCH_TIMEOUT_MS)));
  if (images.length && !variant?.vision) throw badRequest(`model ${variant?.id || ''} is text only and does not accept images`);
  const question = current.text.trim() || (images.length ? 'Analyze the attached image(s).' : '');
  if (!question) throw badRequest('empty user message');
  const promptText = history.length ? `<conversation_history>\n${history.join('\n\n')}\n</conversation_history>\n\n${question}` : question;
  return { system: systemParts.join('\n\n').trim(), promptText, images };
}
