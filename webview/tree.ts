// Virtual tree: only rows on screen exist in the DOM, and children are fetched
// from the extension a page at a time when their parent is opened.

import { Change, Kind, PAGE, Page, PathStep, Row, ViewMessage, groupSize } from '../src/protocol';
import { icon } from './icons';
import { closeMenu } from './menu';
import { EditPlace } from './edit';
import { decorate } from './previews';

export const ROW_HEIGHT = 22;
const OVERSCAN = 12;
const INDENT = 16;
// Most parents pinned at the top, and the most of the view they may cover
const MAX_PINNED = 7;
const MAX_PINNED_SHARE = 0.4;
// Expand all stops once about this many rows show
const EXPAND_LIMIT = 10000;
// How long a changed row stays highlighted after a rebuild
const FLASH_MS = 600;
// How long after a rebuild the view keeps the top row in place while pages load
const ANCHOR_MS = 1500;

/** JSON Pointer of a child (RFC 6901), used as a stable id for open state */
export function childPointer(parent: string, key: string | number): string {
    return parent + '/' + String(key).replace(/~/g, '~0').replace(/\//g, '~1');
}
// Group ids start with a character a pointer never starts with
export const groupId = (pointer: string, start: number, end: number) => `\u0001${pointer}\u0001${start}-${end}`;
// Rows of the filtered tree go by node id: their parents' keys may not be loaded, so their pointer isn't known.
// Real pointers are empty or start with a slash, whatever their keys contain.
const FILTERED = '\u0002';
const filteredPointer = (id: number) => FILTERED + id;
const isFiltered = (id: string) => id.startsWith(FILTERED) || id.startsWith('\u0001' + FILTERED);

export { groupSize };

const isContainer = (r: Row) => r.kind === Kind.Object || r.kind === Kind.Array;
/** Values that can be edited in place */
export const isValue = (kind: Kind) => kind !== Kind.Object && kind !== Kind.Array && kind !== Kind.Error;
const isJsonString = (r: Row) => r.kind === Kind.String && !!r.json;
const signature = (r: Row) => `${r.kind}|${r.text ?? ''}|${r.truncated ? 1 : 0}|${r.size ?? ''}`;
const itemKey = (item: Item | undefined) => item?.t === 'group' ? item.id : item?.t === 'node' ? item.pointer : undefined;
const parentPointer = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf('/')));

type Item =
    /** `at`: a filtered row's place in the filter; `leads`: it has matches inside, and opens to those only */
    | { t: 'node'; row: Row; pointer: string; depth: number; pos: number; setSize: number; at?: number; leads?: boolean }
    /** A filtered row that isn't loaded yet: row `at` of the filter */
    | { t: 'filtered'; id: number; at: number; depth: number; leads: boolean }
    | { t: 'group'; parent: Row; pointer: string; id: string; start: number; end: number; depth: number; pos: number; setSize: number }
    | { t: 'loading'; depth: number };

/** How rows of a comparison are marked */
const MARKS: Partial<Record<Change, { text: string; title: string }>> = {
    [Change.Changed]: { text: '~', title: 'Changed' },
    [Change.Added]: { text: '+', title: 'Added' },
    [Change.Removed]: { text: '−', title: 'Removed' },
    // With a variation selector, so it isn't drawn as an emoji
    [Change.Moved]: { text: '↕\ufe0e', title: 'Moved' },
};

type Task =
    | { t: 'emit'; item: Item }
    | { t: 'range'; parent: Row; pointer: string; depth: number; start: number; end: number };

export interface TreeState { expanded: string[]; scrollTop: number; active: number }

/** One part of the active row's path, for the path bar */
export interface PathPart { text: string; index: number }

export type CopyWhat = 'path' | 'pointer' | 'value';
export interface TreeActions {
    copy(version: number, id: number, what: CopyWhat): void;
    /** Opens the row menu at a point (right-click or the keyboard) */
    menu(x: number, y: number, version: number, id: number, value?: number): void;
    /** Edits a value in place */
    edit(version: number, id: number): void;
    /** The active row or its path changed */
    path(parts: PathPart[]): void;
}

export class Tree {
    private version = -1;
    private root: Row | undefined;
    private readonly pages = new Map<string, Row[]>();
    private readonly requested = new Set<string>();
    private expanded = new Set<string>();
    private items: Item[] = [];
    /** Index of each item's parent row, or -1 */
    private parents = new Int32Array();
    private active = 0;
    private frame = 0;
    /** Holds the parents of the topmost row once they've scrolled away */
    private readonly pinned = document.createElement('div');

    constructor(
        private readonly scroller: HTMLElement,
        private readonly canvas: HTMLElement,
        private readonly send: (m: ViewMessage) => void,
        private readonly onStateChange: () => void,
        private readonly actions: TreeActions,
    ) {
        this.pinned.className = 'pinned';
        this.pinned.setAttribute('aria-hidden', 'true');
        scroller.prepend(this.pinned);
        scroller.addEventListener('contextmenu', e => {
            const rowEl = (e.target as HTMLElement).closest<HTMLElement>('.row');
            const item = rowEl && this.items[Number(rowEl.dataset.i)];
            if (item?.t !== 'node') { return; }
            e.preventDefault();
            this.active = Number(rowEl!.dataset.i);
            this.paint();
            this.actions.menu(e.clientX, e.clientY, this.version, item.row.id, isValue(item.row.kind) ? item.row.id : undefined);
        });
        scroller.addEventListener('scroll', () => this.schedulePaint());
        // The user taking over scrolling ends any restore after a rebuild
        for (const e of ['wheel', 'mousedown', 'keydown', 'touchstart']) {
            scroller.addEventListener(e, () => { this.anchor = this.place = undefined; }, { passive: true });
        }
        scroller.addEventListener('click', e => this.click(e));
        scroller.addEventListener('keydown', e => this.key(e));
        scroller.addEventListener('scroll', () => closeMenu());
        new ResizeObserver(() => this.schedulePaint()).observe(scroller);
    }

    get state(): TreeState {
        const { scrollTop, active } = this.place ?? { scrollTop: this.scroller.scrollTop, active: this.active };
        return { expanded: [...this.expanded].filter(id => !isFiltered(id)), scrollTop, active };
    }

    restore(s: TreeState) {
        this.expanded = new Set(s.expanded);
        this.place = { scrollTop: s.scrollTop, active: s.active };
    }
    /** Where the user was before the page reloaded, until the rows that takes are loaded */
    private place: { scrollTop: number; active: number } | undefined;

    // Kept across a rebuild: the top row and its offset, the active row, and old values to spot changes
    private anchor: { key: string; offset: number; until: number } | undefined;
    private activeKey: string | undefined;
    private before: Map<string, string> | undefined;
    private readonly changedAt = new Map<string, number>();
    private pendingReveal: PathStep[] | undefined;
    /** JSON decoded from strings, by string id: its root row, or null when it wasn't JSON after all */
    private readonly decoded = new Map<number, Row | null>();
    private readonly decodeAsked = new Set<number>();

    setDecoded(version: number, id: number, root: Row | undefined) {
        if (version !== this.version) { return; }
        this.decoded.set(id, root && isContainer(root) && root.size ? root : null);
        this.refresh();
        this.onStateChange();
    }

    /** Whether a row opens, and the row whose children it shows */
    private opens(row: Row): boolean {
        if (isContainer(row)) { return !!row.size; }
        return isJsonString(row) && this.decoded.get(row.id) !== null;
    }
    private matches: ReadonlySet<number> = new Set();
    private currentMatch: number | undefined;

    /** Whether only matches are to be shown; the rows for that arrive in setFilter() */
    private filtering = false;
    /** Waiting for setFilter(), after the query or the document changed; until then the old rows stay */
    private filterDue = false;
    private filter: { ids: Int32Array; depths: Int32Array } | undefined;
    private readonly filteredRows = new Map<number, Row>();
    private readonly filteredAsked = new Set<number>();
    /** Filtered rows closed by the user; the others with matches inside are open */
    private readonly closed = new Set<number>();
    /** A new document version, held back until its filter arrives so the whole tree doesn't flash up */
    private heldDocument: { version: number; root: Row } | undefined;
    private pendingMatch: { version: number; id: number } | undefined;

    /** Turns the filtered tree on (called again for every new query) or off */
    setFiltering(on: boolean) {
        if (on) {
            this.filtering = this.filterDue = true;
            return;
        }
        if (!this.filtering) { return; }
        this.filtering = this.filterDue = false;
        this.pendingMatch = undefined;
        const held = this.heldDocument;
        this.heldDocument = undefined;
        const active = this.items[this.active];
        const hadFilter = !!this.filter;
        this.dropFilter();
        if (held) { this.setDocument(held.version, held.root); return; }
        if (!hadFilter) { return; }
        // Show the same row again among everything around it
        this.refresh();
        if (active?.t === 'node') { this.send({ type: 'revealNode', version: this.version, id: active.row.id }); }
    }

    /** The rows that lead to matches, for the latest query */
    setFilter(version: number, ids: Int32Array, depths: Int32Array) {
        const held = this.heldDocument;
        if (!this.filtering || version !== (held?.version ?? this.version)) { return; }
        const active = this.items[this.active];
        const keep = held || this.place;
        this.dropFilter();
        this.filterDue = this.expanding = false;
        this.filter = { ids, depths };
        if (held) {
            this.heldDocument = undefined;
            this.load(held.version, held.root);
        }
        this.refresh();
        const pending = this.pendingMatch?.version === version ? this.pendingMatch.id : undefined;
        this.pendingMatch = undefined;
        if (pending !== undefined) { this.showFiltered(pending); return; }
        // Same document: stay on the row the user was on, or go to the current match
        if (keep || (active?.t === 'node' && this.showFiltered(active.row.id)) || (this.currentMatch !== undefined && this.showFiltered(this.currentMatch))) { return; }
        this.active = this.scroller.scrollTop = 0;
        this.paint();
    }

    addFilteredRows(version: number, rows: Row[]) {
        if (version !== this.version) { return; }
        for (const row of rows) { this.filteredRows.set(row.id, row); }
        this.paint();
    }

    private dropFilter() {
        this.filter = undefined;
        this.filteredAsked.clear();
        this.closed.clear();
        for (const id of this.expanded) { if (isFiltered(id)) { this.expanded.delete(id); } }
    }

    /** Whether row `at` of the filter has matches inside it */
    private leads(at: number): boolean {
        const { depths } = this.filter!;
        return at + 1 < depths.length && depths[at + 1] > depths[at];
    }

    /** Makes a filtered row active, opening what's closed around it; false when the filter leaves it out */
    showFiltered(id: number): boolean {
        if (!this.filter) { return false; }
        const { ids, depths } = this.filter;
        let lo = 0, hi = ids.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (ids[mid] < id) { lo = mid + 1; } else { hi = mid; }
        }
        if (ids[lo] !== id) { return false; }
        this.showAt(lo);
        return true;
    }

    /** Makes row `at` of the filter active, opening what's closed around it */
    showAt(at: number) {
        const { ids, depths } = this.filter!;
        if (this.closed.size) {
            for (let i = at - 1, depth = depths[at]; i >= 0 && depth > 0; i--) {
                if (depths[i] < depth) { depth = depths[i]; this.closed.delete(ids[i]); }
            }
            this.refresh();
        }
        this.activate(this.items.findIndex(item => (item.t === 'filtered' || item.t === 'node') && item.at === at));
    }

    /** The active row's place in the filter, or that of the filtered row it's inside */
    get activeAt(): number {
        for (let i = this.active; i >= 0; i = this.parents[i] ?? -1) {
            const item = this.items[i];
            if ((item?.t === 'filtered' || item?.t === 'node') && item.at !== undefined) { return item.at; }
        }
        return -1;
    }

    /** Search matches to highlight, by node id */
    setMatches(matches: ReadonlySet<number>, current: number | undefined) {
        this.matches = matches;
        this.currentMatch = current;
        this.paint();
    }

    setDocument(version: number, root: Row) {
        if (this.filtering && version !== this.version) {
            this.heldDocument = { version, root };
            this.filterDue = true;
            return;
        }
        this.load(version, root);
        this.refresh();
    }

    private load(version: number, root: Row) {
        if (version !== this.version) {
            if (this.version !== -1 && !this.filter) { this.keepPlace(); }
            this.pages.clear();
            this.requested.clear();
            this.decoded.clear();
            this.decodeAsked.clear();
            this.filteredRows.clear();
        }
        this.version = version;
        this.root = root;
    }

    /** Remembers where the user is, by path, before the rows are replaced by a new version */
    private keepPlace() {
        const top = Math.floor(this.scroller.scrollTop / ROW_HEIGHT), key = itemKey(this.items[top]);
        this.anchor = key === undefined ? undefined : { key, offset: this.scroller.scrollTop - top * ROW_HEIGHT, until: Date.now() + ANCHOR_MS };
        this.activeKey = itemKey(this.items[this.active]);
        this.before = new Map();
        for (const item of this.items) {
            if (item.t === 'node') { this.before.set(item.pointer, signature(item.row)); }
        }
        const before = this.before;
        window.setTimeout(() => { if (this.before === before) { this.before = undefined; } }, 3000);
    }

    /** Opens every parent of a path (the editor cursor moved) and makes it the active row */
    reveal(version: number, id: number, path: PathStep[], pages: Page[] = []) {
        if (this.filtering) {
            if (this.filterDue) { this.pendingMatch = { version, id }; }
            // Moving the cursor to something that isn't a match leaves the filtered tree alone
            else if (version === this.version) { this.showFiltered(id); }
            return;
        }
        if (version !== this.version) { return; }
        // The pages along the path come with the reveal, so it needs no round-trip per level
        for (const p of pages) { this.pages.set(`${p.id}:${p.start}`, p.rows); }
        this.pendingReveal = path;
        this.tryReveal();
    }

    private tryReveal() {
        const path = this.pendingReveal, root = this.root;
        if (!path || !root) { return; }
        let parent = root, pointer = '', target = '';
        for (let i = 0; i < path.length; i++) {
            const step = path[i];
            let start = 0, end = parent.size ?? 0;
            // Open the groups the child falls in, like flatten() lays them out
            while (end - start > PAGE) {
                const g = groupSize(end - start), s = start + Math.floor((step.index - start) / g) * g, e = Math.min(s + g, end);
                this.expanded.add(groupId(pointer, s, e));
                start = s;
                end = e;
            }
            const rows = this.page(parent, start, end);
            if (!rows) { this.refresh(); return; }
            const child = rows[step.index - start];
            if (!child) { this.pendingReveal = undefined; return; }
            const p = childPointer(pointer, step.key);
            if (i === path.length - 1) { target = p; break; }
            this.expanded.add(p);
            parent = child;
            pointer = p;
        }
        this.refresh();
        const index = this.items.findIndex(item => item.t === 'node' && item.pointer === target);
        if (index < 0) { return; }
        this.pendingReveal = undefined;
        this.activate(index);
    }

    /** Makes a row active and scrolls to it if it's out of view */
    private activate(index: number) {
        this.place = undefined;
        this.active = index;
        const y = index * ROW_HEIGHT, s = this.scroller;
        if (y < s.scrollTop || y + ROW_HEIGHT > s.scrollTop + s.clientHeight) { s.scrollTop = y - s.clientHeight / 3; }
        this.ensureVisible(index);
        this.paint();
        this.onStateChange();
    }

    addRows(version: number, id: number, start: number, rows: Row[]) {
        if (version !== this.version) { return; }
        const k = `${id}:${start}`;
        this.pages.set(k, rows);
        this.requested.delete(k);
        // A timer, not an animation frame: frames pause while the panel isn't visible
        if (!this.refreshTimer) {
            this.refreshTimer = window.setTimeout(() => { this.refreshTimer = 0; this.refresh(); this.tryReveal(); }, 0);
        }
    }
    private refreshTimer = 0;

    /** Rows for children [start, end) of `parent`, or undefined while they're being fetched */
    private page(parent: Row, start: number, end: number): Row[] | undefined {
        const k = `${parent.id}:${start}`;
        const rows = this.pages.get(k);
        if (rows) { return rows; }
        if (!this.requested.has(k)) {
            this.requested.add(k);
            this.send({ type: 'children', version: this.version, id: parent.id, start, count: end - start });
        }
        return undefined;
    }

    /** Flattens the open part of the tree into rows, without recursion */
    private flatten() {
        const out: Item[] = [];
        const root = this.root;
        if (!root) { this.items = out; return; }
        if (!isContainer(root)) {
            this.items = [{ t: 'node', row: root, pointer: '', depth: 0, pos: 1, setSize: 1 }];
            this.parents = Int32Array.of(-1);
            return;
        }
        if (this.filter) { this.flattenFilter(this.filter, out); } else { this.walk([{ t: 'range', parent: root, pointer: '', depth: 0, start: 0, end: root.size ?? 0 }], out); }
        this.items = out;
        // The last row seen at each depth is the parent of the deeper rows after it
        const lastAt: number[] = [];
        this.parents = Int32Array.from(out, (item, i) => {
            lastAt[item.depth] = i;
            return item.depth ? lastAt[item.depth - 1] : -1;
        });
    }

    /** The filtered tree: rows that lead to matches, without what's inside closed ones */
    private flattenFilter({ ids, depths }: { ids: Int32Array; depths: Int32Array }, out: Item[]) {
        for (let at = 0; at < ids.length;) {
            const id = ids[at], depth = depths[at], row = this.filteredRows.get(id), leads = this.leads(at);
            out.push(row ? { t: 'node', row, pointer: filteredPointer(id), depth, pos: 0, setSize: 0, at, leads } : { t: 'filtered', id, at, depth, leads });
            // A match with no matches inside opens like any other row
            if (row && !leads && this.expanded.has(filteredPointer(id))) { this.walk(this.inside(row, filteredPointer(id), depth + 1), out); }
            at++;
            if (leads && this.closed.has(id)) { while (at < ids.length && depths[at] > depth) { at++; } }
        }
    }

    /** What to lay out inside an open row */
    private inside(row: Row, pointer: string, depth: number): Task[] {
        if (isContainer(row)) { return row.size ? [{ t: 'range', parent: row, pointer, depth, start: 0, end: row.size }] : []; }
        if (!isJsonString(row)) { return []; }
        // JSON inside a string: its decoded root's children, once the extension has read it
        const inner = this.decoded.get(row.id);
        if (inner) { return [{ t: 'range', parent: inner, pointer, depth, start: 0, end: inner.size ?? 0 }]; }
        if (inner === null) { return []; }
        if (!this.decodeAsked.has(row.id)) {
            this.decodeAsked.add(row.id);
            this.send({ type: 'decode', version: this.version, id: row.id });
        }
        return [{ t: 'emit', item: { t: 'loading', depth } }];
    }

    /** Lays out ranges of children and everything open inside them */
    private walk(stack: Task[], out: Item[]) {
        while (stack.length) {
            const task = stack.pop()!;
            if (task.t === 'emit') { out.push(task.item); continue; }
            const { parent, pointer, depth, start, end } = task;
            const n = end - start, tasks: Task[] = [];
            if (n > PAGE) {
                const g = groupSize(n), setSize = Math.ceil(n / g);
                for (let s = start, pos = 1; s < end; s += g, pos++) {
                    const e = Math.min(s + g, end), id = groupId(pointer, s, e);
                    tasks.push({ t: 'emit', item: { t: 'group', parent, pointer, id, start: s, end: e, depth, pos, setSize } });
                    if (this.expanded.has(id)) { tasks.push({ t: 'range', parent, pointer, depth: depth + 1, start: s, end: e }); }
                }
            } else {
                const rows = this.page(parent, start, end);
                if (!rows) {
                    tasks.push({ t: 'emit', item: { t: 'loading', depth } });
                } else {
                    rows.forEach((row, i) => {
                        const p = childPointer(pointer, row.key!);
                        tasks.push({ t: 'emit', item: { t: 'node', row, pointer: p, depth, pos: start + i + 1, setSize: parent.size ?? 0 } });
                        if (this.expanded.has(p)) { tasks.push(...this.inside(row, p, depth + 1)); }
                    });
                }
            }
            for (let i = tasks.length - 1; i >= 0; i--) { stack.push(tasks[i]); }
        }
    }

    refresh() {
        this.flatten();
        // Expand-all opens one level per round; later levels open as their pages arrive
        for (let round = 0; round < 64 && this.expandMore(); round++) { this.flatten(); }
        this.canvas.style.height = `${this.items.length * ROW_HEIGHT}px`;
        this.restorePlace();
        this.active = Math.min(this.active, Math.max(0, this.items.length - 1));
        this.paint();
    }

    /** After the page reloads or the index is rebuilt: keep the same rows in view and the same row active */
    private restorePlace() {
        const loading = this.items.some(i => i.t === 'loading');
        if (this.place) {
            this.scroller.scrollTop = this.place.scrollTop;
            this.active = this.place.active;
            if (!loading) { this.place = undefined; }
        }
        const anchor = this.anchor;
        if (anchor) {
            const index = this.items.findIndex(i => itemKey(i) === anchor.key);
            if (index >= 0) { this.scroller.scrollTop = index * ROW_HEIGHT + anchor.offset; }
            if (Date.now() > anchor.until || (index >= 0 && !loading)) { this.anchor = undefined; }
        }
        if (this.activeKey !== undefined) {
            // A path that no longer exists falls back to its nearest surviving parent
            for (let key: string | undefined = this.activeKey; key !== undefined; key = key ? parentPointer(key) : undefined) {
                const index = this.items.findIndex(i => itemKey(i) === key);
                if (index >= 0) { this.active = index; break; }
                if (loading) { return; }
            }
            if (!loading) { this.activeKey = undefined; }
        }
    }

    private schedulePaint() {
        cancelAnimationFrame(this.frame);
        this.frame = requestAnimationFrame(() => { this.paint(); this.onStateChange(); });
    }

    /** The rows inside the active row if it's open, or beside it if not: their indent guide stands out */
    private activeBlock(first: number, last: number): { from: number; to: number; depth: number } | undefined {
        const active = this.items[this.active];
        const parent = active && this.isOpen(active) ? this.active : this.parents[this.active] ?? -1;
        if (parent < 0) { return undefined; }
        const depth = this.items[parent].depth;
        // Only the rows on screen matter
        let to = Math.max(parent + 1, first);
        for (let i = parent + 1; i < first; i++) { if (this.items[i].depth <= depth) { return undefined; } }
        while (to < last && this.items[to].depth > depth) { to++; }
        return { from: parent + 1, to, depth };
    }

    private paint() {
        const top = this.scroller.scrollTop, height = this.scroller.clientHeight;
        const first = Math.max(0, Math.floor(top / ROW_HEIGHT) - OVERSCAN);
        const last = Math.min(this.items.length, Math.ceil((top + height) / ROW_HEIGHT) + OVERSCAN);
        const frag = document.createDocumentFragment();
        const block = this.activeBlock(first, last);
        for (let i = first; i < last; i++) {
            const el = this.renderItem(this.loaded(i), i);
            if (block && i >= block.from && i < block.to) {
                el.classList.add('in-active');
                el.style.setProperty('--active-depth', String(block.depth));
            }
            frag.append(el);
        }
        this.canvas.replaceChildren(frag);
        this.scroller.setAttribute('aria-activedescendant', `row-${this.active}`);
        this.paintPinned();
        this.reportPath();
    }

    /** The item at an index; a filtered row is filled in once its page is here, and asked for until then */
    private loaded(index: number): Item {
        const item = this.items[index];
        if (item.t !== 'filtered') { return item; }
        const row = this.filteredRows.get(item.id);
        if (row) { return this.items[index] = { t: 'node', row, pointer: filteredPointer(item.id), depth: item.depth, pos: 0, setSize: 0, at: item.at, leads: item.leads }; }
        const start = Math.floor(item.at / PAGE) * PAGE;
        if (!this.filteredAsked.has(start)) {
            this.filteredAsked.add(start);
            this.send({ type: 'filteredRows', version: this.version, start, count: PAGE });
        }
        return item;
    }

    /** Indexes of the rows to pin at the current scroll position */
    private pinnedRows(): number[] {
        const top = Math.floor(this.scroller.scrollTop / ROW_HEIGHT), out: number[] = [];
        const most = Math.min(MAX_PINNED, Math.floor(this.scroller.clientHeight * MAX_PINNED_SHARE / ROW_HEIGHT));
        // Each pinned row covers one more row, so the next parent is that of the first row still showing
        for (let n = 0; n < most && top + n < this.items.length; n++) {
            const parent = this.around(top + n)[n];
            if (parent === undefined) { break; }
            out.push(parent);
        }
        return out;
    }

    private paintPinned() {
        const rows = this.pinnedRows().map((parent, n) => {
            const el = this.renderItem(this.loaded(parent), parent);
            el.removeAttribute('id');
            el.style.top = `${n * ROW_HEIGHT}px`;
            el.style.left = `${-this.scroller.scrollLeft}px`;
            return el;
        });
        this.pinned.style.setProperty('--rows', String(rows.length));
        this.pinned.replaceChildren(...rows);
    }

    /** Indexes of a row's parents, outermost first */
    private around(index: number): number[] {
        const out: number[] = [];
        for (let i = this.parents[index] ?? -1; i >= 0; i = this.parents[i]) { out.push(i); }
        return out.reverse();
    }

    private shownPath = '';
    private reportPath() {
        const parts: PathPart[] = [];
        for (const index of this.items.length ? [...this.around(this.active), this.active] : []) {
            const item = this.loaded(index);
            // Groups of 100 aren't part of a path
            if (item.t === 'node' && item.row.key !== undefined) { parts.push({ text: keyText(item.row.key), index }); }
            else if (item.t === 'filtered') { parts.push({ text: '…', index }); }
        }
        const key = JSON.stringify(parts);
        if (key === this.shownPath) { return; }
        this.shownPath = key;
        this.actions.path(parts);
    }

    /** Whether the file can be changed from here */
    editable = false;

    /** Where a value is drawn, scrolled into view */
    placeOf(id: number): EditPlace | undefined {
        const index = this.items.findIndex(item => item.t === 'node' && item.row.id === id), s = this.scroller;
        if (index < 0) { return undefined; }
        this.active = index;
        this.ensureVisible(index);
        s.scrollLeft = 0;
        this.paint();
        const value = this.canvas.querySelector(`#row-${index} > .value`)?.getBoundingClientRect();
        if (!value) { return undefined; }
        const left = value.left - s.getBoundingClientRect().left;
        return { parent: s, left, top: index * ROW_HEIGHT, height: ROW_HEIGHT, room: s.clientWidth - left - 8 };
    }

    copyActive(what: CopyWhat) {
        // For a group of 100, the list it belongs to
        for (let i = this.active; i >= 0; i = this.parents[i] ?? -1) {
            const item = this.items[i];
            if (item?.t === 'node') { this.actions.copy(this.version, item.row.id, what); return; }
        }
    }

    /** Goes to a row by its index, e.g. from the path bar */
    goTo(index: number) {
        this.active = index;
        this.ensureVisible(index);
        this.paint();
        this.onStateChange();
        this.scroller.focus({ preventScroll: true });
    }

    private renderItem(item: Item, index: number): HTMLElement {
        const el = document.createElement('div');
        el.className = 'row';
        el.id = `row-${index}`;
        el.dataset.i = String(index);
        el.style.top = `${index * ROW_HEIGHT}px`;
        el.style.paddingLeft = `${8 + item.depth * INDENT}px`;
        el.style.setProperty('--depth', String(item.depth));
        el.setAttribute('role', 'treeitem');
        el.setAttribute('aria-level', String(item.depth + 1));
        if (index === this.active) { el.classList.add('active'); el.setAttribute('aria-selected', 'true'); }
        const twist = span('twist', '›');
        el.append(twist);
        if (item.t === 'loading' || item.t === 'filtered') {
            twist.classList.add('leaf');
            el.append(span('meta', 'Loading…'));
            return el;
        }
        if (item.setSize) {
            el.setAttribute('aria-posinset', String(item.pos));
            el.setAttribute('aria-setsize', String(item.setSize));
        }
        if (item.t === 'group') {
            const open = this.expanded.has(item.id);
            twist.classList.toggle('open', open);
            el.setAttribute('aria-expanded', String(open));
            const n = item.end - item.start;
            el.append(span('key', `[${item.start.toLocaleString()} … ${(item.end - 1).toLocaleString()}]`),
                span('meta', `${n.toLocaleString()} ${item.parent.kind === Kind.Array ? 'items' : 'keys'}`));
            return el;
        }
        const row = item.row;
        this.markChanged(el, item.pointer, row);
        if (this.matches.has(row.id)) { el.classList.add(row.id === this.currentMatch ? 'current-match' : 'match'); }
        const open = this.isOpen(item);
        if (open !== undefined) {
            twist.classList.toggle('open', open);
            el.setAttribute('aria-expanded', String(open));
        } else {
            twist.classList.add('leaf');
        }
        const mark = row.change && MARKS[row.change];
        if (mark) {
            const sign = span('mark', mark.text);
            sign.title = mark.title;
            sign.setAttribute('aria-label', mark.title);
            el.classList.add(`diff-${mark.title.toLowerCase()}`);
            el.append(sign);
        }
        if (row.key !== undefined) {
            el.append(span('key', keyText(row.key)), span('punct', ':'));
        }
        if (row.was) {
            const was = valueElement(row.was);
            was.classList.add('old');
            el.append(was, span('punct', '→'));
        }
        // Beside its old value, an object or array is a count: two previews wouldn't fit
        const value = open === false && row.preview && !row.was ? previewElement(row) : valueElement(row);
        if (row.was) { value.classList.add('new'); }
        el.append(value, ...decorate(value, row, row.key));
        if (row.note) { el.append(span('hint', row.note)); }
        if (isJsonString(row) && this.decoded.get(row.id) !== null) {
            const inner = this.decoded.get(row.id);
            el.append(span('badge', inner ? `JSON ${inner.kind === Kind.Array ? `[ ${inner.size!.toLocaleString()} ]` : `{ ${inner.size!.toLocaleString()} }`}` : 'JSON'));
        }
        // Shown on hover and on the active row
        const acts = document.createElement('span');
        acts.className = 'acts';
        for (const [what, label, name] of [['edit', 'Edit value (F2)', 'edit'], ['path', 'Copy path', 'path'], ['value', 'Copy value', 'copy']] as const) {
            if (what === 'edit' && !(this.editable && isValue(row.kind))) { continue; }
            const b = document.createElement('button');
            b.dataset.act = what;
            b.tabIndex = -1;
            b.title = label;
            b.setAttribute('aria-label', label);
            b.append(icon(name));
            acts.append(b);
        }
        el.append(acts);
        return el;
    }

    /** Opens every object and array (not groups) until about EXPAND_LIMIT rows show; pages load as it goes */
    expandAll() {
        if (this.filter) { this.closed.clear(); } else { this.expanding = true; }
        this.refresh();
        this.onStateChange();
    }

    collapseAll() {
        this.expanding = false;
        if (this.filter) {
            const { ids } = this.filter;
            for (let at = 0; at < ids.length; at++) { if (this.leads(at)) { this.closed.add(ids[at]); } }
            for (const id of this.expanded) { if (isFiltered(id)) { this.expanded.delete(id); } }
        } else {
            this.expanded.clear();
        }
        this.place = undefined;
        this.scroller.scrollTop = 0;
        this.active = 0;
        this.refresh();
        this.onStateChange();
    }
    private expanding = false;

    /** One round of expand-all: open what's loaded and still closed; stop at the limit or when done */
    private expandMore(): boolean {
        if (!this.expanding) { return false; }
        let added = false;
        for (const item of this.items) {
            if (this.items.length >= EXPAND_LIMIT) { break; }
            if (item.t === 'node' && isContainer(item.row) && item.row.size && !this.expanded.has(item.pointer)) {
                this.expanded.add(item.pointer);
                added = true;
            }
        }
        if (!added && !this.items.some(i => i.t === 'loading')) { this.expanding = false; }
        return added;
    }

    /** Highlights a row whose value differs from before the last rebuild */
    private markChanged(el: HTMLElement, pointer: string, row: Row) {
        const old = this.before?.get(pointer);
        if (old !== undefined) {
            this.before!.delete(pointer);
            if (old !== signature(row)) { this.changedAt.set(pointer, Date.now()); }
        }
        const at = this.changedAt.get(pointer);
        if (at === undefined) { return; }
        const age = Date.now() - at;
        if (age >= FLASH_MS) { this.changedAt.delete(pointer); return; }
        el.classList.add('changed');
        // Rows are redrawn while scrolling; continue the fade where it was
        el.style.animationDelay = `-${age}ms`;
    }

    private select(index: number) {
        const item = this.items[index];
        if (item?.t === 'node') { this.send({ type: 'select', version: this.version, id: item.row.id }); }
    }

    private toggle(index: number) {
        const item = this.items[index], open = item && this.isOpen(item);
        if (open === undefined || (item.t !== 'group' && item.t !== 'node')) { return; }
        if (item.t === 'node' && item.leads) {
            if (open) { this.closed.add(item.row.id); } else { this.closed.delete(item.row.id); }
        } else {
            const id = item.t === 'group' ? item.id : item.pointer;
            if (open) { this.expanded.delete(id); } else { this.expanded.add(id); }
        }
        this.refresh();
        this.onStateChange();
    }

    private isOpen(item: Item): boolean | undefined {
        if (item.t === 'group') { return this.expanded.has(item.id); }
        if (item.t === 'node' && item.leads) { return !this.closed.has(item.row.id); }
        if (item.t === 'node' && this.opens(item.row)) { return this.expanded.has(item.pointer); }
        return undefined;
    }

    private click(e: MouseEvent) {
        const rowEl = (e.target as HTMLElement).closest<HTMLElement>('.row');
        if (!rowEl) { return; }
        const i = Number(rowEl.dataset.i);
        if (rowEl.closest('.pinned')) { this.goTo(i); return; }
        const act = (e.target as HTMLElement).closest<HTMLElement>('button[data-act]')?.dataset.act as CopyWhat | 'edit' | undefined;
        const clicked = this.items[i];
        if (act && clicked?.t === 'node') {
            if (act === 'edit') { this.actions.edit(this.version, clicked.row.id); } else { this.actions.copy(this.version, clicked.row.id, act); }
            return;
        }
        this.active = i;
        this.scroller.focus({ preventScroll: true });
        // The second click of a double-click. (There's no dblclick event: the first one redraws the row.)
        if (e.detail === 2 && clicked?.t === 'node' && isValue(clicked.row.kind)) {
            this.actions.edit(this.version, clicked.row.id);
            return;
        }
        this.select(i);
        if (this.isOpen(this.items[i]) !== undefined) { this.toggle(i); } else { this.paint(); this.onStateChange(); }
    }

    private key(e: KeyboardEvent) {
        const n = this.items.length;
        if (!n) { return; }
        const pageRows = Math.max(1, Math.floor(this.scroller.clientHeight / ROW_HEIGHT) - 1);
        const item = this.items[this.active], open = this.isOpen(item);
        if (item?.t === 'node' && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'c') {
            e.preventDefault();
            this.actions.copy(this.version, item.row.id, 'value');
            return;
        }
        if (item?.t === 'node' && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) {
            e.preventDefault();
            const r = this.scroller.querySelector<HTMLElement>(`#row-${this.active}`)?.getBoundingClientRect();
            this.actions.menu(r ? r.left + 24 : 0, r ? r.bottom : 0, this.version, item.row.id, isValue(item.row.kind) ? item.row.id : undefined);
            return;
        }
        let next = this.active;
        switch (e.key) {
            case 'ArrowDown': next++; break;
            case 'ArrowUp': next--; break;
            case 'Home': next = 0; break;
            case 'End': next = n - 1; break;
            case 'PageDown': next += pageRows; break;
            case 'PageUp': next -= pageRows; break;
            case 'ArrowRight':
                if (open === false) { this.toggle(this.active); } else if (open) { next++; }
                break;
            case 'ArrowLeft':
                if (open) { this.toggle(this.active); break; }
                for (let i = this.active - 1; i >= 0; i--) {
                    if (this.items[i].depth < item.depth) { next = i; break; }
                }
                break;
            case 'Enter':
                this.select(this.active);
                break;
            case 'F2':
                if (item?.t === 'node' && isValue(item.row.kind)) { this.actions.edit(this.version, item.row.id); }
                break;
            case ' ':
                this.toggle(this.active);
                break;
            default:
                return;
        }
        e.preventDefault();
        this.active = Math.max(0, Math.min(n - 1, next));
        this.ensureVisible(this.active);
        this.paint();
        this.onStateChange();
    }

    private ensureVisible(i: number) {
        const y = i * ROW_HEIGHT, s = this.scroller;
        if (y < s.scrollTop) { s.scrollTop = y; }
        else if (y + ROW_HEIGHT > s.scrollTop + s.clientHeight) { s.scrollTop = y + ROW_HEIGHT - s.clientHeight; }
        // Move out from under pinned rows; what's pinned changes with the position, so look again after each step
        for (let n = 0; n <= MAX_PINNED; n++) {
            const free = y - this.pinnedRows().length * ROW_HEIGHT;
            if (free >= s.scrollTop || s.scrollTop <= 0) { break; }
            s.scrollTop = free;
        }
    }
}

/** Keys as they are, quoted only when that's needed to read them right (empty, spaces at the ends, escapes, or like an index) */
export function keyText(key: string | number): string {
    return typeof key === 'number' ? String(key) : key === '' || /^\d+$|^\s|\s$|["\\\u0000-\u001f]/.test(key) ? JSON.stringify(key) : key;
}

export function span(cls: string, text: string): HTMLSpanElement {
    const s = document.createElement('span');
    s.className = cls;
    s.textContent = text;
    return s;
}

/** A closed object or array as its first children, e.g. `{ id: 7, name: "Ada", … }` */
function previewElement(row: Row): HTMLElement {
    const el = span('preview', ''), arr = row.kind === Kind.Array, size = row.size!, preview = row.preview!;
    el.title = count(row);
    el.append(arr ? '[ ' : '{ ');
    preview.forEach((child, i) => {
        if (i) { el.append(', '); }
        if (child.key !== undefined) { el.append(`${keyText(child.key)}: `); }
        el.append(child.size ? (child.kind === Kind.Array ? '[…]' : '{…}') : valueElement(child));
    });
    el.append(size > preview.length ? ', … ' : ' ', arr ? ']' : '}');
    // A long list's length matters more than its first few values
    if (arr && size > preview.length) { el.append(`  ${count(row)}`); }
    return el;
}

/** e.g. "3 keys" or "1 item" */
function count(row: Pick<Row, 'kind' | 'size'>): string {
    const n = row.size ?? 0;
    return `${n.toLocaleString()} ${row.kind === Kind.Array ? 'item' : 'key'}${n === 1 ? '' : 's'}`;
}

export function valueElement(row: Pick<Row, 'kind' | 'text' | 'truncated' | 'size' | 'cutBefore'>): HTMLElement {
    switch (row.kind) {
        case Kind.Object:
        case Kind.Array: {
            const arr = row.kind === Kind.Array, n = row.size ?? 0;
            if (!n) { return span('punct', arr ? '[]' : '{}'); }
            return span('meta', arr ? `[ ${count(row)} ]` : `{ ${count(row)} }`);
        }
        case Kind.String:
            return span('value str', (row.cutBefore ? '"…' : '"') + JSON.stringify(row.text ?? '').slice(1, -1) + (row.truncated ? '…"' : '"'));
        case Kind.Number:
            return span('value num', (row.text ?? '') + (row.truncated ? '…' : ''));
        case Kind.Error:
            return span('value error', `⚠ ${row.text ?? ''}`);
        case Kind.True:
            return span('value bool', 'true');
        case Kind.False:
            return span('value bool', 'false');
        default:
            return span('value null', 'null');
    }
}
