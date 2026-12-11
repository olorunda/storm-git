import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Change, Repository } from './git';
import { Model } from './model';
import { showError, withProgress } from './util';

// ---------------------------------------------------------------- commit

export async function commit(model: Model, message: string, amend: boolean): Promise<boolean> {
  const repo = model.repo;
  if (!repo) return false;
  const files = model.includedChanges();
  if (!message.trim()) {
    vscode.window.showWarningMessage('Enter a commit message.');
    return false;
  }
  if (!files.length && !amend) {
    vscode.window.showWarningMessage('No files are selected to commit.');
    return false;
  }
  if (model.conflicts().length) {
    vscode.window.showWarningMessage('Resolve merge conflicts before committing.');
    return false;
  }
  try {
    const untracked = files.filter((c) => c.kind === 'untracked').map((c) => c.path);
    if (untracked.length) await repo.exec(['add', '--', ...untracked]);
    const paths = pathsOf(files);
    if (model.state === 'merging' || model.state === 'cherry-picking' || model.state === 'reverting') {
      // Partial commits are not allowed while merging: stage selected files and commit the index.
      if (paths.length) await repo.exec(['add', '-A', '--', ...paths]);
      await repo.exec(['commit', '-F', '-', ...(amend ? ['--amend'] : [])], { input: message });
    } else {
      const args = ['commit', '-F', '-', '--only'];
      if (amend) args.push('--amend');
      if (paths.length) args.push('--', ...paths);
      await repo.exec(args, { input: message });
    }
    const summary = (await repo.exec(['log', '-1', '--format=%h %s'])).trim();
    vscode.window.setStatusBarMessage(`$(check) Committed ${files.length} file(s): ${summary}`, 6000);
    await model.refresh();
    return true;
  } catch (e) {
    await showError('Commit failed', e);
    await model.refresh();
    return false;
  }
}

export function pathsOf(changes: Change[]): string[] {
  const out = new Set<string>();
  for (const c of changes) {
    out.add(c.path);
    if (c.origPath) out.add(c.origPath);
  }
  return [...out];
}

// ---------------------------------------------------------------- rollback

export async function rollback(repo: Repository, changes: Change[], deleteAdded: boolean) {
  const inHead: string[] = [];
  const notInHead: string[] = [];
  for (const c of changes) {
    if (c.kind === 'untracked') continue;
    if (c.kind === 'added' || c.kind === 'copied') notInHead.push(c.path);
    else if (c.kind === 'renamed') {
      notInHead.push(c.path);
      if (c.origPath) inHead.push(c.origPath);
    } else inHead.push(c.path);
  }
  if (inHead.length) await repo.exec(['checkout', 'HEAD', '--', ...inHead]);
  if (notInHead.length) {
    await repo.exec(['rm', '--cached', '-f', '-q', '--', ...notInHead]);
    if (deleteAdded) for (const p of notInHead) await fs.promises.rm(repo.abs(p), { force: true });
  }
}

export async function confirmAndRollback(model: Model, changes: Change[]) {
  const repo = model.repo;
  if (!repo) return;
  changes = changes.filter((c) => c.kind !== 'untracked');
  if (!changes.length) {
    vscode.window.showInformationMessage('Nothing to roll back.');
    return;
  }
  const hasAdded = changes.some((c) => c.kind === 'added' || c.kind === 'copied' || c.kind === 'renamed');
  const list = changes.slice(0, 15).map((c) => `• ${c.path}`).join('\n') + (changes.length > 15 ? `\n… and ${changes.length - 15} more` : '');
  const buttons = hasAdded ? ['Rollback', 'Rollback and Delete Added Files'] : ['Rollback'];
  const choice = await vscode.window.showWarningMessage(`Rollback ${changes.length} file(s)?`, { modal: true, detail: list }, ...buttons);
  if (!choice) return;
  try {
    await rollback(repo, changes, choice !== 'Rollback');
  } catch (e) {
    await showError('Rollback failed', e);
  }
  await model.refresh();
}

// ---------------------------------------------------------------- push

export async function push(model: Model, branchArg?: string) {
  const repo = model.repo;
  if (!repo) return;
  const branch = branchArg ?? (await repo.currentBranch());
  if (!branch) {
    vscode.window.showWarningMessage('Cannot push from a detached HEAD.');
    return;
  }
  const upstream = await repo.upstream(branch);
  let remote: string;
  let remoteBranch: string;
  if (upstream) {
    const remotes = await repo.remotes();
    remote = remotes.find((r) => upstream.startsWith(r + '/')) ?? upstream.split('/')[0];
    remoteBranch = upstream.slice(remote.length + 1);
  } else {
    const remotes = await repo.remotes();
    if (!remotes.length) {
      vscode.window.showWarningMessage('This repository has no remotes configured.');
      return;
    }
    const picked = remotes.length === 1 ? remotes[0] : await vscode.window.showQuickPick(remotes, { title: 'Push to remote' });
    if (!picked) return;
    remote = picked;
    remoteBranch = branch;
  }
  const target = upstream ?? `${remote}/${branch} (new)`;
  const range = upstream ? [`${upstream}..${branch}`] : [branch, '--not', '--remotes'];
  const log = (await repo.exec(['log', '--format=%h  %s  (%an, %ar)', '-n', '100', ...range, '--'])).trim();
  if (!log && upstream) {
    vscode.window.showInformationMessage(`Everything is up to date with ${upstream}.`);
    return;
  }
  const count = log ? log.split('\n').length : 0;
  const choice = await vscode.window.showInformationMessage(
    `Push ${count} commit(s): ${branch} → ${target}`,
    { modal: true, detail: log || '(no new commits)' },
    'Push',
    'Force Push',
  );
  if (!choice) return;
  const args = ['push'];
  if (choice === 'Force Push') args.push('--force-with-lease');
  if (!upstream) args.push('-u');
  args.push(remote, `refs/heads/${branch}:refs/heads/${remoteBranch}`);
  try {
    await withProgress(`Pushing ${branch}…`, () => repo.exec(args));
    vscode.window.setStatusBarMessage(`$(arrow-up) Pushed ${count} commit(s) to ${target}`, 6000);
  } catch (e) {
    const text = String((e as Error).message);
    if (/rejected|non-fast-forward|fetch first/i.test(text)) {
      const pick = await vscode.window.showWarningMessage(
        'Push was rejected: the remote contains commits you do not have locally.',
        'Update Project and Push',
        'Show Details',
      );
      if (pick === 'Update Project and Push') {
        if (await updateProject(model)) await push(model, branchArg);
      } else if (pick === 'Show Details') await showError('Push failed', e);
    } else await showError('Push failed', e);
  }
  await model.refresh();
}

// ---------------------------------------------------------------- update / fetch

export async function updateProject(model: Model): Promise<boolean> {
  const repo = model.repo;
  if (!repo) return false;
  if (!(await repo.upstream())) {
    vscode.window.showWarningMessage('The current branch has no upstream (tracked) branch to update from.');
    return false;
  }
  let method = vscode.workspace.getConfiguration('stormGit').get<string>('updateMethod', 'ask');
  if (method === 'ask') {
    const pick = await vscode.window.showQuickPick(
      [
        { label: 'Merge', description: 'Merge incoming changes into the current branch', value: 'merge' },
        { label: 'Rebase', description: 'Rebase the current branch on top of incoming changes', value: 'rebase' },
        { label: 'Merge (always)', description: 'Remember: always merge', value: 'merge!' },
        { label: 'Rebase (always)', description: 'Remember: always rebase', value: 'rebase!' },
      ],
      { title: 'Update Project' },
    );
    if (!pick) return false;
    method = pick.value.replace('!', '');
    if (pick.value.endsWith('!')) await vscode.workspace.getConfiguration('stormGit').update('updateMethod', method, vscode.ConfigurationTarget.Global);
  }
  try {
    await withProgress('Updating project…', async () => {
      await repo.exec(['fetch', '--all', '--prune']);
      await repo.exec(['pull', '--autostash', method === 'rebase' ? '--rebase' : '--no-rebase']);
    });
    vscode.window.setStatusBarMessage('$(check) Project updated', 5000);
    return true;
  } catch (e) {
    await model.refresh();
    if (model.conflicts().length) {
      const pick = await vscode.window.showWarningMessage('Update produced merge conflicts.', 'Resolve Conflicts...');
      if (pick) await vscode.commands.executeCommand('stormGit.resolveConflicts');
    } else await showError('Update failed', e);
    return false;
  } finally {
    await model.refresh();
  }
}

export async function fetchAll(model: Model) {
  const repo = model.repo;
  if (!repo) return;
  try {
    await withProgress('Fetching…', () => repo.exec(['fetch', '--all', '--prune']));
    vscode.window.setStatusBarMessage('$(check) Fetched all remotes', 4000);
  } catch (e) {
    await showError('Fetch failed', e);
  }
  await model.refresh();
}

// ---------------------------------------------------------------- stash

export async function stash(model: Model) {
  const repo = model.repo;
  if (!repo) return;
  const message = await vscode.window.showInputBox({ title: 'Stash Changes', prompt: 'Message', placeHolder: 'WIP' });
  if (message === undefined) return;
  const keepIndex = await vscode.window.showQuickPick(['Stash everything (including unversioned files)', 'Stash tracked changes only'], {
    title: 'Stash Changes',
  });
  if (!keepIndex) return;
  try {
    const args = ['stash', 'push'];
    if (keepIndex.startsWith('Stash everything')) args.push('--include-untracked');
    if (message) args.push('-m', message);
    await repo.exec(args);
  } catch (e) {
    await showError('Stash failed', e);
  }
  await model.refresh();
}

export async function unstash(model: Model) {
  const repo = model.repo;
  if (!repo) return;
  const out = await repo.exec(['stash', 'list', '--format=%gd%x00%s%x00%cr']);
  const items = out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [ref, subject, date] = l.split('\0');
      return { label: subject, description: `${ref} · ${date}`, ref };
    });
  if (!items.length) {
    vscode.window.showInformationMessage('There are no stashes.');
    return;
  }
  const item = await vscode.window.showQuickPick(items, { title: 'Unstash Changes' });
  if (!item) return;
  const action = await vscode.window.showQuickPick(['Pop (apply and drop)', 'Apply', 'View', 'Drop', 'Unstash as New Branch...'], { title: item.label });
  if (!action) return;
  try {
    if (action.startsWith('Pop')) await repo.exec(['stash', 'pop', item.ref]);
    else if (action === 'Apply') await repo.exec(['stash', 'apply', item.ref]);
    else if (action === 'Drop') await repo.exec(['stash', 'drop', item.ref]);
    else if (action === 'View') {
      const patch = await repo.exec(['stash', 'show', '-p', '--include-untracked', item.ref]).catch(() => repo.exec(['stash', 'show', '-p', item.ref]));
      const doc = await vscode.workspace.openTextDocument({ content: patch, language: 'diff' });
      await vscode.window.showTextDocument(doc, { preview: true });
    } else {
      const name = await vscode.window.showInputBox({ title: 'New branch from stash', prompt: 'Branch name' });
      if (name) await repo.exec(['stash', 'branch', name, item.ref]);
    }
  } catch (e) {
    await showError('Unstash failed', e);
  }
  await model.refresh();
}

// ---------------------------------------------------------------- conflicts

export async function resolveConflicts(model: Model, only?: Change) {
  const repo = model.repo;
  if (!repo) return;
  await model.refresh();
  for (;;) {
    const conflicts = model.conflicts();
    if (!conflicts.length) {
      await offerContinue(model);
      return;
    }
    let target = only;
    only = undefined;
    if (!target || !conflicts.some((c) => c.path === target!.path)) {
      const picked = await vscode.window.showQuickPick(
        conflicts.map((c) => ({ label: path.basename(c.path), description: path.dirname(c.path), detail: describeConflict(c), change: c })),
        { title: `Conflicts (${conflicts.length})`, placeHolder: 'Select a file to resolve' },
      );
      if (!picked) return;
      target = picked.change;
    }
    const action = await vscode.window.showQuickPick(['$(git-merge) Merge...', '$(arrow-left) Accept Yours', '$(arrow-right) Accept Theirs', '$(check) Mark as Resolved'], {
      title: target.path,
    });
    if (!action) return;
    try {
      if (action.includes('Merge')) {
        const uri = vscode.Uri.file(repo.abs(target.path));
        try {
          await vscode.commands.executeCommand('git.openMergeEditor', uri);
        } catch {
          await vscode.window.showTextDocument(uri);
        }
        return;
      }
      if (action.includes('Mark')) await repo.exec(['add', '--', target.path]);
      else await acceptSide(repo, target, action.includes('Yours') ? 'ours' : 'theirs');
    } catch (e) {
      await showError('Could not resolve conflict', e);
    }
    await model.refresh();
  }
}

function describeConflict(c: Change): string {
  switch (c.x + c.y) {
    case 'UU':
      return 'Both modified';
    case 'AA':
      return 'Both added';
    case 'DU':
      return 'Deleted by you, modified by them';
    case 'UD':
      return 'Modified by you, deleted by them';
    case 'AU':
      return 'Added by you';
    case 'UA':
      return 'Added by them';
    case 'DD':
      return 'Both deleted';
    default:
      return c.x + c.y;
  }
}

async function acceptSide(repo: Repository, c: Change, side: 'ours' | 'theirs') {
  const code = c.x + c.y;
  const deletedOnSide = (side === 'ours' && (code === 'DU' || code === 'DD')) || (side === 'theirs' && (code === 'UD' || code === 'DD'));
  if (deletedOnSide) {
    await repo.exec(['rm', '-q', '--', c.path]);
    return;
  }
  await repo.exec(['checkout', `--${side}`, '--', c.path]);
  await repo.exec(['add', '--', c.path]);
}

async function offerContinue(model: Model) {
  const repo = model.repo!;
  const state = repo.state();
  if (state === 'rebasing') {
    const pick = await vscode.window.showInformationMessage('All conflicts resolved.', 'Continue Rebase', 'Abort Rebase');
    if (pick) await runStateCommand(model, pick === 'Continue Rebase' ? ['rebase', '--continue'] : ['rebase', '--abort']);
  } else if (state === 'cherry-picking') {
    const pick = await vscode.window.showInformationMessage('All conflicts resolved.', 'Continue Cherry-Pick');
    if (pick) await runStateCommand(model, ['cherry-pick', '--continue']);
  } else if (state === 'merging') {
    vscode.window.showInformationMessage('All conflicts resolved. Commit to conclude the merge.');
    await vscode.commands.executeCommand('stormGit.commitMessage.focus');
  }
}

export async function runStateCommand(model: Model, args: string[]) {
  try {
    await model.repo!.exec(args, { env: { GIT_EDITOR: 'true' } });
  } catch (e) {
    await model.refresh();
    if (model.conflicts().length) {
      const pick = await vscode.window.showWarningMessage('There are merge conflicts.', 'Resolve Conflicts...');
      if (pick) await resolveConflicts(model);
    } else await showError(`git ${args.join(' ')} failed`, e);
  }
  await model.refresh();
}

// ---------------------------------------------------------------- unversioned files

export async function addToVcs(model: Model, paths: string[]) {
  if (!model.repo || !paths.length) return;
  try {
    await model.repo.exec(['add', '--', ...paths]);
  } catch (e) {
    await showError('Add failed', e);
  }
  await model.refresh();
}

export async function addToGitignore(model: Model, paths: string[]) {
  const repo = model.repo;
  if (!repo || !paths.length) return;
  const file = repo.abs('.gitignore');
  let content = '';
  try {
    content = await fs.promises.readFile(file, 'utf8');
  } catch {
    /* new file */
  }
  const lines = paths.map((p) => '/' + p);
  const prefix = content && !content.endsWith('\n') ? '\n' : '';
  await fs.promises.writeFile(file, content + prefix + lines.join('\n') + '\n');
  await model.refresh();
}

export async function deleteFiles(model: Model, paths: string[]) {
  const repo = model.repo;
  if (!repo || !paths.length) return;
  const ok = await vscode.window.showWarningMessage(`Delete ${paths.length} unversioned file(s)?`, { modal: true, detail: paths.join('\n') }, 'Delete');
  if (!ok) return;
  for (const p of paths) await vscode.workspace.fs.delete(vscode.Uri.file(repo.abs(p)), { useTrash: true });
  await model.refresh();
}
