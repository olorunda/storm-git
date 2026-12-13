import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { Repository } from './git';
import { Model } from './model';
import { revUri } from './uris';
import { nonce, showError } from './util';

/** Read-only documents for local-history snapshots (the path keeps the original file name, so syntax highlighting works). */
export const LOCAL_SCHEME = 'stormgit-local';

export class LocalSnapshotProvider implements vscode.TextDocumentContentProvider {
  provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const { snapshot } = JSON.parse(uri.query) as { snapshot: string };
    return fs.promises.readFile(snapshot, 'utf8');
  }
}

type DiffLine = { t: ' ' | '+' | '-'; text: string };

interface Version {
  id: string;
  kind: 'git' | 'local' | 'current' | 'uncommitted';
  time: number; // ms
  title: string; // commit subject or "Saved" / source
  author?: string;
  hash?: string;
  /** Path of the file at this version (git renames), relative to the repo. */
  relPath?: string;
  snapshot?: string;
  /** Lines of the selected block in this version (1-based, inclusive), for revealing it. */
  start: number;
  end: number;
  diff: DiffLine[];
}

interface Range {
  s: number;
  e: number;
}

interface Hunk {
  os: number;
  oc: number;
  ns: number;
  nc: number;
}

// ------------------------------------------------------------------ diff helpers

function normalize(text: string) {
  return text.replace(/\r\n/g, '\n');
}

let tmpCounter = 0;
async function withTemp<T>(a: string, b: string, fn: (fa: string, fb: string) => Promise<T>): Promise<T> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'stormgit-'));
  const fa = path.join(dir, `a${++tmpCounter}`);
  const fb = path.join(dir, `b${tmpCounter}`);
  try {
    await fs.promises.writeFile(fa, a);
    await fs.promises.writeFile(fb, b);
    return await fn(fa, fb);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

/** `git diff --no-index` exits with 1 when files differ, so it can't go through runGit. */
function gitDiffFiles(fa: string, fb: string, context: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['diff', '--no-index', '--no-color', `-U${context}`, '--', fa, fb], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 || code === 1 ? resolve(Buffer.concat(out).toString('utf8')) : reject(new Error(Buffer.concat(err).toString('utf8')))));
  });
}

function parseHunks(diff: string): Hunk[] {
  const hunks: Hunk[] = [];
  for (const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    hunks.push({ os: +m[1], oc: m[2] === undefined ? 1 : +m[2], ns: +m[3], nc: m[4] === undefined ? 1 : +m[4] });
  }
  return hunks;
}

/**
 * Map a line range in the newer version back to the older version, given the -U0 hunks
 * old→new. `changed` is true if any hunk touches the range.
 */
export function mapRangeBack(r: Range, hunks: Hunk[]): Range & { changed: boolean } {
  let changed = false;
  const mapLine = (line: number, edge: 'start' | 'end'): number => {
    let delta = 0;
    for (const h of hunks) {
      const newEnd = h.ns + h.nc - 1;
      if (h.nc > 0 && line >= h.ns && line <= newEnd) {
        // Inside a changed region: snap to the matching edge of the old region.
        if (h.oc === 0) return edge === 'start' ? h.os + 1 : h.os;
        return edge === 'start' ? h.os : h.os + h.oc - 1;
      }
      const before = h.nc > 0 ? newEnd < line : h.ns < line;
      if (before) delta += h.oc - h.nc;
    }
    return line + delta;
  };
  for (const h of hunks) {
    if (h.nc > 0 && h.ns <= r.e && h.ns + h.nc - 1 >= r.s) changed = true;
    if (h.nc === 0 && h.ns >= r.s && h.ns < r.e) changed = true; // lines deleted inside the block
  }
  return { s: mapLine(r.s, 'start'), e: mapLine(r.e, 'end'), changed };
}

function block(text: string, r: Range): string {
  if (r.e < r.s) return '';
  return text.split('\n').slice(r.s - 1, r.e).join('\n') + '\n';
}

async function blockDiff(oldBlock: string, newBlock: string): Promise<DiffLine[]> {
  if (oldBlock === newBlock) return oldBlock.split('\n').slice(0, -1).map((text) => ({ t: ' ', text }));
  const out = await withTemp(oldBlock, newBlock, (a, b) => gitDiffFiles(a, b, 100000));
  return parseDiffBody(out);
}

function parseDiffBody(out: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let inHunk = false;
  for (const line of out.split('\n')) {
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('\\')) continue; // "\ No newline at end of file"
    const t = line[0];
    if (t === ' ' || t === '+' || t === '-') lines.push({ t, text: line.slice(1) });
  }
  return lines;
}

// ------------------------------------------------------------------ local history store

interface LocalEntry {
  id: string;
  timestamp: number;
  source?: string;
  sourceDescription?: string;
}

/** The editor's own local history (User/History/<hash>/entries.json + snapshot files). */
export class LocalHistoryStore {
  private index?: Map<string, string>; // resource uri -> folder

  constructor(private readonly root: string) {}

  private async buildIndex() {
    const index = new Map<string, string>();
    let dirs: string[] = [];
    try {
      dirs = await fs.promises.readdir(this.root);
    } catch {
      return index;
    }
    await Promise.all(
      dirs.map(async (d) => {
        try {
          const e = JSON.parse(await fs.promises.readFile(path.join(this.root, d, 'entries.json'), 'utf8'));
          if (e.resource) index.set(vscode.Uri.parse(e.resource).fsPath, path.join(this.root, d));
        } catch {
          /* not a history folder */
        }
      }),
    );
    return index;
  }

  async entries(file: string): Promise<{ entry: LocalEntry; snapshot: string }[]> {
    // Rebuild each time: new files get new folders while the editor runs.
    this.index = await this.buildIndex();
    const dir = this.index.get(file);
    if (!dir) return [];
    const e = JSON.parse(await fs.promises.readFile(path.join(dir, 'entries.json'), 'utf8'));
    return (e.entries as LocalEntry[])
      .map((entry) => ({ entry, snapshot: path.join(dir, entry.id) }))
      .filter((x) => fs.existsSync(x.snapshot))
      .sort((a, b) => b.entry.timestamp - a.entry.timestamp);
  }
}

// ------------------------------------------------------------------ history builders

export async function localVersions(store: LocalHistoryStore, file: string, current: string, sel: Range): Promise<Version[]> {
  const snaps = (await store.entries(file)).slice(0, 300);
  const chain: { v: Omit<Version, 'diff' | 'start' | 'end'>; text: string; range: Range }[] = [
    { v: { id: 'current', kind: 'current', time: Date.now(), title: 'Current version' }, text: current, range: sel },
  ];
  for (const { entry, snapshot } of snaps) {
    const prev = chain[chain.length - 1];
    let text: string;
    try {
      text = normalize(await fs.promises.readFile(snapshot, 'utf8'));
    } catch {
      continue;
    }
    if (text === prev.text) continue; // identical save, nothing changed
    const hunks = parseHunks(await withTemp(text, prev.text, (a, b) => gitDiffFiles(a, b, 0)));
    const mapped = mapRangeBack(prev.range, hunks);
    const label = entry.sourceDescription || entry.source || 'Saved';
    chain.push({
      v: { id: entry.id, kind: 'local', time: entry.timestamp, title: label.replace(/^undoRedo\.source$/, 'Undo/Redo'), snapshot },
      text,
      range: { s: mapped.s, e: mapped.e },
    });
  }
  // A version is listed if its block differs from the next older version's block.
  const out: Version[] = [];
  for (let i = 0; i < chain.length; i++) {
    const cur = chain[i];
    const older = chain[i + 1];
    const curBlock = block(cur.text, cur.range);
    const oldBlock = older ? block(older.text, older.range) : '';
    if (older && curBlock === oldBlock) continue;
    out.push({ ...cur.v, start: cur.range.s, end: cur.range.e, diff: await blockDiff(oldBlock, curBlock) });
  }
  return out;
}

export async function gitVersions(repo: Repository, file: string, current: string, sel: Range): Promise<{ versions: Version[]; note?: string }> {
  const rel = repo.rel(file);
  const tracked = await repo.exec(['ls-files', '--error-unmatch', '--', rel]).then(
    () => true,
    () => false,
  );
  if (!tracked || !(await repo.hasHead())) return { versions: [], note: 'This file is not tracked by Git yet.' };

  const versions: Version[] = [];
  // Map the selection from the editor buffer to HEAD's line numbers (git log -L works on HEAD).
  const head = normalize(await repo.show('HEAD', rel));
  let headRange: Range = sel;
  if (head !== current) {
    const mapped = mapRangeBack(sel, parseHunks(await withTemp(head, current, (a, b) => gitDiffFiles(a, b, 0))));
    headRange = { s: mapped.s, e: mapped.e };
    if (mapped.changed) {
      versions.push({
        id: 'uncommitted',
        kind: 'uncommitted',
        time: Date.now(),
        title: 'Uncommitted local changes',
        start: sel.s,
        end: sel.e,
        diff: await blockDiff(block(head, headRange), block(current, sel)),
      });
    }
  }
  // git log -L rejects ranges past the end of the file.
  const headLines = head.endsWith('\n') ? head.split('\n').length - 1 : head.split('\n').length;
  headRange = { s: Math.max(1, headRange.s), e: Math.min(headRange.e, headLines) };
  if (headRange.e < headRange.s) return { versions, note: 'The selected lines are new and not committed yet.' };

  const SEP = '\x1e';
  const out = await repo.exec(['log', '-n', '300', `-L${headRange.s},${headRange.e}:${rel}`, '--no-color', `--format=${SEP}%H%x1f%an%x1f%at%x1f%s`]);
  for (const rec of out.split(SEP)) {
    if (!rec.trim()) continue;
    const nl = rec.indexOf('\n');
    const [hash, author, at, subject] = rec.slice(0, nl).split('\x1f');
    const body = rec.slice(nl + 1);
    const newPath = /^\+\+\+ b\/(.+)$/m.exec(body)?.[1] ?? rel;
    const hunk = parseHunks(body)[0];
    versions.push({
      id: hash,
      kind: 'git',
      hash,
      author,
      time: Number(at) * 1000,
      title: subject,
      relPath: newPath,
      start: hunk ? hunk.ns : 1,
      end: hunk ? hunk.ns + Math.max(hunk.nc, 1) - 1 : 1,
      diff: parseDiffBody(body),
    });
  }
  return { versions };
}

// ------------------------------------------------------------------ panel

/** "History for Selection" panel with Git and Local tabs. Double-click a version to open the file as it was. */
export class HistoryPanels {
  private readonly store: LocalHistoryStore;

  constructor(private readonly model: Model, private readonly context: vscode.ExtensionContext) {
    // globalStorageUri = <User>/globalStorage/<extension id>; local history lives in <User>/History
    this.store = new LocalHistoryStore(path.resolve(context.globalStorageUri.fsPath, '..', '..', 'History'));
  }

  async show(mode: 'git' | 'local', editor = vscode.window.activeTextEditor) {
    if (!editor || editor.document.uri.scheme !== 'file') {
      vscode.window.showInformationMessage('Open a file and select the lines you want the history of.');
      return;
    }
    const doc = editor.document;
    const file = doc.uri.fsPath;
    const selection = editor.selection;
    const whole = selection.isEmpty;
    // A selection ending at column 0 of the next line doesn't include that line.
    const endLine = !whole && selection.end.character === 0 && selection.end.line > selection.start.line ? selection.end.line - 1 : selection.end.line;
    const sel: Range = whole ? { s: 1, e: doc.lineCount } : { s: selection.start.line + 1, e: endLine + 1 };
    const current = normalize(doc.getText());
    const name = path.basename(file);
    const where = whole ? name : `${name}:${sel.s}${sel.e !== sel.s ? '–' + sel.e : ''}`;

    const panel = vscode.window.createWebviewPanel('stormGit.history', `History: ${where}`, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
    });
    panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'icon.svg');
    panel.webview.html = this.html(panel.webview);

    const repo = this.model.repos.find((r) => r.contains(file));
    let versions: Version[] = [];
    const load = async (m: 'git' | 'local') => {
      mode = m;
      panel.webview.postMessage({ type: 'loading', mode: m, where });
      try {
        let note: string | undefined;
        if (m === 'git') {
          if (!repo) {
            versions = [];
            note = 'This file is not inside a Git repository.';
          } else ({ versions, note } = await gitVersions(repo, file, current, sel));
        } else {
          versions = await localVersions(this.store, file, current, sel);
          if (versions.length <= 1) note = 'No earlier local versions of these lines. The editor saves a snapshot each time you save the file.';
        }
        panel.webview.postMessage({
          type: 'versions',
          mode: m,
          where,
          note,
          versions: versions.map((v) => ({ ...v, snapshot: undefined })),
        });
      } catch (e) {
        panel.webview.postMessage({ type: 'versions', mode: m, where, versions: [], note: String((e as Error).message) });
      }
    };

    const openVersion = async (id: string, compare: boolean) => {
      const v = versions.find((x) => x.id === id);
      if (!v) return;
      const fileUri = vscode.Uri.file(file);
      let uri: vscode.Uri;
      if (v.kind === 'git' && repo) uri = revUri(repo, v.relPath ?? repo.rel(file), v.hash!);
      else if (v.kind === 'local') uri = fileUri.with({ scheme: LOCAL_SCHEME, query: JSON.stringify({ snapshot: v.snapshot }) });
      else uri = fileUri;
      const label = v.kind === 'git' ? v.hash!.slice(0, 8) : v.kind === 'local' ? new Date(v.time).toLocaleString() : 'Local';
      if (compare) {
        await vscode.commands.executeCommand('vscode.diff', uri, fileUri, `${name} (${label} ↔ Current)`, { preview: true });
        return;
      }
      const range = new vscode.Range(Math.max(0, v.start - 1), 0, Math.max(0, v.end - 1), 0);
      const shown = await vscode.window.showTextDocument(uri, { preview: true, selection: range, viewColumn: vscode.ViewColumn.Beside });
      shown.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    };

    panel.webview.onDidReceiveMessage(async (msg) => {
      try {
        if (msg.type === 'ready') await load(mode);
        else if (msg.type === 'mode') await load(msg.mode);
        else if (msg.type === 'open') await openVersion(msg.id, false);
        else if (msg.type === 'compare') await openVersion(msg.id, true);
        else if (msg.type === 'copyHash') await vscode.env.clipboard.writeText(msg.hash);
      } catch (e) {
        await showError('History', e);
      }
    });
  }

  private html(webview: vscode.Webview): string {
    const n = nonce();
    const media = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', f));
    return /* html */ `<!DOCTYPE html>
<html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; font-src ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${n}';">
<link rel="stylesheet" href="${media('codicon.css')}">
<link rel="stylesheet" href="${media('history.css')}">
</head><body>
  <div id="top">
    <div id="tabs"><button data-mode="git"><span class="codicon codicon-git-commit"></span> Git History</button><button data-mode="local"><span class="codicon codicon-history"></span> Local History</button></div>
    <span id="where"></span>
  </div>
  <div id="main">
    <div id="list" tabindex="0"></div>
    <div id="split"></div>
    <div id="detail"><div class="empty">Select a version</div></div>
  </div>
  <script nonce="${n}" src="${media('history.js')}"></script>
</body></html>`;
  }
}
