import { isIP } from 'node:net';

// Keep local services and OAuth callbacks on the host. Normalize the URL forms
// Node accepts, including 127.1 and IPv4-mapped IPv6 addresses.
export function isLoopbackHost(hostname) {
  if (typeof hostname !== 'string' || !hostname) return false;
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (!/^[\da-fx.:\[\]]+$/i.test(host)) return false;
  try {
    const authority = isIP(host) === 6 ? `[${host}]` : host;
    const canonical = new URL(`http://${authority}`).hostname;
    return canonical === '0.0.0.0' || (isIP(canonical) === 4 && canonical.startsWith('127.')) ||
      canonical === '[::1]' || canonical === '[::]' || /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/.test(canonical);
  } catch { return false; }
}
