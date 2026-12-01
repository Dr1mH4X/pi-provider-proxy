import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { buildConnector, Client } from 'undici';
import { SocksClient } from 'socks';
import { isLoopbackHost } from './local-target.js';
import { SOCKS_HANDSHAKE_TIMEOUT_MS, validateProxyUrl } from './transport.js';

const handshakeTimeout = 10_000;

function httpTunnel(proxy) {
  const headers = {};
  if (proxy.username || proxy.password) {
    const basic = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
    headers['proxy-authorization'] = `Basic ${Buffer.from(basic).toString('base64')}`;
  }
  // The CONNECT Host header names the destination. Verify outer TLS against the proxy.
  const connect = buildConnector({ rejectUnauthorized: true });
  return async ({ host, port }) => {
    const authority = `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
    // A successful CONNECT detaches the socket from this one-use client.
    const client = new Client(proxy.origin, {
      connect: (options, callback) => connect({ ...options, servername: undefined }, callback),
    });
    try {
      const { socket, statusCode } = await client.connect({
        path: authority, headers: { ...headers, host: authority }, signal: AbortSignal.timeout(handshakeTimeout),
      });
      if (statusCode === 200) return socket;
      socket.destroy();
      throw new Error('Proxy refused CONNECT.');
    } finally {
      await client.destroy();
    }
  };
}

function socksTunnel(url) {
  const proxy = {
    type: 5, host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 1080),
    userId: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
  };
  return async ({ host, port, lookup = dns.lookup, family = 0 }) => {
    if (url.protocol === 'socks5:' && !isIP(host)) {
      host = await new Promise((resolve, reject) => {
        lookup(host, { family }, (error, address) => error ? reject(error) : resolve(address));
      });
    }
    if (Buffer.byteLength(host) > 255) throw new Error('SOCKS destination name is too long.');
    const { socket } = await SocksClient.createConnection({
      command: 'connect', proxy, destination: { host, port: Number(port) }, timeout: SOCKS_HANDSHAKE_TIMEOUT_MS,
    });
    return socket;
  };
}

function remoteAgent(core, tunnel) {
  // One-use sockets let an old route drain naturally, including upgrades and streams.
  const agent = new core.Agent();
  if (!tunnel) return agent;
  const secureConnection = agent.createConnection.bind(agent);
  agent.createConnection = (options, callback) => {
    tunnel(options).then(socket => {
      if (core === https) {
        try {
          socket = secureConnection({ ...options, socket });
        } catch (error) {
          socket.destroy();
          return callback(error);
        }
      }
      callback(null, socket);
    }, () => {
      // Both proxy response details and SocksClientError.options can contain credentials.
      callback(new Error('Session proxy connection failed.'));
    });
  };
  return agent;
}

function hasProxyAuthorization(req, headers) {
  if (req.hasHeader('proxy-authorization')) return true;
  if (!Array.isArray(headers)) return false;
  // Core also accepts headers as pairs or a flat array. These bypass req's header map.
  const names = Array.isArray(headers[0]) ? headers.map(([name]) => name) : headers.filter((_, i) => i % 2 === 0);
  return names.some(name => String(name).toLowerCase() === 'proxy-authorization');
}

function install(core) {
  const original = core.globalAgent;
  // Core uses defaultAgent.constructor for the explicit { agent: false } case.
  const router = new core.Agent();
  let remote;
  let active = true;
  router.addRequest = (req, options) => {
    const local = options.socketPath || isLoopbackHost(options.host);
    const delegate = active && !local ? remote : original;
    if (!delegate) return req.onSocket(null, new Error('Session HTTP route is unavailable.'));
    if (active && !local && hasProxyAuthorization(req, options.headers)) {
      return req.onSocket(null, new Error('Set proxy credentials on the proxy URL.'));
    }
    req.agent = delegate;
    delegate.addRequest(req, options);
  };
  core.globalAgent = router;
  return {
    configure(blocked, tunnel) { remote = blocked ? undefined : remoteAgent(core, tunnel); },
    restore() {
      active = false;
      remote = undefined;
      if (core.globalAgent === router) core.globalAgent = original;
    },
  };
}

/** Route requests that use the process defaults until the session is disabled or disposed. */
export function createSessionHttp() {
  let installed;
  function restore() {
    for (const binding of installed ?? []) binding.restore();
    installed = undefined;
  }
  return {
    set(route) {
      if (route === undefined) return restore();
      let tunnel;
      let blocked = route instanceof Error;
      if (!blocked && route !== 'direct') {
        try {
          const url = new URL(validateProxyUrl(route));
          tunnel = url.protocol.startsWith('socks') ? socksTunnel(url) : httpTunnel(url);
        } catch {
          blocked = true;
        }
      }
      installed ??= [install(http), install(https)];
      for (const binding of installed) binding.configure(blocked, tunnel);
    },
    dispose: restore,
  };
}
