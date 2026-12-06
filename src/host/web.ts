import { request, type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import { isLive, webOff } from '../lease.js';
import { HOME_WEB_PORT, homeIdOfWebName, webPortOf, type HomeStore } from './homes.js';
import type { LeaseStore } from './store.js';

export interface HomeWebDeps {
  /** The DNS name the homes' web names live under (CHARTER_HOME_WEB_DOMAIN). */
  domain: string;
  /**
   * The loopback port of a home's web server when a lease is running in it, 'stopped' when this host
   * holds the home but nothing runs in it, 'off' when the running lease has no web address (webOff),
   * undefined when it is no home of this host.
   */
  lookup: (homeId: string) => { port: number } | 'stopped' | 'off' | undefined;
  /** How long a home may take to start answering, in ms. Default 60 s. */
  timeoutMs?: number;
}

/** Headers that belong to one connection, not to the request or the answer. */
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade']);

function note(res: ServerResponse, status: number, text: string): void {
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`${text}\n`);
}

function passed(headers: IncomingMessage['headers']): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined && !HOP.has(k)) out[k] = v;
  return out;
}

/** Whether a TLS certificate may be issued for `name`: only a home this host holds (Caddy's on-demand `ask`). */
export function webAsk(deps: HomeWebDeps, name: string | undefined): boolean {
  const id = homeIdOfWebName(name, deps.domain);
  if (id === undefined) return false;
  const home = deps.lookup(id);
  return home !== undefined && home !== 'off';
}

/** `lookup` over the host's own records: a home answers only while a lease is running in it. */
export function homeWebLookup(store: LeaseStore, homes: HomeStore): HomeWebDeps['lookup'] {
  return (homeId) => {
    const rec = homes.get(homeId);
    if (!rec) return undefined;
    const running = store.all().find((l) => l.homeId === homeId && isLive(l) && l.state === 'running');
    if (!running) return 'stopped';
    return webOff(running) ? 'off' : { port: webPortOf(rec) };
  };
}

/**
 * The host's web router: the Host header names a home, and the request goes to that home's web port on
 * the host's loopback. It listens on loopback behind the host's TLS front, which is the only caller.
 * The home sees the public name as Host. Plain HTTP requests only: no WebSocket upgrade.
 * On any name that is no home, `GET /ask?domain=<name>` answers Caddy's on-demand TLS question (webAsk).
 */
export function homeWebHandler(deps: HomeWebDeps): RequestListener {
  return (req, res) => {
    const id = homeIdOfWebName(req.headers.host, deps.domain);
    const home = id === undefined ? undefined : deps.lookup(id);
    if (id === undefined) {
      const url = new URL(req.url ?? '/', 'http://router');
      if (url.pathname === '/ask') {
        const ok = webAsk(deps, url.searchParams.get('domain') ?? undefined);
        return note(res, ok ? 200 : 404, ok ? 'ok' : 'There is no home at this name.');
      }
    }
    if (home === undefined) return note(res, 404, 'There is no home at this name.');
    if (home === 'off') return note(res, 404, 'This home has no web address.');
    if (home === 'stopped') return note(res, 503, 'This home is not running.');
    const up = request(
      { host: '127.0.0.1', port: home.port, method: req.method, path: req.url, headers: passed(req.headers), timeout: deps.timeoutMs ?? 60_000 },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, passed(answer.headers));
        answer.pipe(res);
        answer.on('error', () => res.destroy());
      },
    );
    up.on('timeout', () => up.destroy(new Error('timeout')));
    up.on('error', () => note(res, 502, `Nothing in this home is answering on port ${HOME_WEB_PORT}.`));
    req.on('aborted', () => up.destroy());
    req.pipe(up);
  };
}
