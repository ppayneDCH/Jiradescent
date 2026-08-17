import * as vscode from 'vscode';
import { DiscoveredRepo } from '../git/repos.js';
import { branchUrl, parseRemote, pullRequestUrl } from '../git/remote.js';
import { JiradescentConfig, startBranchFor } from '../config.js';

/** Resolve a repo's web host, reporting precisely why if it cannot. */
function resolveRemote(repo: DiscoveredRepo): ReturnType<typeof parseRemote> | undefined {
  const remotes = repo.repository.state.remotes;
  const origin = remotes.find((r) => r.name === 'origin') ?? remotes[0];
  const url = origin?.fetchUrl ?? origin?.pushUrl;

  if (!url) {
    void vscode.window.showWarningMessage(
      `Jiradescent: ${repo.name} has no git remote, so there is nothing to open.`,
    );
    return undefined;
  }

  const parsed = parseRemote(url);
  if (!parsed) {
    void vscode.window.showWarningMessage(
      `Jiradescent: could not read ${repo.name}'s remote URL (${url}).`,
    );
    return undefined;
  }
  return parsed;
}

/**
 * Whether the branch exists on the remote.
 *
 * Queries git rather than reading `repository.state.refs`, which is a cached
 * snapshot that does not reliably carry remote heads — the same reason every
 * other ref lookup here goes through `getBranches`.
 *
 * Only if that comes up empty is a fetch worth the latency: a branch pushed
 * from another machine has no remote-tracking ref locally until we go and look.
 */
async function isPushed(repo: DiscoveredRepo, branch: string): Promise<boolean> {
  const target = `origin/${branch}`;
  const present = async (): Promise<boolean> => {
    const remotes = await repo.repository.getBranches({ remote: true });
    return remotes.some((b) => b.name === target);
  };

  if (await present()) {
    return true;
  }

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Window,
        title: `Jiradescent: checking ${repo.name} for ${branch}…`,
      },
      () => repo.repository.fetch(),
    );
  } catch {
    return false; // offline or no remote; fall through to the warning
  }

  return present();
}

/**
 * Warn before opening a URL for a branch that only exists locally.
 *
 * Newly created branches have no remote until first push, so both the tree page
 * and the compare page would 404 or show nothing. Saying so beats letting the
 * browser look broken.
 */
async function confirmUnpushed(repo: DiscoveredRepo, branch: string): Promise<boolean> {
  if (await isPushed(repo, branch)) {
    return true;
  }
  const choice = await vscode.window.showWarningMessage(
    `"${branch}" has not been pushed to ${repo.name}'s remote yet, so GitHub does not have it.`,
    'Open Anyway',
  );
  return choice === 'Open Anyway';
}

export async function openBranchOnRemote(
  repo: DiscoveredRepo,
  branch: string,
): Promise<void> {
  const remote = resolveRemote(repo);
  if (!remote) {
    return;
  }

  const url = branchUrl(remote, branch);
  if (!url) {
    void vscode.window.showWarningMessage(
      `Jiradescent: ${remote.host} is not GitHub, so Jiradescent does not know its URL layout.`,
    );
    return;
  }

  if (!(await confirmUnpushed(repo, branch))) {
    return;
  }
  await vscode.env.openExternal(vscode.Uri.parse(url));
}

export async function openPullRequest(
  repo: DiscoveredRepo,
  branch: string,
  cfg: JiradescentConfig,
): Promise<void> {
  const remote = resolveRemote(repo);
  if (!remote) {
    return;
  }

  const baseBranch = startBranchFor(cfg, repo.key, repo.name);
  if (baseBranch === branch) {
    void vscode.window.showWarningMessage(
      `Jiradescent: "${branch}" is ${repo.name}'s start branch — there is nothing to open a PR from.`,
    );
    return;
  }

  const url = pullRequestUrl(remote, baseBranch, branch);
  if (!url) {
    void vscode.window.showWarningMessage(
      `Jiradescent: ${remote.host} is not GitHub, so Jiradescent does not know its URL layout.`,
    );
    return;
  }

  if (!(await confirmUnpushed(repo, branch))) {
    return;
  }
  await vscode.env.openExternal(vscode.Uri.parse(url));
}
