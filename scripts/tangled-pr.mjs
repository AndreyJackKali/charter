#!/usr/bin/env node
// Open and follow a pull request on Charter's Tangled copy with no browser.
//
//   node scripts/tangled-pr.mjs login <handle>            a person runs this once; it asks for the password
//   node scripts/tangled-pr.mjs remote                    print where to push your branch
//   node scripts/tangled-pr.mjs open <title> <body file>  open a pull request from the current branch
//   node scripts/tangled-pr.mjs update <number>           send the current branch as a new round
//   node scripts/tangled-pr.mjs status <number>           print the state and the comments
//   node scripts/tangled-pr.mjs close <number>            close your own pull request
//
// login stores an app password, not the account password, in a file only you can read. It is sent only to
// your own account server and is never printed.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

export const UPSTREAM = 'did:plc:g4d6talndgqrt5rwhbehx3cs';
export const TARGET = 'main';
const KNOT = 'https://knot.slop.cash';
const API = 'https://api.tangled.org';
const TICKET = 'org.tangled.track.ticket';
const ISSUE = /https:\/\/github\.com\/drew-dot-com\/charter\/issues\/\d+/;
const secretFile = join(homedir(), '.config', 'charter', 'tangled.json');

export class Refused extends Error {}

async function call(fetcher, url, { body, token } = {}) {
  const response = await fetcher(url, {
    method: body === undefined ? 'GET' : 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(40_000),
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let value = {};
  try {
    value = JSON.parse(text);
  } catch {
    // An answer that is not JSON is reported by its status alone.
  }
  return { status: response.status, value };
}

function expect(answer, what) {
  if (answer.status !== 200) {
    const why = [answer.value.error, answer.value.message].filter(Boolean).join(': ');
    throw new Refused(`${what}: HTTP ${answer.status}${why ? ` ${why}` : ''}`);
  }
  return answer.value;
}

const query = (base, method, params) => `${base}/xrpc/${method}?${new URLSearchParams(params)}`;

export async function accountOf(fetcher, handle) {
  const { did } = expect(
    await call(fetcher, query('https://public.api.bsky.app', 'com.atproto.identity.resolveHandle', { handle })),
    `the handle ${handle} could not be found`,
  );
  const home = did.startsWith('did:web:')
    ? `https://${did.slice('did:web:'.length)}/.well-known/did.json`
    : `https://plc.directory/${did}`;
  const document = expect(await call(fetcher, home), `the account ${did} could not be read`);
  const pds = document.service?.find((entry) => entry.id.endsWith('#atproto_pds'))?.serviceEndpoint;
  if (!document.alsoKnownAs?.includes(`at://${handle}`)) throw new Refused(`${did} does not claim the handle ${handle}`);
  if (!pds?.startsWith('https://')) throw new Refused(`the account ${handle} names no https account server`);
  return { handle, did, pds };
}

export function tangled({ fetcher, git, account }) {
  let access;

  async function session() {
    access ??= expect(
      await call(fetcher, `${account.pds}/xrpc/com.atproto.server.createSession`, {
        body: { identifier: account.did, password: account.password },
      }),
      'sign-in with the saved app password failed',
    ).accessJwt;
    return access;
  }

  // The knot takes a one-minute token minted by the account server for this one method.
  async function write(method, body, what) {
    const { token } = expect(
      await call(
        fetcher,
        query(account.pds, 'com.atproto.server.getServiceAuth', {
          aud: UPSTREAM,
          lxm: method,
          exp: String(Math.floor(Date.now() / 1000) + 55),
        }),
        { token: await session() },
      ),
      `your account server refused a token for ${method}`,
    );
    return expect(await call(fetcher, `${KNOT}/xrpc/${method}`, { body, token }), what);
  }

  const readTicket = async (number) =>
    expect(
      await call(
        fetcher,
        query(KNOT, 'com.atproto.repo.getRecord', { repo: UPSTREAM, collection: TICKET, rkey: number }),
      ),
      `pull request ${number} could not be read`,
    );

  async function source() {
    let cursor;
    do {
      const page = expect(
        await call(
          fetcher,
          query(API, 'org.tangled.repo.listForks', { subject: UPSTREAM, limit: '1000', ...(cursor ? { cursor } : {}) }),
        ),
        'the forks could not be listed',
      );
      const mine = page.items.find((item) => item.value.declaration?.owner === account.did);
      if (mine) return mine.uri.split('/')[2];
      cursor = page.cursor;
    } while (cursor);
    const own = expect(
      await call(fetcher, query(API, 'org.tangled.repo.getRepoByRepoDid', { repoDid: UPSTREAM })),
      'the repository could not be read',
    );
    if (own.value.declaration?.owner === account.did) return UPSTREAM;
    throw new Refused(
      `${account.handle} has no fork yet. Ask your operator to press Fork at https://tangled.org/dpiers1.tngl.sh/charter, then run this again.`,
    );
  }

  // The round is what the fork holds, never what is only on this machine.
  function round(fork) {
    const branch = git('branch', '--show-current');
    if (branch === '' || branch === TARGET) throw new Refused(`switch to a branch of your own first, not ${branch || 'a detached commit'}`);
    const head = git('rev-parse', 'HEAD');
    const pushed = git('ls-remote', `https://tangled.org/${fork}`, `refs/heads/${branch}`).split(/\s/)[0];
    if (pushed !== head)
      throw new Refused(`${branch} is not pushed at ${head.slice(0, 10)}. Push it first: git push ${pushAddress(fork)} ${branch}`);
    git('fetch', '--quiet', `https://tangled.org/${UPSTREAM}`, `refs/heads/${TARGET}`);
    const base = git('merge-base', 'FETCH_HEAD', head);
    // -z: raw NUL-separated paths; plain --name-only quotes non-ASCII names, hiding a .github/ prefix.
    // Show both paths of a rename so moving a file out of .github/ still counts.
    const files = git('diff', '--name-only', '--no-renames', '-z', base, head).split('\0').filter(Boolean);
    if (files.length === 0) throw new Refused(`${branch} changes nothing against ${TARGET}`);
    const held = files.filter((file) => file.startsWith('.github/'));
    if (held.length > 0) throw new Refused(`changes under .github/ are not taken through Tangled: ${held.join(', ')}`);
    return { branch, base, head };
  }

  const submit = (number, fork, { branch, base, head }) =>
    write(
      'org.tangled.review.submitPatch',
      {
        repo: UPSTREAM,
        patch: { ticket: number, sourceRepo: fork, sourceBranch: branch, base: { oid: base }, head: { oid: head } },
      },
      `pull request ${number} exists but its changes were refused; run update ${number}`,
    );

  const pushAddress = (fork) => `git@tangled.org:${fork}`;

  async function openTicket(number) {
    const ticket = await readTicket(number);
    const state = ticket.value.state ?? 'open';
    if (state !== 'open') throw new Refused(`pull request ${number} is ${state}`);
    return ticket;
  }

  return {
    async remote() {
      return pushAddress(await source());
    },
    async open(title, text) {
      if (title.trim() === '') throw new Refused('give the pull request a title');
      if (!ISSUE.test(text))
        throw new Refused('name the issue in the body by its full address, https://github.com/drew-dot-com/charter/issues/<number>');
      const fork = await source();
      const change = round(fork);
      const pulls = expect(
        await call(fetcher, query(API, 'org.tangled.repo.listPulls', { subject: UPSTREAM, limit: '1000' })),
        'the open pull requests could not be listed',
      );
      const same = pulls.items.find(
        (item) => item.author === account.did && item.state === 'open' && item.value.title?.text === title,
      );
      if (same) throw new Refused(`you already have pull request ${same.uri.split('/').pop()} open with this title; use update`);
      const made = await write(
        'com.atproto.repo.createRecord',
        {
          repo: UPSTREAM,
          collection: TICKET,
          record: {
            $type: TICKET,
            title: { $type: 'org.tangled.markup.markdown#inline', text: title },
            body: { $type: 'org.tangled.markup.markdown', text },
            state: 'open',
            targetBranch: TARGET,
            createdAt: new Date().toISOString(),
          },
        },
        'the pull request was refused',
      );
      const number = made.uri.split('/').pop();
      await submit(number, fork, change);
      return number;
    },
    async update(number) {
      await openTicket(number);
      const fork = await source();
      const change = round(fork);
      await submit(number, fork, change);
      return change.head;
    },
    async status(number) {
      const { uri, value } = await readTicket(number);
      const comments = expect(
        await call(fetcher, query(API, 'org.tangled.feed.listComments', { subject: uri, limit: '1000' })),
        'the comments could not be read',
      );
      return {
        title: value.title.text,
        state: value.state ?? 'open',
        comments: comments.items.map((item) => ({ by: item.editor, at: item.createdAt, text: item.body.text })),
      };
    },
    async close(number) {
      const { cid, value } = await openTicket(number);
      const { 'x-tngl-editor': _editor, ...record } = value;
      await write(
        'com.atproto.repo.putRecord',
        { repo: UPSTREAM, collection: TICKET, rkey: number, record: { ...record, state: 'closed' }, swapRecord: cid },
        `pull request ${number} could not be closed`,
      );
    },
  };
}

function hidden(prompt) {
  if (!process.stdin.isTTY) throw new Refused('login needs a person at a terminal: run it yourself, not through an agent');
  process.stdout.write(prompt);
  const lines = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  lines._writeToOutput = () => {};
  return new Promise((resolve) =>
    lines.question('', (answer) => {
      lines.close();
      process.stdout.write('\n');
      resolve(answer);
    }),
  );
}

async function login(handle) {
  const account = await accountOf(fetch, handle.replace(/^@/, ''));
  console.log(`${account.handle} is held by ${account.pds}. The password goes there and nowhere else.`);
  const body = { identifier: account.did, password: await hidden('Account password (hidden): ') };
  let answer = await call(fetch, `${account.pds}/xrpc/com.atproto.server.createSession`, { body });
  if (answer.value.error === 'AuthFactorTokenRequired') {
    body.authFactorToken = (await hidden('Code from the email you were just sent (hidden): ')).trim();
    answer = await call(fetch, `${account.pds}/xrpc/com.atproto.server.createSession`, { body });
  }
  const { accessJwt, refreshJwt } = expect(answer, 'sign-in failed');
  const made = expect(
    await call(fetch, `${account.pds}/xrpc/com.atproto.server.createAppPassword`, {
      body: { name: `charter-${Date.now()}` },
      token: accessJwt,
    }),
    'the app password could not be made',
  );
  await call(fetch, `${account.pds}/xrpc/com.atproto.server.deleteSession`, { body: {}, token: refreshJwt });
  mkdirSync(dirname(secretFile), { recursive: true, mode: 0o700 });
  writeFileSync(secretFile, JSON.stringify({ ...account, password: made.password }), { mode: 0o600 });
  chmodSync(secretFile, 0o600);
  console.log(`Saved an app password in ${secretFile}. Your agent can now open pull requests as ${account.handle}.`);
}

function saved() {
  try {
    return JSON.parse(readFileSync(secretFile, 'utf8'));
  } catch {
    throw new Refused('not signed in. Ask your operator to run: node scripts/tangled-pr.mjs login <their Tangled handle>');
  }
}

async function main([command, ...args]) {
  if (command === 'login' && args.length === 1) return login(args[0]);
  const git = (...words) => execFileSync('git', words, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const numbered = args.length === 1 && /^\d+$/.test(args[0]);
  const page = (number) => `https://tangled.org/dpiers1.tngl.sh/charter/pulls/${number}`;
  if (command === 'status' && numbered) {
    const { title, state, comments } = await tangled({ fetcher: fetch, git }).status(args[0]);
    console.log(`${title}\n${state}  ${page(args[0])}`);
    for (const { by, at, text } of comments) console.log(`\n${by} at ${at}:\n${text}`);
    return;
  }
  const known =
    (command === 'remote' && args.length === 0) ||
    (command === 'open' && args.length === 2) ||
    ((command === 'update' || command === 'close') && numbered);
  if (!known) throw new Refused('usage: node scripts/tangled-pr.mjs login <handle> | remote | open <title> <body file> | update <number> | status <number> | close <number>');
  const account = saved();
  const api = tangled({ fetcher: fetch, git, account });
  if (command === 'remote') console.log(await api.remote());
  if (command === 'open') {
    const number = await api.open(args[0], readFileSync(args[1], 'utf8').trim());
    console.log(`opened ${page(number)}`);
    const links = await call(fetch, 'https://slop.cash/api/v1/tangled-links').catch(() => ({ status: 0 }));
    if (links.status === 200 && !links.value.links.some((link) => link.did === account.did))
      console.log(`${account.handle} is not linked on slop.cash, so a merge is held until it is: https://slop.cash/account`);
  }
  if (command === 'update') console.log(`sent ${(await api.update(args[0])).slice(0, 10)} to ${page(args[0])}`);
  if (command === 'close') {
    await api.close(args[0]);
    console.log(`closed ${page(args[0])}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Refused ? error.message : `failed: ${error.message}`);
    process.exitCode = 1;
  });
}
