import { lookup } from 'node:dns/promises';
import { addAbortListener, once } from 'node:events';
import { connect as openTcp, isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { Agent, Client, Pool, ProxyAgent, Request as UndiciRequest, buildConnector, fetch as dispatchFetch } from 'undici';
import { SocksClient } from 'socks';
import { createConnectionDemand } from './connection-demand.js';
import { retryConnector } from './connection-retry.js';

export const SOCKS_HANDSHAKE_TIMEOUT_MS = 20_000;
const modelPoolOptions = { connections: 4, keepAliveTimeout: 90_000, keepAliveMaxTimeout: 90_000 };

function invalidProxy() {
  return new TypeError('Invalid proxy URL (expected an HTTP, HTTPS, SOCKS5, or SOCKS5H proxy authority).');
}

/** Return a normalized URL. The return value can contain credentials and is private. */
export function validateProxyUrl(value) {
  const text = value instanceof URL ? value.href : value;
  if (typeof text !== 'string' || /[\s\x00-\x1f\x7f\\]/u.test(text) ||
      !/^(?:https?|socks5h?):\/\/[^/?#]+\/?$/i.test(text)) {
    throw invalidProxy();
  }
  try {
    const url = new URL(text);
    const hostname = domainToASCII(url.hostname);
    if (!hostname || url.port === '0') throw invalidProxy();
    url.hostname = hostname;
    const credentials = [url.username, url.password].map(decodeURIComponent);
    if (url.protocol.startsWith('socks') && credentials.some(s => Buffer.byteLength(s) > 255)) {
      throw invalidProxy();
    }
    return url.href;
  } catch {
    // URL parser errors can retain the entire input, including the password.
    throw invalidProxy();
  }
}

export function socksFailure(error) {
  // SocksClientError also holds the plaintext proxy credentials. Copy only a code.
  const msg = error?.message ?? '';
  let code = 'SOCKS_CONNECT';
  if (msg === 'Proxy connection timed out' || /\bETIMEDOUT\b/.test(msg)) code = 'SOCKS_TIMEOUT';
  else if (msg === 'Socket closed' || /\bECONNRESET\b/.test(msg)) code = 'SOCKS_RESET';
  else if (/Authentication failed|authentication type/i.test(msg)) code = 'SOCKS_AUTH';
  return Object.assign(new Error('SOCKS proxy connection failed.'), { code });
}

export async function openSocks(options, signal) {
  if (!signal) return (await SocksClient.createConnection(options)).socket;
  signal.throwIfAborted();
  const { host, port } = options.proxy;
  const socket = openTcp({ host, port });
  const abort = addAbortListener(signal, () => socket.destroy());
  try {
    await once(socket, 'connect', { signal });
    socket.setNoDelay(true);
    await SocksClient.createConnection({ ...options, existing_socket: socket });
    signal.throwIfAborted();
    return socket;
  } catch (error) {
    socket.destroy();
    signal.throwIfAborted();
    throw error;
  } finally {
    abort[Symbol.dispose]();
  }
}

function directConnector() {
  const tlsConnect = buildConnector({ rejectUnauthorized: true });
  return (options, callback) => {
    (async () => {
      const signal = options.signal;
      signal?.throwIfAborted();
      const socket = openTcp({
        host: options.hostname, port: Number(options.port || (options.protocol === 'https:' ? 443 : 80)),
        localAddress: options.localAddress,
      });
      const abort = signal && addAbortListener(signal, () => socket.destroy());
      try {
        await once(socket, 'connect', { signal });
        socket.setNoDelay(true);
        if (options.protocol !== 'https:') return socket;
        return await new Promise((resolve, reject) => {
          tlsConnect({ ...options, httpSocket: socket }, (error, secured) => error ? reject(error) : resolve(secured));
        });
      } catch (error) {
        socket.destroy();
        signal?.throwIfAborted();
        throw error;
      } finally {
        abort?.[Symbol.dispose]();
      }
    })().then(socket => callback(null, socket), callback);
  };
}

function socksConnector(url) {
  const proxy = {
    type: 5,
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port || 1080),
    userId: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
  const tlsConnect = buildConnector({ rejectUnauthorized: true });

  async function tunnel({ hostname, port, protocol }, signal) {
    let host = hostname;
    if (url.protocol === 'socks5:' && !isIP(host)) host = (await lookup(host)).address;
    if (Buffer.byteLength(host) > 255) throw new Error('SOCKS destination name is too long.');
    const secured = protocol === 'https:';
    try {
      return await openSocks({
        command: 'connect', proxy, destination: { host, port: Number(port || (secured ? 443 : 80)) },
        timeout: SOCKS_HANDSHAKE_TIMEOUT_MS, set_tcp_nodelay: true,
      }, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw socksFailure(error);
    }
  }

  async function connectOnce(options) {
    const socket = await tunnel(options, options.signal);
    if (options.protocol !== 'https:') return socket;
    try {
      // Use the original hostname for SNI and certificate checks after local DNS resolution.
      return await new Promise((resolve, reject) => tlsConnect({ ...options, httpSocket: socket },
        (error, secured) => error ? reject(error) : resolve(secured)));
    } catch (error) { socket.destroy(); throw error; }
  }

  return (options, callback) => { connectOnce(options).then(socket => callback(null, socket), callback); };
}

export function createRouteDispatcher(route, retrySocksTimeout = false, modelPool = false) {
  const poolOptions = modelPool ? modelPoolOptions : {};
  const demand = createConnectionDemand();
  let dispatcher;
  function factory(origin, options) {
    const key = new URL(origin).origin;
    const Dispatcher = options.connections === 1 ? Client : Pool;
    const connect = retryConnector(options.connect, {
      active: () => !dispatcher.destroyed && demand.waiting(key),
      signal: () => demand.signal(key), retrySocksTimeout,
    });
    return new Dispatcher(origin, { ...options, connect });
  }
  if (route === 'direct') {
    dispatcher = new Agent({ ...poolOptions, factory, connect: directConnector() });
    return demand.attach(dispatcher);
  }
  const url = new URL(validateProxyUrl(route));
  if (url.protocol.startsWith('socks')) {
    dispatcher = new Agent({ ...poolOptions, factory, connect: socksConnector(url) });
    return demand.attach(dispatcher);
  }

  let token;
  if (url.username || url.password) {
    const basic = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
    token = `Basic ${Buffer.from(basic).toString('base64')}`;
  }
  dispatcher = new ProxyAgent({
    ...poolOptions,
    uri: url.origin, token, proxyTunnel: true,
    // Retry the whole CONNECT and origin TLS setup before handing off its socket.
    factory,
    // ProxyAgent passes even an IP literal as SNI. Let the connector derive SNI
    // from the proxy host, omitting it for IPs while TLS still verifies their SAN.
    clientFactory: (origin, { connect }) => new Pool(origin, {
      connect: (options, callback) => connect({ ...options, servername: undefined }, callback),
    }),
    proxyTls: { rejectUnauthorized: true }, requestTls: { rejectUnauthorized: true },
  });
  return demand.attach(dispatcher);
}

/** Owns one dispatcher. Call close() on retirement to terminate outstanding requests. */
export function createTransport(route, { retrySocksHandshake = false, modelPool = false } = {}) {
  const dispatcher = createRouteDispatcher(route, retrySocksHandshake, modelPool);
  let closing;
  return {
    async fetch(input, init) {
      if (closing) throw new TypeError('Transport is closed.');
      // Node and the installed undici have separately branded Fetch classes.
      let request;
      if (input instanceof Request && !(input instanceof UndiciRequest)) {
        const native = new Request(input, init);
        request = new UndiciRequest(native.url, native);
      } else {
        request = new UndiciRequest(input, init);
      }
      if (request.headers.has('proxy-authorization')) {
        throw new TypeError('Set proxy credentials on the proxy URL.');
      }
      return dispatchFetch(request, { dispatcher });
    },
    close() {
      return closing ??= dispatcher.destroy();
    },
  };
}
