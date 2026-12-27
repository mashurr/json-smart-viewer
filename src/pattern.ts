// Matches text the way it may be written in a JSON file, escapes included

// Short escapes JSON allows besides \uXXXX
const SHORT_ESCAPES: Record<string, string> = { '"': '\\"', '\\': '\\\\', '/': '\\/', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t' };
const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const unicodeEscape = (c: string) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0');

/**
 * Regular expression source for text as it may appear in raw JSON, to be used case-insensitively.
 * Each character may be written as itself or as a JSON escape (\" \/ \n … or \uXXXX in any case),
 * so a file that escapes non-ASCII characters still matches.
 */
export function rawPattern(query: string): string {
    let source = '';
    // Code units, not code points: a surrogate pair may be written as two \u escapes
    for (let i = 0; i < query.length; i++) {
        const c = query[i];
        const forms = new Set<string>();
        for (const v of new Set([c, c.toLowerCase(), c.toUpperCase()])) {
            if (v.length !== 1) { continue; }
            const code = v.charCodeAt(0);
            if (code >= 0x20 && v !== '"' && v !== '\\') { forms.add(reEscape(v)); }
            // Escapes are matched as literal text (a backslash and letters), so they're regex-escaped too
            if (SHORT_ESCAPES[v]) { forms.add(reEscape(SHORT_ESCAPES[v])); }
            if (code > 0x7e || code < 0x20 || SHORT_ESCAPES[v]) { forms.add(reEscape(unicodeEscape(v))); }
        }
        source += forms.size === 1 ? [...forms][0] : `(?:${[...forms].join('|')})`;
    }
    return source;
}
