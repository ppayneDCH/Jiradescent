import { test } from 'node:test';
import assert from 'node:assert/strict';
import { branchUrl, isGitHub, parseRemote, pullRequestUrl } from '../src/git/remote.js';

test('parses the SCP-style SSH remote git actually uses', () => {
  // This is the real form on the user's machine.
  assert.deepEqual(parseRemote('git@github.com:datacenterHawk/app-site.git'), {
    host: 'github.com',
    owner: 'datacenterHawk',
    repo: 'app-site',
  });
});

test('parses https and ssh:// remotes', () => {
  const expected = { host: 'github.com', owner: 'owner', repo: 'repo' };
  assert.deepEqual(parseRemote('https://github.com/owner/repo.git'), expected);
  assert.deepEqual(parseRemote('https://github.com/owner/repo'), expected);
  assert.deepEqual(parseRemote('ssh://git@github.com/owner/repo.git'), expected);
});

test('keeps nested groups in the owner', () => {
  assert.deepEqual(parseRemote('git@gitlab.com:group/subgroup/repo.git'), {
    host: 'gitlab.com',
    owner: 'group/subgroup',
    repo: 'repo',
  });
});

test('strips a port rather than treating it as part of the host', () => {
  assert.equal(parseRemote('ssh://git@git.example.com:2222/owner/repo.git')?.host, 'git.example.com');
});

test('returns undefined for shapes it cannot read', () => {
  for (const bad of ['', '   ', 'not-a-remote', 'git@github.com:', 'https://github.com/owner']) {
    assert.equal(parseRemote(bad), undefined, `${JSON.stringify(bad)} should not parse`);
  }
});

test('recognises GitHub and only GitHub', () => {
  assert.equal(isGitHub({ host: 'github.com', owner: 'o', repo: 'r' }), true);
  assert.equal(isGitHub({ host: 'gitlab.com', owner: 'o', repo: 'r' }), false);
  assert.equal(isGitHub({ host: 'bitbucket.org', owner: 'o', repo: 'r' }), false);
});

const REMOTE = { host: 'github.com', owner: 'datacenterHawk', repo: 'app-site' };

test('builds the branch tree URL, keeping slashes readable', () => {
  assert.equal(
    branchUrl(REMOTE, 'feat/devt-2481-ui-improvement'),
    'https://github.com/datacenterHawk/app-site/tree/feat/devt-2481-ui-improvement',
  );
});

test('builds a pre-expanded pull request URL against the start branch', () => {
  assert.equal(
    pullRequestUrl(REMOTE, 'develop', 'feat/devt-2481-x'),
    'https://github.com/datacenterHawk/app-site/compare/develop...feat/devt-2481-x?expand=1',
  );
});

test('escapes characters that would break the URL but not the slashes', () => {
  const url = branchUrl(REMOTE, 'feat/a b&c');
  assert.ok(url?.endsWith('/tree/feat/a%20b%26c'), url);
});

test('returns undefined for non-GitHub hosts rather than a wrong URL', () => {
  const gitlab = { host: 'gitlab.com', owner: 'o', repo: 'r' };
  assert.equal(branchUrl(gitlab, 'main'), undefined);
  assert.equal(pullRequestUrl(gitlab, 'main', 'feat/x'), undefined);
});
