import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "../apps/lyo-app/node_modules/react";
import { build } from "../apps/lyo-app/node_modules/vite";
import type { commands } from "../packages/bindings/src";
import { createLoroSession } from "../packages/editor/src";
import type { SyncRunSummary } from "../packages/host-bridge/src";
import {
  InMemoryHostBridge,
  TauriHostBridge,
} from "../packages/host-bridge/src";
import type { LyoWorkspaceApp } from "../packages/ui/src";
import { DocumentSave } from "../packages/ui/src/document-save";

const AUTO_SYNC_INTERVAL_MS = 5 * 60_000;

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

let workspace: Promise<typeof LyoWorkspaceApp> | undefined;

function loadWorkspace() {
  workspace ??= bundleWorkspace();
  return workspace;
}

async function bundleWorkspace() {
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
  const entry = `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`;
  const { LyoWorkspaceApp: Workspace } = (await import(
    /* @vite-ignore */ entry
  )) as { LyoWorkspaceApp: typeof LyoWorkspaceApp };
  return Workspace;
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

  it("AC-007-05 AC-039-03 reads a lazy update when the write runs, not when it is queued", async () => {
    vi.useFakeTimers();
    const write = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const report = vi.fn();
    const save = new DocumentSave(write, report);
    let current = new Uint8Array([1]);
    const read = vi.fn(() => current);
    save.enqueue(read);
    save.enqueue(read);
    expect(read).not.toHaveBeenCalled();
    current = new Uint8Array([1, 2]);
    await save.flush();
    expect(read).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ bytes: new Uint8Array([1, 2]) }),
    );
    expect(save.pending).toBe(false);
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
    await bridge.recordPageOpened(original);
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
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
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
      const Workspace = await loadWorkspace();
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
      await act(async () =>
        host
          .querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')
          ?.click(),
      );
      await act(async () => button("导入与导出…")?.click());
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

describe("F-018 dialogs & overlays", () => {
  async function mount(
    bridge = memory(),
    Editor: Parameters<typeof LyoWorkspaceApp>[0]["Editor"] = ({ docId }) =>
      createElement("div", { "data-page": docId }),
  ) {
    const { window } = new JSDOM("<!doctype html><body></body>", {
      pretendToBeVisual: true,
      url: "https://sync.lyo.local",
    });
    for (const key of [
      "document",
      "Event",
      "FormData",
      "HTMLElement",
      "HTMLInputElement",
      "Node",
      "navigator",
    ] as const)
      vi.stubGlobal(key, window[key]);
    vi.stubGlobal("window", window);
    vi.stubGlobal("localStorage", window.localStorage);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const host = document.createElement("div");
    document.body.append(host);
    const { createRoot } = await import(
      "../apps/lyo-app/node_modules/react-dom/client"
    );
    const root = createRoot(host);
    cleanup = async () => {
      await act(async () => root.unmount());
      window.close();
    };
    const Workspace = await loadWorkspace();
    await act(async () => {
      root.render(
        createElement(Workspace, {
          bridge,
          Editor,
        }),
      );
    });
    function get<T extends Element = HTMLElement>(
      selector: string,
      scope: ParentNode = host,
    ) {
      const found = scope.querySelector<T>(selector);
      if (!found) throw new Error(`Missing ${selector}`);
      return found;
    }
    function button(text: string, scope: ParentNode = host) {
      const found = [...scope.querySelectorAll("button")].find(
        (item) => item.textContent?.trim() === text,
      );
      if (!found) throw new Error(`Missing button ${text}`);
      return found;
    }
    const click = (item: HTMLElement) => act(async () => item.click());
    const key = (
      target: EventTarget,
      value: string,
      options?: KeyboardEventInit,
    ) =>
      act(async () => {
        target.dispatchEvent(
          new window.KeyboardEvent("keydown", {
            key: value,
            bubbles: true,
            cancelable: true,
            ...options,
          }),
        );
      });
    const type = (item: HTMLInputElement, value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          "value",
        )?.set?.call(item, value);
        item.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
    const dialog = () =>
      get<HTMLDialogElement>("main.lyo-workspace dialog[open]");
    const transferTrigger = () => get('button[aria-label="更多操作"]');
    const openTransfer = async () => {
      await click(transferTrigger());
      await click(button("导入与导出…", get('[role="menu"]')));
    };
    return {
      host,
      window,
      get,
      button,
      click,
      key,
      type,
      dialog,
      transferTrigger,
      openTransfer,
      unmount: async () => {
        await cleanup?.();
        cleanup = undefined;
      },
    };
  }

  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    try {
      await cleanup?.();
    } finally {
      cleanup = undefined;
      vi.unstubAllGlobals();
    }
  });

  it("AC-029-01 stores blank titles and distinguishes them from the literal placeholder", async () => {
    const bridge = memory();
    const named = await bridge.createPage(null, "未命名页面");
    const ui = await mount(bridge);
    await ui.click(ui.get('button[aria-label="新建根页面"]'));
    const blank = (await bridge.listPages()).find(
      (page) => page.doc_id !== named,
    );
    expect(blank?.title).toBe("");
    const input = ui.get<HTMLInputElement>("#lyo-title");
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("未命名页面");
    const row = (id: string) =>
      ui.get(`[data-context-page="${id}"] .lyo-nav-label`);
    expect(row(named).querySelector("[data-untitled]")).toBeNull();
    expect(
      row(blank?.doc_id ?? "").querySelector('[data-untitled="true"]')
        ?.textContent,
    ).toBe("未命名页面");
    expect(ui.get('.lyo-crumb[aria-current="page"]').dataset.untitled).toBe(
      "true",
    );
    expect(ui.window.document.title).toBe("未命名页面");

    await ui.click(row(named));
    expect(ui.get<HTMLInputElement>("#lyo-title").value).toBe("未命名页面");
    await act(async () => input.focus());
    await ui.type(input, "   ");
    await act(async () => input.blur());
    expect((await bridge.getDocumentMeta(named)).title).toBe("");
    expect(input.value).toBe("");
    const exportPdf = vi.spyOn(bridge, "exportPdf");
    await ui.openTransfer();
    await ui.click(ui.button("当前页 PDF", ui.dialog()));
    expect(exportPdf).toHaveBeenCalledWith(
      named,
      expect.stringMatching(/\/lyo-export\.pdf$/),
      expect.any(String),
    );
  });

  it("AC-043-02 AC-043-04 isolates title input so the memoized Editor does not rerender per key", async () => {
    const bridge = memory();
    await bridge.createPage(null, "性能标题");
    let renders = 0;
    let observerCreations = 0;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor() {
          observerCreations += 1;
        }
        observe() {}
        disconnect() {}
      },
    );
    const Editor = ({ docId }: { docId: string }) => {
      renders += 1;
      return createElement("div", { "data-page": docId });
    };
    const ui = await mount(bridge, Editor);
    await ui.click(ui.get(".lyo-nav-label"));
    const input = ui.get<HTMLInputElement>("#lyo-title");
    const before = renders;
    const observersBefore = observerCreations;
    await ui.type(input, "abc");
    expect(renders).toBe(before);
    expect(observerCreations).toBe(observersBefore);
  });

  it("AC-043-04 keeps heading tracking off the typing path and still observes new headings", async () => {
    const bridge = memory();
    await bridge.createPage(null, "大纲页面");
    const observers: {
      callback: (
        entries: { isIntersecting: boolean; target: Element }[],
      ) => void;
      targets: Element[];
    }[] = [];
    const mutations: { callback: (records: unknown[]) => void }[] = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        callback: (
          entries: {
            isIntersecting: boolean;
            target: Element;
          }[],
        ) => void;
        targets: Element[] = [];
        constructor(callback: (entries: never[]) => void) {
          this.callback = callback as never;
          observers.push(this);
        }
        observe(target: Element) {
          this.targets.push(target);
        }
        disconnect() {}
      },
    );
    vi.stubGlobal(
      "MutationObserver",
      class {
        callback: (records: unknown[]) => void;
        constructor(callback: (records: unknown[]) => void) {
          this.callback = callback;
          mutations.push(this);
        }
        observe() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      },
    );
    const Editor = () =>
      createElement(
        "div",
        { className: "ProseMirror" },
        createElement("h2", null, "标题"),
        createElement("p", null, "正文"),
      );
    const ui = await mount(bridge, Editor);
    await ui.click(ui.get(".lyo-nav-label"));
    const root = ui.get("article.lyo-document");
    const pm = ui.get(".ProseMirror");
    const observer = observers.at(-1);
    const mutation = mutations.at(-1);
    if (!observer || !mutation) throw new Error("no heading observers");
    let headingQueries = 0;
    const original = root.querySelectorAll.bind(root);
    vi.spyOn(root, "querySelectorAll").mockImplementation(((
      selector: string,
    ) => {
      if (selector.includes(":is(h1,h2,h3,h4)")) headingQueries += 1;
      return original(selector);
    }) as typeof root.querySelectorAll);
    expect(observer.targets).toHaveLength(1);
    // Typing mutates the editor DOM constantly without touching headings.
    const typed = document.createElement("p");
    pm.append(typed);
    mutation.callback([{ addedNodes: [typed], removedNodes: [] }]);
    expect(headingQueries).toBe(0);
    // An intersection entry resolves its index from the cached list.
    observer.callback([
      { isIntersecting: true, target: pm.querySelector("h2") as Element },
    ]);
    expect(headingQueries).toBe(0);
    // A new heading is still picked up without any document change.
    const heading = document.createElement("h3");
    pm.append(heading);
    mutation.callback([{ addedNodes: [heading], removedNodes: [] }]);
    expect(headingQueries).toBe(1);
    expect(observer.targets).toContain(heading);
    await ui.unmount();
  });

  it("AC-043-03 scans every heading mention candidate while bounding concurrent outline reads", async () => {
    const bridge = memory();
    const ids = await Promise.all(
      Array.from({ length: 7 }, (_, index) =>
        bridge.createPage(null, `命中页面 ${index}`),
      ),
    );
    for (const [index, id] of ids.entries())
      await updateText(bridge, id, `## 目标标题 ${index}`, `heading-${index}`);
    let active = 0;
    let peak = 0;
    const extract = vi
      .spyOn(bridge, "extractOutline")
      .mockImplementation(async (docId: string) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 0));
        active -= 1;
        return [{ anchor_id: "a", level: 2, title: `目标标题 ${docId}` }];
      });
    const queryMention =
      vi.fn<(query: string, heading?: string) => Promise<unknown>>();
    const ui = await mount(bridge, ({ onQueryPages }) => {
      queryMention.mockImplementation(onQueryPages);
      return createElement("div");
    });
    await ui.click(ui.get(`[data-context-page="${ids[0]}"] .lyo-nav-label`));
    extract.mockClear();
    const matches = (await queryMention("命中页面", "目标")) as unknown[];
    expect(extract).toHaveBeenCalledTimes(7);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(5);
    expect(matches).toHaveLength(7);
    await ui.unmount();
  });

  it("AC-040-03 purges expired trash on startup and when opening the drawer", async () => {
    const bridge = memory();
    const purge = vi.spyOn(bridge, "purgeExpiredTrash");
    const ui = await mount(bridge);
    expect(purge).toHaveBeenCalledWith(30);
    const calls = purge.mock.calls.length;
    await ui.click(ui.get(".lyo-trash-button"));
    expect(purge.mock.calls.length).toBeGreaterThan(calls);
    expect(ui.dialog().querySelector(".lyo-overlay-empty")).toBeTruthy();
  });

  it("AC-029-01 marks untitled labels in home, search, mentions, backlinks, and trash", async () => {
    const bridge = memory();
    const blank = await bridge.createPage(null, "");
    const named = await bridge.createPage(null, "未命名页面");
    const current = await bridge.createPage(blank, "当前文档");
    for (const id of [blank, named]) {
      await updateText(bridge, id, `共同关键词 [[${current}]]`, `link-${id}`);
      await bridge.recordPageOpened(id);
      await bridge.togglePin(id);
    }
    await bridge.recordPageOpened(current);
    const queryMention = vi.fn<(query: string) => Promise<unknown>>();
    const ui = await mount(bridge, ({ docId, onQueryPages }) => {
      queryMention.mockImplementation(onQueryPages);
      return createElement("div", { "data-page": docId });
    });
    expect(await queryMention("共同关键词")).toEqual(
      expect.arrayContaining([
        { pageId: blank, label: "未命名页面", untitled: true },
        { pageId: named, label: "未命名页面" },
      ]),
    );
    const muted = '[data-untitled="true"]';
    await ui.click(ui.get(`[data-context-page="${current}"] .lyo-nav-label`));
    expect(ui.get(`.lyo-crumb${muted}`).textContent).toBe("未命名页面");
    function expectPair(selector: string) {
      const labels = [
        ...ui.host.querySelectorAll<HTMLElement>(selector),
      ].filter((label) => label.textContent === "未命名页面");
      expect(labels).toHaveLength(2);
      expect(labels.filter((label) => label.matches(muted))).toHaveLength(1);
    }
    expectPair(".lyo-backlink strong");
    await ui.click(ui.get(".lyo-home-entry"));
    expectPair(".lyo-home-row__title button span:last-child");
    await ui.click(ui.get(".lyo-search-trigger"));
    await ui.type(ui.get<HTMLInputElement>(".lyo-search-input"), "共同关键词");
    expectPair(".lyo-results strong");
    await ui.key(ui.dialog(), "Escape");

    await bridge.softDeletePage(blank);
    await bridge.softDeletePage(named);
    await ui.click(ui.get('button[aria-label="新建根页面"]'));
    await ui.click(ui.get(".lyo-trash-button"));
    expectPair(".lyo-record strong");
  });

  it("AC-029-06 forwards both trash modes to the generated desktop command", async () => {
    const softDeletePage = vi.fn(async () => null);
    const bridge = new TauriHostBridge(
      { softDeletePage } as unknown as typeof commands,
      vi.fn() as never,
    );
    await bridge.softDeletePage("parent", true);
    await bridge.softDeletePage("parent");
    expect(softDeletePage.mock.calls).toEqual([
      ["parent", true],
      ["parent", false],
    ]);
  });

  it("AC-029-03 and AC-029-04 confirm, group, restore, and promote trashed subtrees", async () => {
    const bridge = memory();
    const root = await bridge.createPage(null, "上级");
    const parent = await bridge.createPage(root, "父页面");
    const after = await bridge.createPage(root, "相邻页面");
    const first = await bridge.createPage(parent, "甲");
    const second = await bridge.createPage(parent, "乙");
    const leaf = await bridge.createPage(first, "孙页面");
    await bridge.recordPageOpened(leaf);
    const ui = await mount(bridge);
    async function remove(id: string) {
      await ui.click(ui.get(`[data-context-page="${id}"] .lyo-tree-menu`));
      await ui.click(ui.button("移入回收站", ui.get('[role="menu"]')));
    }

    await remove(parent);
    expect(ui.dialog().textContent).toContain("3 个子页面");
    expect(ui.button("取消", ui.dialog())).toBeTruthy();
    await ui.key(ui.dialog(), "Escape");
    expect(await bridge.listTrash()).toEqual([]);

    await remove(parent);
    await ui.click(ui.button("连同子页面一起删除", ui.dialog()));
    expect(ui.host.querySelector("[data-page]")).toBeNull();
    expect((await bridge.listPages()).map((page) => page.doc_id)).toEqual([
      root,
      after,
    ]);
    await ui.click(ui.get(".lyo-trash-button"));
    expect(ui.dialog().querySelectorAll(".lyo-record")).toHaveLength(1);
    expect(ui.dialog().textContent).toContain("含 3 个子页面");
    await ui.click(ui.button("恢复", ui.dialog()));
    expect(await bridge.listTrash()).toEqual([]);
    await ui.key(ui.dialog(), "Escape");

    await remove(parent);
    await ui.click(ui.button("仅删除此页面", ui.dialog()));
    const active = await bridge.listPages();
    expect(
      active
        .filter((page) => page.parent_id === root)
        .map((page) => page.doc_id),
    ).toEqual([first, second, after]);
    expect(active.find((page) => page.doc_id === leaf)?.parent_id).toBe(first);
    await remove(leaf);
    expect(ui.host.querySelector("dialog[open]")).toBeNull();
    expect((await bridge.listTrash()).map((page) => page.doc_id)).toContain(
      leaf,
    );
  });

  it("AC-023-02 prioritizes read-only in the status bar and sync health panel", async () => {
    const bridge = memory();
    const status = await bridge.getVaultStatus();
    const read = vi.spyOn(bridge, "getVaultStatus").mockResolvedValue({
      ...status,
      sync_state: "read_only",
    });
    vi.spyOn(bridge, "triggerSync").mockRejectedValueOnce(
      new Error("连接中断"),
    );
    const ui = await mount(bridge);
    const pill = ui.get(".lyo-sync-pill");
    expect(pill.dataset.state).toBe("readonly");
    expect(pill.textContent).toBe("只读 · 需更新 Lyo");
    const title = "其他设备使用了更新版本的文档格式，本机暂停上传，请更新 Lyo";
    expect(pill.title).toBe(title);
    await ui.click(pill);
    expect(ui.get(".lyo-sync-hero strong").title).toBe(title);
    await ui.click(ui.button("立即双向同步", ui.dialog()));
    expect(pill.textContent).toBe("只读 · 需更新 Lyo");
    expect(ui.get(".lyo-sync-hero").textContent).not.toContain("同步失败");
    read.mockResolvedValue({ ...status, sync_state: "error" });
    await ui.click(ui.button("立即本地快照", ui.dialog()));
    expect(pill.dataset.state).toBe("offline");
    expect(pill.textContent).toBe("仅本地保存");
    await bridge.saveKoofrSyncConfig("user@example.test", "test", "space");
    await ui.click(ui.button("立即本地快照", ui.dialog()));
    expect(pill.dataset.state).toBe("error");
    expect(pill.textContent).toBe("同步失败");
  });

  it("AC-023-03 lists valid parents in sidebar order and rejects injected cycle targets", async () => {
    const bridge = memory();
    const current = await bridge.createPage(null, "当前页");
    const child = await bridge.createPage(current, "子页面");
    const grandchild = await bridge.createPage(child, "孙页面");
    const sibling = await bridge.createPage(null, "另一页");
    const nest = await bridge.createPage(sibling, "另一页的子页面");
    const selfCycle = await bridge.createPage(null, "自环");
    const cycleA = await bridge.createPage(null, "环 A");
    const cycleB = await bridge.createPage(null, "环 B");
    await bridge.togglePin(cycleA);
    const entries = await bridge.listPages();
    const cycles = new Map([
      [selfCycle, selfCycle],
      [cycleA, cycleB],
      [cycleB, cycleA],
    ]);
    vi.spyOn(bridge, "listPages").mockResolvedValue(
      entries.map((entry) => ({
        ...entry,
        parent_id: cycles.get(entry.doc_id) ?? entry.parent_id,
      })),
    );
    const move = vi.spyOn(bridge, "movePage");
    const ui = await mount(bridge);
    async function openMove() {
      await ui.click(ui.get('.lyo-tree-menu[aria-label="当前页 的页面操作"]'));
      await ui.click(ui.button("移动到…", ui.get('[role="menu"]')));
      return ui.get<HTMLSelectElement>('select[aria-label="移动到"]');
    }
    const first = await openMove();
    expect(
      Array.from(first.options, ({ value, textContent }) => [
        value,
        textContent,
      ]),
    ).toEqual([
      ["", "顶层（我的页面）"],
      [sibling, "另一页"],
      [nest, "\u00a0\u00a0另一页的子页面"],
    ]);
    for (const target of [current, grandchild]) {
      const select = target === current ? first : await openMove();
      await act(async () => {
        select.add(new ui.window.Option("测试注入", target));
        select.value = target;
        select.dispatchEvent(new ui.window.Event("change", { bubbles: true }));
      });
      expect(move).not.toHaveBeenCalled();
      expect(ui.get('.lyo-toast[role="alert"]').textContent).toContain(
        "不能移动到自身或子页面下",
      );
    }
    const valid = await openMove();
    await act(async () => {
      valid.value = nest;
      valid.dispatchEvent(new ui.window.Event("change", { bubbles: true }));
    });
    expect(move).toHaveBeenCalledWith(current, nest, 0);

    const cycleMenu = vi
      .spyOn(bridge, "showContextMenu")
      .mockResolvedValueOnce("move");
    const cyclePage = Array.from(
      ui.host.querySelectorAll<HTMLElement>("[data-context-page]"),
    ).find((row) => row.dataset.contextPage === cycleA);
    if (!cyclePage) throw new Error("Missing pinned cycle page");
    await act(async () => {
      cyclePage.dispatchEvent(
        new ui.window.MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(cycleMenu).toHaveBeenCalled();
    const cycleSelect = ui.get<HTMLSelectElement>(
      'select[aria-label="移动到"]',
    );
    expect(Array.from(cycleSelect.options, ({ value }) => value)).not.toContain(
      cycleB,
    );
    await act(async () => {
      cycleSelect.add(new ui.window.Option("测试注入", cycleB));
      cycleSelect.value = cycleB;
      cycleSelect.dispatchEvent(
        new ui.window.Event("change", { bubbles: true }),
      );
    });
    expect(move).toHaveBeenCalledTimes(1);
  });

  it("AC-023-04 remembers only successful export directories and restores them on reopen", async () => {
    const bridge = memory();
    await bridge.recordPageOpened(await bridge.createPage(null, "导出页"));
    const fallback = vi.spyOn(bridge, "defaultExportDir");
    const markdown = vi.spyOn(bridge, "exportMarkdown");
    const pdf = vi.spyOn(bridge, "exportPdf");
    const ui = await mount(bridge);
    const field = () =>
      ui.get<HTMLInputElement>('input[aria-label="导出路径"]', ui.dialog());
    const reopen = async () => {
      await ui.key(field(), "Escape");
      await ui.openTransfer();
    };
    await ui.openTransfer();
    expect(field().value).toBe("~/Documents");
    await ui.type(field(), " /tmp/markdown ");
    await ui.click(ui.button("当前页 Markdown", ui.dialog()));
    expect(markdown).toHaveBeenCalledWith(
      expect.any(String),
      "/tmp/markdown",
      false,
    );
    expect(localStorage.getItem("lyo-export-dir")).toBe("/tmp/markdown");
    await reopen();
    expect(field().value).toBe("/tmp/markdown");
    pdf.mockRejectedValueOnce(new Error("导出失败"));
    await ui.type(field(), "/tmp/pdf/report.pdf");
    await ui.click(ui.button("当前页 PDF", ui.dialog()));
    expect(localStorage.getItem("lyo-export-dir")).toBe("/tmp/markdown");
    await ui.click(ui.button("当前页 PDF", ui.dialog()));
    expect(pdf).toHaveBeenLastCalledWith(
      expect.any(String),
      "/tmp/pdf/report.pdf",
      expect.any(String),
    );
    expect(localStorage.getItem("lyo-export-dir")).toBe("/tmp/pdf");
    await reopen();
    expect(field().value).toBe("/tmp/pdf");
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it("AC-023-05 uploads with the saved Koofr account and permits an explicit alternate account", async () => {
    const bridge = memory();
    await expect(bridge.uploadSnapshotToKoofr()).rejects.toThrow(
      "请先在 Koofr 容灾备份中保存凭据",
    );
    await bridge.saveKoofrSyncConfig("saved@example.test", "test", "space");
    await bridge.createLocalSnapshot();
    const upload = vi.spyOn(bridge, "uploadSnapshotToKoofr");
    const ui = await mount(bridge);
    await ui.click(ui.get(".lyo-sync-pill"));
    await ui.click(ui.button("Koofr 容灾备份", ui.dialog()));
    const submit = ui.button("上传快照到 Koofr", ui.dialog());
    const card = submit.closest("section");
    if (!card) throw new Error("Missing snapshot card");
    expect(card.textContent).toContain(
      "将使用已保存的 Koofr 账号 saved@example.test",
    );
    expect(card.querySelector("input")).toBeNull();
    await ui.click(submit);
    expect(upload).toHaveBeenLastCalledWith(undefined);
    expect((await bridge.getVaultStatus()).last_backup_at).not.toBeNull();

    const alternate = ui.button("使用其他账号", card);
    await ui.click(alternate);
    expect(alternate.getAttribute("aria-expanded")).toBe("true");
    await ui.type(
      ui.get<HTMLInputElement>('input[name="username"]', card),
      "other@example.test",
    );
    await ui.type(
      ui.get<HTMLInputElement>('input[name="password"]', card),
      "other-test-password",
    );
    await ui.click(submit);
    expect(upload).toHaveBeenLastCalledWith({
      username: "other@example.test",
      password: "other-test-password",
    });
    await ui.click(alternate);
    expect(card.querySelector("input")).toBeNull();
  });

  it("AC-022-07 shows matching page and input menus and suppresses the blank-area menu", async () => {
    const bridge = memory();
    const id = await bridge.createPage(null, "菜单测试");
    const ui = await mount(bridge);
    const open = vi.spyOn(bridge, "showContextMenu");
    const context = async (target: Element) => {
      const event = new ui.window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 123,
        clientY: 54,
      });
      await act(async () => {
        target.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
    };

    await context(ui.get("[data-context-page] .lyo-nav-label"));
    const menu = ui.get('[aria-label="右键菜单"]');
    expect(menu.textContent).toContain("新建子页面");
    expect(menu.textContent).toContain("重命名");
    expect(menu.textContent).toContain("移动到…");
    expect(menu.textContent).toContain("复制链接");
    expect(open).toHaveBeenLastCalledWith(expect.any(Array), { x: 123, y: 54 });
    expect(ui.window.document.activeElement?.textContent).toBe("新建子页面");
    await ui.key(ui.window.document.activeElement ?? menu, "ArrowDown");
    expect(ui.window.document.activeElement?.textContent).toBe("置顶收藏");
    await ui.click(ui.button("置顶收藏", menu));
    expect(
      (await bridge.listPages()).find((page) => page.doc_id === id)?.pinned,
    ).toBe(true);

    await ui.click(ui.get(".lyo-search-trigger"));
    const field = ui.get<HTMLInputElement>("dialog .lyo-search-input");
    await context(field);
    const inputMenu = ui.get('[aria-label="右键菜单"]');
    expect(
      [...inputMenu.querySelectorAll("button")].map((item) => item.textContent),
    ).toEqual(["剪切", "复制", "粘贴", "全选"]);
    await ui.key(ui.window.document.activeElement ?? inputMenu, "Escape");
    expect(ui.window.document.querySelector(".lyo-context-menu")).toBeNull();
    expect(open).toHaveBeenCalledTimes(2);
    await context(ui.get(".lyo-status"));
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("AC-022-07 returns submenu selection or null on Escape and grants only popup permissions", async () => {
    const bridge = memory();
    const ui = await mount(bridge);
    const items = [
      {
        id: "convert",
        label: "转换为",
        submenu: [{ id: "quote", label: "引用" }],
      },
    ];
    const selection = bridge.showContextMenu(items, { x: 1000, y: 700 });
    await ui.key(ui.window.document.activeElement ?? ui.host, "ArrowRight");
    await ui.click(ui.button("引用"));
    await expect(selection).resolves.toBe("quote");
    const dismissed = bridge.showContextMenu(items, { x: 0, y: 0 });
    await ui.key(ui.window.document.activeElement ?? ui.host, "Escape");
    await expect(dismissed).resolves.toBeNull();
    const { readFileSync } = await import("node:fs");
    const capability = JSON.parse(
      readFileSync(
        new URL(
          "../apps/lyo-app/src-tauri/capabilities/main.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    expect(
      capability.permissions.filter((permission: string) =>
        permission.startsWith("core:menu:"),
      ),
    ).toEqual(["core:menu:allow-new", "core:menu:allow-popup"]);
  });

  it("AC-021-02 and AC-021-03 wire the editor attachment adapter and reveal the downloaded copy from the toast", async () => {
    const bridge = memory();
    const docId = await bridge.createPage(null, "附件测试");
    await bridge.recordPageOpened(docId);
    const file = await bridge.putAttachment(
      "记录.pdf",
      "application/pdf",
      new Uint8Array([11, 22, 33]),
    );
    await bridge.downloadAttachment(file.sha256, file.name);
    const ui = await mount(bridge, ({ attachments }) =>
      createElement(
        "button",
        {
          type: "button",
          onClick: async () => {
            try {
              const path = await attachments.downloadAttachment(
                file.sha256,
                file.name,
              );
              attachments.onDownload(file.sha256, file.name, path);
            } catch (error) {
              attachments.onError(error);
            }
          },
        },
        "下载测试附件",
      ),
    );
    await ui.click(ui.button("下载测试附件"));
    const toast = ui.get('.lyo-toast[role="status"]');
    expect(toast.textContent).toContain("已保存到「下载」");
    await ui.click(ui.button("在 Finder 中显示", toast));
    expect(bridge.revealedAttachments).toEqual([
      {
        sha256: file.sha256,
        name: file.name,
        path: "/Downloads/记录 (1).pdf",
      },
    ]);
    await ui.click(ui.get('[aria-label="关闭下载提示"]', toast));
    expect(ui.host.querySelector(".lyo-toast")).toBeNull();
    vi.spyOn(bridge, "downloadAttachment").mockRejectedValueOnce(
      new Error("无法将附件保存到下载目录"),
    );
    await ui.click(ui.button("下载测试附件"));
    expect(ui.get('.lyo-toast[role="alert"]').textContent).toContain(
      "无法将附件保存到下载目录",
    );
  });

  it("AC-018-01 closes from Escape, the close button and deliberate backdrop clicks and restores focus", async () => {
    const ui = await mount();
    const trigger = ui.transferTrigger();
    await ui.openTransfer();
    const dialog = ui.dialog();
    expect(dialog.dataset.variant).toBe("dialog");
    expect(dialog.dataset.size).toBe("md");
    expect(document.activeElement).toBe(
      ui.get('input[aria-label="导出路径"]', dialog),
    );
    const panel = ui.get(".lyo-dialog__panel", dialog);
    await act(async () => {
      panel.dispatchEvent(
        new ui.window.MouseEvent("mousedown", { bubbles: true }),
      );
      dialog.click();
    });
    expect(ui.dialog()).toBe(dialog);
    await act(async () => {
      dialog.dispatchEvent(
        new ui.window.MouseEvent("mousedown", { bubbles: true }),
      );
      dialog.click();
    });
    expect(dialog.isConnected).toBe(false);
    expect(document.activeElement).toBe(trigger);

    await ui.openTransfer();
    await ui.key(document.activeElement ?? ui.dialog(), "Escape");
    expect(ui.host.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    await ui.openTransfer();
    await ui.click(
      ui.get('button.lyo-icon-btn[aria-label="关闭"]', ui.dialog()),
    );
    expect(ui.host.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    await ui.openTransfer();
    await act(async () => {
      ui.dialog().dispatchEvent(
        new ui.window.Event("cancel", { cancelable: true }),
      );
    });
    expect(ui.host.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("AC-018-02 keeps three tab panels mounted and preserves form inputs and actions", async () => {
    const bridge = memory();
    const ui = await mount(bridge);
    await ui.click(ui.get(".lyo-sync-pill"));
    const dialog = ui.dialog();
    expect(dialog.dataset.size).toBe("lg");
    const tabs = [
      ...ui
        .get('[role="tablist"][aria-label="同步与备份设置"]')
        .querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ];
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual([
      "状态与同步",
      "VPS 服务器",
      "Koofr 容灾备份",
    ]);
    const panels = [
      ...dialog.querySelectorAll<HTMLElement>('[role="tabpanel"]'),
    ];
    const [status, vps, koofr] = tabs;
    if (!status || !vps || !koofr) throw new Error("Missing sync tabs");
    expect(panels.map((panel) => panel.hidden)).toEqual([false, true, true]);
    expect(document.activeElement).toBe(status);
    await ui.key(status, "ArrowRight");
    expect(document.activeElement).toBe(vps);
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([-1, 0, -1]);
    expect(panels.map((panel) => panel.hidden)).toEqual([true, false, true]);
    const url = ui.get<HTMLInputElement>('input[name="vpsUrl"]', dialog);
    await ui.type(url, "https://sync.lyo.local");
    await ui.key(vps, "End");
    expect(document.activeElement).toBe(koofr);
    await ui.key(koofr, "ArrowLeft");
    expect(document.activeElement).toBe(vps);
    expect(
      [...dialog.querySelectorAll("input")].map((input) => input.name),
    ).toEqual([
      "vpsUrl",
      "pairingCode",
      "deviceName",
      "koofrUsername",
      "koofrPassword",
      "koofrWorkspace",
      "koofrWebdav",
      "username",
      "password",
    ]);
    expect(
      [...dialog.querySelectorAll("dl.lyo-status-details > div > dt")].map(
        (dt) => dt.textContent,
      ),
    ).toEqual(["同步", "最后同步", "本地快照", "Koofr 备份", "VPS", "设备"]);
    expect(ui.get(".lyo-sync-hero.lyo-card")).toBeTruthy();
    expect(ui.get('button[aria-label="复制设备 ID"]')).toBeTruthy();
    for (const name of [
      "配对 VPS",
      "保存 Koofr 配置",
      "立即双向同步",
      "立即本地快照",
    ]) {
      expect(ui.button(name, dialog).disabled).toBe(false);
    }
    expect(ui.button("上传快照到 Koofr", dialog).disabled).toBe(true);
    await ui.click(status);
    await ui.click(ui.button("立即本地快照", dialog));
    expect(ui.button("上传快照到 Koofr", dialog).disabled).toBe(false);
    await ui.click(ui.button("前往配对 VPS", dialog));
    expect(document.activeElement).toBe(url);
    expect(url.value).toBe("https://sync.lyo.local");
  });

  it("AC-018-03 exposes both transfer cards and reports skipped files as warnings", async () => {
    const bridge = memory();
    await bridge.recordPageOpened(await bridge.createPage(null, "导出页"));
    const initialSummary = await bridge.importWolai("example.zip", null);
    vi.spyOn(bridge, "importWolai").mockResolvedValue({
      ...initialSummary,
      skipped_files: ["附件"],
      warnings: [],
    });
    const ui = await mount(bridge);
    await ui.openTransfer();
    const dialog = ui.dialog();
    expect(dialog.querySelector('[role="tablist"]')).toBeNull();
    expect(
      dialog.querySelectorAll(".lyo-card.lyo-transfer-section"),
    ).toHaveLength(2);
    const wolai = ui.get<HTMLInputElement>(
      'input[aria-label="wolai 导出路径"]',
      dialog,
    );
    expect(wolai.closest("[hidden]")).toBeNull();
    const tiles = [...dialog.querySelectorAll(".lyo-tiles button")];
    expect(tiles.map((tile) => tile.textContent?.trim())).toEqual([
      "当前页 Markdown",
      "页面树 Markdown",
      "当前页 PDF",
    ]);
    for (const tile of tiles) {
      expect(tile.childNodes).toHaveLength(2);
      expect(
        document
          .getElementById(tile.getAttribute("aria-describedby") ?? "")
          ?.closest("button"),
      ).toBeNull();
    }
    expect(ui.button("导入 Markdown", dialog).disabled).toBe(true);
    const importButton = ui.button("导入 wolai", dialog);
    expect(importButton.disabled).toBe(true);
    await ui.type(wolai, "example.zip");
    expect(importButton.disabled).toBe(false);
    await ui.click(importButton);
    expect(ui.get(".lyo-transfer-result").dataset.tone).toBe("warning");
  });

  it("AC-018-04 opens Spotlight with Cmd+K, navigates results and opens a highlighted match", async () => {
    const bridge = memory();
    const first = await bridge.createPage(null, "甲页");
    const second = await bridge.createPage(null, "乙页");
    await updateText(bridge, first, "共同关键词 第一条", "first");
    await updateText(bridge, second, "共同关键词 第二条", "second");
    const ui = await mount(bridge);
    await ui.key(document, "k", { metaKey: true });
    const dialog = ui.dialog();
    expect(dialog.dataset.variant).toBe("palette");
    const input = ui.get<HTMLInputElement>(
      '.lyo-palette__input-row input[role="combobox"]',
      dialog,
    );
    expect(document.activeElement).toBe(input);
    expect(ui.get(".lyo-kbd-btn[aria-label=关闭]", dialog).textContent).toBe(
      "esc",
    );
    expect(
      ui.get('.lyo-palette__footer[aria-hidden="true"]', dialog).textContent,
    ).toBe("↑↓ 选择 · ↵ 打开 · esc 关闭");
    await ui.type(input, "共同关键词");
    const list = ui.get('[role="listbox"]', dialog);
    expect(list.id).toBe(input.getAttribute("aria-controls"));
    expect(list.querySelectorAll("mark")).toHaveLength(2);
    expect(list.querySelector("mark")?.textContent).toBe("共同关键词");
    const before = input.getAttribute("aria-activedescendant");
    await ui.key(input, "ArrowDown");
    const after = input.getAttribute("aria-activedescendant");
    expect(after).not.toBe(before);
    const selected = ui.get('[role="option"][aria-selected="true"]', list);
    expect(selected.id).toBe(after);
    const target =
      selected.querySelector("strong")?.textContent === "甲页" ? first : second;
    await ui.key(input, "ArrowUp");
    expect(input.getAttribute("aria-activedescendant")).toBe(before);
    await ui.key(input, "ArrowDown");
    await ui.key(input, "Enter");
    expect(dialog.isConnected).toBe(false);
    expect(ui.get("[data-page]").dataset.page).toBe(target);
  });

  it("AC-018-05 creates and restores a revision and restores a trashed page from drawers", async () => {
    const bridge = memory();
    const page = await bridge.createPage(null, "历史页");
    const trash = await bridge.createPage(null, "已删除页");
    await updateText(bridge, page, "旧正文", "old");
    await bridge.recordPageOpened(page);
    await bridge.softDeletePage(trash);
    await updateText(bridge, trash, "删除后编辑", "trash-edit");
    const ui = await mount(bridge);
    await ui.click(ui.get('button[aria-label="历史版本"]'));
    expect(ui.dialog().dataset.variant).toBe("drawer");
    expect(ui.get(".lyo-overlay-empty").textContent).toContain("尚无历史版本");
    await ui.click(ui.button("创建版本", ui.get(".lyo-dialog__actions")));
    await updateText(bridge, page, "新正文", "new");
    await ui.click(ui.get(".lyo-revisions button"));
    expect(ui.get('.lyo-diff p[data-kind="added"]').textContent).toContain(
      "新正文",
    );
    expect(ui.get('.lyo-diff p[data-kind="removed"]').textContent).toContain(
      "旧正文",
    );
    const restore = ui.button("恢复此版本", ui.get(".lyo-dialog__footer"));
    expect(restore.disabled).toBe(false);
    await ui.click(restore);
    expect((await bridge.getDocumentMeta(page)).plain_text).toBe("旧正文");
    await ui.click(ui.get(".lyo-trash-button"));
    expect(ui.dialog().dataset.variant).toBe("drawer");
    expect(
      ui.get('.lyo-record .lyo-badge[data-tone="warning"]').textContent,
    ).toBe("删除后有修改");
    await ui.click(ui.button("恢复", ui.get(".lyo-record")));
    expect(await bridge.listTrash()).toEqual([]);
    expect(ui.get(".lyo-overlay-empty").textContent).toBe("回收站为空。");
  });

  it("AC-018-06 keeps errors and bulk-delete actions in persistent workspace toasts", async () => {
    const bridge = memory();
    let alerts = ["undo", "dismiss"].map((id) => ({
      alert_id: id,
      kind: "page",
      affected_doc_ids: [],
      deleted_pages: 20,
      chars_removed: 500,
      created_at: 0,
      dismissed: false,
    }));
    vi.spyOn(bridge, "listBulkDeleteAlerts").mockImplementation(
      async () => alerts,
    );
    const undo = vi
      .spyOn(bridge, "undoBulkDeleteAlert")
      .mockImplementation(async (id) => {
        alerts = alerts.filter((alert) => alert.alert_id !== id);
      });
    const dismiss = vi
      .spyOn(bridge, "dismissBulkDeleteAlert")
      .mockImplementation(async (id) => {
        alerts = alerts.map((alert) =>
          alert.alert_id === id ? { ...alert, dismissed: true } : alert,
        );
      });
    vi.spyOn(bridge, "defaultExportDir").mockRejectedValue(
      new Error("目录不可用"),
    );
    const ui = await mount(bridge);
    await ui.openTransfer();
    await ui.click(ui.get('button[aria-label="关闭"]', ui.dialog()));
    const region = ui.get("main.lyo-workspace .lyo-toast-region");
    expect(
      ui.get(".lyo-document").querySelector('[role="alert"], [role="status"]'),
    ).toBeNull();
    expect(
      ui.get('.lyo-toast[data-tone="danger"][role="alert"]', region)
        .textContent,
    ).toBe("目录不可用");
    expect(
      region.querySelectorAll('.lyo-toast[data-tone="warning"][role="status"]'),
    ).toHaveLength(2);
    vi.useFakeTimers();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(region.querySelectorAll(".lyo-toast")).toHaveLength(3);
    vi.useRealTimers();
    await ui.click(ui.get('button[aria-label="关闭提示"]', region));
    expect(region.querySelector('[role="alert"]')).toBeNull();
    await ui.click(
      ui.button("一键撤销恢复", ui.get('[role="status"]', region)),
    );
    expect(undo).toHaveBeenCalledExactlyOnceWith("undo");
    await ui.click(ui.button("忽略", ui.get('[role="status"]', region)));
    expect(dismiss).toHaveBeenCalledExactlyOnceWith("dismiss");
    expect(ui.host.querySelector(".lyo-toast")).toBeNull();
  });
  it("AC-041-01 debounces saves, merges edits, protects one in-flight sync, and isolates failures", async () => {
    vi.useFakeTimers();
    const bridge = memory();
    const page = await bridge.createPage(null, "自动同步");
    await bridge.recordPageOpened(page);
    await bridge.pairVps("https://sync.lyo.local", "pair", "Mac");
    const payload = await updateText(bridge, page, "正文", "seed");
    const trigger = vi.spyOn(bridge, "triggerSync");
    const apply = vi.spyOn(bridge, "applyDocumentUpdateBytes");
    let update: ((read: () => Uint8Array) => void) | undefined;
    const ui = await mount(bridge, ({ onLocalUpdate }) => {
      update = onLocalUpdate;
      return createElement("div");
    });
    await vi.advanceTimersByTimeAsync(0);
    trigger.mockClear();
    update?.(() => payload);
    update?.(() => payload);
    await vi.advanceTimersByTimeAsync(300);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(trigger).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(299);
    expect(trigger).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(trigger).toHaveBeenCalledTimes(1);

    let resolve: ((value: SyncRunSummary) => void) | undefined;
    trigger.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    update?.(() => payload);
    await vi.advanceTimersByTimeAsync(600);
    expect(trigger).toHaveBeenCalledTimes(2);
    update?.(() => payload);
    await vi.advanceTimersByTimeAsync(600);
    expect(trigger).toHaveBeenCalledTimes(2);
    resolve?.({
      vps_healthy: true,
      koofr_healthy: false,
      pushed: 1,
      pulled: 0,
      read_only: false,
      detail: "同步完成",
    });
    await vi.advanceTimersByTimeAsync(600);
    expect(apply.mock.calls.length).toBeGreaterThanOrEqual(2);
    await ui.unmount();
  });

  it("AC-041-02 performs startup and interval pulls, pauses hidden pages, and persists the switch", async () => {
    vi.useFakeTimers();
    const bridge = memory();
    const page = await bridge.createPage(null, "定时同步");
    await bridge.recordPageOpened(page);
    await bridge.pairVps("https://sync.lyo.local", "pair", "Mac");
    const trigger = vi.spyOn(bridge, "triggerSync");
    const ui = await mount(bridge);
    await vi.advanceTimersByTimeAsync(0);
    expect(trigger).toHaveBeenCalledTimes(1);
    trigger.mockClear();
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS);
    expect(trigger).toHaveBeenCalledTimes(1);
    Object.defineProperty(ui.window.document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS);
    expect(trigger).toHaveBeenCalledTimes(1);
    Object.defineProperty(ui.window.document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    ui.window.document.dispatchEvent(new ui.window.Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(trigger).toHaveBeenCalledTimes(2);
    await ui.click(ui.get(".lyo-sync-pill"));
    await ui.click(ui.button("自动同步：开启", ui.dialog()));
    trigger.mockClear();
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS * 2);
    expect(trigger).not.toHaveBeenCalled();
    await ui.unmount();
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS);
    expect(trigger).not.toHaveBeenCalled();
  });

  it("AC-041-02 keeps the interval cadence when a refresh or page switch happens", async () => {
    vi.useFakeTimers();
    const bridge = memory();
    const first = await bridge.createPage(null, "页一");
    const second = await bridge.createPage(null, "页二");
    await bridge.recordPageOpened(first);
    await bridge.pairVps("https://sync.lyo.local", "pair", "Mac");
    const trigger = vi.spyOn(bridge, "triggerSync");
    const ui = await mount(bridge);
    await vi.advanceTimersByTimeAsync(0);
    expect(trigger).toHaveBeenCalledTimes(1);
    trigger.mockClear();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    // Switching pages refreshes the tree, status and sync config; that must
    // not restart the five minute timer.
    await ui.click(ui.get(`[data-context-page="${second}"] .lyo-nav-label`));
    await vi.advanceTimersByTimeAsync(400);
    trigger.mockClear();
    await vi.advanceTimersByTimeAsync(3 * 60_000 - 400 + 1_000);
    expect(trigger).toHaveBeenCalledTimes(1);
    await ui.unmount();
  });

  it("AC-041-03 keeps unconfigured sync local, exposes live status, and retries failures on the next interval", async () => {
    vi.useFakeTimers();
    const bridge = memory();
    const page = await bridge.createPage(null, "离线同步");
    await bridge.recordPageOpened(page);
    const trigger = vi.spyOn(bridge, "triggerSync");
    const ui = await mount(bridge);
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS * 2);
    expect(trigger).not.toHaveBeenCalled();
    const pill = ui.get(".lyo-sync-pill");
    expect(pill.getAttribute("aria-live")).toBe("polite");
    expect(pill.textContent).toContain("仅本地保存");
    await bridge.pairVps("https://sync.lyo.local", "pair", "Mac");
    await ui.click(pill);
    await ui.click(ui.button("立即本地快照"));
    // Pairing makes the vault configured, so the startup pull that stayed
    // pending while unconfigured runs once here.
    await vi.advanceTimersByTimeAsync(0);
    expect(trigger).toHaveBeenCalledTimes(1);
    trigger.mockClear();
    trigger.mockRejectedValueOnce(new Error("离线"));
    await ui.click(ui.button("立即双向同步", ui.dialog()));
    await vi.advanceTimersByTimeAsync(0);
    expect(trigger).toHaveBeenCalledTimes(1);
    expect(pill.dataset.state).toBe("error");
    trigger.mockImplementation(async () => ({
      vps_healthy: true,
      koofr_healthy: false,
      pushed: 0,
      pulled: 1,
      read_only: false,
      detail: "同步完成",
    }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(trigger).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS);
    expect(trigger).toHaveBeenCalledTimes(2);
    await ui.unmount();
  });

  it("AC-041-04 keeps the manual sync entry point and save queue regression coverage", async () => {
    vi.useFakeTimers();
    const bridge = memory();
    const page = await bridge.createPage(null, "回归");
    await bridge.recordPageOpened(page);
    await bridge.pairVps("https://sync.lyo.local", "pair", "Mac");
    const trigger = vi.spyOn(bridge, "triggerSync");
    const ui = await mount(bridge);
    trigger.mockClear();
    await ui.click(ui.get(".lyo-sync-pill"));
    await ui.click(ui.button("立即双向同步", ui.dialog()));
    expect(trigger).toHaveBeenCalledTimes(1);
    const save = new DocumentSave(async ({ bytes }) => {
      expect(bytes).toEqual(new Uint8Array([9]));
    }, vi.fn());
    save.enqueue(new Uint8Array([9]));
    await save.flush();
    expect(save.pending).toBe(false);
    await ui.unmount();
  });

  it("AC-042-01 short-circuits unchanged persisted saves after one bridge call each", async () => {
    const bridge = memory();
    const page = await bridge.createPage(null, "保存短路");
    const payload = await updateText(bridge, page, "稳定正文", "seed");
    const apply = vi.spyOn(bridge, "applyDocumentUpdateBytes");
    let downstreamRefreshes = 0;
    for (let index = 0; index < 20; index++) {
      const changed = await bridge.applyDocumentUpdateBytes(
        page,
        payload,
        `repeat-${index}`,
        "local",
      );
      if (changed) downstreamRefreshes++;
    }
    expect(apply).toHaveBeenCalledTimes(20);
    expect(downstreamRefreshes).toBe(0);
  });

  it("AC-042-01 skips outline, backlink, status and cache refreshes when a save persists no change", async () => {
    vi.useFakeTimers();
    const bridge = memory();
    const page = await bridge.createPage(null, "保存短路");
    await bridge.recordPageOpened(page);
    const payload = await updateText(bridge, page, "稳定正文", "seed");
    const apply = vi
      .spyOn(bridge, "applyDocumentUpdateBytes")
      .mockResolvedValue(false);
    const outline = vi.spyOn(bridge, "extractOutline");
    const backlinks = vi.spyOn(bridge, "listBacklinks");
    const status = vi.spyOn(bridge, "getVaultStatus");
    const cache = vi.spyOn(bridge, "saveFirstPaintCache");
    let update: ((read: () => Uint8Array) => void) | undefined;
    const ui = await mount(bridge, ({ onLocalUpdate }) => {
      update = onLocalUpdate;
      return createElement("div");
    });
    await vi.advanceTimersByTimeAsync(0);
    outline.mockClear();
    backlinks.mockClear();
    status.mockClear();
    cache.mockClear();
    update?.(() => payload);
    await vi.advanceTimersByTimeAsync(400);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(outline).not.toHaveBeenCalled();
    expect(backlinks).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    expect(cache).not.toHaveBeenCalled();
    await ui.unmount();
  });
});

describe("F-022 release WebView", () => {
  it("AC-022-07 resolves native menu action IDs, releases handles and uses the native clipboard event", async () => {
    const { showNativeContextMenu } = await import(
      "../apps/lyo-app/src/nativeContextMenu"
    );
    const { chooseContextMenuAction } = await import(
      "../packages/host-bridge/src"
    );
    const { window } = new JSDOM("<input>");
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", window.document);
    const input = window.document.querySelector("input");
    if (!input) throw new Error("Missing native clipboard target");
    input.focus();
    const callbacks = new Map<
      number,
      (message: { index: number; message: string }) => void
    >();
    let nextCallback = 0;
    let nextResource = 0;
    let pick: "format" | "paste" | null = "format";
    let formatCallback = 0;
    const closed: number[] = [];
    const invoke = vi.fn(
      async (
        command: string,
        args: {
          kind?: string;
          options?: { text?: string; item?: string };
          handler?: { id: number };
          rid?: number;
        },
      ) => {
        if (command === "plugin:menu|new") {
          const id = ++nextResource;
          if (args.options?.text === "加粗")
            formatCallback = args.handler?.id ?? 0;
          return [id, String(id)];
        }
        if (command === "plugin:menu|popup") {
          if (pick === "format")
            callbacks.get(formatCallback)?.({ index: 0, message: "format" });
          if (pick === "paste") input.dispatchEvent(new window.Event("paste"));
          return;
        }
        if (command === "plugin:resources|close" && args.rid)
          closed.push(args.rid);
      },
    );
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {
        invoke,
        transformCallback(
          callback: (message: { index: number; message: string }) => void,
        ) {
          const id = ++nextCallback;
          callbacks.set(id, callback);
          return id;
        },
      },
    });
    const at = { x: 16, y: 24 };
    try {
      await expect(
        showNativeContextMenu(
          [{ id: "format", label: "加粗", checked: false }],
          at,
        ),
      ).resolves.toBe("format");
      expect(closed).toEqual([2, 1]);
      const popup = invoke.mock.calls.find(
        ([command]) => command === "plugin:menu|popup",
      );
      expect(JSON.parse(JSON.stringify(popup?.[1]))).toMatchObject({
        at: { Logical: at },
      });
      pick = "paste";
      const items = [
        { id: "paste", label: "粘贴", clipboardAction: "paste" },
      ] as const;
      await expect(showNativeContextMenu([...items], at)).resolves.toBe(
        "paste",
      );
      await expect(
        chooseContextMenuAction(showNativeContextMenu, [...items], at, input),
      ).resolves.toBeNull();
      expect(
        invoke.mock.calls.some(
          ([command, args]) =>
            command === "plugin:menu|new" &&
            args.kind === "Predefined" &&
            args.options?.item === "Paste",
        ),
      ).toBe(true);
      pick = null;
      await expect(showNativeContextMenu([...items], at)).resolves.toBeNull();
    } finally {
      window.close();
    }
  });

  it("AC-022-08 blocks release reload and inspector shortcuts while preserving regular copy", async () => {
    const { blockReleaseWebviewShortcuts } = await import(
      "../apps/lyo-app/src/nativeContextMenu"
    );
    const { readFileSync } = await import("node:fs");
    const config = JSON.parse(
      readFileSync(
        new URL("../apps/lyo-app/src-tauri/tauri.conf.json", import.meta.url),
        "utf8",
      ),
    );
    const main = readFileSync(
      new URL("../apps/lyo-app/src/main.tsx", import.meta.url),
      "utf8",
    );
    expect(config.app.windows[0].devtools).toBe(false);
    expect(main).toMatch(
      /if \(import.meta.env.PROD\)\s*document.addEventListener\("keydown", blockReleaseWebviewShortcuts, true\)/,
    );
    const { window } = new JSDOM();
    try {
      for (const options of [
        { key: "F5" },
        { key: "F12" },
        { key: "r", metaKey: true },
        { key: "r", ctrlKey: true, shiftKey: true },
        { key: "i", metaKey: true, altKey: true },
        { key: "j", ctrlKey: true, shiftKey: true },
      ]) {
        const event = new window.KeyboardEvent("keydown", {
          cancelable: true,
          ...options,
        });
        blockReleaseWebviewShortcuts(event);
        expect(event.defaultPrevented).toBe(true);
      }
      const event = new window.KeyboardEvent("keydown", {
        key: "c",
        metaKey: true,
        cancelable: true,
      });
      blockReleaseWebviewShortcuts(event);
      expect(event.defaultPrevented).toBe(false);
    } finally {
      window.close();
    }
  });
});

describe("F-021 attachment IPC", () => {
  it("AC-025-04 decodes Tauri attachment bytes and reads the in-memory upload", async () => {
    const memory = new InMemoryHostBridge(() => createLoroSession().doc);
    const bytes = new Uint8Array([0, 255, 128]);
    const { sha256 } = await memory.putAttachment(
      "test.png",
      "image/png",
      bytes,
    );
    const copy = await memory.readAttachment(sha256.toUpperCase());
    expect(copy).toEqual(bytes);
    copy[0] = 10;
    expect(await memory.readAttachment(sha256)).toEqual(bytes);
    await expect(memory.readAttachment("invalid")).rejects.toThrow("标识无效");
    await expect(memory.readAttachment("0".repeat(64))).rejects.toThrow(
      "无法读取本机附件",
    );
    const attachmentRead = vi.fn(async () => "AP+A");
    const adapter = new TauriHostBridge(
      { attachmentRead } as unknown as typeof commands,
      vi.fn(),
    );
    expect(await adapter.readAttachment(sha256)).toEqual(bytes);
    expect(attachmentRead).toHaveBeenCalledWith(sha256);
  });

  it("AC-021-02 encodes the complete upload and routes all attachment calls", async () => {
    const meta = {
      sha256: "a".repeat(64),
      name: "记录.txt",
      mime: "text/plain",
      size: 24577,
    };
    const path = "/Downloads/记录 (1).txt";
    const bindings = {
      attachmentPut: vi.fn(async () => meta),
      attachmentMeta: vi.fn(async () => ({
        sha256: meta.sha256,
        mime: meta.mime,
        size: meta.size,
      })),
      attachmentOpen: vi.fn(async () => null),
      attachmentDownload: vi.fn(async () => path),
      attachmentReveal: vi.fn(async () => null),
    };
    const bridge = new TauriHostBridge(
      bindings as unknown as typeof commands,
      vi.fn(),
    );
    const bytes = Uint8Array.from(
      { length: meta.size },
      (_, index) => index % 256,
    );
    expect(await bridge.putAttachment(meta.name, meta.mime, bytes)).toEqual(
      meta,
    );
    expect(bindings.attachmentPut).toHaveBeenCalledWith(
      meta.name,
      meta.mime,
      Buffer.from(bytes).toString("base64"),
    );
    expect(await bridge.getAttachmentMeta(meta.sha256)).toEqual({
      sha256: meta.sha256,
      mime: meta.mime,
      size: meta.size,
    });
    expect(bindings.attachmentMeta).toHaveBeenCalledWith(meta.sha256);
    await bridge.openAttachment(meta.sha256, meta.name);
    expect(bindings.attachmentOpen).toHaveBeenCalledWith(
      meta.sha256,
      meta.name,
    );
    expect(await bridge.downloadAttachment(meta.sha256, meta.name)).toBe(path);
    expect(bindings.attachmentDownload).toHaveBeenCalledWith(
      meta.sha256,
      meta.name,
    );
    await bridge.revealAttachment(meta.sha256, meta.name);
    await bridge.revealAttachment(meta.sha256, meta.name, path);
    expect(bindings.attachmentReveal.mock.calls).toEqual([
      [meta.sha256, meta.name],
      ["", path],
    ]);
  });
});
