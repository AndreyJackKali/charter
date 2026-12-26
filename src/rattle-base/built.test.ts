import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sha256 = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex');

test('the committed Rattle programs were built from the committed source (else run rattle/build.sh)', () => {
  const rattle = fileURLToPath(new URL('../../rattle/', import.meta.url));
  const files = (readdirSync(rattle, { recursive: true }) as string[]).filter((f) => !f.startsWith('bin/') && f !== 'README.md' && statSync(join(rattle, f)).isFile()).sort();
  // As rattle/build.sh does: sha256 of `sha256sum`'s lines, files in byte order.
  const source = sha256(files.map((f) => `${sha256(readFileSync(join(rattle, f)))}  ./${f}\n`).join(''));
  const built = JSON.parse(readFileSync(join(rattle, 'bin/built.json'), 'utf8')) as { rattle: string; compiler: string; source: string; paid: string; program: Record<string, string> };
  assert.equal(built.source, source);
  // The rule of paid time is that of charter-core: the two files that build.sh copies from there.
  const paid = ['src/rules/paid.rt', 'specs/Paid.antt'].map((f) => readFileSync(join(rattle, '../core', f)));
  assert.equal(built.paid, sha256(Buffer.concat(paid)));
  const programs = readdirSync(join(rattle, 'bin')).filter((f) => f !== 'built.json');
  assert.deepEqual(programs.sort(), ['base-check', 'base-serve', 'charter-door', 'charter-host']);
  assert.deepEqual(built.program, Object.fromEntries(programs.map((p) => [p, sha256(readFileSync(join(rattle, 'bin', p)))])));
  const script = readFileSync(join(rattle, 'build.sh'), 'utf8');
  assert.ok(script.includes(`RATTLE=${built.rattle}\n`) && script.includes(`COMPILER=${built.compiler}\n`));
  assert.ok(readFileSync(join(rattle, '../deploy/rattle/build-compiler.sh'), 'utf8').includes(`COMMIT=${built.rattle}\n`));
});
