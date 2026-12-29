---
name: rea-changelog-update
description: Prepare or rewrite REA release changelogs and GitHub release notes from pinned Git history, with verified contributor thanks and Release Please synchronization. Use when preparing or correcting release notes or their contributor credit; not for commit messages or pull request descriptions.
---

# REA changelog update

Use this for release-note preparation and contributor attribution. This skill
prepares notes; it does not authorize merging, tagging, or publishing.
[Contributor-aware release notes](../../../docs/development/releasing.md#contributor-aware-release-notes)
owns the workflow guards, PR-body format, and publication checks; read it
before finalizing. This skill adds the editorial judgment.

`npm run release:notes -- SUBCOMMAND` runs `scripts/release-notes.mjs`.
`inventory` needs an authenticated `gh`. `record`, `check`, and `render` work
offline from a saved inventory and complete local Git history; `check` and
`render` read `CHANGELOG.md` unless `--notes FILE` is given. Output files are
never overwritten, so a rerun needs a new output path.

## Inventory before prose

Fetch complete history and tags. Select the published baseline tag from
`.release-please-manifest.json` on the release PR's **base branch**, and pin that
branch's exact SHA as the editorial target. REA tags are `rea-agents-VERSION`.
Use the proposed version, including its prerelease suffix, and keep Release
Please's `always-bump-minor` strategy.

```bash
npm run release:notes -- inventory \
  --repository morluto/rea --base rea-agents-PREVIOUS \
  --target FULL_BASE_BRANCH_SHA --version VERSION \
  --manifest /tmp/rea-VERSION.contributions.json
npm run release:notes -- record \
  --manifest /tmp/rea-VERSION.contributions.json \
  --summary \
  --output /tmp/rea-VERSION.record.md
```

Read the inventory, not just the existing bot draft. It includes side-branch
commits, GitHub-associated PRs whose merge commits are in the range, commit
authors/co-authors, and confirmed closing issues with their reporters. Network
errors stop generation; rerun into a new output file after recovery.

Unresolved commit identities are retained as names/emails with `user: null`;
never guess a handle or thank the merger as a substitute. The inventory is a
reviewed metadata snapshot, not independent proof that a human authored a
patch. For unattributed identities, unusual merge strategies, backports,
reversions, or references that GitHub did not associate, inspect the source
PRs and diffs and report the limitation. Issue-reporter credit comes only from
confirmed PR-closing relationships; unrelated issue mentions are not credited.
Do not claim that merely inventoried work still ships after a revert.

## Write for users and retain credit

Rewrite only the newest `## [VERSION]` section in `CHANGELOG.md`, preserving its
version/date/link heading. Use single-line Markdown list items under:

- `### Highlights`: a few release-defining user outcomes; no quota for small releases.
- `### Changes`: capabilities and meaningful behavior changes.
- `### Fixes`: reliability, correctness, compatibility, and safety fixes.
- `### ⚠ BREAKING CHANGES`: retain when applicable. Before publication,
  `scripts/verify-release-checkpoint.mjs` requires every in-range breaking
  commit (`type!:` subject or `BREAKING CHANGE:` footer) to be linked from
  this section by its PR or commit, or to have each footer's migration wording
  present here. Keep those links when regrouping.

Group related work by analyst workflow or user impact. Explain the resulting
behavior in short, concrete entries. Highlights summarize the release; avoid
repeating their full descriptions in Changes. Internal cleanup, tests, CI, and
routine documentation generally belong only in the provenance file. Read
ambiguous PRs/diffs before making claims. Distinguish simulated-provider checks
from real-provider verification.

Credit each represented contribution once in the public notes with its link
and `Thanks @...` for its verified human author, known co-authors, and confirmed
closing-issue reporters. Grouping preserves all those credits in one line.
When Highlights, detailed entries or migrations reference the same work,
put its thanks in one of those entries, not all of them. Include issue links.
Direct-commit bullets carry the commit link and known human credit.
Exclude GitHub bots and known agent accounts. REA's observed Anthropic, Cursor,
Codex, and Copilot co-author trailers resolve to `@claude`, `@cursoragent`,
`@codex`, and `@Copilot` with GitHub type `User`; the credit policy excludes
them while retaining their metadata.
At the REA maintainer's request, omit `@morluto` self-thanks while preserving
authorship in the inventory. Other human contributors remain eligible.
Use explicit GitHub links for cross-repository references to avoid ambiguous
`#NNN` numbers. Unknown handles stay unknown; they are not fabricated credit.

Append the generated `record --summary` provenance link verbatim at the end
of this release. The linked inventory accounts for every discovered in-range
PR and direct contribution, including internal work omitted from the prose.
Do not paste the full `record` output into public notes: it duplicates thanks
and obscures the user-facing changes. Do not hand-edit generated credits to
make validation pass. Refresh the inventory when product history changes; a
prose-only correction can reuse the snapshot.

## Finalize with Release Please

Have authorization before changing the live release PR; local preparation and
validation can proceed without it. The release guide explains each guard.

1. Add `rea:release-notes-finalized` to the open release PR **before** editing
   its branch or body, after any running proposal finishes.
2. On the release branch, save the reviewed inventory as
   `docs/releases/VERSION.contributions.json`, alongside the edited
   `CHANGELOG.md`.
3. Validate and render the section:

   ```bash
   npm run release:notes -- check \
     --manifest docs/releases/VERSION.contributions.json
   npm run release:notes -- render \
     --manifest docs/releases/VERSION.contributions.json \
     --output /tmp/rea-VERSION.notes.md
   ```

4. Put the rendered section in the PR body with `gh pr edit --body-file`,
   preserving Release Please's header, footer, and component/version structure.
   Editing `CHANGELOG.md` alone does not change the release body.
5. Fetch the PR body fresh into a file, run `check --pr-body FILE`, review the
   complete diff, and wait for current CI. Avoid further body edits while
   publishing.

New product commits on the base branch after the inventory target require a
fresh inventory and notes review. Removing the label resumes bot proposals,
which replace the editorial notes. Never retag or republish a package to
correct release prose.
