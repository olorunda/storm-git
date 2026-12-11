import * as vscode from 'vscode';
import { GitError } from './git';

export function nonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 32; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

export function errorText(e: unknown): string {
  if (e instanceof GitError) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}

export async function showError(prefix: string, e: unknown) {
  const text = errorText(e);
  const firstLine = text.split('\n').find((l) => l.trim()) ?? text;
  const choice = await vscode.window.showErrorMessage(`${prefix}: ${firstLine}`, ...(text.includes('\n') ? ['Show Details'] : []));
  if (choice === 'Show Details') {
    const doc = await vscode.workspace.openTextDocument({ content: text, language: 'log' });
    await vscode.window.showTextDocument(doc, { preview: true });
  }
}

export function withProgress<T>(title: string, task: () => Promise<T>): Thenable<T> {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: false }, task);
}

export function relativeTime(epochSeconds: number): string {
  const diff = Date.now() / 1000 - epochSeconds;
  const units: [number, string][] = [
    [60, 'second'],
    [60, 'minute'],
    [24, 'hour'],
    [7, 'day'],
    [4.35, 'week'],
    [12, 'month'],
    [Number.POSITIVE_INFINITY, 'year'],
  ];
  let value = diff;
  for (const [size, name] of units) {
    if (value < size) {
      const v = Math.max(1, Math.floor(value));
      return `${v} ${name}${v === 1 ? '' : 's'} ago`;
    }
    value /= size;
  }
  return '';
}
