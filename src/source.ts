// Reading JSON files the same way everywhere: from the open document or the disk

import * as path from 'path';
import * as vscode from 'vscode';
import { ScanOptions } from './index/scanner';

// Files changed on disk are re-read after this long
export const DISK_CHANGE_MS = 500;
// A file that's gone is looked for again this often, in case the watcher missed it coming back
export const MISSING_MS = 2000;
// Time a chunk of work may take before yielding to the extension host
const SLICE_MS = 8;

/** JSONC allows comments and trailing commas; JSON Lines reads one value per line */
export function modeOf(uri: vscode.Uri, languageId: string | undefined): ScanOptions {
    const ext = path.posix.extname(uri.path).toLowerCase();
    if (languageId === 'jsonl' || ext === '.jsonl' || ext === '.ndjson') { return { lines: true }; }
    return { jsonc: languageId === 'jsonc' || ext === '.jsonc' };
}

export async function readFile(uri: vscode.Uri): Promise<{ text: string; bytes: Uint8Array }> {
    const bytes = await vscode.workspace.fs.readFile(uri);
    // Same decoding as the editor: UTF-8 without the byte order mark. Decoded in one go: pieces decoded
    // separately come back as two-byte strings, doubling the memory the text takes.
    return { text: new TextDecoder('utf-8', { ignoreBOM: false }).decode(bytes), bytes };
}

export function watchFile(uri: vscode.Uri, changed: () => void): vscode.FileSystemWatcher {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.joinPath(uri, '..'), path.posix.basename(uri.path)));
    watcher.onDidChange(changed);
    watcher.onDidCreate(changed);
    return watcher;
}

/** Whether a file has an editor on screen */
export function isShown(uri: vscode.Uri): boolean {
    const is = (other: vscode.Uri) => other.toString() === uri.toString();
    return vscode.window.visibleTextEditors.some(e => is(e.document.uri)) || vscode.window.tabGroups.all.some(({ activeTab }) => {
        const input = activeTab?.input;
        return input instanceof vscode.TabInputText ? is(input.uri) : input instanceof vscode.TabInputTextDiff && (is(input.original) || is(input.modified));
    });
}

/** Turns offsets into editor positions, with the line starts found once and reused */
export class Lines {
    private starts: Int32Array | undefined;
    constructor(private readonly text: string) {}

    position(offset: number): vscode.Position {
        const text = this.text;
        if (!this.starts) {
            const starts: number[] = [text.charCodeAt(0) === 0xfeff ? 1 : 0];
            for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) { starts.push(i + 1); }
            this.starts = Int32Array.from(starts);
        }
        const s = this.starts;
        let lo = 0, hi = s.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (s[mid] <= offset) { lo = mid; } else { hi = mid - 1; }
        }
        return new vscode.Position(lo, offset - s[lo]);
    }
}

/** 1-based line and column of an offset, counting a BOM as nothing and CRLF as one line break */
export function lineColumn(text: string, offset: number): { line: number; column: number } {
    let line = 1, lineStart = text.charCodeAt(0) === 0xfeff ? 1 : 0;
    for (let i = text.indexOf('\n', lineStart); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) {
        line++;
        lineStart = i + 1;
    }
    return { line, column: offset - lineStart + 1 };
}

/** Runs pausable work in slices, so the extension host stays responsive; undefined once it's no longer wanted */
export async function inSlices<T>(work: Generator<void, T>, isWanted: () => boolean): Promise<T | undefined> {
    for (;;) {
        const began = Date.now();
        let r = work.next();
        while (!r.done && Date.now() - began < SLICE_MS) { r = work.next(); }
        if (r.done) { return r.value; }
        await new Promise(resolve => setImmediate(resolve));
        if (!isWanted()) { return undefined; }
    }
}
