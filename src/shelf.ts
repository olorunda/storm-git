import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Change } from './git';
import { Model } from './model';
import { pathsOf, rollback } from './operations';
import { showError } from './util';

export interface ShelfEntry {
  id: string;
  name: string;
  date: number;
  branch?: string;
  files: string[];
}

export type ShelfNode = { type: 'shelf'; entry: ShelfEntry } | { type: 'file'; entry: ShelfEntry; file: string };

/**
 * PhpStorm-style Shelf: changes are saved as patches inside .git/storm-git-shelf
 * and removed from the working tree; they can be unshelved later, on any branch.
 */
export class Shelf implements vscode.TreeDataProvider<ShelfNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<ShelfNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly view: vscode.TreeView<ShelfNode>;

  constructor(private readonly model: Model) {
    this.view = vscode.window.createTreeView('stormGit.shelf', { treeDataProvider: this, canSelectMany: true });
    model.onDidChange(() => this.emitter.fire(undefined));
  }

  dispose() {
    this.view.dispose();
    this.emitter.dispose();
  }

  private dir(): string | undefined {
    return this.model.repo ? path.join(this.model.repo.gitDir, 'storm-git-shelf') : undefined;
  }

  entries(): ShelfEntry[] {
    const dir = this.dir();
    if (!dir || !fs.existsSync(dir)) return [];
    const res: ShelfEntry[] = [];
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        res.push(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
      } catch {
        /* ignore broken entry */
      }
    }
    return res.sort((a, b) => b.date - a.date);
  }

  getChildren(node?: ShelfNode): ShelfNode[] {
    if (!node) return this.entries().map((entry) => ({ type: 'shelf', entry }));
    if (node.type === 'shelf') return node.entry.files.map((file) => ({ type: 'file', entry: node.entry, file }));
    return [];
  }

  getTreeItem(node: ShelfNode): vscode.TreeItem {
    if (node.type === 'shelf') {
      const item = new vscode.TreeItem(node.entry.name, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `shelf:${node.entry.id}`;
      item.description = `${node.entry.files.length} file(s) · ${new Date(node.entry.date).toLocaleString()}`;
      item.tooltip = `Shelved from ${node.entry.branch ?? 'detached HEAD'}`;
      item.iconPath = new vscode.ThemeIcon('archive');
      item.contextValue = 'shelf';
      return item;
    }
    const abs = this.model.repo ? this.model.repo.abs(node.file) : node.file;
    const item = new vscode.TreeItem(vscode.Uri.file(abs), vscode.TreeItemCollapsibleState.None);
    item.id = `shelf:${node.entry.id}:${node.file}`;
    item.label = path.basename(node.file);
    item.description = path.dirname(node.file) === '.' ? '' : path.dirname(node.file);
    item.contextValue = 'shelfFile';
    item.command = { command: 'stormGit.showShelf', title: 'Show Patch', arguments: [node] };
    return item;
  }

  async shelve(changes: Change[], defaultName: string) {
    const repo = this.model.repo;
    const dir = this.dir();
    if (!repo || !dir) return;
    changes = changes.filter((c) => c.kind !== 'conflict');
    if (!changes.length) {
      vscode.window.showInformationMessage('Select changes to shelve.');
      return;
    }
    if (!(await repo.hasHead())) {
      vscode.window.showWarningMessage('Shelving requires at least one commit.');
      return;
    }
    const name = await vscode.window.showInputBox({ title: `Shelve ${changes.length} file(s)`, prompt: 'Shelf name', value: defaultName });
    if (!name) return;
    try {
      const untracked = changes.filter((c) => c.kind === 'untracked').map((c) => c.path);
      // intent-to-add makes untracked files show up in `git diff HEAD`
      if (untracked.length) await repo.exec(['add', '-N', '--', ...untracked]);
      const paths = pathsOf(changes);
      const patch = await repo.exec(['diff', 'HEAD', '--binary', '-M', '--', ...paths]);
      if (!patch.trim()) {
        vscode.window.showInformationMessage('No changes to shelve.');
        return;
      }
      await fs.promises.mkdir(dir, { recursive: true });
      const entry: ShelfEntry = { id: Date.now().toString(36), name, date: Date.now(), branch: this.model.branch, files: changes.map((c) => c.path) };
      await fs.promises.writeFile(path.join(dir, `${entry.id}.patch`), patch);
      await fs.promises.writeFile(path.join(dir, `${entry.id}.json`), JSON.stringify(entry, null, 2));
      const asTracked: Change[] = changes.map((c) => (c.kind === 'untracked' ? { ...c, kind: 'added' } : c));
      await rollback(repo, asTracked, true);
      vscode.window.setStatusBarMessage(`$(archive) Shelved ${changes.length} file(s) as "${name}"`, 5000);
    } catch (e) {
      await showError('Shelve failed', e);
    }
    await this.model.refresh();
  }

  async unshelve(entry: ShelfEntry) {
    const repo = this.model.repo;
    const dir = this.dir();
    if (!repo || !dir) return;
    const patchFile = path.join(dir, `${entry.id}.patch`);
    try {
      try {
        await repo.exec(['apply', '--whitespace=nowarn', patchFile]);
      } catch {
        // Fall back to a 3-way merge; leaves conflict markers if needed.
        await repo.exec(['apply', '--3way', '--whitespace=nowarn', patchFile]);
      }
      if (vscode.workspace.getConfiguration('stormGit').get('removeShelfAfterUnshelve', true)) await this.remove(entry);
      vscode.window.setStatusBarMessage(`Unshelved "${entry.name}"`, 5000);
    } catch (e) {
      await showError('Unshelve failed', e);
    }
    await this.model.refresh();
    if (this.model.conflicts().length) {
      const pick = await vscode.window.showWarningMessage('Unshelving produced conflicts.', 'Resolve Conflicts...');
      if (pick) await vscode.commands.executeCommand('stormGit.resolveConflicts');
    }
  }

  async showPatch(entry: ShelfEntry, file?: string) {
    const dir = this.dir();
    if (!dir) return;
    let content = await fs.promises.readFile(path.join(dir, `${entry.id}.patch`), 'utf8');
    if (file) {
      const chunks = content.split(/^(?=diff --git )/m);
      content = chunks.filter((c) => c.includes(` b/${file}\n`) || c.startsWith(`diff --git a/${file} `)).join('') || content;
    }
    const doc = await vscode.workspace.openTextDocument({ content, language: 'diff' });
    await vscode.window.showTextDocument(doc, { preview: true });
  }

  async remove(entry: ShelfEntry) {
    const dir = this.dir();
    if (!dir) return;
    await fs.promises.rm(path.join(dir, `${entry.id}.patch`), { force: true });
    await fs.promises.rm(path.join(dir, `${entry.id}.json`), { force: true });
    this.emitter.fire(undefined);
  }
}
