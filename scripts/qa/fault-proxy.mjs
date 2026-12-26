// Test-only proxy between the tunnel and the disposable API. When a fault is armed
// it lets the API process one matching request, then withholds the reply, so the
// app sees a lost response. Logs method, path and status only.
// Usage: node fault-proxy.mjs <arm-file> [listen-port] [api-port]
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

export const FAULTS = {
  reset: '/api/v2/recovery/complete',
  activate: '/api/v2/auth/setup/activate',
  refresh: '/api/v2/auth/refresh',
};

export function createFaultProxy({ armFile, apiPort, holdMs = 120000, log = console.log }) {
  const armedFor = (method, path) => {
    let name;
    try { name = fs.readFileSync(armFile, 'utf8').trim(); } catch { return null; }
    return method === 'POST' && FAULTS[name] === path ? name : null;
  };

  const server = http.createServer((req, res) => {
    const path = req.url.split('?')[0];
    const fault = armedFor(req.method, path);
    const upstream = http.request(
      { host: '127.0.0.1', port: apiPort, method: req.method, path: req.url, headers: req.headers },
      (reply) => {
        // Only a successful request is worth losing; a rejected one stays armed.
        if (fault && reply.statusCode < 300 && armedFor(req.method, path) === fault) {
          fs.rmSync(armFile, { force: true });
          log(`fault=${fault} WITHHELD method=${req.method} path=${path} api_status=${reply.statusCode}`);
          reply.resume();
          const timer = setTimeout(() => res.destroy(), holdMs);
          res.on('close', () => clearTimeout(timer));
          return;
        }
        if (fault) log(`fault=${fault} still armed method=${req.method} path=${path} api_status=${reply.statusCode}`);
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });

  // The account event stream is a WebSocket; pass it through untouched.
  server.on('upgrade', (req, socket, head) => {
    const upstream = net.connect(apiPort, '127.0.0.1', () => {
      let request = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) request += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      upstream.write(`${request}\r\n`);
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [armFile, listen = '8090', api = '8080'] = process.argv.slice(2);
  if (!armFile) throw new Error('usage: fault-proxy.mjs <arm-file> [listen-port] [api-port]');
  createFaultProxy({ armFile, apiPort: Number(api) })
    .listen(Number(listen), '127.0.0.1', () => console.log('fault proxy ready'));
}
