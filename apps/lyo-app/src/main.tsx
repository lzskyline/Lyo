import { commands } from "@lyo/bindings/src/index";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { lazy } from "react";
import { createRoot } from "react-dom/client";
import {
  InMemoryHostBridge,
  TauriHostBridge,
} from "../../../packages/host-bridge/src";
import { LyoWorkspaceApp } from "../../../packages/ui/src";
import {
  blockReleaseWebviewShortcuts,
  showNativeContextMenu,
} from "./nativeContextMenu";
import "@lyo/design-tokens/src/generated/tokens.css";
import "@lyo/ui/src/ui.css";

const Editor = lazy(() =>
  import("@lyo/editor/src/LyoEditor").then(({ LyoEditor }) => ({
    default: LyoEditor,
  })),
);

async function start(element: HTMLElement) {
  const root = createRoot(element);
  if (isTauri()) {
    if (import.meta.env.PROD)
      document.addEventListener("keydown", blockReleaseWebviewShortcuts, true);
    const bridge = new TauriHostBridge(commands, invoke, showNativeContextMenu);
    const registerCloseGuard = (flush: () => Promise<void>) => {
      const window = getCurrentWindow();
      return window.onCloseRequested(async (event) => {
        event.preventDefault();
        try {
          await flush();
          await window.destroy();
        } catch {
          // The workspace retains unsaved updates so the user can retry.
          globalThis.dispatchEvent(new Event("blur"));
        }
      });
    };
    root.render(
      <LyoWorkspaceApp
        bridge={bridge}
        Editor={Editor}
        registerCloseGuard={registerCloseGuard}
      />,
    );
  } else {
    const { createLoroSession } = await import("@lyo/editor/src/index");
    const bridge = new InMemoryHostBridge(() => createLoroSession().doc);
    root.render(<LyoWorkspaceApp bridge={bridge} Editor={Editor} />);
  }
}

const root = document.getElementById("root");
if (root)
  void start(root).catch(() => {
    root.textContent = "无法启动 Lyo";
  });
