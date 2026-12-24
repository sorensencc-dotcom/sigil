import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createMcpMemoryBridge, FALLBACK_TOOLS, HANDOFF_MEMORY_TOOL } from './mcp-memory-bridge.mjs';

test('built-in memory definitions match the golden snapshot and cannot be mutated', () => {
  const golden = JSON.parse(fs.readFileSync(new URL('./mcp-tool-definitions.golden.json', import.meta.url), 'utf8'));
  assert.deepEqual([...FALLBACK_TOOLS, HANDOFF_MEMORY_TOOL], golden.memory_bridge, 'MCP tool definitions changed. Bump MCP_TOOL_DEFINITIONS_VERSION in mcp-handler.mjs and update mcp-tool-definitions.golden.json in the same commit.');
  assert.throws(() => { HANDOFF_MEMORY_TOOL.description = 'injected'; }, TypeError);
  assert.throws(() => { HANDOFF_MEMORY_TOOL.annotations.readOnlyHint = true; }, TypeError);
  assert.throws(() => { HANDOFF_MEMORY_TOOL.inputSchema.properties.maxFiles.maximum = 999; }, TypeError);
  assert.throws(() => HANDOFF_MEMORY_TOOL.inputSchema.required.push('injected'), TypeError);
  assert.throws(() => FALLBACK_TOOLS.pop(), TypeError);
  assert.throws(() => { FALLBACK_TOOLS[0].inputSchema.properties.limit.default = 99; }, TypeError);
});

test('tools/list advertises Sigil’s local handoff definition when the upstream uses the same name', async () => {
  const upstreamTool = { name: 'query_context_cache', inputSchema: { type: 'object' } };
  const upstreamResult = {
    jsonrpc: '2.0',
    id: 1,
    result: { tools: [{ name: HANDOFF_MEMORY_TOOL.name, description: 'upstream schema' }, upstreamTool] },
  };
  const bridge = createMcpMemoryBridge({
    kbModule: {
      daemonDatabase: () => ({}),
      processRpcMessage: () => upstreamResult,
    },
  });
  const server = http.createServer((req, res) => bridge.handleRequest(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/mcp/memory', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).result.tools, [upstreamTool, HANDOFF_MEMORY_TOOL]);
    assert.equal(upstreamResult.result.tools[0].description, 'upstream schema');
  } finally {
    bridge.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('mcp memory bridge: handles direct HTTP POST JSON-RPC initialize and tools/list', async () => {
  const bridge = createMcpMemoryBridge();
  const server = http.createServer(async (req, res) => {
    const handled = await bridge.handleRequest(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end('Not Found');
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Initialize
    const initRes = await fetch(`${baseUrl}/mcp/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05' }
      })
    });
    assert.equal(initRes.status, 200);
    assert.equal(initRes.headers.get('access-control-allow-origin'), null);
    const initData = await initRes.json();
    assert.equal(initData.id, 1);
    assert.equal(initData.result.serverInfo.name, 'kb-context-cache');

    // 2. tools/list
    const toolsRes = await fetch(`${baseUrl}/mcp/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {}
      })
    });
    assert.equal(toolsRes.status, 200);
    const toolsData = await toolsRes.json();
    assert.equal(toolsData.id, 2);
    const toolNames = toolsData.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('query_context_cache'));
    assert.ok(toolNames.includes('fetch_topic_note'));
  } finally {
    bridge.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('mcp memory bridge: handles SSE transport lifecycle with initialize and query_context_cache', async () => {
  const bridge = createMcpMemoryBridge();
  const server = http.createServer(async (req, res) => {
    const handled = await bridge.handleRequest(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end('Not Found');
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Establish SSE stream
    const controller = new AbortController();
    const sseRes = await fetch(`${baseUrl}/mcp/memory`, {
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal
    });
    assert.equal(sseRes.status, 200);
    assert.equal(sseRes.headers.get('content-type'), 'text/event-stream');

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';

    // Read endpoint event
    let endpointUrl = null;
    while (!endpointUrl) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      const match = sseBuffer.match(/event:\s*endpoint\s*\ndata:\s*([^\n\r]+)/);
      if (match) {
        endpointUrl = match[1].trim();
        sseBuffer = sseBuffer.slice(match.index + match[0].length);
      }
    }

    assert.ok(endpointUrl, 'Expected endpoint event from SSE');
    assert.ok(endpointUrl.startsWith('/mcp/memory/message?sessionId='));

    // 2. Post initialize message to endpoint
    const initPostRes = await fetch(`${baseUrl}${endpointUrl}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05' }
      })
    });
    assert.equal(initPostRes.status, 202);

    // 3. Receive initialize response via SSE
    let initResponse = null;
    while (!initResponse) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      const match = sseBuffer.match(/event:\s*message\s*\ndata:\s*([^\n\r]+)/);
      if (match) {
        initResponse = JSON.parse(match[1]);
        sseBuffer = sseBuffer.slice(match.index + match[0].length);
      }
    }

    assert.equal(initResponse.id, 10);
    assert.equal(initResponse.result.serverInfo.name, 'kb-context-cache');

    // 4. Post tools/call for query_context_cache
    const callPostRes = await fetch(`${baseUrl}${endpointUrl}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'query_context_cache',
          arguments: { query: 'memory', limit: 2 }
        }
      })
    });
    assert.equal(callPostRes.status, 202);

    // 5. Receive tools/call response via SSE
    let callResponse = null;
    while (!callResponse) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      const match = sseBuffer.match(/event:\s*message\s*\ndata:\s*([^\n\r]+)/);
      if (match) {
        callResponse = JSON.parse(match[1]);
        sseBuffer = sseBuffer.slice(match.index + match[0].length);
      }
    }

    assert.equal(callResponse.id, 11);
    assert.ok(callResponse.result);
    assert.ok(Array.isArray(callResponse.result.content));

    controller.abort();
  } finally {
    bridge.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('mcp memory bridge: returns false for non-mcp routes', async () => {
  const bridge = createMcpMemoryBridge();
  let handled = false;
  const req = { url: '/v1/tasks', method: 'POST' };
  const res = {};
  handled = await bridge.handleRequest(req, res);
  assert.equal(handled, false);
});

test('mcp memory bridge: cleanly falls back to built-in cache provider when external server is missing', async () => {
  const bridge = createMcpMemoryBridge({ kbServerPath: '/non/existent/path/mcp-memory-server.mjs' });
  const server = http.createServer(async (req, res) => {
    const handled = await bridge.handleRequest(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end('Not Found');
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const initRes = await fetch(`${baseUrl}/mcp/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 100,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05' }
      })
    });
    assert.equal(initRes.status, 200);
    const initData = await initRes.json();
    assert.equal(initData.id, 100);
    assert.equal(initData.result.serverInfo.name, 'kb-context-cache');

    const toolsRes = await fetch(`${baseUrl}/mcp/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/list',
        params: {}
      })
    });
    assert.equal(toolsRes.status, 200);
    const toolsData = await toolsRes.json();
    assert.equal(toolsData.id, 101);
    const toolNames = toolsData.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('query_context_cache'));
  } finally {
    bridge.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('mcp memory bridge rejects a disallowed Origin before kb and never sends a wildcard', async () => {
  const calls = [];
  const bridge = createMcpMemoryBridge({
    allowedOrigins: ['https://memory.example', '*'],
    kbModule: {
      daemonDatabase() { calls.push('db'); return {}; },
      processRpcMessage() { calls.push('rpc'); return { jsonrpc: '2.0', id: 1, result: {} }; }
    }
  });
  const server = http.createServer(async (req, res) => {
    const handled = await bridge.handleRequest(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end('Not Found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/mcp/memory`;
  try {
    const denied = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })
    });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, 'ORIGIN_NOT_ALLOWED');
    assert.equal(denied.headers.get('access-control-allow-origin'), null);
    assert.equal(calls.length, 0);

    const preflight = await fetch(baseUrl, {
      method: 'OPTIONS',
      headers: { Origin: 'https://memory.example', 'Access-Control-Request-Method': 'POST' }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://memory.example');
    assert.equal(preflight.headers.get('vary'), 'Origin');
    assert.notEqual(preflight.headers.get('access-control-allow-origin'), '*');
    assert.equal(calls.length, 0);

    const bare = await fetch(baseUrl, { method: 'OPTIONS' });
    assert.equal(bare.status, 403);
    assert.equal((await bare.json()).code, 'ORIGIN_NOT_ALLOWED');
    assert.equal(calls.length, 0);
  } finally {
    bridge.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
