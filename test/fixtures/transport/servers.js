import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    for (const socket of sockets) socket.destroy();
    await closed;
  });
  return server.address().port;
}

function forward(client, port, ready) {
  // Every fixture tunnel ends at a test-owned loopback server.
  const target = net.connect(port, '127.0.0.1', () => {
    ready(target);
    client.pipe(target).pipe(client);
  });
  target.on('error', () => client.destroy());
  client.once('close', () => target.destroy());
  target.once('close', () => client.destroy());
}

export async function connectProxy(t, targetPort, { tls, deny = false, resetConnections = 0 } = {}) {
  const requests = [];
  const server = tls ? https.createServer(tls) : http.createServer();
  server.on('connect', (req, client, head) => {
    requests.push({ authority: req.url, headers: req.headers });
    if (requests.length <= resetConnections) return client.destroy();
    if (deny) return client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
    forward(client, targetPort, target => {
      target.write(head);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    });
  });
  return { port: await listen(t, server), requests };
}

async function bytes(socket, length) {
  if (!length) return Buffer.alloc(0);
  let chunk;
  while ((chunk = socket.read(length)) === null) {
    if (socket.destroyed) throw new Error('SOCKS client disconnected');
    await once(socket, 'readable');
  }
  return chunk;
}

async function sizedString(socket) {
  const [length] = await bytes(socket, 1);
  return (await bytes(socket, length)).toString();
}

async function socksHandshake(socket, auth) {
  const [version, count] = await bytes(socket, 2);
  const methods = await bytes(socket, count);
  if (version !== 5 || !methods.includes(auth ? 2 : 0)) throw new Error('Unexpected SOCKS greeting');
  socket.write(Buffer.from([5, auth ? 2 : 0]));
  let username, password;
  if (auth) {
    await bytes(socket, 1);
    username = await sizedString(socket);
    password = await sizedString(socket);
    socket.write(Buffer.from([1, 0]));
  }
  const [, command, , type] = await bytes(socket, 4);
  if (command !== 1) throw new Error('Expected SOCKS CONNECT');
  let host;
  if (type === 1) host = (await bytes(socket, 4)).join('.');
  else if (type === 4) host = (await bytes(socket, 16)).toString('hex');
  else if (type === 3) host = await sizedString(socket);
  else throw new Error('Unknown SOCKS address type');
  const port = (await bytes(socket, 2)).readUInt16BE();
  return { type, host, port, username, password };
}

export async function socksProxy(t, targetPort, { auth = false, deny = false, resetConnections = 0 } = {}) {
  const requests = [];
  let connections = 0;
  const server = net.createServer(client => {
    connections++;
    if (connections <= resetConnections) return client.destroy();
    socksHandshake(client, auth).then(request => {
      requests.push(request);
      const reply = Buffer.from([5, deny ? 5 : 0, 0, 1, 127, 0, 0, 1, 0, 0]);
      if (deny) return client.end(reply);
      forward(client, targetPort, () => client.write(reply));
    }).catch(() => client.destroy());
  });
  return { port: await listen(t, server), requests, get connections() { return connections; } };
}
