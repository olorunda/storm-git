import * as vscode from 'vscode';
import { parseNameStatus } from './git';
import { Model } from './model';
import { checkout, diffWithWorkingTree, LogOpener, newBranch } from './branches';
import { revUri, showRevisionDiff } from './uris';
import { nonce, showError } from './util';

interface Filter {
  branch: string;
  text: string;
  author: string;
  path: string;
}

interface Commit {
  hash: string;
  parents: string[];
  author: string;
  email: string;
  date: number;
  refs: string;
  subject: string;
}

type Segment = [number, number, number, number, number]; // x1 lane, y1 (0|.5|1), x2 lane, y2, color

interface GraphRow {
  col: number;
  color: number;
  segs: Segment[];
  width: number;
}

/** Incremental lane assignment for the commit graph. */
export class GraphBuilder {
  private lanes: (string | null)[] = [];
  private colors: number[] = [];
  private nextColor = 0;

  add(c: Commit): GraphRow {
    const before = this.lanes.slice();
    const beforeColors = this.colors.slice();
    let col = before.indexOf(c.hash);
    let color: number;
    if (col === -1) {
      col = this.lanes.indexOf(null);
      if (col === -1) {
        col = this.lanes.length;
        this.lanes.push(null);
      }
      color = this.nextColor++;
    } else color = beforeColors[col];

    const segs: Segment[] = [];
    for (let i = 0; i < before.length; i++) {
      if (before[i] === c.hash) {
        segs.push([i, 0, col, 0.5, beforeColors[i]]);
        this.lanes[i] = null;
      }
    }
    this.lanes[col] = c.parents[0] ?? null;
    this.colors[col] = color;
    if (c.parents[0]) segs.push([col, 0.5, col, 1, color]);
    for (const p of c.parents.slice(1)) {
      let k = this.lanes.indexOf(p);
      if (k === -1) {
        k = this.lanes.indexOf(null);
        if (k === -1) {
          k = this.lanes.length;
          this.lanes.push(null);
        }
        this.lanes[k] = p;
        this.colors[k] = this.nextColor++;
      }
      segs.push([col, 0.5, k, 1, this.colors[k]]);
    }
    for (let i = 0; i < before.length; i++) {
      if (before[i] && before[i] !== c.hash) segs.push([i, 0, i, 1, beforeColors[i]]);
    }
    const width = Math.max(before.length, this.lanes.length, col + 1);
    while (this.lanes.length && this.lanes[this.lanes.length - 1] === null) {
      this.lanes.pop();
      this.colors.pop();
    }
    return { col, color, segs, width };
  }
}

const SEP = '\x1f';
const REC = '\x1e';

export class LogView implements vscode.WebviewViewProvider, LogOpener {
  private view?: vscode.WebviewView;
  private filter: Filter = { branch: '', text: '', author: '', path: '' };
  private loaded = 0;
  private graph = new GraphBuilder();
  private generation = 0;
  private pendingSelect?: string;

  constructor(private readonly model: Model, private readonly extensionUri: vscode.Uri) {
    let lastHead = '';
    model.onDidChange(() => {
      // Reload when HEAD moves (commit, checkout, pull...)
      const head = `${model.repo?.root}:${model.headShort}:${model.branch}`;
      if (head !== lastHead) {
        lastHead = head;
        void this.reload();
      }
    });
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')] };
    view.webview.html = this.html(view.webview);
    view.onDidDispose(() => (this.view = undefined));
    view.webview.onDidReceiveMessage((msg) => this.onMessage(msg).catch((e) => showError('Git log', e)));
  }

  async show(opts: { branch?: string; path?: string; hash?: string }) {
    this.filter = { branch: opts.branch ?? '', text: '', author: '', path: opts.path ?? '' };
    this.pendingSelect = opts.hash;
    await vscode.commands.executeCommand('stormGit.log.focus');
    if (this.view) {
      this.view.show(true);
      await this.reload();
    }
  }

  private post(msg: unknown) {
    void this.view?.webview.postMessage(msg);
  }

  private async onMessage(msg: any) {
    const repo = this.model.repo;
    switch (msg.type) {
      case 'ready':
        await this.sendBranches();
        await this.reload();
        return;
      case 'filter':
        this.filter = { ...this.filter, ...msg.filter };
        await this.reload();
        return;
      case 'refresh':
        await this.sendBranches();
        await this.reload();
        return;
      case 'loadMore':
        await this.load(true);
        return;
      case 'select':
        if (repo) await this.sendDetails(msg.hash);
        return;
      case 'openFile':
        if (repo) {
          const left = msg.parent || '';
          await showRevisionDiff(repo, msg.file, left, msg.hash);
        }
        return;
      case 'openFileContent':
        if (repo) await this.openFileContent(msg.hash, msg.path);
        return;
      case 'action':
        if (repo) await this.runAction(msg.action, msg.hash, msg.subject);
        return;
    }
  }

  private async sendBranches() {
    const repo = this.model.repo;
    if (!repo) return;
    const refs = await repo.refs();
    this.post({ type: 'branches', branches: ['HEAD', ...refs.filter((r) => r.type !== 'tag').map((r) => r.name)] });
  }

  async reload() {
    if (!this.view) return;
    this.loaded = 0;
    this.graph = new GraphBuilder();
    this.post({ type: 'filter', filter: this.filter, repo: this.model.repo?.name ?? '' });
    await this.load(false);
  }

  private async load(append: boolean) {
    const repo = this.model.repo;
    if (!repo || !this.view) return;
    const gen = ++this.generation;
    const size = vscode.workspace.getConfiguration('stormGit').get<number>('logPageSize', 500);
    const f = this.filter;
    const args = ['log', '--date-order', `--format=%H${SEP}%P${SEP}%an${SEP}%ae${SEP}%at${SEP}%D${SEP}%s${REC}`, `-n${size}`, `--skip=${this.loaded}`];
    if (f.text) args.push(`--grep=${f.text}`, '--regexp-ignore-case', '--fixed-strings');
    if (f.author) args.push(`--author=${f.author}`, '--regexp-ignore-case');
    const branch = f.branch.trim();
    if (branch) {
      if (branch.startsWith('-')) return this.post({ type: 'error', message: 'Invalid branch/range' });
      args.push(...branch.split(/\s+/));
    } else args.push('--exclude=refs/stash', '--all');
    args.push('--');
    if (f.path) args.push(f.path);

    let out = '';
    try {
      out = await repo.exec(args);
    } catch (e) {
      if (gen === this.generation) this.post({ type: 'error', message: String((e as Error).message) });
      return;
    }
    if (gen !== this.generation) return;
    const commits: Commit[] = out
      .split(REC)
      .map((r) => r.replace(/^\n/, ''))
      .filter(Boolean)
      .map((r) => {
        const [hash, parents, author, email, date, refs, subject] = r.split(SEP);
        return { hash, parents: parents ? parents.split(' ') : [], author, email, date: Number(date), refs, subject };
      });
    const showGraph = !f.text && !f.author && !f.path;
    const rows = commits.map((c) => ({ ...c, graph: showGraph ? this.graph.add(c) : undefined }));
    this.loaded += commits.length;
    this.post({ type: 'rows', rows, append, hasMore: commits.length === size, showGraph, select: append ? undefined : this.pendingSelect });
    if (!append) this.pendingSelect = undefined;
  }

  private async commitFiles(hash: string, parentList: string[]) {
    const repo = this.model.repo!;
    if (parentList.length > 1) return parseNameStatus(await repo.exec(['diff', '--name-status', '-z', '-M', parentList[0], hash]));
    return parseNameStatus(await repo.exec(['diff-tree', '--no-commit-id', '-r', '-M', '-z', '--name-status', '--root', hash]));
  }

  /**
   * Double-click: open the full file as it was at `hash` (read-only).
   * With no path (a commit row and no path filter), it opens the commit's only changed file or asks which one.
   */
  private async openFileContent(hash: string, path?: string) {
    const repo = this.model.repo!;
    const parentList = (await repo.exec(['rev-list', '--parents', '-n', '1', hash])).trim().split(' ').slice(1);
    const files = await this.commitFiles(hash, parentList);
    let target = path ? files.find((f) => f.path === path || f.origPath === path) : undefined;
    if (!target && path) {
      // Path filter that this commit didn't touch directly (e.g. a folder filter): open it if it is a file at this revision.
      const kind = (await repo.exec(['cat-file', '-t', `${hash}:${path}`]).catch(() => '')).trim();
      if (kind === 'blob') return this.showAt(path, hash);
      const inside = files.filter((f) => f.path.startsWith(path.replace(/\/?$/, '/')));
      if (inside.length === 1) target = inside[0];
      else if (inside.length) files.splice(0, files.length, ...inside);
    }
    if (!target) {
      if (!files.length) return;
      if (files.length === 1) target = files[0];
      else {
        const pick = await vscode.window.showQuickPick(
          files.map((f) => ({ label: f.path.split('/').pop()!, description: f.path, f })),
          { placeHolder: `Open which file as of ${hash.slice(0, 8)}?`, matchOnDescription: true },
        );
        if (!pick) return;
        target = pick.f;
      }
    }
    // A deleted file has no content at this commit: show it as it was just before.
    if (target.status === 'D') return parentList[0] ? this.showAt(target.path, parentList[0]) : undefined;
    return this.showAt(target.path, hash);
  }

  private async showAt(relPath: string, ref: string) {
    const doc = await vscode.workspace.openTextDocument(revUri(this.model.repo!, relPath, ref));
    await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Active });
  }

  private async sendDetails(hash: string) {
    const repo = this.model.repo!;
    const raw = await repo.exec(['show', '-s', `--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%cn%x00%ce%x00%ct%x00%D%x00%B`, hash]);
    const [h, parents, an, ae, at, cn, ce, ct, refs, body] = raw.split('\0');
    const parentList = parents ? parents.split(' ') : [];
    const files = await this.commitFiles(h, parentList);
    let containedIn: string[] = [];
    try {
      containedIn = (await repo.exec(['branch', '-a', '--contains', h, '--format=%(refname:short)'])).split('\n').filter(Boolean);
    } catch {
      /* ignore */
    }
    const head = (await repo.exec(['rev-parse', 'HEAD']).catch(() => '')).trim();
    this.post({
      type: 'details',
      details: {
        hash: h,
        parents: parentList,
        author: an,
        email: ae,
        date: Number(at),
        committer: cn,
        committerEmail: ce,
        commitDate: Number(ct),
        refs,
        body: body.trim(),
        files,
        containedIn: containedIn.slice(0, 20),
        moreBranches: Math.max(0, containedIn.length - 20),
        isHead: head === h,
      },
    });
  }

  private async runAction(action: string, hash: string, subject: string) {
    const repo = this.model.repo!;
    const short = hash.slice(0, 8);
    try {
      switch (action) {
        case 'copyHash':
          await vscode.env.clipboard.writeText(hash);
          vscode.window.setStatusBarMessage(`Copied ${short}`, 3000);
          return;
        case 'checkout': {
          const ok = await vscode.window.showWarningMessage(`Checkout revision ${short}? This puts the repository in a detached HEAD state.`, { modal: true }, 'Checkout');
          if (ok) await checkout(this.model, hash, true);
          break;
        }
        case 'newBranch':
          await newBranch(this.model, hash);
          break;
        case 'newTag': {
          const name = await vscode.window.showInputBox({ title: `New tag on ${short}`, prompt: 'Tag name' });
          if (!name) return;
          const message = await vscode.window.showInputBox({ title: 'Tag message (leave empty for a lightweight tag)' });
          await repo.exec(message ? ['tag', '-a', name, '-m', message, hash] : ['tag', name, hash]);
          break;
        }
        case 'cherryPick':
          await this.risky(['cherry-pick', hash]);
          break;
        case 'revert':
          await this.risky(['revert', '--no-edit', hash]);
          break;
        case 'reset': {
          const mode = await vscode.window.showQuickPick(
            [
              { label: 'Soft', description: 'Keep all changes staged', value: '--soft' },
              { label: 'Mixed', description: 'Keep changes in the working tree (default)', value: '--mixed' },
              { label: 'Hard', description: 'Discard all local changes!', value: '--hard' },
              { label: 'Keep', description: 'Reset, but keep local changes not touched by the reset', value: '--keep' },
            ],
            { title: `Reset ${this.model.branch ?? 'HEAD'} to ${short}` },
          );
          if (!mode) return;
          if (mode.value === '--hard') {
            const ok = await vscode.window.showWarningMessage('Hard reset discards all uncommitted changes. Continue?', { modal: true }, 'Reset');
            if (!ok) return;
          }
          await repo.exec(['reset', mode.value, hash]);
          break;
        }
        case 'undoCommit': {
          const ok = await vscode.window.showWarningMessage(`Undo commit "${subject}"? Its changes stay in your working tree.`, { modal: true }, 'Undo Commit');
          if (ok) await repo.exec(['reset', '--soft', 'HEAD~1']);
          break;
        }
        case 'editMessage': {
          const current = (await repo.exec(['log', '-1', '--format=%B', hash])).trim();
          const msg = await vscode.window.showInputBox({ title: 'Edit Commit Message', value: current });
          if (!msg || msg === current) return;
          await repo.exec(['commit', '--amend', '--only', '-F', '-'], { input: msg });
          break;
        }
        case 'diffWorkingTree':
          await diffWithWorkingTree(repo, hash);
          return;
        case 'createPatch': {
          const patch = await repo.exec(['format-patch', '-1', '--stdout', hash]);
          const doc = await vscode.workspace.openTextDocument({ content: patch, language: 'diff' });
          await vscode.window.showTextDocument(doc);
          return;
        }
      }
    } catch (e) {
      await showError(`${action} failed`, e);
    }
    await this.model.refresh();
    await this.sendBranches();
    await this.reload();
  }

  private async risky(args: string[]) {
    try {
      await this.model.repo!.exec(args, { env: { GIT_EDITOR: 'true' } });
    } catch (e) {
      await this.model.refresh();
      if (this.model.conflicts().length) {
        const pick = await vscode.window.showWarningMessage(`${args[0]} produced conflicts.`, 'Resolve Conflicts...', 'Abort');
        if (pick === 'Resolve Conflicts...') await vscode.commands.executeCommand('stormGit.resolveConflicts');
        else if (pick === 'Abort') await this.model.repo!.exec([args[0], '--abort']);
      } else throw e;
    }
  }

  private html(webview: vscode.Webview): string {
    const n = nonce();
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'log.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'log.css'));
    return /* html */ `<!DOCTYPE html>
<html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${n}';">
<link rel="stylesheet" href="${style}">
</head>
<body>
  <div id="toolbar">
    <input id="text" type="search" placeholder="Text or message (Enter)" />
    <input id="branch" list="branches" placeholder="Branch: All" title="Branch, ref, or range such as main..feature" />
    <datalist id="branches"></datalist>
    <input id="author" placeholder="User" />
    <span id="pathChip" class="chip hidden"></span>
    <button id="clear" title="Clear filters">✕</button>
    <button id="refresh" title="Refresh">⟳</button>
    <span id="status"></span>
  </div>
  <div id="main">
    <div id="list" tabindex="0"><table id="table"><tbody id="rows"></tbody></table><div id="more"></div></div>
    <div id="splitter"></div>
    <div id="details"><div class="empty">Select a commit to see its details</div></div>
  </div>
  <div id="menu" class="menu hidden"></div>
  <script nonce="${n}" src="${script}"></script>
</body></html>`;
  }
}
