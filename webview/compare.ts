// The compare tab: the differences between two files as a tree, stepped through like a text diff

import { Change, HostMessage, Kind, ViewMessage } from '../src/protocol';
import { IconName, icon } from './icons';
import { openMenu } from './menu';
import { Tree, TreeState } from './tree';

interface State extends TreeState { files: string[] }
interface VsCodeApi {
    postMessage(m: ViewMessage): void;
    getState(): State | undefined;
    setState(s: State): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();
const byId = (id: string) => document.getElementById(id)!;
for (const b of document.querySelectorAll<HTMLElement>('[data-icon]')) { b.append(icon(b.dataset.icon as IconName)); }
const status = byId('status'), treeEl = byId('tree'), names = byId('names'), count = byId('count'), summary = byId('summary'), toast = byId('toast');

let files = JSON.parse(decodeURIComponent(document.body.dataset.files!)) as string[];
const saved = vscode.getState();
/** The rows with differences, by their place among all rows */
let changes: number[] = [];
let shown = false;
let toastTimer = 0, saveTimer = 0;

const tree = new Tree(treeEl, byId('rows'), m => vscode.postMessage(m), save, {
    copy: (version, id, what) => vscode.postMessage({ type: 'copy', version, id, what }),
    menu: (x, y, version, id) => openMenu(x, y, [
        { label: 'Copy path', run: () => vscode.postMessage({ type: 'copy', version, id, what: 'path' }) },
        { label: 'Copy JSON Pointer', run: () => vscode.postMessage({ type: 'copy', version, id, what: 'pointer' }) },
        { label: 'Copy value', run: () => vscode.postMessage({ type: 'copy', version, id, what: 'value' }) },
        { label: 'Reveal in file', hint: 'Enter', run: () => vscode.postMessage({ type: 'select', version, id }) },
    ], treeEl),
    edit: () => {},
    path: showPosition,
});
tree.setFiltering(true);
if (saved) { tree.restore(saved); }

function save() {
    if (!shown) { return; }
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => vscode.setState({ files, ...tree.state }), 200);
}

/** The last difference at or before a row, or -1 */
function differenceAt(at: number): number {
    let lo = 0, hi = changes.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (changes[mid] <= at) { lo = mid + 1; } else { hi = mid; } }
    return lo - 1;
}

function showPosition() {
    const at = tree.activeAt, n = differenceAt(at), total = changes.length.toLocaleString();
    count.textContent = !changes.length ? '' : n >= 0 && changes[n] === at ? `${(n + 1).toLocaleString()} of ${total}` : total;
}

function step(by: 1 | -1) {
    if (!changes.length) { return; }
    const at = tree.activeAt, n = differenceAt(at), on = n >= 0 && changes[n] === at;
    const next = by > 0 ? n + 1 : on ? n - 1 : n;
    tree.showAt(changes[(next + changes.length) % changes.length]);
}

byId('next').addEventListener('click', () => step(1));
byId('prev').addEventListener('click', () => step(-1));
byId('swap').addEventListener('click', () => vscode.postMessage({ type: 'swap' }));
document.addEventListener('keydown', e => {
    if (e.key === 'F7' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        step(e.shiftKey ? -1 : 1);
    }
});
window.addEventListener('focus', () => { if (document.activeElement === document.body) { treeEl.focus({ preventScroll: true }); } });

function showStatus(text: string, kind: '' | 'error' | 'same' = '') {
    status.textContent = text;
    status.className = `status ${kind}`;
    status.hidden = !text;
}

window.addEventListener('message', (e: MessageEvent<HostMessage>) => {
    const m = e.data;
    switch (m.type) {
        case 'comparison': {
            files = m.files;
            const old = document.createElement('span'), now = document.createElement('b');
            old.textContent = m.left;
            now.textContent = m.right;
            names.replaceChildren(old, ' → ', now);
            names.title = `${m.left} → ${m.right}`;
            changes = [];
            m.changes.forEach((c, at) => { if (c !== Change.None) { changes.push(at); } });
            const { changed, added, removed, moved } = m.counts;
            const parts = ([[changed, 'changed'], [added, 'added'], [removed, 'removed'], [moved, 'moved']] as const).filter(([n]) => n).map(([n, what]) => `${n.toLocaleString()} ${what}`);
            showStatus(changes.length ? '' : 'No differences', 'same');
            summary.textContent = (parts.length ? parts.join(', ') + (m.capped ? ' in the first million rows. ' : '. ') : '') + 'Key order and formatting are ignored.';
            treeEl.hidden = !changes.length;
            const first = !shown;
            shown = true;
            // The root itself isn't shown, only what differs in it
            tree.setDocument(m.version, { id: -1, kind: Kind.Object, size: 1 });
            tree.setFilter(m.version, m.ids, m.depths);
            if (first && changes.length) {
                treeEl.focus({ preventScroll: true });
                if (!saved) { tree.showAt(changes[0]); }
            }
            showPosition();
            save();
            break;
        }
        case 'compareStatus':
            showStatus(m.text + (m.error && m.stale ? ' — showing the last comparison.' : ''), m.error ? 'error' : '');
            if (!m.stale) { treeEl.hidden = true; }
            break;
        case 'filteredRows':
            tree.addFilteredRows(m.version, m.rows);
            break;
        case 'rows':
            tree.addRows(m.version, m.id, m.start, m.rows);
            break;
        case 'toast':
            toast.textContent = m.text;
            toast.hidden = false;
            clearTimeout(toastTimer);
            toastTimer = window.setTimeout(() => { toast.hidden = true; }, 1800);
            break;
    }
});

if (!saved) { vscode.setState({ files, ...tree.state }); }
vscode.postMessage({ type: 'ready' });
