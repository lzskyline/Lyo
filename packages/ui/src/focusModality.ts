const navigationKeys = new Set([
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

export function installFocusModality(doc: Document = document): () => void {
  const { dataset } = doc.documentElement;
  const pointer = () => {
    dataset.focusModality = "pointer";
  };
  const keyboard = (event: KeyboardEvent) => {
    if (!event.metaKey && !event.ctrlKey && navigationKeys.has(event.key)) {
      dataset.focusModality = "keyboard";
    }
  };

  pointer();
  doc.addEventListener("pointerdown", pointer, true);
  doc.addEventListener("keydown", keyboard, true);
  return () => {
    doc.removeEventListener("pointerdown", pointer, true);
    doc.removeEventListener("keydown", keyboard, true);
    delete dataset.focusModality;
  };
}
