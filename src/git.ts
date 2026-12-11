import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

export class GitError extends Error {
  constructor(message: string, public readonly stderr: string, public readonly exitCode: number | null) {
    super(message);
  }
}

export interface ExecOptions {
  input?: string;
  env?: Record<string, string>;
}

function gitBinary(): string {
  const configured = vscode.workspace.getConfiguration('git').get<string | string[]>('path');
  if (typeof configured === 'string' && configured) return configured;
  if (Array.isArray(configured) && configured.length) return configured[0];
  return 'git';
}

export function runGit(cwd: string, args: string[], opts: ExecOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(gitBinary(), args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...opts.env },
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) => {
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (code === 0) resolve(stdout);
      else reject(new GitError(stderr.trim() || stdout.trim() || `git ${args[0]} exited with ${code}`, stderr, code));
    });
    child.stdin.end(opts.input ?? '');
  });
}

export type ChangeKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'untracked' | 'conflict' | 'typechange';

export interface Change {
  /** Path relative to repo root, forward slashes. */
  path: string;
  /** Original path for renames/copies. */
  origPath?: string;
  x: string;
  y: string;
  kind: ChangeKind;
}

export type RepoState = 'normal' | 'merging' | 'rebasing' | 'cherry-picking' | 'reverting';

export interface RefInfo {
  fullName: string;
  name: string;
  type: 'local' | 'remote' | 'tag';
  upstream?: string;
  track?: string;
  isHead: boolean;
}

const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

export class Repository {
  private constructor(public readonly root: string, public readonly gitDir: string) {}

  static async open(folder: string): Promise<Repository | undefined> {
    try {
      const out = await runGit(folder, ['rev-parse', '--show-toplevel', '--absolute-git-dir']);
      const [root, gitDir] = out.trim().split('\n');
      return new Repository(path.normalize(root), path.normalize(gitDir));
    } catch {
      return undefined;
    }
  }

  get name(): string {
    return path.basename(this.root);
  }

  exec(args: string[], opts?: ExecOptions): Promise<string> {
    return runGit(this.root, args, opts);
  }

  abs(rel: string): string {
    return path.join(this.root, rel);
  }

  rel(absPath: string): string {
    return path.relative(this.root, absPath).split(path.sep).join('/');
  }

  contains(absPath: string): boolean {
    const r = path.relative(this.root, absPath);
    return !r.startsWith('..') && !path.isAbsolute(r);
  }

  async status(): Promise<Change[]> {
    const out = await this.exec(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const parts = out.split('\0');
    const changes: Change[] = [];
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i];
      if (entry.length < 4) continue;
      const x = entry[0];
      const y = entry[1];
      const p = entry.slice(3);
      let origPath: string | undefined;
      if (x === 'R' || x === 'C') origPath = parts[++i];
      if (x === '!') continue;
      let kind: ChangeKind;
      if (CONFLICT_CODES.has(x + y)) kind = 'conflict';
      else if (x === '?') kind = 'untracked';
      else if (x === 'R' || y === 'R') kind = 'renamed';
      else if (x === 'C') kind = 'copied';
      else if (x === 'A' || y === 'A') kind = 'added';
      else if (x === 'D' || y === 'D') kind = 'deleted';
      else if (x === 'T' || y === 'T') kind = 'typechange';
      else kind = 'modified';
      changes.push({ path: p, origPath, x, y, kind });
    }
    return changes;
  }

  async currentBranch(): Promise<string | undefined> {
    const out = (await this.exec(['branch', '--show-current'])).trim();
    return out || undefined;
  }

  async headShort(): Promise<string | undefined> {
    try {
      return (await this.exec(['rev-parse', '--short', 'HEAD'])).trim();
    } catch {
      return undefined;
    }
  }

  async hasHead(): Promise<boolean> {
    try {
      await this.exec(['rev-parse', '--verify', '-q', 'HEAD']);
      return true;
    } catch {
      return false;
    }
  }

  async upstream(branch?: string): Promise<string | undefined> {
    try {
      return (await this.exec(['rev-parse', '--abbrev-ref', `${branch ?? ''}@{upstream}`])).trim() || undefined;
    } catch {
      return undefined;
    }
  }

  async remotes(): Promise<string[]> {
    return (await this.exec(['remote'])).split('\n').map((s) => s.trim()).filter(Boolean);
  }

  async refs(): Promise<RefInfo[]> {
    const fmt = '%(refname)%00%(refname:short)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(HEAD)';
    const out = await this.exec(['for-each-ref', '--sort=-committerdate', `--format=${fmt}`, 'refs/heads', 'refs/remotes', 'refs/tags']);
    const refs: RefInfo[] = [];
    for (const line of out.split('\n')) {
      if (!line) continue;
      const [fullName, name, upstream, track, head] = line.split('\0');
      if (fullName.startsWith('refs/remotes/') && fullName.endsWith('/HEAD')) continue;
      const type = fullName.startsWith('refs/heads/') ? 'local' : fullName.startsWith('refs/remotes/') ? 'remote' : 'tag';
      refs.push({ fullName, name, type, upstream: upstream || undefined, track: track || undefined, isHead: head === '*' });
    }
    return refs;
  }

  state(): RepoState {
    const has = (p: string) => fs.existsSync(path.join(this.gitDir, p));
    if (has('rebase-merge') || has('rebase-apply')) return 'rebasing';
    if (has('MERGE_HEAD')) return 'merging';
    if (has('CHERRY_PICK_HEAD')) return 'cherry-picking';
    if (has('REVERT_HEAD')) return 'reverting';
    return 'normal';
  }

  readGitFile(name: string): string | undefined {
    try {
      return fs.readFileSync(path.join(this.gitDir, name), 'utf8');
    } catch {
      return undefined;
    }
  }

  /** Content of a file at a revision; empty string if it does not exist there. */
  async show(ref: string, relPath: string): Promise<string> {
    if (!ref) return '';
    try {
      return await this.exec(['show', `${ref}:${relPath}`]);
    } catch {
      return '';
    }
  }
}

/** Parse `--name-status -z` output. */
export function parseNameStatus(out: string): { status: string; path: string; origPath?: string }[] {
  const parts = out.split('\0');
  const res: { status: string; path: string; origPath?: string }[] = [];
  for (let i = 0; i < parts.length; i++) {
    const st = parts[i];
    if (!st) continue;
    if (st[0] === 'R' || st[0] === 'C') {
      const from = parts[++i];
      const to = parts[++i];
      res.push({ status: st[0], path: to, origPath: from });
    } else {
      res.push({ status: st[0], path: parts[++i] });
    }
  }
  return res;
}
