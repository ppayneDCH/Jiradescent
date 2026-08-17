import * as vscode from 'vscode';
import { DiscoveredRepo, currentBranch } from '../git/repos.js';
import { describeDirty, inspectDirty, localBranchExists } from '../git/branches.js';
import { MappingStore } from '../store/mappings.js';
import { CheckoutPlan, PlannedTarget, planCheckout } from '../store/model.js';
import { JiradescentConfig, startBranchFor } from '../config.js';

interface PreflightFailure {
  reason: string;
  details: string[];
}

/** Snapshot every discovered repo for planning. */
function snapshot(repos: DiscoveredRepo[], cfg: JiradescentConfig) {
  return repos.map((r) => ({
    key: r.key,
    currentBranch: currentBranch(r.repository),
    startBranch: startBranchFor(cfg, r.key, r.name),
  }));
}

/**
 * Return every repository to its start branch.
 *
 * This is the same machinery as a ticket checkout with no ticket branches in
 * play, so it inherits the identical all-or-nothing guarantee: if any repo that
 * would move is dirty, nothing moves at all.
 */
export async function resetRepos(
  repos: DiscoveredRepo[],
  cfg: JiradescentConfig,
  output: vscode.OutputChannel,
): Promise<void> {
  const plan = planCheckout({
    ticketKeys: [],
    tickets: {},
    repos: snapshot(repos, cfg),
    resetUnmapped: true,
  });

  if (!plan.planned.length) {
    void vscode.window.showInformationMessage(
      'Jiradescent: every repository is already on its start branch.',
    );
    return;
  }

  // Moving every repo at once warrants a look before it happens, even though a
  // dirty repo would abort it.
  const confirm = await vscode.window.showWarningMessage(
    `Reset ${plan.planned.length} repositor${plan.planned.length === 1 ? 'y' : 'ies'} to their start branch?`,
    {
      modal: true,
      detail: plan.planned
        .map((t) => `${t.repoKey} → ${t.branch}`)
        .join('\n')
        .concat(
          plan.skipped.length ? `\n\n${plan.skipped.length} already there.` : '',
        ),
    },
    'Reset',
  );
  if (confirm !== 'Reset') {
    return;
  }

  await runPlan('reset', plan, repos, cfg, output);
}

/**
 * Check out every branch associated with a set of tickets, and return every
 * other repo to its start branch.
 *
 * Strictly all-or-nothing: every repo that will move is validated before any is
 * touched, and any single failure aborts the whole operation without changing
 * anything. A partial checkout would leave repos on mismatched branches, which
 * is worse than not switching at all.
 */
export async function checkoutTickets(
  label: string,
  ticketKeys: string[],
  repos: DiscoveredRepo[],
  cfg: JiradescentConfig,
  store: MappingStore,
  output: vscode.OutputChannel,
): Promise<void> {
  const ws = await store.readWorkspace();

  const plan = planCheckout({
    ticketKeys,
    tickets: ws.tickets,
    repos: snapshot(repos, cfg),
    resetUnmapped: cfg.resetUnmappedRepos,
  });

  if (plan.conflicts.length) {
    const detail = plan.conflicts
      .map(
        (c) =>
          `${c.repoKey} is claimed by ${c.claims
            .map((x) => `${x.ticketKey}→${x.branch}`)
            .join(' and ')}`,
      )
      .join('; ');
    void vscode.window.showErrorMessage(
      `Jiradescent: cannot check out ${label}. A repository can only be on one branch, but ${detail}. ` +
        `Fix the mapping, or remove a ticket from the project.`,
    );
    return;
  }

  const hasTicketBranch = [...plan.planned, ...plan.skipped].some((t) => t.reason === 'ticket');
  if (!hasTicketBranch && !plan.missingRepos.length) {
    void vscode.window.showWarningMessage(
      `Jiradescent: ${label} has no branches mapped yet. Use "Create Branches" or "Link Existing Branch" first.`,
    );
    return;
  }

  if (!plan.planned.length) {
    void vscode.window.showInformationMessage(
      `Jiradescent: ${label} — every repository is already on the right branch.`,
    );
    return;
  }

  await runPlan(label, plan, repos, cfg, output);
}

/** Validate, then execute, a checkout plan. Shared by ticket checkout and reset. */
async function runPlan(
  label: string,
  plan: CheckoutPlan,
  repos: DiscoveredRepo[],
  cfg: JiradescentConfig,
  output: vscode.OutputChannel,
): Promise<void> {
  const byKey = new Map(repos.map((r) => [r.key, r]));
  const failure = await preflight(plan.planned, plan.missingRepos, byKey, cfg);
  if (failure) {
    output.appendLine(`[checkout] aborted: ${failure.reason} — ${failure.details.join('; ')}`);
    void vscode.window.showErrorMessage(
      `Jiradescent: checkout of ${label} aborted, nothing was changed. ${failure.reason} ${failure.details.join('; ')}`,
    );
    return;
  }

  const switched: PlannedTarget[] = [];
  const failed: string[] = [];

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Jiradescent: checking out ${label}`,
    },
    async (progress) => {
      for (const [i, target] of plan.planned.entries()) {
        const repo = byKey.get(target.repoKey)!;
        progress.report({
          message: `${repo.name} → ${target.branch} (${i + 1}/${plan.planned.length})`,
          increment: 100 / plan.planned.length,
        });
        try {
          await repo.repository.checkout(target.branch);
          switched.push(target);
        } catch (err) {
          // Pre-flight passed, so this is something git rejected at the last
          // moment. Report it rather than pretending the switch succeeded.
          failed.push(
            `${target.repoKey}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    },
  );

  for (const t of switched) {
    output.appendLine(`[checkout] ${t.repoKey} → ${t.branch} (${t.reason})`);
  }
  for (const t of plan.skipped) {
    output.appendLine(`[checkout] ${t.repoKey} already on ${t.branch} (${t.reason})`);
  }

  if (failed.length) {
    output.appendLine(`[checkout] failures: ${failed.join('; ')}`);
    void vscode.window.showErrorMessage(
      `Jiradescent: ${label} — switched ${switched.length} repo(s), but ${failed.length} failed after passing pre-flight: ${failed.join('; ')}. ` +
        `Repositories are now in a mixed state.`,
    );
    return;
  }

  const onTicket = switched.filter((t) => t.reason === 'ticket').length;
  const reset = switched.filter((t) => t.reason === 'reset').length;
  const parts = [`${onTicket} on ticket branch${onTicket === 1 ? '' : 'es'}`];
  if (reset) {
    parts.push(`${reset} reset to start branch`);
  }
  if (plan.skipped.length) {
    parts.push(`${plan.skipped.length} already correct`);
  }

  void vscode.window.showInformationMessage(`Jiradescent: ${label} — ${parts.join(', ')}.`);
}

/** Validate every repo that will move, before touching any of them. */
async function preflight(
  planned: PlannedTarget[],
  missingRepos: string[],
  byKey: Map<string, DiscoveredRepo>,
  cfg: JiradescentConfig,
): Promise<PreflightFailure | undefined> {
  if (missingRepos.length) {
    return {
      reason: 'These mapped repositories were not found:',
      details: missingRepos,
    };
  }

  const dirty = planned
    .map((t) => inspectDirty(byKey.get(t.repoKey)!, cfg.blockOnUntracked))
    .filter((d): d is NonNullable<typeof d> => !!d);
  if (dirty.length) {
    return {
      reason: 'These repositories have uncommitted changes:',
      details: dirty.map(describeDirty),
    };
  }

  const missingBranches: string[] = [];
  for (const target of planned) {
    const repo = byKey.get(target.repoKey)!;
    if (!(await localBranchExists(repo.repository, target.branch))) {
      missingBranches.push(
        `${target.repoKey}: "${target.branch}"` +
          (target.reason === 'reset' ? ' (start branch)' : ''),
      );
    }
  }
  if (missingBranches.length) {
    return {
      reason: 'These branches do not exist locally:',
      details: missingBranches,
    };
  }

  return undefined;
}
