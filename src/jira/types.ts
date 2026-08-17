/** The subset of the Jira Cloud REST v3 shapes this extension actually reads. */

export interface JiraStatus {
  id: string;
  name: string;
  statusCategory?: { key: string; name: string };
}

export interface JiraIssue {
  id: string;
  key: string;
  summary: string;
  status: JiraStatus;
  issueType: string;
  priority?: string;
  updated?: string;
}

/** A transition is a directed edge in the workflow graph, not a status assignment. */
export interface JiraTransition {
  id: string;
  name: string;
  to: JiraStatus;
}

export interface JiraUser {
  accountId: string;
  displayName: string;
  emailAddress?: string;
}

/** Raw wire shape of an issue from `/search/jql`, before normalization. */
export interface RawIssue {
  id: string;
  key: string;
  fields: {
    summary?: string;
    status?: JiraStatus;
    issuetype?: { name: string };
    priority?: { name: string };
    updated?: string;
  };
}

/**
 * Response of `GET /rest/api/3/search/jql`.
 *
 * Note the absence of `total` and `startAt`. The predecessor endpoint
 * (`/rest/api/3/search`) had both and has been removed from Jira Cloud;
 * pagination is now purely token-based.
 */
export interface SearchResponse {
  issues?: RawIssue[];
  isLast?: boolean;
  nextPageToken?: string;
}

export function normalizeIssue(raw: RawIssue): JiraIssue {
  return {
    id: raw.id,
    key: raw.key,
    summary: raw.fields.summary ?? '(no summary)',
    status: raw.fields.status ?? { id: '', name: 'Unknown' },
    issueType: raw.fields.issuetype?.name ?? 'Task',
    priority: raw.fields.priority?.name,
    updated: raw.fields.updated,
  };
}
