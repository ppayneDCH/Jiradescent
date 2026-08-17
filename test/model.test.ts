import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeFile, resolveTargets } from '../src/store/model.js';

test('resolveTargets collapses one ticket into one branch per repo', () => {
  const { targets, conflicts } = resolveTargets(['DEVT-1'], {
    'DEVT-1': { 'api-service': 'feat/devt-1-x', 'web-client': 'feat/devt-1-x' },
  });

  assert.equal(conflicts.length, 0);
  assert.deepEqual(
    targets.map((t) => `${t.repoKey}:${t.branch}`),
    ['api-service:feat/devt-1-x', 'web-client:feat/devt-1-x'],
  );
});

test('resolveTargets flags two tickets wanting different branches in one repo', () => {
  const { targets, conflicts } = resolveTargets(['DEVT-1', 'DEVT-2'], {
    'DEVT-1': { 'api-service': 'feat/devt-1-x' },
    'DEVT-2': { 'api-service': 'feat/devt-2-y' },
  });

  assert.equal(targets.length, 0, 'a conflicted repo must not become a target');
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].repoKey, 'api-service');
  assert.deepEqual(
    conflicts[0].claims.map((c) => `${c.ticketKey}->${c.branch}`),
    ['DEVT-1->feat/devt-1-x', 'DEVT-2->feat/devt-2-y'],
  );
});

test('resolveTargets allows two tickets that agree on the same branch', () => {
  const { targets, conflicts } = resolveTargets(['DEVT-1', 'DEVT-2'], {
    'DEVT-1': { 'api-service': 'feat/shared' },
    'DEVT-2': { 'api-service': 'feat/shared' },
  });

  assert.equal(conflicts.length, 0);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].branch, 'feat/shared');
});

test('resolveTargets isolates the conflict and keeps other repos usable', () => {
  const { targets, conflicts } = resolveTargets(['DEVT-1', 'DEVT-2'], {
    'DEVT-1': { 'api-service': 'a', 'web-client': 'shared' },
    'DEVT-2': { 'api-service': 'b', 'web-client': 'shared' },
  });

  assert.equal(conflicts.length, 1);
  assert.deepEqual(targets.map((t) => t.repoKey), ['web-client']);
});

test('resolveTargets ignores tickets with no mapping', () => {
  const { targets } = resolveTargets(['DEVT-1', 'DEVT-UNMAPPED'], {
    'DEVT-1': { repo: 'branch' },
  });
  assert.equal(targets.length, 1);
});

test('resolveTargets matches ticket keys case-insensitively', () => {
  const { targets } = resolveTargets(['devt-1'], { 'DEVT-1': { repo: 'branch' } });
  assert.equal(targets.length, 1);
});

test('normalizeFile survives a hand-mangled mapping file', () => {
  const file = normalizeFile({
    version: 1,
    workspaces: {
      '/ws': {
        tickets: {
          'devt-1': { repo: 'feat/x' },
          'DEVT-2': { repo: 42 }, // wrong type
          'DEVT-3': 'not an object',
          'DEVT-4': { repo: '   ' }, // blank branch
        },
        projects: { Good: ['devt-9'], Bad: 'nope' },
      },
      '/other': null,
    },
  });

  const ws = file.workspaces['/ws'];
  assert.deepEqual(Object.keys(ws.tickets), ['DEVT-1'], 'keys uppercased, junk dropped');
  assert.equal(ws.tickets['DEVT-1'].repo, 'feat/x');
  assert.deepEqual(ws.projects, { Good: ['DEVT-9'] });
});

test('normalizeFile tolerates complete garbage', () => {
  for (const input of [null, undefined, 42, 'string', [], {}]) {
    const file = normalizeFile(input);
    assert.deepEqual(file.workspaces, {});
  }
});
