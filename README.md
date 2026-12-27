# JSON Smart Viewer

Explore big or messy JSON as a tree, table or graph, side by side with your editor.

![JSON Smart Viewer in action: opening the viewer, colour and date previews, clicking between the viewer and the file, search and changing a value](images/demo.gif)

## Features

- **Open from the editor title** of any JSON file, or right-click a file in the Explorer.
- **Linked to your editor**: click a value to select it in the file, or click in the file to reveal it in the viewer. Edits show up once you pause typing.
- **Edit values in place**: double-click a value or press **F2**. It's a normal edit to the file, so undo, save and source control work as usual.
- **Compare two files** by what they say, whatever their key order and formatting. Items in arrays are matched by their id, so one added item doesn't mark everything after it as changed. Select two files in the Explorer and choose **Compare in JSON Smart View**, or use its button in any diff, including Git changes.

  ![Comparing two files with different key order: stepping through the changes and swapping sides](images/compare.gif)

- **Search** keys and values, or find them by path: `orders[*].total` for every item, `..total` at any depth. **Enter** and **Shift+Enter** step through matches, and the filter button shows only the matches.

  ![Finding the total of every order by path, showing only the matches, then finding an email at any depth](images/search.gif)

- **Never lose your place**: closed objects preview what's inside, parents stay pinned while you scroll, and the selected row's path is always shown. Viewers reopen after a restart just as you left them.
- **Copy** a path (`orders[12].total`), JSON Pointer or value from the row or its right-click menu.
- **Previews**: colour swatches, readable dates and timestamps, and links that open with **Ctrl+click** / **Cmd+click**.
- **Table and graph views**: sort arrays and maps of objects by any column, or explore nesting as cards you can pan and zoom.

  ![Sorting the table by total, clicking a row, and opening cards in the graph](images/table-graph.gif)

- **Large files**: files of hundreds of megabytes open in a second or two, because only what's on screen is built. Big arrays and objects open in groups of 100.

  ![Opening a 214 MB file from the Explorer and drilling into a million items](images/large-files.gif)

- **More than plain JSON**: JSON inside strings opens like any object, JSONC comments are fine, and JSON Lines files show bad lines with their line number. To view JSON inside any other file, such as a log line, select it and choose **Open Selection in JSON Smart View**.

  ![Opening JSON inside a string, a JSON Lines file with a bad line, and JSON selected in a log file](images/formats.gif)

- Follows your theme, works offline, and shows big numbers exactly as written.

## Requirements

- VS Code 1.90 or later.

## Known Issues

- **VS Code doesn't share files over 50 MB with extensions.** For those, clicking in the viewer still jumps to the value in the editor, but the viewer can't follow the cursor or your unsaved edits, or change values. It refreshes when the file is saved.
- Inserting an item into an array shifts the indexes after it, so an open `orders[5]` then shows whatever is now at position 5.
- Paths nested more than 1,000 levels deep are revealed down to level 1,000.
- JSON inside strings opens in the tree; the table and graph show those strings as text, and path search doesn't look inside them.
- Viewers of selected text don't reopen after a restart.

Report issues on [GitHub](https://github.com/mashurr/json-smart-viewer/issues).

## Release Notes

See [CHANGELOG.md](CHANGELOG.md).
