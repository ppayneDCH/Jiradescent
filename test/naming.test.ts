import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  expandTemplate,
  resolveStartRef,
  slugify,
  validateBranchName,
} from '../src/git/naming.js';

test('slugify lowercases and collapses punctuation', () => {
  assert.equal(slugify('Fix rate limiter', 40), 'fix-rate-limiter');
  assert.equal(slugify('Migrate cron jobs (Q3!)', 40), 'migrate-cron-jobs-q3');
  assert.equal(slugify('  spaced   out  ', 40), 'spaced-out');
});

test('slugify truncates on a word boundary and never trails a dash', () => {
  const slug = slugify('the quick brown fox jumps over the lazy dog', 20);
  assert.ok(slug.length <= 20, `expected <= 20, got ${slug.length}`);
  assert.ok(!slug.endsWith('-'), `must not end with a dash: ${slug}`);
  assert.equal(slug, 'the-quick-brown-fox');
});

test('expandTemplate fills the documented placeholders', () => {
  const ctx = { key: 'DEVT-4412', summary: 'Fix rate limiter', maxSlugLength: 40 };

  assert.equal(
    expandTemplate('feat/{key-lower}-{summary-slug}', ctx),
    'feat/devt-4412-fix-rate-limiter',
  );
  assert.equal(expandTemplate('merge/{key-lower}-{summary-slug}', ctx), 'merge/devt-4412-fix-rate-limiter');
  assert.equal(expandTemplate('{key}', ctx), 'DEVT-4412');
  assert.equal(expandTemplate('{project}/{number}', ctx), 'DEVT/4412');
});

test('expandTemplate leaves unknown placeholders untouched', () => {
  const out = expandTemplate('feat/{nope}-{key-lower}', {
    key: 'DEVT-1',
    summary: 's',
    maxSlugLength: 40,
  });
  assert.equal(out, 'feat/{nope}-devt-1');
});

test('validateBranchName accepts realistic names', () => {
  for (const name of [
    'feat/devt-4412-fix-rate-limiter',
    'merge/devt-4501-migrate-cron',
    'release/2026.8',
    'main',
  ]) {
    assert.equal(validateBranchName(name), undefined, `${name} should be valid`);
  }
});

test('validateBranchName rejects what git would reject', () => {
  const bad: [string, RegExp][] = [
    ['', /empty/],
    ['has space', /spaces/],
    ['a..b', /\.\./],
    ['a~b', /~/],
    ['a^b', /\^/],
    ['a:b', /:/],
    ['a?b', /\?/],
    ['a\\b', /\\/],
    ['/leading', /start or end/],
    ['trailing/', /start or end/],
    ['double//slash', /\/\//],
    ['ends.lock', /\.lock/],
    ['ends.', /"\."/],
    ['.hidden/branch', /start with "\."/],
    ['@', /"@"/],
    ['a@{b', /@\{/],
  ];
  for (const [name, pattern] of bad) {
    const err = validateBranchName(name);
    assert.ok(err, `${JSON.stringify(name)} should be rejected`);
    assert.match(err, pattern);
  }
});

test('resolveStartRef prefers the remote-tracking ref when it exists', () => {
  const refs = [
    { name: 'main', remote: false },
    { name: 'origin/main', remote: true },
  ];
  assert.equal(resolveStartRef('main', refs), 'origin/main');
});

test('resolveStartRef falls back to the local ref when there is no remote copy', () => {
  const refs = [{ name: 'local-only', remote: false }];
  assert.equal(resolveStartRef('local-only', refs), 'local-only');
});

test('resolveStartRef leaves an explicitly remote start branch alone', () => {
  const refs = [{ name: 'origin/release/2026.8', remote: true }];
  assert.equal(resolveStartRef('origin/release/2026.8', refs), 'origin/release/2026.8');
});
