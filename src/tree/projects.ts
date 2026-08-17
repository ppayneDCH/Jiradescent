import * as vscode from 'vscode';
import { JiraIssue } from '../jira/types.js';
import { MappingStore } from '../store/mappings.js';
import { MessageNode, ProjectNode, TicketNode, TreeNode } from './nodes.js';
import { TICKET_MIME, TicketTreeProvider } from './provider.js';

/** This view's own drag payload, so tickets can also be dragged out of a project. */
export const PROJECT_TICKET_MIME = 'application/vnd.code.tree.jiradescentprojects';

/**
 * The Projects section: named groups of tickets, rendered from the same data the
 * board uses.
 *
 * Accepts `TICKET_MIME` as well as its own so a ticket can be dragged straight
 * from the board view into a project — cross-view drag works as long as the
 * receiving controller declares the source view's mime type.
 */
export class ProjectTreeProvider
  implements vscode.TreeDataProvider<TreeNode>, vscode.TreeDragAndDropController<TreeNode>
{
  readonly dropMimeTypes = [TICKET_MIME, PROJECT_TICKET_MIME];
  readonly dragMimeTypes = [TICKET_MIME, PROJECT_TICKET_MIME];

  private readonly _onDidChangeTreeData = new vscode.EventEmitter<TreeNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(
    private readonly board: TicketTreeProvider,
    private readonly store: MappingStore,
    private readonly output: vscode.OutputChannel,
  ) {
    // Render from whatever the board last loaded, rather than querying twice.
    board.onDidRefresh(() => this._onDidChangeTreeData.fire(undefined));
  }

  getTreeItem(node: TreeNode): vscode.TreeItem {
    return node.toTreeItem();
  }

  getChildren(node?: TreeNode): TreeNode[] {
    const projects = this.board.workspaceMappings.projects;

    if (!node) {
      return Object.entries(projects)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(
          ([name, keys]) =>
            new ProjectNode(
              name,
              keys,
              keys.map((k) => this.board.findIssue(k)).filter((i): i is JiraIssue => !!i),
            ),
        );
    }

    if (node.kind === 'project') {
      return node.ticketKeys.map((key) => {
        const issue = this.board.findIssue(key);
        return issue
          ? new TicketNode(issue, this.board.branchesForTicket(key), node.name)
          : // A project member outside the current JQL still checks out; show it
            // rather than dropping it silently from the project.
            new MessageNode(`project:${node.name}:missing:${key}`, key, 'not in current JQL');
      });
    }

    if (node.kind === 'ticket') {
      return this.board.branchNodesFor(node);
    }

    return [];
  }

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  // --- drag & drop -------------------------------------------------------

  handleDrag(source: readonly TreeNode[], data: vscode.DataTransfer): void {
    const keys = source
      .filter((n): n is TicketNode => n.kind === 'ticket')
      .map((n) => n.issue.key);
    if (keys.length) {
      // Publish under the board's mime too, so a ticket can be dragged out of a
      // project and onto a status group to transition it.
      data.set(PROJECT_TICKET_MIME, new vscode.DataTransferItem(keys));
      data.set(TICKET_MIME, new vscode.DataTransferItem(keys));
    }
  }

  async handleDrop(target: TreeNode | undefined, data: vscode.DataTransfer): Promise<void> {
    const item = data.get(TICKET_MIME) ?? data.get(PROJECT_TICKET_MIME);
    if (!item) {
      return;
    }
    const keys: string[] = Array.isArray(item.value) ? item.value : [];
    if (!keys.length) {
      return;
    }

    // Dropping on a ticket inside a project means "add to that project" too —
    // requiring a hit on the project row itself would be needlessly fiddly.
    const projectName =
      target?.kind === 'project'
        ? target.name
        : target?.kind === 'ticket'
          ? target.projectName
          : undefined;

    if (!projectName) {
      return;
    }

    await this.store.addToProject(projectName, keys);
    this.output.appendLine(`[project] ${projectName} += ${keys.join(', ')}`);
    await this.board.refreshLocal();
    void vscode.window.setStatusBarMessage(
      `Added ${keys.join(', ')} to ${projectName}`,
      2000,
    );
  }
}
