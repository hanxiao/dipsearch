// OpenAI and Anthropic wire formats. Each writer turns one run into a stream (start, trace, fail, finish) or a JSON body.
import crypto from 'node:crypto';

const newId = () => crypto.randomBytes(12).toString('hex');
const bearer = (headers) => /^Bearer\s+(.+)$/i.exec(headers.authorization ?? '')?.[1].trim();
const apiKey = (headers) => headers['x-api-key']?.trim();
const jinaKey = (headers) => headers['x-jina-api-key']?.trim();
const errorType = (status, types) => types[status] ?? (status >= 500 ? types[500] : 'invalid_request_error');

export const openai = {
  name: 'openai',
  key: (headers) => bearer(headers) || jinaKey(headers) || apiKey(headers),
  missingKey: 'missing Jina API key: send Authorization: Bearer <key> or X-Jina-API-Key',
  error: (status, message, code = null) => ({
    error: { message, type: errorType(status, { 401: 'authentication_error', 429: 'rate_limit_error', 500: 'server_error' }), param: null, code }, message,
  }),
  writer(res, model, body) {
    const base = { id: `chatcmpl-${newId()}`, created: Math.floor(Date.now() / 1000), model };
    const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    const chunk = (delta, finish_reason = null, extra = {}) =>
      send({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }], ...extra });
    const usageOf = (u) => {
      const prompt = u.input + u.cacheRead + u.cacheWrite;
      return { prompt_tokens: prompt, completion_tokens: u.output, total_tokens: prompt + u.output, prompt_tokens_details: { cached_tokens: u.cacheRead } };
    };
    return {
      start: () => chunk({ role: 'assistant', content: '', reasoning_content: '' }),
      trace: (text, event) => chunk({ content: '', reasoning_content: text }, null, event && { dipsearch: event }),
      fail(message) {
        send({ error: openai.error(500, message).error });
        res.end('data: [DONE]\n\n');
      },
      finish({ answer, truncated, usage, stats }) {
        const separate = body.stream_options?.include_usage === true;
        if (answer) chunk({ content: answer });
        chunk({}, truncated ? 'length' : 'stop', { dipsearch: { type: 'final', stats }, ...(!separate && { usage: usageOf(usage) }) });
        if (separate) send({ ...base, object: 'chat.completion.chunk', choices: [], usage: usageOf(usage) });
        res.end('data: [DONE]\n\n');
      },
      json: ({ answer, trace, events, truncated, usage, stats }) => ({
        ...base, object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: answer, reasoning_content: trace }, finish_reason: truncated ? 'length' : 'stop' }],
        usage: usageOf(usage), dipsearch: { trace: events, trace_text: trace, stats },
      }),
    };
  },
};

export const anthropic = {
  name: 'anthropic',
  key: (headers) => apiKey(headers) || jinaKey(headers) || bearer(headers),
  missingKey: 'missing Jina API key: send x-api-key or X-Jina-API-Key',
  error: (status, message) => ({
    type: 'error', message,
    error: { type: errorType(status, { 401: 'authentication_error', 402: 'permission_error', 403: 'permission_error', 404: 'not_found_error', 429: 'rate_limit_error', 500: 'api_error' }), message },
  }),
  writer(res, model) {
    const base = { id: `msg_${newId()}`, type: 'message', role: 'assistant', model };
    const send = (type, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const usageOf = (u) => ({ input_tokens: u.input, output_tokens: u.output, cache_read_input_tokens: u.cacheRead, cache_creation_input_tokens: u.cacheWrite });
    let index = -1;
    const open = (content_block) => send('content_block_start', { index: index += 1, content_block });
    const delta = (value) => send('content_block_delta', { index, delta: value });
    const close = () => send('content_block_stop', { index });
    return {
      start: () => send('message_start', { message: { ...base, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }),
      trace(text) {
        if (index < 0) open({ type: 'thinking', thinking: '', signature: '' });
        delta({ type: 'thinking_delta', thinking: text });
      },
      fail(message) {
        send('error', { error: { type: 'api_error', message } });
        res.end();
      },
      finish({ answer, truncated, usage }) {
        if (index === 0) {
          delta({ type: 'signature_delta', signature: 'dipsearch' });
          close();
        }
        open({ type: 'text', text: '' });
        if (answer) delta({ type: 'text_delta', text: answer });
        close();
        send('message_delta', { delta: { stop_reason: truncated ? 'max_tokens' : 'end_turn', stop_sequence: null }, usage: usageOf(usage) });
        send('message_stop');
        res.end();
      },
      json: ({ answer, trace, events, truncated, usage, stats }) => ({
        ...base, content: [...(trace ? [{ type: 'thinking', thinking: trace, signature: 'dipsearch' }] : []), { type: 'text', text: answer }],
        stop_reason: truncated ? 'max_tokens' : 'end_turn', stop_sequence: null, usage: usageOf(usage), dipsearch: { trace: events, stats },
      }),
    };
  },
};
