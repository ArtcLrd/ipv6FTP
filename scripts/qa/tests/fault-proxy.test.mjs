// Offline: a stub API on loopback. Run: node --test scripts/qa/tests/fault-proxy.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFaultProxy } from '../fault-proxy.mjs';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

async function setup(t, status = 200) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fault-'));
  const armFile = path.join(dir, 'fault.armed');
  const seen = [];
  const lines = [];
  const api = http.createServer((req, res) => { seen.push(req.url); res.writeHead(status); res.end('ok'); });
  api.on('upgrade', (req, socket) => socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'));
  const apiPort = await listen(api);
  const proxy = createFaultProxy({ armFile, apiPort, holdMs: 5000, log: (line) => lines.push(line) });
  const port = await listen(proxy);
  t.after(() => {
    proxy.closeAllConnections(); proxy.close(); api.closeAllConnections(); api.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const send = (url, method = 'POST') => fetch(`http://127.0.0.1:${port}${url}`, { method, signal: AbortSignal.timeout(500) });
  return { armFile, seen, lines, send, port };
}

test('forwards normally when nothing is armed', async (t) => {
  const { send, seen } = await setup(t);
  assert.equal((await send('/api/v2/auth/refresh')).status, 200);
  assert.deepEqual(seen, ['/api/v2/auth/refresh']);
});

test('reaches the API, withholds one reply, then disarms', async (t) => {
  const { send, seen, armFile } = await setup(t);
  fs.writeFileSync(armFile, 'refresh\r\n');
  await assert.rejects(send('/api/v2/auth/refresh'), { name: 'TimeoutError' });
  assert.equal(seen.length, 1);
  assert.equal(fs.existsSync(armFile), false);
  assert.equal((await send('/api/v2/auth/refresh')).status, 200);
});

test('ignores other paths and methods', async (t) => {
  const { send, armFile } = await setup(t);
  fs.writeFileSync(armFile, 'reset');
  assert.equal((await send('/api/v2/recovery/prove')).status, 200);
  assert.equal((await send('/api/v2/recovery/complete', 'GET')).status, 200);
  assert.equal(fs.existsSync(armFile), true);
});

test('a rejected request keeps the fault armed', async (t) => {
  const { send, armFile } = await setup(t, 409);
  fs.writeFileSync(armFile, 'activate');
  assert.equal((await send('/api/v2/auth/setup/activate')).status, 409);
  assert.equal(fs.existsSync(armFile), true);
});

test('logs the path without its query', async (t) => {
  const { send, armFile, lines } = await setup(t);
  fs.writeFileSync(armFile, 'refresh');
  await assert.rejects(send('/api/v2/auth/refresh?secret=value'));
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes('secret'));
});

test('passes a WebSocket upgrade through', async (t) => {
  const { port } = await setup(t);
  const reply = await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write('GET /api/v2/events/stream HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'));
    socket.once('data', (data) => { socket.destroy(); resolve(data.toString()); });
    socket.once('error', reject);
  });
  assert.match(reply, /^HTTP\/1\.1 101/);
});
