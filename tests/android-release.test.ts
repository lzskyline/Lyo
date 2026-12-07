import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "../apps/lyo-app/node_modules/react";
import { createRoot } from "../apps/lyo-app/node_modules/react-dom/client";
import { build } from "../apps/lyo-app/node_modules/vite";
import { tokens } from "../packages/design-tokens/src/generated/tokens";
import { mermaidTheme, plantumlSkin } from "../packages/diagrams/src";
import {
  EditorState,
  TextSelection,
} from "../packages/editor/node_modules/prosemirror-state";
import { EditorView } from "../packages/editor/node_modules/prosemirror-view";
import {
  createLoroSession,
  ImeRemoteUpdateQueue,
} from "../packages/editor/src";
import {
  androidCompositionSettleMs,
  createMarkdownInputRulesPlugin,
  ImeInputRuleGuard,
  parseMarkdown,
} from "../packages/editor/src/inputRules";
import { createEditorKeymap } from "../packages/editor/src/keymap";
import {
  createCaptureSnapshot,
  LyoEditor,
} from "../packages/editor/src/LyoEditor";
import { mathBlockView } from "../packages/editor/src/mathView";
import { editorSchema } from "../packages/editor/src/schema";
import {
  InMemoryHostBridge,
  TauriHostBridge,
} from "../packages/host-bridge/src";
import {
  defaultDeviceName,
  detectPlatform,
  isMobilePlatform,
  registerWorkspaceCloseGuard,
} from "../packages/ui/src/platform";
import {
  planAndroidRelease,
  syncAndroidIcons,
  syncAndroidTemplates,
  syncAndroidTls,
} from "../scripts/release-android.mjs";

const native = "apps/lyo-app/src-tauri";
const source = (path: string) => readFileSync(path, "utf8");
const disposals: Array<() => void> = [];
const turn = (ms = 0) => new Promise<void>((done) => setTimeout(done, ms));
const memory = () =>
  new InMemoryHostBridge(
    () => createLoroSession().doc,
    Date.now,
    createCaptureSnapshot,
  );

beforeEach(() => {
  const { window } = new JSDOM("<!doctype html><body></body>", {
    pretendToBeVisual: true,
  });
  vi.stubGlobal("window", window);
  Object.assign(window.HTMLElement.prototype, {
    attachEvent() {},
    detachEvent() {},
  });
  Object.assign(window.Range.prototype, {
    getClientRects: () => [],
    getBoundingClientRect: () => new window.DOMRect(),
  });
  for (const key of [
    "document",
    "navigator",
    "MutationObserver",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "Event",
    "EventTarget",
    "KeyboardEvent",
    "CompositionEvent",
    "InputEvent",
    "FormData",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "getComputedStyle",
    "DOMParser",
  ] as const)
    vi.stubGlobal(key, window[key]);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  disposals.push(() => window.close());
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.documentElement.dataset.platform = "android";
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36",
  );
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux aarch64");
});

afterEach(() => {
  for (const dispose of disposals.splice(0).reverse()) dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function editor(
  plugins = [createEditorKeymap(), createMarkdownInputRulesPlugin()],
) {
  const host = document.body.appendChild(document.createElement("div"));
  const view = new EditorView(host, {
    state: EditorState.create({ schema: editorSchema, plugins }),
  });
  disposals.push(() => {
    view.destroy();
    host.remove();
  });
  return view;
}

let workspaceEntry: Promise<typeof import("../packages/ui/src")> | undefined;
async function loadWorkspace() {
  const appRequire = createRequire(
    new URL("../apps/lyo-app/package.json", import.meta.url),
  );
  const bundle = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      ssr: resolve("packages/ui/src/index.tsx"),
      write: false,
      rollupOptions: { external: (id) => id.startsWith("@lyo/diagrams/") },
    },
    plugins: [
      {
        name: "app-react",
        enforce: "pre",
        resolveId(id) {
          if (id === "react" || id.startsWith("react/"))
            return {
              id: pathToFileURL(appRequire.resolve(id)).href,
              external: true,
            };
        },
      },
    ],
  });
  if (!("output" in bundle)) throw new Error("missing workspace output");
  const entry = bundle.output.find(
    (file) => file.type === "chunk" && file.isEntry,
  );
  if (entry?.type !== "chunk") throw new Error("missing workspace entry");
  const js = `data:text/javascript;base64,${Buffer.from(entry.code).toString("base64")}`;
  return import(/* @vite-ignore */ js) as Promise<
    typeof import("../packages/ui/src")
  >;
}

async function workspace(bridge: InMemoryHostBridge) {
  workspaceEntry ??= loadWorkspace();
  const { LyoWorkspaceApp } = await workspaceEntry;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  disposals.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  await act(async () =>
    root.render(createElement(LyoWorkspaceApp, { bridge, Editor: LyoEditor })),
  );
  return host;
}

function element<T extends Element = HTMLElement>(
  host: ParentNode,
  selector: string,
): T {
  const node = host.querySelector<T>(selector);
  if (!node) throw new Error(`missing element: ${selector}`);
  return node;
}

function button(host: ParentNode, text: string) {
  const match = [...host.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === text,
  );
  if (!match) throw new Error(`missing button: ${text}`);
  return match;
}

async function click(node: HTMLElement) {
  await act(async () => node.click());
}

it("AC-015-01 shares schema, diagram theme and local formula HTML across platforms", async () => {
  const samples: unknown[] = [];
  for (const platform of ["macos", "windows", "android"]) {
    document.documentElement.dataset.platform = platform;
    const markdown =
      "# 标题\n\n- [x] 中文\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```mermaid\nflowchart LR; A-->B\n```\n\n$$\nx^2\n$$";
    const doc = parseMarkdown(markdown);
    const view = editor();
    const math = mathBlockView(
      editorSchema.nodes.math_block.create({ source: "x^2" }),
      view,
      () => 0,
    );
    try {
      await vi.waitFor(() =>
        expect(element(math.dom as HTMLElement, ".katex-html")).toBeTruthy(),
      );
      const formula = element(math.dom as HTMLElement, ".katex").innerHTML;
      expect(formula).toContain("katex-mathml");
      samples.push([doc.toJSON(), mermaidTheme(), plantumlSkin(), formula]);
    } finally {
      math.destroy?.();
    }
  }
  expect(samples).toEqual([samples[0], samples[0], samples[0]]);
  expect(mermaidTheme().fontFamily).toBe(tokens["font-ui"]);
  expect(plantumlSkin()).toContain("defaultFontName sans-serif");
  expect(source("packages/diagrams/src/index.ts")).toContain(
    "htmlLabels: false",
  );
  expect(tokens["font-android"]).toContain("Noto Sans CJK SC");
  expect(tokens["size-touch-target"]).toBe("44px");
  expect(source("packages/editor/src/editor.css")).toContain(
    "--lyo-font-size-body: var(--lyo-font-size-mobile-body)",
  );
});

it("AC-015-02 detects Android WebView, defaults its device name and flushes through lifecycle events", async () => {
  expect(
    detectPlatform({
      platform: "Linux aarch64",
      userAgent: navigator.userAgent,
    }),
  ).toBe("android");
  expect(
    detectPlatform({
      userAgentData: { platform: "Android" },
      platform: "Linux",
    }),
  ).toBe("android");
  expect(isMobilePlatform("android")).toBe(true);
  expect(defaultDeviceName("windows")).toBe("Windows");
  expect(source("apps/lyo-app/index.html")).toContain("viewport-fit=cover");
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");
  const nativeWindow = vi.fn(() => {
    throw new Error("desktop only");
  });
  const flush = vi.fn(async () => {});
  const stop = await registerWorkspaceCloseGuard(
    true,
    flush,
    document,
    window,
    nativeWindow,
  );
  document.dispatchEvent(new Event("visibilitychange"));
  expect(flush).not.toHaveBeenCalled();
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("pagehide"));
  expect(flush).toHaveBeenCalledTimes(2);
  expect(nativeWindow).not.toHaveBeenCalled();
  stop();
  window.dispatchEvent(new Event("pagehide"));
  expect(flush).toHaveBeenCalledTimes(2);
  visibility.mockReturnValue("visible");
  const bridge = new TauriHostBridge({} as never, vi.fn());
  const selected = bridge.showContextMenu([{ id: "copy", label: "复制" }], {
    x: 10,
    y: 10,
  });
  element(document, ".lyo-context-menu button").click();
  expect(await selected).toBe("copy");
  const host = await workspace(memory());
  expect(document.documentElement.dataset.platform).toBe("android");
  expect(host.querySelector(".lyo-home kbd")).toBeNull();
  await click(button(element(host, ".lyo-mobile-bar"), "同步"));
  await click(button(host, "VPS 服务器"));
  expect(
    element<HTMLInputElement>(host, 'input[name="deviceName"]').value,
  ).toBe("Android");
});

it("AC-015-03 opens the mobile drawer, search and quick capture and formats the active document", async () => {
  const viewport = Object.assign(new EventTarget(), {
    height: 650,
    offsetTop: 0,
  });
  Object.defineProperty(window, "visualViewport", {
    value: viewport,
    configurable: true,
  });
  window.innerHeight = 650;
  const bridge = memory();
  const host = await workspace(bridge);
  const bar = element(host, ".lyo-mobile-bar");
  expect(
    [...bar.querySelectorAll("button")].map(({ textContent }) => textContent),
  ).toEqual(["页面", "搜索", "速记", "同步"]);
  const shell = element(host, ".lyo-workspace");
  await click(button(bar, "页面"));
  expect(shell.dataset.left).toBe("open");
  await click(button(bar, "页面"));
  expect(shell.dataset.left).toBe("closed");
  await click(button(bar, "搜索"));
  expect(
    element(host, 'input[placeholder="输入标题或正文关键词"]'),
  ).toBeTruthy();
  await click(element(host, 'dialog button[aria-label="关闭"]'));
  await click(button(bar, "速记"));
  element<HTMLInputElement>(host, ".lyo-quick-capture input").value =
    "速记测试";
  element<HTMLTextAreaElement>(host, ".lyo-quick-capture textarea").value =
    "正文";
  await click(button(host, "保存到收集箱"));
  await vi.waitFor(() =>
    expect(element<HTMLInputElement>(host, ".lyo-title").value).toBe(
      "速记测试",
    ),
  );
  expect((await bridge.listPages()).map(({ title }) => title)).toEqual([
    "收集箱",
    "速记测试",
  ]);
  await vi.waitFor(() =>
    expect(element(host, ".ProseMirror").textContent).toBe("正文"),
  );
  expect(host.querySelector(".lyo-mobile-format-bar")).toBeNull();
  await act(async () => {
    viewport.height = 400;
    viewport.dispatchEvent(new Event("resize"));
  });
  const format = element(host, ".lyo-mobile-format-bar");
  expect(shell.style.getPropertyValue("--mobile-keyboard-inset")).toBe("250px");
  await act(async () => {
    viewport.offsetTop = 20;
    viewport.dispatchEvent(new Event("scroll"));
  });
  expect(shell.style.getPropertyValue("--mobile-keyboard-inset")).toBe("230px");
  await click(button(format, "H2"));
  expect(element(host, ".ProseMirror h2").textContent).toBe("正文");
  await click(button(format, "待办"));
  expect(
    element(host, '.ProseMirror [data-type="task-list"]').textContent,
  ).toBe("正文");
  await click(button(format, "列表"));
  expect(element(host, ".ProseMirror ul").dataset.type).not.toBe("task-list");
  await click(button(format, "代码"));
  expect(element(host, ".ProseMirror pre").textContent).toBe("正文");
  await click(button(format, "撤销"));
  expect(element(host, ".ProseMirror ul").textContent).toBe("正文");
  await click(button(format, "收起键盘"));
  expect(document.activeElement).not.toBe(element(host, ".ProseMirror"));
});

it("AC-015-03 scopes desktop chrome hiding to the Android workspace", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = source("packages/ui/src/ui.css");
  const rules = Array.from(style.sheet?.cssRules ?? []);
  expect(rules.length).toBeGreaterThan(0);
  for (const rule of rules) {
    if (rule instanceof window.CSSStyleRule)
      expect(rule.selectorText).not.toContain("&");
  }

  const hiddenChrome: string[] = [];
  for (const rule of rules) {
    if ("cssRules" in rule)
      rules.push(...Array.from(rule.cssRules as CSSRuleList));
    if (
      rule instanceof window.CSSStyleRule &&
      rule.style.getPropertyValue("display").trim() === "none" &&
      /\bkbd\b|\.lyo-(?:status|nav-toggle)(?![\w-])/.test(rule.selectorText)
    ) {
      hiddenChrome.push(rule.selectorText.replace(/\s+/g, " "));
    }
  }
  expect(hiddenChrome).toEqual([
    ':root[data-platform="android"] .lyo-workspace :is(kbd, .lyo-status, .lyo-nav-toggle)',
  ]);
});

it("AC-015-03 keeps Android drawers closed in landscape and offers a dismissible download toast", async () => {
  vi.spyOn(localStorage, "getItem").mockImplementation((key) =>
    key === "lyo-auto-sync" ? "off" : null,
  );
  const wideViewport = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", (query: string) =>
    query === "(min-width: 900px)"
      ? wideViewport
      : Object.assign(new EventTarget(), { matches: false }),
  );
  const bridge = memory();
  bridge.enqueuePendingSharedCapture({
    title: "附件测试",
    attachments: [
      { name: "报告.txt", mime: "text/plain", data_base64: btoa("contents") },
    ],
  });
  const host = await workspace(bridge);
  const shell = element(host, ".lyo-workspace");
  expect(shell.dataset.left).toBe("closed");
  expect(shell.dataset.right).toBe("closed");
  await act(async () => {
    wideViewport.matches = true;
    wideViewport.dispatchEvent(
      Object.assign(new Event("change"), { matches: wideViewport.matches }),
    );
  });
  expect(shell.dataset.left).toBe("closed");
  expect(shell.dataset.right).toBe("closed");

  const download = await vi.waitFor(() => {
    const download = button(element(host, ".lyo-attachment"), "下载");
    expect(download.hidden).toBe(false);
    return download;
  });
  await click(download);
  const toast = element(
    host,
    '.lyo-toast[data-tone="success"]:has([aria-label="关闭下载提示"])',
  );
  expect(toast.textContent).toContain("已保存到「下载」");
  expect(toast.textContent).not.toContain("在 Finder 中显示");
  await click(element(toast, '[aria-label="关闭下载提示"]'));
  expect(toast.isConnected).toBe(false);
});

it("AC-015-03 opens a formula editor with a single Android tap and exits on blur", () => {
  const view = editor();
  const math = mathBlockView(
    editorSchema.nodes.math_block.create(),
    view,
    () => 0,
  );
  const dom = view.dom.appendChild(math.dom as HTMLElement);
  element(dom, ".lyo-math-block__preview").click();
  const source = element<HTMLTextAreaElement>(dom, "textarea");
  expect(document.activeElement).toBe(source);
  source.blur();
  expect(source.hidden).toBe(true);
  math.destroy?.();
});

function composition(view: EditorView, kind: "start" | "end") {
  view.dom.dispatchEvent(
    new CompositionEvent(`composition${kind}`, { bubbles: true }),
  );
}

function softInput(view: EditorView, inputType: string, data?: string) {
  const event = new InputEvent("beforeinput", {
    inputType,
    data,
    bubbles: true,
    cancelable: true,
  });
  view.dom.dispatchEvent(event);
  return event;
}

function androidKey(view: EditorView) {
  view.dom.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Unidentified",
      keyCode: 229,
      bubbles: true,
    }),
  );
}

it.each([
  ["Gboard", "你好", "paragraph", "你好", false],
  ["搜狗", "# 标题", "heading", "标题", true],
  ["搜狗", "- 待办", "bullet_list", "待办", true],
  ["百度", "- [x] 完成", "task_list", "完成", false],
] as const)(
  "AC-015-04 %s commits %s once with browser composition and deferred DOM input",
  async (_ime, input, type, text, delayed) => {
    const view = editor();
    view.focus();
    composition(view, "start");
    view.dispatch(view.state.tr.insertText("拼音"));
    expect(view.state.doc.firstChild?.type.name).toBe("paragraph");
    const commit = () => {
      softInput(view, "insertFromComposition", input);
      const target = element(view.dom, "p");
      target.textContent = input;
      const textNode = target.firstChild;
      if (!textNode) throw new Error("composition has no text node");
      document.getSelection()?.collapse(textNode, input.length);
    };
    if (!delayed) commit();
    composition(view, "end");
    if (delayed) {
      await turn(4);
      commit();
    }
    await turn(androidCompositionSettleMs + 10);
    expect(view.state.doc.firstChild?.type.name).toBe(type);
    expect(view.state.doc.textContent).toBe(text);
  },
);

it("AC-015-04 三星键盘 uses beforeinput for list Enter and Backspace and batches remote updates", () => {
  const guard = new ImeInputRuleGuard();
  const view = editor([
    createEditorKeymap(guard),
    createMarkdownInputRulesPlugin(editorSchema, guard),
  ]);
  const list = parseMarkdown("- 一项");
  view.dispatch(
    view.state.tr.replaceWith(0, view.state.doc.content.size, list.content),
  );
  view.dispatch(
    view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)),
  );
  androidKey(view);
  expect(softInput(view, "insertParagraph").defaultPrevented).toBe(true);
  expect(view.state.doc.firstChild?.childCount).toBe(2);
  androidKey(view);
  expect(softInput(view, "deleteContentBackward").defaultPrevented).toBe(true);
  expect(view.state.doc.firstChild?.childCount).toBe(1);
  expect(view.state.doc.lastChild?.type.name).toBe("paragraph");

  const target = createLoroSession().doc;
  const remote = createLoroSession().doc;
  const queue = new ImeRemoteUpdateQueue(target);
  const importBatch = vi.spyOn(target, "importBatch");
  remote.getText("body").insert(0, "远端");
  const first = remote.export({ mode: "update" });
  remote.getText("body").insert(2, "补充");
  queue.compositionStart();
  target.getText("local").insert(0, "本地");
  queue.receive(first);
  queue.receive(remote.export({ mode: "update" }));
  expect(target.getText("body").toString()).toBe("");
  expect(queue.compositionEnd()).toBe(2);
  expect(importBatch).toHaveBeenCalledTimes(1);
  expect(target.getText("body").toString()).toBe("远端补充");
  expect(target.getText("local").toString()).toBe("本地");
});

it("AC-015-05 consumes queued shares on startup and on actual foreground events", async () => {
  const bridge = memory();
  bridge.enqueuePendingSharedCapture({
    title: "冷启动分享",
    text: "正文",
    url: "https://sync.lyo.local/shared",
    attachments: [
      { name: "报告.txt", mime: "text/plain", data_base64: btoa("contents") },
    ],
  });
  const host = await workspace(bridge);
  await vi.waitFor(() =>
    expect(element<HTMLInputElement>(host, ".lyo-title").value).toBe(
      "冷启动分享",
    ),
  );
  const captured = (await bridge.listPages()).find(
    (page) => page.title === "冷启动分享",
  );
  if (!captured) throw new Error("missing captured page");
  const replica = createLoroSession().doc;
  replica.import(await bridge.loadDocumentSnapshotBytes(captured.doc_id));
  expect(JSON.stringify(replica.toJSON())).toContain(
    "https://sync.lyo.local/shared",
  );
  await vi.waitFor(() =>
    expect(element(host, ".ProseMirror a").getAttribute("href")).toBe(
      "https://sync.lyo.local/shared",
    ),
  );
  expect(element(host, ".lyo-attachment").textContent).toContain("报告");
  expect(host.textContent).toContain("已保存到收集箱");
  bridge.enqueuePendingSharedCapture({
    title: "热启动分享",
    text: "第二条",
    attachments: [],
  });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  await vi.waitFor(() =>
    expect(element<HTMLInputElement>(host, ".lyo-title").value).toBe(
      "热启动分享",
    ),
  );
  bridge.enqueuePendingSharedCapture({ text: "前台新分享", attachments: [] });
  await act(async () => window.dispatchEvent(new Event("lyo-pending-share")));
  await vi.waitFor(() =>
    expect(element<HTMLInputElement>(host, ".lyo-title").value).toBe(
      "前台新分享",
    ),
  );
  expect(
    (await bridge.listPages()).filter(({ title }) => title === "收集箱"),
  ).toHaveLength(1);
  expect(await bridge.takePendingSharedCapture()).toBeNull();
  const invoke = vi.fn();
  const commands = {
    captureSharedContent: vi.fn(),
    takePendingSharedCapture: vi.fn(),
  };
  const tauri = new TauriHostBridge(commands as never, invoke);
  const request = { text: "测试", attachments: [] };
  await tauri.captureSharedContent(request);
  await tauri.takePendingSharedCapture();
  expect(commands.captureSharedContent).toHaveBeenCalledWith(request);
  expect(commands.takePendingSharedCapture).toHaveBeenCalledOnce();
  expect(invoke).not.toHaveBeenCalled();
});

it("AC-015-06 enables Android-only WASM, rustls and restricted mobile capabilities", () => {
  const android = JSON.parse(source(`${native}/tauri.android.conf.json`));
  const desktop = JSON.parse(source(`${native}/tauri.conf.json`));
  const mobile = JSON.parse(source(`${native}/capabilities/mobile.json`));
  expect(android.bundle.android.minSdkVersion).toBe(26);
  expect(android.app.security.csp).toContain(
    "script-src 'self' 'wasm-unsafe-eval'",
  );
  expect(android.app.security.csp).toContain(
    "connect-src 'self' ipc: https://sync.lyo.local https://koofr.eu;",
  );
  expect(android.app.security.csp).toContain("img-src 'self' blob: data:;");
  expect(desktop.app.security.csp).not.toContain("unsafe-eval");
  expect(
    JSON.parse(source(`${native}/capabilities/main.json`)).platforms,
  ).toEqual(["macOS", "windows", "linux"]);
  expect(mobile.platforms).toEqual(["android", "iOS"]);
  expect(mobile.permissions).toEqual(["core:default", "core:event:default"]);
  const cargo = source(`${native}/Cargo.toml`);
  expect(cargo).toContain('crate-type = ["staticlib", "cdylib", "rlib"]');
  expect(cargo).toMatch(/cfg\(target_os = "android"\).*\nreqwest.*"rustls"/);
  expect(cargo).toMatch(
    /cfg\(not\(target_os = "android"\)\).*\nreqwest.*"native-tls"/,
  );
});

it("AC-015-07 diagnoses missing release tools and stages both kinds of Android share intents", () => {
  const plan = planAndroidRelease({
    root: process.cwd(),
    env: {},
    installedTargets: [],
    cliAvailable: false,
  });
  expect(plan.blockers.join("\n")).toContain("ANDROID_HOME");
  expect(plan.blockers.join("\n")).toContain("ANDROID_NDK_HOME");
  expect(plan.blockers.join("\n")).toContain("JAVA_HOME");
  expect(plan.blockers.join("\n")).toContain("aarch64-linux-android");
  expect(plan.blockers.join("\n")).toContain("@tauri-apps/cli");
  expect(plan.artifacts).toEqual([
    resolve(`dist/android/Lyo-${plan.version}-android-arm64.apk`),
    resolve("dist/android/updates-latest.json"),
  ]);
  const manifest = source(
    `${native}/android-templates/AndroidManifest.share.xml`,
  );
  expect(manifest).toContain('android:name="android.intent.action.SEND"');
  expect(manifest).toContain("android.intent.action.SEND_MULTIPLE");
  expect(manifest).toContain('android:mimeType="*/*"');
  const bridge = source(`${native}/android-templates/ShareIntentBridge.kt`);
  expect(bridge).toContain('File(activity.filesDir, "Lyo/pending-share")');
  expect(bridge).toContain("ATOMIC_MOVE");
  expect(bridge).toContain("override fun onNewIntent");
  expect(source("justfile")).toContain("node scripts/release-android.mjs");
});

it.each([
  { platforms: [36], compileSdk: 36, requiredPlatformInstalled: true },
  { platforms: [36, 37], compileSdk: 37, requiredPlatformInstalled: true },
  { platforms: [37], compileSdk: 37, requiredPlatformInstalled: false },
  { platforms: [35], compileSdk: null, requiredPlatformInstalled: false },
])(
  "AC-015-07 plans compileSdk $compileSdk for installed platforms $platforms",
  ({ platforms, compileSdk, requiredPlatformInstalled }) => {
    const sdk = mkdtempSync(join(tmpdir(), "lyo-android-sdk-"));
    disposals.push(() => rmSync(sdk, { recursive: true, force: true }));
    mkdirSync(join(sdk, "build-tools", "36.0.0"), { recursive: true });
    for (const platform of platforms) {
      mkdirSync(join(sdk, "platforms", `android-${platform}`), {
        recursive: true,
      });
    }
    mkdirSync(join(sdk, "platforms", "android-99-preview"));
    writeFileSync(join(sdk, "platforms", "android-99"), "");

    const plan = planAndroidRelease({
      root: process.cwd(),
      env: { ANDROID_HOME: sdk },
      installedTargets: ["aarch64-linux-android"],
      cliAvailable: true,
    });

    expect(plan.compileSdk).toBe(compileSdk);
    expect(
      plan.blockers.filter((blocker: string) => blocker.includes("platforms;")),
    ).toEqual(
      requiredPlatformInstalled
        ? []
        : ['运行 sdkmanager "platforms;android-36"'],
    );
    expect(plan.blockers).not.toContain('运行 sdkmanager "build-tools;36.0.0"');
  },
);

it("AC-015-07 requires build tools 36.0.0 even with 35.0.0 installed", () => {
  const sdk = mkdtempSync(join(tmpdir(), "lyo-android-sdk-"));
  disposals.push(() => rmSync(sdk, { recursive: true, force: true }));
  mkdirSync(join(sdk, "platforms", "android-36"), { recursive: true });
  mkdirSync(join(sdk, "build-tools", "35.0.0"), { recursive: true });

  const plan = planAndroidRelease({
    root: process.cwd(),
    env: { ANDROID_HOME: sdk },
    installedTargets: ["aarch64-linux-android"],
    cliAvailable: true,
  });

  expect(
    plan.blockers.filter((blocker: string) => blocker.includes("build-tools;")),
  ).toEqual(['运行 sdkmanager "build-tools;36.0.0"']);
});

it("AC-015-07 strips release symbols and installs the required Android SDK in CI", () => {
  const releaseProfile = source("Cargo.toml")
    .split(/^\[/m)
    .find((section) => section.startsWith("profile.release]"));
  expect(releaseProfile).toMatch(/^[ \t]*strip = "symbols"[ \t]*\r?$/m);
  expect(source(".github/workflows/release.yml")).toContain(
    'sdkmanager "platforms;android-36" "build-tools;36.0.0"',
  );
});

it("AC-015-07 syncs generated SDK levels and Google Maven mirrors idempotently", () => {
  const project = mkdtempSync(join(tmpdir(), "lyo-android-templates-"));
  disposals.push(() => rmSync(project, { recursive: true, force: true }));
  const app = join(project, "app");
  const main = join(app, "src", "main");
  mkdirSync(join(main, "java", "com", "lyo", "app"), { recursive: true });
  mkdirSync(join(project, "buildSrc"));
  const manifest = join(main, "AndroidManifest.xml");
  const appGradle = join(app, "build.gradle.kts");
  const buildSrcGradle = join(project, "buildSrc", "build.gradle.kts");
  const rootGradle = join(project, "build.gradle.kts");
  const repos = "repositories {\n    google()\n    mavenCentral()\n}\n";
  const rootBuild = [
    "buildscript {\n    repositories {\n        google()\n        mavenCentral()\n    }\n}\n",
    "allprojects {\n    repositories {\n        google()\n        mavenCentral()\n    }\n}\n",
  ].join("\n");
  writeFileSync(
    manifest,
    "<manifest><application><activity></activity></application></manifest>",
  );
  writeFileSync(
    appGradle,
    [
      "android {",
      "    compileSdk = 37",
      "    defaultConfig {",
      "        minSdk = 26",
      "        targetSdk = 37",
      "    }",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(buildSrcGradle, repos);
  writeFileSync(rootGradle, rootBuild);

  const mirror = "https://sync.lyo.local/maven/google";
  const sync = (googleMavenMirror?: string, compileSdk = 36) =>
    syncAndroidTemplates(process.cwd(), project, {
      compileSdk,
      googleMavenMirror,
    });
  const outputs = () =>
    [appGradle, buildSrcGradle, rootGradle, manifest].map(source);

  const unconfigured = outputs();
  for (const invalidMirror of [
    "invalid-url",
    "https://",
    "http:",
    "/maven/google",
  ]) {
    expect(() => sync(invalidMirror)).toThrow(
      "LYO_ANDROID_GOOGLE_MAVEN_MIRROR",
    );
    expect(outputs()).toEqual(unconfigured);
  }

  sync(mirror);
  const configured = outputs();
  expect(source(appGradle)).toContain("compileSdk = 36");
  expect(source(appGradle)).toContain("targetSdk = 36");
  expect(source(appGradle)).toContain("minSdk = 26");
  for (const [file, count] of [
    [buildSrcGradle, 1],
    [rootGradle, 2],
  ] as const) {
    const content = source(file);
    expect(content.match(/\/\/ BEGIN Lyo Maven Mirror/g)).toHaveLength(count);
    expect(content).not.toContain("google()");
    expect(content.split(`maven { url = uri("${mirror}") }`)).toHaveLength(
      count + 1,
    );
  }
  sync(mirror);
  expect(outputs()).toEqual(configured);

  const otherMirror = "https://sync.lyo.local/alternate/google";
  sync(otherMirror);
  expect(outputs()).toEqual(
    configured.map((content) => content.replaceAll(mirror, otherMirror)),
  );

  sync("", 37);
  expect(source(appGradle)).toBe(unconfigured[0]);
  expect(source(buildSrcGradle)).toBe(repos);
  expect(source(rootGradle)).toBe(rootBuild);
  sync(mirror);
  sync();
  expect(source(buildSrcGradle)).toBe(repos);
  expect(source(rootGradle)).toBe(rootBuild);

  for (const file of [buildSrcGradle, rootGradle]) {
    const legacy = source(file).replace(
      /^([ \t]*)google\(\)$/gm,
      (google, indent) =>
        [
          `${indent}// BEGIN Lyo Maven Mirror`,
          `${indent}maven { url = uri("${mirror}") }`,
          `${indent}// END Lyo Maven Mirror`,
          google,
        ].join("\n"),
    );
    writeFileSync(file, legacy);
  }
  sync();
  expect(source(buildSrcGradle)).toBe(repos);
  expect(source(rootGradle)).toBe(rootBuild);
});

it("AC-015-07 stages TLS keep rules and compresses release native libraries idempotently", () => {
  const root = mkdtempSync(join(tmpdir(), "lyo-android-tls-"));
  try {
    const project = join(root, "android");
    const app = join(project, "app");
    mkdirSync(app, { recursive: true });
    writeFileSync(
      join(root, "Cargo.lock"),
      '[[package]]\nname = "rustls-platform-verifier-android"\nversion = "0.1.1"\n',
    );
    const gradle = join(app, "build.gradle.kts");
    const base = 'plugins { id("com.android.application") }\n';
    writeFileSync(gradle, base);

    syncAndroidTls(root, project);
    const configured = source(gradle);
    const keepRules = source(join(app, "lyo-tls.pro"));
    expect(configured.startsWith(base)).toBe(true);
    const tls = configured
      .split("// BEGIN Lyo TLS\n")[1]
      ?.split("\n// END Lyo TLS")[0];
    expect(tls).toMatch(
      /url = uri\("[^"\s]+\/rustls\/rustls-platform-verifier\/maven-archive\/android-release-support\/maven"\)/,
    );
    expect(tls).toContain('includeGroup("org.rustls")');
    expect(tls).toContain(
      'implementation("org.rustls:rustls-platform-verifier:0.1.1")',
    );
    expect(tls).toMatch(
      /android\s*\{\s*buildTypes\s*\{\s*getByName\("release"\)\s*\{\s*proguardFiles\("lyo-tls\.pro"\)/,
    );
    expect(tls).toMatch(
      /onVariants\(selector\(\)\.withBuildType\("release"\)\) \{ variant ->\s*variant\.packaging\.jniLibs\.useLegacyPackaging\.set\(true\)/,
    );
    expect(keepRules).toContain("org.rustls.platformverifier.**");
    expect(keepRules).toContain(
      "com.lyo.app.MainActivity { native <methods>; }",
    );

    syncAndroidTls(root, project);
    expect(source(gradle)).toBe(configured);
    expect(source(join(app, "lyo-tls.pro"))).toBe(keepRules);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("AC-015-07 ignores generated Android projects and mobile schemas", () => {
  expect(source(".gitignore").split(/\r?\n/)).toEqual(
    expect.arrayContaining([
      `${native}/gen/android/`,
      `${native}/gen/schemas/android-schema.json`,
      `${native}/gen/schemas/mobile-schema.json`,
    ]),
  );
});

it("AC-015-08 keeps true APK, Spike ⑤, IME, share and parity evidence in the smoke checklists", () => {
  const spec = source("docs/specs/015-android-release.md").split("## 8.")[1];
  const smoke = source("tests/smoke/release-android.md");
  for (const text of ["APK", "Spike ⑤", "IME", "Share Intent"]) {
    expect(spec).toContain(text);
    expect(smoke).toContain(text);
  }
  expect(spec).toContain("跨端解析渲染一致");
  expect(smoke).toContain("跨端渲染一致");
  expect(spec).toContain("in_progress");
  for (const ime of ["Gboard", "搜狗", "百度", "三星键盘"])
    expect(smoke).toContain(ime);
  for (const budget of [
    "40 MiB",
    "1.5 秒",
    "2.0 秒",
    "150 ms",
    "100 ms",
    "10 ms",
  ])
    expect(smoke).toContain(budget);
});

it("AC-015-01 keeps editor chrome on desktop metrics, enlarges only menus and clamps the block handle on Android", () => {
  const ui = source("packages/ui/src/ui.css");
  const editor = source("packages/editor/src/editor.css");
  // The page itself must not scroll: the shell owns the viewport on every platform.
  expect(ui).toMatch(
    /html,\s*body\s*\{[^}]*overflow:\s*hidden[^}]*overscroll-behavior:\s*none/,
  );
  // Touch minimums apply to shell controls only; editor chrome keeps desktop metrics.
  expect(ui).toMatch(
    /:is\(button, select, input:not\(\[type="checkbox"\]\)\):not\(\s*\.lyo-editor__shell \*\s*\)/,
  );
  expect(ui).toMatch(/button:not\(\s*\.lyo-editor__shell \*\s*\)/);
  expect(ui).not.toMatch(/:not\(\s*\.lyo-editor \*\s*\)/);
  expect(ui).toMatch(
    /\[data-platform="android"\]\s*\.lyo-workspace\s*\{[^}]*position:\s*fixed/,
  );
  // Menus stay list-like touch targets, colour swatches keep the desktop grid.
  expect(editor).toMatch(
    /\[data-platform="android"\]\s*\.lyo-editor__shell\s*:is\(\.lyo-slash, \.lyo-menu, \.lyo-popover\)\s*:is\(button, \[role="menuitem"\]\):not\(\.lyo-color-swatch\)/,
  );
  expect(editor).not.toContain(
    '[data-platform="android"] .lyo-editor :is(button, .lyo-math-block__preview)',
  );
  // The block handle must stay inside the viewport on narrow screens.
  expect(source("packages/editor/src/blockHandle.ts")).toContain(
    "gutterViewportInset",
  );
  // Launcher icons come from the shared app icon instead of the Android template.
  expect(typeof syncAndroidIcons).toBe("function");
  expect(
    source("apps/lyo-app/src-tauri/android-templates/app-icon.json"),
  ).toContain('"default": "../icons/icon.png"');
});
