import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const bin = fileURLToPath(new URL('../../bin/sigil.mjs', import.meta.url));

test('inbox --watch handles a delivery once when stream events arrive together', async (t) => {
  let acked = false;
  let acks = 0;
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url.startsWith('/v1/inbox')) {
      const items = acked ? [] : [{ delivery_id: 'del_1', envelope: { message_id: 'msg_1', created_at: '2026-12-24T00:00:00Z', sender: { endpoint_id: 'ep_peer' }, message_type: 'chat.message', body: { text: 'hi' } } }];
      return setTimeout(() => response.end(JSON.stringify({ items })), 200);
    }
    acked = true; acks += 1;
    response.end('{}');
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (socket) => {
    socket.send(JSON.stringify({ type: 'delivered' }));
    socket.send(JSON.stringify({ type: 'delivered' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-watch-'));
  const identity = path.join(dir, 'identity.json');
  fs.writeFileSync(identity, JSON.stringify({ endpoint_id: 'ep_watch', relay_token: 'watch-token' }));
  const child = spawn(process.execPath, [bin, 'inbox', '--watch', '--identity', identity, '--relay-url', `http://127.0.0.1:${port}`, '--stream-url', `ws://127.0.0.1:${port}`], { cwd: dir, stdio: 'ignore' });
  t.after(async () => {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill(); await exited;
    for (const socket of wss.clients) socket.terminate();
    wss.close(); server.closeAllConnections(); server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  while (!acks) await new Promise((resolve) => setTimeout(resolve, 100));
  // Room for a second, overlapping poll to finish.
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(acks, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'inbox.jsonl'), 'utf8').trim().split('\n').length, 1);
});
