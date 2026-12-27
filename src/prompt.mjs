// Turns an OpenAI or Anthropic request body into { system, promptText, images }.
import dns from 'node:dns/promises';
import { BlockList } from 'node:net';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

const PRIVATE = new BlockList();
for (const cidr of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24',
  '192.168.0.0/16', '224.0.0.0/3', '::/127', 'fc00::/7', 'fe80::/10', 'ff00::/8']) {
  const [net, prefix] = cidr.split('/');
  PRIVATE.addSubnet(net, Number(prefix), net.includes(':') ? 'ipv6' : 'ipv4');
}

function parseContent(content) {
  if (typeof content === 'string') return { text: content, images: [] };
  const texts = [], images = [];
  for (const part of Array.isArray(content) ? content : []) {
    if (part?.type === 'text' && typeof part.text === 'string') texts.push(part.text);
    else if (part?.type === 'image_url') images.push(part.image_url?.url ?? part.image_url);
    else if (part?.type === 'image') {
      const { data, url, media_type: mimeType = part.mimeType ?? 'image/png' } = part.source ?? part;
      images.push(data ? { type: 'image', data, mimeType } : url);
    }
  }
  return { text: texts.join('\n'), images: images.filter((i) => i?.data || (i && typeof i === 'string')) };
}

async function loadImage(image) {
  if (image.data) return image;
  const inline = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(image);
  if (inline) {
    if (!inline[2]) throw badRequest('image data URL must be base64 encoded');
    return { type: 'image', data: inline[3], mimeType: inline[1] || 'image/png' };
  }
  const url = URL.parse(image);
  if (!/^https?:$/.test(url?.protocol)) throw badRequest('unsupported image URL');
  try {
    const addresses = await dns.lookup(url.hostname.replace(/^\[|\]$/g, ''), { all: true });
    if (addresses.some((a) => PRIVATE.check(a.address, `ipv${a.family}`))) throw badRequest('image URL host is not allowed');
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
    if (res.status >= 300 && res.status < 400) throw badRequest('image redirects are not allowed');
    if (!res.ok) throw badRequest(`failed to fetch image: HTTP ${res.status}`);
    const tooLarge = (bytes) => { if (bytes > MAX_IMAGE_BYTES) throw badRequest('image exceeds 10MB limit'); };
    tooLarge(Number(res.headers.get('content-length')));
    const chunks = [];
    let total = 0;
    for await (const chunk of res.body) {
      tooLarge(total += chunk.length);
      chunks.push(chunk);
    }
    return { type: 'image', data: Buffer.concat(chunks).toString('base64'), mimeType: (res.headers.get('content-type') || 'image/png').split(';')[0].trim() };
  } catch (e) {
    throw e.status ? e : badRequest(`failed to fetch image: ${e.name === 'TimeoutError' ? 'timeout' : e.message}`);
  }
}

// System and developer messages join the system prompt; every turn but the last user one becomes flattened history.
export async function preparePrompt(body, { vision, modelId }) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) throw badRequest('messages is required');
  const lastUser = messages.findLastIndex((m) => m?.role === 'user');
  if (lastUser === -1) throw badRequest('a user message is required');
  const system = [parseContent(body.system).text];
  const history = [];
  messages.forEach((msg, i) => {
    if (i === lastUser) return;
    const { text, images } = parseContent(msg?.content);
    if (msg?.role === 'system' || msg?.role === 'developer') system.push(text);
    else history.push(`${{ assistant: 'Assistant', tool: 'Tool' }[msg?.role] ?? 'User'}: ${text}${images.length ? ' [image omitted]' : ''}`.trim());
  });
  const current = parseContent(messages[lastUser].content);
  if (current.images.length && !vision) throw badRequest(`model ${modelId} is text only and does not accept images`);
  const images = await Promise.all(current.images.map(loadImage));
  const question = current.text.trim() || (images.length ? 'Analyze the attached image(s).' : '');
  if (!question) throw badRequest('empty user message');
  return {
    system: system.filter(Boolean).join('\n\n').trim(),
    promptText: history.length ? `<conversation_history>\n${history.join('\n\n')}\n</conversation_history>\n\n${question}` : question,
    images,
  };
}
