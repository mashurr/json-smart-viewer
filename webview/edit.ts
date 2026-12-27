// The input that opens over a value to change it. It holds the value as JSON, exactly as in the file.

import { closeMenu } from './menu';

export interface EditPlace {
    /** The scrolling element the value is in; the input scrolls with it */
    parent: HTMLElement;
    left: number;
    top: number;
    height: number;
    /** Room up to the edge of the view */
    room: number;
}

const MIN_WIDTH = 140;
// If the updated file takes longer than this to come back, show the old value again until it does
const SETTLE_MS = 1500;

export class ValueInput {
    private open: { box: HTMLElement; input: HTMLInputElement; error: HTMLElement; text: string; parent: HTMLElement; sent: boolean } | undefined;
    private settleTimer = 0;

    /** `submit` sends the text to the extension, which answers through done(); `closed` runs once the input is gone */
    constructor(
        private readonly submit: (text: string) => void,
        private readonly save: () => void,
        private readonly closed: () => void,
        private readonly notify: (text: string) => void,
    ) {}

    get isOpen(): boolean { return !!this.open; }

    show(place: EditPlace, text: string) {
        this.close();
        closeMenu();
        const box = document.createElement('div'), input = document.createElement('input'), error = document.createElement('div');
        box.className = 'edit';
        box.style.left = `${place.left}px`;
        box.style.top = `${place.top}px`;
        box.style.minWidth = `${place.room}px`;
        input.style.height = `${place.height}px`;
        input.value = text;
        input.spellcheck = false;
        input.setAttribute('aria-label', 'New value, as JSON');
        // As wide as its text, within the view
        const fit = () => { input.style.width = `min(${Math.max(MIN_WIDTH, place.room)}px, max(${MIN_WIDTH}px, ${input.value.length + 3}ch))`; };
        fit();
        error.className = 'edit-error';
        error.hidden = true;
        error.setAttribute('role', 'alert');
        box.append(input, error);
        place.parent.append(box);
        this.open = { box, input, error, text, parent: place.parent, sent: false };
        input.addEventListener('input', () => { fit(); this.showError(''); });
        input.addEventListener('keydown', e => {
            // Keys typed here are for the input alone, not for the tree or VS Code
            if (e.key === 'Enter') { e.preventDefault(); this.send(); }
            else if (e.key === 'Escape') { e.preventDefault(); this.close(true); }
            else if (e.key === 'Tab') { e.preventDefault(); }
            else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); this.send(); this.save(); }
            e.stopPropagation();
        });
        for (const type of ['click', 'dblclick', 'mousedown', 'contextmenu'] as const) { box.addEventListener(type, e => e.stopPropagation()); }
        input.addEventListener('paste', e => this.paste(e));
        // Clicking elsewhere keeps the change; switching to another window doesn't end the edit
        input.addEventListener('blur', () => { if (document.activeElement !== input && this.open?.input === input && !this.open.sent) { this.send(true); } });
        input.focus({ preventScroll: true });
        // For text, everything between the quotes, so typing replaces it
        const quoted = /^".*"$/s.test(text);
        input.setSelectionRange(quoted ? 1 : 0, text.length - (quoted ? 1 : 0));
    }

    /** Text with line breaks or quotes pasted between a string's quotes is escaped to fit there */
    private paste(e: ClipboardEvent) {
        const input = e.target as HTMLInputElement, text = e.clipboardData?.getData('text/plain') ?? '';
        const from = input.selectionStart ?? 0, to = input.selectionEnd ?? 0;
        const inString = /^\s*"/.test(input.value) && from > input.value.indexOf('"') && to <= input.value.lastIndexOf('"');
        if (!inString || !/["\u0000-\u001f]/.test(text)) { return; }
        e.preventDefault();
        // Unlike setting the value, this can be undone with Ctrl+Z
        document.execCommand('insertText', false, JSON.stringify(text).slice(1, -1));
    }

    private leaving = false;
    private send(leaving = false) {
        const o = this.open;
        if (!o || o.sent) { return; }
        this.leaving = leaving;
        if (o.input.value.trim() === o.text) { this.close(!leaving); return; }
        o.sent = true;
        this.submit(o.input.value);
    }

    /** The extension's answer: an error to show, or the change was made and the updated file is on its way */
    done(error: string | undefined) {
        const o = this.open;
        if (!o?.sent) { return; }
        if (!error) {
            // Stays, showing the new value, until the file comes back with it
            o.input.readOnly = true;
            if (!this.leaving) { o.parent.focus({ preventScroll: true }); }
            this.settleTimer = window.setTimeout(() => this.close(), SETTLE_MS);
            return;
        }
        if (this.leaving) {
            this.close();
            this.notify(`Not changed. ${error}`);
            return;
        }
        o.sent = false;
        this.showError(error);
    }

    /** The updated file is here */
    settled() { if (this.open?.sent) { this.close(document.activeElement === this.open.input); } }

    private showError(text: string) {
        const o = this.open;
        if (!o) { return; }
        o.error.textContent = text;
        o.error.hidden = !text;
        o.box.classList.toggle('invalid', !!text);
        o.input.setAttribute('aria-invalid', String(!!text));
    }

    close(refocus = false) {
        const o = this.open;
        if (!o) { return; }
        clearTimeout(this.settleTimer);
        this.open = undefined;
        o.box.remove();
        if (refocus) { o.parent.focus({ preventScroll: true }); }
        this.closed();
    }
}
