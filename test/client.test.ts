import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JiraClient, JiraError, NoTransitionError } from '../src/jira/client.js';

const CREDS = {
  baseUrl: 'https://example.atlassian.net',
  email: 'me@example.com',
  apiToken: 'token123',
};

const realFetch = globalThis.fetch;
let calls: { url: URL; init: RequestInit }[] = [];

/** Replace global fetch with a queue of canned responses. */
function stubFetch(responses: Array<{ status?: number; body: unknown }>): void {
  let i = 0;
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    calls.push({ url: new URL(String(input)), init });
    const next = responses[Math.min(i++, responses.length - 1)];
    const status = next.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: String(status),
      json: async () => next.body,
      text: async () => JSON.stringify(next.body),
    } as Response;
  }) as typeof fetch;
}

function page(keys: string[], extra: Record<string, unknown> = {}) {
  return {
    body: {
      issues: keys.map((key) => ({
        id: key,
        key,
        fields: { summary: `s-${key}`, status: { id: '1', name: 'To Do' } },
      })),
      ...extra,
    },
  };
}

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

test('follows nextPageToken until isLast', async () => {
  stubFetch([
    page(['DEVT-1', 'DEVT-2'], { isLast: false, nextPageToken: 'tok-A' }),
    page(['DEVT-3'], { isLast: false, nextPageToken: 'tok-B' }),
    page(['DEVT-4'], { isLast: true }),
  ]);

  const issues = await new JiraClient(CREDS).fetchIssues({
    jql: 'assignee = currentUser()',
    maxPages: 10,
    pageSize: 2,
  });

  assert.deepEqual(issues.map((i) => i.key), ['DEVT-1', 'DEVT-2', 'DEVT-3', 'DEVT-4']);
  assert.equal(calls.length, 3);

  // The first request must not send a token; later ones must send the previous one.
  assert.equal(calls[0].url.searchParams.get('nextPageToken'), null);
  assert.equal(calls[1].url.searchParams.get('nextPageToken'), 'tok-A');
  assert.equal(calls[2].url.searchParams.get('nextPageToken'), 'tok-B');
});

test('uses the search/jql endpoint and never sends startAt', async () => {
  stubFetch([page(['DEVT-1'], { isLast: true })]);

  await new JiraClient(CREDS).fetchIssues({ jql: 'project = DEVT', maxPages: 5 });

  assert.equal(calls[0].url.pathname, '/rest/api/3/search/jql');
  assert.equal(calls[0].url.searchParams.get('startAt'), null, 'startAt is gone from this endpoint');
  assert.equal(calls[0].url.searchParams.get('jql'), 'project = DEVT');
});

test('stops at maxPages instead of looping forever on a server that never sets isLast', async () => {
  // Every page claims there is another one.
  stubFetch([page(['DEVT-X'], { isLast: false, nextPageToken: 'always' })]);

  const issues = await new JiraClient(CREDS).fetchIssues({
    jql: 'x',
    maxPages: 3,
    pageSize: 1,
  });

  assert.equal(calls.length, 3);
  assert.equal(issues.length, 3);
});

test('treats isLast as terminal even when a token is present', async () => {
  stubFetch([page(['DEVT-1'], { isLast: true, nextPageToken: 'ignored' })]);

  const issues = await new JiraClient(CREDS).fetchIssues({ jql: 'x', maxPages: 5 });

  assert.equal(calls.length, 1);
  assert.equal(issues.length, 1);
});

test('sends basic auth built from email and token', async () => {
  stubFetch([{ body: { accountId: 'a1', displayName: 'Parker' } }]);

  await new JiraClient(CREDS).myself();

  const auth = (calls[0].init.headers as Record<string, string>)['Authorization'];
  const decoded = Buffer.from(auth.replace('Basic ', ''), 'base64').toString('utf8');
  assert.equal(decoded, 'me@example.com:token123');
});

test('401 becomes an actionable re-auth message', async () => {
  stubFetch([{ status: 401, body: { errorMessages: ['Unauthorized'] } }]);

  await assert.rejects(
    () => new JiraClient(CREDS).myself(),
    (err: unknown) => {
      assert.ok(err instanceof JiraError);
      assert.equal(err.status, 401);
      assert.match(err.message, /Sign In/);
      return true;
    },
  );
});

test('transition posts the id of the transition landing on the target status', async () => {
  stubFetch([
    {
      body: {
        transitions: [
          { id: '11', name: 'Start', to: { id: '3', name: 'In Progress' } },
          { id: '21', name: 'Finish', to: { id: '4', name: 'Done' } },
        ],
      },
    },
    { status: 204, body: {} },
  ]);

  await new JiraClient(CREDS).transitionTo('DEVT-1', 'To Do', 'Done');

  assert.equal(calls[1].init.method, 'POST');
  assert.deepEqual(JSON.parse(String(calls[1].init.body)), { transition: { id: '21' } });
});

test('an unreachable status throws instead of silently doing nothing', async () => {
  stubFetch([
    { body: { transitions: [{ id: '11', name: 'Start', to: { id: '3', name: 'In Progress' } }] } },
  ]);

  await assert.rejects(
    () => new JiraClient(CREDS).transitionTo('DEVT-1', 'To Do', 'Done'),
    (err: unknown) => {
      assert.ok(err instanceof NoTransitionError);
      assert.match(err.message, /no transition from "To Do" to "Done"/);
      assert.match(err.message, /In Progress/, 'names what is reachable instead');
      return true;
    },
  );
  assert.equal(calls.length, 1, 'must not POST when no transition matches');
});
