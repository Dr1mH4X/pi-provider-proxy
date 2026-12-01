import dns from 'node:dns';
import { addAbortListener, once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { buildConnector, Client } from 'undici';
import { retryConnection } from './connection-retry.js';
import { isLoopbackHost } from './local-target.js';
import { openSocks, SOCKS_HANDSHAKE_TIMEOUT_MS, socksFailure, validateProxyUrl } from './transport.js';

const handshakeTimeout = 10_000;
const connectionOptions = Symbol('session connection options');

function httpTunnel(proxy) {
  const headers = {};
  if (proxy.username || proxy.password) {
    const basic = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
    headers['proxy-authorization'] = `Basic ${Buffer.from(basic).toString('base64')}`;
  }
  // The CONNECT Host header names the destination. Verify outer TLS against the proxy.
  const connect = buildConnector({ rejectUnauthorized: true });
  return async ({ host, port }, signal) => {
    const authority = `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
    // A successful CONNECT detaches the socket from this one-use client.
    const client = new Client(proxy.origin, {
      connect: (options, callback) => connect({ ...options, servername: undefined }, callback),
    });
    try {
      const { socket, statusCode } = await client.connect({
        path: authority, headers: { ...headers, host: authority },
        signal: AbortSignal.any([signal, AbortSignal.timeout(handshakeTimeout)]),
      });
      if (statusCode === 200) return socket;
      socket.destroy();
      throw new Error('Proxy refused CONNECT.');
    } finally {
      await client.destroy();
    }
  };
}

function lookupDestination(lookup, host, family, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = addAbortListener(signal, () => reject(signal.reason));
    function done(error, address) {
      abort[Symbol.dispose]();
      if (error) reject(error);
      else resolve(address);
    }
    try { lookup(host, { family }, done); }
    catch (error) { done(error); }
  });
}

function socksTunnel(url) {
  const proxy = {
    type: 5, host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 1080),
    userId: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
  };
  return async ({ host, port, lookup = dns.lookup, family = 0 }, signal) => {
    if (url.protocol === 'socks5:' && !isIP(host)) {
      host = await lookupDestination(lookup, host, family, signal);
    }
    if (Buffer.byteLength(host) > 255) throw new Error('SOCKS destination name is too long.');
    signal.throwIfAborted();
    try {
      return await openSocks({
        command: 'connect', proxy, destination: { host, port: Number(port) }, timeout: SOCKS_HANDSHAKE_TIMEOUT_MS,
      }, signal);
    } catch (error) { throw socksFailure(error); }
  };
}

function remoteAgent(core, tunnel, timeout) {
  // One-use sockets let an old route drain naturally, including upgrades and streams.
  const agent = new core.Agent();
  const open = agent.createConnection.bind(agent);
  const secure = core === https;
  agent.createConnection = (options, callback) => {
    const request = options[connectionOptions];
    const deadline = AbortSignal.timeout(timeout);
    const signal = AbortSignal.any([request.signal, deadline]);
    let tunnelFailure;
    async function connect() {
      let socket;
      if (tunnel) {
        try { socket = await tunnel(options, signal); }
        catch (error) {
          signal.throwIfAborted();
          tunnelFailure = error;
          throw error;
        }
        if (!secure) return socket;
      }
      try {
        signal.throwIfAborted();
        socket = open(socket ? { ...options, socket } : options);
        await once(socket, secure ? 'secureConnect' : 'connect', { signal });
        return socket;
      } catch (error) { socket?.destroy(); throw error; }
    }
    retryConnection(connect, { signal }).then(socket => callback(null, socket), error => {
      if (error === deadline.reason) {
        callback(Object.assign(new Error('Connection timed out.'), { code: 'ETIMEDOUT' }));
        return;
      }
      // Preserve the existing redaction for errors from proxy negotiation.
      callback(error === tunnelFailure ? new Error('Session proxy connection failed.') : error);
    });
  };
  return agent;
}

function pendingConnection(req) {
  const connection = new AbortController();
  const descriptor = Object.getOwnPropertyDescriptor(req, 'destroy');
  const destroy = req.destroy;
  function cancel(error, ...args) {
    const result = destroy.call(this, error, ...args);
    if (this === req && req.destroyed) connection.abort(error ?? Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
    return result;
  }
  function release() {
    req.removeListener('socket', release);
    req.removeListener('close', release);
    if (Object.getOwnPropertyDescriptor(req, 'destroy')?.value !== cancel) return;
    if (descriptor) Object.defineProperty(req, 'destroy', descriptor);
    else delete req.destroy;
  }
  // Node emits close only after the agent's connection callback, so observe destroy while it is pending.
  Object.defineProperty(req, 'destroy', { configurable: true, writable: true, value: cancel });
  req.once('socket', release);
  req.once('close', release);
  return connection;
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
    if (active && !local) {
      if (req.destroyed) return req.onSocket(null);
      options = { ...options, [connectionOptions]: pendingConnection(req) };
    }
    req.agent = delegate;
    delegate.addRequest(req, options);
  };
  core.globalAgent = router;
  return {
    configure(blocked, tunnel, timeout) { remote = blocked ? undefined : remoteAgent(core, tunnel, timeout); },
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
      let timeout = handshakeTimeout;
      let blocked = route instanceof Error;
      if (!blocked && route !== 'direct') {
        try {
          const url = new URL(validateProxyUrl(route));
          if (url.protocol.startsWith('socks')) {
            tunnel = socksTunnel(url);
            timeout = SOCKS_HANDSHAKE_TIMEOUT_MS;
          } else tunnel = httpTunnel(url);
        } catch {
          blocked = true;
        }
      }
      installed ??= [install(http), install(https)];
      for (const binding of installed) binding.configure(blocked, tunnel, timeout);
    },
    dispose: restore,
  };
}
