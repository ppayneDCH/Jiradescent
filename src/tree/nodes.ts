import * as vscode from 'vscode';
import { JiraIssue } from '../jira/types.js';
import { TicketBranches } from '../store/model.js';

export type TreeNode =
  | StatusGroupNode
  | TicketNode
  | ProjectsRootNode
  | ProjectNode
  | BranchNode
  | MessageNode;

export class StatusGroupNode {
  readonly kind = 'status' as const;
  constructor(
    readonly status: string,
    readonly issues: JiraIssue[],
    /** Codicon name from `jiradescent.statusIcons`; undefined leaves it bare. */
    readonly icon?: string,
  ) {}

  toTreeItem(): vscode.TreeItem {
    const item = new vscode.TreeItem(
      this.status,
      // Empty groups still render, so they remain valid drop targets — otherwise
      // the last ticket in a column could never be dragged out of it.
      this.issues.length > 0
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.Collapsed,
    );
    item.description = String(this.issues.length);
    item.contextValue = 'statusGroup';
    item.id = `status:${this.status}`;
    if (this.icon) {
      item.iconPath = new vscode.ThemeIcon(this.icon);
    }
    return item;
  }
}

export class TicketNode {
  readonly kind = 'ticket' as const;
  constructor(
    readonly issue: JiraIssue,
    readonly branches: TicketBranches = {},
    /** Set when nested under a project, to keep tree item ids unique. */
    readonly projectName?: string,
  ) {}

  get branchCount(): number {
    return Object.keys(this.branches).length;
  }

  toTreeItem(): vscode.TreeItem {
    const item = new vscode.TreeItem(
      this.issue.key,
      this.branchCount > 0
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    item.description = this.issue.summary;
    item.tooltip = new vscode.MarkdownString(
      [
        `**${this.issue.key}** — ${this.issue.summary}`,
        '',
        `- Status: ${this.issue.status.name}`,
        `- Type: ${this.issue.issueType}`,
        ...(this.issue.priority ? [`- Priority: ${this.issue.priority}`] : []),
        ...(this.issue.updated
          ? [`- Updated: ${new Date(this.issue.updated).toLocaleString()}`]
          : []),
        ...(this.branchCount
          ? [
              '',
              '**Branches**',
              ...Object.entries(this.branches).map(([repo, branch]) => `- \`${repo}\`: ${branch}`),
            ]
          : ['', '_No branches mapped_']),
      ].join('\n'),
    );
    item.contextValue = this.projectName ? 'ticketInProject' : 'ticket';
    item.id = this.projectName
      ? `project:${this.projectName}:ticket:${this.issue.key}`
      : `ticket:${this.issue.key}`;
    item.iconPath = new vscode.ThemeIcon(iconForType(this.issue.issueType));
    item.command = {
      command: 'jiradescent.openInBrowser',
      title: 'Open in Browser',
      arguments: [this],
    };
    return item;
  }
}

/** A repo→branch pair shown beneath its ticket. */
export class BranchNode {
  readonly kind = 'branch' as const;
  constructor(
    readonly ticketKey: string,
    readonly repoKey: string,
    readonly branch: string,
    readonly isCurrent: boolean,
  ) {}

  toTreeItem(): vscode.TreeItem {
    const item = new vscode.TreeItem(this.repoKey, vscode.TreeItemCollapsibleState.None);
    item.description = this.branch;
    item.tooltip = `${this.repoKey}: ${this.branch}${this.isCurrent ? ' (currently checked out)' : ''}`;
    item.contextValue = 'branch';
    item.id = `branch:${this.ticketKey}:${this.repoKey}`;
    item.iconPath = new vscode.ThemeIcon(
      this.isCurrent ? 'check' : 'git-branch',
      this.isCurrent ? new vscode.ThemeColor('charts.green') : undefined,
    );
    item.command = {
      command: 'jiradescent.openBranchOnRemote',
      title: 'Open Branch on GitHub',
      arguments: [this],
    };
    return item;
  }
}

export class ProjectsRootNode {
  readonly kind = 'projectsRoot' as const;
  constructor(readonly count: number) {}

  toTreeItem(): vscode.TreeItem {
    const item = new vscode.TreeItem(
      'Projects',
      this.count > 0
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    item.description = this.count ? String(this.count) : 'none yet';
    item.contextValue = 'projectsRoot';
    item.id = 'projectsRoot';
    item.iconPath = new vscode.ThemeIcon('folder-library');
    return item;
  }
}

export class ProjectNode {
  readonly kind = 'project' as const;
  constructor(
    readonly name: string,
    readonly ticketKeys: string[],
    readonly issues: JiraIssue[],
  ) {}

  toTreeItem(): vscode.TreeItem {
    // Expanded by default: a project exists to be seen at a glance.
    const item = new vscode.TreeItem(this.name, vscode.TreeItemCollapsibleState.Expanded);
    item.description = `${this.ticketKeys.length} ticket${this.ticketKeys.length === 1 ? '' : 's'}`;
    item.contextValue = 'project';
    item.id = `project:${this.name}`;
    item.iconPath = new vscode.ThemeIcon('layers');
    const unknown = this.ticketKeys.length - this.issues.length;
    item.tooltip = unknown
      ? `${this.name}\n${unknown} ticket(s) not returned by the current JQL — they still check out.`
      : this.name;
    return item;
  }
}

/** Placeholder row, e.g. a project member the current JQL did not return. */
export class MessageNode {
  readonly kind = 'message' as const;
  constructor(
    readonly id: string,
    readonly label: string,
    readonly description?: string,
  ) {}

  toTreeItem(): vscode.TreeItem {
    const item = new vscode.TreeItem(this.label, vscode.TreeItemCollapsibleState.None);
    item.description = this.description;
    item.contextValue = 'message';
    item.id = this.id;
    item.iconPath = new vscode.ThemeIcon('circle-outline');
    return item;
  }
}

function iconForType(type: string): string {
  switch (type.toLowerCase()) {
    case 'bug':
      return 'bug';
    case 'story':
      return 'book';
    case 'epic':
      return 'rocket';
    case 'sub-task':
    case 'subtask':
      return 'list-tree';
    default:
      return 'issues';
  }
}
