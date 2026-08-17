import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { GitStatus, isIgnorableForCheckout } from '../src/git/status.js';

// Compiled to CommonJS, so __dirname is available and import.meta is not.
const here = __dirname;

/**
 * `Status` in vendor/git.d.ts is a `const enum` in a declaration file, so it is
 * erased at compile time and has no runtime value. GitStatus mirrors its
 * ordinals by hand. If the vendored file is ever re-downloaded from a newer VS
 * Code release with members inserted or reordered, every dirty-state check would
 * silently start comparing against the wrong values — so parse the declaration
 * and prove the two still agree.
 */
test('GitStatus ordinals match the vendored git.d.ts enum', () => {
  const candidates = [
    path.resolve(here, '../../src/git/vendor/git.d.ts'),
    path.resolve(here, '../../../src/git/vendor/git.d.ts'),
  ];
  const declPath = candidates.find((p) => fs.existsSync(p));
  assert.ok(declPath, `could not locate git.d.ts; looked in:\n${candidates.join('\n')}`);

  const source = fs.readFileSync(declPath, 'utf8');
  const match = source.match(/export const enum Status \{([\s\S]*?)\}/);
  assert.ok(match, 'Status enum not found in git.d.ts');

  const members = match[1]
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, '').trim().replace(/,$/, ''))
    .filter((line) => /^[A-Z_]+$/.test(line));

  assert.ok(members.length > 10, `parsed too few members: ${members.length}`);

  members.forEach((name, index) => {
    assert.equal(
      GitStatus[name as keyof typeof GitStatus],
      index,
      `Status.${name} is ${index} upstream but ${GitStatus[name as keyof typeof GitStatus]} in status.ts`,
    );
  });

  assert.equal(
    Object.keys(GitStatus).length,
    members.length,
    'status.ts has a different number of members than git.d.ts',
  );
});

test('untracked and ignored files do not block a checkout', () => {
  assert.equal(isIgnorableForCheckout(GitStatus.UNTRACKED), true);
  assert.equal(isIgnorableForCheckout(GitStatus.IGNORED), true);
});

test('real modifications do block a checkout', () => {
  for (const status of [
    GitStatus.MODIFIED,
    GitStatus.DELETED,
    GitStatus.INDEX_MODIFIED,
    GitStatus.INDEX_ADDED,
    GitStatus.BOTH_MODIFIED,
  ]) {
    assert.equal(isIgnorableForCheckout(status), false, `status ${status} must block`);
  }
});
