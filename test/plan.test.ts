import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planCheckout } from '../src/store/model.js';

const repos = (spec: Record<string, string>) =>
  Object.entries(spec).map(([key, currentBranch]) => ({
    key,
    currentBranch,
    startBranch: 'develop',
  }));

test('unmapped repos are reset to their start branch', () => {
  const plan = planCheckout({
    ticketKeys: ['DEVT-1'],
    tickets: { 'DEVT-1': { 'app-site': 'feat/devt-1-x' } },
    repos: repos({
      'app-site': 'develop',
      'app-api': 'feat/devt-99-old',
      'app-admin': 'feat/devt-98-older',
    }),
    resetUnmapped: true,
  });

  assert.deepEqual(
    plan.planned.map((t) => `${t.repoKey}->${t.branch}(${t.reason})`),
    [
      'app-admin->develop(reset)',
      'app-api->develop(reset)',
      'app-site->feat/devt-1-x(ticket)',
    ],
  );
});

test('repos already on their target are skipped, not re-checked-out', () => {
  const plan = planCheckout({
    ticketKeys: ['DEVT-1'],
    tickets: { 'DEVT-1': { 'app-site': 'feat/devt-1-x' } },
    repos: repos({ 'app-site': 'feat/devt-1-x', 'app-api': 'develop' }),
    resetUnmapped: true,
  });

  assert.equal(plan.planned.length, 0, 'nothing needs to move');
  assert.deepEqual(
    plan.skipped.map((t) => t.repoKey).sort(),
    ['app-api', 'app-site'],
  );
});

test('an idle repo already on develop cannot block an unrelated ticket switch', () => {
  // The point of skipping: app-api is dirty but is not moving, so it is never
  // validated. Only repos in `planned` reach the dirty check.
  const plan = planCheckout({
    ticketKeys: ['DEVT-1'],
    tickets: { 'DEVT-1': { 'app-site': 'feat/devt-1-x' } },
    repos: repos({ 'app-site': 'develop', 'app-api': 'develop' }),
    resetUnmapped: true,
  });

  assert.deepEqual(plan.planned.map((t) => t.repoKey), ['app-site']);
  assert.deepEqual(plan.skipped.map((t) => t.repoKey), ['app-api']);
});

test('resetUnmapped off leaves other repos alone entirely', () => {
  const plan = planCheckout({
    ticketKeys: ['DEVT-1'],
    tickets: { 'DEVT-1': { 'app-site': 'feat/devt-1-x' } },
    repos: repos({ 'app-site': 'develop', 'app-api': 'feat/devt-99-old' }),
    resetUnmapped: false,
  });

  assert.deepEqual(plan.planned.map((t) => t.repoKey), ['app-site']);
  assert.equal(plan.skipped.length, 0);
});

test('per-repo start branches are honoured when resetting', () => {
  const plan = planCheckout({
    ticketKeys: ['DEVT-1'],
    tickets: { 'DEVT-1': { 'app-site': 'feat/devt-1-x' } },
    repos: [
      { key: 'app-site', currentBranch: 'develop', startBranch: 'develop' },
      { key: 'legacy', currentBranch: 'feat/old', startBranch: 'master' },
    ],
    resetUnmapped: true,
  });

  const legacy = plan.planned.find((t) => t.repoKey === 'legacy');
  assert.equal(legacy?.branch, 'master');
});

test('one ticket spanning frontend and backend maps both repos', () => {
  const plan = planCheckout({
    ticketKeys: ['DEVT-4412'],
    tickets: {
      'DEVT-4412': {
        'app-site': 'feat/devt-4412-info-modules',
        'app-api': 'feat/devt-4412-endpoint',
      },
    },
    repos: repos({ 'app-site': 'develop', 'app-api': 'develop', 'app-admin': 'develop' }),
    resetUnmapped: true,
  });

  assert.deepEqual(
    plan.planned.map((t) => `${t.repoKey}->${t.branch}`),
    ['app-api->feat/devt-4412-endpoint', 'app-site->feat/devt-4412-info-modules'],
  );
  assert.deepEqual(plan.skipped.map((t) => t.repoKey), ['app-admin']);
});

test('a mapped repo that is not on disk is reported, not silently dropped', () => {
  const plan = planCheckout({
    ticketKeys: ['DEVT-1'],
    tickets: { 'DEVT-1': { 'app-site': 'feat/x', 'deleted-repo': 'feat/x' } },
    repos: repos({ 'app-site': 'develop' }),
    resetUnmapped: true,
  });

  assert.deepEqual(plan.missingRepos, ['deleted-repo']);
  assert.deepEqual(plan.planned.map((t) => t.repoKey), ['app-site']);
});

test('a conflicted repo is not also reset to develop behind your back', () => {
  const plan = planCheckout({
    ticketKeys: ['DEVT-1', 'DEVT-2'],
    tickets: {
      'DEVT-1': { 'app-site': 'feat/a' },
      'DEVT-2': { 'app-site': 'feat/b' },
    },
    repos: repos({ 'app-site': 'feat/a' }),
    resetUnmapped: true,
  });

  assert.equal(plan.conflicts.length, 1);
  assert.equal(
    [...plan.planned, ...plan.skipped].filter((t) => t.repoKey === 'app-site').length,
    0,
    'a conflicted repo must not fall through to a reset target',
  );
});

test('project checkout resets repos none of its tickets touch', () => {
  const plan = planCheckout({
    ticketKeys: ['DEVT-1', 'DEVT-2'],
    tickets: {
      'DEVT-1': { 'app-site': 'feat/devt-1' },
      'DEVT-2': { 'app-api': 'feat/devt-2' },
    },
    repos: repos({
      'app-site': 'develop',
      'app-api': 'develop',
      'app-admin': 'feat/stale',
    }),
    resetUnmapped: true,
  });

  assert.deepEqual(
    plan.planned.map((t) => `${t.repoKey}->${t.branch}(${t.reason})`),
    [
      'app-admin->develop(reset)',
      'app-api->feat/devt-2(ticket)',
      'app-site->feat/devt-1(ticket)',
    ],
  );
});
