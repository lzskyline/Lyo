# Changelog

## 0.1.0 — 2026-12-04

First public release: the macOS client plus the CLI sync server.

### Editor
- Feishu-style constrained block editor on ProseMirror and Loro. Markdown syntax only triggers blocks; there is no source mode.
- Supported blocks:
  - headings, lists, to-dos, quotes, callouts and toggles;
  - code blocks with offline highlighting and soft wrap;
  - rich tables with merged cells;
  - images, attachments, math, and offline Mermaid / PlantUML diagrams.
- Editing aids: slash menu, block handles, floating format pill, table toolbar, unified color palette, `@` page mentions and backlinks.
- Clipboard normalisation for Excel, WPS, Feishu, wolai, WeChat and web pages.
- Fixed in this release:
  - Chinese IME input and container Enter/Backspace behaviour;
  - the code-block plain-text model;
  - cross-block selection, deletion and cut/paste.

### Workspace
- Three-pane macOS workspace with a page tree, ⌘K command palette, outline, backlinks, version-history diff and a native context menu.
- Untitled pages are stored with an empty title and shown as a muted placeholder.
- Move to trash can include or exclude child pages; restore brings back the whole batch.
- Expired-trash purge never removes live descendants.

### Storage, search and export
- SQLite (WAL) storage with a Loro page tree, rolling snapshots, trash and version history.
- Chinese full-text search via an FTS5 custom tokenizer.
- Content-addressed attachment store.
- Rust-only Markdown import/export, embedded Typst PDF export, and an idempotent wolai importer.

### Sync and backup
- Dual-channel sync:
  - VPS WebSocket as the primary channel;
  - a Koofr WebDAV append-log fallback.
- Schema version gate and bulk-delete protection.
- `lyo-sim` multi-device fuzzing.
- Minimal CLI sync server with account and device management, and Docker Compose deployment.
- Disaster recovery: restic encrypted backups, rclone mirrors, heartbeat alerts and a `verify-recovery` drill.
- Sync health page and bulk-delete recovery controls.

### Release
- macOS ad-hoc signed app bundle and update manifest.
- Compatibility: `schema_version = 1`, `protocol_version = 1`, `min_client_version = 0.1.0`.
