import * as path from 'path';
import * as vscode from 'vscode';
import { Change } from './git';
import { Changelist, Model } from './model';
import { statusUri } from './uris';

export type ChangesNode =
  | { type: 'list'; list: Changelist }
  | { type: 'group'; group: 'unversioned' | 'conflicts' }
  | { type: 'file'; change: Change; group: 'list' | 'unversioned' | 'conflicts' };

export class ChangesTreeProvider implements vscode.TreeDataProvider<ChangesNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<ChangesNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly view: vscode.TreeView<ChangesNode>;
  private disposables: vscode.Disposable[] = [];

  constructor(private readonly model: Model) {
    this.view = vscode.window.createTreeView('stormGit.changes', {
      treeDataProvider: this,
      canSelectMany: true,
      showCollapseAll: true,
      // We propagate list <-> file checks ourselves so unchecking one file doesn't uncheck the whole list.
      manageCheckboxStateManually: true,
    });
    this.disposables.push(
      this.view,
      model.onDidChange(() => this.update()),
      this.view.onDidChangeCheckboxState((e) => {
        for (const [node, state] of e.items) {
          const checked = state === vscode.TreeItemCheckboxState.Checked;
          for (const c of this.filesUnder(node)) this.model.setIncluded(c, checked);
        }
        this.model.fireChanged();
      }),
    );
  }

  dispose() {
    this.disposables.forEach((d) => d.dispose());
    this.emitter.dispose();
  }

  private update() {
    const n = this.model.changes.length;
    this.view.badge = n ? { value: n, tooltip: `${n} changed file(s)` } : undefined;
    const m = this.model;
    const branch = m.branch ?? (m.headShort ? `detached at ${m.headShort}` : '');
    const state = m.state !== 'normal' ? ` · ${m.state.toUpperCase()}` : '';
    this.view.description = m.repo ? `${m.repos.length > 1 ? m.repo.name + ' · ' : ''}${branch}${state}` : '';
    this.emitter.fire(undefined);
  }

  filesUnder(node: ChangesNode): Change[] {
    switch (node.type) {
      case 'file':
        return [node.change];
      case 'list':
        return this.model.changesIn(node.list.id);
      case 'group':
        return node.group === 'unversioned' ? this.model.unversioned() : this.model.conflicts();
    }
  }

  getChildren(node?: ChangesNode): ChangesNode[] {
    const m = this.model;
    if (!m.repo) return [];
    if (!node) {
      const roots: ChangesNode[] = [];
      const conflicts = m.conflicts();
      if (conflicts.length) roots.push({ type: 'group', group: 'conflicts' });
      // Active list first, like PhpStorm
      const lists = [...m.lists].sort((a, b) => (a.id === m.activeList ? -1 : b.id === m.activeList ? 1 : 0));
      for (const list of lists) roots.push({ type: 'list', list });
      if (m.unversioned().length) roots.push({ type: 'group', group: 'unversioned' });
      return roots;
    }
    if (node.type === 'file') return [];
    const group = node.type === 'list' ? 'list' : node.group;
    return this.filesUnder(node)
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((change) => ({ type: 'file', change, group }) as ChangesNode);
  }

  getTreeItem(node: ChangesNode): vscode.TreeItem {
    const m = this.model;
    if (node.type === 'list') {
      const files = m.changesIn(node.list.id);
      const active = node.list.id === m.activeList;
      const item = new vscode.TreeItem(node.list.name, files.length || active ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `list:${node.list.id}`;
      item.description = `${files.length} file${files.length === 1 ? '' : 's'}${active ? ' · active' : ''}`;
      item.tooltip = node.list.comment || node.list.name;
      item.iconPath = new vscode.ThemeIcon(active ? 'list-selection' : 'list-unordered');
      item.contextValue = active ? 'changelist-active' : 'changelist';
      if (files.length) item.checkboxState = this.aggregate(files);
      return item;
    }
    if (node.type === 'group') {
      const files = this.filesUnder(node);
      const unv = node.group === 'unversioned';
      const item = new vscode.TreeItem(unv ? 'Unversioned Files' : 'Merge Conflicts', vscode.TreeItemCollapsibleState.Expanded);
      item.id = `group:${node.group}`;
      item.description = `${files.length} file${files.length === 1 ? '' : 's'}`;
      item.iconPath = new vscode.ThemeIcon(unv ? 'question' : 'warning', unv ? undefined : new vscode.ThemeColor('list.errorForeground'));
      item.contextValue = unv ? 'unversionedGroup' : 'conflictGroup';
      if (unv) item.checkboxState = this.aggregate(files);
      return item;
    }
    const c = node.change;
    const abs = m.repo!.abs(c.path);
    const item = new vscode.TreeItem(statusUri(abs, c.kind), vscode.TreeItemCollapsibleState.None);
    item.id = `file:${node.group}:${c.path}`;
    item.label = path.basename(c.path);
    const dir = path.dirname(c.path);
    item.description = c.origPath ? `${dir === '.' ? '' : dir}  ← ${c.origPath}` : dir === '.' ? '' : dir;
    item.tooltip = `${c.path}\n${c.kind}${c.origPath ? ` from ${c.origPath}` : ''}`;
    item.contextValue = node.group === 'unversioned' ? 'unversioned' : node.group === 'conflicts' ? 'conflict' : 'change';
    if (node.group !== 'conflicts') {
      item.checkboxState = m.isIncluded(c) ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
    }
    item.command =
      node.group === 'conflicts'
        ? { command: 'stormGit.resolveConflicts', title: 'Resolve', arguments: [node] }
        : { command: 'stormGit.showDiff', title: 'Show Diff', arguments: [node] };
    return item;
  }

  private aggregate(files: Change[]): vscode.TreeItemCheckboxState {
    return files.length > 0 && files.every((c) => this.model.isIncluded(c))
      ? vscode.TreeItemCheckboxState.Checked
      : vscode.TreeItemCheckboxState.Unchecked;
  }
}
