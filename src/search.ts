// Finds keys and values containing a query, and values at a path like orders[*].total, in slices,
// so a search over hundreds of megabytes never blocks the extension host and a newer query can cancel it.

import { Kind } from './protocol';
import { JsonIndex, stringEnd } from './index/query';
import { Step, matchPath, parsePath } from './paths';
import { rawPattern } from './pattern';

/** Most matches kept; the count stops there too */
export const MAX_MATCHES = 100_000;
// Text searched per slice, and how long a slice may run before yielding
const SLICE_CHARS = 2 << 20;
const SLICE_MS = 8;

export interface SearchBatch {
    /** Node ids of new matches: those at the path first, then those with the text, each in document order */
    ids: number[];
    total: number;
    capped: boolean;
    done: boolean;
}

export class Searcher {
    private run = 0;

    cancel() { this.run++; }

    /** Streams matches through `onBatch`; stops early if `cancel()` or another `search()` is called */
    async search(ix: JsonIndex, query: string, onBatch: (b: SearchBatch) => void): Promise<void> {
        const run = ++this.run;
        const text = ix.text;
        const pattern = new RegExp(rawPattern(query), 'gi');
        let total = 0, last = -1, pending: number[] = [];
        const flush = (done: boolean, capped: boolean) => {
            onBatch({ ids: pending, total, capped, done });
            pending = [];
        };
        const steps = parsePath(query);
        const atPath = steps && await this.atPath(ix, steps, run);
        if (run !== this.run) { return; }
        if (atPath?.size) {
            pending = [...atPath];
            total = atPath.size;
            const capped = total >= MAX_MATCHES;
            flush(capped, capped);
            if (capped) { return; }
        }
        let sliceStart = 0;
        while (sliceStart < text.length) {
            const began = Date.now();
            // Work through slices until this turn's time is used up
            while (sliceStart < text.length && Date.now() - began < SLICE_MS) {
                const sliceEnd = Math.min(text.length, sliceStart + SLICE_CHARS);
                // Overlap slices so a match across the boundary is found, but only count matches starting inside
                const piece = text.slice(sliceStart, Math.min(text.length, sliceEnd + 64 + query.length * 6));
                pattern.lastIndex = 0;
                for (let m = pattern.exec(piece); m; m = pattern.exec(piece)) {
                    const at = sliceStart + m.index;
                    if (at >= sliceEnd) { break; }
                    const id = matchNode(ix, at, at + m[0].length);
                    if (id >= 0 && id !== last && !atPath?.has(id)) {
                        last = id;
                        pending.push(id);
                        if (++total >= MAX_MATCHES) { flush(true, true); return; }
                    }
                    if (m[0].length === 0) { pattern.lastIndex++; }
                }
                sliceStart = sliceEnd;
            }
            if (pending.length) { flush(false, false); }
            await new Promise(resolve => setImmediate(resolve));
            if (run !== this.run) { return; }
        }
        flush(true, false);
    }

    private async atPath(ix: JsonIndex, steps: Step[], run: number): Promise<Set<number>> {
        const walk = matchPath(ix, steps, MAX_MATCHES);
        for (;;) {
            const began = Date.now();
            let r = walk.next();
            while (!r.done && Date.now() - began < SLICE_MS) { r = walk.next(); }
            if (r.done) { return new Set(r.value); }
            await new Promise(resolve => setImmediate(resolve));
            if (run !== this.run) { return new Set(); }
        }
    }
}

/** The node whose key or value holds text [start, end), or -1 when the text spans JSON structure */
export function matchNode(ix: JsonIndex, start: number, end: number): number {
    const { id } = ix.pathAt(start);
    const d = ix.data, key = d.key[id];
    if (key >= 0 && start > key && end < stringEnd(ix.text, key)) { return id; }
    const kind = d.kind[id];
    if (kind === Kind.Object || kind === Kind.Array) { return -1; }
    const s = d.start[id], e = d.end[id];
    if (kind === Kind.String) { return start > s && end < e ? id : -1; }
    return start >= s && end <= e ? id : -1;
}
