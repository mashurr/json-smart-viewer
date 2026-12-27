# Change Log

## [0.2.0]

- Compare two JSON files by what they say, not how they're written: key order, formatting, comments and number spelling don't count, and array items are matched by their id. Start from two files in the Explorer, any diff (including Git changes), or the Command Palette.
- Edit values in place: double-click a value in the tree, table or graph, or press F2 in the tree. Undo, redo and save work from the viewer.
- Search by path: `orders[*].total`, `..total` at any depth, or a path or JSON Pointer you copied.
- Show only matches: a button in the search box hides everything in the tree that doesn't lead to a match.
- Viewers reopen when VS Code restarts or reloads, with the same rows, search and view.
- A clearer, tidier look:
  - An icon in the editor title instead of a wide text button.
  - Closed objects and arrays preview what's inside.
  - The selected row's path is shown below the tree; click a part to go there, or copy it.
  - Parents stay pinned at the top while you scroll.
  - Indent guides.
  - Icons for row actions and the toolbar.
  - Keys without quotes, unless they need them.
  - Numbers lined up on the right in tables.
- Arrays with a single row are listed in the table view. Thanks to [@ethereald](https://github.com/ethereald).
- Fixed: the scroll position, selected row and table sort were lost when you switched tabs.
- Fixed: rows jumped while you typed in the editor.
- Fixed: Ctrl+A in the search box also selected the text in the editor on newer versions of VS Code.
- Fixed: the dark high contrast theme didn't show which of Tree, Table and Graph was selected.

## [0.1.0]

- Opens files of hundreds of megabytes: the viewer only builds what's on screen, and files over 50 MB are read straight from disk. Available from the editor title and the Explorer.
- Linked to the editor: clicking a value selects it in the file, moving the cursor reveals it in the viewer, and edits show up once you pause typing.
- Search keys and values, with match counts and Enter / Shift+Enter to step through them.
- Copy path, JSON Pointer or value from any row.
- Table view for arrays of objects, maps of objects and mixed arrays, with sorting.
- Graph view: one card per object or array, with pan and zoom.
- Opens JSON inside strings, JSONC files, JSON Lines files and selected text (e.g. JSON in a log line).
- Colour swatches, readable dates and timestamps, and links you can Ctrl/Cmd+click.
- Expand all and collapse all.
- Follows your VS Code theme and works offline; nothing is loaded from the internet.
- Big numbers are shown and copied exactly as written.
- Rewritten in TypeScript.

## [0.0.1]

- Initial release.
