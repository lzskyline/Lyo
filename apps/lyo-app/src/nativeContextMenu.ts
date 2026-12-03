import { LogicalPosition } from "@tauri-apps/api/dpi";
import {
  CheckMenuItem,
  Menu,
  MenuItem,
  PredefinedMenuItem,
  Submenu,
} from "@tauri-apps/api/menu";
import type {
  ClipboardMenuAction,
  ContextMenuItem,
  ShowContextMenu,
} from "../../../packages/host-bridge/src";

const nativeClipboardItems = {
  cut: "Cut",
  copy: "Copy",
  paste: "Paste",
} as const;

type NativeItem = MenuItem | CheckMenuItem | PredefinedMenuItem | Submenu;

export const showNativeContextMenu: ShowContextMenu = async (items, at) => {
  if (!items.length) return null;
  let selected: string | null = null;
  let picked = () => {};
  const pickedSignal = new Promise<void>((resolve) => {
    picked = resolve;
  });
  const nativeClipboardActions = new Map<ClipboardMenuAction, string>();
  const onClipboard = (event: Event) => {
    const id = nativeClipboardActions.get(event.type as ClipboardMenuAction);
    if (id) {
      selected = id;
      picked();
    }
  };
  const clipboardTarget = document.activeElement;
  const clipboardEvents = ["cut", "copy", "paste"] as const;
  const resources: Array<NativeItem | Menu> = [];
  async function createItems(entries: ContextMenuItem[]) {
    const nativeItems: NativeItem[] = [];
    for (const item of entries) {
      const options = { text: item.label, enabled: item.enabled ?? true };
      const action = () => {
        selected = item.id;
        picked();
      };
      const accelerator = item.accelerator;
      let native: NativeItem;
      if (item.separator)
        native = await PredefinedMenuItem.new({ item: "Separator" });
      else if (item.submenu)
        native = await Submenu.new({
          ...options,
          items: await createItems(item.submenu),
        });
      else if (item.clipboardAction && options.enabled) {
        nativeClipboardActions.set(item.clipboardAction, item.id);
        native = await PredefinedMenuItem.new({
          item: nativeClipboardItems[item.clipboardAction],
          text: item.label,
        });
      } else if (item.checked !== undefined)
        native = await CheckMenuItem.new({
          ...options,
          accelerator,
          action,
          checked: item.checked,
        });
      else native = await MenuItem.new({ ...options, accelerator, action });
      resources.push(native);
      nativeItems.push(native);
    }
    return nativeItems;
  }
  try {
    // Keep each item alive for the lifetime of its action channel.
    const menu = await Menu.new({ items: await createItems(items) });
    resources.push(menu);
    for (const event of clipboardEvents)
      clipboardTarget?.addEventListener(event, onClipboard, true);
    // On macOS the IPC returns when AppKit finishes tracking the menu.
    await menu.popup(new LogicalPosition(at.x, at.y));
    // Menu actions arrive through a separate event-loop hop and can land after
    // the popup IPC resolves; give them a short window before releasing handles.
    if (selected === null)
      await Promise.race([
        pickedSignal,
        new Promise<void>((resolve) => setTimeout(resolve, 150)),
      ]);
  } finally {
    try {
      for (const resource of resources.reverse()) await resource.close();
    } finally {
      for (const event of clipboardEvents)
        clipboardTarget?.removeEventListener(event, onClipboard, true);
    }
  }
  return selected;
};

export function blockReleaseWebviewShortcuts(event: KeyboardEvent) {
  const key = event.key.toLowerCase();
  const mod = event.metaKey || event.ctrlKey;
  if (
    key === "f5" ||
    key === "f12" ||
    (mod &&
      (key === "r" ||
        ((event.altKey || event.shiftKey) && ["i", "j", "c"].includes(key))))
  ) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}
