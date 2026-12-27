// Worker thread that builds the index off the extension host's main thread
import { parentPort } from 'worker_threads';
import { fingerprint } from '../compare';
import { JsonIndex } from './query';
import { scan, isScanError } from './scanner';

/** Either the text, or the file's bytes (transferred, so the host never copies a big string) */
export interface WorkerRequest { text?: string; bytes?: Uint8Array; jsonc?: boolean; lines?: boolean; prints?: boolean }

parentPort!.once('message', ({ text, bytes, jsonc, lines, prints }: WorkerRequest) => {
    // Decoded exactly like the host decodes its own copy, so offsets agree
    text ??= new TextDecoder('utf-8', { ignoreBOM: false }).decode(bytes);
    const result = scan(text, { jsonc, lines, onProgress: offset => parentPort!.postMessage({ type: 'progress', offset }) });
    if (isScanError(result)) {
        parentPort!.postMessage({ type: 'error', error: result });
        return;
    }
    const arrays: (Uint8Array | Int32Array)[] = [result.kind, result.start, result.end, result.key, result.size, result.first, result.children];
    if (prints) {
        const work = fingerprint(new JsonIndex(text, result, 0));
        let r = work.next();
        while (!r.done) { r = work.next(); }
        result.prints = { a: r.value.a, b: r.value.b };
        arrays.push(r.value.a, r.value.b);
    }
    parentPort!.postMessage({ type: 'done', data: result }, arrays.map(a => a.buffer as ArrayBuffer));
});
