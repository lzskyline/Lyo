# macOS release smoke checklist

- [ ] Install `dist/mac/Lyo.app` and open the workspace.
- [ ] Upgrade over an existing installation and confirm pages, revisions, trash, and CAS attachments remain readable.
- [ ] Start with networking disabled and open an existing page.
- [ ] Pair a VPS, configure Koofr, run a two-way sync, and verify channel health.
- [ ] Export the current page to Markdown and PDF.
- [ ] Enter Chinese text with an IME during an active composition.
- [ ] Scroll and edit a large document without losing the current selection.
- [ ] Verify `codesign --verify --deep --strict dist/mac/Lyo.app` and the SHA-256 in `dist/mac/updates-latest.json`.
