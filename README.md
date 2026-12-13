# Storm Git

A VS Code extension that recreates the PhpStorm / JetBrains Git workflow.

> Storm Git is an independent project. It is not affiliated with or endorsed by JetBrains. PhpStorm and IntelliJ are trademarks of JetBrains s.r.o.

## Features

| PhpStorm feature | Where in VS Code |
| --- | --- |
| **Commit tool window**: changes tree with checkboxes, partial commits | *Storm Git* activity bar → **Commit** |
| **Changelists**: new, rename, delete, set active, move files between lists | right-click a changelist or file |
| **Unversioned Files** group: Add to VCS, add to .gitignore, delete | Commit view |
| Commit message box with **Amend**, **Commit and Push** (⌘/Ctrl+Enter) | **Commit Message** view |
| **AI commit messages**: ✨ Generate with Antigravity (Gemini), Claude Code, Gemini CLI, Codex, opencode, Cursor Agent, or any editor language model (e.g. Copilot), each shown with its own icon | ✨ button in the message box; ▾ to pick the agent |
| **Rollback** (optionally deleting added files) | toolbar / context menu |
| **Shelf**: shelve and unshelve (with 3-way fallback), view patch | **Shelf** view, stored in `.git/storm-git-shelf` |
| **Git Log** with a branch graph, filters (text, branch/range, user, path), commit details, changed files → diff | Panel → **Git** → **Log** |
| Log context menu: Copy Revision, Cherry-Pick, Checkout Revision, Show Diff with Local, Reset Current Branch to Here, Revert, Undo Commit, Edit Commit Message, New Branch/Tag, Create Patch | right-click a commit |
| **Branches popup**: recent/local/remote, ahead/behind; Checkout (with **Smart Checkout**), New Branch from, Checkout and Rebase, Compare, Diff with Working Tree, Rebase onto, Merge into, Pull using Rebase/Merge, Update, Push, Rename, Delete | status bar branch widget or `Storm Git: Branches...` |
| **Push dialog** listing outgoing commits, force-with-lease, "Update and Push" when rejected | `Storm Git: Push...` |
| **Update Project** (merge or rebase, auto-stash) | `Storm Git: Update Project...` |
| **Annotate** (blame gutter coloured by age; hover → show in log) | right-click the line numbers, or the editor's *Git (Storm)* menu |
| Show History for a file, Compare with Branch/Revision | editor/explorer → *Git (Storm)* |
| **Show History for Selection**: Git and Local history of only the selected lines, with a diff per version; double-click a version to open the file as it was then | select lines → right-click → *Git History for Selection* / *Local History for Selection* |
| Double-click in the Git Log to open a file's content at that commit | Log → commit details file list, or a commit row |
| **Resolve Conflicts**: Accept Yours/Theirs, Merge (VS Code 3-way merge editor), continue/abort rebase/merge | Merge Conflicts group, or the VCS popup |
| Stash / Unstash (pop, apply, view, drop, branch) | `...` menu in the Commit view |
| **VCS Operations popup** | `Ctrl+V` on macOS, `Alt+`` ` elsewhere |

## Keybindings

| Action | macOS | Windows/Linux |
| --- | --- | --- |
| VCS Operations popup | `Ctrl+V` | ``Alt+` `` |
| Commit | `Cmd+Alt+K` | `Ctrl+Alt+K` |
| Push | `Cmd+Alt+Shift+K` | `Ctrl+Alt+Shift+K` |
| Update Project | `Cmd+Alt+T` | `Ctrl+Alt+T` |
| Annotate | `Cmd+Alt+B` | `Ctrl+Alt+B` |

PhpStorm's own shortcuts (`Cmd+K`, `Cmd+T`, `Cmd+Shift+K`) clash with core VS Code shortcuts, so they are not bound by default. You can rebind them in *Keyboard Shortcuts*.

## Settings

- `stormGit.updateMethod`: `ask` | `merge` | `rebase`
- `stormGit.logPageSize`: number of commits loaded per page in the log (default 500)
- `stormGit.ai.claudeModel`: model for the Claude Code CLI when generating messages (default `haiku`; empty = your Claude default)
- `stormGit.removeShelfAfterUnshelve`: delete a shelf entry after it is unshelved successfully (default true)

## Build and install

```bash
npm install
npm run compile          # or: npm run watch
npm run package          # creates storm-git-0.1.0.vsix
```

To try it out, open this folder in VS Code and press **F5**. To install it, run **Extensions: Install from VSIX...** and pick the `.vsix` file.

## How it maps onto git

- **Partial commits** use `git commit --only -- <checked files>`. Only the checked files are committed, regardless of what is staged, just as PhpStorm ignores the index. During a merge, the selected files are staged and the whole index is committed.
- **Changelists** are kept in VS Code workspace state, per repository. New changes go into the active changelist.
- **Shelf** entries are `git diff HEAD --binary` patches. Untracked files are included through `git add -N`.
