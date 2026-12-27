/**
 * What clients send to the door, from its two request logs of 2026-12-26 and 2026-12-27: each kind of request that came often enough to be listed, one of those that
 * walk through odd paths, and how often each was `seen`. The logs keep no body, no query and no id, so those are made up here, and so is which client sent which
 * request. A client that names a person or a mail address is left out. `agent` is '' where none was sent.
 * The logs keep no other header either: `headers` has what the answer in the log needs. `status` is that answer.
 */
export interface RealRequest { method: string; path: string; agent: string; headers?: Record<string, string>; body?: string; status: number; seen: number }

const NODE = 'node';
const NONE = '';
const CURL = 'curl/8.18.0';
const AXIOS = 'axios/0.24.0';
const UNDICI = 'undici';
const PYTHON = 'python-httpx/0.28.1';
const REQUESTS = 'python-requests/2.34.2';
const MCP = 'charter-mcp/0.14.0';
const CLIENT = 'charter-client';
const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 13_2_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like';
const EXA = 'Mozilla/5.0 (compatible; ExaSearchBot/1.0; +https://crawler.exa.ai/)';
const GOOGLE = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const RATED = 'BotsRated-probe/0.3 (unpaid check; no payment sent; +https://botsrated.com/disputes)';
const STATION = 'x402station/0.1 (+https://x402station.io) uptime-probe';
const VALID8 = 'Valid8-Validator/1.0 (+https://quicksilveralgo.com/valid8/methodology)';
const MCP_BOT = 'HostedMCPBot/1.0 (+https://hostedmcp.org/bot)';
const MCP_BEAT = 'mcpbeat/0.1 (+https://mcpbeat.com/bot/; liveness check)';
const CDP = 'CoinbaseBazaarDiscovery/1.0 (+https://docs.cdp.coinbase.com/x402)';
const AGENT402 = 'Mozilla/5.0 (compatible; Agent402-Crawler/1.0; +https://agent402.tools/crawler)';
const WELLKNOWN = 'WellknownBot/0.1 (+https://wellknown.network/bot; listing: https://wellknown.network/agent';
const PERIMETER = 'AverPerimeterInspector/1.0 (+https://aver.dev/aver; literal public-path audit)';

const MCP_ACCEPT = { accept: 'application/json, text/event-stream' };
const TEXT = { 'content-type': 'text/plain' };
/** A client that has the file already. The real ones name their copy, which this cannot know. */
const HAS_IT = { 'if-none-match': '*' };
const SINCE = { 'if-modified-since': 'Fri, 01 Jan 2038 00:00:00 GMT' };

/** Made up: no lease, grant or claim has it. */
const ID = 'ab12'.repeat(8);
const HOME = 'cd34'.repeat(4);

const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'a-probe', version: '1.0.0' } } });
const initialized = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });

export const REAL_REQUESTS: ReadonlyArray<RealRequest> = [
  // The API.
  { method: 'GET', path: '/v1/offers', agent: NODE, status: 200, seen: 5757 },
  { method: 'GET', path: '/v1/door', agent: NODE, status: 200, seen: 5189 },
  { method: 'POST', path: '/v1/rent', agent: RATED, status: 402, seen: 4966 },
  { method: 'GET', path: '/v1/rent', agent: STATION, status: 404, seen: 997 },
  { method: 'HEAD', path: '/v1/rent', agent: AXIOS, status: 404, seen: 68 },
  { method: 'POST', path: '/v1/rent', agent: PYTHON, body: '{', status: 400, seen: 9 },
  { method: 'POST', path: '/v1/rent', agent: PYTHON, headers: TEXT, body: 'urls', status: 415, seen: 13 },
  { method: 'GET', path: `/v1/leases/${ID}`, agent: CURL, status: 200, seen: 574 },
  { method: 'POST', path: `/v1/leases/${ID}/ticks`, agent: NODE, body: '{"index":0}', status: 402, seen: 530 },
  { method: 'GET', path: '/v1/bounties', agent: AXIOS, status: 200, seen: 474 },
  { method: 'GET', path: '/openapi.json', agent: CDP, status: 200, seen: 455 },
  { method: 'GET', path: `/v1/bounty-claims/${ID}`, agent: UNDICI, status: 200, seen: 138 },
  { method: 'GET', path: '/v1/recent', agent: BROWSER, status: 200, seen: 38 },
  { method: 'GET', path: '/v1/grants', agent: BROWSER, status: 200, seen: 38 },
  { method: 'GET', path: '/v1/residents', agent: BROWSER, status: 200, seen: 37 },
  { method: 'GET', path: '/v1/hosts', agent: BROWSER, status: 200, seen: 27 },
  { method: 'POST', path: '/v1/hosts', agent: PYTHON, body: '{}', status: 400, seen: 34 },
  { method: 'GET', path: '/v1/dev', agent: BROWSER, status: 404, seen: 23 },
  { method: 'POST', path: '/v1/leases', agent: PYTHON, body: '{}', status: 400, seen: 20 },
  { method: 'POST', path: '/v1/grants', agent: PYTHON, body: '{}', status: 400, seen: 13 },
  { method: 'POST', path: '/v1/allowances', agent: PYTHON, body: '{}', status: 400, seen: 12 },
  { method: 'GET', path: '/v1/rattle-checks', agent: NONE, status: 200, seen: 47 },
  { method: 'GET', path: '/v1/offer', agent: PYTHON, status: 404, seen: 12 },
  // The paths of the API's description, sent as they stand there.
  { method: 'POST', path: '/v1/leases/%7BleaseId%7D/receipt', agent: PYTHON, body: '{}', status: 404, seen: 22 },
  { method: 'GET', path: '/v1/leases/%7BleaseId%7D/receipt', agent: PYTHON, status: 404, seen: 12 },
  { method: 'GET', path: '/v1/leases/%7BleaseId%7D/output/%7Bpart%7D', agent: PYTHON, status: 404, seen: 17 },
  { method: 'POST', path: '/v1/leases/%7BleaseId%7D/output/%7Bpart%7D', agent: PYTHON, body: '{}', status: 404, seen: 15 },
  { method: 'GET', path: '/v1/leases/%7BleaseId%7D', agent: PYTHON, status: 404, seen: 17 },
  { method: 'POST', path: '/v1/leases/%7BleaseId%7D', agent: PYTHON, body: '{}', status: 404, seen: 15 },
  { method: 'POST', path: '/v1/leases/%7BleaseId%7D/wake', agent: PYTHON, body: '{}', status: 404, seen: 12 },
  { method: 'POST', path: '/v1/leases/%7BleaseId%7D/sleep', agent: PYTHON, body: '{}', status: 404, seen: 12 },
  { method: 'POST', path: '/v1/leases/%7Bid%7D/listing', agent: PYTHON, body: '{}', status: 404, seen: 12 },
  { method: 'GET', path: '/v1/allowances/%7Bid%7D', agent: PYTHON, status: 404, seen: 12 },
  { method: 'POST', path: '/v1/allowances/%7Bid%7D', agent: PYTHON, body: '{}', status: 404, seen: 10 },
  { method: 'POST', path: '/v1/allowances/%7Bid%7D/stop', agent: PYTHON, body: '{}', status: 404, seen: 12 },
  { method: 'POST', path: '/v1/allowances/%7Bid%7D/permission', agent: PYTHON, body: '{}', status: 404, seen: 12 },
  { method: 'GET', path: '/v1/grants/%7Bid%7D', agent: PYTHON, status: 404, seen: 12 },
  { method: 'POST', path: '/v1/grants/%7Bid%7D', agent: PYTHON, body: '{}', status: 404, seen: 10 },
  { method: 'GET', path: '/v1/referrals/%7Baddress%7D', agent: PYTHON, status: 400, seen: 12 },
  { method: 'POST', path: '/v1/referrals/%7Baddress%7D', agent: PYTHON, body: '{}', status: 404, seen: 10 },
  // Our own fund and biller, here without their tokens, which are not in the logs.
  { method: 'GET', path: '/v1/fund/grants', agent: NODE, status: 200, seen: 4866 },
  { method: 'GET', path: '/v1/fund/queue', agent: NODE, status: 200, seen: 1947 },
  { method: 'PUT', path: '/v1/fund/public', agent: NODE, body: '{}', status: 200, seen: 1947 },
  { method: 'POST', path: `/v1/fund/grants/${ID}`, agent: NODE, body: '{}', status: 200, seen: 99 },
  { method: 'GET', path: `/v1/biller/homes/${HOME}`, agent: NODE, status: 200, seen: 1952 },
  { method: 'GET', path: '/v1/biller/allowances', agent: NODE, status: 200, seen: 1952 },
  { method: 'POST', path: `/v1/biller/allowances/${ID}`, agent: NODE, body: '{}', status: 200, seen: 33 },
  // MCP.
  { method: 'POST', path: '/mcp', agent: MCP, headers: MCP_ACCEPT, body: initialize, status: 200, seen: 1491 },
  { method: 'POST', path: '/mcp', agent: MCP_BOT, headers: MCP_ACCEPT, body: initialized, status: 202, seen: 514 },
  { method: 'POST', path: '/mcp', agent: MCP_BEAT, headers: MCP_ACCEPT, body: '{}', status: 400, seen: 115 },
  { method: 'POST', path: '/mcp', agent: MCP_BEAT, body: initialize, status: 406, seen: 5 },
  { method: 'GET', path: '/mcp', agent: MCP_BEAT, status: 405, seen: 67 },
  // The website.
  { method: 'GET', path: '/home', agent: NONE, status: 200, seen: 995 },
  { method: 'HEAD', path: '/home', agent: NONE, status: 200, seen: 6 },
  { method: 'GET', path: '/rattle', agent: NONE, status: 200, seen: 356 },
  { method: 'GET', path: '/', agent: GOOGLE, status: 200, seen: 203 },
  { method: 'HEAD', path: '/', agent: AXIOS, status: 200, seen: 8 },
  { method: 'GET', path: '/agents', agent: EXA, status: 200, seen: 126 },
  { method: 'HEAD', path: '/agents', agent: NONE, status: 200, seen: 6 },
  { method: 'HEAD', path: '/agents', agent: NONE, headers: HAS_IT, status: 304, seen: 12 },
  { method: 'GET', path: '/llms.txt', agent: EXA, status: 200, seen: 109 },
  { method: 'GET', path: '/llms.txt', agent: EXA, headers: HAS_IT, status: 304, seen: 12 },
  { method: 'GET', path: '/bounties', agent: EXA, status: 200, seen: 53 },
  { method: 'GET', path: '/grants', agent: PHONE, status: 200, seen: 39 },
  { method: 'GET', path: '/residents', agent: PHONE, status: 200, seen: 27 },
  { method: 'GET', path: '/privacy', agent: EXA, status: 200, seen: 26 },
  { method: 'GET', path: '/allow', agent: BROWSER, status: 200, seen: 31 },
  { method: 'GET', path: '/allow.js', agent: BROWSER, status: 200, seen: 12 },
  { method: 'GET', path: '/app.js', agent: BROWSER, status: 200, seen: 73 },
  { method: 'GET', path: '/style.css', agent: BROWSER, status: 200, seen: 68 },
  { method: 'GET', path: '/style.css', agent: BROWSER, headers: SINCE, status: 304, seen: 33 },
  { method: 'GET', path: '/home.css', agent: BROWSER, status: 200, seen: 21 },
  { method: 'GET', path: '/favicon.svg', agent: BROWSER, status: 200, seen: 66 },
  { method: 'GET', path: '/fonts/ibm-plex-sans-latin-400-normal.woff2', agent: BROWSER, status: 200, seen: 75 },
  { method: 'GET', path: '/fonts/ibm-plex-sans-latin-600-normal.woff2', agent: BROWSER, status: 200, seen: 51 },
  { method: 'GET', path: '/fonts/ibm-plex-sans-condensed-latin-600-normal.woff2', agent: BROWSER, status: 200, seen: 50 },
  { method: 'GET', path: '/fonts/ibm-plex-sans-condensed-latin-700-normal.woff2', agent: BROWSER, status: 200, seen: 78 },
  { method: 'GET', path: '/fonts/ibm-plex-mono-latin-400-normal.woff2', agent: BROWSER, status: 200, seen: 61 },
  { method: 'GET', path: '/fonts/ibm-plex-mono-latin-500-normal.woff2', agent: BROWSER, status: 200, seen: 61 },
  { method: 'GET', path: '/fonts/ibm-plex-mono-latin-500-normal.woff2', agent: BROWSER, headers: SINCE, status: 304, seen: 5 },
  { method: 'GET', path: '/robots.txt', agent: UNDICI, status: 200, seen: 1706 },
  { method: 'GET', path: '/robots.txt', agent: UNDICI, headers: { range: 'bytes=0-99' }, status: 206, seen: 5 },
  { method: 'GET', path: '/sitemap.xml', agent: GOOGLE, status: 200, seen: 37 },
  { method: 'GET', path: '/.well-known/agent-registration.json', agent: AGENT402, status: 200, seen: 45 },
  { method: 'GET', path: '/.well-known/sealkeeper-claim.txt', agent: NONE, status: 200, seen: 5 },
  // What is not there.
  { method: 'POST', path: '/', agent: CLIENT, body: initialize, status: 404, seen: 91 },
  { method: 'POST', path: '/', agent: CLIENT, body: initialize, headers: TEXT, status: 415, seen: 28 },
  { method: 'POST', path: '/rpc', agent: 'Mozilla/5.0 (compatible; rpc-detect/2.0)', body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}', status: 404, seen: 18 },
  { method: 'POST', path: '/evm', agent: 'Mozilla/5.0 (compatible; rpc-detect/2.0)', body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}', status: 404, seen: 18 },
  { method: 'GET', path: '/.well-known/x402', agent: AGENT402, status: 404, seen: 135 },
  { method: 'GET', path: '/.well-known/x402.json', agent: AGENT402, status: 404, seen: 21 },
  { method: 'GET', path: '/.well-known/openapi.json', agent: VALID8, status: 404, seen: 87 },
  { method: 'GET', path: '/.well-known/valid8-optout.txt', agent: VALID8, status: 404, seen: 29 },
  { method: 'GET', path: '/.well-known/agent.json', agent: WELLKNOWN, status: 404, seen: 34 },
  { method: 'GET', path: '/.well-known/agent-card.json', agent: WELLKNOWN, status: 404, seen: 32 },
  { method: 'GET', path: '/.well-known/mcp.json', agent: MCP_BOT, status: 404, seen: 5 },
  { method: 'GET', path: '/favicon.ico', agent: BROWSER, status: 404, seen: 28 },
  { method: 'GET', path: '/.env', agent: 'TruffleHog', status: 404, seen: 23 },
  { method: 'GET', path: '/.git/config', agent: 'TruffleHog', status: 404, seen: 8 },
  { method: 'GET', path: '/wp-admin/install.php', agent: 'Mozilla/5.0', status: 404, seen: 20 },
  { method: 'GET', path: '/status', agent: REQUESTS, status: 404, seen: 18 },
  { method: 'GET', path: '/terms', agent: EXA, status: 404, seen: 5 },
  { method: 'GET', path: '/contact', agent: EXA, status: 404, seen: 5 },
  { method: 'GET', path: '/about', agent: EXA, status: 404, seen: 5 },
  { method: 'GET', path: '/nope-404', agent: NONE, status: 404, seen: 12 },
  { method: 'GET', path: `/${ID}`, agent: PERIMETER, status: 404, seen: 8 },
  { method: 'HEAD', path: `/${ID}`, agent: PERIMETER, status: 404, seen: 16 },
  { method: 'HEAD', path: '/x/%2e%2e/%2e%2e/agents', agent: NONE, status: 404, seen: 4 },
];
