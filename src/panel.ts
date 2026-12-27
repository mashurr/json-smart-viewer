import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { HostMessage, Kind, PAGE, Page, PathStep, TableColumn, TableInfo, TableSort, ViewMessage, leafRange } from './protocol';
import { EditLog } from './editLog';
import { Build, buildIndex } from './index/build';
import { JsonIndex } from './index/query';
import { isScanError } from './index/scanner';
import { Searcher } from './search';
import { Filter, buildFilter, filteredRows } from './filter';
import { accessorPath, formatJson, jsonPointer } from './copy';
import { EditTarget, nodeAt, problemWith, replaceInside } from './edit';
import { SortJob, findTables, nodeByPointer, sortInWorker, sortKeys, tableColumns, tableInfo, tableRows, tableShape } from './table';

// How often indexing progress is sent to the webview
const PROGRESS_MS = 100;
// Rebuild once typing pauses for this long (or twice the last build time, if longer)
const QUIET_MS = 300;
// Only report invalid text after it has stayed invalid this long, so pauses mid-word don't flash errors
const PROBLEM_DELAY_MS = 1500;
// Wait for the cursor to settle before revealing it in the viewer
const CURSOR_MS = 100;
// Files changed on disk are re-read after this long
const DISK_CHANGE_MS = 500;
// A file that's gone is looked for again this often, in case the watcher missed it coming back
const MISSING_MS = 2000;
// A selection event this soon after the viewer selected the same range is the viewer's own
const OWN_SELECTION_MS = 5000;
// The cursor moving on its own this soon after the viewer changed a value isn't the user's doing
const OWN_EDIT_MS = 1000;
// Reveals open at most this many levels; deeper paths stop at that ancestor (row ids are
// paths, so opening 100,000 levels would build billions of characters)
const MAX_REVEAL_DEPTH = 1000;
// Opening the file beside the viewer moves the viewer, so it waits to see whether a click becomes a double-click
const DOUBLE_CLICK_MS = 300;
// Clicking a value bigger than this selects only its start in the editor
const MAX_SELECT_CHARS = 10000;
// Longer values are edited in the file itself
const MAX_EDIT_CHARS = 10_000;
// VS Code doesn't let extensions open files bigger than this, so they can't change them either
const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
// Copying a value bigger than this asks first
const CONFIRM_COPY_CHARS = 50_000_000;

export const VIEW_TYPE = 'jsonSmartViewer';

/** A viewer for one file, linked to its editor */
export class ViewerPanel {
    private static readonly panels = new Map<string, ViewerPanel>();

    static show(context: vscode.ExtensionContext, uri: vscode.Uri, document: vscode.TextDocument | undefined, sourceColumn: vscode.ViewColumn | undefined) {
        const open = ViewerPanel.panels.get(uri.toString());
        if (open) {
            open.panel.reveal(undefined, true);
            return;
        }
        ViewerPanel.panels.set(uri.toString(), new ViewerPanel(context, ViewerPanel.open(uri), uri, document, sourceColumn));
    }

    /** Fills a tab VS Code kept across a reload; `state` is what the page saved, including its file */
    static restore(context: vscode.ExtensionContext, panel: vscode.WebviewPanel, state: unknown) {
        const file = (state as { file?: unknown } | undefined)?.file;
        // A viewer of selected text has no file to read it from again
        const uri = typeof file === 'string' && file ? vscode.Uri.parse(file) : undefined;
        if (!uri || ViewerPanel.panels.has(uri.toString())) { panel.dispose(); return; }
        // If the file's own tab isn't back yet, the viewer reads the disk and links up when it opens
        const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
        ViewerPanel.panels.set(uri.toString(), new ViewerPanel(context, panel, uri, document, undefined));
    }

    private static open(uri: vscode.Uri, prefix = ''): vscode.WebviewPanel {
        return vscode.window.createWebviewPanel(VIEW_TYPE, `JSON Smart View: ${prefix}${path.posix.basename(uri.path)}`,
            { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true });
    }

    /** A viewer for selected text, e.g. JSON inside a log file; a fixed snapshot, not linked to later edits */
    static showSelection(context: vscode.ExtensionContext, document: vscode.TextDocument, base: number, text: string, sourceColumn: vscode.ViewColumn | undefined) {
        new ViewerPanel(context, ViewerPanel.open(document.uri, 'selection in '), document.uri, undefined, sourceColumn, { text, base, document, version: document.version });
    }

    private readonly fileName: string;
    private index: JsonIndex | undefined;
    /** Shown instead of the tree when there's no valid version to show */
    private invalid: HostMessage | undefined;
    /** Latest error in edited text while the last valid version stays on screen */
    private problem: HostMessage | undefined;
    private problemSince: number | undefined;
    private problemTimer: NodeJS.Timeout | undefined;
    private problemShown = false;
    private build: Build | undefined;
    private lastBuildMs = 0;
    private rebuildTimer: NodeJS.Timeout | undefined;
    private cursorTimer: NodeJS.Timeout | undefined;
    private openTimer: NodeJS.Timeout | undefined;
    private progress: HostMessage | undefined;
    private viewReady = false;
    private edits = new EditLog();
    private watcher: vscode.FileSystemWatcher | undefined;
    private lineStarts: Int32Array | undefined;
    private ownSelection: { selection: vscode.Selection; at: number } | undefined;
    private readonly searcher = new Searcher();
    /** JSON decoded from strings: each has its own index, with ids numbered after the main index's */
    private subs: { base: number; ix: JsonIndex; owner: number }[] = [];
    private nextBase = 0;
    /** The table on show: its columns and the row orders sorted so far */
    private table: { version: number; info: TableInfo; columns: TableColumn[]; orders: Map<string, Int32Array> } | undefined;
    private sortJob: { key: string; cancel(): void } | undefined;
    private tablesRun = 0;
    private query = '';
    /** All matches for the query, once the search has finished */
    private matches: number[] | undefined;
    /** Whether the tree shows only matches, and the rows that leaves */
    private filtering = false;
    private filter: Filter | undefined;
    private filterRun = 0;
    /** The value being edited in the viewer */
    private target: (EditTarget & { version: number; id: number }) | undefined;
    /** True while the viewer itself changes the file, which then shows without waiting for a pause */
    private ownEdit = false;
    private ownEditAt = 0;
    /** Edits, saves and undos from the viewer, one after the other */
    private changes: Promise<void> = Promise.resolve();
    /** Called once the index has caught up with the file */
    private settled: (() => void)[] = [];
    private editable = true;
    private readonly disposables: vscode.Disposable[] = [];

    /** `document` is absent for files VS Code doesn't share with extensions (over 50 MB) or that aren't open */
    private constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly panel: vscode.WebviewPanel,
        private readonly uri: vscode.Uri,
        private document: vscode.TextDocument | undefined,
        private readonly sourceColumn: vscode.ViewColumn | undefined,
        private readonly snapshot?: { text: string; base: number; document: vscode.TextDocument; version: number; lines?: boolean },
    ) {
        const roots = ['media', 'out'].map(d => vscode.Uri.file(path.join(context.extensionPath, d)));
        this.fileName = path.posix.basename(uri.path);
        // Set here for restored tabs too: the extension's folder changes with every update
        this.panel.webview.options = { enableScripts: true, localResourceRoots: roots };
        this.panel.webview.html = this.html();
        this.panel.webview.onDidReceiveMessage((m: ViewMessage) => this.receive(m), undefined, this.disposables);
        this.panel.onDidDispose(() => this.dispose(), undefined, this.disposables);

        const isMine = (d: vscode.TextDocument) => d.uri.toString() === uri.toString();
        this.disposables.push(
            vscode.workspace.onDidChangeTextDocument(e => {
                if (e.document === this.document && e.contentChanges.length) { this.edited(e.contentChanges); }
            }),
            vscode.workspace.onDidOpenTextDocument(d => { if (isMine(d) && !this.document && !this.snapshot) { this.follow(d); } }),
            vscode.workspace.onDidCloseTextDocument(d => { if (d === this.document) { this.follow(undefined); } }),
            vscode.window.onDidChangeTextEditorSelection(e => {
                if (e.textEditor.document !== this.document) { return; }
                // The user is in the file now: a click still waiting to open it must not move their cursor
                clearTimeout(this.openTimer);
                // Changing a value moves the cursor behind it, which isn't the user going anywhere
                if (e.kind === undefined && (this.ownEdit || Date.now() - this.ownEditAt < OWN_EDIT_MS)) { return; }
                // Skip the selection the viewer itself just made; follow every other move (keys, mouse, Go to Symbol, Find…)
                const own = this.ownSelection;
                if (own && Date.now() - own.at < OWN_SELECTION_MS && e.selections.length === 1 && e.selections[0].isEqual(own.selection)) { return; }
                clearTimeout(this.cursorTimer);
                this.cursorTimer = setTimeout(() => this.revealCursor(e.textEditor.selection.active), CURSOR_MS);
            }),
        );
        if (!document && !snapshot) { this.watchDisk(); }
        void this.rebuild();
    }

    /** Switches between following the open document and the file on disk */
    private follow(document: vscode.TextDocument | undefined) {
        this.document = document;
        this.edits = new EditLog();
        this.watcher?.dispose();
        this.watcher = undefined;
        if (!document) { this.watchDisk(); }
        this.scheduleRebuild(0);
    }

    private watchDisk() {
        const dir = vscode.Uri.joinPath(this.uri, '..');
        this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(dir, this.fileName));
        const changed = () => this.scheduleRebuild(DISK_CHANGE_MS);
        this.watcher.onDidChange(changed);
        this.watcher.onDidCreate(changed);
    }

    private edited(changes: readonly vscode.TextDocumentContentChangeEvent[]) {
        clearTimeout(this.openTimer);
        this.edits.add(changes);
        this.build?.cancel();
        this.build = undefined;
        if (this.ownEdit) { this.scheduleRebuild(0); return; }
        this.post({ type: 'editing' });
        this.scheduleRebuild(Math.max(QUIET_MS, 2 * this.lastBuildMs));
    }

    private scheduleRebuild(ms: number) {
        clearTimeout(this.rebuildTimer);
        this.rebuildTimer = setTimeout(() => void this.rebuild(), ms);
    }

    /** JSONC allows comments and trailing commas; JSON Lines reads one value per line */
    private mode(): { jsonc?: boolean; lines?: boolean } {
        if (this.snapshot) { return this.snapshot.lines ? { lines: true } : { jsonc: true }; }
        const lang = this.document?.languageId, ext = path.posix.extname(this.uri.path).toLowerCase();
        if (lang === 'jsonl' || ext === '.jsonl' || ext === '.ndjson') { return { lines: true }; }
        return { jsonc: lang === 'jsonc' || ext === '.jsonc' };
    }

    private async readText(): Promise<{ text: string; version: number; bytes?: Uint8Array }> {
        if (this.snapshot) { return { text: this.snapshot.text, version: 1 }; }
        if (this.document) { return { text: this.document.getText(), version: this.document.version }; }
        const bytes = await vscode.workspace.fs.readFile(this.uri);
        // Same decoding as the editor: UTF-8 without the byte order mark. Decoded in one go: pieces decoded
        // separately come back as two-byte strings, doubling the memory the text takes.
        return { text: new TextDecoder('utf-8', { ignoreBOM: false }).decode(bytes), version: Date.now(), bytes };
    }

    private async rebuild() {
        this.build?.cancel();
        this.build = undefined;
        // Edits made after this point are relative to the text read now
        const editsIncluded = this.edits.length;
        let text: string, version: number, bytes: Uint8Array | undefined;
        try {
            ({ text, version, bytes } = await this.readText());
        } catch (e) {
            this.fail(`Could not read the file: ${e instanceof Error ? e.message : String(e)}`, 0, 0);
            if (e instanceof vscode.FileSystemError && e.code === 'FileNotFound') { this.scheduleRebuild(MISSING_MS); }
            return;
        }
        this.editable = !this.snapshot && (!bytes || bytes.length <= MAX_DOCUMENT_BYTES);
        // Let other work run between decoding the file and handing it to the worker
        if (bytes) { await new Promise(resolve => setImmediate(resolve)); }
        let lastProgress = 0;
        const started = Date.now();
        const build = buildIndex(this.context.extensionPath, text, this.mode(), offset => {
            const now = Date.now();
            if (now - lastProgress < PROGRESS_MS || this.index) { return; }
            lastProgress = now;
            this.progress = { type: 'progress', loaded: offset, total: text.length };
            this.post(this.progress);
        }, bytes);
        this.build = build;
        build.result.then(result => {
            if (this.build !== build) { return; }
            this.build = undefined;
            this.lastBuildMs = Date.now() - started;
            if (isScanError(result)) {
                // A selection that isn't one JSON value but spans lines is read as JSON Lines (e.g. log lines)
                if (this.snapshot && !this.snapshot.lines && text.trim().includes('\n')) {
                    this.snapshot.lines = true;
                    this.scheduleRebuild(0);
                    return;
                }
                const at = result.offset < 0 ? { line: 0, column: 0 } : lineColumn(text, result.offset);
                this.fail(result.message, at.line, at.column);
                return;
            }
            this.edits.drop(editsIncluded);
            this.invalid = this.problem = this.problemSince = undefined;
            clearTimeout(this.problemTimer);
            this.problemTimer = undefined;
            this.problemShown = false;
            this.lineStarts = undefined;
            this.index = new JsonIndex(text, result, version);
            this.subs = [];
            this.nextBase = result.count;
            this.cancelSort();
            this.table = undefined;
            this.matches = this.filter = undefined;
            this.post(this.documentMessage());
            // Matches are node ids, which change with every version
            if (this.query) { void this.runSearch(); }
            this.settled.splice(0).forEach(done => done());
        }, (e: unknown) => this.fail(`Could not read the file: ${e instanceof Error ? e.message : String(e)}`, 0, 0));
    }

    private fail(message: string, line: number, column: number) {
        this.settled.splice(0).forEach(done => done());
        if (!this.index) {
            // Nothing valid to show yet
            this.invalid = { type: 'invalid', message, line, column };
            this.post(this.invalid);
            return;
        }
        this.problem = { type: 'problem', message, line, column };
        this.problemSince ??= Date.now();
        if (this.problemShown) {
            this.post(this.problem);
        } else if (!this.problemTimer) {
            this.problemTimer = setTimeout(() => {
                this.problemTimer = undefined;
                if (this.problem) {
                    this.problemShown = true;
                    this.post(this.problem);
                }
            }, Math.max(0, this.problemSince + PROBLEM_DELAY_MS - Date.now()));
        }
    }

    private documentMessage(): HostMessage {
        const ix = this.index!;
        return { type: 'document', version: ix.version, fileName: this.fileName, root: ix.row(ix.root), editable: this.editable };
    }

    private receive(m: ViewMessage) {
        const ix = this.index;
        switch (m.type) {
            case 'ready':
                // Sent on every load, including when a hidden panel is shown again
                this.viewReady = true;
                if (this.invalid) { this.post(this.invalid); return; }
                if (ix) { this.post(this.documentMessage()); }
                else if (this.progress) { this.post(this.progress); }
                if (this.problemShown && this.problem) { this.post(this.problem); }
                break;
            case 'search':
                this.query = m.query;
                void this.runSearch();
                break;
            case 'filter':
                this.filtering = m.on;
                void this.runFilter();
                break;
            case 'filteredRows':
                if (ix && m.version === ix.version && this.filter) {
                    this.post({ type: 'filteredRows', version: ix.version, rows: filteredRows(ix, this.filter, m.start, Math.min(m.count, PAGE)) });
                }
                break;
            case 'tables': {
                if (!ix || m.version !== ix.version) { return; }
                const run = ++this.tablesRun;
                void findTables(ix, () => run === this.tablesRun && this.index === ix).then(tables => {
                    if (tables) { this.post({ type: 'tables', version: ix.version, tables }); }
                });
                break;
            }
            case 'openTable':
                if (ix && m.version === ix.version) { this.openTable(ix, m.id, m.pointer); }
                break;
            case 'tableRows':
                if (ix && m.version === ix.version && this.table?.info.id === m.id) { void this.tableRows(ix, m.start, m.count, m.sort); }
                break;
            case 'copy':
                if (!ix || m.version !== ix.version || !this.locate(m.id)) { return; }
                void this.copy(m.id, m.what);
                break;
            case 'revealNode': {
                if (!ix || m.version !== ix.version || !(m.id > 0 && m.id < ix.data.count)) { return; }
                this.post(this.revealMessage(ix, m.id, ix.pathAt(ix.hitStart(m.id)).path));
                break;
            }
            case 'children': {
                const at = ix && m.version === ix.version ? this.locate(m.id) : undefined;
                if (!at) { return; }
                const count = Math.min(Math.max(0, m.count), PAGE);
                const rows = at.ix.rows(at.local, m.start, count).map(r => at.base ? { ...r, id: r.id + at.base } : r);
                this.post({ type: 'rows', version: ix!.version, id: m.id, start: m.start, rows });
                break;
            }
            case 'edit':
                if (ix && m.version === ix.version && this.editable) { this.startEdit(ix, m.id); }
                break;
            case 'setValue': {
                const { text } = m;
                this.change(async () => {
                    const error = await this.setValue(text);
                    this.post({ type: 'editDone', error });
                });
                break;
            }
            case 'save':
                this.change(async () => { await this.document?.save(); });
                break;
            case 'undo':
            case 'redo':
                this.change(() => this.undoInFile(m.type));
                break;
            case 'openUrl': {
                // Only web links; the page asks, the extension decides
                let uri: vscode.Uri | undefined;
                try { uri = vscode.Uri.parse(m.url, true); } catch { uri = undefined; }
                if (uri && (uri.scheme === 'http' || uri.scheme === 'https') && /^https?:\/\//i.test(m.url)) { void vscode.env.openExternal(uri); }
                break;
            }
            case 'decode':
                if (ix && m.version === ix.version) { this.decode(ix, m.id); }
                break;
            case 'select': {
                clearTimeout(this.openTimer);
                if (this.isVisible()) { this.select(m); } else { this.openTimer = setTimeout(() => this.select(m), DOUBLE_CLICK_MS); }
                break;
            }
        }
    }

    /** Whether the file (or the file selected text came from) has an editor on screen */
    private isVisible(): boolean {
        const uri = this.uri.toString();
        return vscode.window.visibleTextEditors.some(e => e.document.uri.toString() === uri) || vscode.window.tabGroups.all.some(g => g.activeTab?.input instanceof vscode.TabInputText && g.activeTab.input.uri.toString() === uri);
    }

    /** Selects a node's text in the file */
    private select({ version, id: node }: { version: number; id: number }) {
        const ix = this.index;
        if (!ix || version !== ix.version || !this.locate(node)) { return; }
        // Inside decoded JSON, select the string it came from
        const id = this.mainNode(node);
        // The whole value when it's small; otherwise its start, so the editor never selects megabytes
        const start = ix.hitStart(id), end = ix.end(id) - start <= MAX_SELECT_CHARS ? ix.end(id) : ix.start(id) + 1;
        void this.selectInEditor(this.edits.forward(start, 'start'), this.edits.forward(end, 'end'));
    }

    /** Selects a range of the current text in the file's editor, opening it beside the viewer if needed */
    private async selectInEditor(start: number, end: number) {
        const snap = this.snapshot;
        if (snap) {
            // Offsets are within the selection; map them into the file it came from, if unchanged
            if (snap.document.isClosed || snap.document.version !== snap.version) {
                this.post({ type: 'toast', text: 'The file changed since this selection was opened' });
                return;
            }
            start += snap.base;
            end += snap.base;
        }
        const document = snap ? snap.document : this.document;
        if (document) {
            const range = new vscode.Range(document.positionAt(start), document.positionAt(end));
            this.ownSelection = { selection: new vscode.Selection(range.start, range.end), at: Date.now() };
            const editor = vscode.window.visibleTextEditors.find(e => e.document === document);
            if (editor) {
                editor.selection = this.ownSelection.selection;
                editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
                return;
            }
            await vscode.window.showTextDocument(document, { viewColumn: this.otherColumn(), preserveFocus: true, selection: range });
            return;
        }
        // Not shared with extensions: open the file at a range computed from our own copy of the text
        const range = new vscode.Range(this.position(start), this.position(end));
        await vscode.commands.executeCommand('vscode.open', this.uri, { viewColumn: this.otherColumn(), preserveFocus: true, selection: range });
    }

    private otherColumn(): vscode.ViewColumn {
        if (this.sourceColumn && this.sourceColumn !== this.panel.viewColumn) { return this.sourceColumn; }
        return this.panel.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One;
    }

    /** Editor position of an offset in the indexed text, with line starts found once and reused */
    private position(offset: number): vscode.Position {
        const text = this.index!.text;
        if (!this.lineStarts) {
            const starts: number[] = [text.charCodeAt(0) === 0xfeff ? 1 : 0];
            for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) { starts.push(i + 1); }
            this.lineStarts = Int32Array.from(starts);
        }
        const s = this.lineStarts;
        let lo = 0, hi = s.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (s[mid] <= offset) { lo = mid; } else { hi = mid - 1; }
        }
        return new vscode.Position(lo, offset - s[lo]);
    }

    private revealCursor(position: vscode.Position) {
        const ix = this.index, document = this.document;
        if (!ix || !document) { return; }
        const { id, path: steps } = ix.pathAt(this.edits.backward(document.offsetAt(position)));
        if (steps.length) { this.post(this.revealMessage(ix, id, steps)); }
    }

    /** Which index a node id belongs to: the main one, or JSON decoded from a string */
    private locate(id: number): { ix: JsonIndex; local: number; base: number; owner?: number } | undefined {
        const main = this.index;
        if (!main || !(id >= 0)) { return undefined; }
        if (id < main.data.count) { return { ix: main, local: id, base: 0 }; }
        let lo = 0, hi = this.subs.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (this.subs[mid].base <= id) { lo = mid; } else { hi = mid - 1; }
        }
        const sub = this.subs[lo];
        return sub && id - sub.base < sub.ix.data.count ? { ix: sub.ix, local: id - sub.base, base: sub.base, owner: sub.owner } : undefined;
    }

    /** The node in the main index a node stands for: itself, or the string its JSON was decoded from */
    private mainNode(id: number): number {
        for (let at = this.locate(id); at?.owner !== undefined; at = this.locate(id)) { id = at.owner; }
        return id;
    }

    /** Path from the document root, going through decoded strings */
    private pathOf(id: number): PathStep[] {
        const steps: PathStep[] = [];
        for (let at = this.locate(id); at; at = at.owner === undefined ? undefined : this.locate(at.owner)) {
            steps.unshift(...at.ix.pathAt(at.ix.hitStart(at.local)).path);
        }
        return steps;
    }

    /** Indexes the JSON inside a string (once) and sends its root */
    private decode(ix: JsonIndex, id: number) {
        const version = ix.version;
        const existing = this.subs.find(s => s.owner === id);
        if (existing) {
            this.post({ type: 'decoded', version, id, root: { ...existing.ix.row(0), id: existing.base } });
            return;
        }
        const at = this.locate(id);
        if (!at || at.ix.kind(at.local) !== Kind.String) { return; }
        let inner: string;
        try { inner = JSON.parse(at.ix.text.slice(at.ix.start(at.local), at.ix.end(at.local))); } catch { return; }
        const build = buildIndex(this.context.extensionPath, inner, { jsonc: true }, () => {});
        void build.result.then(result => {
            if (this.index !== ix) { return; }
            if (isScanError(result)) {
                this.post({ type: 'decoded', version, id, error: `Not valid JSON inside this string: ${result.message}` });
                return;
            }
            // Another request for the same string may have finished first
            const done = this.subs.find(s => s.owner === id);
            const sub = done ?? { base: this.nextBase, ix: new JsonIndex(inner, result, version), owner: id };
            if (!done) {
                this.subs.push(sub);
                this.nextBase += result.count;
            }
            this.post({ type: 'decoded', version, id, root: { ...sub.ix.row(0), id: sub.base } });
        });
    }

    private async copy(id: number, what: 'path' | 'pointer' | 'value') {
        const at = this.locate(id)!, ix = at.ix;
        const steps = this.pathOf(id);
        id = at.local;
        const where = accessorPath(steps);
        let text: string, toast: string;
        if (what === 'path') {
            text = where;
            toast = `Copied path ${where}`;
        } else if (what === 'pointer') {
            text = jsonPointer(steps);
            toast = `Copied JSON Pointer ${text || '(root)'}`;
        } else {
            const start = ix.start(id), end = ix.end(id);
            if (end - start > CONFIRM_COPY_CHARS) {
                const size = `${Math.round((end - start) / 1e6)} MB`;
                const go = await vscode.window.showWarningMessage(`Copy ${size} to the clipboard?`, { modal: true }, 'Copy');
                if (go !== 'Copy') { return; }
            }
            const kind = ix.kind(id);
            // Strings copy as their text; objects and arrays as indented JSON; numbers and literals as written
            text = kind === Kind.String ? JSON.parse(ix.text.slice(start, end)) as string
                : kind === Kind.Object || kind === Kind.Array ? formatJson(ix.text, start, end)
                : ix.text.slice(start, end);
            toast = `Copied value of ${where}`;
        }
        await vscode.env.clipboard.writeText(text);
        this.post({ type: 'toast', text: toast });
    }

    /** Sends a value's text for editing, and remembers where it is */
    private startEdit(ix: JsonIndex, id: number) {
        clearTimeout(this.openTimer);
        let at = this.locate(id);
        if (!at || [Kind.Object, Kind.Array, Kind.Error].includes(at.ix.kind(at.local))) { return; }
        const text = at.ix.text.slice(at.ix.start(at.local), at.ix.end(at.local));
        if (text.length > MAX_EDIT_CHARS) {
            this.post({ type: 'toast', text: 'This value is too long to edit here. Edit it in the file.' });
            return;
        }
        const inside: EditTarget['inside'] = [];
        while (at.owner !== undefined) {
            inside.unshift({ start: at.ix.start(at.local), end: at.ix.end(at.local) });
            at = this.locate(at.owner)!;
        }
        const main = at.local;
        this.target = { version: ix.version, id: main, steps: ix.pathAt(ix.hitStart(main)).path, raw: ix.text.slice(ix.start(main), ix.end(main)), inside, text };
        this.post({ type: 'edit', version: ix.version, id, text });
    }

    private change(run: () => Promise<void>) {
        this.changes = this.changes.then(run).catch((e: unknown) => this.post({ type: 'toast', text: e instanceof Error ? e.message : String(e) }));
    }

    /** Replaces the value being edited; returns what's wrong if it can't */
    private async setValue(typed: string): Promise<string | undefined> {
        const target = this.target, text = typed.trim(), problem = problemWith(text);
        if (problem || !target) { return problem; }
        if (!this.document) {
            // Opening it also links the viewer to it, which reads it again
            try { await vscode.workspace.openTextDocument(this.uri); } catch (e) { return `The file can't be opened: ${e instanceof Error ? e.message : String(e)}`; }
            await new Promise<void>(resolve => { this.settled.push(resolve); this.scheduleRebuild(0); });
        }
        const ix = this.index, document = this.document, moved = 'The value changed in the file. Press Esc and try again.';
        if (!ix || !document) { return moved; }
        const id = ix.version === target.version ? target.id : nodeAt(ix, target.steps);
        if (id < 0) { return moved; }
        const range = new vscode.Range(document.positionAt(this.edits.forward(ix.start(id), 'start')), document.positionAt(this.edits.forward(ix.end(id), 'end')));
        // The one check that matters: what's about to be replaced is what was shown
        if (document.getText(range) !== target.raw) { return moved; }
        const edit = new vscode.WorkspaceEdit();
        edit.replace(document.uri, range, replaceInside(target.raw, target.inside, text));
        this.ownEdit = true;
        try {
            return await vscode.workspace.applyEdit(edit) ? undefined : "VS Code couldn't change the file. It may be read-only.";
        } finally {
            this.ownEdit = false;
            this.ownEditAt = Date.now();
        }
    }

    /** Undoes or redoes in the file's own editor, so its history and unsaved state stay right */
    private async undoInFile(command: 'undo' | 'redo') {
        const document = this.document;
        if (!document) { return; }
        const before = document.version;
        this.ownEdit = true;
        try {
            // Newer versions of VS Code still count the file's editor as the active one here, and undo in it
            if (vscode.window.activeTextEditor?.document === document) { await vscode.commands.executeCommand(command); }
            if (document.version !== before) { return; }
            // Otherwise its editor needs the focus for a moment
            const visible = vscode.window.visibleTextEditors.find(e => e.document === document);
            await vscode.window.showTextDocument(document, { viewColumn: visible?.viewColumn ?? this.otherColumn() });
            await vscode.commands.executeCommand(command);
            this.panel.reveal(undefined, false);
        } finally { this.ownEdit = false; }
    }

    private openTable(ix: JsonIndex, id: number | undefined, pointer: string | undefined) {
        const node = id !== undefined && id >= 0 && id < ix.data.count ? id : pointer !== undefined ? nodeByPointer(ix, pointer) : -1;
        const shape = node >= 0 ? tableShape(ix, node) : undefined;
        if (!shape) {
            this.post({ type: 'toast', text: 'Only arrays and objects that contain objects open as a table' });
            return;
        }
        this.cancelSort();
        const info = tableInfo(ix, node, shape);
        const { columns, more } = tableColumns(ix, node, shape);
        this.table = { version: ix.version, info, columns, orders: new Map() };
        this.post({ type: 'table', version: ix.version, info, columns, more });
    }

    private cancelSort() {
        this.sortJob?.cancel();
        this.sortJob = undefined;
    }

    /** Rows in the requested order; the first request for a sort computes the order (in a worker) */
    private async tableRows(ix: JsonIndex, start: number, count: number, sort: TableSort | null) {
        const table = this.table!;
        const key = sort ? `${sort.column}:${sort.desc ? 'desc' : 'asc'}` : '';
        let order: Int32Array | undefined;
        if (sort) {
            order = table.orders.get(key);
            if (!order) {
                if (this.sortJob?.key === key) { return; }
                const column = table.columns[sort.column];
                if (!column) { return; }
                this.cancelSort();
                let cancelled = false, job: SortJob | undefined;
                this.sortJob = { key, cancel: () => { cancelled = true; job?.cancel(); } };
                const big = table.info.rows > 50_000;
                if (big) { this.post({ type: 'tableStatus', text: `Sorting ${table.info.rows.toLocaleString()} rows…` }); }
                const keys = await sortKeys(ix, table.info.id, table.info.shape, column, () => !cancelled);
                if (!keys || cancelled) { return; }
                job = sortInWorker(this.context.extensionPath, keys, sort.desc);
                order = await job.result.catch(() => undefined);
                if (!order || cancelled || this.table !== table) { return; }
                this.sortJob = undefined;
                table.orders.set(key, order);
                if (big) { this.post({ type: 'tableStatus', text: '' }); }
                // The page asked while sorting; it asks again for what's on screen
                this.post({ type: 'tableRows', version: ix.version, id: table.info.id, start: -1, sort: key, rows: [] });
                return;
            }
        }
        const rows = tableRows(ix, table.info.id, table.info.shape, table.columns, order, start, Math.min(count, PAGE));
        this.post({ type: 'tableRows', version: ix.version, id: table.info.id, start, sort: key, rows });
    }

    private async runSearch() {
        const ix = this.index, query = this.query;
        this.matches = undefined;
        if (!ix || !query) {
            this.searcher.cancel();
            if (ix) { this.post({ type: 'matches', version: ix.version, query, reset: true, ids: [], total: 0, capped: false, done: true }); }
            return;
        }
        let reset = true;
        const found: number[] = [];
        await this.searcher.search(ix, query, batch => {
            this.post({ type: 'matches', version: ix.version, query, reset, ...batch });
            reset = false;
            for (const id of batch.ids) { found.push(id); }
            if (batch.done) {
                this.matches = found;
                void this.runFilter();
            }
        });
    }

    /** Works out the filtered tree once there's a finished search and the filter is on */
    private async runFilter() {
        const run = ++this.filterRun, ix = this.index, query = this.query;
        this.filter = undefined;
        if (!ix || !this.filtering || !this.matches) { return; }
        const isCurrent = () => run === this.filterRun && this.index === ix;
        const filter = await buildFilter(ix, this.matches, isCurrent);
        if (!filter || !isCurrent()) { return; }
        this.filter = filter;
        this.post({ type: 'filtered', version: ix.version, query, ids: filter.ids, depths: filter.depths });
    }

    /** A reveal carries the pages the view needs along the path, however deep it is */
    private revealMessage(ix: JsonIndex, id: number, steps: PathStep[]): HostMessage {
        if (steps.length > MAX_REVEAL_DEPTH) {
            this.post({ type: 'toast', text: `Nested ${steps.length.toLocaleString()} levels deep; showing the first ${MAX_REVEAL_DEPTH.toLocaleString()}` });
            steps = steps.slice(0, MAX_REVEAL_DEPTH);
        }
        const pages: Page[] = [];
        let parent = ix.root;
        for (const step of steps) {
            const { start, end } = leafRange(ix.size(parent), step.index);
            pages.push({ id: parent, start, rows: ix.rows(parent, start, end - start) });
            parent = ix.child(parent, step.index);
        }
        return { type: 'reveal', version: ix.version, id, path: steps, pages };
    }

    private post(m: HostMessage) {
        if (this.viewReady) { void this.panel.webview.postMessage(m); }
    }

    private html(): string {
        const webview = this.panel.webview;
        const nonce = crypto.randomBytes(16).toString('hex');
        const uri = (...p: string[]) => webview.asWebviewUri(vscode.Uri.file(path.join(this.context.extensionPath, ...p))).toString();
        return fs.readFileSync(path.join(this.context.extensionPath, 'media', 'index.html'), 'utf8')
            .replace(/{{NONCE}}/g, () => nonce)
            .replace('{{CSP_SOURCE}}', () => webview.cspSource)
            // Encoded, so no file name can break out of the attribute
            .replace('{{FILE}}', () => this.snapshot ? '' : encodeURIComponent(this.uri.toString()))
            .replace('{{STYLE_URI}}', () => uri('media', 'viewer.css'))
            .replace('{{SCRIPT_URI}}', () => uri('out', 'webview.js'));
    }

    private dispose() {
        if (ViewerPanel.panels.get(this.uri.toString()) === this) { ViewerPanel.panels.delete(this.uri.toString()); }
        this.build?.cancel();
        this.searcher.cancel();
        this.cancelSort();
        clearTimeout(this.rebuildTimer);
        clearTimeout(this.problemTimer);
        clearTimeout(this.cursorTimer);
        clearTimeout(this.openTimer);
        this.watcher?.dispose();
        this.disposables.forEach(d => d.dispose());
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
