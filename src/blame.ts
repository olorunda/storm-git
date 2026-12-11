import * as vscode from 'vscode';
import { Model } from './model';
import { showError } from './util';

interface BlameLine {
  hash: string;
  author: string;
  time: number;
  summary: string;
}

const UNCOMMITTED = /^0{40}$/;

/** PhpStorm-style "Annotate": author + date shown before every line, coloured by age. */
export class BlameController implements vscode.Disposable {
  private readonly decoration = vscode.window.createTextEditorDecorationType({
    before: { margin: '0 12px 0 0', fontStyle: 'normal' },
    isWholeLine: false,
  });
  private active = new Set<string>();
  private disposables: vscode.Disposable[] = [];

  constructor(private readonly model: Model) {
    this.disposables.push(
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.contentChanges.length && this.active.has(e.document.uri.toString())) this.clear(e.document.uri);
      }),
      vscode.workspace.onDidCloseTextDocument((d) => this.active.delete(d.uri.toString())),
      vscode.window.onDidChangeVisibleTextEditors((editors) => {
        // Re-apply when an annotated document is shown again in a new editor
        for (const ed of editors) if (this.active.has(ed.document.uri.toString())) void this.annotate(ed);
      }),
    );
  }

  dispose() {
    this.decoration.dispose();
    this.disposables.forEach((d) => d.dispose());
  }

  async toggle(editor: vscode.TextEditor | undefined) {
    if (!editor) return;
    const key = editor.document.uri.toString();
    if (this.active.has(key)) {
      this.clear(editor.document.uri);
      return;
    }
    this.active.add(key);
    await this.annotate(editor);
  }

  private clear(uri: vscode.Uri) {
    this.active.delete(uri.toString());
    for (const ed of vscode.window.visibleTextEditors) if (ed.document.uri.toString() === uri.toString()) ed.setDecorations(this.decoration, []);
  }

  private async annotate(editor: vscode.TextEditor) {
    const repo = this.model.repos.find((r) => r.contains(editor.document.uri.fsPath));
    if (!repo || editor.document.uri.scheme !== 'file') {
      this.active.delete(editor.document.uri.toString());
      vscode.window.showWarningMessage('This file is not inside a Git repository.');
      return;
    }
    let lines: BlameLine[];
    try {
      const rel = repo.rel(editor.document.uri.fsPath);
      const out = await repo.exec(['blame', '--porcelain', '--contents', '-', '--', rel], { input: editor.document.getText() });
      lines = parsePorcelain(out);
    } catch (e) {
      this.active.delete(editor.document.uri.toString());
      await showError('Annotate failed', e);
      return;
    }
    const committed = lines.filter((l) => !UNCOMMITTED.test(l.hash));
    const oldest = Math.min(...committed.map((l) => l.time));
    const newest = Math.max(...committed.map((l) => l.time));
    const authorWidth = Math.min(16, Math.max(6, ...lines.map((l) => l.author.length)));
    const isDark = vscode.window.activeColorTheme.kind !== vscode.ColorThemeKind.Light;

    const options: vscode.DecorationOptions[] = [];
    let prevHash = '';
    lines.forEach((l, i) => {
      if (i >= editor.document.lineCount) return;
      const uncommitted = UNCOMMITTED.test(l.hash);
      const date = uncommitted ? '' : new Date(l.time * 1000).toISOString().slice(0, 10);
      const author = uncommitted ? 'Not committed' : l.author;
      // Like PhpStorm, only print the text on the first line of each block; keep the colour bar on all lines.
      const first = l.hash !== prevHash;
      prevHash = l.hash;
      const text = first ? `${date.padEnd(10)} ${truncate(author, authorWidth).padEnd(authorWidth)}` : ' '.repeat(11 + authorWidth);
      const age = newest > oldest ? (l.time - oldest) / (newest - oldest) : 1;
      const hover = new vscode.MarkdownString(
        uncommitted
          ? '**Not committed yet**'
          : `**${escapeMd(l.summary)}**\n\n${escapeMd(l.author)} · ${new Date(l.time * 1000).toLocaleString()}\n\n` +
            `\`${l.hash.slice(0, 10)}\` · [Show in Git Log](command:stormGit.showLog?${encodeURIComponent(JSON.stringify([{ hash: l.hash }]))})`,
      );
      hover.isTrusted = true;
      options.push({
        range: new vscode.Range(i, 0, i, 0),
        hoverMessage: hover,
        renderOptions: {
          before: {
            contentText: text.replace(/ /g, ' '),
            color: new vscode.ThemeColor(uncommitted ? 'gitDecoration.modifiedResourceForeground' : 'editorLineNumber.foreground'),
            backgroundColor: uncommitted ? 'rgba(76,154,255,0.12)' : heat(age, isDark),
            fontWeight: 'normal',
          },
        },
      });
    });
    for (const ed of vscode.window.visibleTextEditors) if (ed.document === editor.document) ed.setDecorations(this.decoration, options);
  }
}

function heat(age: number, dark: boolean): string {
  // Newer lines get a stronger tint
  const alpha = (0.04 + age * 0.22).toFixed(3);
  return dark ? `rgba(229,165,10,${alpha})` : `rgba(229,140,10,${alpha})`;
}

function truncate(s: string, n: number) {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function escapeMd(s: string) {
  return s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}

export function parsePorcelain(out: string): BlameLine[] {
  const commits = new Map<string, BlameLine>();
  const result: BlameLine[] = [];
  const lines = out.split('\n');
  let current: BlameLine | undefined;
  for (const line of lines) {
    if (line.startsWith('\t')) {
      if (current) result.push(current);
      continue;
    }
    const header = /^([0-9a-f]{40}) \d+ (\d+)/.exec(line);
    if (header) {
      const hash = header[1];
      current = commits.get(hash);
      if (!current) {
        current = { hash, author: '', time: 0, summary: '' };
        commits.set(hash, current);
      }
      continue;
    }
    if (!current) continue;
    if (line.startsWith('author ')) current.author = line.slice(7);
    else if (line.startsWith('author-time ')) current.time = Number(line.slice(12));
    else if (line.startsWith('summary ')) current.summary = line.slice(8);
  }
  return result;
}
