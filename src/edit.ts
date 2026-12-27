// Changing one value: what was typed, checked, and put back exactly where the old value was

import { Kind, PathStep } from './protocol';
import { JsonIndex } from './index/query';
import { isScanError, scan } from './index/scanner';

/** A value being edited, remembered by where it is so it's still found after the file changes */
export interface EditTarget {
    /** Path in the file; for JSON inside a string, the path of that string */
    steps: PathStep[];
    /** The text at that path when editing started */
    raw: string;
    /** For JSON inside a string: where the value is in the string's text, and so on inward */
    inside: { start: number; end: number }[];
    /** The value as written, as offered for editing */
    text: string;
}

/** Why the text isn't exactly one JSON value, or undefined when it is */
export function problemWith(text: string): string | undefined {
    if (!text.trim()) { return 'Type a value, or press Esc to keep the old one'; }
    const result = scan(text);
    if (!isScanError(result)) { return undefined; }
    return /^\s*["[{\d-]|^\s*(true|false|null)\b/.test(text) ? `Not valid JSON: ${result.message}` : 'Text needs double quotes, like "text"';
}

/** The new text for `raw` once the value inside it is replaced; strings on the way are read and written again */
export function replaceInside(raw: string, inside: EditTarget['inside'], text: string): string {
    // From the innermost string outward
    const layers: string[] = [];
    for (const { start, end } of inside) {
        const inner = JSON.parse(raw) as string;
        layers.push(inner);
        raw = inner.slice(start, end);
    }
    for (let i = inside.length - 1; i >= 0; i--) {
        text = JSON.stringify(layers[i].slice(0, inside[i].start) + text + layers[i].slice(inside[i].end));
    }
    return text;
}

/** The node at a path, or -1. With repeated keys, the one in the same place wins. */
export function nodeAt(ix: JsonIndex, steps: readonly PathStep[]): number {
    let id = ix.root;
    for (const { key, index } of steps) {
        const kind = ix.kind(id), n = ix.size(id);
        const isIt = (i: number) => typeof key === 'number' ? i === key : ix.keyOf(ix.child(id, i)) === key;
        if (kind !== (typeof key === 'number' ? Kind.Array : Kind.Object)) { return -1; }
        let at = index < n && isIt(index) ? index : -1;
        for (let i = 0; i < n && at < 0 && typeof key === 'string'; i++) { if (isIt(i)) { at = i; } }
        if (at < 0) { return -1; }
        id = ix.child(id, at);
    }
    return id;
}
