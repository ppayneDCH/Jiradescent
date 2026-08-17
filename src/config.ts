import * as vscode from 'vscode';

export const SECRET_TOKEN_KEY = 'jiradescent.apiToken';

export interface JiradescentConfig {
  baseUrl: string;
  email: string;
  jql: string;
  statusOrder: string[];
  statusIcons: Record<string, string>;
  requireActiveSprint: boolean;
  activeSprintJql: string;
  refreshInterval: number;
  maxPages: number;

  defaultStartBranch: string;
  startBranches: Record<string, string>;
  branchTemplate: string;
  maxSlugLength: number;
  repoScanDepth: number;
  extraRepoPaths: string[];
  blockOnUntracked: boolean;
  resetUnmappedRepos: boolean;
}

export function readConfig(): JiradescentConfig {
  const c = vscode.workspace.getConfiguration('jiradescent');
  return {
    baseUrl: (c.get<string>('baseUrl') ?? '').trim().replace(/\/+$/, ''),
    email: (c.get<string>('email') ?? '').trim(),
    jql: c.get<string>('jql') ?? '',
    statusOrder: c.get<string[]>('statusOrder') ?? [],
    statusIcons: c.get<Record<string, string>>('statusIcons') ?? {},
    requireActiveSprint: c.get<boolean>('requireActiveSprint') ?? true,
    activeSprintJql:
      c.get<string>('activeSprintJql') ?? 'assignee = currentUser() AND sprint in openSprints()',
    refreshInterval: c.get<number>('refreshInterval') ?? 300,
    maxPages: c.get<number>('maxPages') ?? 10,

    defaultStartBranch: (c.get<string>('defaultStartBranch') ?? 'develop').trim(),
    startBranches: c.get<Record<string, string>>('startBranches') ?? {},
    branchTemplate: c.get<string>('branchTemplate') ?? 'feat/{key-lower}-{summary-slug}',
    maxSlugLength: c.get<number>('maxSlugLength') ?? 40,
    repoScanDepth: c.get<number>('repoScanDepth') ?? 2,
    extraRepoPaths: c.get<string[]>('extraRepoPaths') ?? [],
    blockOnUntracked: c.get<boolean>('blockOnUntracked') ?? false,
    resetUnmappedRepos: c.get<boolean>('resetUnmappedRepos') ?? true,
  };
}

/** Configuration problems that must be fixed before any request can succeed. */
export function validateConfig(cfg: JiradescentConfig): string[] {
  const problems: string[] = [];
  if (!cfg.baseUrl) {
    problems.push('jiradescent.baseUrl is not set.');
  } else if (!/^https?:\/\//.test(cfg.baseUrl)) {
    problems.push('jiradescent.baseUrl must start with https://');
  }
  if (!cfg.email) {
    problems.push('jiradescent.email is not set.');
  }
  if (!cfg.jql.trim()) {
    problems.push('jiradescent.jql is empty.');
  }
  return problems;
}

/** Codicon for a status group. Matched case-insensitively so a casing drift in
 *  settings does not silently drop the icon. */
export function iconForStatus(
  icons: Record<string, string>,
  status: string,
): string | undefined {
  if (icons[status]) {
    return icons[status];
  }
  const key = Object.keys(icons).find((k) => k.toLowerCase() === status.toLowerCase());
  return key ? icons[key] : undefined;
}

/** Start branch for a repo: per-repo override, else the global default. */
export function startBranchFor(cfg: JiradescentConfig, repoKey: string, repoName: string): string {
  return (
    cfg.startBranches[repoKey] ?? cfg.startBranches[repoName] ?? cfg.defaultStartBranch
  );
}
