import * as vscode from 'vscode';
import { JiraClient } from './jira/client.js';
import { SECRET_TOKEN_KEY, readConfig, validateConfig } from './config.js';
import { TicketTreeProvider } from './tree/provider.js';
import { BranchNode, ProjectNode, TicketNode, TreeNode } from './tree/nodes.js';
import { MappingStore } from './store/mappings.js';
import {
  DiscoveredRepo,
  GitUnavailableError,
  currentBranch,
  discoverRepos,
  getGitApi,
} from './git/repos.js';
import { ProjectTreeProvider } from './tree/projects.js';
import { createBranchesForTicket } from './commands/createBranches.js';
import { checkoutTickets, resetRepos } from './commands/checkout.js';
import { checkStartBranches, setStartBranch } from './commands/startBranch.js';
import { openBranchOnRemote, openPullRequest } from './commands/openRemote.js';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = vscode.window.createOutputChannel('Jiradescent');
  context.subscriptions.push(output);

  const store = new MappingStore(context, output);

  // --- repo discovery cache ------------------------------------------------

  let repos: DiscoveredRepo[] = [];
  let repoError: string | undefined;

  const rediscover = async (): Promise<DiscoveredRepo[]> => {
    const cfg = readConfig();
    try {
      const api = await getGitApi();
      repos = await discoverRepos(api, {
        scanDepth: cfg.repoScanDepth,
        extraPaths: cfg.extraRepoPaths,
      });
      repoError = undefined;
      output.appendLine(
        `[repos] discovered ${repos.length}: ${repos.map((r) => r.key).join(', ') || '(none)'}`,
      );
    } catch (err) {
      repos = [];
      repoError = err instanceof Error ? err.message : String(err);
      output.appendLine(`[repos] ${repoError}`);
      if (err instanceof GitUnavailableError) {
        void vscode.window.showErrorMessage(`Jiradescent: ${repoError}`);
      }
    }
    return repos;
  };

  const requireRepos = async (): Promise<DiscoveredRepo[]> => {
    if (!repos.length) {
      await rediscover();
    }
    if (!repos.length && repoError) {
      void vscode.window.showErrorMessage(`Jiradescent: ${repoError}`);
    }
    return repos;
  };

  // --- jira client ---------------------------------------------------------

  const getClient = async (): Promise<JiraClient | undefined> => {
    const cfg = readConfig();
    if (validateConfig(cfg).length) {
      return undefined;
    }
    const apiToken = await context.secrets.get(SECRET_TOKEN_KEY);
    if (!apiToken) {
      return undefined;
    }
    return new JiraClient({ baseUrl: cfg.baseUrl, email: cfg.email, apiToken });
  };

  // --- tree ----------------------------------------------------------------

  const provider = new TicketTreeProvider(getClient, store, () => repos, output);
  const view = vscode.window.createTreeView<TreeNode>('jiradescentTickets', {
    treeDataProvider: provider,
    dragAndDropController: provider,
    canSelectMany: true,
    showCollapseAll: true,
  });
  context.subscriptions.push(view);

  const projectProvider = new ProjectTreeProvider(provider, store, output);
  const projectView = vscode.window.createTreeView<TreeNode>('jiradescentProjects', {
    treeDataProvider: projectProvider,
    dragAndDropController: projectProvider,
    canSelectMany: true,
    showCollapseAll: true,
  });
  context.subscriptions.push(projectView);

  /** Selection can come from either view, so look in both. */
  const anySelection = (): readonly TreeNode[] => [...view.selection, ...projectView.selection];

  // Expand status groups that just gained their first tickets. VS Code replays a
  // node's remembered expansion over whatever collapsibleState the provider
  // returns, so newly populated groups have to be opened explicitly.
  context.subscriptions.push(
    provider.onDidRefresh(() => {
      for (const group of provider.takePendingExpansion()) {
        void view.reveal(group, { expand: true, select: false, focus: false }).then(
          undefined,
          // reveal rejects if the view is hidden or the node has gone; neither
          // is worth surfacing to the user.
          (err: unknown) =>
            output.appendLine(
              `[tree] could not expand "${group.status}": ${err instanceof Error ? err.message : String(err)}`,
            ),
        );
      }
    }),
  );

  // --- auth ----------------------------------------------------------------

  const testConnection = async (): Promise<void> => {
    const cfg = readConfig();
    const problems = validateConfig(cfg);
    if (problems.length) {
      void vscode.window.showErrorMessage(`Jiradescent: ${problems.join(' ')}`);
      return;
    }
    const client = await getClient();
    if (!client) {
      void vscode.window.showWarningMessage(
        'Jiradescent: no API token stored. Run "Jiradescent: Sign In".',
      );
      return;
    }

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Jiradescent: contacting Jira…' },
      async () => {
        try {
          const me = await client.myself();
          output.appendLine(`[auth] connected as ${me.displayName} (${me.accountId})`);
          void vscode.window.showInformationMessage(
            `Jiradescent: connected to ${cfg.baseUrl} as ${me.displayName}.`,
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          output.appendLine(`[auth] ${message}`);
          void vscode.window.showErrorMessage(`Jiradescent: ${message}`);
        }
      },
    );
  };

  const signIn = async (): Promise<void> => {
    const cfg = readConfig();
    if (!cfg.email) {
      const email = await vscode.window.showInputBox({
        title: 'Jiradescent: Atlassian account email',
        prompt: 'The email address of your Atlassian account',
        ignoreFocusOut: true,
        validateInput: (v) =>
          v.includes('@') ? undefined : 'That does not look like an email address',
      });
      if (!email) {
        return;
      }
      await vscode.workspace
        .getConfiguration('jiradescent')
        .update('email', email.trim(), vscode.ConfigurationTarget.Global);
    }

    const token = await vscode.window.showInputBox({
      title: 'Jiradescent: Jira API token',
      prompt: 'Create one at id.atlassian.com → Security → API tokens',
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim() ? undefined : 'Token cannot be empty'),
    });
    if (!token) {
      return;
    }

    await context.secrets.store(SECRET_TOKEN_KEY, token.trim());
    await testConnection();
    await provider.refresh();
  };

  const signOut = async (): Promise<void> => {
    await context.secrets.delete(SECRET_TOKEN_KEY);
    await provider.refresh();
    void vscode.window.showInformationMessage('Jiradescent: signed out.');
  };

  // --- helpers -------------------------------------------------------------

  /** Commands fire from a context menu (node argument) or the palette (selection). */
  const resolveTicket = (node?: TreeNode): TicketNode | undefined => {
    if (node && node.kind === 'ticket') {
      return node;
    }
    return anySelection().find((n): n is TicketNode => n.kind === 'ticket');
  };

  const pickTicketKey = async (node?: TreeNode): Promise<TicketNode | undefined> => {
    const found = resolveTicket(node);
    if (found) {
      return found;
    }
    void vscode.window.showWarningMessage('Jiradescent: select a ticket first.');
    return undefined;
  };

  /** Resolve a branch row to the repo it lives in. */
  const resolveBranch = (
    node?: TreeNode,
  ): { repo: DiscoveredRepo; branch: string } | undefined => {
    const branchNode =
      node?.kind === 'branch'
        ? node
        : anySelection().find((n): n is BranchNode => n.kind === 'branch');
    if (!branchNode) {
      void vscode.window.showWarningMessage('Jiradescent: select a branch row first.');
      return undefined;
    }
    const repo = repos.find((r) => r.key === branchNode.repoKey);
    if (!repo) {
      void vscode.window.showWarningMessage(
        `Jiradescent: repository "${branchNode.repoKey}" was not found on disk.`,
      );
      return undefined;
    }
    return { repo, branch: branchNode.branch };
  };

  // --- ticket actions ------------------------------------------------------

  const openInBrowser = async (node?: TreeNode): Promise<void> => {
    const ticket = resolveTicket(node);
    if (!ticket) {
      return;
    }
    const cfg = readConfig();
    await vscode.env.openExternal(
      vscode.Uri.parse(`${cfg.baseUrl}/browse/${ticket.issue.key}`),
    );
  };

  const copyKey = async (node?: TreeNode): Promise<void> => {
    const ticket = resolveTicket(node);
    if (!ticket) {
      return;
    }
    await vscode.env.clipboard.writeText(ticket.issue.key);
    void vscode.window.setStatusBarMessage(`Copied ${ticket.issue.key}`, 2000);
  };

  const copyKeyAndSummary = async (node?: TreeNode): Promise<void> => {
    const ticket = resolveTicket(node);
    if (!ticket) {
      return;
    }
    const text = `${ticket.issue.key} ${ticket.issue.summary}`;
    await vscode.env.clipboard.writeText(text);
    void vscode.window.setStatusBarMessage(`Copied ${text}`, 2000);
  };

  // --- branch actions ------------------------------------------------------

  const createBranches = async (node?: TreeNode): Promise<void> => {
    const ticket = await pickTicketKey(node);
    if (!ticket) {
      return;
    }
    const available = await requireRepos();
    if (!available.length) {
      return;
    }
    await createBranchesForTicket(ticket.issue, available, readConfig(), store, output);
    await provider.refreshLocal();
  };

  const checkoutTicket = async (node?: TreeNode): Promise<void> => {
    const ticket = await pickTicketKey(node);
    if (!ticket) {
      return;
    }
    const available = await requireRepos();
    if (!available.length) {
      return;
    }
    await checkoutTickets(
      ticket.issue.key,
      [ticket.issue.key],
      available,
      readConfig(),
      store,
      output,
    );
    await provider.refreshLocal();
  };

  const linkBranch = async (node?: TreeNode): Promise<void> => {
    const ticket = await pickTicketKey(node);
    if (!ticket) {
      return;
    }
    const available = await requireRepos();
    if (!available.length) {
      return;
    }

    const repoPick = await vscode.window.showQuickPick(
      available.map((repo) => ({
        label: repo.name,
        description: repo.key !== repo.name ? repo.key : undefined,
        detail: `on ${currentBranch(repo.repository) ?? 'detached HEAD'}`,
        repo,
      })),
      { title: `${ticket.issue.key}: which repository?` },
    );
    if (!repoPick) {
      return;
    }

    const branches = await repoPick.repo.repository.getBranches({ remote: false });
    const names = branches
      .map((b) => b.name)
      .filter((n): n is string => !!n)
      .sort();
    if (!names.length) {
      void vscode.window.showWarningMessage(
        `Jiradescent: ${repoPick.repo.name} has no local branches.`,
      );
      return;
    }

    const head = currentBranch(repoPick.repo.repository);
    const branchPick = await vscode.window.showQuickPick(
      names.map((name) => ({
        label: name,
        description: name === head ? 'current' : undefined,
      })),
      { title: `Link which branch to ${ticket.issue.key}?` },
    );
    if (!branchPick) {
      return;
    }

    await store.setBranch(ticket.issue.key, repoPick.repo.key, branchPick.label);
    await provider.refreshLocal();
    void vscode.window.showInformationMessage(
      `Jiradescent: ${ticket.issue.key} → ${repoPick.repo.key}:${branchPick.label}`,
    );
  };

  const unlinkBranch = async (node?: TreeNode): Promise<void> => {
    if (node?.kind === 'branch') {
      await store.unsetBranch(node.ticketKey, node.repoKey);
      await provider.refreshLocal();
      void vscode.window.setStatusBarMessage(
        `Unlinked ${node.repoKey} from ${node.ticketKey}`,
        2000,
      );
      return;
    }

    const ticket = await pickTicketKey(node);
    if (!ticket) {
      return;
    }
    const mapped = await store.getTicketBranches(ticket.issue.key);
    const entries = Object.entries(mapped);
    if (!entries.length) {
      void vscode.window.showWarningMessage(
        `Jiradescent: ${ticket.issue.key} has no mapped branches.`,
      );
      return;
    }
    const pick = await vscode.window.showQuickPick(
      entries.map(([repoKey, branch]) => ({ label: repoKey, description: branch, repoKey })),
      { title: `Unlink which repository from ${ticket.issue.key}?` },
    );
    if (!pick) {
      return;
    }
    await store.unsetBranch(ticket.issue.key, pick.repoKey);
    await provider.refreshLocal();
  };

  // --- project actions -----------------------------------------------------

  const createProject = async (): Promise<void> => {
    const name = await vscode.window.showInputBox({
      title: 'New project name',
      prompt: 'A named group of tickets you can check out together',
      validateInput: (v) => (v.trim() ? undefined : 'Name cannot be empty'),
    });
    if (!name) {
      return;
    }
    const selected = anySelection()
      .filter((n): n is TicketNode => n.kind === 'ticket')
      .map((n) => n.issue.key);
    await store.setProject(name.trim(), selected);
    await provider.refreshLocal();
    void vscode.window.showInformationMessage(
      selected.length
        ? `Jiradescent: created project "${name.trim()}" with ${selected.length} ticket(s).`
        : `Jiradescent: created empty project "${name.trim()}". Drag tickets onto it to add them.`,
    );
  };

  const addToProject = async (node?: TreeNode): Promise<void> => {
    const ticket = await pickTicketKey(node);
    if (!ticket) {
      return;
    }
    const ws = await store.readWorkspace();
    const names = Object.keys(ws.projects);
    if (!names.length) {
      void vscode.window.showWarningMessage(
        'Jiradescent: no projects yet. Run "Jiradescent: Create Project" first.',
      );
      return;
    }
    const pick = await vscode.window.showQuickPick(names, {
      title: `Add ${ticket.issue.key} to which project?`,
    });
    if (!pick) {
      return;
    }
    await store.addToProject(pick, [ticket.issue.key]);
    await provider.refreshLocal();
  };

  const removeFromProject = async (node?: TreeNode): Promise<void> => {
    if (node?.kind !== 'ticket' || !node.projectName) {
      void vscode.window.showWarningMessage(
        'Jiradescent: right-click a ticket inside a project to remove it.',
      );
      return;
    }
    await store.removeFromProject(node.projectName, node.issue.key);
    await provider.refreshLocal();
  };

  const renameProject = async (node?: TreeNode): Promise<void> => {
    if (node?.kind !== 'project') {
      return;
    }
    const name = await vscode.window.showInputBox({
      title: 'Rename project',
      value: node.name,
      validateInput: (v) => (v.trim() ? undefined : 'Name cannot be empty'),
    });
    if (!name || name.trim() === node.name) {
      return;
    }
    await store.renameProject(node.name, name.trim());
    await provider.refreshLocal();
  };

  const deleteProject = async (node?: TreeNode): Promise<void> => {
    if (node?.kind !== 'project') {
      return;
    }
    const confirm = await vscode.window.showWarningMessage(
      `Delete project "${node.name}"?`,
      { modal: true, detail: 'The tickets and their branch mappings are not affected.' },
      'Delete',
    );
    if (confirm !== 'Delete') {
      return;
    }
    await store.deleteProject(node.name);
    await provider.refreshLocal();
  };

  const checkoutProject = async (node?: TreeNode): Promise<void> => {
    const project =
      node?.kind === 'project'
        ? node
        : projectView.selection.find((n): n is ProjectNode => n.kind === 'project');
    if (!project) {
      void vscode.window.showWarningMessage('Jiradescent: select a project first.');
      return;
    }
    const available = await requireRepos();
    if (!available.length) {
      return;
    }
    await checkoutTickets(
      `project "${project.name}"`,
      project.ticketKeys,
      available,
      readConfig(),
      store,
      output,
    );
    await provider.refreshLocal();
  };

  // --- diagnostics ---------------------------------------------------------

  const listRepos = async (): Promise<void> => {
    const found = await rediscover();
    output.show(true);
    output.appendLine('--- repositories ---');
    if (!found.length) {
      output.appendLine(repoError ?? 'No repositories found under the open folder(s).');
    }
    for (const repo of found) {
      output.appendLine(
        `${repo.key.padEnd(28)} ${currentBranch(repo.repository) ?? '(detached)'}  ${repo.root.fsPath}`,
      );
    }
    await provider.refreshLocal();
  };

  /** Warn once per session about repos whose start branch does not exist, since
   *  otherwise it only shows up as an aborted checkout. */
  let warnedStartBranches = false;
  const warnAboutStartBranches = async (): Promise<void> => {
    if (warnedStartBranches || !repos.length) {
      return;
    }
    const broken = await checkStartBranches(repos, readConfig());
    if (!broken.length) {
      return;
    }
    warnedStartBranches = true;

    for (const b of broken) {
      output.appendLine(
        `[config] ${b.repo.key} has no local branch "${b.startBranch}" — ` +
          `checkouts involving it will abort until its start branch is set.`,
      );
    }

    const list = broken.map((b) => `${b.repo.name} (no "${b.startBranch}")`).join(', ');
    const choice = await vscode.window.showWarningMessage(
      `Jiradescent: ${broken.length} repositor${broken.length === 1 ? 'y has' : 'ies have'} ` +
        `no local start branch: ${list}. Checkouts touching them will abort.`,
      'Set Start Branch…',
      'Open Settings',
    );
    if (choice === 'Set Start Branch…') {
      await setStartBranch(repos, readConfig(), output);
    } else if (choice === 'Open Settings') {
      await vscode.commands.executeCommand(
        'workbench.action.openSettings',
        'jiradescent.startBranches',
      );
    }
  };

  const openMappingFile = async (): Promise<void> => {
    const uri = await store.ensureFile();
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('jiradescent.signIn', signIn),
    vscode.commands.registerCommand('jiradescent.signOut', signOut),
    vscode.commands.registerCommand('jiradescent.testConnection', testConnection),
    vscode.commands.registerCommand('jiradescent.refresh', () => provider.refresh()),
    vscode.commands.registerCommand('jiradescent.openInBrowser', openInBrowser),
    vscode.commands.registerCommand('jiradescent.copyKey', copyKey),
    vscode.commands.registerCommand('jiradescent.copyKeyAndSummary', copyKeyAndSummary),
    vscode.commands.registerCommand('jiradescent.createBranches', createBranches),
    vscode.commands.registerCommand('jiradescent.checkoutTicket', checkoutTicket),
    vscode.commands.registerCommand('jiradescent.linkBranch', linkBranch),
    vscode.commands.registerCommand('jiradescent.unlinkBranch', unlinkBranch),
    vscode.commands.registerCommand('jiradescent.createProject', createProject),
    vscode.commands.registerCommand('jiradescent.addToProject', addToProject),
    vscode.commands.registerCommand('jiradescent.removeFromProject', removeFromProject),
    vscode.commands.registerCommand('jiradescent.renameProject', renameProject),
    vscode.commands.registerCommand('jiradescent.deleteProject', deleteProject),
    vscode.commands.registerCommand('jiradescent.checkoutProject', checkoutProject),
    vscode.commands.registerCommand('jiradescent.resetRepos', async () => {
      const available = await requireRepos();
      if (!available.length) {
        return;
      }
      await resetRepos(available, readConfig(), output);
      await provider.refreshLocal();
    }),
    vscode.commands.registerCommand('jiradescent.openBranchOnRemote', async (node?: TreeNode) => {
      const target = resolveBranch(node);
      if (target) {
        await openBranchOnRemote(target.repo, target.branch);
      }
    }),
    vscode.commands.registerCommand('jiradescent.openPullRequest', async (node?: TreeNode) => {
      const target = resolveBranch(node);
      if (target) {
        await openPullRequest(target.repo, target.branch, readConfig());
      }
    }),
    vscode.commands.registerCommand('jiradescent.listRepos', listRepos),
    vscode.commands.registerCommand('jiradescent.setStartBranch', async () => {
      const available = await requireRepos();
      if (available.length) {
        await setStartBranch(available, readConfig(), output);
      }
    }),
    vscode.commands.registerCommand('jiradescent.openMappingFile', openMappingFile),
    vscode.commands.registerCommand('jiradescent.openSettings', () =>
      vscode.commands.executeCommand('workbench.action.openSettings', 'jiradescent'),
    ),
  );

  // --- refresh scheduling --------------------------------------------------

  let timer: NodeJS.Timeout | undefined;
  const rescheduleRefresh = (): void => {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    const seconds = readConfig().refreshInterval;
    if (seconds > 0) {
      timer = setInterval(() => void provider.refresh(), seconds * 1000);
    }
  };
  context.subscriptions.push({
    dispose: () => {
      if (timer) {
        clearInterval(timer);
      }
    },
  });

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('jiradescent')) {
        return;
      }
      if (e.affectsConfiguration('jiradescent.refreshInterval')) {
        rescheduleRefresh();
      }
      if (
        e.affectsConfiguration('jiradescent.repoScanDepth') ||
        e.affectsConfiguration('jiradescent.extraRepoPaths')
      ) {
        void rediscover().then(() => provider.refreshLocal());
      }
      void provider.refresh();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void rediscover().then(() => provider.refreshLocal());
    }),
  );

  rescheduleRefresh();
  await rediscover();
  await provider.refresh();
  void warnAboutStartBranches();
}

export function deactivate(): void {
  /* subscriptions handle teardown */
}
