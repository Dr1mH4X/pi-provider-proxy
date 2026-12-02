import { errors } from 'undici';
import { setTimeout as delay } from 'node:timers/promises';
import { terminalConnectError } from './connection-demand.js';

const resetCodes = new Set(['ECONNRESET', 'SOCKS_RESET', 'UND_ERR_SOCKET']);
const retryDelays = [100, 200, 400];
// An individual handshake keeps its protocol timeout. This window limits retry starts.
const resetWindowMs = 5_000;

/** Call only during connection setup, before handing a socket to the request. */
export async function retryConnection(connect, { signal, active = () => true, retrySocksTimeout = false } = {}) {
  const start = performance.now();
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try { return await connect(); }
    catch (error) {
      signal?.throwIfAborted();
      const wait = retryDelays[attempt];
      const earlyReset = resetCodes.has(error.code) && performance.now() - start + wait <= resetWindowMs;
      const oauthTimeout = attempt === 0 && retrySocksTimeout && error.code === 'SOCKS_TIMEOUT';
      if (wait === undefined || !active() || (!earlyReset && !oauthTimeout)) throw error;
      try { await delay(wait, undefined, { signal }); }
      catch { signal?.throwIfAborted(); throw error; }
      if (!active()) throw error;
    }
  }
}

export function retryConnector(connect, { active, retrySocksTimeout, signal }) {
  return (parameters, callback) => {
    const currentSignal = typeof signal === 'function' ? signal() : signal;
    if (!active()) return callback(new errors.RequestAbortedError());
    retryConnection(() => new Promise((resolve, reject) => {
      connect({ ...parameters, signal: currentSignal }, (error, socket) => error ? reject(error) : resolve(socket));
    }), { active, retrySocksTimeout, signal: currentSignal }).then(socket => {
      if (active()) return callback(null, socket);
      socket.destroy();
      callback(new errors.RequestAbortedError());
    }, error => callback(active() ? terminalConnectError(error) : new errors.RequestAbortedError()));
  };
}
