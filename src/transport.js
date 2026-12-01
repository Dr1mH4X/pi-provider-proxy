import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { Agent, Pool, ProxyAgent, Request as UndiciRequest, buildConnector, fetch as dispatchFetch } from 'undici';
import { SocksClient } from 'socks';

export const SOCKS_HANDSHAKE_TIMEOUT_MS = 20_000;
const modelPoolOptions = { connections: 4, keepAliveTimeout: 90_000, keepAliveMaxTimeout: 90_000 };
const earlyResetWindowMs = 5_000;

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

function socksFailure(error) {
  // SocksClientError also holds the plaintext proxy credentials. Copy only a code.
  const msg = error?.message ?? '';
  let code = 'SOCKS_CONNECT';
  if (msg === 'Proxy connection timed out' || /\bETIMEDOUT\b/.test(msg)) code = 'SOCKS_TIMEOUT';
  else if (msg === 'Socket closed' || /\bECONNRESET\b/.test(msg)) code = 'SOCKS_RESET';
  else if (/Authentication failed|authentication type/i.test(msg)) code = 'SOCKS_AUTH';
  return Object.assign(new Error('SOCKS proxy connection failed.'), { code });
}

function socksAgent(url, retrySocksHandshake, modelPool) {
  const proxy = {
    type: 5,
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port || 1080),
    userId: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
  const tlsConnect = buildConnector({ rejectUnauthorized: true });

  async function tunnel({ hostname, port, protocol }) {
    let host = hostname;
    if (url.protocol === 'socks5:' && !isIP(host)) host = (await lookup(host)).address;
    if (Buffer.byteLength(host) > 255) throw new Error('SOCKS destination name is too long.');
    const secured = protocol === 'https:';
    const options = {
      command: 'connect', proxy, destination: { host, port: Number(port || (secured ? 443 : 80)) },
      timeout: SOCKS_HANDSHAKE_TIMEOUT_MS, set_tcp_nodelay: true,
    };
    try { return (await SocksClient.createConnection(options)).socket; }
    catch (error) { throw socksFailure(error); }
  }

  async function connectOnce(options) {
    const socket = await tunnel(options);
    if (options.protocol !== 'https:') return socket;
    try {
      // Use the original hostname for SNI and certificate checks after local DNS resolution.
      return await new Promise((resolve, reject) => tlsConnect({ ...options, httpSocket: socket },
        (error, secured) => error ? reject(error) : resolve(secured)));
    } catch (error) { socket.destroy(); throw error; }
  }

  async function connect(options) {
    const start = performance.now();
    try { return await connectOnce(options); }
    catch (error) {
      const retryOAuth = retrySocksHandshake && ['SOCKS_TIMEOUT', 'SOCKS_RESET'].includes(error.code);
      const earlyModelReset = modelPool && performance.now() - start <= earlyResetWindowMs &&
        ['SOCKS_RESET', 'ECONNRESET'].includes(error.code);
      if (!retryOAuth && !earlyModelReset) throw error;
      // Undici receives a socket only after connect resolves. No HTTP bytes have been sent.
      return connectOnce(options);
    }
  }

  return new Agent({
    ...(modelPool && modelPoolOptions),
    connect(options, callback) { connect(options).then(socket => callback(null, socket), callback); },
  });
}

export function createRouteDispatcher(route, retryHandshake = false, modelPool = false) {
  const poolOptions = modelPool ? modelPoolOptions : {};
  if (route === 'direct') return new Agent({ ...poolOptions, connect: { rejectUnauthorized: true } });
  const url = new URL(validateProxyUrl(route));
  if (url.protocol.startsWith('socks')) return socksAgent(url, retryHandshake, modelPool);

  let token;
  if (url.username || url.password) {
    const basic = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
    token = `Basic ${Buffer.from(basic).toString('base64')}`;
  }
  return new ProxyAgent({
    ...poolOptions,
    uri: url.origin, token, proxyTunnel: true,
    // ProxyAgent passes even an IP literal as SNI. Let the connector derive SNI
    // from the proxy host, omitting it for IPs while TLS still verifies their SAN.
    clientFactory: (origin, { connect }) => new Pool(origin, {
      connect: (options, callback) => connect({ ...options, servername: undefined }, callback),
    }),
    proxyTls: { rejectUnauthorized: true }, requestTls: { rejectUnauthorized: true },
  });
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
