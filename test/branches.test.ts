import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBranch, inspectDirty } from '../src/git/branches.js';
import { GitStatus } from '../src/git/status.js';

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

interface FakeOpts {
  local?: string[];
  remote?: string[];
  commits?: Record<string, string>;
  fetchFails?: boolean;
  /** Branch the repo is currently on. */
  head?: string;
  /** When set, checkout rejects with this message. */
  checkoutFails?: string;
}

function fakeRepo(opts: FakeOpts = {}) {
  const calls = {
    fetched: 0,
    createBranch: [] as { name: string; checkout: boolean; ref?: string }[],
    getCommit: [] as string[],
    checkout: [] as string[],
  };

  const commits = opts.commits ?? { 'origin/develop': SHA, develop: 'localsha0000' };

  const repository = {
    state: {
      indexChanges: [],
      workingTreeChanges: [],
      mergeChanges: [],
      HEAD: opts.head ? { name: opts.head } : undefined,
    },
    async getBranches({ remote }: { remote?: boolean }) {
      const names = remote ? (opts.remote ?? ['origin/develop']) : (opts.local ?? ['develop']);
      return names.map((name) => ({ name, remote: remote ? 'origin' : undefined }));
    },
    async fetch() {
      calls.fetched++;
      if (opts.fetchFails) {
        throw new Error('no remote configured');
      }
    },
    async getCommit(ref: string) {
      calls.getCommit.push(ref);
      const hash = commits[ref];
      if (!hash) {
        throw new Error(`unknown revision ${ref}`);
      }
      return { hash, message: 'm', parents: [] };
    },
    async createBranch(name: string, checkout: boolean, ref?: string) {
      calls.createBranch.push({ name, checkout, ref });
    },
    async checkout(name: string) {
      calls.checkout.push(name);
      if (opts.checkoutFails) {
        throw new Error(opts.checkoutFails);
      }
    },
  };

  return { handle: { key: 'app-site', repository: repository as never }, calls };
}

test('creates the branch at a commit hash, never at a remote-tracking ref name', async () => {
  const { handle, calls } = fakeRepo();

  const result = await createBranch({
    repo: handle,
    branch: 'feat/devt-2481-ui-improvement',
    startBranch: 'develop',
  });

  assert.equal(result.status, 'created');
  assert.equal(calls.createBranch.length, 1);

  const [created] = calls.createBranch;
  assert.equal(created.name, 'feat/devt-2481-ui-improvement');
  assert.equal(created.checkout, false);

  // The regression this guards: passing "origin/develop" here makes git's
  // branch.autoSetupMerge silently set the new branch's upstream to
  // origin/develop, so the first push targets develop itself.
  assert.equal(created.ref, SHA, 'must be a bare commit hash so no upstream is configured');
  assert.notEqual(created.ref, 'origin/develop');
  assert.ok(!created.ref?.startsWith('origin/'), 'a remote-tracking ref would set up tracking');
});

test('still resolves the start point through the remote-tracking ref', async () => {
  const { handle, calls } = fakeRepo();

  const result = await createBranch({
    repo: handle,
    branch: 'feat/x',
    startBranch: 'develop',
  });

  // origin/develop is preferred over local develop, and that is what gets resolved.
  assert.deepEqual(calls.getCommit, ['origin/develop']);
  assert.equal(result.startRef, 'origin/develop');
  assert.equal(result.startCommit, SHA);
});

test('fetches before resolving the start point', async () => {
  const { handle, calls } = fakeRepo();
  await createBranch({ repo: handle, branch: 'feat/x', startBranch: 'develop' });
  assert.equal(calls.fetched, 1);
});

test('a failed fetch still creates the branch but reports the degradation', async () => {
  const { handle, calls } = fakeRepo({ fetchFails: true });

  const result = await createBranch({ repo: handle, branch: 'feat/x', startBranch: 'develop' });

  assert.equal(result.status, 'created');
  assert.match(result.warning ?? '', /fetch failed/);
  assert.equal(calls.createBranch.length, 1);
});

test('skips creation when the branch already exists locally', async () => {
  const { handle, calls } = fakeRepo({ local: ['develop', 'feat/x'] });

  const result = await createBranch({ repo: handle, branch: 'feat/x', startBranch: 'develop' });

  assert.equal(result.status, 'existed');
  assert.equal(calls.createBranch.length, 0);
  assert.equal(calls.fetched, 0, 'no need to fetch when nothing will be created');
});

test('fails clearly when the start branch does not exist', async () => {
  const { handle, calls } = fakeRepo({ local: ['main'], remote: [] });

  const result = await createBranch({ repo: handle, branch: 'feat/x', startBranch: 'develop' });

  assert.equal(result.status, 'failed');
  assert.match(result.error ?? '', /does not exist/);
  assert.equal(calls.createBranch.length, 0);
});

test('fails rather than falling back to a ref name when the commit cannot be resolved', async () => {
  const { handle, calls } = fakeRepo({ commits: {} });

  const result = await createBranch({ repo: handle, branch: 'feat/x', startBranch: 'develop' });

  assert.equal(result.status, 'failed');
  assert.match(result.error ?? '', /could not resolve/);
  // Falling back to the ref name would silently reintroduce the bad-upstream bug.
  assert.equal(calls.createBranch.length, 0);
});

test('inspectDirty ignores untracked files by default', () => {
  const repo = {
    key: 'r',
    repository: {
      state: {
        indexChanges: [],
        workingTreeChanges: [{ status: GitStatus.UNTRACKED }],
        mergeChanges: [],
      },
    } as never,
  };

  assert.equal(inspectDirty(repo, false), undefined);
  assert.deepEqual(inspectDirty(repo, true), {
    repoKey: 'r',
    staged: 0,
    unstaged: 1,
    merging: 0,
  });
});

test('inspectDirty counts real modifications regardless of the setting', () => {
  const repo = {
    key: 'r',
    repository: {
      state: {
        indexChanges: [{ status: GitStatus.INDEX_MODIFIED }],
        workingTreeChanges: [{ status: GitStatus.MODIFIED }, { status: GitStatus.UNTRACKED }],
        mergeChanges: [],
      },
    } as never,
  };

  assert.deepEqual(inspectDirty(repo, false), {
    repoKey: 'r',
    staged: 1,
    unstaged: 1,
    merging: 0,
  });
});

// --- checkout on creation ------------------------------------------------

test('checks out the branch it just created', async () => {
  const { handle, calls } = fakeRepo();

  const result = await createBranch({
    repo: handle,
    branch: 'feat/devt-1-x',
    startBranch: 'develop',
  });

  assert.equal(result.status, 'created');
  assert.equal(result.checkedOut, true);
  assert.deepEqual(calls.checkout, ['feat/devt-1-x']);
});

test('checks out a branch that already existed', async () => {
  const { handle, calls } = fakeRepo({ local: ['develop', 'feat/devt-1-x'] });

  const result = await createBranch({
    repo: handle,
    branch: 'feat/devt-1-x',
    startBranch: 'develop',
  });

  assert.equal(result.status, 'existed');
  assert.equal(result.checkedOut, true);
  assert.deepEqual(calls.checkout, ['feat/devt-1-x']);
});

test('skips the checkout when already on that branch', async () => {
  const { handle, calls } = fakeRepo({ local: ['develop', 'feat/x'], head: 'feat/x' });

  const result = await createBranch({ repo: handle, branch: 'feat/x', startBranch: 'develop' });

  assert.equal(result.checkedOut, true);
  assert.deepEqual(calls.checkout, [], 'no need to switch to the current branch');
});

test('a failed checkout still reports the branch as created', async () => {
  const { handle, calls } = fakeRepo({ checkoutFails: 'local changes would be overwritten' });

  const result = await createBranch({ repo: handle, branch: 'feat/x', startBranch: 'develop' });

  assert.equal(result.status, 'created', 'the branch does exist and must stay mapped');
  assert.equal(result.checkedOut, false);
  assert.match(result.checkoutError ?? '', /local changes/);
  assert.equal(calls.createBranch.length, 1);
});

test('checkout can be turned off', async () => {
  const { handle, calls } = fakeRepo();

  const result = await createBranch(
    { repo: handle, branch: 'feat/x', startBranch: 'develop' },
    { checkout: false },
  );

  assert.equal(result.checkedOut, undefined);
  assert.deepEqual(calls.checkout, []);
});
