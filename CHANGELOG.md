# Changelog

## 0.3.0

- **History for Selection**: select lines, right-click → *Git History for Selection* or *Local History for Selection*. Lists only the versions that changed those lines, with a diff of the block for each. Git and Local tabs. Local history uses the editor's own saved snapshots
- Double-click a version to open the whole file as it was in that version. *Compare with Current* diffs the whole file
- Git Log: double-click a changed file in the commit details, or a commit row, to open the file as it was in that commit. A single click still opens the diff

## 0.2.2

- New command: Storm Git: Reset to Defaults... (clears changelists, favorites, AI agent choice, remembered repository and settings)

## 0.2.1

- Branch button in the editor title bar (top-right of the editor) that opens the Branches view

## 0.2.0

- AI commit message generation with Antigravity (Gemini), Claude Code, Gemini CLI, Codex, opencode, Cursor Agent, and editor language models
- Fix: Show Diff compared against an outdated HEAD after committing or switching branches
- Show Diff now opens new (unversioned) files as a diff and explains binary files instead of showing garbage

## 0.1.0

First release.

- Commit view with changelists, checkboxes for partial commits, Amend, and Commit and Push
- Branches view with search, Recent/Local/Remote groups, favorites, and cascading action menus
- Git Log with a commit graph, filters, commit details, and commit actions
- Shelf, Stash, Rollback, Annotate (blame), file history, and Compare with Branch/Revision
- Push dialog, Update Project (merge or rebase), and conflict resolution
- VCS Operations popup
