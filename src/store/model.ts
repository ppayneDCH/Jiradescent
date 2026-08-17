/** Shape of the mapping file, plus the pure logic that reads it. No vscode import. */

export const MAPPING_VERSION = 1;

/** repoKey -> branch name. At most one branch per repo per ticket. */
export type TicketBranches = Record<string, string>;

export interface WorkspaceMappings {
  tickets: Record<string, TicketBranches>;
  projects: Record<string, string[]>;
}

export interface MappingFile {
  version: number;
  workspaces: Record<string, WorkspaceMappings>;
}

export function emptyWorkspace(): WorkspaceMappings {
  return { tickets: {}, projects: {} };
}

export function emptyFile(): MappingFile {
  return { version: MAPPING_VERSION, workspaces: {} };
}

/** Coerce arbitrary parsed JSON into a valid MappingFile, dropping junk.
 *  The file is user-editable, so nothing about its shape can be assumed. */
export function normalizeFile(parsed: unknown): MappingFile {
  const file = emptyFile();
  if (!parsed || typeof parsed !== 'object') {
    return file;
  }

  const raw = parsed as Partial<MappingFile>;
  if (typeof raw.version === 'number') {
    file.version = raw.version;
  }
  if (!raw.workspaces || typeof raw.workspaces !== 'object') {
    return file;
  }

  for (const [root, ws] of Object.entries(raw.workspaces)) {
    if (!ws || typeof ws !== 'object') {
      continue;
    }
    const clean = emptyWorkspace();

    for (const [key, branches] of Object.entries(ws.tickets ?? {})) {
      if (!branches || typeof branches !== 'object') {
        continue;
      }
      const cleanBranches: TicketBranches = {};
      for (const [repo, branch] of Object.entries(branches)) {
        if (typeof branch === 'string' && branch.trim()) {
          cleanBranches[repo] = branch;
        }
      }
      if (Object.keys(cleanBranches).length) {
        clean.tickets[key.toUpperCase()] = cleanBranches;
      }
    }

    for (const [name, keys] of Object.entries(ws.projects ?? {})) {
      if (Array.isArray(keys)) {
        clean.projects[name] = keys
          .filter((k): k is string => typeof k === 'string')
          .map((k) => k.toUpperCase());
      }
    }

    file.workspaces[root] = clean;
  }

  return file;
}

export interface CheckoutTarget {
  repoKey: string;
  branch: string;
  /** Ticket that contributed this target, for error messages. */
  ticketKey: string;
}

export interface TargetConflict {
  repoKey: string;
  /** Competing (ticket, branch) pairs for the same repo. */
  claims: { ticketKey: string; branch: string }[];
}

export interface ResolvedTargets {
  targets: CheckoutTarget[];
  conflicts: TargetConflict[];
}

/**
 * Collapse a set of tickets into one branch per repo.
 *
 * A project spanning several tickets can legitimately touch the same repo from
 * more than one ticket — but only if they agree on the branch. Disagreement is
 * unresolvable (a repo has one HEAD), so it is reported rather than guessed at.
 */
export function resolveTargets(
  ticketKeys: string[],
  tickets: Record<string, TicketBranches>,
): ResolvedTargets {
  const byRepo = new Map<string, { ticketKey: string; branch: string }[]>();

  for (const ticketKey of ticketKeys) {
    const branches = tickets[ticketKey.toUpperCase()];
    if (!branches) {
      continue;
    }
    for (const [repoKey, branch] of Object.entries(branches)) {
      const list = byRepo.get(repoKey);
      if (list) {
        list.push({ ticketKey, branch });
      } else {
        byRepo.set(repoKey, [{ ticketKey, branch }]);
      }
    }
  }

  const targets: CheckoutTarget[] = [];
  const conflicts: TargetConflict[] = [];

  for (const [repoKey, claims] of byRepo) {
    const distinct = [...new Set(claims.map((c) => c.branch))];
    if (distinct.length > 1) {
      conflicts.push({ repoKey, claims });
    } else {
      targets.push({ repoKey, branch: distinct[0], ticketKey: claims[0].ticketKey });
    }
  }

  targets.sort((a, b) => a.repoKey.localeCompare(b.repoKey));
  return { targets, conflicts };
}

export interface PlannedTarget {
  repoKey: string;
  branch: string;
  /** `ticket` = a branch this ticket owns. `reset` = a repo the ticket does not
   *  touch, returned to its start branch so no stale state is left behind. */
  reason: 'ticket' | 'reset';
  ticketKey?: string;
}

export interface RepoSnapshot {
  key: string;
  currentBranch?: string;
  /** Where this repo sits when it is not participating in a ticket. */
  startBranch: string;
}

export interface CheckoutPlan {
  /** Repos that will actually be switched. */
  planned: PlannedTarget[];
  /** Repos already on the right branch; nothing to do, so nothing to validate. */
  skipped: PlannedTarget[];
  conflicts: TargetConflict[];
  /** Mapped repos that were not found on disk. */
  missingRepos: string[];
}

/**
 * Decide what every discovered repo should be on for a given set of tickets.
 *
 * Repos the tickets do not touch are returned to their start branch when
 * `resetUnmapped` is on, so switching tickets cannot leave a repo stranded on a
 * previous ticket's branch.
 *
 * Repos already on their target are separated out rather than re-checked-out.
 * That keeps the operation cheap, and — because only repos that actually move
 * are validated — stops an untouched dirty repo from blocking an unrelated
 * ticket switch.
 */
export function planCheckout(opts: {
  ticketKeys: string[];
  tickets: Record<string, TicketBranches>;
  repos: RepoSnapshot[];
  resetUnmapped: boolean;
}): CheckoutPlan {
  const { targets, conflicts } = resolveTargets(opts.ticketKeys, opts.tickets);
  const byKey = new Map(opts.repos.map((r) => [r.key, r]));

  const all: PlannedTarget[] = [];
  const missingRepos: string[] = [];

  for (const t of targets) {
    if (!byKey.has(t.repoKey)) {
      missingRepos.push(t.repoKey);
      continue;
    }
    all.push({
      repoKey: t.repoKey,
      branch: t.branch,
      reason: 'ticket',
      ticketKey: t.ticketKey,
    });
  }

  if (opts.resetUnmapped) {
    const claimed = new Set([...targets.map((t) => t.repoKey), ...conflicts.map((c) => c.repoKey)]);
    for (const repo of opts.repos) {
      if (!claimed.has(repo.key)) {
        all.push({ repoKey: repo.key, branch: repo.startBranch, reason: 'reset' });
      }
    }
  }

  all.sort((a, b) => a.repoKey.localeCompare(b.repoKey));

  const planned: PlannedTarget[] = [];
  const skipped: PlannedTarget[] = [];
  for (const target of all) {
    if (byKey.get(target.repoKey)?.currentBranch === target.branch) {
      skipped.push(target);
    } else {
      planned.push(target);
    }
  }

  return { planned, skipped, conflicts, missingRepos };
}
