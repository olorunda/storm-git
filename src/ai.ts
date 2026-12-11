import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { Change, Repository } from './git';

/** Something that can turn a diff into a commit message. */
export interface Agent {
  id: string;
  name: string;
  detail: string;
  /** Icon file taken from the agent's own extension, if installed. */
  iconPath?: string;
  /** Fallback codicon name. */
  codicon: string;
  generate(ctx: GenerateContext, token: vscode.CancellationToken): Promise<string>;
}

export interface GenerateContext {
  repo: Repository;
  changes: Change[];
}

const MAX_DIFF = 60_000;

// ------------------------------------------------------------------ prompt

async function buildPrompt(ctx: GenerateContext): Promise<{ instruction: string; diff: string }> {
  const { repo, changes } = ctx;
  const tracked = changes.filter((c) => c.kind !== 'untracked');
  const untracked = changes.filter((c) => c.kind === 'untracked');
  let diff = '';
  if (tracked.length) {
    const paths = [...new Set(tracked.flatMap((c) => (c.origPath ? [c.path, c.origPath] : [c.path])))];
    const base = (await repo.hasHead()) ? ['HEAD'] : ['--cached'];
    diff += await repo.exec(['diff', ...base, '--no-color', '-M', '--', ...paths]).catch(() => '');
  }
  for (const c of untracked) {
    if (diff.length > MAX_DIFF) break;
    try {
      const text = (await fs.promises.readFile(repo.abs(c.path), 'utf8')).split('\n').slice(0, 200).join('\n');
      diff += `\ndiff --git a/${c.path} b/${c.path}\nnew file\n--- /dev/null\n+++ b/${c.path}\n${text.replace(/^/gm, '+')}\n`;
    } catch {
      diff += `\nnew file: ${c.path}\n`;
    }
  }
  if (diff.length > MAX_DIFF) diff = diff.slice(0, MAX_DIFF) + '\n\n[diff truncated]';
  const recent = (await repo.exec(['log', '-n', '12', '--format=%s']).catch(() => '')).trim();
  const branch = (await repo.currentBranch()) ?? '';

  const instruction = [
    'You write git commit messages. Write ONE commit message for the diff provided.',
    'Rules:',
    '- First line: a concise summary in the imperative mood, at most 72 characters.',
    '- If the change is non-trivial, add a blank line and a short body (wrapped at 72 characters) explaining what changed and why. Bullet points are fine.',
    "- Match the repository's existing style (for example Conventional Commits like 'feat:', 'fix:', 'refactor:') if the recent commits use one.",
    '- Output ONLY the commit message: no code fences, no quotes, no explanations, no preamble.',
    branch ? `Current branch: ${branch}` : '',
    recent ? `Recent commit messages in this repository:\n${recent}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  return { instruction, diff: diff || '(no textual diff available; files: ' + changes.map((c) => c.path).join(', ') + ')' };
}

/** Strip code fences, quotes and chatty preambles that some models add. */
export function cleanMessage(raw: string): string {
  let s = raw.replace(/\r/g, '').trim();
  const fence = /^```[a-z]*\n([\s\S]*?)\n```$/i.exec(s);
  if (fence) s = fence[1].trim();
  s = s.replace(/^(here('s| is) (a|the|your) )?(suggested )?commit message:?\s*\n+/i, '');
  s = s.replace(/^commit message:\s*/i, '');
  if (/^["'`].*["'`]$/s.test(s) && !s.includes('\n')) s = s.slice(1, -1);
  return s.trim();
}

// ------------------------------------------------------------------ helpers

function extensionIcon(match: (pkg: any) => boolean): string | undefined {
  const ext = vscode.extensions.all.find((e) => {
    try {
      return match(e.packageJSON);
    } catch {
      return false;
    }
  });
  const icon = ext?.packageJSON?.icon;
  if (!ext || !icon) return undefined;
  const p = path.join(ext.extensionPath, icon);
  return fs.existsSync(p) ? p : undefined;
}

const SEARCH_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin'), path.join(os.homedir(), '.npm-global/bin'), path.join(os.homedir(), '.bun/bin'), path.join(os.homedir(), '.claude/local')];

function findBinary(name: string): string | undefined {
  const dirs = [...(process.env.PATH ?? '').split(path.delimiter), ...SEARCH_DIRS];
  for (const d of dirs) {
    if (!d) continue;
    const p = path.join(d, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      /* keep looking */
    }
  }
  return undefined;
}

function runCli(bin: string, args: string[], stdin: string, cwd: string, token: vscode.CancellationToken): Promise<string> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, PATH: [...SEARCH_DIRS, process.env.PATH ?? ''].join(path.delimiter), NO_COLOR: '1' };
    const child = spawn(bin, args, { cwd, env });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${path.basename(bin)} timed out after 3 minutes`));
    }, 180_000);
    const sub = token.onCancellationRequested(() => {
      child.kill();
      reject(new vscode.CancellationError());
    });
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (e) => {
      clearTimeout(timer);
      sub.dispose();
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      sub.dispose();
      const stdout = Buffer.concat(out).toString('utf8');
      if (code === 0 && stdout.trim()) resolve(stdout);
      else reject(new Error((Buffer.concat(err).toString('utf8') || stdout || `${path.basename(bin)} exited with code ${code}`).trim().slice(0, 2000)));
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(stdin);
  });
}

// ------------------------------------------------------------------ agents

function antigravityAgent(): Agent {
  return {
    id: 'antigravity',
    name: 'Antigravity (Gemini)',
    detail: "Antigravity's built-in commit message generator. It looks at all changes in the repository.",
    iconPath: extensionIcon((p) => p.name === 'google-antigravity'),
    codicon: 'sparkle',
    async generate(ctx, token) {
      // Antigravity writes into the built-in Git input box and focuses the Source Control view.
      // Keep whatever was in that box, then put the user back in the Storm Git view.
      const gitApi = vscode.extensions.getExtension<any>('vscode.git')?.exports?.getAPI?.(1);
      const builtin = gitApi?.repositories?.find((r: any) => r.rootUri?.fsPath === ctx.repo.root);
      const previous: string | undefined = builtin?.inputBox?.value;
      const sub = token.onCancellationRequested(() => vscode.commands.executeCommand('antigravity.cancelGenerateCommitMessage', ctx.repo.root));
      try {
        const result = await vscode.commands.executeCommand<string | undefined>('antigravity.generateCommitMessage', ctx.repo.root);
        if (token.isCancellationRequested) throw new vscode.CancellationError();
        if (!result) throw new Error('Antigravity did not return a message (are you signed in to Antigravity?)');
        return result;
      } finally {
        sub.dispose();
        if (builtin?.inputBox && previous !== undefined) builtin.inputBox.value = previous;
        void vscode.commands.executeCommand('workbench.view.extension.stormGit');
        void vscode.commands.executeCommand('stormGit.commitMessage.focus');
      }
    },
  };
}

interface CliSpec {
  id: string;
  bin: string;
  name: string;
  codicon: string;
  icon: (p: any) => boolean;
  /** Build argv and stdin from the instruction and diff. */
  invoke: (instruction: string, diff: string) => { args: string[]; stdin: string };
}

const CLI_AGENTS: CliSpec[] = [
  {
    id: 'claude',
    bin: 'claude',
    name: 'Claude Code',
    codicon: 'hubot',
    icon: (p) => p.publisher?.toLowerCase() === 'anthropic' && p.name === 'claude-code',
    invoke: (instruction, diff) => {
      const model = vscode.workspace.getConfiguration('stormGit').get<string>('ai.claudeModel', 'haiku');
      return {
        args: ['-p', instruction, '--tools', '', '--no-session-persistence', '--output-format', 'text', ...(model ? ['--model', model] : [])],
        stdin: diff,
      };
    },
  },
  {
    id: 'gemini',
    bin: 'gemini',
    name: 'Gemini CLI',
    codicon: 'sparkle',
    icon: (p) => p.publisher === 'Google' && /gemini/i.test(p.name),
    invoke: (instruction, diff) => ({ args: ['-p', instruction], stdin: diff }),
  },
  {
    id: 'codex',
    bin: 'codex',
    name: 'OpenAI Codex',
    codicon: 'hubot',
    icon: (p) => p.publisher === 'openai',
    invoke: (instruction, diff) => ({ args: ['exec', '--skip-git-repo-check', '-'], stdin: `${instruction}\n\nDiff:\n${diff}` }),
  },
  {
    id: 'opencode',
    bin: 'opencode',
    name: 'opencode',
    codicon: 'terminal',
    icon: (p) => /opencode/i.test(p.name ?? ''),
    invoke: (instruction, diff) => ({ args: ['run', `${instruction}\n\nDiff:\n${diff}`], stdin: '' }),
  },
  {
    id: 'cursor-agent',
    bin: 'cursor-agent',
    name: 'Cursor Agent',
    codicon: 'hubot',
    icon: () => false,
    invoke: (instruction, diff) => ({ args: ['-p', `${instruction}\n\nDiff:\n${diff}`, '--output-format', 'text'], stdin: '' }),
  },
];

function cliAgent(spec: CliSpec, bin: string): Agent {
  return {
    id: spec.id,
    name: spec.name,
    detail: `Runs ${bin}`,
    iconPath: extensionIcon(spec.icon),
    codicon: spec.codicon,
    async generate(ctx, token) {
      const { instruction, diff } = await buildPrompt(ctx);
      const { args, stdin } = spec.invoke(instruction, diff);
      return runCli(bin, args, stdin, ctx.repo.root, token);
    },
  };
}

/** Models registered through VS Code's Language Model API (e.g. GitHub Copilot). */
async function languageModelAgents(): Promise<Agent[]> {
  const lm = (vscode as any).lm;
  if (!lm?.selectChatModels) return [];
  let models: any[] = [];
  try {
    models = await lm.selectChatModels({});
  } catch {
    return [];
  }
  const vendorIcon = (vendor: string) =>
    vendor === 'copilot' ? extensionIcon((p) => p.publisher === 'GitHub' && p.name === 'copilot-chat') ?? extensionIcon((p) => p.publisher === 'GitHub' && p.name === 'copilot') : undefined;
  return models.map((m) => ({
    id: `lm:${m.vendor}:${m.id}`,
    name: m.name || m.family || m.id,
    detail: `${m.vendor} language model`,
    iconPath: vendorIcon(m.vendor),
    codicon: m.vendor === 'copilot' ? 'copilot' : 'sparkle',
    async generate(ctx: GenerateContext, token: vscode.CancellationToken) {
      const { instruction, diff } = await buildPrompt(ctx);
      const Msg = (vscode as any).LanguageModelChatMessage;
      const res = await m.sendRequest([Msg.User(`${instruction}\n\nDiff:\n${diff}`)], {}, token);
      let text = '';
      for await (const part of res.text) text += part;
      return text;
    },
  }));
}

export async function detectAgents(): Promise<Agent[]> {
  const agents: Agent[] = [];
  const commands = await vscode.commands.getCommands(true);
  if (commands.includes('antigravity.generateCommitMessage')) agents.push(antigravityAgent());
  for (const spec of CLI_AGENTS) {
    const bin = findBinary(spec.bin);
    if (bin) agents.push(cliAgent(spec, bin));
  }
  agents.push(...(await languageModelAgents()));
  return agents;
}
