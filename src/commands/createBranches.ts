import * as vscode from 'vscode';
import { JiraIssue } from '../jira/types.js';
import { DiscoveredRepo, currentBranch } from '../git/repos.js';
import { CreateBranchResult, createBranch } from '../git/branches.js';
import { expandTemplate, validateBranchName } from '../git/naming.js';
import { MappingStore } from '../store/mappings.js';
import { JiradescentConfig, startBranchFor } from '../config.js';

interface RepoPick extends vscode.QuickPickItem {
  repo: DiscoveredRepo;
}

/**
 * Create one branch per selected repo for a ticket, then record the mappings.
 *
 * Every branch is confirmed with the user before anything is written, so a
 * mistyped name is caught before it exists in three repos.
 */
export async function createBranchesForTicket(
  issue: JiraIssue,
  repos: DiscoveredRepo[],
  cfg: JiradescentConfig,
  store: MappingStore,
  output: vscode.OutputChannel,
): Promise<void> {
  if (!repos.length) {
    void vscode.window.showWarningMessage(
      'Jiradescent: no git repositories found. Open the folder containing your repos, ' +
        'or raise jiradescent.repoScanDepth.',
    );
    return;
  }

  const existing = await store.getTicketBranches(issue.key);

  const picks = await vscode.window.showQuickPick<RepoPick>(
    repos.map((repo) => ({
      label: repo.name,
      description: repo.key !== repo.name ? repo.key : undefined,
      detail: existing[repo.key]
        ? `already mapped to ${existing[repo.key]}`
        : `on ${currentBranch(repo.repository) ?? 'detached HEAD'}`,
      repo,
      picked: !existing[repo.key],
    })),
    {
      canPickMany: true,
      title: `${issue.key}: choose repositories`,
      placeHolder: 'Select every repo this ticket needs a branch in',
    },
  );

  if (!picks?.length) {
    return;
  }

  const suggested = expandTemplate(cfg.branchTemplate, {
    key: issue.key,
    summary: issue.summary,
    maxSlugLength: cfg.maxSlugLength,
  });

  // Collect and confirm every name up front; nothing is created until all are known.
  const requests: { repo: DiscoveredRepo; branch: string; startBranch: string }[] = [];
  for (const pick of picks) {
    const branch = await vscode.window.showInputBox({
      title: `Branch name in ${pick.repo.name}`,
      value: suggested,
      valueSelection: [suggested.indexOf('/') + 1, suggested.length],
      ignoreFocusOut: true,
      validateInput: validateBranchName,
    });
    if (!branch) {
      return; // cancelling any prompt cancels the whole operation
    }

    const defaultStart = startBranchFor(cfg, pick.repo.key, pick.repo.name);
    const startBranch = await vscode.window.showInputBox({
      title: `Create ${branch} from which branch?`,
      value: defaultStart,
      prompt: `In ${pick.repo.name}. The remote-tracking copy is preferred after fetching.`,
      ignoreFocusOut: true,
      validateInput: validateBranchName,
    });
    if (!startBranch) {
      return;
    }

    requests.push({ repo: pick.repo, branch, startBranch });
  }

  const results = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Jiradescent: creating branches for ${issue.key}`,
      cancellable: false,
    },
    async (progress) => {
      const out: CreateBranchResult[] = [];
      for (const [i, req] of requests.entries()) {
        progress.report({
          message: `${req.repo.name} (${i + 1}/${requests.length})`,
          increment: 100 / requests.length,
        });
        out.push(await createBranch(req));
      }
      return out;
    },
  );

  // Map every branch that now exists, including ones that already did.
  const toMap: Record<string, string> = {};
  for (const r of results) {
    if (r.status === 'created' || r.status === 'existed') {
      toMap[r.repoKey] = r.branch;
    }
    output.appendLine(
      `[create] ${r.repoKey}: ${r.branch} — ${r.status}` +
        (r.startRef ? ` from ${r.startRef}` : '') +
        (r.startCommit ? ` @ ${r.startCommit.slice(0, 8)}` : '') +
        (r.checkedOut ? ' — checked out' : '') +
        (r.checkoutError ? ` — CHECKOUT FAILED: ${r.checkoutError}` : '') +
        (r.warning ? ` [${r.warning}]` : '') +
        (r.error ? ` (${r.error})` : ''),
    );
  }
  if (Object.keys(toMap).length) {
    await store.setBranches(issue.key, toMap);
  }

  reportResults(issue.key, results);
}

/** Report precisely what happened. A partially completed multi-repo operation
 *  must never be summarized as plain success. */
function reportResults(key: string, results: CreateBranchResult[]): void {
  const created = results.filter((r) => r.status === 'created');
  const existed = results.filter((r) => r.status === 'existed');
  const failed = results.filter((r) => r.status === 'failed');
  const notCheckedOut = results.filter((r) => r.checkoutError);

  const parts: string[] = [];
  if (created.length) {
    parts.push(`created in ${created.map((r) => r.repoKey).join(', ')}`);
  }
  if (existed.length) {
    parts.push(`already existed in ${existed.map((r) => r.repoKey).join(', ')}`);
  }
  const switched = results.filter((r) => r.checkedOut);
  if (switched.length) {
    parts.push(`checked out ${switched.length} repo(s)`);
  }

  if (failed.length) {
    const detail = failed.map((r) => `${r.repoKey}: ${r.error ?? 'unknown error'}`).join('; ');
    void vscode.window.showErrorMessage(
      `Jiradescent: ${key} — ${parts.length ? `${parts.join('; ')}. ` : ''}Failed in ${failed.length} repo(s). ${detail}`,
    );
    return;
  }

  // The branch exists and is mapped, but the repo is still on its old branch.
  // Silence here would leave you editing the wrong branch without knowing.
  if (notCheckedOut.length) {
    const detail = notCheckedOut
      .map((r) => `${r.repoKey}: ${r.checkoutError}`)
      .join('; ');
    void vscode.window.showWarningMessage(
      `Jiradescent: ${key} — ${parts.join('; ')}. ` +
        `Could not switch ${notCheckedOut.length} repo(s), which are still on their previous branch: ${detail}`,
    );
    return;
  }

  void vscode.window.showInformationMessage(`Jiradescent: ${key} — ${parts.join('; ')}.`);
}
