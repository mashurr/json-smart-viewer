import * as path from 'path';
import * as vscode from 'vscode';
import { ComparePanel } from './comparePanel';

const EXTENSIONS = /\.(json|jsonc|jsonl|ndjson)$/i;
// Files offered to compare with
const MAX_FILES = 2000;

export function registerCompare(context: vscode.ExtensionContext) {
    context.subscriptions.push(
        // Two files selected in the Explorer
        vscode.commands.registerCommand('json-smart-viewer.compareSelected', (_clicked: unknown, selected?: unknown) => {
            const files = Array.isArray(selected) ? selected.filter((u): u is vscode.Uri => u instanceof vscode.Uri) : [];
            if (files.length === 2) { ComparePanel.show(context, files[0], files[1]); } else { void vscode.window.showInformationMessage('Select two JSON files in the Explorer first.'); }
        }),
        vscode.commands.registerCommand('json-smart-viewer.compareWith', async (clicked?: unknown) => {
            const uri = clicked instanceof vscode.Uri ? clicked : activeFile();
            if (!uri || !EXTENSIONS.test(uri.path)) { void vscode.window.showInformationMessage('Open a JSON file first.'); return; }
            const other = await pickFile(uri);
            if (other) { ComparePanel.show(context, uri, other); }
        }),
        // From a text diff, e.g. a change in Source Control or an older version in the Timeline
        vscode.commands.registerCommand('json-smart-viewer.compareDiff', () => {
            const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
            if (input instanceof vscode.TabInputTextDiff) { ComparePanel.show(context, input.original, input.modified); }
        }),
        vscode.window.registerWebviewPanelSerializer(ComparePanel.viewType, {
            async deserializeWebviewPanel(panel, state: unknown) { ComparePanel.restore(context, panel, state); },
        }),
    );
}

function activeFile(): vscode.Uri | undefined {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    return input instanceof vscode.TabInputText ? input.uri : vscode.window.activeTextEditor?.document.uri;
}

/** Lets the user choose a JSON file: the nearest ones first, or any file on disk */
async function pickFile(from: vscode.Uri): Promise<vscode.Uri | undefined> {
    const folder = path.posix.dirname(from.path);
    const items = vscode.workspace.findFiles('**/*.{json,jsonc,jsonl,ndjson}', '**/node_modules/**', MAX_FILES).then(files => {
        const distance = (u: vscode.Uri) => path.posix.relative(folder, path.posix.dirname(u.path)).split('/').filter(Boolean).length;
        const nearest = files.filter(u => u.toString() !== from.toString()).sort((a, b) => distance(a) - distance(b) || a.path.localeCompare(b.path));
        return [
            { label: '$(folder-opened) Browse…', uri: undefined },
            ...nearest.map(uri => ({ label: path.posix.basename(uri.path), description: vscode.workspace.asRelativePath(vscode.Uri.joinPath(uri, '..')), uri })),
        ];
    });
    const picked = await vscode.window.showQuickPick(items, { placeHolder: `Compare ${path.posix.basename(from.path)} with…`, matchOnDescription: true });
    if (!picked) { return undefined; }
    return picked.uri ?? (await vscode.window.showOpenDialog({ defaultUri: vscode.Uri.joinPath(from, '..'), openLabel: 'Compare', filters: { JSON: ['json', 'jsonc', 'jsonl', 'ndjson'], 'All files': ['*'] } }))?.[0];
}
