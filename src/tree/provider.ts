import * as vscode from 'vscode';
import { JiraClient, JiraError, NoTransitionError } from '../jira/client.js';
import { JiraIssue } from '../jira/types.js';
import { iconForStatus, readConfig, validateConfig } from '../config.js';
import { MappingStore } from '../store/mappings.js';
import { WorkspaceMappings, emptyWorkspace } from '../store/model.js';
import { DiscoveredRepo, currentBranch } from '../git/repos.js';
import { filterRelevant, groupIssues, unconfiguredStatuses } from './grouping.js';
import { BranchNode, MessageNode, StatusGroupNode, TicketNode, TreeNode } from './nodes.js';

/** VS Code's convention for a tree's own drag payload: the view id, lowercased. */
export const TICKET_MIME = 'application/vnd.code.tree.jiradescenttickets';

export class TicketTreeProvider
  implements vscode.TreeDataProvider<TreeNode>, vscode.TreeDragAndDropController<TreeNode>
{
  readonly dropMimeTypes = [TICKET_MIME];
  readonly dragMimeTypes = [TICKET_MIME];

  private readonly _onDidChangeTreeData = new vscode.EventEmitter<TreeNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  /** Fires whenever issues, mappings, or repo state have been reloaded, so the
   *  projects view can re-render from the same data. */
  private readonly _onDidRefresh = new vscode.EventEmitter<void>();
  readonly onDidRefresh = this._onDidRefresh.event;

  private issues: JiraIssue[] = [];
  private mappings: WorkspaceMappings = emptyWorkspace();
  private repos: DiscoveredRepo[] = [];
  private inFlight: AbortController | undefined;
  private warnedStatuses = new Set<string>();

  /**
   * Whether the first Jira query has finished.
   *
   * Status groups must not be rendered before it has. The view is created well
   * before the fetch returns, and groups built from an empty issue list ask for
   * `Collapsed` — VS Code records that against their ids, and then keeps them
   * collapsed when the real data arrives and they ask for `Expanded`. Showing a
   * placeholder until data exists means each group is created exactly once, with
   * its true contents, so `collapsibleState` is honoured.
   */
  private phase: 'loading' | 'unconfigured' | 'ready' = 'loading';

  /** Ticket count per status as of the previous render. */
  private lastCounts = new Map<string, number>();

  /** Status groups that just gained their first tickets, awaiting an explicit
   *  expand from whoever owns the TreeView. */
  private pendingExpansion: StatusGroupNode[] = [];

  constructor(
    private readonly getClient: () => Promise<JiraClient | undefined>,
    private readonly store: MappingStore,
    private readonly getRepos: () => DiscoveredRepo[],
    private readonly output: vscode.OutputChannel,
  ) {}

  getTreeItem(node: TreeNode): vscode.TreeItem {
    return node.toTreeItem();
  }

  getChildren(node?: TreeNode): TreeNode[] {
    if (!node) {
      if (this.phase === 'unconfigured') {
        // Empty root lets the view's welcome content (Sign In) show through.
        return [];
      }
      if (this.phase === 'loading') {
        return [new MessageNode('loading', 'Loading tickets…')];
      }

      return this.computeGroups();
    }

    switch (node.kind) {
      case 'status':
        return node.issues.map((i) => new TicketNode(i, this.branchesFor(i.key)));

      case 'ticket':
        return this.branchNodesFor(node);

      default:
        return [];
    }
  }

  private computeGroups(): StatusGroupNode[] {
    const { statusOrder, statusIcons } = readConfig();
    return groupIssues(this.issues, statusOrder).map(
      (g) => new StatusGroupNode(g.status, g.issues, iconForStatus(statusIcons, g.status)),
    );
  }

  /**
   * Record which groups went from empty to populated.
   *
   * `collapsibleState` is only a hint: VS Code remembers a node's expansion
   * against its id and replays that over anything the provider asks for. So a
   * group that gains its first ticket has to be expanded explicitly, via
   * `TreeView.reveal`, rather than by asking again.
   */
  private notePopulatedGroups(groups: StatusGroupNode[]): void {
    for (const group of groups) {
      const before = this.lastCounts.get(group.status);
      if (group.issues.length > 0 && (before === undefined || before === 0)) {
        this.pendingExpansion.push(group);
      }
      this.lastCounts.set(group.status, group.issues.length);
    }
  }

  /** Hand over groups needing expansion, clearing the queue. */
  takePendingExpansion(): StatusGroupNode[] {
    const pending = this.pendingExpansion;
    this.pendingExpansion = [];
    return pending;
  }

  /** Repo→branch rows beneath a ticket. Shared with the projects view. */
  branchNodesFor(node: TicketNode): TreeNode[] {
    return Object.entries(node.branches)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([repoKey, branch]) =>
          new BranchNode(node.issue.key, repoKey, branch, this.isCheckedOut(repoKey, branch)),
      );
  }

  /** Read models the projects view needs; it renders from the same data. */
  get workspaceMappings(): WorkspaceMappings {
    return this.mappings;
  }

  branchesForTicket(ticketKey: string): Record<string, string> {
    return this.branchesFor(ticketKey);
  }

  getParent(node: TreeNode): TreeNode | undefined {
    // Required by reveal(). Status groups are roots, so undefined is correct
    // for them; nothing else is ever revealed.
    void node;
    return undefined;
  }

  private branchesFor(ticketKey: string): Record<string, string> {
    return this.mappings.tickets[ticketKey.toUpperCase()] ?? {};
  }

  private isCheckedOut(repoKey: string, branch: string): boolean {
    const repo = this.repos.find((r) => r.key === repoKey);
    return !!repo && currentBranch(repo.repository) === branch;
  }

  findIssue(key: string): JiraIssue | undefined {
    return this.issues.find((i) => i.key.toUpperCase() === key.toUpperCase());
  }

  /** Reload mappings and repo state without re-querying Jira. */
  async refreshLocal(): Promise<void> {
    this.mappings = await this.store.readWorkspace();
    this.repos = this.getRepos();
    this._onDidChangeTreeData.fire(undefined);
    this._onDidRefresh.fire();
  }

  async refresh(): Promise<void> {
    this.mappings = await this.store.readWorkspace();
    this.repos = this.getRepos();

    const cfg = readConfig();
    const problems = validateConfig(cfg);
    if (problems.length) {
      this.issues = [];
      this.phase = 'unconfigured';
      this._onDidChangeTreeData.fire(undefined);
      return;
    }

    const client = await this.getClient();
    if (!client) {
      this.issues = [];
      this.phase = 'unconfigured';
      this._onDidChangeTreeData.fire(undefined);
      return;
    }

    // A refresh triggered while another is in flight supersedes it.
    this.inFlight?.abort();
    const controller = new AbortController();
    this.inFlight = controller;

    try {
      const issues = await client.fetchIssues({
        jql: cfg.jql,
        maxPages: cfg.maxPages,
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        return;
      }
      this.issues = cfg.requireActiveSprint
        ? await this.applySprintFilter(client, issues, cfg, controller.signal)
        : issues;
      // Computed here, not in getChildren: getChildren is called lazily by VS
      // Code, well after onDidRefresh has fired and the queue been read.
      this.notePopulatedGroups(this.computeGroups());
      this.warnAboutStrayStatuses(this.issues, cfg.statusOrder);
    } catch (err) {
      if (controller.signal.aborted) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.output.appendLine(`[refresh] ${message}`);
      void vscode.window.showErrorMessage(`Jiradescent: ${message}`);
    } finally {
      if (this.inFlight === controller) {
        this.inFlight = undefined;
      }
      // Ready even if the query failed: the error is surfaced separately, and
      // staying on the placeholder forever would be worse than empty groups.
      this.phase = 'ready';
      this._onDidChangeTreeData.fire(undefined);
      this._onDidRefresh.fire();
    }
  }

  /**
   * Hide tickets that are assigned to you but neither in an active sprint nor
   * tracked locally.
   *
   * If the sprint query fails — a project with no board, or an instance without
   * the Sprint field — everything is shown. Showing too much is a far better
   * failure than silently hiding real work.
   */
  private async applySprintFilter(
    client: JiraClient,
    issues: JiraIssue[],
    cfg: ReturnType<typeof readConfig>,
    signal: AbortSignal,
  ): Promise<JiraIssue[]> {
    let openSprintKeys: Set<string>;
    try {
      openSprintKeys = await client.fetchIssueKeys(cfg.activeSprintJql, {
        maxPages: cfg.maxPages,
        signal,
      });
    } catch (err) {
      this.output.appendLine(
        `[sprint] active-sprint query failed, showing all assigned tickets: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
      return issues;
    }

    // An empty result is indistinguishable from "between sprints" or "this
    // project has no board". Filtering on it would blank the whole board, so
    // treat it the same as a failed query.
    if (openSprintKeys.size === 0) {
      this.output.appendLine(
        '[sprint] active-sprint query returned nothing; showing all assigned tickets',
      );
      return issues;
    }

    const mappedKeys = new Set(Object.keys(this.mappings.tickets).map((k) => k.toUpperCase()));
    const projectKeys = new Set(
      Object.values(this.mappings.projects).flat().map((k) => k.toUpperCase()),
    );

    const kept = filterRelevant(issues, { openSprintKeys, mappedKeys, projectKeys });

    const hidden = issues.filter((i) => !kept.includes(i));
    for (const issue of hidden) {
      this.output.appendLine(
        `[sprint] hiding ${issue.key} — not in an active sprint, no branches, no project`,
      );
    }
    return kept;
  }

  /** A status Jira knows about but settings don't means tickets land in a stray
   *  group. Surface it once per status rather than silently. */
  private warnAboutStrayStatuses(issues: JiraIssue[], statusOrder: string[]): void {
    for (const status of unconfiguredStatuses(issues, statusOrder)) {
      if (this.warnedStatuses.has(status)) {
        continue;
      }
      this.warnedStatuses.add(status);
      this.output.appendLine(
        `[config] Status "${status}" is not in jiradescent.statusOrder; ` +
          `its tickets appear in a group at the end of the tree.`,
      );
    }
  }

  // --- drag & drop -------------------------------------------------------

  handleDrag(source: readonly TreeNode[], data: vscode.DataTransfer): void {
    const keys = source
      .filter((n): n is TicketNode => n.kind === 'ticket')
      .map((n) => n.issue.key);
    if (keys.length) {
      data.set(TICKET_MIME, new vscode.DataTransferItem(keys));
    }
  }

  async handleDrop(target: TreeNode | undefined, data: vscode.DataTransfer): Promise<void> {
    const item = data.get(TICKET_MIME);
    if (!target || !item) {
      return;
    }
    const keys: string[] = Array.isArray(item.value) ? item.value : [];
    if (!keys.length) {
      return;
    }

    if (target.kind === 'project') {
      await this.store.addToProject(target.name, keys);
      await this.refreshLocal();
      void vscode.window.setStatusBarMessage(
        `Added ${keys.join(', ')} to ${target.name}`,
        2000,
      );
      return;
    }

    if (target.kind === 'status') {
      await this.transitionMany(keys, target.status);
    }
  }

  private async transitionMany(keys: string[], targetStatus: string): Promise<void> {
    const client = await this.getClient();
    if (!client) {
      void vscode.window.showErrorMessage('Jiradescent: not signed in.');
      return;
    }

    for (const key of keys) {
      const issue = this.findIssue(key);
      if (!issue || issue.status.name === targetStatus) {
        continue;
      }

      // Move it locally first so the drag feels immediate, but remember the old
      // status: if Jira rejects the transition we must put it back. Leaving it in
      // the new column would be a lie about server state.
      const previous = issue.status;
      issue.status = { ...issue.status, name: targetStatus };
      this._onDidChangeTreeData.fire(undefined);

      try {
        await client.transitionTo(key, previous.name, targetStatus);
        this.output.appendLine(`[transition] ${key}: ${previous.name} -> ${targetStatus}`);
      } catch (err) {
        issue.status = previous;
        this._onDidChangeTreeData.fire(undefined);

        const message =
          err instanceof NoTransitionError || err instanceof JiraError
            ? err.message
            : `Could not move ${key}: ${err instanceof Error ? err.message : String(err)}`;
        this.output.appendLine(`[transition] ${message}`);
        void vscode.window.showWarningMessage(`Jiradescent: ${message}`);
      }
    }

    // Re-sync so the tree reflects Jira's actual resulting status, which may
    // differ from the requested one if the workflow has post-functions.
    await this.refresh();
  }
}
