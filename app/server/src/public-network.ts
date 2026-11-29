import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { EngineError } from './engine.ts';

/** Only public unicast addresses are valid for untrusted links and stock downloads. */
export function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  if (isIP(h) === 6) {
    // Global unicast only. This also rejects mapped IPv4, ULA, link-local and multicast.
    const first = parseInt(h.split(':')[0], 16);
    return !(first >= 0x2000 && first <= 0x3fff) || h.startsWith('2001:db8:');
  }
  if (isIP(h) !== 4) return false;
  const [a, b] = h.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || b === 0)) || (a === 198 && (b === 18 || b === 19));
}

export function publicURL(input: string): URL {
  const u = new URL(input);
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || isPrivateHost(u.hostname)) {
    throw new EngineError('PROVIDER_ERROR', 'Refusing a local, private or credential-bearing web address');
  }
  return u;
}

export type AddressResolver = (host: string) => Promise<Array<{ address: string; family: number }>>;
export async function resolvePublicAddress(host: string, resolver: AddressResolver = (h) => lookup(h, { all: true })) {
  const addresses = await resolver(host.replace(/^\[|\]$/g, ''));
  if (!addresses.length || addresses.some((a) => isPrivateHost(a.address))) {
    throw new EngineError('PROVIDER_ERROR', 'Refusing a hostname resolving to a local or private address');
  }
  return addresses[0];
}

/** Resolve once, validate every answer, then pin the socket lookup to prevent DNS rebinding.
 * A supplied test transport owns its network policy; URL checks still apply.
 * Redirects are manual so callers must validate every hop. Signal also covers the response body.
 */
export async function fetchPublic(input: string, init: { signal: AbortSignal; headers?: Record<string, string> }, transport?: typeof fetch): Promise<Response> {
  const u = publicURL(input);
  init.signal.throwIfAborted();
  if (transport && transport !== fetch) return transport(u.href, { ...init, redirect: 'manual' });
  const address = await new Promise<{ address: string; family: number }>((resolve, reject) => {
    const abort = () => reject(init.signal.reason);
    init.signal.addEventListener('abort', abort, { once: true });
    resolvePublicAddress(u.hostname).then(resolve, reject).finally(() => init.signal.removeEventListener('abort', abort));
    if (init.signal.aborted) abort();
  });
  init.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, {
      headers: init.headers, signal: init.signal,
      lookup: (_hostname, options, cb) => {
        if (options.all) cb(null, [{ address: address.address, family: address.family }]);
        else cb(null, address.address, address.family);
      },
    }, (res) => {
      const headers = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
      }
      resolve(new Response([204, 205, 304].includes(res.statusCode!) ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>, { status: res.statusCode!, headers }));
      if ([204, 205, 304].includes(res.statusCode!)) res.resume();
    });
    req.on('error', reject);
    req.end();
  });
}
