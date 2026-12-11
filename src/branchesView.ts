import * as vscode from 'vscode';
import { RefInfo } from './git';
import { Model } from './model';
import {
  buildActions,
  checkout,
  getFavorites,
  LogOpener,
  newBranch,
  pickRevision,
  recentBranches,
  runBranchAction,
  toggleFavorite,
  trackText,
} from './branches';
import { nonce, showError } from './util';

const IS_MAC = process.platform === 'darwin';

/**
 * Sidebar "Branches" view: PhpStorm's branch popup drawn in a webview, so the
 * actions submenu can open beside the branch (cascading) instead of replacing the list.
 */
export class BranchesView implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private refs: RefInfo[] = [];
  private current?: string;
  private lastKey = '';

  constructor(private readonly model: Model, private readonly log: LogOpener, private readonly extensionUri: vscode.Uri) {
    model.onDidChange(() => {
      const key = `${model.repo?.root}|${model.branch}|${model.headShort}|${model.state}`;
      if (key !== this.lastKey) {
        this.lastKey = key;
        void this.refresh();
      }
    });
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')] };
    view.webview.html = this.html(view.webview);
    view.onDidDispose(() => (this.view = undefined));
    view.onDidChangeVisibility(() => view.visible && void this.refresh());
    view.webview.onDidReceiveMessage((m) => this.onMessage(m).catch((e) => showError('Branches', e)));
  }

  /** Reveal the view and put the cursor in its search box. */
  async focus() {
    await vscode.commands.executeCommand('stormGit.branchesView.focus');
    this.view?.show(false);
    void this.view?.webview.postMessage({ type: 'focusSearch' });
  }

  async refresh() {
    const repo = this.model.repo;
    if (!this.view || !repo) {
      void this.view?.webview.postMessage({ type: 'data', data: null });
      return;
    }
    try {
      const [refs, current] = await Promise.all([repo.refs(), repo.currentBranch()]);
      this.refs = refs;
      this.current = current;
      const recent = await recentBranches(repo, refs, current);
      const favorites = getFavorites(repo);
      const toRow = (r: RefInfo) => ({
        fullName: r.fullName,
        name: r.name,
        type: r.type,
        upstream: r.upstream ?? '',
        track: trackText(r.track),
        isHead: r.isHead,
        favorite: favorites.has(r.fullName) || favorites.has(r.name),
        actions: buildActions(r, current, refs).map((a) => ({
          id: a.id,
          label: a.label,
          separator: !!a.separator,
          submenu: a.submenu
            ? { fullName: a.submenu.fullName, actions: buildActions(a.submenu, current, refs, r).map((x) => ({ id: x.id, label: x.label, separator: !!x.separator })) }
            : undefined,
        })),
      });
      void this.view.webview.postMessage({
        type: 'data',
        data: {
          repo: repo.name,
          current: current ?? (this.model.headShort ? `detached at ${this.model.headShort}` : ''),
          recent: recent.map((r) => r.fullName),
          refs: refs.filter((r) => r.type !== 'tag').map(toRow),
          keys: IS_MAC
            ? { update: '⌥⌘T', commit: '⌥⌘K', push: '⇧⌥⌘K', newBranch: '⌥⌘N' }
            : { update: 'Ctrl+Alt+T', commit: 'Ctrl+Alt+K', push: 'Ctrl+Alt+Shift+K', newBranch: 'Ctrl+Alt+N' },
        },
      });
    } catch (e) {
      console.error('[storm-git] branches refresh failed', e);
    }
  }

  private async onMessage(msg: any) {
    const repo = this.model.repo;
    switch (msg.type) {
      case 'ready':
      case 'refresh':
        return this.refresh();
      case 'fetch':
        await vscode.commands.executeCommand('stormGit.fetch');
        return this.refresh();
      case 'top':
        switch (msg.id) {
          case 'update':
            return vscode.commands.executeCommand('stormGit.updateProject');
          case 'commit':
            return vscode.commands.executeCommand('stormGit.commit');
          case 'push':
            return vscode.commands.executeCommand('stormGit.push');
          case 'newBranch':
            await newBranch(this.model, 'HEAD').finally(() => this.model.refresh());
            return this.refresh();
          case 'checkoutRev': {
            if (!repo) return;
            const rev = await pickRevision(repo, 'Checkout Tag or Revision');
            if (rev) await checkout(this.model, rev, true).finally(() => this.model.refresh());
            return this.refresh();
          }
        }
        return;
      case 'favorite': {
        const ref = this.refs.find((r) => r.fullName === msg.ref);
        if (repo && ref) toggleFavorite(repo, ref);
        return this.refresh();
      }
      case 'action': {
        // Refs may have changed since the menu was drawn; resolve fresh ones.
        if (!repo) return;
        this.refs = await repo.refs();
        const ref = this.refs.find((r) => r.fullName === msg.ref);
        const trackedBy = msg.trackedBy ? this.refs.find((r) => r.fullName === msg.trackedBy) : undefined;
        if (!ref) return this.refresh();
        await runBranchAction(this.model, this.log, msg.id, ref, this.current, trackedBy);
        return this.refresh();
      }
    }
  }

  private html(webview: vscode.Webview): string {
    const n = nonce();
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'branches.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'branches.css'));
    const codicons = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'codicon.css'));
    return /* html */ `<!DOCTYPE html>
<html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; font-src ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${n}';">
<link rel="stylesheet" href="${codicons}">
<link rel="stylesheet" href="${style}">
</head>
<body>
  <div id="search-row">
    <span class="codicon codicon-search"></span>
    <input id="search" placeholder="Search for branches and actions" spellcheck="false" />
    <button id="fetch" class="icon" title="Fetch"><span class="codicon codicon-repo-fetch"></span></button>
  </div>
  <div id="list" tabindex="0"></div>
  <div id="menus"></div>
  <script nonce="${n}" src="${script}"></script>
</body></html>`;
  }
}
