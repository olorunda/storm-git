import * as path from 'path';
import * as vscode from 'vscode';
import { Change, ChangeKind, Repository } from './git';
import { Model } from './model';

export const CONTENT_SCHEME = 'stormgit';
export const STATUS_SCHEME = 'stormgit-status';

/** URI for a file's content at a git revision ('' = empty document). */
export function revUri(repo: Repository, relPath: string, ref: string): vscode.Uri {
  return vscode.Uri.file(repo.abs(relPath)).with({
    scheme: CONTENT_SCHEME,
    query: JSON.stringify({ ref, root: repo.root }),
  });
}

export class RevisionContentProvider implements vscode.TextDocumentContentProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;

  constructor(private readonly model: Model) {
    // VS Code caches virtual documents. Symbolic refs (HEAD, branch names) move when you commit,
    // check out, pull..., so re-read every open one whenever the repository changes.
    model.onDidChange(() => {
      for (const doc of vscode.workspace.textDocuments) {
        if (doc.uri.scheme !== CONTENT_SCHEME) continue;
        try {
          const { ref } = JSON.parse(doc.uri.query) as { ref: string };
          if (ref && !/^[0-9a-f]{40}$/.test(ref)) this.emitter.fire(doc.uri);
        } catch {
          /* ignore malformed */
        }
      }
    });
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const { ref, root } = JSON.parse(uri.query) as { ref: string; root: string };
    const repo = this.model.repos.find((r) => r.root === root) ?? (await Repository.open(root));
    if (!repo) return '';
    return repo.show(ref, repo.rel(uri.fsPath));
  }
}

/** URI used for tree items so that we can colour them like PhpStorm does. */
export function statusUri(absPath: string, kind: ChangeKind): vscode.Uri {
  return vscode.Uri.file(absPath).with({ scheme: STATUS_SCHEME, query: kind });
}

const DECO: Record<ChangeKind, { badge: string; color: string; tooltip: string }> = {
  modified: { badge: 'M', color: 'gitDecoration.modifiedResourceForeground', tooltip: 'Modified' },
  added: { badge: 'A', color: 'gitDecoration.addedResourceForeground', tooltip: 'Added' },
  deleted: { badge: 'D', color: 'gitDecoration.deletedResourceForeground', tooltip: 'Deleted' },
  renamed: { badge: 'R', color: 'gitDecoration.renamedResourceForeground', tooltip: 'Renamed' },
  copied: { badge: 'C', color: 'gitDecoration.addedResourceForeground', tooltip: 'Copied' },
  untracked: { badge: 'U', color: 'gitDecoration.untrackedResourceForeground', tooltip: 'Unversioned' },
  conflict: { badge: '!', color: 'gitDecoration.conflictingResourceForeground', tooltip: 'Merge conflict' },
  typechange: { badge: 'T', color: 'gitDecoration.modifiedResourceForeground', tooltip: 'Type changed' },
};

export class StatusDecorationProvider implements vscode.FileDecorationProvider {
  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== STATUS_SCHEME) return undefined;
    const d = DECO[uri.query as ChangeKind];
    if (!d) return undefined;
    const deco = new vscode.FileDecoration(d.badge, d.tooltip, new vscode.ThemeColor(d.color));
    return deco;
  }
}

export async function showChangeDiff(repo: Repository, c: Change, preview = true) {
  const abs = repo.abs(c.path);
  const fileUri = vscode.Uri.file(abs);
  const name = path.basename(c.path);
  const opts: vscode.TextDocumentShowOptions = { preview };
  if (c.kind !== 'untracked' && c.kind !== 'conflict' && c.kind !== 'deleted' && (await isBinary(repo, c.path))) {
    const pick = await vscode.window.showInformationMessage(`${name} is a binary file, so there is no text diff to show.`, 'Open File');
    if (pick) await vscode.commands.executeCommand('vscode.open', fileUri);
    return;
  }
  switch (c.kind) {
    case 'conflict':
      return vscode.commands.executeCommand('vscode.open', fileUri, opts);
    case 'untracked':
    case 'added':
    case 'copied':
      return vscode.commands.executeCommand('vscode.diff', revUri(repo, c.path, ''), fileUri, `${name} (New File)`, opts);
    case 'deleted':
      return vscode.commands.executeCommand('vscode.diff', revUri(repo, c.path, 'HEAD'), revUri(repo, c.path, ''), `${name} (Deleted)`, opts);
    case 'renamed':
      return vscode.commands.executeCommand(
        'vscode.diff',
        revUri(repo, c.origPath ?? c.path, 'HEAD'),
        fileUri,
        `${path.basename(c.origPath ?? c.path)} → ${name}`,
        opts,
      );
    default:
      return vscode.commands.executeCommand('vscode.diff', revUri(repo, c.path, 'HEAD'), fileUri, `${name} (HEAD ↔ Local)`, opts);
  }
}

async function isBinary(repo: Repository, relPath: string): Promise<boolean> {
  try {
    // numstat prints "-\t-" for binary files; untracked/new files are compared with the empty tree.
    const out = await repo.exec(['diff', '--numstat', 'HEAD', '--', relPath]);
    return /^-\t-\t/m.test(out);
  } catch {
    return false;
  }
}

/** Diff a file between two revisions (used by the log and branch comparisons). ref '' = empty, 'WORKTREE' = local file. */
export async function showRevisionDiff(
  repo: Repository,
  file: { path: string; origPath?: string; status: string },
  leftRef: string,
  rightRef: string,
) {
  const name = path.basename(file.path);
  const leftPath = file.origPath ?? file.path;
  const left = file.status === 'A' ? revUri(repo, leftPath, '') : revUri(repo, leftPath, leftRef);
  let right: vscode.Uri;
  if (file.status === 'D') right = revUri(repo, file.path, '');
  else if (rightRef === 'WORKTREE') right = vscode.Uri.file(repo.abs(file.path));
  else right = revUri(repo, file.path, rightRef);
  const short = (r: string) => (r === 'WORKTREE' ? 'Local' : /^[0-9a-f]{40}$/.test(r) ? r.slice(0, 8) : r);
  await vscode.commands.executeCommand('vscode.diff', left, right, `${name} (${short(leftRef) || 'empty'} ↔ ${short(rightRef)})`, {
    preview: true,
  });
}
