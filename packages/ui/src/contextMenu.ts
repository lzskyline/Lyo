import {
  chooseContextMenuAction,
  clipboardMenuItems,
  type LyoHostBridge,
} from "../../host-bridge/src";

export function textInputAt(target: Element) {
  const field = target.closest("input, textarea");
  if (field instanceof window.HTMLTextAreaElement) return field;
  if (
    field instanceof window.HTMLInputElement &&
    ["text", "search", "url", "tel", "password", "email"].includes(field.type)
  )
    return field;
  return null;
}

export async function showTextInputContextMenu(
  bridge: LyoHostBridge,
  field: HTMLInputElement | HTMLTextAreaElement,
  at: { x: number; y: number },
) {
  const start = field.selectionStart;
  const end = field.selectionEnd;
  const direction = field.selectionDirection;
  const selection = start !== end;
  const items = clipboardMenuItems.map((item) => ({
    ...item,
    enabled:
      !field.disabled &&
      (item.id === "selectAll" ||
        (item.id === "paste"
          ? !field.readOnly
          : selection && (item.id === "copy" || !field.readOnly))),
  }));
  field.focus({ preventScroll: true });
  const id = await chooseContextMenuAction(
    bridge.showContextMenu.bind(bridge),
    items,
    at,
    field,
  );
  if (
    !field.isConnected ||
    !items.some((item) => item.id === id && item.enabled)
  )
    return;
  field.focus();
  if (id === "selectAll") field.select();
  else if (id) {
    if (start !== null && end !== null)
      field.setSelectionRange(start, end, direction ?? undefined);
    document.execCommand?.(id);
  }
}
