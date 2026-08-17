import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterRelevant, groupIssues, unconfiguredStatuses } from '../src/tree/grouping.js';
import { JiraIssue } from '../src/jira/types.js';

function issue(key: string, status: string): JiraIssue {
  return {
    id: key,
    key,
    summary: `summary for ${key}`,
    status: { id: status, name: status },
    issueType: 'Task',
  };
}

const ORDER = ['To Do', 'In Progress', 'In Review'];

test('groups issues into configured status order', () => {
  const groups = groupIssues(
    [issue('DEVT-1', 'In Progress'), issue('DEVT-2', 'To Do'), issue('DEVT-3', 'In Progress')],
    ORDER,
  );

  assert.deepEqual(
    groups.map((g) => g.status),
    ORDER,
  );
  assert.deepEqual(groups[0].issues.map((i) => i.key), ['DEVT-2']);
  assert.deepEqual(groups[1].issues.map((i) => i.key), ['DEVT-1', 'DEVT-3']);
});

test('keeps configured statuses that have no issues, so they stay drop targets', () => {
  const groups = groupIssues([issue('DEVT-1', 'To Do')], ORDER);

  assert.equal(groups.length, 3);
  const inReview = groups.find((g) => g.status === 'In Review');
  assert.ok(inReview, 'In Review must render even when empty');
  assert.equal(inReview.issues.length, 0);
});

test('appends statuses Jira returned that settings do not list', () => {
  const groups = groupIssues([issue('DEVT-1', 'Blocked'), issue('DEVT-2', 'To Do')], ORDER);

  assert.equal(groups.at(-1)?.status, 'Blocked');
  assert.deepEqual(groups.at(-1)?.issues.map((i) => i.key), ['DEVT-1']);
});

test('matches status names case-insensitively rather than splitting the group', () => {
  const groups = groupIssues([issue('DEVT-1', 'in progress')], ['In Progress']);

  assert.equal(groups.length, 1, 'must not create a second group for a casing difference');
  assert.equal(groups[0].status, 'In Progress', 'displays the configured spelling');
  assert.equal(groups[0].issues.length, 1);
});

test('reports statuses missing from configuration', () => {
  const stray = unconfiguredStatuses(
    [issue('DEVT-1', 'Blocked'), issue('DEVT-2', 'To Do'), issue('DEVT-3', 'Blocked')],
    ORDER,
  );

  assert.deepEqual(stray, ['Blocked']);
});

test('no issues still yields every configured group', () => {
  const groups = groupIssues([], ORDER);
  assert.deepEqual(groups.map((g) => g.status), ORDER);
  assert.ok(groups.every((g) => g.issues.length === 0));
});

// --- relevance filter ---------------------------------------------------

const filter = (opts: { sprint?: string[]; mapped?: string[]; project?: string[] }) => ({
  openSprintKeys: new Set(opts.sprint ?? []),
  mappedKeys: new Set(opts.mapped ?? []),
  projectKeys: new Set(opts.project ?? []),
});

test('drops a ticket pulled from its sprint with nothing tracked locally', () => {
  const kept = filterRelevant(
    [issue('DEVT-1', 'To Do'), issue('DEVT-GHOST', 'To Do')],
    filter({ sprint: ['DEVT-1'] }),
  );

  assert.deepEqual(kept.map((i) => i.key), ['DEVT-1']);
});

test('keeps a ticket outside any sprint when it has a mapped branch', () => {
  const kept = filterRelevant(
    [issue('DEVT-1', 'To Do'), issue('DEVT-2', 'To Do')],
    filter({ sprint: ['DEVT-1'], mapped: ['DEVT-2'] }),
  );

  assert.deepEqual(kept.map((i) => i.key), ['DEVT-1', 'DEVT-2']);
});

test('keeps a ticket outside any sprint when it belongs to a project', () => {
  const kept = filterRelevant([issue('DEVT-9', 'To Do')], filter({ project: ['DEVT-9'] }));
  assert.equal(kept.length, 1);
});

test('matches keys case-insensitively', () => {
  const kept = filterRelevant([issue('devt-1', 'To Do')], filter({ sprint: ['DEVT-1'] }));
  assert.equal(kept.length, 1);
});

test('an empty sprint set still keeps locally tracked tickets', () => {
  // A project with no board returns nothing; branches must still hold tickets on.
  const kept = filterRelevant(
    [issue('DEVT-1', 'To Do'), issue('DEVT-2', 'To Do')],
    filter({ mapped: ['DEVT-2'] }),
  );

  assert.deepEqual(kept.map((i) => i.key), ['DEVT-2']);
});
