// The tree reduced to search matches and the objects and arrays around them

import { Row } from './protocol';
import { JsonIndex } from './index/query';

// The tallest list the webview can scroll
const MAX_ROWS = 1_000_000;
// Time a chunk of work may take before yielding to the extension host
const CHUNK_MS = 8;

/** Every match and its parents as one list, in document order */
export interface Filter {
    ids: Int32Array;
    depths: Int32Array;
    /** Position of each node in its parent */
    indexes: Int32Array;
}

/** Finds the rows to show for these matches; undefined when a newer request made it pointless */
export async function buildFilter(ix: JsonIndex, matches: readonly number[], isCurrent: () => boolean): Promise<Filter | undefined> {
    const d = ix.data, ids: number[] = [], depths: number[] = [], indexes: number[] = [];
    // The objects and arrays around the last match. Matches are visited in document order,
    // so each parent is entered once, however many matches it holds.
    const open = [ix.root];
    let began = Date.now(), work = 0;
    for (const match of Int32Array.from(matches).sort()) {
        while (d.start[match] >= d.end[open[open.length - 1]]) { open.pop(); }
        while (open[open.length - 1] !== match) {
            const parent = open[open.length - 1];
            // Ids follow document order: the child holding the match is the last one not after it
            let lo = 0, hi = d.size[parent] - 1;
            while (lo < hi) {
                const mid = (lo + hi + 1) >> 1;
                if (ix.child(parent, mid) <= match) { lo = mid; } else { hi = mid - 1; }
            }
            const child = ix.child(parent, lo);
            ids.push(child);
            depths.push(open.length - 1);
            indexes.push(lo);
            open.push(child);
            if ((++work & 0x3ff) === 0 && Date.now() - began > CHUNK_MS) {
                await new Promise(resolve => setImmediate(resolve));
                if (!isCurrent()) { return undefined; }
                began = Date.now();
            }
        }
        if (ids.length >= MAX_ROWS) { break; }
    }
    return { ids: Int32Array.from(ids), depths: Int32Array.from(depths), indexes: Int32Array.from(indexes) };
}

/** Rows `start` to `start + count` of the filtered tree */
export function filteredRows(ix: JsonIndex, { ids, indexes }: Filter, start: number, count: number): Row[] {
    const out: Row[] = [];
    for (let i = Math.max(0, start); i < Math.min(ids.length, start + count); i++) {
        out.push(ix.rowWithPreview(ids[i], ix.data.key[ids[i]] < 0 ? indexes[i] : ix.keyOf(ids[i])));
    }
    return out;
}
