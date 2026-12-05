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
  const toolbar = document.createElement("div");
  toolbar.className = "lyo-image__toolbar";
  toolbar.hidden = true;
  toolbar.setAttribute("role", "toolbar");
  toolbar.setAttribute("aria-label", "图片排版");
  const widthGroup = document.createElement("span");
  widthGroup.className = "lyo-image__widths";
  const alignGroup = document.createElement("span");
  alignGroup.className = "lyo-image__aligns";
  const captionInput = document.createElement("input");
  captionInput.className = "lyo-image__caption-input";
  captionInput.type = "text";
  captionInput.placeholder = "添加图注";
  captionInput.setAttribute("aria-label", "图片图注");
  toolbar.append(widthGroup, alignGroup, captionInput);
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
  const caption = document.createElement("figcaption");
  caption.className = "lyo-image__caption";
  let sha256: string | undefined;
  let retained: CachedImage | undefined;
  let actions = getActions();

  function updateNode(attrs: Record<string, unknown>) {
    const position = getPos();
    if (position === undefined || !view.editable) return;
    const latest = view.state.doc.nodeAt(position);
    if (!latest || latest.type !== node.type) return;
    view.dispatch(
      view.state.tr.setNodeMarkup(position, undefined, {
        ...latest.attrs,
        ...attrs,
      }),
    );
  }

  function addButton(label: string, group: HTMLElement, action: () => void) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", action);
    group.append(button);
    return button;
  }

  for (const width of [25, 50, 75, 100]) {
    const button = addButton(`${width}%`, widthGroup, () =>
      updateNode({ widthPercent: width }),
    );
    button.dataset.widthPercent = String(width);
  }
  for (const [align, label] of [
    ["left", "左对齐"],
    ["center", "居中"],
    ["right", "右对齐"],
  ] as const) {
    const button = addButton(label, alignGroup, () => updateNode({ align }));
    button.dataset.align = align;
  }
  captionInput.addEventListener("change", () => {
    updateNode({ caption: captionInput.value.trim() || null });
  });
  dom.append(toolbar);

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
    dom.dataset.align = ["left", "center", "right"].includes(node.attrs.align)
      ? node.attrs.align
      : "center";
    const percent = Number(node.attrs.widthPercent);
    if (Number.isInteger(percent) && percent >= 1 && percent <= 100) {
      dom.dataset.widthPercent = String(percent);
    } else {
      delete dom.dataset.widthPercent;
    }
    captionInput.value = node.attrs.caption ?? "";
    caption.hidden = !node.attrs.caption;
    caption.textContent = node.attrs.caption ?? "";
    for (const button of widthGroup.querySelectorAll("button"))
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.widthPercent === dom.dataset.widthPercent),
      );
    for (const button of alignGroup.querySelectorAll("button"))
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.align === dom.dataset.align),
      );
    if (!img) return;
    img.alt = node.attrs.alt ?? "";
    const width = node.attrs.width;
    if (Number.isSafeInteger(width) && width > 0) img.width = width;
    else img.removeAttribute("width");
    if (Number.isInteger(percent) && percent >= 1 && percent <= 100)
      img.style.inlineSize = `${percent}%`;
    else img.style.removeProperty("inline-size");
    if (!dom.contains(caption)) dom.append(caption);
  }

  function showImage(src: string) {
    const next = document.createElement("img");
    next.addEventListener("error", () => {
      if (img === next) showPlaceholder("error", "图片无法加载");
    });
    img = next;
    applyAttrs();
    next.src = src;
    dom.append(next, caption);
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
    selectNode: () => {
      dom.classList.add("ProseMirror-selectednode");
      toolbar.hidden = false;
    },
    deselectNode: () => {
      dom.classList.remove("ProseMirror-selectednode");
      toolbar.hidden = true;
    },
    stopEvent: (event) =>
      !["dragover", "drop", "paste"].includes(event.type) &&
      event.target instanceof Node &&
      (upload.contains(event.target) ||
        input.contains(event.target) ||
        toolbar.contains(event.target)),
    ignoreMutation: () => true,
    destroy() {
      destroyed = true;
      release();
      onDestroy();
    },
  };
}
