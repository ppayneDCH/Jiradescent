import {
  JiraIssue,
  JiraTransition,
  JiraUser,
  RawIssue,
  SearchResponse,
  normalizeIssue,
} from './types.js';

/** Fields requested from Jira. Deliberately excludes `description`, which comes
 *  back as an Atlassian Document Format tree and would need a parser to render. */
const ISSUE_FIELDS = 'summary,status,issuetype,priority,updated,assignee';

const PAGE_SIZE = 100;

export interface JiraCredentials {
  baseUrl: string;
  email: string;
  apiToken: string;
}

/** An HTTP failure carrying enough context to produce an actionable message. */
export class JiraError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly detail?: string,
  ) {
    super(message);
    this.name = 'JiraError';
  }
}

/** Thrown when a requested status is unreachable from the issue's current one. */
export class NoTransitionError extends Error {
  constructor(
    readonly key: string,
    readonly from: string,
    readonly to: string,
    readonly available: string[],
  ) {
    const options = available.length
      ? `Available from here: ${available.join(', ')}.`
      : 'No transitions are available from here at all.';
    super(
      `Jira's workflow has no transition from "${from}" to "${to}" for ${key}. ${options}`,
    );
    this.name = 'NoTransitionError';
  }
}

export interface FetchIssuesOptions {
  jql: string;
  maxPages: number;
  /** Overridable so tests can exercise the pagination loop without 100+ issues. */
  pageSize?: number;
  signal?: AbortSignal;
}

export class JiraClient {
  constructor(private readonly creds: JiraCredentials) {}

  private get authHeader(): string {
    const raw = `${this.creds.email}:${this.creds.apiToken}`;
    return `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`;
  }

  private url(path: string, params?: Record<string, string | undefined>): string {
    const base = this.creds.baseUrl.replace(/\/+$/, '');
    const u = new URL(`${base}/rest/api/3${path}`);
    for (const [k, v] of Object.entries(params ?? {})) {
      if (v !== undefined) {
        u.searchParams.set(k, v);
      }
    }
    return u.toString();
  }

  private async request(
    path: string,
    init: RequestInit & { params?: Record<string, string | undefined> } = {},
  ): Promise<Response> {
    const { params, ...rest } = init;
    const res = await fetch(this.url(path, params), {
      ...rest,
      headers: {
        Authorization: this.authHeader,
        Accept: 'application/json',
        ...(rest.body ? { 'Content-Type': 'application/json' } : {}),
        ...(rest.headers ?? {}),
      },
    });

    if (!res.ok) {
      throw await this.toError(res);
    }
    return res;
  }

  /** Turn an HTTP failure into a message that says what to actually do about it. */
  private async toError(res: Response): Promise<JiraError> {
    let detail = '';
    try {
      const text = await res.text();
      try {
        const body = JSON.parse(text);
        const messages = [
          ...(body.errorMessages ?? []),
          ...Object.values(body.errors ?? {}),
        ];
        detail = messages.join('; ') || text.slice(0, 300);
      } catch {
        detail = text.slice(0, 300);
      }
    } catch {
      /* body already consumed or unreadable; the status alone will have to do */
    }

    switch (res.status) {
      case 401:
        return new JiraError(
          'Jira rejected your credentials. Run "Jiradescent: Sign In" to enter a new API token.',
          401,
          detail,
        );
      case 403:
        return new JiraError(
          `Your account is authenticated but not permitted to do this.${detail ? ` Jira said: ${detail}` : ''}`,
          403,
          detail,
        );
      case 404:
        return new JiraError(
          `Not found. Check that jiradescent.baseUrl points at your Jira site.${detail ? ` Jira said: ${detail}` : ''}`,
          404,
          detail,
        );
      case 429:
        return new JiraError('Jira is rate limiting this client. Try again shortly.', 429, detail);
      default:
        return new JiraError(
          `Jira returned ${res.status} ${res.statusText}.${detail ? ` ${detail}` : ''}`,
          res.status,
          detail,
        );
    }
  }

  /** Verify credentials and return who Jira thinks you are. */
  async myself(): Promise<JiraUser> {
    const res = await this.request('/myself');
    return (await res.json()) as JiraUser;
  }

  /**
   * Fetch every issue matching `jql`, following `nextPageToken` until `isLast`.
   *
   * `startAt` does not exist on this endpoint and neither does `total`, so the
   * loop cannot be bounded by a count up front — hence the explicit page cap.
   */
  async fetchIssues(opts: FetchIssuesOptions): Promise<JiraIssue[]> {
    const issues: JiraIssue[] = [];
    let nextPageToken: string | undefined;
    let pages = 0;

    do {
      const res = await this.request('/search/jql', {
        signal: opts.signal,
        params: {
          jql: opts.jql,
          fields: ISSUE_FIELDS,
          maxResults: String(opts.pageSize ?? PAGE_SIZE),
          nextPageToken,
        },
      });
      const body = (await res.json()) as SearchResponse;

      for (const raw of body.issues ?? []) {
        issues.push(normalizeIssue(raw as RawIssue));
      }

      nextPageToken = body.isLast ? undefined : body.nextPageToken;
      pages++;

      // A token that repeats or a server that never sets isLast would otherwise spin.
      if (pages >= opts.maxPages && nextPageToken) {
        console.warn(
          `[jiradescent] Stopped after ${pages} pages (${issues.length} issues). ` +
            `Raise jiradescent.maxPages or narrow the JQL if results are missing.`,
        );
        break;
      }
    } while (nextPageToken);

    return issues;
  }

  /**
   * Fetch just the keys matching a JQL query.
   *
   * Used for the active-sprint set, where only membership matters. `fields` is
   * narrowed to one cheap field because it cannot be omitted, and the key comes
   * back at the top level regardless.
   */
  async fetchIssueKeys(jql: string, opts: { maxPages: number; signal?: AbortSignal }): Promise<Set<string>> {
    const keys = new Set<string>();
    let nextPageToken: string | undefined;
    let pages = 0;

    do {
      const res = await this.request('/search/jql', {
        signal: opts.signal,
        params: {
          jql,
          fields: 'status',
          maxResults: String(PAGE_SIZE),
          nextPageToken,
        },
      });
      const body = (await res.json()) as SearchResponse;

      for (const raw of body.issues ?? []) {
        keys.add(raw.key.toUpperCase());
      }

      nextPageToken = body.isLast ? undefined : body.nextPageToken;
      pages++;
      if (pages >= opts.maxPages && nextPageToken) {
        break;
      }
    } while (nextPageToken);

    return keys;
  }

  async getTransitions(key: string): Promise<JiraTransition[]> {
    const res = await this.request(`/issue/${encodeURIComponent(key)}/transitions`);
    const body = (await res.json()) as { transitions?: JiraTransition[] };
    return body.transitions ?? [];
  }

  /**
   * Move an issue to `targetStatus`.
   *
   * Status is not a writable field in Jira: you must find a workflow transition
   * whose destination is the status you want and post its id. If the workflow
   * has no such edge, this throws rather than silently doing nothing.
   */
  async transitionTo(key: string, fromStatus: string, targetStatus: string): Promise<void> {
    const transitions = await this.getTransitions(key);
    const match = transitions.find(
      (t) => t.to?.name?.toLowerCase() === targetStatus.toLowerCase(),
    );

    if (!match) {
      throw new NoTransitionError(
        key,
        fromStatus,
        targetStatus,
        transitions.map((t) => t.to?.name).filter((n): n is string => !!n),
      );
    }

    await this.request(`/issue/${encodeURIComponent(key)}/transitions`, {
      method: 'POST',
      body: JSON.stringify({ transition: { id: match.id } }),
    });
  }

  browseUrl(key: string): string {
    return `${this.creds.baseUrl.replace(/\/+$/, '')}/browse/${encodeURIComponent(key)}`;
  }
}
