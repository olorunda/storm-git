import * as path from 'path';
import * as vscode from 'vscode';
import { parseNameStatus, RefInfo, Repository } from './git';
import { Model } from './model';
import { push } from './operations';
import { showRevisionDiff } from './uris';
import { showError, withProgress } from './util';

export interface LogOpener {
  show(opts: { branch?: string; path?: string; hash?: string }): Promise<void>;
}

type PopupItem = vscode.QuickPickItem & {
  run?: () => PromiseLike<unknown>;
  ref?: RefInfo;
  toggle?: string;
};

const IS_MAC = process.platform === 'darwin';
const KEYS = {
  update: IS_MAC ? '⌥⌘T' : 'Ctrl+Alt+T',
  commit: IS_MAC ? '⌥⌘K' : 'Ctrl+Alt+K',
  push: IS_MAC ? '⇧⌥⌘K' : 'Ctrl+Alt+Shift+K',
  newBranch: IS_MAC ? '⌥⌘N' : 'Ctrl+Alt+N',
};

// ---- favorites (the ☆ in PhpStorm's branch popup)
let favoritesStore: vscode.Memento | undefined;
export function initFavorites(store: vscode.Memento) {
  favoritesStore = store;
}
const DEFAULT_FAVORITES = ['main', 'master', 'origin/main', 'origin/master'];
function favoritesKey(repo: Repository) {
  return `stormGit.favorites:${repo.root}`;
}
export function getFavorites(repo: Repository): Set<string> {
  return new Set(favoritesStore?.get<string[]>(favoritesKey(repo)) ?? DEFAULT_FAVORITES);
}
export function toggleFavorite(repo: Repository, ref: RefInfo) {
  const favs = getFavorites(repo);
  if (favs.has(ref.fullName) || favs.has(ref.name)) {
    favs.delete(ref.fullName);
    favs.delete(ref.name);
  } else favs.add(ref.fullName);
  void favoritesStore?.update(favoritesKey(repo), [...favs]);
}
const INDENT = '  ';
const ACTIONS_BUTTON: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('chevron-right'), tooltip: 'Branch actions' };
const FETCH_BUTTON: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('repo-fetch'), tooltip: 'Fetch' };
const STAR_ON: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('star-full'), tooltip: 'Remove from Favorites' };
const STAR_OFF: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('star-empty'), tooltip: 'Add to Favorites' };
const SETTINGS_BUTTON: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('settings-gear'), tooltip: 'Storm Git Settings' };

/** Which groups/folders are expanded. Kept for the session, like PhpStorm remembers them. */
const expanded = new Map<string, boolean>([
  ['group:recent', true],
  ['group:local', false],
  ['group:remote', true],
]);

interface Folder {
  children: Map<string, Folder>;
  refs: { leaf: string; ref: RefInfo }[];
}

function buildTree(refs: RefInfo[]): Folder {
  const root: Folder = { children: new Map(), refs: [] };
  for (const ref of refs) {
    const parts = ref.name.split('/');
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.children.has(part)) node.children.set(part, { children: new Map(), refs: [] });
      node = node.children.get(part)!;
    }
    node.refs.push({ leaf: parts[parts.length - 1], ref });
  }
  return root;
}

/** The PhpStorm (new UI) "Git Branches" popup. */
export async function branchesPopup(model: Model, log: LogOpener): Promise<void> {
  const repo = model.repo;
  if (!repo) return;
  const [refs, current] = await Promise.all([repo.refs(), repo.currentBranch()]);
  const recent = await recentBranches(repo, refs, current);
  const locals = refs.filter((r) => r.type === 'local').sort((a, b) => a.name.localeCompare(b.name));
  const remotes = refs.filter((r) => r.type === 'remote').sort((a, b) => a.name.localeCompare(b.name));
  // Remote folders (e.g. "origin") start expanded, like PhpStorm
  for (const name of new Set(remotes.map((r) => r.name.split('/')[0]))) {
    if (!expanded.has(`remote/${name}`)) expanded.set(`remote/${name}`, true);
  }

  const qp = vscode.window.createQuickPick<PopupItem>();
  qp.title = `Git Branches · ${repo.name}${current ? ` · ${current}` : model.headShort ? ` · detached at ${model.headShort}` : ''}`;
  qp.placeholder = 'Search for branches and actions';
  qp.matchOnDescription = true;
  qp.buttons = [FETCH_BUTTON, SETTINGS_BUTTON];

  let favorites = getFavorites(repo);
  const isFav = (r: RefInfo) => favorites.has(r.fullName) || favorites.has(r.name);
  const byFavThenName = (a: RefInfo, b: RefInfo) => Number(isFav(b)) - Number(isFav(a)) || a.name.localeCompare(b.name);

  const branchItem = (ref: RefInfo, label: string, depth: number): PopupItem => {
    const fav = isFav(ref);
    const icon = ref.isHead ? '$(tag)' : fav ? '$(star-full)' : '$(git-branch)';
    const incoming = trackText(ref.track);
    return {
      label: `${INDENT.repeat(depth)}${icon} ${label}`,
      description: [incoming, ref.upstream ?? ''].filter(Boolean).join('   '),
      ref,
      buttons: [fav ? STAR_ON : STAR_OFF, ACTIONS_BUTTON],
    };
  };

  const header = (key: string, label: string, depth: number, folder = false): PopupItem => {
    const open = expanded.get(key) ?? false;
    return {
      label: `${INDENT.repeat(depth)}$(${open ? 'chevron-down' : 'chevron-right'}) ${folder ? '$(folder) ' : ''}${label}`,
      toggle: key,
      alwaysShow: true,
    };
  };

  const folderItems = (folder: Folder, prefix: string, depth: number, out: PopupItem[]) => {
    for (const [name, child] of [...folder.children].sort(([a], [b]) => a.localeCompare(b))) {
      const key = `${prefix}/${name}`;
      out.push(header(key, name, depth, true));
      if (expanded.get(key)) folderItems(child, key, depth + 1, out);
    }
    for (const { leaf, ref } of [...folder.refs].sort((a, b) => byFavThenName(a.ref, b.ref))) out.push(branchItem(ref, leaf, depth));
  };

  const topActions = (): PopupItem[] => [
    { label: '$(arrow-down) Update Project...', description: KEYS.update, run: () => vscode.commands.executeCommand('stormGit.updateProject') },
    { label: '$(git-commit) Commit...', description: KEYS.commit, run: () => vscode.commands.executeCommand('stormGit.commit') },
    { label: '$(arrow-up) Push...', description: KEYS.push, run: () => vscode.commands.executeCommand('stormGit.push') },
    { label: '', kind: vscode.QuickPickItemKind.Separator },
    { label: '$(add) New Branch...', description: KEYS.newBranch, run: () => newBranch(model, 'HEAD') },
    {
      label: '$(tag) Checkout Tag or Revision...',
      run: async () => {
        const rev = await pickRevision(repo, 'Checkout Tag or Revision');
        if (rev) await checkout(model, rev, true);
      },
    },
    { label: '', kind: vscode.QuickPickItemKind.Separator },
  ];

  const render = () => {
    const active = qp.activeItems[0];
    const items = topActions();
    if (qp.value) {
      // Searching: flat list so VS Code's fuzzy filter can match full branch names.
      items.push({ label: 'Local', kind: vscode.QuickPickItemKind.Separator }, ...[...locals].sort(byFavThenName).map((r) => branchItem(r, r.name, 0)));
      if (remotes.length) items.push({ label: 'Remote', kind: vscode.QuickPickItemKind.Separator }, ...[...remotes].sort(byFavThenName).map((r) => branchItem(r, r.name, 0)));
    } else {
      if (recent.length) {
        items.push(header('group:recent', 'Recent', 0));
        if (expanded.get('group:recent')) items.push(...recent.map((r) => branchItem(r, r.name, 1)));
      }
      items.push(header('group:local', `Local (${locals.length})`, 0));
      if (expanded.get('group:local')) folderItems(buildTree(locals), 'local', 1, items);
      if (remotes.length) {
        items.push(header('group:remote', `Remote (${remotes.length})`, 0));
        if (expanded.get('group:remote')) folderItems(buildTree(remotes), 'remote', 1, items);
      }
    }
    qp.items = items;
    // Keep the cursor where it was (e.g. on a group header that was just toggled)
    const again = active && items.find((i) => (active.toggle && i.toggle === active.toggle) || (active.ref && i.ref === active.ref));
    if (again) qp.activeItems = [again];
    else {
      const head = items.find((i) => i.ref?.isHead);
      if (head && !qp.value) qp.activeItems = [head];
    }
  };

  let next: (() => PromiseLike<unknown>) | undefined;
  let wasSearching = false;
  const done = new Promise<void>((resolve) => {
    qp.onDidChangeValue(() => {
      if (!!qp.value !== wasSearching) {
        wasSearching = !!qp.value;
        render();
      }
    });
    qp.onDidAccept(() => {
      const item = qp.selectedItems[0] ?? qp.activeItems[0];
      if (!item) return;
      if (item.toggle) {
        expanded.set(item.toggle, !expanded.get(item.toggle));
        render();
        return;
      }
      if (item.ref) {
        const ref = item.ref;
        next = async () => {
          const back = await branchActions(model, log, ref, current);
          if (back) await branchesPopup(model, log);
        };
      } else next = item.run;
      qp.hide();
    });
    qp.onDidTriggerItemButton(({ item, button }) => {
      if (!item.ref) return;
      const ref = item.ref;
      if (button === STAR_ON || button === STAR_OFF) {
        toggleFavorite(repo, ref);
        favorites = getFavorites(repo);
        qp.activeItems = [item];
        render();
        return;
      }
      next = async () => {
        const back = await branchActions(model, log, ref, current);
        if (back) await branchesPopup(model, log);
      };
      qp.hide();
    });
    qp.onDidTriggerButton((b) => {
      if (b === FETCH_BUTTON) next = async () => {
        await vscode.commands.executeCommand('stormGit.fetch');
        await branchesPopup(model, log);
      };
      else next = () => vscode.commands.executeCommand('workbench.action.openSettings', 'stormGit');
      qp.hide();
    });
    qp.onDidHide(() => {
      qp.dispose();
      resolve();
    });
  });
  render();
  qp.show();
  await done;
  if (!next) return;
  try {
    await next();
  } catch (e) {
    await showError('Git operation failed', e);
  } finally {
    await model.refresh();
  }
}

/** PhpStorm shows ↙ incoming (behind) and ↗ outgoing (ahead) commits. */
export function trackText(track?: string): string {
  if (!track) return '';
  if (track === 'gone') return '(upstream gone)';
  const ahead = /ahead (\d+)/.exec(track)?.[1];
  const behind = /behind (\d+)/.exec(track)?.[1];
  return [behind ? `↙${behind}` : '', ahead ? `↗${ahead}` : ''].filter(Boolean).join(' ');
}

export async function recentBranches(repo: Repository, refs: RefInfo[], current?: string): Promise<RefInfo[]> {
  try {
    const out = await repo.exec(['reflog', 'show', '--format=%gs', '-n', '300', 'HEAD']);
    const seen: string[] = current ? [current] : [];
    for (const line of out.split('\n')) {
      const m = /^checkout: moving from .+ to (.+)$/.exec(line);
      if (m && !seen.includes(m[1])) seen.push(m[1]);
      if (seen.length >= 6) break;
    }
    return seen.map((n) => refs.find((r) => r.type === 'local' && r.name === n)).filter((r): r is RefInfo => !!r);
  } catch {
    return [];
  }
}

/** A serialisable branch action, shared by the quick picker and the sidebar Branches view. */
export interface ActionSpec {
  id: string;
  label: string;
  separator?: boolean;
  /** For "Tracked Branch ›": the remote branch whose actions open as a nested submenu. */
  submenu?: RefInfo;
  shortcut?: string;
}

/**
 * Branch actions in PhpStorm's order:
 *   Checkout / New Branch from / Checkout and Rebase onto
 *   Compare with / Show Diff with Working Tree
 *   Rebase onto / Merge into
 *   Update / Push / Tracked Branch ›        (local)   ·   Pull Using Rebase/Merge  (remote)
 *   Rename / Delete
 */
export function buildActions(ref: RefInfo, current: string | undefined, refs: RefInfo[], trackedBy?: RefInfo): ActionSpec[] {
  const isCurrent = ref.isHead;
  const other = !isCurrent && !!current;
  const a: ActionSpec[] = [];
  const sep = () => a.length && !a[a.length - 1].separator && a.push({ id: 'sep', label: '', separator: true });

  if (!isCurrent) a.push({ id: 'checkout', label: 'Checkout' });
  a.push({ id: 'newBranch', label: `New Branch from '${ref.name}'...` });
  if (other) a.push({ id: 'checkoutRebase', label: `Checkout and Rebase onto '${current}'` });

  if (other) {
    sep();
    a.push({ id: 'compare', label: `Compare with '${current}'` }, { id: 'diffWorkingTree', label: 'Show Diff with Working Tree' });
    sep();
    a.push({ id: 'rebaseOnto', label: `Rebase '${current}' onto '${ref.name}'` }, { id: 'merge', label: `Merge '${ref.name}' into '${current}'` });
  }

  if (ref.type === 'local') {
    sep();
    if (ref.upstream) a.push({ id: 'update', label: 'Update' });
    a.push({ id: 'push', label: 'Push...' });
    if (ref.upstream) {
      const up = refs.find((r) => r.type === 'remote' && r.name === ref.upstream);
      if (up) a.push({ id: 'tracked', label: `Tracked Branch '${ref.upstream}'`, submenu: up });
      else a.push({ id: 'setTracked', label: `Tracked Branch '${ref.upstream}' (gone)...` });
    } else a.push({ id: 'setTracked', label: 'Set Tracked Branch...' });
  } else if (ref.type === 'remote' && other) {
    sep();
    a.push({ id: 'pullRebase', label: `Pull into '${current}' Using Rebase` }, { id: 'pullMerge', label: `Pull into '${current}' Using Merge` });
  }
  if (trackedBy) {
    sep();
    a.push(
      { id: 'changeTracked', label: `Change Tracked Branch of '${trackedBy.name}'...` },
      { id: 'unsetTracked', label: `Unset Tracked Branch of '${trackedBy.name}'` },
    );
  }

  sep();
  if (ref.type === 'local') a.push({ id: 'rename', label: 'Rename...' });
  if (!isCurrent) a.push({ id: 'delete', label: 'Delete' });
  if (a[a.length - 1]?.separator) a.pop();
  return a;
}

/** Run a branch action by id (refreshes the model afterwards). */
export async function runBranchAction(model: Model, log: LogOpener, id: string, ref: RefInfo, current?: string, trackedBy?: RefInfo) {
  const repo = model.repo!;
  const [remote, ...rest] = ref.name.split('/');
  try {
    switch (id) {
      case 'checkout':
        return await checkoutRef(model, ref);
      case 'newBranch':
        return await newBranch(model, ref.name);
      case 'checkoutRebase':
        await checkoutRef(model, ref);
        return await runRisky(model, ['rebase', current!]);
      case 'compare':
        return await log.show({ branch: `${current}..${ref.name}` });
      case 'diffWorkingTree':
        return await diffWithWorkingTree(repo, ref.name);
      case 'rebaseOnto':
        return await runRisky(model, ['rebase', ref.name]);
      case 'merge':
        return await runRisky(model, ['merge', '--no-edit', ref.name]);
      case 'update':
        return await updateBranch(model, ref);
      case 'push':
        return await push(model, ref.name);
      case 'setTracked':
        return await setTrackedBranch(model, ref);
      case 'pullRebase':
        return await runRisky(model, ['pull', '--rebase', remote, rest.join('/')]);
      case 'pullMerge':
        return await runRisky(model, ['pull', '--no-rebase', remote, rest.join('/')]);
      case 'changeTracked':
        return await setTrackedBranch(model, trackedBy!);
      case 'unsetTracked':
        return await repo.exec(['branch', '--unset-upstream', trackedBy!.name]);
      case 'rename':
        return await renameBranch(model, ref.name);
      case 'delete':
        return await deleteBranch(model, ref);
    }
  } catch (e) {
    await showError('Git operation failed', e);
  } finally {
    await model.refresh();
  }
}

type Action = vscode.QuickPickItem & { spec?: ActionSpec };

/** Quick-picker version of the actions submenu. Returns true if the user pressed Back. */
async function branchActions(model: Model, log: LogOpener, ref: RefInfo, current?: string, trackedBy?: RefInfo): Promise<boolean> {
  const refs = await model.repo!.refs();
  const items: Action[] = buildActions(ref, current, refs, trackedBy).map((spec) =>
    spec.separator ? { label: '', kind: vscode.QuickPickItemKind.Separator } : { label: spec.label, description: spec.submenu ? '›' : undefined, spec },
  );
  for (;;) {
    const qp = vscode.window.createQuickPick<Action>();
    qp.title = `${ref.type === 'remote' ? 'Remote' : 'Local'} branch '${ref.name}'${ref.upstream ? ` → ${ref.upstream}` : ''}`;
    qp.placeholder = 'Branch actions';
    qp.items = items;
    qp.buttons = [vscode.QuickInputButtons.Back];
    const result = await new Promise<Action | 'back' | undefined>((resolve) => {
      let value: Action | 'back' | undefined;
      qp.onDidAccept(() => {
        value = qp.selectedItems[0];
        qp.hide();
      });
      qp.onDidTriggerButton(() => {
        value = 'back';
        qp.hide();
      });
      qp.onDidHide(() => {
        qp.dispose();
        resolve(value);
      });
      qp.show();
    });
    if (result === 'back') return true;
    if (!result?.spec) return false;
    if (result.spec.submenu) {
      if (await branchActions(model, log, result.spec.submenu, current, ref)) continue;
      return false;
    }
    await runBranchAction(model, log, result.spec.id, ref, current, trackedBy);
    return false;
  }
}

async function setTrackedBranch(model: Model, ref: RefInfo) {
  const repo = model.repo!;
  const remotes = (await repo.refs()).filter((r) => r.type === 'remote');
  if (!remotes.length) {
    vscode.window.showWarningMessage('There are no remote branches to track. Push the branch first.');
    return;
  }
  const pick = await vscode.window.showQuickPick(
    remotes.map((r) => ({ label: r.name, picked: r.name === ref.upstream })),
    { title: `Set Tracked Branch for '${ref.name}'` },
  );
  if (pick) await repo.exec(['branch', `--set-upstream-to=${pick.label}`, ref.name]);
}

async function checkoutRef(model: Model, ref: RefInfo) {
  if (ref.type !== 'remote') return checkout(model, ref.name);
  const local = ref.name.split('/').slice(1).join('/');
  const exists = (await model.repo!.refs()).some((r) => r.type === 'local' && r.name === local);
  if (exists) return checkout(model, local);
  return checkout(model, ['--track', ref.name]);
}

/** Checkout with PhpStorm's "Smart Checkout" fallback (stash → checkout → unstash). */
export async function checkout(model: Model, target: string | string[], detachedOk = false) {
  const repo = model.repo!;
  const args = ['checkout', ...(Array.isArray(target) ? target : [target])];
  if (!Array.isArray(target) && !detachedOk) args.push('--');
  try {
    await withProgress(`Checking out ${Array.isArray(target) ? target.at(-1) : target}…`, () => repo.exec(args));
  } catch (e) {
    const msg = String((e as Error).message);
    if (/would be overwritten/.test(msg)) {
      const pick = await vscode.window.showWarningMessage(
        'Your local changes would be overwritten by checkout.',
        { modal: true, detail: msg },
        'Smart Checkout',
        'Force Checkout',
      );
      if (pick === 'Smart Checkout') {
        await repo.exec(['stash', 'push', '--include-untracked', '-m', 'storm-git: smart checkout']);
        try {
          await repo.exec(args);
        } finally {
          try {
            await repo.exec(['stash', 'pop']);
          } catch (popErr) {
            await model.refresh();
            vscode.window.showWarningMessage('Local changes could not be restored cleanly; resolve the conflicts (your stash was kept).');
          }
        }
      } else if (pick === 'Force Checkout') {
        await repo.exec(['checkout', '-f', ...args.slice(1)]);
      }
    } else throw e;
  }
}

export async function newBranch(model: Model, from: string, checkoutNew = true) {
  const name = await vscode.window.showInputBox({
    title: `Create New Branch from '${from}'`,
    prompt: 'New branch name',
    validateInput: (v) => (!v.trim() ? 'Enter a name' : /[\s~^:?*[\\]|\.\.|@\{|\/$|\.lock$/.test(v) ? 'Invalid branch name' : undefined),
  });
  if (!name) return;
  if (checkoutNew) await checkout(model, ['-b', name.trim(), from]);
  else await model.repo!.exec(['branch', name.trim(), from]);
}

async function renameBranch(model: Model, name: string) {
  const newName = await vscode.window.showInputBox({ title: `Rename '${name}'`, value: name });
  if (newName && newName !== name) await model.repo!.exec(['branch', '-m', name, newName]);
}

async function deleteBranch(model: Model, ref: RefInfo) {
  const repo = model.repo!;
  if (ref.type === 'remote') {
    const [remote, ...rest] = ref.name.split('/');
    const ok = await vscode.window.showWarningMessage(`Delete remote branch '${ref.name}'?`, { modal: true }, 'Delete');
    if (ok) await withProgress(`Deleting ${ref.name}…`, () => repo.exec(['push', remote, '--delete', rest.join('/')]));
    return;
  }
  try {
    await repo.exec(['branch', '-d', ref.name]);
    vscode.window.setStatusBarMessage(`Deleted branch ${ref.name}`, 4000);
  } catch (e) {
    if (/not fully merged/.test(String((e as Error).message))) {
      const ok = await vscode.window.showWarningMessage(`Branch '${ref.name}' is not fully merged. Delete anyway?`, { modal: true }, 'Force Delete');
      if (ok) await repo.exec(['branch', '-D', ref.name]);
    } else throw e;
  }
}

async function updateBranch(model: Model, ref: RefInfo) {
  const repo = model.repo!;
  if (ref.isHead) return vscode.commands.executeCommand('stormGit.updateProject');
  const [remote, ...rest] = ref.upstream!.split('/');
  await withProgress(`Updating ${ref.name}…`, () => repo.exec(['fetch', remote, `${rest.join('/')}:${ref.name}`]));
}

async function runRisky(model: Model, args: string[]) {
  try {
    await withProgress(`git ${args.join(' ')}`, () => model.repo!.exec(args, { env: { GIT_EDITOR: 'true' } }));
  } catch (e) {
    await model.refresh();
    if (model.conflicts().length) {
      const pick = await vscode.window.showWarningMessage(`Conflicts during ${args[0]}.`, 'Resolve Conflicts...', `Abort ${args[0]}`);
      if (pick === 'Resolve Conflicts...') await vscode.commands.executeCommand('stormGit.resolveConflicts');
      else if (pick) await model.repo!.exec([args[0] === 'pull' ? 'merge' : args[0], '--abort']).catch(() => undefined);
      return;
    }
    throw e;
  }
}

export async function diffWithWorkingTree(repo: Repository, ref: string) {
  const files = parseNameStatus(await repo.exec(['diff', '--name-status', '-z', '-M', ref]));
  if (!files.length) {
    vscode.window.showInformationMessage(`No differences between '${ref}' and the working tree.`);
    return;
  }
  const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { f: (typeof files)[0] }>();
  qp.title = `Files that differ between '${ref}' and the working tree (${files.length})`;
  qp.items = files.map((f) => ({ label: `${f.status}  ${path.basename(f.path)}`, description: f.path, f }));
  // Keep the picker open so you can step through files like PhpStorm's diff list.
  qp.ignoreFocusOut = true;
  qp.onDidAccept(() => {
    const it = qp.selectedItems[0];
    if (it) void showRevisionDiff(repo, it.f, ref, 'WORKTREE');
  });
  qp.onDidHide(() => qp.dispose());
  qp.show();
}

export async function pickRevision(repo: Repository, title: string): Promise<string | undefined> {
  const refs = await repo.refs();
  const qp = vscode.window.createQuickPick();
  qp.title = title;
  qp.placeholder = 'Branch, tag, or commit hash';
  qp.items = refs.map((r) => ({ label: r.name, description: r.type }));
  return new Promise((resolve) => {
    qp.onDidAccept(() => {
      resolve(qp.selectedItems[0]?.label ?? (qp.value.trim() || undefined));
      qp.hide();
    });
    qp.onDidHide(() => {
      resolve(undefined);
      qp.dispose();
    });
    qp.show();
  });
}
