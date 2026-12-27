import { HostMessage, TableSort, ViewMessage } from '../src/protocol';
import { ValueInput } from './edit';
import { IconName, icon } from './icons';
import { openMenu } from './menu';
import { SearchBox } from './search';
import { TableView } from './table';
import { GraphState, GraphView } from './graph';
import { PathPart, Tree, TreeState } from './tree';

interface ViewState extends TreeState {
    /** The file on show, for the extension to open again after VS Code restarts; empty for selected text */
    file: string;
    query?: string;
    /** The tree shows only matches */
    filter?: boolean;
    view?: View;
    /** The table on show, by JSON Pointer, and its sort */
    table?: string;
    sort?: TableSort | null;
    graph?: GraphState;
}
type View = 'tree' | 'table' | 'graph';
interface VsCodeApi {
    postMessage(m: ViewMessage): void;
    getState(): ViewState | undefined;
    setState(s: ViewState): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();
for (const b of document.querySelectorAll<HTMLElement>('[data-icon]')) { b.append(icon(b.dataset.icon as IconName)); }
const status = document.getElementById('status')!;
const treeEl = document.getElementById('tree')!;

const file = decodeURIComponent(document.body.dataset.file!);
let saveTimer = 0;
const isMac = navigator.platform.toUpperCase().includes('MAC');
function saveState() {
    // What was saved last time stays until it has been restored
    if (saved && !loaded) { return; }
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => vscode.setState(viewState()), 200);
}
function viewState(): ViewState {
    return { file, ...tree.state, query: search.value, filter: filtering, view, table: table.pointer ?? saved?.table, sort: table.sortState, graph: graph.state };
}
const tree = new Tree(treeEl, document.getElementById('rows')!, m => vscode.postMessage(m), saveState, {
    copy: (version, id, what) => vscode.postMessage({ type: 'copy', version, id, what }),
    menu: (x, y, version, id, value) => rowMenu(x, y, version, id, value),
    edit: (version, id) => editValue(version, id),
    path: parts => showPath(parts),
});

// The path of the active row; each part goes to that row
const pathBar = document.getElementById('path')!, pathParts = document.getElementById('path-parts')!, pathCopy = document.getElementById('path-copy')!;
pathCopy.addEventListener('click', () => tree.copyActive('path'));
// The outermost and innermost parts shown of a very deep path
const PATH_START = 2, PATH_END = 6;
function showPath(parts: PathPart[]) {
    const cut = parts.length > PATH_START + PATH_END + 1 ? parts.length - PATH_START - PATH_END : 0;
    const shown = cut ? [...parts.slice(0, PATH_START), undefined, ...parts.slice(-PATH_END)] : parts;
    pathCopy.hidden = !parts.length;
    pathParts.replaceChildren(...shown.map(part => {
        if (!part) {
            const gap = document.createElement('span');
            gap.textContent = '…';
            gap.title = `${cut.toLocaleString()} more levels`;
            return gap;
        }
        const b = document.createElement('button');
        b.textContent = part.text;
        b.addEventListener('click', () => tree.goTo(part.index));
        return b;
    }));
    pathParts.lastElementChild?.setAttribute('aria-current', 'true');
    // The end of the path is the part that matters when it doesn't fit
    pathParts.scrollLeft = pathParts.scrollWidth;
}

// Editing: the extension sends the value's text, and an input opens over the value
const valueInput = new ValueInput(
    text => vscode.postMessage({ type: 'setValue', text }),
    () => vscode.postMessage({ type: 'save' }),
    () => { for (const m of waiting.splice(0)) { receive(m); } },
    text => showToast(text),
);
/** Messages held back while a value is being edited, so the rows don't move under the input */
const waiting: HostMessage[] = [];
function editValue(version: number, id: number) {
    if (editable) { vscode.postMessage({ type: 'edit', version, id }); } else { showToast('Values here can only be changed in the file'); }
}
// Save, undo and redo work on the file from here too
document.addEventListener('keydown', e => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || !loaded) { return; }
    const key = e.key.toLowerCase();
    const type = key === 's' && !e.shiftKey ? 'save' : key === 'z' ? (e.shiftKey ? 'redo' : 'undo') : key === 'y' ? 'redo' : undefined;
    if (!type) { return; }
    e.preventDefault();
    // Not passed on: some versions of VS Code would undo in the file a second time
    e.stopPropagation();
    if (editable) { vscode.postMessage({ type }); }
});

/** The menu for a row in the tree, the table or the graph; `value` is what "Edit value" changes */
function rowMenu(x: number, y: number, version: number, id: number, value?: number) {
    openMenu(x, y, [
        ...(editable && value !== undefined ? [{ label: 'Edit value', hint: view === 'tree' ? 'F2' : '', run: () => editValue(version, value) }] : []),
        { label: 'Copy path', run: () => vscode.postMessage({ type: 'copy', version, id, what: 'path' }) },
        { label: 'Copy JSON Pointer', run: () => vscode.postMessage({ type: 'copy', version, id, what: 'pointer' }) },
        { label: 'Copy value', hint: isMac ? '⌘C' : 'Ctrl+C', run: () => vscode.postMessage({ type: 'copy', version, id, what: 'value' }) },
        { label: 'Reveal in file', hint: 'Enter', run: () => vscode.postMessage({ type: 'select', version, id }) },
        { label: 'Open as table', run: () => vscode.postMessage({ type: 'openTable', version, id }) },
    ], view === 'table' ? tableEl : view === 'graph' ? graphEl : treeEl);
}

// Tree | Table
const tableEl = document.getElementById('table')!;
const tableBar = document.getElementById('tablebar')!;
const graphEl = document.getElementById('graph')!;
const viewButtons = { tree: document.getElementById('view-tree')!, table: document.getElementById('view-table')!, graph: document.getElementById('view-graph')! };
let view: View = 'tree';
let tablesAsked = -1;
const table = new TableView(tableEl, {
    select: document.getElementById('table-select') as HTMLSelectElement,
    note: document.getElementById('table-note')!,
}, m => vscode.postMessage(m), {
    select: (version, id) => vscode.postMessage({ type: 'select', version, id }),
    menu: rowMenu,
    edit: editValue,
    openInTree: (version, id) => {
        setView('tree');
        if (tree.showFiltered(id)) { return; }
        // The filter leaves this row out, but it was asked for
        if (filtering && search.value) { setFiltering(false); }
        vscode.postMessage({ type: 'revealNode', version, id });
    },
    onStateChange: saveState,
});
const graph = new GraphView(graphEl, m => vscode.postMessage(m), {
    select: (version, id) => vscode.postMessage({ type: 'select', version, id }),
    menu: rowMenu,
    edit: editValue,
    onStateChange: saveState,
});
// The graph moves under the input
graphEl.addEventListener('wheel', () => valueInput.close(true));
function showViews() {
    treeEl.hidden = pathBar.hidden = view !== 'tree' || !loaded;
    tableEl.hidden = tableBar.hidden = view !== 'table' || !loaded;
    graphEl.hidden = view !== 'graph' || !loaded;
    document.getElementById('tree-tools')!.hidden = onlyMatches.hidden = view !== 'tree';
}
function setView(next: View) {
    view = next;
    showViews();
    for (const [v, b] of Object.entries(viewButtons)) { b.setAttribute('aria-selected', String(v === next)); }
    if (next === 'table' && loaded) {
        if (tablesAsked !== version) { tablesAsked = version; vscode.postMessage({ type: 'tables', version }); }
    }
    focusView();
    saveState();
}
function focusView() {
    if (loaded) { (view === 'table' ? tableEl : view === 'graph' ? graphEl : treeEl).focus({ preventScroll: true }); }
}
// Coming back to the viewer, e.g. after undoing in the file, puts the keyboard back in it
window.addEventListener('focus', () => { if (document.activeElement === document.body) { focusView(); } });
viewButtons.tree.addEventListener('click', () => setView('tree'));
viewButtons.table.addEventListener('click', () => setView('table'));
viewButtons.graph.addEventListener('click', () => setView('graph'));
document.getElementById('expand-all')!.addEventListener('click', () => tree.expandAll());
document.getElementById('collapse-all')!.addEventListener('click', () => tree.collapseAll());
// Ctrl/Cmd+click on a link opens it (the extension checks it's http or https); a plain click selects as usual
document.addEventListener('click', e => {
    const link = (e.target as HTMLElement).closest<HTMLElement>('.url');
    if (link?.dataset.url && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        e.stopPropagation();
        vscode.postMessage({ type: 'openUrl', url: link.dataset.url });
    }
}, true);

// Show only matches: the tree without the rows that don't lead to a match
const onlyMatches = document.getElementById('only-matches')!;
let filtering = false;
function setFiltering(on: boolean) {
    filtering = on;
    onlyMatches.setAttribute('aria-pressed', String(on));
    tree.setFiltering(on && !!search.value);
    vscode.postMessage({ type: 'filter', on });
}
onlyMatches.addEventListener('click', () => {
    setFiltering(!filtering);
    saveState();
    document.getElementById('search')!.focus();
});

const toast = document.getElementById('toast')!;
let toastTimer = 0;
function showToast(text: string) {
    toast.textContent = text;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => { toast.hidden = true; }, 1800);
}
const search = new SearchBox(
    document.getElementById('search') as HTMLInputElement,
    document.getElementById('count')!,
    document.getElementById('prev') as HTMLButtonElement,
    document.getElementById('next') as HTMLButtonElement,
    m => vscode.postMessage(m),
    (matches, current) => { tree.setMatches(matches, current); table.setMatches(matches, current); graph.setMatches(matches, current); },
    () => treeEl.focus(),
    query => tree.setFiltering(filtering && !!query),
);
const saved = vscode.getState();
if (saved) {
    tree.restore(saved);
    view = saved.view ?? 'tree';
    table.restoreSort(saved.sort ?? null);
    if (saved.graph) { graph.restore(saved.graph); }
}

function showStatus(text: string, kind: '' | 'error' | 'note' = '') {
    status.textContent = text;
    status.className = `status ${kind}`;
    status.hidden = !text;
}
// An edit that made the file invalid; stays until a valid version arrives
let problem = false;
let loaded = false;
let version = -1;
/** Whether values can be changed from here */
let editable = false;

window.addEventListener('message', (e: MessageEvent<HostMessage>) => {
    const m = e.data;
    if (m.type === 'document') { valueInput.settled(); }
    const urgent = m.type === 'editDone' || m.type === 'toast';
    if (valueInput.isOpen && !urgent && (waiting.length || (m.type === 'document' && m.version !== version))) { waiting.push(m); return; }
    receive(m);
});

function receive(m: HostMessage) {
    switch (m.type) {
        case 'progress':
            showStatus(`Reading file… ${Math.floor((m.loaded / m.total) * 100)}%`);
            break;
        case 'invalid':
            treeEl.hidden = pathBar.hidden = tableEl.hidden = tableBar.hidden = graphEl.hidden = true;
            showStatus(m.line ? `Line ${m.line}, column ${m.column}: ${m.message}` : m.message, 'error');
            break;
        case 'editing':
            if (!problem) { showStatus('Editing… the view updates when you pause.', 'note'); }
            break;
        case 'problem':
            problem = true;
            showStatus(`${m.line ? `Line ${m.line}, column ${m.column}: ` : ''}${m.message} — showing the last valid version.`, 'error');
            break;
        case 'reveal':
            if (view === 'graph') { graph.reveal(m.version, m.path, m.pages); } else { tree.reveal(m.version, m.id, m.path, m.pages); }
            break;
        case 'document': {
            problem = false;
            showStatus('');
            const first = !loaded;
            const changed = loaded && m.version !== version;
            if (changed) { search.newVersion(); }
            loaded = true;
            version = m.version;
            editable = tree.editable = m.editable;
            tree.setDocument(m.version, m.root);
            graph.setDocument(m.version, m.root);
            // The open table is found again by its pointer; ids change with every version
            const pointer = table.pointer ?? (first ? saved?.table : undefined);
            if ((first || changed) && view === 'table' && pointer !== undefined) { vscode.postMessage({ type: 'openTable', version, pointer }); }
            // Focus only on first load: later versions arrive while the user is typing in the editor
            if (first) { setView(view); } else { showViews(); }
            break;
        }
        case 'rows':
            tree.addRows(m.version, m.id, m.start, m.rows);
            graph.addRows(m.version, m.id, m.start, m.rows);
            break;
        case 'matches':
            search.receive(m);
            break;
        case 'filtered':
            if (m.query === search.value) { tree.setFilter(m.version, m.ids, m.depths); }
            break;
        case 'filteredRows':
            tree.addFilteredRows(m.version, m.rows);
            break;
        case 'edit': {
            const place = m.version === version ? (view === 'table' ? table : view === 'graph' ? graph : tree).placeOf(m.id) : undefined;
            if (place) { valueInput.show(place, m.text); }
            break;
        }
        case 'editDone':
            valueInput.done(m.error);
            break;
        case 'toast':
            showToast(m.text);
            break;
        case 'decoded':
            tree.setDecoded(m.version, m.id, m.root);
            if (m.error) { showToast(m.error); }
            break;
        case 'tables':
            table.setTables(m.version, m.tables);
            // Nothing chosen yet: show the biggest table
            if (view === 'table' && !table.shown && m.tables.length) { vscode.postMessage({ type: 'openTable', version: m.version, id: m.tables[0].id }); }
            if (view === 'table' && !m.tables.length) { table.setStatus('No arrays or objects of objects in this file'); }
            break;
        case 'table':
            table.setTable(m.version, m.info, m.columns, m.more);
            if (view !== 'table') { setView('table'); }
            break;
        case 'tableRows':
            table.addRows(m.version, m.id, m.start, m.sort, m.rows);
            break;
        case 'tableStatus':
            table.setStatus(m.text);
            break;
    }
}

// Saved right away, so the viewer comes back after a restart even if it's hidden or closed before the file is read
if (!saved) { vscode.setState(viewState()); }
showStatus('Reading file…');
vscode.postMessage({ type: 'ready' });
if (saved?.filter) { setFiltering(true); }
if (saved?.query) { search.restore(saved.query); }
