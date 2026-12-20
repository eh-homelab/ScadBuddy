# fleetd approves Claude Code's account moves after a rotation

Date: 2026-12-20. Issue: #10960. Approved by the owner in the session that filed it.

## Why

After fleetd rotates a config dir's login to another account, a live session that belongs to
the old account sends nothing. Claude Code answers "This session belongs to another account,
so nothing was sent. Send a message to choose which account to use.", then waits at a dialog
for a person. The sessions that core tells to continue do not answer, and subagents fail.
The evidence is in #10960.

## What Claude Code stores

"Continue, and don't ask again for …" saves this in the dir's `.claude.json` (`~/.claude.json`
for `~/.claude`), as read from that file on 2026-12-19 after a person chose it:

```json
"approvedAccountMoves": {
  "login:<from accountUuid>:<from organizationUuid>>login:<to accountUuid>:<to organizationUuid>": true
}
```

Each entry covers one direction. The same file's `knownAccounts` lists each account Claude
Code has seen, by account uuid, with its organizations:
`{"<accountUuid>": {"emailAddress": …, "organizations": {"<organizationUuid>": "<name>"}}}`.

## Approaches

- **Auto allow (picked by the owner):** at each rotation and each install of a pooled login,
  approve the move from every account and organization in `knownAccounts` to the new login's
  account and organization. No session stops on the dialog. Moves to another organization
  are approved too (owner's choice A): the logins in the pool are the owner's, put there to
  rotate. Claude Code still refuses a move that an organization's policy forbids.
- Approve only moves inside one organization: a rotation to another organization still stops
  sessions. Rejected by the owner.
- Read each live session's owner from its transcript's `session-owner` entries and approve
  only those moves: more code, and it misses a session whose owner line fleetd has not read.
  Dropped.
- Type the answer into the session's tmux pane: works only in tmux, and depends on the
  dialog's layout. Dropped.

## Design

- `claudecreds.ApproveAccountMoves(homeJSONPath, toAccount, toOrg string) error`: reads the
  file, adds `login:<a>:<o>>login:<toAccount>:<toOrg>` = `true` for each account `a` and
  organization `o` in `knownAccounts` other than the target itself, and keeps every other key
  and every existing approval. It writes as `UpdateOAuthAccount` does (temp file and rename,
  mode and owner kept) and reads the file again, trying at most 3 more times while an
  approval it wrote is missing. With nothing to add, it writes nothing. A file with no
  `knownAccounts` adds nothing.
- `Rotator.oauthAccount` (step 6, also after an install) calls it with the new login's
  account and organization, best effort: a failure is logged and changes nothing else. With
  no organization known, it approves nothing.
- Docs: `tools/go/fleetd/README.md` step 6 and `tools/go/claudecreds/README.md`.

## Left to the builder

- Whether a running session reads a new approval without a restart is not measured. Check it
  at the next rotation and record the result in #10960.
