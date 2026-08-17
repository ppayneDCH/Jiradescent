import * as vscode from 'vscode';
import { DiscoveredRepo, currentBranch } from '../git/repos.js';
import { JiradescentConfig, startBranchFor } from '../config.js';

/**
 * Set a repository's start branch from a picker, writing
 * `jiradescent.startBranches` for the user.
 *
 * Exists because the setting is keyed by the repo's path relative to the
 * workspace root, which is not something anyone should have to work out by hand.
 */
export async function setStartBranch(
  repos: DiscoveredRepo[],
  cfg: JiradescentConfig,
  output: vscode.OutputChannel,
): Promise<void> {
  if (!repos.length) {
    void vscode.window.showWarningMessage(
      'Jiradescent: no repositories found. Open the folder containing your repos.',
    );
    return;
  }

  const repoPick = await vscode.window.showQuickPick(
    repos.map((repo) => {
      const resolved = startBranchFor(cfg, repo.key, repo.name);
      const configured = cfg.startBranches[repo.key] ?? cfg.startBranches[repo.name];
      return {
        label: repo.name,
        description: configured ? `start: ${resolved}` : `start: ${resolved} (default)`,
        detail: `on ${currentBranch(repo.repository) ?? 'detached HEAD'}`,
        repo,
      };
    }),
    {
      title: 'Set start branch for which repository?',
      placeHolder: 'Branches are cut from this, and repos are reset to it on checkout',
    },
  );
  if (!repoPick) {
    return;
  }

  const { repo } = repoPick;
  const branches = await repo.repository.getBranches({ remote: false });
  const names = branches
    .map((b) => b.name)
    .filter((n): n is string => !!n)
    .sort();

  if (!names.length) {
    void vscode.window.showWarningMessage(`Jiradescent: ${repo.name} has no local branches.`);
    return;
  }

  const head = currentBranch(repo.repository);
  const resolved = startBranchFor(cfg, repo.key, repo.name);

  const branchPick = await vscode.window.showQuickPick(
    names.map((name) => ({
      label: name,
      description: [name === resolved ? 'current setting' : '', name === head ? 'checked out' : '']
        .filter(Boolean)
        .join(' · '),
    })),
    { title: `Start branch for ${repo.name}` },
  );
  if (!branchPick) {
    return;
  }

  const config = vscode.workspace.getConfiguration('jiradescent');
  const existing = config.get<Record<string, string>>('startBranches') ?? {};
  const updated = { ...existing, [repo.key]: branchPick.label };

  await config.update('startBranches', updated, vscode.ConfigurationTarget.Global);
  output.appendLine(`[config] startBranches.${repo.key} = ${branchPick.label}`);
  void vscode.window.showInformationMessage(
    `Jiradescent: ${repo.name} now starts from "${branchPick.label}".`,
  );
}

/**
 * Report repositories whose start branch does not exist locally.
 *
 * Without this the problem only surfaces as an aborted checkout, which names the
 * repo but not the fix.
 */
export async function checkStartBranches(
  repos: DiscoveredRepo[],
  cfg: JiradescentConfig,
): Promise<{ repo: DiscoveredRepo; startBranch: string }[]> {
  const broken: { repo: DiscoveredRepo; startBranch: string }[] = [];

  for (const repo of repos) {
    const startBranch = startBranchFor(cfg, repo.key, repo.name);
    const branches = await repo.repository.getBranches({ remote: false });
    if (!branches.some((b) => b.name === startBranch)) {
      broken.push({ repo, startBranch });
    }
  }

  return broken;
}
