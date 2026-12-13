import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Agent, cleanMessage, detectAgents } from './ai';
import { Model } from './model';
import { nonce, showError } from './util';

export interface CommitRequest {
  message: string;
  amend: boolean;
  push: boolean;
}

const AGENT_KEY = 'stormGit.ai.agent';

/** The commit message box under the changes tree (message, Amend, AI generate, Commit / Commit and Push). */
export class CommitMessageView implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private agents: Agent[] = [];
  private generation?: vscode.CancellationTokenSource;
  onCommit?: (req: CommitRequest) => Promise<boolean>;

  constructor(
    private readonly model: Model,
    private readonly extensionUri: vscode.Uri,
    private readonly state: vscode.Memento,
  ) {
    model.onDidChange(() => this.postState());
    vscode.extensions.onDidChange(() => void this.refreshAgents());
    (vscode as any).lm?.onDidChangeChatModels?.(() => void this.refreshAgents());
    // Agent extensions keep starting up after this view loads: look again once things settle.
    for (const ms of [5000, 20000]) setTimeout(() => void this.refreshAgents(), ms);
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')] };
    view.webview.html = this.html(view.webview);
    view.onDidChangeVisibility(() => {
      if (view.visible) void this.refreshAgents();
    });
    view.webview.onDidReceiveMessage(async (msg) => {
      switch (msg.type) {
        case 'ready':
          this.postState();
          await this.refreshAgents();
          break;
        case 'commit': {
          const ok = await this.onCommit?.({ message: msg.message, amend: msg.amend, push: msg.push });
          view.webview.postMessage({ type: ok ? 'committed' : 'idle' });
          break;
        }
        case 'amend':
          if (msg.amend && this.model.repo) {
            try {
              const last = (await this.model.repo.exec(['log', '-1', '--format=%B'])).trim();
              view.webview.postMessage({ type: 'setMessageIfEmpty', message: last });
            } catch {
              /* no commits yet */
            }
          }
          break;
        case 'generate':
          await this.generate(msg.agent);
          break;
        case 'cancelGenerate':
          this.generation?.cancel();
          break;
        case 'refreshAgents':
          await this.refreshAgents();
          break;
      }
    });
  }

  /** Trigger commit from a command/keybinding using the current text in the box. */
  requestCommit(push: boolean) {
    if (!this.view) {
      void vscode.commands.executeCommand('stormGit.commitMessage.focus');
      return false;
    }
    this.view.show(true);
    this.view.webview.postMessage({ type: 'triggerCommit', push });
    return true;
  }

  /** Generate a message with the given (or last used) agent. */
  async generate(agentId?: string) {
    const repo = this.model.repo;
    if (!repo || !this.view) return;
    if (!this.agents.length) await this.refreshAgents();
    const agent = this.agents.find((a) => a.id === agentId) ?? this.agents.find((a) => a.id === this.state.get(AGENT_KEY)) ?? this.agents[0];
    if (!agent) {
      vscode.window.showWarningMessage(
        'No AI agent found. Install Claude Code, Gemini CLI, Codex or opencode, or use an editor with a built-in AI (Antigravity, Copilot).',
      );
      return;
    }
    await this.state.update(AGENT_KEY, agent.id);
    const included = this.model.includedChanges();
    const changes = included.length ? included : this.model.changes.filter((c) => c.kind !== 'conflict');
    if (!changes.length) {
      vscode.window.showInformationMessage('There are no changes to describe.');
      return;
    }
    this.generation?.cancel();
    const cts = (this.generation = new vscode.CancellationTokenSource());
    this.post({ type: 'generating', on: true, agent: agent.id });
    try {
      const raw = await agent.generate({ repo, changes }, cts.token);
      if (cts.token.isCancellationRequested) return;
      const message = cleanMessage(raw);
      if (!message) throw new Error('The agent returned an empty message.');
      this.post({ type: 'setMessage', message });
    } catch (e) {
      if (!(e instanceof vscode.CancellationError) && !cts.token.isCancellationRequested) await showError(`${agent.name} could not generate a message`, e);
    } finally {
      if (this.generation === cts) this.generation = undefined;
      cts.dispose();
      this.post({ type: 'generating', on: false });
      this.post({ type: 'agents', ...this.agentPayload() });
    }
  }

  private detecting?: Promise<void>;
  async refreshAgents() {
    // Coalesce overlapping requests (view ready, visibility, timers, extension changes).
    this.detecting ??= (async () => {
      try {
        this.agents = await detectAgents();
      } catch (e) {
        console.error('[Storm Git] agent detection failed', e);
      }
      this.post({ type: 'agents', ...this.agentPayload() });
    })().finally(() => (this.detecting = undefined));
    return this.detecting;
  }

  /** Agent icons are embedded as data URIs, so the webview's resource roots never change (which would reload it). */
  private iconCache = new Map<string, string | undefined>();
  private iconData(file: string): string | undefined {
    if (!this.iconCache.has(file)) {
      let uri: string | undefined;
      try {
        const ext = path.extname(file).toLowerCase();
        const mime = ext === '.svg' ? 'image/svg+xml' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';
        const buf = fs.readFileSync(file);
        if (buf.length < 512 * 1024) uri = `data:${mime};base64,${buf.toString('base64')}`;
      } catch {
        /* fall back to the codicon */
      }
      this.iconCache.set(file, uri);
    }
    return this.iconCache.get(file);
  }

  private agentPayload() {
    const selected = this.agents.find((a) => a.id === this.state.get(AGENT_KEY))?.id ?? this.agents[0]?.id;
    return {
      selected,
      agents: this.agents.map((a) => ({
        id: a.id,
        name: a.name,
        detail: a.detail,
        codicon: a.codicon,
        icon: a.iconPath ? this.iconData(a.iconPath) : undefined,
      })),
    };
  }

  private post(msg: unknown) {
    void this.view?.webview.postMessage(msg);
  }

  private postState() {
    if (!this.view) return;
    const m = this.model;
    const included = m.includedChanges().length;
    const mergeMsg = m.state !== 'normal' ? m.repo?.readGitFile('MERGE_MSG') : undefined;
    this.post({
      type: 'state',
      included,
      branch: m.branch ?? m.headShort ?? '',
      mergeMessage: mergeMsg?.split('\n').filter((l) => !l.startsWith('#')).join('\n').trim(),
    });
  }

  private html(webview: vscode.Webview): string {
    const n = nonce();
    const codicons = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'codicon.css'));
    return /* html */ `<!DOCTYPE html>
<html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} https: data:; font-src ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${n}';">
<link rel="stylesheet" href="${codicons}">
<style>
  body { padding: 6px 8px; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); }
  .row { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
  .opts { justify-content: space-between; }
  label { display: flex; align-items: center; gap: 4px; cursor: pointer; user-select: none; }
  .box { position: relative; }
  textarea { width: 100%; box-sizing: border-box; min-height: 96px; resize: vertical; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size);
    color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); padding: 6px 6px 30px; border-radius: 2px; display: block; }
  textarea:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  button { border: none; padding: 5px 12px; border-radius: 2px; cursor: pointer; font-family: inherit; font-size: inherit; }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button.primary:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
  button:disabled { opacity: .5; cursor: default; }
  .info { opacity: .75; font-size: 0.9em; }

  /* AI generate split button, inside the bottom-right of the message box */
  .ai { position: absolute; right: 5px; bottom: 5px; display: flex; border-radius: 4px; overflow: hidden; border: 1px solid var(--vscode-widget-border, var(--vscode-input-border, transparent)); background: var(--vscode-editorWidget-background, var(--vscode-input-background)); }
  .ai button { background: transparent; color: var(--vscode-foreground); padding: 2px 6px; display: flex; align-items: center; gap: 5px; border-radius: 0; font-size: 12px; }
  .ai button:hover { background: var(--vscode-toolbar-hoverBackground); }
  .ai #pick { border-left: 1px solid var(--vscode-widget-border, var(--vscode-input-border, rgba(128,128,128,.3))); padding: 2px 3px; }
  .agent-icon { width: 14px; height: 14px; object-fit: contain; flex: none; }
  .spin { animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }

  .menu { position: fixed; z-index: 10; min-width: 220px; max-width: calc(100vw - 16px); padding: 4px; border-radius: 6px;
    background: var(--vscode-menu-background, var(--vscode-editorWidget-background)); color: var(--vscode-menu-foreground, var(--vscode-foreground));
    border: 1px solid var(--vscode-menu-border, var(--vscode-widget-border, var(--vscode-panel-border))); box-shadow: 0 4px 16px var(--vscode-widget-shadow, rgba(0,0,0,.35)); }
  .menu .head { padding: 4px 8px 6px; opacity: .7; font-size: .9em; }
  .menu .mi { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 4px; cursor: pointer; }
  .menu .mi:hover { background: var(--vscode-menu-selectionBackground, var(--vscode-list-activeSelectionBackground)); color: var(--vscode-menu-selectionForeground, var(--vscode-list-activeSelectionForeground)); }
  .menu .mi .txt { display: flex; flex-direction: column; min-width: 0; flex: 1; }
  .menu .mi .sub { opacity: .65; font-size: .85em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .menu .mi .check { width: 14px; }
  .menu .sep { height: 1px; margin: 4px 6px; background: var(--vscode-menu-separatorBackground, var(--vscode-panel-border)); }
  .hidden { display: none !important; }
</style></head>
<body>
  <div class="row opts">
    <label title="Amend the previous commit"><input type="checkbox" id="amend"> Amend</label>
    <span class="info" id="info"></span>
  </div>
  <div class="box">
    <textarea id="msg" placeholder="Commit Message  (⌘/Ctrl+Enter to commit)"></textarea>
    <div class="ai" id="ai">
      <button id="gen" title="Generate commit message with AI"><span class="codicon codicon-sparkle"></span><span id="genIcon"></span><span id="genLabel">Generate</span></button>
      <button id="pick" title="Choose AI agent"><span class="codicon codicon-chevron-down"></span></button>
    </div>
  </div>
  <div class="row" style="margin-top:6px">
    <button class="primary" id="commit">Commit</button>
    <button class="secondary" id="commitPush">Commit and Push...</button>
  </div>
  <div id="menu" class="menu hidden"></div>
<script nonce="${n}">
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const msg = $('msg'), amend = $('amend'), info = $('info'), bCommit = $('commit'), bPush = $('commitPush');
  const gen = $('gen'), pick = $('pick'), genIcon = $('genIcon'), genLabel = $('genLabel'), menu = $('menu');
  const saved = vscode.getState() || {};
  msg.value = saved.message || '';
  amend.checked = !!saved.amend;
  let included = 0, busy = false, generating = false, agents = [], selected;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const save = () => vscode.setState({ message: msg.value, amend: amend.checked });
  const iconHtml = (a) => a.icon ? '<img class="agent-icon" src="' + esc(a.icon) + '">' : '<span class="codicon codicon-' + esc(a.codicon) + '"></span>';

  function render() {
    bCommit.textContent = amend.checked ? 'Amend Commit' : 'Commit';
    bPush.textContent = amend.checked ? 'Amend and Push...' : 'Commit and Push...';
    const can = !busy && !generating && msg.value.trim().length > 0 && (included > 0 || amend.checked);
    bCommit.disabled = bPush.disabled = !can;
    const a = agents.find((x) => x.id === selected);
    if (generating) {
      gen.querySelector('.codicon').className = 'codicon codicon-loading spin';
      genIcon.innerHTML = '';
      genLabel.textContent = 'Stop';
      gen.title = 'Stop generating';
    } else {
      gen.querySelector('.codicon').className = 'codicon codicon-sparkle';
      genIcon.innerHTML = a ? iconHtml(a) : '';
      genLabel.textContent = 'Generate';
      gen.title = a ? 'Generate commit message with ' + a.name : 'No AI agent found';
    }
    gen.disabled = !generating && !agents.length;
  }
  function commit(push) {
    if (busy) return;
    busy = true; render();
    vscode.postMessage({ type: 'commit', message: msg.value, amend: amend.checked, push });
  }
  function showMenu() {
    if (!agents.length) {
      menu.innerHTML = '<div class="head">No AI agents found</div><div class="mi" data-refresh="1"><span class="codicon codicon-refresh"></span><div class="txt">Detect again</div></div>';
    } else {
      menu.innerHTML = '<div class="head">Generate commit message with</div>' + agents.map((a) =>
        '<div class="mi" data-id="' + esc(a.id) + '" title="' + esc(a.detail) + '"><span class="check codicon ' + (a.id === selected ? 'codicon-check' : '') + '"></span>' + iconHtml(a) +
        '<div class="txt"><span>' + esc(a.name) + '</span><span class="sub">' + esc(a.detail) + '</span></div></div>').join('') +
        '<div class="sep"></div><div class="mi" data-refresh="1"><span class="check"></span><span class="codicon codicon-refresh"></span><div class="txt">Detect agents again</div></div>';
    }
    menu.classList.remove('hidden');
    const r = $('ai').getBoundingClientRect();
    const w = menu.offsetWidth, h = menu.offsetHeight;
    menu.style.left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)) + 'px';
    menu.style.top = (r.bottom + h + 4 < window.innerHeight ? r.bottom + 4 : Math.max(4, r.top - h - 4)) + 'px';
  }
  const hideMenu = () => menu.classList.add('hidden');

  msg.addEventListener('input', () => { save(); render(); });
  msg.addEventListener('keydown', (e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); commit(false); } });
  amend.addEventListener('change', () => { save(); render(); vscode.postMessage({ type: 'amend', amend: amend.checked }); });
  bCommit.onclick = () => commit(false);
  bPush.onclick = () => commit(true);
  gen.onclick = (e) => {
    e.stopPropagation();
    hideMenu();
    if (generating) vscode.postMessage({ type: 'cancelGenerate' });
    else vscode.postMessage({ type: 'generate', agent: selected });
  };
  pick.onclick = (e) => { e.stopPropagation(); menu.classList.contains('hidden') ? showMenu() : hideMenu(); };
  menu.addEventListener('click', (e) => {
    e.stopPropagation();
    const mi = e.target.closest('.mi');
    if (!mi) return;
    hideMenu();
    if (mi.dataset.refresh) { vscode.postMessage({ type: 'refreshAgents' }); return; }
    selected = mi.dataset.id;
    render();
    vscode.postMessage({ type: 'generate', agent: selected });
  });
  document.addEventListener('click', hideMenu);
  window.addEventListener('blur', hideMenu);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideMenu(); });

  window.addEventListener('message', ({ data }) => {
    switch (data.type) {
      case 'state':
        included = data.included;
        info.textContent = (data.branch ? data.branch + ' · ' : '') + included + ' file' + (included === 1 ? '' : 's') + ' selected';
        if (data.mergeMessage && !msg.value.trim()) { msg.value = data.mergeMessage; save(); }
        break;
      case 'agents':
        agents = data.agents; selected = data.selected;
        break;
      case 'generating':
        generating = data.on;
        if (data.agent) selected = data.agent;
        msg.readOnly = generating;
        break;
      case 'setMessage':
        msg.value = data.message; save();
        break;
      case 'setMessageIfEmpty':
        if (!msg.value.trim()) { msg.value = data.message; save(); }
        break;
      case 'committed':
        busy = false; msg.value = ''; amend.checked = false; save();
        break;
      case 'idle':
        busy = false;
        break;
      case 'triggerCommit':
        if (msg.value.trim()) commit(data.push); else msg.focus();
        break;
    }
    render();
  });
  render();
  vscode.postMessage({ type: 'ready' });
</script>
</body></html>`;
  }
}
