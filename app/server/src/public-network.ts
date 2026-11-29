import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { EngineError } from './engine.ts';

// Untrusted media and citation hosts use ordinary unicast destinations only. Exclude
// all IANA special-purpose services (including anycast exceptions), multicast and reserved space.
const special = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.31.196.0', 24], ['192.52.193.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['192.175.48.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) special.addSubnet(address, prefix, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['2620:4f:8000::', 48], ['3fff::', 20],
] as const) special.addSubnet(address, prefix, 'ipv6');

/** Only public unicast addresses are valid for untrusted links and stock downloads. */
export function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  if (isIP(h) === 6) return !globalV6.check(h, 'ipv6') || special.check(h, 'ipv6');
  return isIP(h) === 4 && special.check(h, 'ipv4');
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
  if (!addresses.length || addresses.some((a) => !isIP(a.address) || isIP(a.address) !== a.family || isPrivateHost(a.address))) {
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
