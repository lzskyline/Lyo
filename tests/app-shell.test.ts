import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "../apps/lyo-app/node_modules/react";
import { build } from "../apps/lyo-app/node_modules/vite";
import type { commands } from "../packages/bindings/src";
import { createLoroSession } from "../packages/editor/src";
import {
  InMemoryHostBridge,
  TauriHostBridge,
} from "../packages/host-bridge/src";
import type { LyoWorkspaceApp } from "../packages/ui/src";
import { DocumentSave } from "../packages/ui/src/document-save";

const newReplica = () => createLoroSession().doc;
const memory = () => new InMemoryHostBridge(newReplica);

async function updateText(
  bridge: InMemoryHostBridge,
  id: string,
  text: string,
  batch: string,
) {
  const doc = newReplica();
  doc.import(await bridge.loadDocumentSnapshotBytes(id));
  const body = doc.getText("content");
  body.delete(0, body.length);
  body.insert(0, text);
  const bytes = doc.export({ mode: "update" });
  await bridge.applyDocumentUpdateBytes(id, bytes, batch, "local");
  return bytes;
}

afterEach(() => vi.useRealTimers());

describe("F-007 app shell", () => {
  it("AC-007-01 sends raw update bytes with IPC headers and persists Loro snapshots", async () => {
    const commandBindings = { healthPing: vi.fn(async () => ({ ok: true })) };
    const bytes = new Uint8Array([13, 37]);
    const invoke = vi.fn(async (name) =>
      name === "load_document_snapshot_bytes" ? bytes.buffer : undefined,
    );
    const tauri = new TauriHostBridge(
      commandBindings as unknown as typeof commands,
      invoke as never,
    );
    expect(await tauri.healthPing()).toEqual({ ok: true });
    expect(await tauri.loadDocumentSnapshotBytes("page")).toEqual(bytes);
    await tauri.applyDocumentUpdateBytes("page", bytes, "batch", "local");
    expect(invoke).toHaveBeenLastCalledWith(
      "apply_document_update_bytes",
      bytes,
      {
        headers: {
          "x-doc-id": "page",
          "x-batch-id": "batch",
          "x-origin": "local",
        },
      },
    );

    const bridge = memory();
    const id = await bridge.createPage(null, "页面");
    const payload = await updateText(bridge, id, "正文", "batch");
    const status = await bridge.getVaultStatus();
    await bridge.applyDocumentUpdateBytes(id, payload, "batch", "local");
    expect(await bridge.getVaultStatus()).toEqual(status);
    const clone = newReplica();
    clone.import(await bridge.loadDocumentSnapshotBytes(id));
    expect(clone.getText("content").toString()).toBe("正文");
  });

  it("AC-007-02 preserves arbitrary nesting, page metadata and recent ordering", async () => {
    const bridge = memory();
    const parent = await bridge.createPage(null, "父页");
    const child = await bridge.createPage(parent, "子页");
    const leaf = await bridge.createPage(child, "下级页面");
    await bridge.renamePage(child, "笔记");
    await bridge.setPageIcon(child, "📘");
    await bridge.togglePin(parent);
    await bridge.recordPageOpened(leaf);
    expect(await bridge.listRecent(5)).toMatchObject([{ doc_id: leaf }]);
    expect(await bridge.listPages()).toMatchObject([
      { doc_id: parent, pinned: true },
      { doc_id: child, parent_id: parent, title: "笔记", icon: "📘" },
      { doc_id: leaf, parent_id: child },
    ]);
    await expect(bridge.movePage(parent, leaf, 0)).rejects.toThrow();
    await bridge.movePage(leaf, null, 0);
    expect((await bridge.listPages())[0]).toMatchObject({
      doc_id: leaf,
      parent_id: null,
    });
  });

  it("AC-007-03 returns matching CJK excerpts, outline and jump targets", async () => {
    const bridge = memory();
    const target = await bridge.createPage(null, "目标");
    const source = await bridge.createPage(null, "来源");
    await updateText(
      bridge,
      source,
      `## 中文纲要\n[[${target}]] 摘要`,
      "draft",
    );
    expect(await bridge.searchPages("摘要", 10)).toMatchObject([
      { doc_id: source, snippet: expect.stringContaining("<b>摘要</b>") },
    ]);
    expect(await bridge.extractOutline(source)).toMatchObject([
      { level: 2, title: "中文纲要" },
    ]);
    expect(await bridge.listBacklinks(target)).toMatchObject([
      { source_doc_id: source, source_title: "来源" },
    ]);
  });

  it("AC-007-04 diffs repeated blocks, restores forward and preserves edits made in trash", async () => {
    const bridge = memory();
    const page = await bridge.createPage(null, "历史");
    await updateText(bridge, page, "相同\n相同\n旧段", "initial");
    const revision = await bridge.createRevision(page, "manual");
    await bridge.softDeletePage(page);
    await updateText(bridge, page, "相同\n新段", "new");
    expect(await bridge.listTrash()).toMatchObject([
      { doc_id: page, edited_after_delete: true },
    ]);
    await bridge.restorePage(page);
    expect(await bridge.listTrash()).toHaveLength(0);
    expect(await bridge.diffRevision(page, revision)).toEqual([
      { kind: "unchanged", text: "相同" },
      { kind: "added", text: "新段" },
      { kind: "removed", text: "相同" },
      { kind: "removed", text: "旧段" },
    ]);
    await bridge.restoreRevision(page, revision);
    expect((await bridge.getDocumentMeta(page)).plain_text).toBe(
      "相同\n相同\n旧段",
    );
    expect((await bridge.listRevisions(page))[0]?.reason).toBe("pre_restore");
  });

  it("AC-007-05 debounces writes, flushes immediately, retries by batch ID, and records backup status", async () => {
    vi.useFakeTimers();
    const write = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const report = vi.fn();
    const save = new DocumentSave(write, report);
    save.enqueue(new Uint8Array([1]));
    await vi.advanceTimersByTimeAsync(200);
    save.enqueue(new Uint8Array([1, 2]));
    await vi.advanceTimersByTimeAsync(299);
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ bytes: new Uint8Array([1, 2]) }),
    );

    save.enqueue(new Uint8Array([1, 2, 3]));
    write.mockRejectedValueOnce(new Error("temporarily unavailable"));
    await expect(save.flush()).rejects.toThrow("temporarily unavailable");
    await save.flush();
    expect(write.mock.calls[1]).toEqual(write.mock.calls[2]);
    expect(save.pending).toBe(false);

    const bridge = memory();
    const id = await bridge.createPage(null, "缓存");
    const cache = { doc_id: id, html: "<p>缓存</p>" };
    await bridge.saveFirstPaintCache(cache);
    expect(await bridge.loadFirstPaintCache()).toEqual(cache);
    await bridge.createLocalSnapshot();
    await bridge.uploadSnapshotToKoofr({ username: "test", password: "demo" });
    expect(await bridge.getVaultStatus()).toMatchObject({
      pending_outbox: 2,
      page_count: 1,
      last_snapshot_at: expect.any(Number),
      last_backup_at: expect.any(Number),
    });
  });
});

describe("F-010 wolai migration", () => {
  it("AC-010-03 forwards typed IPC and opens the first imported page", async () => {
    const bridge = memory();
    const original = await bridge.createPage(null, "既有页面");
    const loadDocument = vi.spyOn(bridge, "loadDocumentSnapshotBytes");
    const listPages = vi.spyOn(bridge, "listPages");
    const importCommand = vi.spyOn(bridge, "importWolai");
    const blankSummary = await bridge.importWolai("test.zip", null);
    importCommand.mockClear();
    let imported = "";
    importCommand.mockImplementation(async () => {
      if (!imported) imported = await bridge.createPage(null, "迁入页面");
      return {
        ...blankSummary,
        imported_pages: 1,
        created_doc_ids: [imported],
      };
    });

    const binding = vi.fn().mockResolvedValue(blankSummary);
    const tauri = new TauriHostBridge(
      { importWolai: binding } as unknown as typeof commands,
      vi.fn(),
    );
    expect(await tauri.importWolai("test.zip", "parent")).toEqual(blankSummary);
    expect(binding).toHaveBeenCalledExactlyOnceWith("test.zip", "parent");

    const appRequire = createRequire(
      new URL("../apps/lyo-app/package.json", import.meta.url),
    );
    const bundle = await build({
      configFile: false,
      logLevel: "silent",
      build: {
        ssr: fileURLToPath(
          new URL("../packages/ui/src/index.tsx", import.meta.url),
        ),
        write: false,
        rollupOptions: {
          external: (id) => id.startsWith("@lyo/diagrams/"),
        },
      },
      plugins: [
        {
          name: "app-react",
          enforce: "pre",
          resolveId(id) {
            if (id === "react" || id.startsWith("react/")) {
              return {
                id: pathToFileURL(appRequire.resolve(id)).href,
                external: true,
              };
            }
          },
        },
      ],
    });
    if (!("output" in bundle)) throw new Error("missing workspace bundle");
    const chunk = bundle.output.find(
      (file) => file.type === "chunk" && file.isEntry,
    );
    if (chunk?.type !== "chunk") throw new Error("missing workspace entry");
    const entry =
      "data:text/javascript;base64," +
      Buffer.from(chunk.code).toString("base64");
    const { window } = new JSDOM("<!doctype html><body></body>");
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
    for (const key of [
      "document",
      "Event",
      "HTMLElement",
      "HTMLInputElement",
    ] as const)
      vi.stubGlobal(key, window[key]);
    vi.stubGlobal("window", window);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = window.document.createElement("div");
    window.document.body.append(host);
    const { createRoot } = await import(
      "../apps/lyo-app/node_modules/react-dom/client"
    );
    const root = createRoot(host);
    const button = (name: string) =>
      [...host.querySelectorAll("button")].find(
        (item) => item.textContent?.trim() === name,
      );
    try {
      const { LyoWorkspaceApp: Workspace } = (await import(
        /* @vite-ignore */ entry
      )) as { LyoWorkspaceApp: typeof LyoWorkspaceApp };
      await act(async () => {
        root.render(
          createElement(Workspace, {
            bridge,
            Editor: ({ docId }) => createElement("div", { "data-page": docId }),
          }),
        );
      });
      expect(host.querySelector("[data-page]")?.getAttribute("data-page")).toBe(
        original,
      );
      await act(async () => button("导入/导出")?.click());
      const input = host.querySelector<HTMLInputElement>(
        'input[aria-label="wolai 导出路径"]',
      );
      expect(input).not.toBeNull();
      expect(button("导入 wolai")?.disabled).toBe(true);
      await act(async () => {
        if (!input) throw new Error("missing wolai input");
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )?.set?.call(input, "  合成导出.zip  ");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      listPages.mockClear();
      await act(async () => button("导入 wolai")?.click());
      expect(importCommand).toHaveBeenCalledExactlyOnceWith(
        "合成导出.zip",
        null,
      );
      expect(listPages).toHaveBeenCalled();
      expect(host.querySelector("[data-page]")?.getAttribute("data-page")).toBe(
        imported,
      );
      loadDocument.mockClear();
      await act(async () => button("导入 wolai")?.click());
      expect(loadDocument).toHaveBeenCalledWith(imported);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
      window.close();
    }
  });
});

describe("F-013 sync and bulk-delete host bridge", () => {
  it("AC-013-03 exposes seven methods with sanitized views and summaries", async () => {
    const bridge = memory();
    const methods = [
      "getSyncConfig",
      "pairVps",
      "saveKoofrSyncConfig",
      "triggerSync",
      "listBulkDeleteAlerts",
      "undoBulkDeleteAlert",
      "dismissBulkDeleteAlert",
    ] as const;

    for (const method of methods) {
      expect(typeof bridge[method]).toBe("function");
    }

    const initial = await bridge.getSyncConfig();
    expect(initial).toMatchObject({
      vps_url: null,
      vps_paired: false,
      koofr_configured: false,
      koofr_username: null,
      koofr_webdav_url: null,
    });

    const paired = await bridge.pairVps(
      "https://sync.lyo.local",
      "pairing-secret",
      "MacBook",
    );
    expect(paired).toMatchObject({
      vps_url: "https://sync.lyo.local",
      vps_paired: true,
      workspace_id: "memory-workspace",
    });
    expect(JSON.stringify(paired)).not.toContain("pairing-secret");

    const saved = await bridge.saveKoofrSyncConfig(
      "alice",
      "koofr-password",
      "workspace-1",
      "https://koofr.eu",
    );
    expect(saved).toMatchObject({
      koofr_configured: true,
      koofr_username: "alice",
      koofr_webdav_url: "https://koofr.eu",
    });
    expect(JSON.stringify(saved)).not.toContain("koofr-password");

    expect(await bridge.triggerSync()).toMatchObject({
      vps_healthy: true,
      koofr_healthy: true,
      pushed: 0,
      pulled: 0,
      read_only: false,
      detail: expect.any(String),
    });
    expect(await bridge.listBulkDeleteAlerts()).toEqual([]);
    await expect(
      bridge.undoBulkDeleteAlert("missing-alert"),
    ).resolves.toBeUndefined();
    await expect(
      bridge.dismissBulkDeleteAlert("missing-alert"),
    ).resolves.toBeUndefined();
  });
});
