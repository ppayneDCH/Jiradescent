/**
 * Runtime mirror of the `Status` enum in `vendor/git.d.ts`.
 *
 * That enum is declared `const enum` inside a declaration file, so it exists
 * only at type level — TypeScript erases it and there is no runtime object to
 * read. Referencing `Status.UNTRACKED` in emitted code would compile cleanly
 * and then throw at runtime, so the ordinals are mirrored here instead.
 *
 * Order must match the declaration exactly; `assertStatusOrdinals` in the tests
 * is the guard against the upstream enum being reordered under us.
 */
export const GitStatus = {
  INDEX_MODIFIED: 0,
  INDEX_ADDED: 1,
  INDEX_DELETED: 2,
  INDEX_RENAMED: 3,
  INDEX_COPIED: 4,

  MODIFIED: 5,
  DELETED: 6,
  UNTRACKED: 7,
  IGNORED: 8,
  INTENT_TO_ADD: 9,
  INTENT_TO_RENAME: 10,
  TYPE_CHANGED: 11,

  ADDED_BY_US: 12,
  ADDED_BY_THEM: 13,
  DELETED_BY_US: 14,
  DELETED_BY_THEM: 15,
  BOTH_ADDED: 16,
  BOTH_DELETED: 17,
  BOTH_MODIFIED: 18,
} as const;

/** Changes git itself would not refuse a checkout over. */
export function isIgnorableForCheckout(status: number): boolean {
  return status === GitStatus.UNTRACKED || status === GitStatus.IGNORED;
}
