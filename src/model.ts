import * as vscode from 'vscode';
import { Change, Repository, RepoState } from './git';

export interface Changelist {
  id: string;
  name: string;
  comment?: string;
}

interface PersistedLists {
  lists: Changelist[];
  active: string;
  assign: Record<string, string>;
  excluded: string[];
}

const DEFAULT_LIST: Changelist = { id: 'default', name: 'Changes' };

/**
 * Holds the current repository, its working tree changes, and the
 * JetBrains-style changelists those changes are grouped into.
 */
export class Model implements vscode.Disposable {
  repos: Repository[] = [];
  repo?: Repository;
  changes: Change[] = [];
  branch?: string;
  headShort?: string;
  state: RepoState = 'normal';

  lists: Changelist[] = [{ ...DEFAULT_LIST }];
  activeList = DEFAULT_LIST.id;
  private assign: Record<string, string> = {};
  /** Paths the user explicitly unchecked (everything else in the active list is included by default). */
  private excluded = new Set<string>();
  /** Unversioned files the user checked for inclusion. */
  private includedUnversioned = new Set<string>();
  /** Files from non-active lists that the user checked. */
  private extraIncluded = new Set<string>();

  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;

  private refreshing?: Promise<void>;
  private pending = false;
  private timer?: NodeJS.Timeout;

  constructor(private readonly memento: vscode.Memento) {}

  dispose() {
    this.emitter.dispose();
    if (this.timer) clearTimeout(this.timer);
  }

  async init(): Promise<void> {
    const repos: Repository[] = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const repo = await Repository.open(folder.uri.fsPath);
      if (repo && !repos.some((r) => r.root === repo.root)) repos.push(repo);
    }
    this.repos = repos;
    const last = this.memento.get<string>('stormGit.lastRepo');
    this.setRepo(repos.find((r) => r.root === last) ?? repos[0]);
  }

  setRepo(repo: Repository | undefined) {
    this.repo = repo;
    vscode.commands.executeCommand('setContext', 'stormGit.hasRepo', !!repo);
    if (repo) this.memento.update('stormGit.lastRepo', repo.root);
    this.loadLists();
    this.changes = [];
    void this.refresh();
  }

  // ---------- persistence ----------

  private key() {
    return `stormGit.changelists:${this.repo?.root ?? ''}`;
  }

  private loadLists() {
    const s = this.memento.get<PersistedLists>(this.key());
    this.lists = s?.lists?.length ? s.lists : [{ ...DEFAULT_LIST }];
    this.activeList = s && this.lists.some((l) => l.id === s.active) ? s.active : this.lists[0].id;
    this.assign = s?.assign ?? {};
    this.excluded = new Set(s?.excluded ?? []);
    this.includedUnversioned.clear();
  }

  private saveLists() {
    const data: PersistedLists = { lists: this.lists, active: this.activeList, assign: this.assign, excluded: [...this.excluded] };
    void this.memento.update(this.key(), data);
  }

  // ---------- refresh ----------

  scheduleRefresh(delay = 400) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), delay);
  }

  async refresh(): Promise<void> {
    if (this.refreshing) {
      this.pending = true;
      return this.refreshing;
    }
    this.refreshing = this.doRefresh().finally(() => {
      this.refreshing = undefined;
      if (this.pending) {
        this.pending = false;
        void this.refresh();
      }
    });
    return this.refreshing;
  }

  private async doRefresh() {
    const repo = this.repo;
    if (!repo) {
      this.changes = [];
      this.emitter.fire();
      return;
    }
    try {
      const [changes, branch, head] = await Promise.all([repo.status(), repo.currentBranch(), repo.headShort()]);
      if (repo !== this.repo) return;
      this.changes = changes;
      this.branch = branch;
      this.headShort = head;
      this.state = repo.state();
      this.reconcile();
    } catch (e) {
      console.error('[storm-git] refresh failed', e);
    }
    this.emitter.fire();
  }

  /** Assign new changes to the active list and forget files that are no longer changed. */
  private reconcile() {
    const listIds = new Set(this.lists.map((l) => l.id));
    const tracked = new Set<string>();
    for (const c of this.changes) {
      if (c.kind === 'untracked' || c.kind === 'conflict') continue;
      tracked.add(c.path);
      if (!this.assign[c.path] || !listIds.has(this.assign[c.path])) this.assign[c.path] = this.activeList;
    }
    for (const p of Object.keys(this.assign)) if (!tracked.has(p)) delete this.assign[p];
    for (const p of [...this.excluded]) if (!tracked.has(p)) this.excluded.delete(p);
    const untracked = new Set(this.changes.filter((c) => c.kind === 'untracked').map((c) => c.path));
    for (const p of [...this.includedUnversioned]) if (!untracked.has(p)) this.includedUnversioned.delete(p);
    this.saveLists();
  }

  // ---------- queries ----------

  listOf(c: Change): string | undefined {
    return this.assign[c.path];
  }

  changesIn(listId: string): Change[] {
    return this.changes.filter((c) => c.kind !== 'untracked' && c.kind !== 'conflict' && this.assign[c.path] === listId);
  }

  unversioned(): Change[] {
    return this.changes.filter((c) => c.kind === 'untracked');
  }

  conflicts(): Change[] {
    return this.changes.filter((c) => c.kind === 'conflict');
  }

  isIncluded(c: Change): boolean {
    if (c.kind === 'untracked') return this.includedUnversioned.has(c.path);
    if (c.kind === 'conflict') return false;
    return this.assign[c.path] === this.activeList ? !this.excluded.has(c.path) : this.extraIncluded.has(c.path);
  }

  setIncluded(c: Change, included: boolean) {
    if (c.kind === 'untracked') {
      if (included) this.includedUnversioned.add(c.path);
      else this.includedUnversioned.delete(c.path);
    } else if (this.assign[c.path] === this.activeList) {
      if (included) this.excluded.delete(c.path);
      else this.excluded.add(c.path);
    } else {
      this.excluded.delete(c.path);
      if (included) this.extraIncluded.add(c.path);
      else this.extraIncluded.delete(c.path);
    }
  }

  includedChanges(): Change[] {
    return this.changes.filter((c) => this.isIncluded(c));
  }

  fireChanged() {
    this.saveLists();
    this.emitter.fire();
  }

  // ---------- changelist operations ----------

  addList(name: string, comment?: string, makeActive = false): Changelist {
    const list = { id: `cl-${Date.now().toString(36)}`, name, comment };
    this.lists.push(list);
    if (makeActive) this.activeList = list.id;
    this.fireChanged();
    return list;
  }

  renameList(id: string, name: string, comment?: string) {
    const l = this.lists.find((x) => x.id === id);
    if (l) {
      l.name = name;
      l.comment = comment;
    }
    this.fireChanged();
  }

  deleteList(id: string) {
    if (id === this.activeList || this.lists.length === 1) return;
    this.lists = this.lists.filter((l) => l.id !== id);
    for (const p of Object.keys(this.assign)) if (this.assign[p] === id) this.assign[p] = this.activeList;
    this.fireChanged();
  }

  setActive(id: string) {
    this.activeList = id;
    this.extraIncluded.clear();
    this.fireChanged();
  }

  move(paths: string[], listId: string) {
    for (const p of paths) {
      this.assign[p] = listId;
      this.excluded.delete(p);
      this.extraIncluded.delete(p);
    }
    this.fireChanged();
  }

  listName(id: string): string {
    return this.lists.find((l) => l.id === id)?.name ?? id;
  }
}
