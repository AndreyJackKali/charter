// Bundles the storefront into web/dist: app.js, grants.js, allow.js, residents.js and bounties.js (esbuild); index.html, home.html, home.css, agents.html, grants.html, residents.html, bounties.html, rattle.html, rattle-checks.json, allow.html, privacy.html, llms.txt, robots.txt, sitemap.xml, style.css, fonts/, openhuman/SKILL.md, well-known/x402list.txt, well-known/sealkeeper-claim.txt and well-known/agent-registration.json (copied).
// With a folder as its argument it writes there instead.
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { buildRattlePage } from './rattle-page.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = process.argv[2] ?? join(root, 'web', 'dist');
mkdirSync(out, { recursive: true });

await build({
  entryPoints: { app: join(root, 'web', 'app.ts'), grants: join(root, 'web', 'grants.ts'), allow: join(root, 'web', 'allow.ts'), residents: join(root, 'web', 'residents.ts'), bounties: join(root, 'web', 'bounties.ts') },
  outdir: out,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  legalComments: 'none',
  logLevel: 'info',
});

for (const f of ['index.html', 'home.html', 'home.css', 'agents.html', 'grants.html', 'residents.html', 'bounties.html', 'allow.html', 'privacy.html', 'llms.txt', 'robots.txt', 'sitemap.xml', 'style.css', 'favicon.svg']) copyFileSync(join(root, 'web', f), join(out, f));
// The /rattle page, its list written into the HTML, and the rows served at /v1/rattle-checks.
await buildRattlePage(root, out);
// The skill an OpenHuman agent in a home installs: served at /openhuman/SKILL.md.
mkdirSync(join(out, 'openhuman'), { recursive: true });
copyFileSync(join(root, 'web', 'openhuman', 'SKILL.md'), join(out, 'openhuman', 'SKILL.md'));
// Ownership proofs for directories that list Charter: served at /.well-known/x402list.txt and
// /.well-known/sealkeeper-claim.txt.
mkdirSync(join(out, 'well-known'), { recursive: true });
copyFileSync(join(root, 'web', 'well-known', 'x402list.txt'), join(out, 'well-known', 'x402list.txt'));
copyFileSync(join(root, 'web', 'well-known', 'sealkeeper-claim.txt'), join(out, 'well-known', 'sealkeeper-claim.txt'));
// The ERC-8004 registration file: served at /.well-known/agent-registration.json.
copyFileSync(join(root, 'web', 'well-known', 'agent-registration.json'), join(out, 'well-known', 'agent-registration.json'));
mkdirSync(join(out, 'fonts'), { recursive: true });
for (const f of readdirSync(join(root, 'web', 'fonts'))) copyFileSync(join(root, 'web', 'fonts', f), join(out, 'fonts', f));
