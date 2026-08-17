import { JiraIssue } from '../jira/types.js';

export interface StatusGroup {
  status: string;
  issues: JiraIssue[];
}

/**
 * Group issues into ordered status buckets.
 *
 * Statuses listed in `statusOrder` always appear, even when empty, because an
 * unrendered group cannot be a drop target. Any status Jira returned that is
 * absent from the configured list is appended, so a renamed workflow status
 * surfaces as a stray group rather than making its tickets vanish.
 */
export function groupIssues(issues: JiraIssue[], statusOrder: string[]): StatusGroup[] {
  const byStatus = new Map<string, JiraIssue[]>();
  for (const issue of issues) {
    const name = issue.status.name;
    const existing = byStatus.get(name);
    if (existing) {
      existing.push(issue);
    } else {
      byStatus.set(name, [issue]);
    }
  }

  const groups: StatusGroup[] = [];
  const claimed = new Set<string>();

  for (const status of statusOrder) {
    // Match case-insensitively so a casing drift in settings doesn't split a group,
    // but display the configured spelling.
    const key = [...byStatus.keys()].find(
      (k) => k.toLowerCase() === status.toLowerCase(),
    );
    groups.push({ status, issues: key ? byStatus.get(key)! : [] });
    if (key) {
      claimed.add(key);
    }
  }

  for (const [status, list] of byStatus) {
    if (!claimed.has(status)) {
      groups.push({ status, issues: list });
    }
  }

  return groups;
}

export interface RelevanceFilter {
  /** Keys returned by the active-sprint query. */
  openSprintKeys: Set<string>;
  /** Tickets with at least one mapped branch. */
  mappedKeys: Set<string>;
  /** Tickets belonging to a project. */
  projectKeys: Set<string>;
}

/**
 * Drop tickets that are assigned to you but not actually in play.
 *
 * A ticket pulled out of a sprint stays assigned and stays out of the Done
 * status category, so JQL alone keeps returning it. Anything you have committed
 * to locally — a branch, or membership of a project — counts as in play
 * regardless of sprint, since that is deliberate action on your part.
 */
export function filterRelevant(issues: JiraIssue[], filter: RelevanceFilter): JiraIssue[] {
  return issues.filter((issue) => {
    const key = issue.key.toUpperCase();
    return (
      filter.openSprintKeys.has(key) ||
      filter.mappedKeys.has(key) ||
      filter.projectKeys.has(key)
    );
  });
}

/** Statuses seen in the API but missing from settings — worth warning about. */
export function unconfiguredStatuses(issues: JiraIssue[], statusOrder: string[]): string[] {
  const configured = new Set(statusOrder.map((s) => s.toLowerCase()));
  const seen = new Set<string>();
  for (const issue of issues) {
    if (!configured.has(issue.status.name.toLowerCase())) {
      seen.add(issue.status.name);
    }
  }
  return [...seen];
}
