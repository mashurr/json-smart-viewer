import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Build, buildIndex } from './index/build';
import { JsonIndex } from './index/query';
import { isScanError } from './index/scanner';
import { Comparison, Side, compare, fingerprint, itemLabel } from './compare';
import { accessorPath, formatJson, jsonPointer } from './copy';
import { Change, HostMessage, Kind, PAGE, PREVIEW_CHARS, Row, ViewMessage } from './protocol';
import { DISK_CHANGE_MS, Lines, MISSING_MS, inSlices, isShown, lineColumn, modeOf, readFile, watchFile } from './source';

// Compare again once typing pauses for this long
const QUIET_MS = 300;
// Selecting a value bigger than this selects only its start in the editor
const MAX_SELECT_CHARS = 10000;
// Strings that only differ further in than this are shown from just before the difference
const DIFFERENCE_AT = 60;
const LEAD_IN = 20;

/** One of the two files: its text, index and fingerprints, kept up to date */
class Source implements vscode.Disposable {
    side: Side | undefined;
    problem: string | undefined;
    /** Goes up with every change to the file; `loaded` is the one last read */
    private edition = 0;
    private loaded = -1;
    private loading: { edition: number; done: Promise<void> } | undefined;
    private build: Build | undefined;
    private lines: Lines | undefined;
    /** The document version the index was made from, if the file is open */
    private version: number | undefined;
    private retry: NodeJS.Timeout | undefined;
    private readonly disposables: vscode.Disposable[] = [];

    constructor(private readonly extensionPath: string, readonly uri: vscode.Uri, private readonly changed: (soon: number) => void) {
        const mark = (soon: number) => this.mark(soon);
        const isMine = (d: vscode.TextDocument) => d.uri.toString() === uri.toString();
        this.disposables.push(
            vscode.workspace.onDidChangeTextDocument(e => { if (isMine(e.document) && e.contentChanges.length) { mark(QUIET_MS); } }),
            // Unsaved changes can come and go with the document
            vscode.workspace.onDidOpenTextDocument(d => { if (isMine(d) && d.getText() !== this.side?.ix.text) { mark(0); } }),
            vscode.workspace.onDidCloseTextDocument(d => { if (isMine(d) && d.isDirty) { mark(0); } }),
            watchFile(uri, () => { if (!this.document) { mark(DISK_CHANGE_MS); } }),
        );
    }

    private get document(): vscode.TextDocument | undefined { return vscode.workspace.textDocuments.find(d => d.uri.toString() === this.uri.toString()); }

    private mark(soon: number) {
        clearTimeout(this.retry);
        this.edition++;
        this.changed(soon);
    }

    /** Whether what was read is still what's in the file */
    get isCurrent(): boolean { return this.loaded === this.edition; }

    /** Reads and indexes the file if it changed. Asking again while that's going on waits for the same read. */
    load(): Promise<void> {
        if (this.loading?.edition !== this.edition) {
            this.build?.cancel();
            this.loading = { edition: this.edition, done: this.read(this.edition) };
        }
        return this.loading!.done;
    }

    private async read(edition: number): Promise<void> {
        const isWanted = () => edition === this.edition;
        const done = (side: Side | undefined, problem?: string) => {
            if (!isWanted()) { return; }
            this.side = side;
            this.problem = problem;
            this.loaded = edition;
        };
        let text: string, bytes: Uint8Array | undefined, document = this.document;
        try {
            if (document) { text = document.getText(); } else {
                try { ({ text, bytes } = await readFile(this.uri)); } catch (e) {
                    if (this.uri.scheme === 'file') { throw e; }
                    // E.g. an older version from Git or the Timeline, which only exists as a document
                    document = await vscode.workspace.openTextDocument(this.uri);
                    text = document.getText();
                }
            }
        } catch (e) {
            // It may come back, or its provider may not be ready yet, like Git right after VS Code starts
            if (isWanted() && (this.uri.scheme !== 'file' || (e instanceof vscode.FileSystemError && e.code === 'FileNotFound'))) { this.retry = setTimeout(() => this.mark(0), MISSING_MS); }
            return done(undefined, `Could not read the file: ${e instanceof Error ? e.message : String(e)}`);
        }
        if (!isWanted()) { return; }
        this.version = document?.version;
        this.lines = undefined;
        const build = this.build = buildIndex(this.extensionPath, text, modeOf(this.uri, document?.languageId), () => {}, bytes, true);
        const result = await build.result;
        if (!isWanted()) { return; }
        if (isScanError(result)) {
            const at = result.offset < 0 ? undefined : lineColumn(text, result.offset);
            return done(undefined, `${at ? `Line ${at.line}, column ${at.column}: ` : ''}${result.message}`);
        }
        const ix = new JsonIndex(text, result, 0), side = result.prints ? { ix, ...result.prints } : await inSlices(fingerprint(ix), isWanted);
        if (side) { done(side); }
    }

    /** Selects a node in the file's editor, opening it in `column` if it isn't on screen */
    async select(node: number, column: vscode.ViewColumn) {
        const ix = this.side?.ix;
        if (!ix || (this.document && this.document.version !== this.version && this.version !== undefined)) { return; }
        const start = ix.hitStart(node), end = ix.end(node) - start <= MAX_SELECT_CHARS ? ix.end(node) : ix.start(node) + 1;
        const lines = this.lines ??= new Lines(ix.text), selection = new vscode.Range(lines.position(start), lines.position(end));
        const editor = vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === this.uri.toString());
        if (editor) {
            editor.selection = new vscode.Selection(selection.start, selection.end);
            editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
            return;
        }
        await vscode.commands.executeCommand('vscode.open', this.uri, { viewColumn: column, preserveFocus: true, selection });
    }

    dispose() {
        this.edition++;
        clearTimeout(this.retry);
        this.build?.cancel();
        this.disposables.forEach(d => d.dispose());
    }
}

/** A tab showing what changed between two JSON files */
export class ComparePanel {
    static readonly viewType = 'jsonSmartCompare';
    private static readonly panels = new Map<string, ComparePanel>();
    private static key(left: vscode.Uri, right: vscode.Uri) { return `${left.toString()}\n${right.toString()}`; }

    static show(context: vscode.ExtensionContext, left: vscode.Uri, right: vscode.Uri) {
        const open = ComparePanel.panels.get(ComparePanel.key(left, right));
        if (open) { open.panel.reveal(undefined, false); return; }
        new ComparePanel(context, vscode.window.createWebviewPanel(ComparePanel.viewType, '', { viewColumn: vscode.ViewColumn.Active }), left, right);
    }

    /** Fills a tab VS Code kept across a reload */
    static restore(context: vscode.ExtensionContext, panel: vscode.WebviewPanel, state: unknown) {
        const files = (state as { files?: unknown } | undefined)?.files;
        if (!Array.isArray(files) || files.length !== 2 || !files.every(f => typeof f === 'string' && f)) { panel.dispose(); return; }
        const [left, right] = (files as string[]).map(f => vscode.Uri.parse(f));
        if (ComparePanel.panels.has(ComparePanel.key(left, right))) { panel.dispose(); return; }
        new ComparePanel(context, panel, left, right);
    }

    private left: Source;
    private right: Source;
    private result: { version: number; l: Side; r: Side; rows: Comparison } | undefined;
    private version = 0;
    private run = 0;
    private timer: NodeJS.Timeout | undefined;
    private viewReady = false;
    private last: HostMessage[] = [];
    private readonly disposables: vscode.Disposable[] = [];

    private constructor(private readonly context: vscode.ExtensionContext, private readonly panel: vscode.WebviewPanel, left: vscode.Uri, right: vscode.Uri) {
        const changed = (soon: number) => this.schedule(soon);
        this.left = new Source(context.extensionPath, left, changed);
        this.right = new Source(context.extensionPath, right, changed);
        this.panel.webview.options = { enableScripts: true, localResourceRoots: ['media', 'out'].map(d => vscode.Uri.file(path.join(context.extensionPath, d))) };
        this.panel.webview.onDidReceiveMessage((m: ViewMessage) => this.receive(m), undefined, this.disposables);
        this.panel.onDidDispose(() => this.dispose(), undefined, this.disposables);
        this.name();
        this.panel.webview.html = this.html();
        this.schedule(0);
    }

    /** Registers the tab under its two files and names it after them */
    private name() {
        for (const [key, panel] of ComparePanel.panels) { if (panel === this) { ComparePanel.panels.delete(key); } }
        ComparePanel.panels.set(ComparePanel.key(this.left.uri, this.right.uri), this);
        const [left, right] = labels(this.left.uri, this.right.uri);
        this.panel.title = `${left} ↔ ${right}`;
    }

    private schedule(ms: number) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.compare(), ms);
    }

    private async compare() {
        const run = ++this.run, isWanted = () => run === this.run;
        if (!this.last.length) { this.post({ type: 'compareStatus', text: 'Comparing…' }); }
        const { left, right } = this;
        await Promise.all([left.load(), right.load()]);
        // A file that changed in the meantime has already asked for another comparison
        if (!isWanted() || !left.isCurrent || !right.isCurrent) { return; }
        const names = labels(left.uri, right.uri);
        const problems = [left, right].map((s, i) => s.problem && `${names[i]}: ${s.problem}`).filter(Boolean);
        if (!left.side || !right.side) {
            this.post({ type: 'compareStatus', text: problems.join('\n'), error: true, stale: !!this.result });
            return;
        }
        const l = left.side, r = right.side;
        const rows = await inSlices(compare(l, r), isWanted);
        if (!rows) { return; }
        const version = ++this.version, n = l.ix.data.count, count = (c: Change) => rows.changes.reduce((sum, x) => sum + (x === c ? 1 : 0), 0);
        this.result = { version, l, r, rows };
        this.post({
            type: 'comparison', version, left: names[0], right: names[1], files: [left.uri.toString(), right.uri.toString()],
            counts: { changed: count(Change.Changed), added: count(Change.Added), removed: count(Change.Removed), moved: count(Change.Moved) }, capped: rows.capped,
            // Nodes on the right are numbered after those on the left
            ids: Int32Array.from(rows.right, (id, i) => id < 0 ? rows.left[i] : id + n), depths: Int32Array.from(rows.depths), changes: Uint8Array.from(rows.changes),
        });
    }

    private receive(m: ViewMessage) {
        const result = this.result;
        switch (m.type) {
            case 'ready':
                this.viewReady = true;
                this.last.forEach(x => void this.panel.webview.postMessage(x));
                return;
            case 'swap':
                [this.left, this.right] = [this.right, this.left];
                this.name();
                this.schedule(0);
                return;
        }
        if (!result || !('version' in m) || m.version !== result.version) { return; }
        const { l, r, rows } = result, n = l.ix.data.count;
        const locate = (id: number) => id < n ? { ix: l.ix, node: id, onRight: false } : { ix: r.ix, node: id - n, onRight: true };
        switch (m.type) {
            case 'filteredRows': {
                const out: Row[] = [];
                for (let i = Math.max(0, m.start); i < Math.min(rows.depths.length, m.start + Math.min(m.count, PAGE)); i++) { out.push(this.row(l, r, rows, i)); }
                this.post({ type: 'filteredRows', version: m.version, rows: out });
                break;
            }
            case 'children': {
                // Inside something added, removed or changed into an object or array
                const { ix, node, onRight } = locate(m.id);
                const inside = ix.rows(node, m.start, Math.min(m.count, PAGE)).map(row => ({ ...row, id: onRight ? row.id + n : row.id, json: undefined }));
                this.post({ type: 'rows', version: m.version, id: m.id, start: m.start, rows: inside });
                break;
            }
            case 'select': {
                const { node, onRight } = locate(m.id), at = (onRight ? rows.right : rows.left).indexOf(node);
                const other = at < 0 ? -1 : (onRight ? rows.left : rows.right)[at];
                const [main, side] = onRight ? [this.right, this.left] : [this.left, this.right];
                const column = this.panel.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One;
                // On both sides if both are on screen; otherwise at least where the value is
                if (other >= 0 && isShown(side.uri)) { void side.select(other, column); }
                if (!(other >= 0 && isShown(side.uri)) || isShown(main.uri)) { void main.select(node, column); }
                break;
            }
            case 'copy': {
                const { ix, node } = locate(m.id), steps = ix.pathAt(ix.hitStart(node)).path, kind = ix.kind(node), raw = ix.text.slice(ix.start(node), ix.end(node));
                const text = m.what === 'path' ? accessorPath(steps) : m.what === 'pointer' ? jsonPointer(steps)
                    : kind === Kind.String ? JSON.parse(raw) as string : kind === Kind.Object || kind === Kind.Array ? formatJson(ix.text, ix.start(node), ix.end(node)) : raw;
                void vscode.env.clipboard.writeText(text).then(() => this.post({ type: 'toast', text: `Copied ${m.what === 'value' ? 'value' : m.what === 'path' ? 'path' : 'JSON Pointer'} of ${accessorPath(steps)}` }));
                break;
            }
        }
    }

    private row(l: Side, r: Side, rows: Comparison, i: number): Row {
        const right = rows.right[i], onRight = right >= 0, ix = onRight ? r.ix : l.ix, node = onRight ? right : rows.left[i];
        const index = onRight ? rows.rightIndex[i] : rows.leftIndex[i], change = rows.changes[i];
        const key = ix.data.key[node] >= 0 ? ix.keyOf(node) : index >= 0 ? index : undefined;
        const row: Row = { ...ix.rowWithPreview(node, key), id: onRight ? node + l.ix.data.count : node, json: undefined, change };
        const notes: string[] = [];
        if (change === Change.Changed) {
            row.was = l.ix.rowWithPreview(rows.left[i]);
            if (row.kind === Kind.String && row.was.kind === Kind.String) { showDifference(l.ix, rows.left[i], row.was, ix, node, row); }
        } else if (typeof key === 'number' && rows.depths[i + 1] > rows.depths[i]) {
            // Which item this is: it's open, so there's no preview to tell
            const label = itemLabel(ix, node), value = label === undefined ? undefined : ix.row(label);
            if (value) { notes.push(`${ix.keyOf(label!)}: ${value.text}`); }
        }
        if (change === Change.Moved) { notes.push(`moved from ${rows.leftIndex[i].toLocaleString()}`); }
        if (notes.length) { row.note = notes.join(', '); }
        return row;
    }

    private post(m: HostMessage) {
        // Kept for when the page is shown again: the last result, and anything that's wrong now
        if (m.type === 'comparison') { this.last = [m]; } else if (m.type === 'compareStatus') { this.last = [...this.last.filter(x => x.type === 'comparison'), m]; }
        if (this.viewReady) { void this.panel.webview.postMessage(m); }
    }

    private html(): string {
        const webview = this.panel.webview, nonce = crypto.randomBytes(16).toString('hex');
        const uri = (...p: string[]) => webview.asWebviewUri(vscode.Uri.file(path.join(this.context.extensionPath, ...p))).toString();
        return fs.readFileSync(path.join(this.context.extensionPath, 'media', 'compare.html'), 'utf8')
            .replace(/{{NONCE}}/g, () => nonce)
            .replace('{{CSP_SOURCE}}', () => webview.cspSource)
            .replace('{{FILES}}', () => encodeURIComponent(JSON.stringify([this.left.uri.toString(), this.right.uri.toString()])))
            .replace('{{STYLE_URI}}', () => uri('media', 'viewer.css'))
            .replace('{{SCRIPT_URI}}', () => uri('out', 'compare.js'));
    }

    private dispose() {
        this.run++;
        clearTimeout(this.timer);
        for (const [key, panel] of ComparePanel.panels) { if (panel === this) { ComparePanel.panels.delete(key); } }
        this.left.dispose();
        this.right.dispose();
        this.disposables.forEach(d => d.dispose());
    }
}

/** Shows two long strings from just before where they start to differ, so the difference is in view */
function showDifference(li: JsonIndex, left: number, was: Row, ri: JsonIndex, right: number, row: Row) {
    if (!was.truncated && !row.truncated && Math.max(was.text!.length, row.text!.length) <= DIFFERENCE_AT) { return; }
    const a = JSON.parse(li.text.slice(li.start(left), li.end(left))) as string, b = JSON.parse(ri.text.slice(ri.start(right), ri.end(right))) as string;
    let at = 0;
    while (at < a.length && at < b.length && a.charCodeAt(at) === b.charCodeAt(at)) { at++; }
    if (at <= DIFFERENCE_AT) { return; }
    const from = at - LEAD_IN;
    for (const [target, text] of [[was, a], [row, b]] as const) {
        target.text = text.slice(from, from + PREVIEW_CHARS);
        target.truncated = from + PREVIEW_CHARS < text.length || undefined;
        target.cutBefore = true;
    }
}

/** Short names that tell two files apart */
export function labels(left: vscode.Uri, right: vscode.Uri): [string, string] {
    const base = (u: vscode.Uri) => path.posix.basename(u.path);
    if (base(left) !== base(right)) { return [base(left), base(right)]; }
    const label = (u: vscode.Uri) => {
        if (u.scheme === 'git') {
            let ref: unknown;
            try { ref = (JSON.parse(u.query) as { ref?: unknown }).ref; } catch { ref = undefined; }
            // Git's own shorthand: nothing or ~ for the index
            return `${base(u)} (${typeof ref !== 'string' || !ref || ref === '~' ? 'Index' : /^[0-9a-f]{40}$/.test(ref) ? ref.slice(0, 7) : ref})`;
        }
        return u.scheme === 'file' || u.scheme === 'vscode-remote' ? base(u) : `${base(u)} (${u.scheme})`;
    };
    const [a, b] = [label(left), label(right)];
    return a !== b ? [a, b] : [vscode.workspace.asRelativePath(left), vscode.workspace.asRelativePath(right)];
}
