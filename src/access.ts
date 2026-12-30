// The one copy of the host-access validators in this package: whether a way into a rented home that a
// host sent may be repeated to whoever will build a login from it. Hosts are independent operators and
// the door forwards a host's lease answer, so a way in is repeated only when it checks out here: ssh for
// tenant on a public host (or a real onion name on port 22), onion for a real onion name on port 22,
// http for an https address on a public name. The CLI, the door's remote MCP tool and the door's REST
// lease read all go through this module; web/keys.ts and mcp/src/core.ts keep their own copies, as
// separate packages.
import type { HomeAccess } from './types.js';

export const ONION = /^[a-z2-7]{56}\.anyone$/;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/**
 * Whether a shape-checked dotted quad is a public IPv4 address: the ranges that are never a rented home on
 * the public internet — this network, private, CGNAT, loopback, link-local, documentation, benchmarking,
 * multicast and reserved. The host config's publicIPv4 (src/host/config.ts) enforces the same ranges at
 * publish; web/keys.ts and mcp/src/core.ts carry their own copies, as separate packages.
 */
function isPublicIPv4(host: string): boolean {
  const o = host.split('.').map(Number);
  const a = o[0]!;
  const b = o[1]!;
  const c = o[2]!;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 198 && b >= 18 && b <= 19) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  return true;
}

/**
 * Whether a shape-checked hostname can be a public DNS name: dotted, not localhost/.localhost/.local, and
 * not all-numeric-or-hex (an abbreviated IP such as 127.1, or a hex form such as 0x7f.0.0.1, which
 * inet_aton reads as 127.0.0.1). A hex label beside a real name (0x7f.example.com) is still a DNS name. A
 * public name can still resolve to a private address; only the literal cases are visible here.
 */
function isPublicHostname(host: string): boolean {
  const lower = host.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local')) return false;
  const labels = lower.split('.');
  if (labels.length < 2) return false;
  if (labels.every((l) => /^\d+$/.test(l) || /^0x[0-9a-f]+$/.test(l))) return false;
  return true;
}

/**
 * How a tenant reaches its home: plain ssh to a public host, or through Anyone for an onion host (the port is
 * the tenant's own SOCKS port). The line is meant to be pasted into a shell and is built from what the host
 * sent, so it is given only for a public host (the same rules as web/keys.ts); anything else is undefined.
 */
export function sshLine(a: HomeAccess): string | undefined {
  const { host, port, user } = (a?.ssh ?? {}) as Partial<HomeAccess['ssh']>;
  if (typeof host !== 'string' || user !== 'tenant') return undefined;
  if (ONION.test(host)) {
    if (port !== 22) return undefined;
    return `ssh -o ProxyCommand="nc -x 127.0.0.1:<your Anyone SOCKS port> %h %p" tenant@${host}`;
  }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const plain = IPV4.test(host)
    ? isPublicIPv4(host)
    : HOSTNAME.test(host) && !host.startsWith('-') && isPublicHostname(host);
  if (host.toLowerCase().endsWith('.anyone') || host.startsWith('-') || !plain) return undefined;
  return `ssh -p ${port} tenant@${host}`;
}

/**
 * The access the JSON path may repeat: the ssh login the text path would print (same rules as sshLine),
 * normalized to exactly its three fields, plus the onion login and https address it prints beside it
 * (extraAccess). A host-sent shape the text path refuses — a bad host, a non-tenant user, an out-of-range
 * port, or no ssh login at all — is omitted rather than handed through verbatim.
 */
export function validAccess(a: HomeAccess | null | undefined): HomeAccess | undefined {
  if (!a || sshLine(a) === undefined) return undefined;
  const { host, port, user } = a.ssh;
  return { ssh: { host, port, user }, ...extraAccess(a) };
}

/**
 * The other ways into a home the host published beside `access.ssh`: the onion login (only for a real onion
 * name, through sshLine) and the public https address (only https://<name>, as the MCP server keeps it),
 * each normalized to its fields. A shape outside those rules is host-sent text and is left out.
 */
export function extraAccess(a: HomeAccess): Pick<HomeAccess, 'onion' | 'http'> {
  const out: Pick<HomeAccess, 'onion' | 'http'> = {};
  const onion = a.onion;
  if (typeof onion?.host === 'string' && ONION.test(onion.host) && sshLine({ ssh: onion }) !== undefined) {
    out.onion = { host: onion.host, port: onion.port, user: onion.user };
  }
  const url = a.http?.url;
  if (typeof url === 'string' && url.startsWith('https://')) {
    const name = url.slice('https://'.length);
    if (HOSTNAME.test(name) && name.includes('.') && !name.toLowerCase().endsWith('.anyone') && (IPV4.test(name) ? isPublicIPv4(name) : isPublicHostname(name))) {
      const port = a.http?.port;
      out.http = { url, port: typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 8080, ...(a.http?.static === true ? { static: true as const } : {}) };
    }
  }
  return out;
}

export type WayIn = { host: string; port: number; user: string };

/** An ssh way in that checks out, normalized to its three fields, or undefined. */
function cleanSsh(a: { host?: unknown; port?: unknown; user?: unknown } | null | undefined): WayIn | undefined {
  const { host, port, user } = a ?? {};
  if (typeof host !== 'string' || user !== 'tenant') return undefined;
  if (ONION.test(host)) return port === 22 ? { host, port, user } : undefined;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const plain = IPV4.test(host)
    ? isPublicIPv4(host)
    : HOSTNAME.test(host) && !host.startsWith('-') && isPublicHostname(host);
  if (host.toLowerCase().endsWith('.anyone') || host.startsWith('-') || !plain) return undefined;
  return { host, port, user };
}

/** An onion way in that checks out (a real onion name, tenant, port 22), or undefined. */
function cleanOnion(a: { host?: unknown; port?: unknown; user?: unknown } | null | undefined): WayIn | undefined {
  const { host, port, user } = a ?? {};
  if (typeof host !== 'string' || user !== 'tenant' || port !== 22 || !ONION.test(host)) return undefined;
  return { host, port, user };
}

/** A home's https address that checks out (https://<public name>, no userinfo, port or path), or undefined. */
function cleanHttp(h: { url?: unknown; port?: unknown; static?: unknown } | null | undefined): { url: string; port: number; static?: true } | undefined {
  if (typeof h?.url !== 'string' || !h.url.startsWith('https://')) return undefined;
  const name = h.url.slice('https://'.length);
  if (!HOSTNAME.test(name) || !name.includes('.') || name.toLowerCase().endsWith('.anyone')) return undefined;
  const plain = IPV4.test(name) ? isPublicIPv4(name) : isPublicHostname(name);
  if (!plain) return undefined;
  return { url: h.url, port: typeof h.port === 'number' && Number.isInteger(h.port) && h.port >= 1 && h.port <= 65535 ? h.port : 8080, ...(h.static === true ? { static: true as const } : {}) };
}

/**
 * The lease's access with only the ways in that check out, each normalized to its own fields. Undefined
 * stays undefined (the host sent no access field) and null stays null (no way in published yet); an
 * access whose every way in is refused also reads as null, so no refused host is repeated.
 */
export function cleanAccess(access: unknown): { ssh?: WayIn; onion?: WayIn; http?: { url: string; port: number; static?: true } } | null | undefined {
  if (access === undefined) return undefined;
  if (typeof access !== 'object' || access === null) return null;
  const a = access as { ssh?: never; onion?: never; http?: never };
  const ssh = cleanSsh(a.ssh);
  const onion = cleanOnion(a.onion);
  const http = cleanHttp(a.http);
  if (!ssh && !onion && !http) return null;
  return { ...(ssh ? { ssh } : {}), ...(onion ? { onion } : {}), ...(http ? { http } : {}) };
}
