// Finds what changed between two JSON documents, whatever their key order, formatting, comments, or
// way of writing numbers and characters. Works in slices, without recursion, so it can be paused.

import { Change, Kind } from './protocol';
import { JsonIndex, stringEnd } from './index/query';

/** The rows of a comparison, in display order: every difference, and what leads to it */
export interface Comparison {
    /** Each row's node on either side, -1 where it has none */
    left: number[];
    right: number[];
    /** Its position in its parent on either side */
    leftIndex: number[];
    rightIndex: number[];
    depths: number[];
    /** `None` for objects and arrays that only have differences inside */
    changes: Change[];
    /** There were more rows than can be shown */
    capped: boolean;
}

/** A document with a fingerprint of every node: equal values have equal fingerprints */
export interface Side { ix: JsonIndex; a: Int32Array; b: Int32Array }

const MAX_ROWS = 1_000_000;
// Steps between chances to pause
const PAUSE_EVERY = 2048;
// Unmatched runs of array items up to this many combinations are lined up by how alike they are,
// until this many have been weighed up in all
const MAX_ALIKE = 4096;
const ALIKE_BUDGET = 4_000_000;
// Longer runs are lined up by their equal items, looking at most this many differences ahead at a time
const MAX_AHEAD = 400;
// Characters of a long string hashed between chances to pause
const STRING_SLICE = 1 << 18;
// Items that share an id-like key count as the same item; these names are tried first
const ID_KEYS = ['id', '_id', 'uuid', 'guid', 'key', 'name', 'code', 'slug'];
const ID_LIKE = /(?:^|[a-z0-9_-])(?:id|Id|ID|uuid|key|name|code)$/;
const isContainer = (k: Kind) => k === Kind.Object || k === Kind.Array;

// ---- Fingerprints: two independent 32-bit hashes

// The hash being computed. In a typed array: plain variables would allocate an object for every value over 31 bits.
const H = new Int32Array(2);
const start = (seed: number) => { H[0] = 0x9e3779b1 ^ seed; H[1] = 0x41c6ce57 ^ Math.imul(seed, 0x5bd1e995); };
const add = (x: number, y: number) => {
    const a = Math.imul(H[0] ^ x, 0x85ebca6b), b = Math.imul(H[1] ^ y, 0xc2b2ae35);
    H[0] = a ^ (a >>> 15);
    H[1] = b ^ (b >>> 13);
};

const ESCAPES: Record<number, number> = { 98: 8, 102: 12, 110: 10, 114: 13, 116: 9 };
// Characters hashed so far of the string being read
let chars = 0;
/** Hashes part of a string as it reads, not as it's written: escapes count as what they stand for. Returns where it got to. */
function addChars(text: string, i: number, end: number): number {
    let a = H[0], b = H[1], n = 0;
    for (; i < end; i++) {
        let c = text.charCodeAt(i);
        if (c === 92) {
            c = text.charCodeAt(++i);
            if (c === 117) { c = parseInt(text.slice(i + 1, i + 5), 16); i += 4; } else { c = ESCAPES[c] ?? c; }
        }
        // The same as add(c, c), in local variables
        a = Math.imul(a ^ c, 0x85ebca6b); a ^= a >>> 15;
        b = Math.imul(b ^ c, 0xc2b2ae35); b ^= b >>> 13;
        n++;
    }
    H[0] = a;
    H[1] = b;
    chars += n;
    return i;
}
/** Hashes the string between the quotes at `open` and `end - 1` */
function addString(text: string, open: number, end: number) {
    chars = 0;
    addChars(text, open + 1, end - 1);
    add(chars, ~chars);
}

/** A number as sign, digits and power of ten, so 1.50, 15e-1 and 1.5 are the same, exactly */
export function canonicalNumber(raw: string): string {
    const m = /^(-?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(raw);
    if (!m) { return raw; }
    const [, sign, whole, fraction = '', power = '0'] = m;
    const digits = (whole + fraction).replace(/^0+/, '');
    let last = digits.length;
    while (last > 0 && digits.charCodeAt(last - 1) === 48) { last--; }
    if (!last) { return '0'; }
    // Powers can be written with any number of digits
    return `${sign}${digits.slice(0, last)}e${BigInt(power) - BigInt(fraction.length) + BigInt(digits.length - last)}`;
}

function addNumber(raw: string) {
    // Most numbers are plain integers that are already in their shortest form
    const s = /^-?[1-9]\d*[1-9]$|^-?[1-9]$/.test(raw) ? `${raw}e0` : canonicalNumber(raw);
    for (let i = 0; i < s.length; i++) { add(s.charCodeAt(i), s.charCodeAt(i)); }
}

/** Fingerprints every node of a document. Yields now and then so the caller can pause. */
export function* fingerprint(ix: JsonIndex): Generator<void, Side> {
    const { count, kind, start: from, end, size, key } = ix.data, text = ix.text;
    const a = new Int32Array(count), b = new Int32Array(count);
    let work = 0;
    // Children come after their parent, so going backwards always has them ready
    for (let id = count - 1; id >= 0; id--) {
        const k: Kind = kind[id];
        start(k + 1);
        if (k === Kind.String) {
            let i = from[id] + 1;
            const last = end[id] - 1;
            chars = 0;
            while (last - i > STRING_SLICE) {
                i = addChars(text, i, i + STRING_SLICE);
                const x = H[0], y = H[1], n = chars;
                yield;
                H[0] = x; H[1] = y; chars = n;
            }
            addChars(text, i, last);
            add(chars, ~chars);
            work += (last - i) >> 6;
        }
        else if (k === Kind.Number) { addNumber(text.slice(from[id], end[id])); }
        else if (k === Kind.Error) { for (let i = from[id]; i < end[id]; i++) { add(text.charCodeAt(i), ~i + from[id]); } }
        else if (k === Kind.Array) {
            for (let i = 0; i < size[id]; i++) {
                const c = ix.child(id, i);
                add(a[c], b[c]);
                if ((++work & (PAUSE_EVERY - 1)) === 0) { const x = H[0], y = H[1]; yield; H[0] = x; H[1] = y; }
            }
            add(size[id], size[id]);
        } else if (k === Kind.Object) {
            // Added up, so the order of keys makes no difference
            let sum1 = 0, sum2 = 0;
            for (let i = 0; i < size[id]; i++) {
                const c = ix.child(id, i);
                start(99);
                addString(text, key[c], stringEnd(text, key[c]));
                add(a[c], b[c]);
                sum1 = (sum1 + H[0]) | 0;
                sum2 = (sum2 + H[1]) | 0;
                if ((++work & (PAUSE_EVERY - 1)) === 0) { yield; }
            }
            start(k + 1);
            add(sum1, sum2);
            add(size[id], size[id]);
        }
        a[id] = H[0];
        b[id] = H[1];
        if (++work >= PAUSE_EVERY) { work = 0; yield; }
    }
    return { ix, a, b };
}

// ---- Matching

/** One number for both hashes, to look nodes up by */
const print = (s: Side, id: number) => (s.a[id] >>> 0) * 0x200000 + (s.b[id] >>> 11);

/** Pairs of children of two objects or arrays: for each child, its position on the other side or -1 */
interface Matches { l: Int32Array; r: Int32Array; moved: Set<number> }

/** Everything that differs between two documents. Yields now and then so the caller can pause. */
export function* compare(l: Side, r: Side): Generator<void, Comparison> {
    const out: Comparison = { left: [], right: [], leftIndex: [], rightIndex: [], depths: [], changes: [], capped: false };
    const same = (i: number, j: number) => l.a[i] === r.a[j] && l.b[i] === r.b[j];
    const emit = (left: number, right: number, li: number, ri: number, depth: number, change: Change) => {
        out.left.push(left); out.right.push(right); out.leftIndex.push(li); out.rightIndex.push(ri); out.depths.push(depth); out.changes.push(change);
    };
    /** Whether differences between two nodes show inside them rather than as one value replacing another */
    const inside = (i: number, j: number) => isContainer(l.ix.kind(i)) && l.ix.kind(i) === r.ix.kind(j);
    if (same(0, 0)) { return out; }
    if (!inside(0, 0)) { emit(0, 0, -1, -1, 0, Change.Changed); return out; }

    let work = 0;
    const budget = { alike: ALIKE_BUDGET };
    // Objects and arrays being walked: their children in display order, as pairs of positions
    interface Frame { p: number; q: number; depth: number; m: Matches; j: number; i: number }
    const open = function* (p: number, q: number, depth: number): Generator<void, Frame> {
        const m = l.ix.kind(p) === Kind.Object ? yield* matchKeys(l, r, p, q) : yield* matchItems(l, r, p, q, budget);
        return { p, q, depth, m, j: -1, i: 0 };
    };
    const stack = [yield* open(0, 0, 0)];
    while (stack.length) {
        const f = stack[stack.length - 1], { m, depth } = f;
        if (out.depths.length >= MAX_ROWS) { out.capped = true; break; }
        if ((++work & (PAUSE_EVERY - 1)) === 0) { yield; }
        // What's gone shows where it was: after the child it used to follow
        if (f.i < m.l.length && m.l[f.i] < 0) {
            emit(l.ix.child(f.p, f.i), -1, f.i, -1, depth, Change.Removed);
            f.i++;
            continue;
        }
        if (++f.j >= m.r.length) { stack.pop(); continue; }
        const j = f.j, i = m.r[j], right = r.ix.child(f.q, j);
        // Nothing more to list as gone until the next match
        f.i = i < 0 ? m.l.length : i + 1;
        if (i < 0) { emit(-1, right, -1, j, depth, Change.Added); continue; }
        const left = l.ix.child(f.p, i), moved = m.moved.has(j), equal = same(left, right);
        if (equal && !moved) { continue; }
        const deeper = !equal && inside(left, right);
        emit(left, right, i, j, depth, moved ? Change.Moved : deeper ? Change.None : Change.Changed);
        if (deeper) { stack.push(yield* open(left, right, depth + 1)); }
    }
    return out;
}

/** Children of two objects, by key. Repeated keys pair up in order. */
function* matchKeys(l: Side, r: Side, p: number, q: number): Generator<void, Matches> {
    const n = l.ix.size(p), m = r.ix.size(q), out: Matches = { l: new Int32Array(n).fill(-1), r: new Int32Array(m).fill(-1), moved: new Set() };
    let work = 0;
    // Usually most keys are in the same order and written the same way
    for (let i = 0; i < n && i < m; i++) {
        const at = l.ix.data.key[l.ix.child(p, i)];
        if (!r.ix.text.startsWith(l.ix.text.slice(at, stringEnd(l.ix.text, at)), r.ix.data.key[r.ix.child(q, i)])) { break; }
        out.l[i] = i;
        out.r[i] = i;
        if ((++work & (PAUSE_EVERY - 1)) === 0) { yield; }
    }
    const byKey = new Map<string, number[]>();
    for (let j = m - 1; j >= 0; j--) {
        if (out.r[j] < 0) {
            const key = r.ix.keyOf(r.ix.child(q, j)), list = byKey.get(key);
            if (list) { list.push(j); } else { byKey.set(key, [j]); }
        }
        if ((++work & (PAUSE_EVERY - 1)) === 0) { yield; }
    }
    for (let i = 0; i < n && byKey.size; i++) {
        if (out.l[i] < 0) {
            const j = byKey.get(l.ix.keyOf(l.ix.child(p, i)))?.pop();
            if (j !== undefined) { out.l[i] = j; out.r[j] = i; }
        }
        if ((++work & (PAUSE_EVERY - 1)) === 0) { yield; }
    }
    return out;
}

/** Items of two arrays: equal ones first, then the same item changed, by its id or by where it is */
function* matchItems(l: Side, r: Side, p: number, q: number, budget: { alike: number }): Generator<void, Matches> {
    const n = l.ix.size(p), m = r.ix.size(q), out: Matches = { l: new Int32Array(n).fill(-1), r: new Int32Array(m).fill(-1), moved: new Set() };
    const L = (i: number) => l.ix.child(p, i), R = (j: number) => r.ix.child(q, j);
    const same = (i: number, j: number) => l.a[L(i)] === r.a[R(j)] && l.b[L(i)] === r.b[R(j)];
    const pair = (i: number, j: number) => { out.l[i] = j; out.r[j] = i; };
    let work = 0, lo = 0, hiL = n, hiR = m;
    while (lo < hiL && lo < hiR && same(lo, lo)) { pair(lo, lo); lo++; if ((++work & (PAUSE_EVERY - 1)) === 0) { yield; } }
    while (hiL > lo && hiR > lo && same(hiL - 1, hiR - 1)) { pair(--hiL, --hiR); if ((++work & (PAUSE_EVERY - 1)) === 0) { yield; } }
    if (lo === hiL || lo === hiR) { return out; }

    // Items that can only be each other: the same id, or the same value and the only ones with it
    const idKey = yield* findIdKey(l, r, p, q, lo, hiL, hiR);
    const printOf = (s: Side, item: number) => {
        const node = idKey === undefined ? item : childByKey(s.ix, item, idKey);
        return print(s, node);
    };
    const seen = new Map<number, number>();
    const MANY = -2;
    for (let j = lo; j < hiR; j++) {
        const k = printOf(r, R(j));
        seen.set(k, seen.has(k) ? MANY : j);
        if ((++work & (PAUSE_EVERY - 1)) === 0) { yield; }
    }
    const partner = new Map<number, number>();
    for (let i = lo; i < hiL; i++) {
        const k = printOf(l, L(i)), j = seen.get(k);
        if (j !== undefined && j !== MANY) { partner.set(k, partner.has(k) ? MANY : i); }
        if ((++work & (PAUSE_EVERY - 1)) === 0) { yield; }
    }
    const is: number[] = [], js: number[] = [];
    for (const [k, i] of partner) {
        if (i !== MANY) { is.push(i); js.push(seen.get(k)!); }
        if ((++work & (PAUSE_EVERY - 1)) === 0) { yield; }
    }
    const kept = yield* longestRising(js);
    for (let n = 0; n < is.length; n++) {
        pair(is[n], js[n]);
        // Out of order with the rest: it was moved
        if (!kept[n]) { out.moved.add(js[n]); }
        if ((++work & (PAUSE_EVERY - 1)) === 0) { yield; }
    }

    // Between those that stayed in order, line up what's left
    let fromL = lo, fromR = lo;
    for (let n = 0; n <= is.length; n++) {
        if (n < is.length && !kept[n]) { continue; }
        const toL = n < is.length ? is[n] : hiL, toR = n < is.length ? js[n] : hiR;
        const restL: number[] = [], restR: number[] = [];
        for (let i = fromL; i < toL; i++) { if (out.l[i] < 0) { restL.push(i); } }
        for (let j = fromR; j < toR; j++) { if (out.r[j] < 0) { restR.push(j); } }
        if (restL.length && restR.length) {
            if (restL.length * restR.length > MAX_ALIKE || budget.alike <= 0) { yield* lineUpMany(restL, restR); } else { yield* lineUp(restL, restR); }
        }
        fromL = toL + 1;
        fromR = toR + 1;
        if ((++work & (PAUSE_EVERY - 1)) === 0) { yield; }
    }
    return out;

    /** Lines up two long runs by their equal items, then what's left between those */
    function* lineUpMany(a: number[], b: number[]): Generator<void, void> {
        // Items the other side doesn't have can't be part of it
        const inB = new Set<number>(), inA = new Set<number>();
        for (const j of b) { inB.add(print(r, R(j))); if ((++work & (PAUSE_EVERY - 1)) === 0) { yield; } }
        const x = a.filter(i => { const k = print(l, L(i)); if (inB.has(k)) { inA.add(k); return true; } return false; });
        yield;
        const y = b.filter(j => inA.has(print(r, R(j))));
        yield;
        yield* pairEqual(x, y);
        // The runs between the pairs just made
        let i = 0, j = 0;
        while (i < a.length || j < b.length) {
            const runA: number[] = [], runB: number[] = [];
            while (i < a.length && out.l[a[i]] < 0) { runA.push(a[i++]); }
            while (j < b.length && out.r[b[j]] < 0) { runB.push(b[j++]); }
            i++;
            j++;
            if (runA.length * runB.length > MAX_ALIKE || budget.alike <= 0) {
                // Too many to weigh up: go by position, unless they have ids and so are known to be different items
                for (let n = 0; idKey === undefined && n < runA.length && n < runB.length; n++) { pair(runA[n], runB[n]); }
            } else if (runA.length && runB.length) {
                yield* lineUp(runA, runB);
            }
            if ((++work & (PAUSE_EVERY - 1)) === 0) { yield; }
        }
    }

    /**
     * Pairs equal items in order, leaving out as few as possible (Myers' algorithm). It looks a limited
     * number of differences ahead, settles on the way that got furthest, and goes on from there.
     */
    function* pairEqual(x: number[], y: number[]): Generator<void, void> {
        const n = x.length, m = y.length, size = 2 * MAX_AHEAD + 3, mid = MAX_AHEAD + 1;
        let x0 = 0, y0 = 0;
        while (x0 < n && y0 < m) {
            // reach[k]: how far along x the best way with x - y = k has got
            const reach = new Int32Array(size).fill(-1), trail: Int32Array[] = [];
            reach[mid + 1] = 0;
            let endK = 0, done = false;
            for (let d = 0; d <= MAX_AHEAD && !done; d++) {
                trail.push(reach.slice(mid - d - 1, mid + d + 2));
                for (let k = -d; k <= d; k += 2) {
                    let i = k === -d || (k !== d && reach[mid + k - 1] < reach[mid + k + 1]) ? reach[mid + k + 1] : reach[mid + k - 1] + 1;
                    while (x0 + i < n && y0 + i - k < m && same(x[x0 + i], y[y0 + i - k])) { i++; work++; }
                    reach[mid + k] = i;
                    if (x0 + i >= n && y0 + i - k >= m) { endK = k; done = true; break; }
                }
                if ((work += d) >= PAUSE_EVERY) { work = 0; yield; }
            }
            if (!done) {
                let far = -1;
                for (let k = -MAX_AHEAD; k <= MAX_AHEAD; k += 2) {
                    const i = reach[mid + k];
                    if (i >= 0 && x0 + i <= n && y0 + i - k <= m && 2 * i - k > far) { far = 2 * i - k; endK = k; }
                }
            }
            // Back along the way taken, pairing the equal stretches
            let k = endK, i = reach[mid + k];
            const endX = x0 + i, endY = y0 + i - k;
            for (let d = trail.length - 1; d >= 0; d--) {
                const before = trail[d], at = (q: number) => before[q + d + 1];
                const down = k === -d || (k !== d && at(k - 1) < at(k + 1)), fromK = down ? k + 1 : k - 1, from = down ? at(k + 1) : at(k - 1) + 1;
                for (; i > from; i--) { pair(x[x0 + i - 1], y[y0 + i - 1 - k]); }
                k = fromK;
                i = down ? from : from - 1;
            }
            if (endX === x0 && endY === y0) { break; }
            x0 = endX;
            y0 = endY;
            yield;
        }
    }

    /** Pairs items of two short runs in order. Items with ids that found no match pair up only when they're mostly the same. */
    function* lineUp(a: number[], b: number[]): Generator<void, void> {
        const haveIds = idKey !== undefined;
        budget.alike -= a.length * b.length;
        // The pairing, in order, with the most in common
        const w = b.length + 1, best = new Float64Array((a.length + 1) * w), alike = new Float64Array(a.length * b.length);
        for (let i = a.length - 1; i >= 0; i--) {
            for (let j = b.length - 1; j >= 0; j--) {
                const s = same(a[i], b[j]) ? 2 : likeness(L(a[i]), R(b[j]));
                // A pair is worth a little even with nothing in common, so one value replacing another reads as a change
                const worth = alike[i * b.length + j] = haveIds && s < 0.5 ? -1 : s + 0.01;
                best[i * w + j] = Math.max(best[(i + 1) * w + j], best[i * w + j + 1], worth + best[(i + 1) * w + j + 1]);
            }
            if ((work += b.length) > PAUSE_EVERY) { work = 0; yield; }
        }
        for (let i = 0, j = 0; i < a.length && j < b.length;) {
            const worth = alike[i * b.length + j];
            if (worth > 0 && best[i * w + j] === worth + best[(i + 1) * w + j + 1]) { pair(a[i++], b[j++]); }
            else if (best[i * w + j] === best[(i + 1) * w + j]) { i++; } else { j++; }
        }
    }

    /** How much two items have in common, from 0 to 1 */
    function likeness(x: number, y: number): number {
        const kind = l.ix.kind(x);
        if (kind !== r.ix.kind(y)) { return 0; }
        if (!isContainer(kind)) { return 0.1; }
        const nx = l.ix.size(x), ny = r.ix.size(y), most = Math.max(nx, ny);
        if (!most) { return 1; }
        let common = 0;
        // Only the first few children; enough to tell items apart
        for (let i = 0; i < Math.min(nx, 24); i++) {
            const cx = l.ix.child(x, i), cy = kind === Kind.Array ? (i < ny ? r.ix.child(y, i) : -1) : childByKey(r.ix, y, l.ix.keyOf(cx), i);
            if (cy >= 0 && l.a[cx] === r.a[cy] && l.b[cx] === r.b[cy]) { common++; }
        }
        return common / Math.min(most, 24);
    }
}

/** An object's child with this key, or -1; looks at position `hint` first */
function childByKey(ix: JsonIndex, id: number, key: string, hint = 0): number {
    const n = ix.size(id);
    if (hint < n && ix.keyOf(ix.child(id, hint)) === key) { return ix.child(id, hint); }
    for (let i = 0; i < n; i++) { if (ix.keyOf(ix.child(id, i)) === key) { return ix.child(id, i); } }
    return -1;
}

/** Whether a node can tell items apart: text or a number */
const isId = (ix: JsonIndex, id: number) => id >= 0 && (ix.kind(id) === Kind.String || ix.kind(id) === Kind.Number);

/** A key that every item on both sides has, with a different value in each */
function* findIdKey(l: Side, r: Side, p: number, q: number, lo: number, hiL: number, hiR: number): Generator<void, string | undefined> {
    const first = l.ix.child(p, lo);
    if (l.ix.kind(first) !== Kind.Object) { return undefined; }
    const keys = Array.from({ length: Math.min(l.ix.size(first), 64) }, (_, i) => l.ix.keyOf(l.ix.child(first, i)));
    const rank = (k: string) => { const at = ID_KEYS.indexOf(k); return at < 0 ? ID_KEYS.length : at; };
    let work = 0;
    next: for (const key of keys.filter(k => ID_KEYS.includes(k) || ID_LIKE.test(k)).sort((a, b) => rank(a) - rank(b))) {
        const hint = keys.indexOf(key);
        for (const [s, parent, hi] of [[l, p, hiL], [r, q, hiR]] as const) {
            const seen = new Set<number>();
            for (let i = lo; i < hi; i++) {
                const item = s.ix.child(parent, i), id = s.ix.kind(item) === Kind.Object ? childByKey(s.ix, item, key, hint) : -1;
                if (!isId(s.ix, id)) { continue next; }
                const k = print(s, id);
                if (seen.has(k)) { continue next; }
                seen.add(k);
                if ((++work & (PAUSE_EVERY - 1)) === 0) { yield; }
            }
        }
        return key;
    }
    return undefined;
}

/** Marks the members of a longest rising subsequence */
function* longestRising(xs: readonly number[]): Generator<void, Uint8Array> {
    const tails: number[] = [], before = new Int32Array(xs.length), kept = new Uint8Array(xs.length);
    for (let n = 0; n < xs.length; n++) {
        let lo = 0, hi = tails.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (xs[tails[mid]] < xs[n]) { lo = mid + 1; } else { hi = mid; } }
        before[n] = lo ? tails[lo - 1] : -1;
        tails[lo] = n;
        if ((n & (PAUSE_EVERY - 1)) === 0) { yield; }
    }
    for (let n = tails.length ? tails[tails.length - 1] : -1; n >= 0; n = before[n]) { kept[n] = 1; }
    return kept;
}

/** What to call an item of an array: its id-like key and value, or undefined */
export function itemLabel(ix: JsonIndex, id: number): number | undefined {
    if (ix.kind(id) !== Kind.Object) { return undefined; }
    for (const key of ID_KEYS) {
        const c = childByKey(ix, id, key);
        if (isId(ix, c)) { return c; }
    }
    return undefined;
}
