/** Pure branch-naming helpers. No vscode or git dependency, so unit-testable. */

export interface TemplateContext {
  key: string;
  summary: string;
  maxSlugLength: number;
}

/** Lowercase, collapse non-alphanumerics to single dashes, trim, truncate. */
export function slugify(text: string, maxLength: number): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (slug.length <= maxLength) {
    return slug;
  }
  // Truncate on a word boundary where possible, so names stay readable.
  const cut = slug.slice(0, maxLength);
  const lastDash = cut.lastIndexOf('-');
  return (lastDash > maxLength / 2 ? cut.slice(0, lastDash) : cut).replace(/-+$/, '');
}

/**
 * Expand a branch-name template.
 *
 * Supported placeholders: {key} {key-lower} {key-upper} {summary-slug} {project} {number}
 */
export function expandTemplate(template: string, ctx: TemplateContext): string {
  const [project = '', number = ''] = ctx.key.split('-');
  const replacements: Record<string, string> = {
    key: ctx.key,
    'key-lower': ctx.key.toLowerCase(),
    'key-upper': ctx.key.toUpperCase(),
    'summary-slug': slugify(ctx.summary, ctx.maxSlugLength),
    project,
    number,
  };

  return template.replace(/\{([a-z-]+)\}/g, (match, name: string) =>
    name in replacements ? replacements[name] : match,
  );
}

/**
 * Validate against git's ref naming rules (git-check-ref-format).
 *
 * Returns an error message, or undefined when the name is usable.
 */
export function validateBranchName(name: string): string | undefined {
  if (!name.trim()) {
    return 'Branch name cannot be empty';
  }
  if (name !== name.trim()) {
    return 'Branch name cannot have leading or trailing whitespace';
  }
  if (/\s/.test(name)) {
    return 'Branch name cannot contain spaces';
  }
  if (name.includes('..')) {
    return 'Branch name cannot contain ".."';
  }
  if (name.includes('@{')) {
    return 'Branch name cannot contain "@{"';
  }
  if (/[~^:?*[\\]/.test(name)) {
    return 'Branch name cannot contain any of ~ ^ : ? * [ \\';
  }
  if (name.startsWith('/') || name.endsWith('/')) {
    return 'Branch name cannot start or end with "/"';
  }
  if (name.includes('//')) {
    return 'Branch name cannot contain "//"';
  }
  if (name.endsWith('.') || name.endsWith('.lock')) {
    return 'Branch name cannot end with "." or ".lock"';
  }
  if (name.split('/').some((part) => part.startsWith('.'))) {
    return 'No path component of a branch name may start with "."';
  }
  if (name === '@') {
    return 'Branch name cannot be "@"';
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(name)) {
    return 'Branch name cannot contain control characters';
  }
  return undefined;
}

/**
 * Prefer the remote-tracking ref as a start point.
 *
 * After a fetch, `origin/main` is authoritative while the local `main` may still
 * be behind — cutting from the local copy would silently produce a stale branch.
 */
export function resolveStartRef(
  startBranch: string,
  availableRefs: { name: string; remote?: boolean }[],
  remoteName = 'origin',
): string {
  if (startBranch.startsWith(`${remoteName}/`)) {
    return startBranch;
  }
  const remoteRef = `${remoteName}/${startBranch}`;
  if (availableRefs.some((r) => r.remote && r.name === remoteRef)) {
    return remoteRef;
  }
  return startBranch;
}
