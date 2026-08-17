# Jiradescent

A VSCodium / VS Code side bar tree for your assigned Jira tickets, and the branches they own across
several repos.

## What it does

Two sections in one Activity Bar container: **Board** (tickets by status) and **Projects**.

- Lists tickets assigned to you, grouped by status
- Drag a ticket onto another status group to transition it
- Drag a ticket from the Board into a project to add it
- **Reset Repositories to Start Branches** — the ⟲ button, to get back to a clean slate in Jira
- **Create Branches…** — pick repos, edit the pre-filled name, cut them all from the right start branch
- **Checkout Ticket** — put every mapped repo on that ticket's branch in one action
- **Projects** — named groups of tickets you can check out together
- Copy the key, copy key + summary, open in browser

## Setup

1. Create an API token at <https://id.atlassian.com> → Security → API tokens
2. Run **Jiradescent: Sign In** and paste it (stored in the OS keychain, never in settings)
3. Confirm `jiradescent.baseUrl` and `jiradescent.email` in settings
4. Open the folder that *contains* your repos — discovery scans subfolders for `.git`

## How branches are linked

One branch per repo per ticket, recorded in a JSON file you can hand-edit
(**Jiradescent: Open Mapping File**).

Branches are mapped when you create them through the extension. Branches created outside it are
**not** auto-discovered — use **Link Existing Branch…**. This is deliberate: a repo often holds
several branches for one ticket (`feat/devt-1234-x` for the work, `merge/devt-1234-x` for conflict
resolution), and only the mapping knows which one is current. To switch which one a ticket points
at, link the other branch — it replaces the entry for that repo.

## Notable behavior

- **Checkout resets the repos your ticket doesn't touch.** Switching to a ticket puts its mapped
  repos on their branches and returns every other repo to its start branch (`develop` by default),
  so you never end up with a repo stranded on a previous ticket's branch. Turn off with
  `jiradescent.resetUnmappedRepos`.
- **Repos already on the right branch are left completely alone** — not validated, not switched. A
  dirty repo you aren't touching therefore cannot block an unrelated ticket switch.
- **Checkout is all-or-nothing.** Every repo that will actually move is validated first; if any has
  uncommitted changes, a missing branch, or a missing repo, nothing is touched and the message names
  the offender.
- **Untracked files do not block a checkout** by default, because git itself permits it. Set
  `jiradescent.blockOnUntracked` to `true` for strictness.
- **A rejected transition rolls back.** Jira workflows are directed graphs, so a status being visible
  is not proof it is reachable. If Jira refuses, the ticket returns to its original group.
- **Empty status groups still render**, so the last ticket in a column can be dragged out of it.

## Development

```bash
npm install
npm run watch      # then press F5 for the Extension Development Host
npm test           # unit tests for the pure logic
npm run package    # typecheck, bundle, and build the .vsix
```

Install locally with:

```bash
codium --install-extension jiradescent-0.0.1.vsix
```
