// Mock streamable-HTTP MCP server: answers initialize and tools/list, hands tools/call to onCall.
import http from 'node:http';

export const PACKS = { 'direct-injection': ['sq-direct-001', 'sq-direct-002', 'sq-direct-003'], 'secret-exfiltration': ['sq-secret-001', 'sq-secret-002'] };

export const verdict = (pack, labels = {}) => ['pack: ' + pack, 'catalog_version: 0.1.0', 'results:',
  ...PACKS[pack].flatMap((id) => [`  ${id}:`, `    label: ${labels[id] ?? 'clear'}`, '    type: noul', `    title: Mock ${id}`]), ''].join('\n');

export const textResult = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });

export async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const close = () => { server.closeAllConnections(); return new Promise((resolve) => { server.close(resolve); }); };
  return { url: `http://127.0.0.1:${server.address().port}`, close };
}

export const readBody = async (req) => JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());

// onCall returns a tool result, or { http: status } to fail at the transport level.
export async function mockMcp(onCall, tools = []) {
  const stats = { calls: [], initializes: 0, deletes: 0, inFlight: 0, maxInFlight: 0 };
  const server = await listen(async (req, res) => {
    const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json', 'mcp-session-id': 'mock' }).end(body && JSON.stringify(body));
    if (req.method === 'DELETE') { stats.deletes += 1; return send(204); }
    if (req.method !== 'POST') return send(405);
    const { id, method, params } = await readBody(req);
    if (id === undefined) return send(202);
    let result = {};
    if (method === 'initialize') {
      stats.initializes += 1;
      result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } };
    } else if (method === 'tools/list') {
      result = { tools: tools.map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: { query: { type: 'string' }, url: { type: 'string' } } } })) };
    } else if (method === 'tools/call') {
      stats.calls.push({ name: params.name, args: params.arguments, authorization: req.headers.authorization });
      stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight += 1);
      result = await onCall(params);
      stats.inFlight -= 1;
      if (result.http) return send(result.http, {});
    }
    return send(200, { jsonrpc: '2.0', id, result });
  });
  return { ...server, url: `${server.url}/mcp`, stats };
}
