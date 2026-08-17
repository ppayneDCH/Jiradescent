import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import type { API as GitAPI, GitExtension, Repository } from './vendor/git.js';

export interface DiscoveredRepo {
  /** Stable key used in the mapping file: path relative to the workspace root.
   *  Bare folder names would collide across scan depths. */
  key: string;
  /** Display label, usually the folder name. */
  name: string;
  root: vscode.Uri;
  repository: Repository;
}

export class GitUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitUnavailableError';
  }
}

/**
 * Resolve the built-in git extension's API.
 *
 * It can be disabled by the user and its activation is async, so neither the
 * extension's presence nor `getAPI` succeeding can be assumed.
 */
export async function getGitApi(): Promise<GitAPI> {
  const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!ext) {
    throw new GitUnavailableError(
      'The built-in Git extension (vscode.git) is not installed. Jiradescent needs it to manage branches.',
    );
  }

  const exports = ext.isActive ? ext.exports : await ext.activate();
  if (!exports.enabled) {
    throw new GitUnavailableError(
      'The built-in Git extension is disabled. Enable it (setting "git.enabled") to use branch features.',
    );
  }

  return exports.getAPI(1);
}

/** Directories never worth descending into when hunting for repos. */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.cache',
]);

/** Find directories containing a `.git` entry, breadth-first up to `maxDepth`. */
export async function findGitRoots(root: string, maxDepth: number): Promise<string[]> {
  const found: string[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable directory: skip rather than fail the whole scan
    }

    // `.git` is a directory in a normal clone and a file in a worktree or submodule.
    if (entries.some((e) => e.name === '.git')) {
      found.push(dir);
      return; // do not descend into a repo looking for nested ones
    }

    if (depth >= maxDepth) {
      return;
    }

    for (const entry of entries) {
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) {
        await walk(path.join(dir, entry.name), depth + 1);
      }
    }
  }

  await walk(root, 0);
  return found;
}

/**
 * Discover every repo under the open workspace folders, plus any configured
 * extra paths.
 *
 * Each root is passed to `openRepository` rather than relying on
 * `api.repositories`, because the git extension's own scan depth
 * (`git.repositoryScanMaxDepth`, default 1) may not have opened them all.
 */
export async function discoverRepos(
  api: GitAPI,
  opts: { scanDepth: number; extraPaths: string[] },
): Promise<DiscoveredRepo[]> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const results = new Map<string, DiscoveredRepo>();

  const add = async (rootPath: string, workspaceRoot: string | undefined): Promise<void> => {
    const uri = vscode.Uri.file(rootPath);
    const repository = api.getRepository(uri) ?? (await api.openRepository(uri));
    if (!repository) {
      return;
    }

    const key = workspaceRoot
      ? path.relative(workspaceRoot, rootPath) || path.basename(rootPath)
      : rootPath;

    if (!results.has(key)) {
      results.set(key, { key, name: path.basename(rootPath), root: uri, repository });
    }
  };

  for (const folder of folders) {
    const base = folder.uri.fsPath;
    for (const rootPath of await findGitRoots(base, opts.scanDepth)) {
      await add(rootPath, base);
    }
  }

  for (const extra of opts.extraPaths) {
    const resolved = path.resolve(extra);
    try {
      await fs.access(path.join(resolved, '.git'));
      await add(resolved, undefined);
    } catch {
      // Configured path is gone or not a repo; ignore rather than break discovery.
    }
  }

  return [...results.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export function currentBranch(repo: Repository): string | undefined {
  return repo.state.HEAD?.name;
}
