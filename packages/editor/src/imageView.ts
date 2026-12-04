import {
  ATTACHMENT_TOO_LARGE,
  MAX_ATTACHMENT_BYTES,
} from "@lyo/host-bridge/src/index";
import type { Node as ProseMirrorNode } from "prosemirror-model";
import type { EditorView, NodeView } from "prosemirror-view";
import { controlButton } from "./codeBlockView";
import { type AttachmentActions, readFile } from "./fileAttachmentView";
import { createIconElement } from "./Icon";

type CachedImage = {
  refs: number;
  ready: Promise<string | undefined>;
  url?: string;
};

const images = new Map<string, CachedImage>();

function retainImage(sha256: string, actions: AttachmentActions): CachedImage {
  const cached = images.get(sha256);
  if (cached) {
    cached.refs++;
    return cached;
  }
  const entry: CachedImage = {
    refs: 1,
    ready: Promise.all([
      actions.readAttachment(sha256),
      actions.getAttachmentMeta(sha256).catch(() => null),
    ])
      .then(([bytes, meta]) => {
        if (!entry.refs) return undefined;
        // Synced blobs can arrive with an octet-stream MIME. Raster images
        // are sniffed by the browser, while SVG needs its image media type.
        const header = new TextDecoder()
          .decode(bytes.subarray(0, 1024))
          .trimStart();
        const type = meta?.mime.startsWith("image/")
          ? meta.mime
          : header.startsWith("<") && /<svg[\s/>]/.test(header)
            ? "image/svg+xml"
            : "";
        entry.url = URL.createObjectURL(
          new Blob([new Uint8Array(bytes)], { type }),
        );
        return entry.url;
      })
      .catch((error) => {
        if (images.get(sha256) === entry) images.delete(sha256);
        throw error;
      }),
  };
  images.set(sha256, entry);
  return entry;
}

export type ImageView = NodeView & {
  dom: HTMLElement;
  chooseFile(): void;
  refresh(): void;
};

export function imageView(
  initial: ProseMirrorNode,
  view: EditorView,
  getPos: () => number | undefined,
  getActions: () => AttachmentActions | undefined,
  onDestroy: () => void,
): ImageView {
  const document = view.dom.ownerDocument;
  const dom = document.createElement("div");
  dom.className = "lyo-image";
  dom.dataset.type = "image";
  dom.contentEditable = "false";
  const placeholder = document.createElement("div");
  placeholder.className = "lyo-image__placeholder";
  placeholder.setAttribute("aria-live", "polite");
  const label = document.createElement("span");
  const address = document.createElement("span");
  const upload = controlButton(document, "上传本地图片");
  upload.classList.add("lyo-image__upload");
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/*";
  input.hidden = true;
  placeholder.append(createIconElement("image"), label, address, upload, input);
  dom.append(placeholder);

  let node = initial;
  let destroyed = false;
  let uploading = false;
  let img: HTMLImageElement | undefined;
  let sha256: string | undefined;
  let retained: CachedImage | undefined;
  let actions = getActions();

  function canUpload() {
    return (
      !destroyed &&
      !node.attrs.src &&
      !uploading &&
      view.editable &&
      Boolean(getActions())
    );
  }

  function showPlaceholder(state: string, message: string, src = "") {
    img?.remove();
    img = undefined;
    dom.dataset.state = state;
    label.textContent = message;
    address.textContent = src;
    address.hidden = !src;
    upload.hidden = !canUpload();
    placeholder.hidden = false;
  }

  function applyAttrs() {
    dom.dataset.align = node.attrs.align;
    if (!img) return;
    img.alt = node.attrs.alt ?? "";
    const width = node.attrs.width;
    if (Number.isSafeInteger(width) && width > 0) img.width = width;
    else img.removeAttribute("width");
  }

  function showImage(src: string) {
    const next = document.createElement("img");
    next.addEventListener("error", () => {
      if (img === next) showPlaceholder("error", "图片无法加载");
    });
    img = next;
    applyAttrs();
    next.src = src;
    dom.append(next);
    dom.dataset.state = "ready";
    placeholder.hidden = true;
  }

  function release() {
    if (!retained || !sha256) return;
    if (--retained.refs === 0) {
      if (images.get(sha256) === retained) images.delete(sha256);
      if (retained.url) URL.revokeObjectURL(retained.url);
    }
    retained = undefined;
  }

  function load() {
    release();
    applyAttrs();
    const src = String(node.attrs.src);
    sha256 = /^cas:(?:\/\/)?([a-f0-9]{64})$/i.exec(src)?.[1]?.toLowerCase();
    if (!src) {
      showPlaceholder("empty", "添加图片");
    } else if (/^data:image\//i.test(src)) {
      img?.remove();
      showImage(src);
    } else if (/^cas:/i.test(src)) {
      if (!sha256 || !actions) {
        showPlaceholder("error", "图片无法加载");
        return;
      }
      showPlaceholder("loading", "正在加载图片…");
      const entry = retainImage(sha256, actions);
      retained = entry;
      void entry.ready.then(
        (url) => {
          if (!destroyed && retained === entry && url) showImage(url);
        },
        () => {
          if (!destroyed && retained === entry)
            showPlaceholder("error", "图片无法加载");
        },
      );
    } else {
      showPlaceholder("external", "外部图片未加载", src);
    }
  }

  function chooseFile() {
    if (canUpload()) input.click();
  }

  async function save(file: File) {
    const adapter = getActions();
    if (!adapter || !canUpload()) return;
    if (!file.type.startsWith("image/") || file.size > MAX_ATTACHMENT_BYTES) {
      const message =
        file.size > MAX_ATTACHMENT_BYTES
          ? ATTACHMENT_TOO_LARGE
          : "请选择图片文件";
      adapter.onError?.(new Error(message));
      return;
    }
    const original = node;
    uploading = true;
    showPlaceholder("uploading", "正在保存图片…");
    try {
      const bytes = new Uint8Array(await readFile(file));
      if (destroyed || !view.editable) return;
      const meta = await adapter.putAttachment(file.name, file.type, bytes);
      const position = destroyed ? undefined : getPos();
      if (position === undefined || !view.editable || node !== original) return;
      view.dispatch(
        view.state.tr
          .setNodeAttribute(position, "src", `cas:${meta.sha256}`)
          .setNodeAttribute(position, "alt", file.name),
      );
    } catch (error) {
      if (!destroyed) adapter.onError?.(error);
    } finally {
      uploading = false;
      if (!destroyed && !node.attrs.src) showPlaceholder("empty", "添加图片");
    }
  }

  upload.addEventListener("click", chooseFile);
  input.addEventListener("change", () => {
    const file = input.files?.item(0);
    input.value = "";
    if (file) void save(file);
  });
  dom.addEventListener("dragover", (event) => {
    if (canUpload() && event.dataTransfer?.types.includes("Files"))
      event.preventDefault();
  });
  dom.addEventListener("drop", (event) => {
    const files = event.dataTransfer?.files;
    if (!canUpload() || files?.length !== 1) return;
    event.preventDefault();
    event.stopPropagation();
    const file = files.item(0);
    if (file) void save(file);
  });

  load();
  return {
    dom,
    chooseFile,
    refresh() {
      const next = getActions();
      const changed = actions !== next;
      actions = next;
      if (
        changed &&
        dom.dataset.state === "error" &&
        /^cas:/i.test(node.attrs.src)
      )
        load();
      upload.hidden = !canUpload();
    },
    update(next) {
      if (next.type !== node.type) return false;
      const srcChanged = next.attrs.src !== node.attrs.src;
      node = next;
      if (srcChanged) load();
      else applyAttrs();
      return true;
    },
    selectNode: () => dom.classList.add("ProseMirror-selectednode"),
    deselectNode: () => dom.classList.remove("ProseMirror-selectednode"),
    stopEvent: (event) =>
      !["dragover", "drop", "paste"].includes(event.type) &&
      event.target instanceof Node &&
      (upload.contains(event.target) || input.contains(event.target)),
    ignoreMutation: () => true,
    destroy() {
      destroyed = true;
      release();
      onDestroy();
    },
  };
}
