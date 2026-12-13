import * as path from 'path';
import * as vscode from 'vscode';
import { BlameController } from './blame';
import { BranchesView } from './branchesView';
import { branchesPopup, initFavorites, newBranch, pickRevision } from './branches';
import { ChangesNode, ChangesTreeProvider } from './changesView';
import { CommitMessageView } from './commitView';
import { Change } from './git';
import { HistoryPanels, LOCAL_SCHEME, LocalSnapshotProvider } from './history';
import { LogView } from './logView';
import { Model } from './model';
import * as ops from './operations';
import { Shelf, ShelfNode } from './shelf';
import { CONTENT_SCHEME, RevisionContentProvider, showChangeDiff, StatusDecorationProvider, revUri } from './uris';

export async function activate(context: vscode.ExtensionContext) {
  const model = new Model(context.workspaceState);
  const changes = new ChangesTreeProvider(model);
  const commitView = new CommitMessageView(model, context.extensionUri, context.globalState);
  const shelf = new Shelf(model);
  const logView = new LogView(model, context.extensionUri);
  const blame = new BlameController(model);
  const branchesView = new BranchesView(model, logView, context.extensionUri);

  commitView.onCommit = async ({ message, amend, push }) => {
    const ok = await ops.commit(model, message, amend);
    if (ok && push) await ops.push(model);
    return ok;
  };

  context.subscriptions.push(
    model,
    changes,
    shelf,
    blame,
    vscode.workspace.registerTextDocumentContentProvider(CONTENT_SCHEME, new RevisionContentProvider(model)),
    vscode.workspace.registerTextDocumentContentProvider(LOCAL_SCHEME, new LocalSnapshotProvider()),
    vscode.window.registerFileDecorationProvider(new StatusDecorationProvider()),
    vscode.window.registerWebviewViewProvider('stormGit.commitMessage', commitView, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('stormGit.log', logView, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('stormGit.branchesView', branchesView, { webviewOptions: { retainContextWhenHidden: true } }),
  );

  // ---- branch widget (PhpStorm puts it in the title bar; the far-left status bar is the closest VS Code allows)
  const branchItem = vscode.window.createStatusBarItem('stormGit.branch', vscode.StatusBarAlignment.Left, 10000);
  branchItem.name = 'Storm Git Branch';
  branchItem.command = 'stormGit.branches';
  context.subscriptions.push(branchItem);
  model.onDidChange(() => {
    if (!model.repo) return branchItem.hide();
    const label = model.branch ?? (model.headShort ? `(${model.headShort})` : 'no commits');
    const state = model.state !== 'normal' ? ` · ${model.state}` : '';
    branchItem.text = `$(git-branch) ${model.repos.length > 1 ? model.repo.name + ' · ' : ''}${label}${state} $(chevron-down)`;
    branchItem.tooltip = `${model.repo.name}: ${label}\nClick to open Git Branches`;
    branchItem.show();
  });

  // ---- refresh triggers
  const watcher = vscode.workspace.createFileSystemWatcher('**/*');
  const onFs = (uri: vscode.Uri) => {
    const p = uri.fsPath;
    if (!model.repo) return;
    if (p.includes(`${path.sep}.git${path.sep}`)) {
      // Only react to the parts of .git that change visible state
      if (!/[\\/]\.git[\\/](index|HEAD|MERGE_HEAD|refs[\\/].*|rebase-(merge|apply).*)$/.test(p)) return;
    }
    model.scheduleRefresh();
  };
  watcher.onDidChange(onFs);
  watcher.onDidCreate(onFs);
  watcher.onDidDelete(onFs);
  context.subscriptions.push(
    watcher,
    vscode.workspace.onDidSaveTextDocument(() => model.scheduleRefresh(200)),
    vscode.window.onDidChangeWindowState((s) => s.focused && model.scheduleRefresh(100)),
    vscode.workspace.onDidChangeWorkspaceFolders(() => model.init()),
  );

  // ---- helpers to resolve command arguments (tree selection, explorer URI, or active editor)
  const selectedChanges = (node?: ChangesNode, nodes?: ChangesNode[]): Change[] => {
    const list = nodes?.length ? nodes : node ? [node] : changes.view.selection;
    const out = new Map<string, Change>();
    for (const n of list) for (const c of changes.filesUnder(n)) out.set(c.path, c);
    return [...out.values()];
  };
  const fileArg = (arg?: unknown): vscode.Uri | undefined => {
    if (arg instanceof vscode.Uri) return arg.scheme === 'file' ? arg : vscode.Uri.file(arg.fsPath);
    if (arg && typeof arg === 'object' && 'type' in arg && (arg as ChangesNode).type === 'file' && model.repo)
      return vscode.Uri.file(model.repo.abs((arg as Extract<ChangesNode, { type: 'file' }>).change.path));
    const doc = vscode.window.activeTextEditor?.document;
    if (doc?.uri.scheme === 'file') return doc.uri;
    return undefined;
  };
  const changesForUri = (uri: vscode.Uri): Change[] => {
    if (!model.repo) return [];
    const rel = model.repo.rel(uri.fsPath);
    return model.changes.filter((c) => c.path === rel || c.path.startsWith(rel + '/'));
  };

  const reg = (id: string, fn: (...args: any[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  reg('stormGit.refresh', () => model.refresh());
  reg('stormGit.generateCommitMessage', async () => {
    await vscode.commands.executeCommand('stormGit.commitMessage.focus');
    await commitView.generate();
  });
  reg('stormGit.commit', async () => {
    await vscode.commands.executeCommand('stormGit.changes.focus');
    commitView.requestCommit(false);
  });
  reg('stormGit.commitAndPush', async () => {
    await vscode.commands.executeCommand('stormGit.changes.focus');
    commitView.requestCommit(true);
  });

  // changelists
  reg('stormGit.newChangelist', async () => {
    const name = await vscode.window.showInputBox({ title: 'New Changelist', prompt: 'Name' });
    if (!name) return;
    const comment = await vscode.window.showInputBox({ title: 'New Changelist', prompt: 'Comment (optional)' });
    const active = await vscode.window.showQuickPick(['Yes', 'No'], { title: 'Set as active changelist?' });
    model.addList(name, comment || undefined, active === 'Yes');
  });
  reg('stormGit.setActiveChangelist', (node?: ChangesNode) => node?.type === 'list' && model.setActive(node.list.id));
  reg('stormGit.renameChangelist', async (node?: ChangesNode) => {
    if (node?.type !== 'list') return;
    const name = await vscode.window.showInputBox({ title: 'Edit Changelist', value: node.list.name });
    if (!name) return;
    const comment = await vscode.window.showInputBox({ title: 'Comment', value: node.list.comment ?? '' });
    model.renameList(node.list.id, name, comment || undefined);
  });
  reg('stormGit.deleteChangelist', async (node?: ChangesNode) => {
    if (node?.type !== 'list') return;
    const n = model.changesIn(node.list.id).length;
    if (n) {
      const ok = await vscode.window.showWarningMessage(`Delete '${node.list.name}'? Its ${n} file(s) move to the active changelist.`, { modal: true }, 'Delete');
      if (!ok) return;
    }
    model.deleteList(node.list.id);
  });
  reg('stormGit.moveToChangelist', async (node?: ChangesNode, nodes?: ChangesNode[]) => {
    const files = selectedChanges(node, nodes).filter((c) => c.kind !== 'untracked' && c.kind !== 'conflict');
    if (!files.length) return;
    const items = [
      ...model.lists.map((l) => ({ label: l.name, description: l.id === model.activeList ? 'active' : '', id: l.id })),
      { label: '$(add) New Changelist...', description: '', id: '' },
    ];
    const pick = await vscode.window.showQuickPick(items, { title: `Move ${files.length} file(s) to Another Changelist` });
    if (!pick) return;
    let id = pick.id;
    if (!id) {
      const name = await vscode.window.showInputBox({ title: 'New Changelist', prompt: 'Name' });
      if (!name) return;
      id = model.addList(name).id;
    }
    model.move(files.map((c) => c.path), id);
  });

  // files
  reg('stormGit.showDiff', (node?: ChangesNode) => {
    const c = node?.type === 'file' ? node.change : selectedChanges()[0];
    if (c && model.repo) return showChangeDiff(model.repo, c);
  });
  reg('stormGit.openFile', (node?: ChangesNode) => {
    if (node?.type === 'file' && model.repo) return vscode.window.showTextDocument(vscode.Uri.file(model.repo.abs(node.change.path)));
  });
  reg('stormGit.rollback', (arg?: ChangesNode | vscode.Uri, nodes?: ChangesNode[] | vscode.Uri[]) => {
    let files: Change[];
    if (arg instanceof vscode.Uri) {
      const uris = (nodes as vscode.Uri[] | undefined)?.length ? (nodes as vscode.Uri[]) : [arg];
      files = uris.flatMap(changesForUri);
    } else if (arg || changes.view.selection.length) files = selectedChanges(arg, nodes as ChangesNode[]);
    else files = model.includedChanges();
    if (!arg && !changes.view.selection.length && !files.length) {
      const uri = fileArg();
      if (uri) files = changesForUri(uri);
    }
    return ops.confirmAndRollback(model, files);
  });
  const unversionedPaths = (arg?: ChangesNode | vscode.Uri, nodes?: (ChangesNode | vscode.Uri)[]): string[] => {
    const args = nodes?.length ? nodes : arg ? [arg] : changes.view.selection;
    const out: string[] = [];
    for (const a of args) {
      if (a instanceof vscode.Uri) {
        if (model.repo) out.push(...changesForUri(a).filter((c) => c.kind === 'untracked').map((c) => c.path));
      } else out.push(...changes.filesUnder(a).filter((c) => c.kind === 'untracked').map((c) => c.path));
    }
    if (!args.length) {
      const uri = fileArg();
      if (uri) out.push(...changesForUri(uri).filter((c) => c.kind === 'untracked').map((c) => c.path));
    }
    return out;
  };
  reg('stormGit.addToVcs', (a?: ChangesNode | vscode.Uri, n?: (ChangesNode | vscode.Uri)[]) => ops.addToVcs(model, unversionedPaths(a, n)));
  reg('stormGit.ignore', (a?: ChangesNode | vscode.Uri, n?: (ChangesNode | vscode.Uri)[]) => ops.addToGitignore(model, unversionedPaths(a, n)));
  reg('stormGit.deleteUnversioned', (a?: ChangesNode, n?: ChangesNode[]) => ops.deleteFiles(model, unversionedPaths(a, n)));

  // shelf
  reg('stormGit.shelve', (node?: ChangesNode, nodes?: ChangesNode[]) => {
    const files = node || changes.view.selection.length ? selectedChanges(node, nodes) : model.includedChanges();
    const name = node?.type === 'list' ? node.list.name : model.listName(model.activeList);
    return shelf.shelve(files, name);
  });
  const shelfEntry = async (node?: ShelfNode) => {
    if (node) return node.entry;
    const entries = shelf.entries();
    const pick = await vscode.window.showQuickPick(
      entries.map((e) => ({ label: e.name, description: `${e.files.length} file(s) · ${new Date(e.date).toLocaleString()}`, e })),
      { title: 'Unshelve' },
    );
    return pick?.e;
  };
  reg('stormGit.unshelve', async (node?: ShelfNode) => {
    const e = await shelfEntry(node);
    if (e) await shelf.unshelve(e);
  });
  reg('stormGit.showShelf', async (node?: ShelfNode) => {
    const e = await shelfEntry(node);
    if (e) await shelf.showPatch(e, node?.type === 'file' ? node.file : undefined);
  });
  reg('stormGit.deleteShelf', async (node?: ShelfNode) => {
    const e = await shelfEntry(node);
    if (!e) return;
    const ok = await vscode.window.showWarningMessage(`Delete shelved changes '${e.name}'?`, { modal: true }, 'Delete');
    if (ok) await shelf.remove(e);
  });

  // branches & remote
  initFavorites(context.workspaceState);
  // The status bar widget opens the sidebar Branches view (cascading menus); the quick-pick version stays available.
  reg('stormGit.branches', () => branchesView.focus());
  reg('stormGit.branchesQuickPick', () => branchesPopup(model, logView));
  reg('stormGit.newBranch', async () => {
    try {
      await newBranch(model, 'HEAD');
    } finally {
      await model.refresh();
    }
  });
  reg('stormGit.updateProject', () => ops.updateProject(model));
  reg('stormGit.push', () => ops.push(model));
  reg('stormGit.fetch', () => ops.fetchAll(model));
  reg('stormGit.stash', () => ops.stash(model));
  reg('stormGit.unstash', () => ops.unstash(model));
  reg('stormGit.resolveConflicts', (node?: ChangesNode) => ops.resolveConflicts(model, node?.type === 'file' ? node.change : undefined));

  // history
  reg('stormGit.showLog', (opts?: { hash?: string; branch?: string }) => logView.show({ hash: opts?.hash, branch: opts?.branch }));
  reg('stormGit.showFileHistory', (arg?: vscode.Uri | ChangesNode) => {
    const uri = fileArg(arg);
    if (!uri || !model.repo) return;
    return logView.show({ path: model.repo.rel(uri.fsPath) });
  });
  reg('stormGit.annotate', (arg?: vscode.Uri | { uri: vscode.Uri }) => {
    // From the line-number context menu VS Code passes { uri, lineNumber }
    const uri = arg instanceof vscode.Uri ? arg : arg && 'uri' in arg ? arg.uri : undefined;
    const editor = uri ? vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri.toString()) : vscode.window.activeTextEditor;
    return blame.toggle(editor ?? vscode.window.activeTextEditor);
  });
  const compareWith = async (arg: vscode.Uri | undefined, title: string) => {
    const uri = fileArg(arg);
    const repo = model.repo;
    if (!uri || !repo) return;
    const ref = await pickRevision(repo, title);
    if (!ref) return;
    const rel = repo.rel(uri.fsPath);
    await vscode.commands.executeCommand('vscode.diff', revUri(repo, rel, ref), uri, `${path.basename(rel)} (${ref} ↔ Local)`);
  };
  const history = new HistoryPanels(model, context);
  // When a History panel has focus there is no active text editor: fall back to the last file editor used.
  let lastFileEditor = vscode.window.activeTextEditor;
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((e) => {
      if (e?.document.uri.scheme === 'file') lastFileEditor = e;
    }),
  );
  const historyEditor = (arg?: vscode.Uri) => {
    const active = vscode.window.activeTextEditor?.document.uri.scheme === 'file' ? vscode.window.activeTextEditor : lastFileEditor ?? vscode.window.activeTextEditor;
    if (!(arg instanceof vscode.Uri) || active?.document.uri.toString() === arg.toString()) return active;
    return vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === arg.toString());
  };
  reg('stormGit.selectionHistory', async (arg?: vscode.Uri) => {
    const ed = historyEditor(arg);
    if (!ed && arg instanceof vscode.Uri) await vscode.window.showTextDocument(arg);
    return history.show('git', ed ?? vscode.window.activeTextEditor);
  });
  reg('stormGit.localHistory', async (arg?: vscode.Uri) => {
    const ed = historyEditor(arg);
    if (!ed && arg instanceof vscode.Uri) await vscode.window.showTextDocument(arg);
    return history.show('local', ed ?? vscode.window.activeTextEditor);
  });
  reg('stormGit.compareWithBranch', (arg?: vscode.Uri) => compareWith(arg, 'Compare with Branch'));
  reg('stormGit.compareWithRevision', (arg?: vscode.Uri) => compareWith(arg, 'Compare with Revision (branch, tag or hash)'));

  reg('stormGit.resetState', async () => {
    const ok = await vscode.window.showWarningMessage(
      'Reset Storm Git to its defaults?',
      {
        modal: true,
        detail:
          'This clears changelists, favorite branches, the chosen AI agent, the remembered repository and all Storm Git settings, then reloads the window. Your files, commits and branches are not touched.',
      },
      'Reset',
    );
    if (ok !== 'Reset') return;
    for (const memento of [context.globalState, context.workspaceState]) {
      for (const key of memento.keys()) await memento.update(key, undefined);
    }
    const props = Object.keys(context.extension.packageJSON.contributes?.configuration?.properties ?? {});
    const config = vscode.workspace.getConfiguration();
    for (const key of props) {
      for (const target of [vscode.ConfigurationTarget.Global, vscode.ConfigurationTarget.Workspace]) {
        await Promise.resolve(config.update(key, undefined, target)).catch(() => undefined);
      }
    }
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
  });

  reg('stormGit.selectRepository', async () => {
    if (model.repos.length < 2) {
      vscode.window.showInformationMessage(model.repo ? `Only one repository: ${model.repo.root}` : 'No Git repositories found.');
      return;
    }
    const pick = await vscode.window.showQuickPick(
      model.repos.map((r) => ({ label: r.name, description: r.root, r })),
      { title: 'Select Repository' },
    );
    if (pick) model.setRepo(pick.r);
  });

  // VCS operations popup (Ctrl+V on macOS / Alt+` elsewhere)
  reg('stormGit.vcsOperations', async () => {
    const state = model.repo?.state() ?? 'normal';
    type Op = vscode.QuickPickItem & { cmd?: string; run?: () => unknown };
    const items: Op[] = [];
    if (state === 'rebasing')
      items.push(
        { label: '$(debug-continue) Continue Rebase', run: () => ops.runStateCommand(model, ['rebase', '--continue']) },
        { label: '$(debug-step-over) Skip Commit', run: () => ops.runStateCommand(model, ['rebase', '--skip']) },
        { label: '$(close) Abort Rebase', run: () => ops.runStateCommand(model, ['rebase', '--abort']) },
        { label: '', kind: vscode.QuickPickItemKind.Separator },
      );
    if (state === 'merging')
      items.push({ label: '$(close) Abort Merge', run: () => ops.runStateCommand(model, ['merge', '--abort']) }, { label: '', kind: vscode.QuickPickItemKind.Separator });
    if (state === 'cherry-picking')
      items.push({ label: '$(close) Abort Cherry-Pick', run: () => ops.runStateCommand(model, ['cherry-pick', '--abort']) }, { label: '', kind: vscode.QuickPickItemKind.Separator });
    items.push(
      { label: '$(check) Commit...', cmd: 'stormGit.commit' },
      { label: '$(sparkle) Generate Commit Message', cmd: 'stormGit.generateCommitMessage' },
      { label: '$(arrow-up) Push...', cmd: 'stormGit.push' },
      { label: '$(arrow-down) Update Project...', cmd: 'stormGit.updateProject' },
      { label: '$(cloud-download) Fetch', cmd: 'stormGit.fetch' },
      { label: '', kind: vscode.QuickPickItemKind.Separator },
      { label: '$(git-branch) Branches...', cmd: 'stormGit.branches' },
      { label: '$(history) Show Git Log', cmd: 'stormGit.showLog' },
      { label: '$(history) Show History for Current File', cmd: 'stormGit.showFileHistory' },
      { label: '$(person) Annotate with Git Blame', cmd: 'stormGit.annotate' },
      { label: '$(git-compare) Compare with Branch...', cmd: 'stormGit.compareWithBranch' },
      { label: '', kind: vscode.QuickPickItemKind.Separator },
      { label: '$(discard) Rollback...', cmd: 'stormGit.rollback' },
      { label: '$(archive) Shelve Changes...', cmd: 'stormGit.shelve' },
      { label: '$(debug-step-out) Unshelve...', cmd: 'stormGit.unshelve' },
      { label: '$(inbox) Stash Changes...', cmd: 'stormGit.stash' },
      { label: '$(inbox) Unstash Changes...', cmd: 'stormGit.unstash' },
      { label: '$(git-merge) Resolve Conflicts...', cmd: 'stormGit.resolveConflicts' },
    );
    const pick = await vscode.window.showQuickPick(items, { title: 'VCS Operations' });
    if (pick?.run) await pick.run();
    else if (pick?.cmd) await vscode.commands.executeCommand(pick.cmd);
  });

  await model.init();
  // Exposed for diagnostics and tests.
  return { model };
}

export function deactivate() {}
