import {
  ATTACHMENT_TOO_LARGE,
  type LyoHostBridge,
  MAX_ATTACHMENT_BYTES,
} from "@lyo/host-bridge/src/index";
import type { Node as ProseMirrorNode } from "prosemirror-model";
import { NodeSelection, Selection } from "prosemirror-state";
import type { EditorView, NodeView } from "prosemirror-view";
import { anchoredMenu, controlButton } from "./codeBlockView";
import { createIconElement } from "./Icon";

export type AttachmentActions = Pick<
  LyoHostBridge,
  | "putAttachment"
  | "getAttachmentMeta"
  | "openAttachment"
  | "downloadAttachment"
  | "revealAttachment"
> & {
  onDownload?: (sha256: string, name: string, path: string) => void;
  onError?: (error: unknown) => void;
};

export const emptyAttachmentAttrs = {
  id: "",
  name: "",
  mime: "application/octet-stream",
  size: 0,
};

const tints = new Map(
  [
    ["red", "pdf"],
    ["blue", "doc docx txt md rtf"],
    ["green", "xls xlsx csv"],
    ["orange", "ppt pptx key"],
    ["purple", "png jpg jpeg webp gif svg"],
    ["yellow", "zip tar gz 7z rar"],
  ].flatMap(([tint, formats]) =>
    (formats ?? "").split(" ").map((format) => [format, tint] as const),
  ),
);

function fileSize(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 ** 2) return `${Math.round(size / 1024)} KB`;
  if (size < 1024 ** 3) return `${(size / 1024 ** 2).toFixed(1)} MB`;
  return `${(size / 1024 ** 3).toFixed(1)} GB`;
}

function readFile(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === "function") return file.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(reader.result);
      else reject(new Error("无法读取文件"));
    };
    reader.onerror = reader.onabort = () => reject(new Error("无法读取文件"));
    reader.readAsArrayBuffer(file);
  });
}

export type FileAttachmentView = NodeView & {
  dom: HTMLElement;
  chooseFile(): void;
  upload(file: File): Promise<void>;
  refresh(): void;
};

export function fileAttachmentView(
  initial: ProseMirrorNode,
  view: EditorView,
  getPos: () => number | undefined,
  getActions: () => AttachmentActions | undefined,
  onDestroy: () => void,
): FileAttachmentView {
  const document = view.dom.ownerDocument;
  const dom = document.createElement("div");
  dom.className = "lyo-attachment";
  dom.dataset.type = "file-attachment";
  dom.contentEditable = "false";

  const input = document.createElement("input");
  input.type = "file";
  input.hidden = true;
  const badge = document.createElement("div");
  badge.className = "lyo-attachment__badge";
  badge.setAttribute("aria-hidden", "true");
  const details = document.createElement("div");
  details.className = "lyo-attachment__details";
  const filename = document.createElement("div");
  filename.className = "lyo-attachment__filename";
  const stem = document.createElement("span");
  stem.className = "lyo-attachment__stem";
  const ext = document.createElement("span");
  ext.className = "lyo-attachment__ext";
  filename.append(stem, ext);
  const info = document.createElement("span");
  info.className = "lyo-attachment__info";
  info.setAttribute("aria-live", "polite");
  details.append(filename, info);
  const controls = document.createElement("div");
  controls.className = "lyo-attachment__controls";
  const upload = controlButton(document, "上传");
  const open = controlButton(document, "打开");
  const download = controlButton(document, "下载");
  const more = controlButton(document, "");
  more.setAttribute("aria-label", "附件操作");
  more.append(createIconElement("more"));
  const removeMissing = controlButton(document, "删除");
  removeMissing.dataset.danger = "true";
  controls.append(upload, open, download, more, removeMissing);
  const progress = document.createElement("div");
  progress.className = "lyo-attachment__progress";
  progress.setAttribute("role", "progressbar");
  progress.setAttribute("aria-label", "正在保存");
  dom.append(input, badge, details, controls, progress);

  let node = initial;
  let pending: File | undefined;
  let destroyed = false;
  let availability = node.attrs.id ? "checking" : "empty";
  let checkId = 0;

  const menu = document.createElement("div");
  menu.className = "lyo-menu lyo-menu--compact lyo-attachment__menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "附件操作");
  const menuItem = (label: string) => {
    const button = controlButton(document, label);
    button.setAttribute("role", "menuitem");
    menu.append(button);
    return button;
  };
  const replace = menuItem("替换文件");
  const reveal = menuItem("在 Finder 中显示");
  const copy = menuItem("复制文件名");
  const divider = document.createElement("div");
  divider.className = "lyo-menu__separator";
  divider.setAttribute("role", "separator");
  menu.append(divider);
  const remove = menuItem("删除");
  remove.dataset.danger = "true";
  const closeMenu = anchoredMenu(more, menu, view.dom, () =>
    menu.querySelector("button:not([hidden])"),
  );

  function render() {
    const id = String(node.attrs.id);
    const name = pending?.name ?? String(node.attrs.name);
    const extensionAt = name.lastIndexOf(".");
    const hasExtension = extensionAt > 0 && extensionAt < name.length - 1;
    const extension = hasExtension ? name.slice(extensionAt + 1) : "";
    const label = extension.toUpperCase() || "文件";
    const canEdit = view.editable && Boolean(getActions());
    const empty = !id && !pending;
    const available = !pending && availability === "available";
    const missing = !pending && availability === "missing";
    dom.dataset.state = pending ? "uploading" : availability;
    dom.dataset.id = id;
    dom.dataset.name = String(node.attrs.name);
    dom.dataset.mime = String(node.attrs.mime);
    dom.dataset.size = String(node.attrs.size);
    badge.dataset.tint = tints.get(extension.toLowerCase()) ?? "gray";
    badge.textContent = empty ? "" : label;
    if (empty) badge.append(createIconElement("paperclip"));
    stem.textContent = empty
      ? dom.dataset.dragging
        ? "松开以上传"
        : "选择文件，或拖拽到这里"
      : hasExtension
        ? name.slice(0, extensionAt)
        : name || "附件";
    ext.textContent = hasExtension ? `.${extension}` : "";
    filename.title = name;
    info.textContent = pending
      ? "正在保存…"
      : missing
        ? "文件尚未同步到本机"
        : id
          ? `${fileSize(Number(node.attrs.size))} · ${label}`
          : "";
    info.hidden = empty;
    upload.hidden = !empty || !canEdit;
    open.hidden = download.hidden = more.hidden = !available;
    removeMissing.hidden = !missing || !canEdit;
    replace.hidden = remove.hidden = !canEdit;
    divider.hidden = !canEdit;
    progress.hidden = !pending;
  }

  async function refresh() {
    const id = String(node.attrs.id);
    const actions = getActions();
    const check = ++checkId;
    render();
    if (!id || !actions || destroyed) return;
    try {
      const meta = await actions.getAttachmentMeta(id);
      if (destroyed || check !== checkId) return;
      availability = meta ? "available" : "missing";
      if (!meta) closeMenu();
      render();
    } catch (error) {
      if (destroyed || check !== checkId) return;
      closeMenu();
      availability = "missing";
      render();
      actions.onError?.(error);
    }
  }

  function chooseFile() {
    if (!destroyed && view.editable && getActions() && !pending) input.click();
  }

  async function save(file: File) {
    const actions = getActions();
    if (!actions || !view.editable || pending || destroyed) return;
    if (file.size > MAX_ATTACHMENT_BYTES) {
      actions.onError?.(new Error(ATTACHMENT_TOO_LARGE));
      return;
    }
    const start = getPos();
    if (start === undefined) return;
    const original = view.state.doc.nodeAt(start);
    pending = file;
    closeMenu();
    render();
    try {
      const bytes = new Uint8Array(await readFile(file));
      if (destroyed) return;
      const meta = await actions.putAttachment(file.name, file.type, bytes);
      const position = destroyed ? undefined : getPos();
      if (
        position === undefined ||
        !view.editable ||
        view.state.doc.nodeAt(position) !== original
      )
        return;
      view.dispatch(
        view.state.tr.setNodeMarkup(position, undefined, {
          ...node.attrs,
          id: meta.sha256,
          name: meta.name,
          mime: meta.mime,
          size: meta.size,
        }),
      );
      availability = "available";
    } catch (error) {
      if (!destroyed) actions.onError?.(error);
    } finally {
      pending = undefined;
      if (!destroyed) render();
    }
  }

  function select() {
    const position = getPos();
    if (position === undefined) return;
    view.dispatch(
      view.state.tr.setSelection(
        NodeSelection.create(view.state.doc, position),
      ),
    );
    view.focus();
  }

  function deleteAttachment() {
    const position = getPos();
    if (position === undefined || !view.editable) return;
    const tr = view.state.tr.delete(position, position + node.nodeSize);
    if (!tr.doc.childCount)
      tr.insert(0, view.state.schema.nodes.paragraph.create());
    tr.setSelection(
      Selection.near(tr.doc.resolve(Math.min(position, tr.doc.content.size))),
    );
    view.dispatch(tr);
    view.focus();
  }

  async function run(
    action: (
      actions: AttachmentActions,
      id: string,
      name: string,
    ) => Promise<void>,
  ) {
    const actions = getActions();
    if (!actions || pending || availability !== "available") return;
    try {
      await action(actions, String(node.attrs.id), String(node.attrs.name));
    } catch (error) {
      actions.onError?.(error);
    }
  }

  input.addEventListener("change", () => {
    const file = input.files?.item(0);
    input.value = "";
    if (file) void save(file);
  });
  dom.addEventListener("click", (event) => {
    if (event.target instanceof Element && event.target.closest("button,input"))
      return;
    if (node.attrs.id || pending) select();
    else chooseFile();
  });
  const openFile = () =>
    void run((actions, id, name) => actions.openAttachment(id, name));
  dom.addEventListener("dblclick", (event) => {
    if (
      event.target instanceof Element &&
      !event.target.closest("button,input")
    )
      openFile();
  });
  upload.addEventListener("click", chooseFile);
  open.addEventListener("click", openFile);
  download.addEventListener("click", () => {
    void run(async (actions, id, name) => {
      const path = await actions.downloadAttachment(id, name);
      actions.onDownload?.(id, name, path);
    });
  });
  const menuAction = (button: HTMLButtonElement, action: () => void) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      closeMenu();
      more.focus();
      action();
    });
  };
  menuAction(replace, chooseFile);
  menuAction(
    reveal,
    () => void run((actions, id, name) => actions.revealAttachment(id, name)),
  );
  menuAction(
    copy,
    () =>
      void run(async (_actions, _id, name) => {
        const clipboard = document.defaultView?.navigator.clipboard;
        if (!clipboard) throw new Error("无法复制文件名");
        await clipboard.writeText(name);
      }),
  );
  menuAction(remove, deleteAttachment);
  removeMissing.addEventListener("click", deleteAttachment);

  const canDropHere = () =>
    !node.attrs.id && !pending && view.editable && getActions();
  for (const type of ["dragenter", "dragover"] as const) {
    dom.addEventListener(type, (event) => {
      if (!canDropHere() || !event.dataTransfer?.types.includes("Files"))
        return;
      event.preventDefault();
      if (!dom.dataset.dragging) {
        dom.dataset.dragging = "true";
        render();
      }
    });
  }
  dom.addEventListener("dragleave", (event) => {
    if (
      event.relatedTarget instanceof Node &&
      dom.contains(event.relatedTarget)
    )
      return;
    delete dom.dataset.dragging;
    render();
  });
  dom.addEventListener("drop", (event) => {
    delete dom.dataset.dragging;
    const files = event.dataTransfer?.files;
    // A batch dropped onto the card keeps the remaining files in the editor flow.
    if (!canDropHere() || files?.length !== 1) {
      render();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const file = files.item(0);
    if (file) void save(file);
    render();
  });

  render();
  // The editor mounts the DOM before the local metadata lookup completes.
  queueMicrotask(() => {
    if (!destroyed) void refresh();
  });
  return {
    dom,
    chooseFile,
    upload: save,
    refresh: () => void refresh(),
    update(next) {
      if (next.type !== node.type) return false;
      const changedBlob = next.attrs.id !== node.attrs.id;
      node = next;
      if (changedBlob) {
        closeMenu();
        availability = node.attrs.id ? "checking" : "empty";
        void refresh();
      } else render();
      return true;
    },
    selectNode: () => dom.classList.add("ProseMirror-selectednode"),
    deselectNode: () => dom.classList.remove("ProseMirror-selectednode"),
    stopEvent: (event) =>
      !["dragenter", "dragover", "dragleave", "drop", "paste"].includes(
        event.type,
      ) &&
      event.target instanceof Element &&
      Boolean(event.target.closest("button,input,.lyo-attachment__menu")),
    ignoreMutation: () => true,
    destroy() {
      destroyed = true;
      closeMenu();
      onDestroy();
    },
  };
}
