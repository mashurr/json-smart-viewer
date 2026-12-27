// Finds values by where they are: `orders[*].total`, `..total` at any depth, or a JSON Pointer.
// Accepts what "Copy path" and "Copy JSON Pointer" produce.

import { Kind } from './protocol';
import { JsonIndex } from './index/query';
import { rawPattern } from './pattern';

/** One step down; with neither a name nor an index it takes every child */
export interface Step {
    /** Written with `..`: any depth below, not only direct children */
    deep: boolean;
    /** Matches a key where it's written in the text */
    name?: RegExp;
    /** Matches keys that only start with the name, for a last step that's still being typed */
    prefix?: RegExp;
    index?: number;
}

// Optional dots, then [12], [*], ["key"], ['key'] or a bare name
const STEP = /(\.\.?)?(?:\[(?:(\d+)|(\*)|("(?:[^"\\]|\\.)*")|'([^']*)')\]|([^.[\]]+))/y;
// Nodes checked between chances to pause
const PAUSE_EVERY = 4096;

function named(key: string): Pick<Step, 'name' | 'prefix'> {
    const raw = `"${rawPattern(key)}`;
    return { name: new RegExp(raw + '"', 'iy'), prefix: key ? new RegExp(raw, 'iy') : undefined };
}

/** The steps of a path, or undefined when the query is plain text */
export function parsePath(query: string): Step[] | undefined {
    const q = query.trim();
    if (q.startsWith('/')) {
        return textFirst(q.slice(1).split('/').map(raw => {
            const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
            // Only the document tells whether "12" is a key or an index
            return { deep: false, ...named(key), index: /^(0|[1-9]\d*)$/.test(key) ? Number(key) : undefined };
        }));
    }
    // A path has a dot or a bracket; numbers, dates and versions are text
    if (!/[.[]/.test(q) || /^[\d.,:+-]+$/.test(q)) { return undefined; }
    // A last step that isn't finished yet is left out, so results show while typing
    const path = q.replace(/^\$(?=[.[])/, '').replace(/(\.\.?|\[[^\]]*)$/, '');
    const steps: Step[] = [];
    for (let at = 0; at < path.length; at = STEP.lastIndex) {
        STEP.lastIndex = at;
        const m = STEP.exec(path);
        if (!m) { return undefined; }
        const [, dots, index, star, double, single, bare] = m;
        const deep = dots === '..';
        if (index !== undefined) {
            if (deep) { return undefined; }
            steps.push({ deep, index: Number(index) });
        } else if (star || bare === '*') {
            steps.push({ deep });
        } else {
            // Only the first name may go without a dot
            if (bare !== undefined && !dots && at > 0) { return undefined; }
            let key = bare ?? single;
            if (double !== undefined) { try { key = JSON.parse(double) as string; } catch { return undefined; } }
            steps.push({ deep, ...named(key) });
        }
    }
    if (!steps.length) { return undefined; }
    return q.startsWith('$') ? steps : textFirst(steps);
}

/** One plain step, like `.com` or `/api`, is more likely text: only a key with exactly that name counts */
function textFirst(steps: Step[]): Step[] {
    return steps.length === 1 && !steps[0].deep ? [{ ...steps[0], prefix: undefined }] : steps;
}

/**
 * Nodes a path leads to, in document order; stops once `limit` are found.
 * Yields now and then so the caller can pause or give up.
 */
export function* matchPath(ix: JsonIndex, steps: readonly Step[], limit: number): Generator<void, number[]> {
    let from = [ix.root];
    for (const step of steps) {
        const last = step === steps[steps.length - 1];
        let found = yield* take(ix, from, step, step.name, last ? limit : Infinity);
        if (last && !found.length && step.prefix) { found = yield* take(ix, from, step, step.prefix, limit); }
        from = found;
    }
    return from;
}

function* take(ix: JsonIndex, from: readonly number[], step: Step, name: RegExp | undefined, limit: number): Generator<void, number[]> {
    const d = ix.data, found: number[] = [];
    let work = 0, covered = 0, sorted = true;
    const add = (id: number) => {
        if (id < found[found.length - 1]) { sorted = false; }
        found.push(id);
    };
    const hasName = (id: number) => {
        if (!name) { return true; }
        if (d.key[id] < 0) { return false; }
        name.lastIndex = d.key[id];
        return name.test(ix.text);
    };
    for (const parent of from) {
        if (step.deep) {
            // Ids follow document order, so everything inside a node comes right after it.
            // Parents may contain each other; what an outer one covered isn't visited again.
            let id = Math.max(parent + 1, covered);
            for (; id < d.count && d.start[id] < d.end[parent] && found.length < limit; id++) {
                if (hasName(id)) { add(id); }
                if (++work % PAUSE_EVERY === 0) { yield; }
            }
            covered = id;
        } else if (d.kind[parent] === Kind.Array) {
            if (step.index !== undefined) {
                if (step.index < d.size[parent]) { add(ix.child(parent, step.index)); }
            } else if (!name) {
                for (let i = 0; i < d.size[parent] && found.length < limit; i++) {
                    add(ix.child(parent, i));
                    if (++work % PAUSE_EVERY === 0) { yield; }
                }
            }
        } else if (d.kind[parent] === Kind.Object && (name || step.index === undefined)) {
            for (let i = 0; i < d.size[parent] && found.length < limit; i++) {
                const id = ix.child(parent, i);
                if (hasName(id)) { add(id); }
                if (++work % PAUSE_EVERY === 0) { yield; }
            }
        }
        if (found.length >= limit) { break; }
        if (++work % PAUSE_EVERY === 0) { yield; }
    }
    // Children of parents that contain each other come out of order
    return sorted ? found : [...Int32Array.from(found).sort()];
}
