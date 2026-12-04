export type IconDef = string | { d: string; fill: true };

const stroke = {
  home: "M2.5 7l5.5-4.5L13.5 7v6h-4V9h-3v4h-4z",
  star: "M8 2.5l1.7 3.6 4 .5-2.9 2.8.7 4-3.5-1.9-3.5 1.9.7-4-2.9-2.8 4-.5z",
  convert: "M3 5h10 M10 2l3 3-3 3 M13 11H3 M6 8l-3 3 3 3",
  palette:
    "M8 2.5a5.5 5.5 0 1 0 0 11h1a1 1 0 0 0 .8-1.6 1.2 1.2 0 0 1 1-1.9h.8a2 2 0 0 0 2-2A5.5 5.5 0 0 0 8 2.5Z M5 7h.01 M7.5 5h.01 M10.5 6h.01",
  duplicate: "M5.5 5.5h7.5V13H5.5z M3 10V3h7 M9.25 7.5V11 M7.5 9.25H11",
  paperclip:
    "M6 8l3.5-3.5a1.5 1.5 0 0 1 2.1 2.1l-5 5a2.6 2.6 0 0 1-3.7-3.7l5-5",
  "open-external": "M9 3h4v4 M13 3L7 9 M7 4H3v9h9V9",
  download: "M8 2.5v8 M5 7.5l3 3 3-3 M3 12v1.5h10V12",
  replace: "M3 3h6v5H3z M7 10v3h6V8h-2 M11 3l2 2-2 2 M13 5h-2",
  eye: "M2 8s2.2-4.5 6-4.5S14 8 14 8s-2.2 4.5-6 4.5S2 8 2 8Z M8 6.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3",
  columns: "M3 3h10v10H3z M8 3v10",
  finder: "M3 3h10v10H3z M6 5v1 M10 5v1 M9 3L7 8h2v5 M5 9c1.5 1.4 4.5 1.4 6 0",
  "sidebar-left": "M3 3h10v10H3z M6 3v10",
  "sidebar-right": "M3 3h10v10H3z M10 3v10",
  search: "M7 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M10 10l3 3",
  plus: "M8 3v10 M3 8h10",
  more: "M4 8h.01 M8 8h.01 M12 8h.01",
  grip: "M5 4h.01 M5 8h.01 M5 12h.01 M9 4h.01 M9 8h.01 M9 12h.01",
  "chevron-right": "M6 3l5 5-5 5",
  "triangle-right": { d: "M3 2L14 8L3 14Z", fill: true },
  "chevron-down": "M3 6l5 5 5-5",
  "chevron-left": "M10 3L5 8l5 5",
  close: "M4 4l8 8 M12 4l-8 8",
  check: "M3 8l3 3 7-7",
  doc: "M4 2.5h5l3 3V13.5H4z M9 2.5v3h3",
  "page-plus": "M4 2.5h5l3 3V13.5H4z M9 2.5v3h3 M8 8v4 M6 10h4",
  history: "M3 8a5 5 0 1 0 1.5-3.5 M3 3v5h5 M8 5v3l2 1",
  transfer: "M3 5h8 M8 2l3 3-3 3 M13 11H5 M8 8l-3 3 3 3",
  import: "M8 2v8 M5 7l3 3 3-3 M3 12v2h10v-2",
  export: "M8 10V2 M5 5l3-3 3 3 M3 12v2h10v-2",
  outline: "M3 4h10 M6 8h7 M6 12h7 M3 8h.01 M3 12h.01",
  monitor: "M2.5 3h11v8h-11z M6 13h4 M8 11v2",
  sun: "M8 3V2 M8 14v-1 M3 8H2 M14 8h-1 M4.5 4.5l-.7-.7 M12.2 12.2l-.7-.7 M11.5 4.5l.7-.7 M3.8 12.2l.7-.7 M11 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  moon: "M12.5 10.5A5 5 0 0 1 5.5 3.5 5 5 0 1 0 12.5 10.5",
  width: "M3 5h10 M3 8h7 M3 11h10",
  trash: "M3 4h10 M6 4V2h4v2 M5 6v6 M8 6v6 M11 6v6 M4 13h8",
  pin: "M5 3h6 M6 3v4l-2 2h8l-2-2V3 M8 9v4",
  "pin-off": "M4 4l8 8 M5 3h6 M6 3v4l-2 2h8",
  edit: "M4 11l-.5 2.5L6 13l7-7-2-2z M10 4l2 2",
  smile:
    "M4 6h.01 M12 6h.01 M5 10c1.5 1.5 4.5 1.5 6 0 M8 2a6 6 0 1 0 0 12 6 6 0 0 0 0-12",
  move: "M8 2v12 M2 8h12 M8 2l-2 2 M8 2l2 2 M8 14l-2-2 M8 14l2-2 M2 8l2-2 M2 8l2 2 M14 8l-2-2 M14 8l-2 2",
  sync: "M13 5V2l-2 2a5 5 0 1 0 1 6 M3 11v3l2-2a5 5 0 1 0-1-6",
  server: "M3 3h10v4H3z M3 9h10v4H3z M5 5h.01 M5 11h.01",
  cloud: "M4 11h8a2 2 0 0 0 .3-4A4.5 4.5 0 0 0 4 6a2.5 2.5 0 0 0 0 5",
  shield: "M8 2l5 2v4c0 3-2 5-5 6-3-1-5-3-5-6V4z M5 8l2 2 4-4",
  camera: "M3 5h3l1-2h2l1 2h3v7H3z M8 7a2 2 0 1 0 0 4 2 2 0 0 0 0-4",
  laptop: "M3 3h10v7H3z M2 12h12",
  key: "M9 6a3 3 0 1 0-5.8 1H3v3h2V8h2.2A3 3 0 0 0 9 6 M9 6h4 M11 6v2",
  clock: "M8 3a5 5 0 1 0 0 10 5 5 0 0 0 0-10 M8 5v3l2 1",
  "check-circle": "M8 2a6 6 0 1 0 0 12 6 6 0 0 0 0-12 M5 8l2 2 4-4",
  alert: "M8 2l6 11H2z M8 6v3 M8 11h.01",
  info: "M8 2a6 6 0 1 0 0 12 6 6 0 0 0 0-12 M8 7v4 M8 5h.01",
  copy: "M5 5h7v8H5z M3 11V3h7",
  restore: "M3 8a5 5 0 1 0 2-4 M3 3v5h5",
  bold: "M5 3h3a2 2 0 0 1 0 4H5z M5 7h4a2.5 2.5 0 0 1 0 5H5z M5 3v9",
  italic: "M9 3H6 M10 13H7 M8 3l-2 10",
  underline: "M4 3v4a4 4 0 0 0 8 0V3 M3 13h10",
  strike: "M3 8h10 M11 5c-.5-2-4-2-5-.5-.5.9.5 1.5 2 2 M5 11c1 1.5 5 1.5 6-.5",
  code: "M6 4L3 8l3 4 M10 4l3 4-3 4",
  link: "M6 9l4-4a2.1 2.1 0 0 1 3 3l-2 2 M10 7l-4 4a2.1 2.1 0 0 1-3-3l2-2",
  "text-color": "M3 13l4-10h2l4 10 M4.5 10h5 M2 14h12",
  highlight: "M4 11l5-8 3 2-5 8z M3 13h10",
  text: "M4 3h8 M8 3v10 M5 13h6",
  "heading-1": "M2 3v10 M2 8h5 M7 3v10 M11 8l2-1.5V13",
  "heading-2":
    "M2 3v10 M2 8h5 M7 3v10 M10.5 8a1.8 1.8 0 0 1 3.5.5c0 1.5-2.5 2.5-3.5 4.5H14",
  "heading-3":
    "M2 3v10 M2 8h5 M7 3v10 M10.5 7h3.5l-2 2.5c2.8-.5 2.7 3.5.2 3.5-.8 0-1.4-.3-1.8-.8",
  "list-bullet": "M3 4h.01 M6 4h7 M3 8h.01 M6 8h7 M3 12h.01 M6 12h7",
  "list-ordered": "M3 4h1v3 M3 7h2 M3 9h2l-2 3h2 M6 4h7 M6 8h7 M6 12h7",
  task: "M3 4h10v9H3z M5 8l2 2 4-4",
  toggle: "M4 3l4 5-4 5 M8 8h5",
  quote: "M5 5H3v3h2v3H3 M11 5H9v3h2v3H9",
  callout: "M3 3h10v10H3z M5 6h6 M5 9h4",
  "code-block": "M5 4L2 8l3 4 M11 4l3 4-3 4",
  table: "M3 3h10v10H3z M3 7h10 M3 10h10 M7 3v10",
  diagram: "M3 4h4v4H3z M9 8h4v4H9z M7 6h2v4",
  math: "M4 3h8L5 13h7",
  divider: "M3 8h10",
  image: "M3 3h10v10H3z M5 6h.01 M4 11l3-3 2 2 1-1 3 3",
  attachment: "M6 8l3-3a2 2 0 0 1 3 3l-4 4a3 3 0 0 1-4-4l4-4",
  "row-above": "M3 3h10v4H3z M3 9h10 M8 10v4 M6 12h4",
  "row-below": "M3 3h10v4H3z M3 9h10 M8 10v4 M6 12h4",
  "col-left": "M3 3h4v10H3z M9 3v10 M11 7v4 M9 9h4",
  "col-right": "M3 3h4v10H3z M9 3v10 M11 7v4 M9 9h4",
  "row-delete": "M3 4h10 M3 8h10 M3 12h10 M6 6l4 4 M10 6l-4 4",
  "col-delete": "M4 3v10 M8 3v10 M12 3v10 M6 6l4 4 M10 6l-4 4",
  merge: "M3 4h10v8H3z M8 4v8 M6 8h4",
  split: "M3 4h10v8H3z M8 4v3 M8 9v3",
  "header-row": "M3 3h10v4H3z M3 8h10v5H3z M8 8v5",
  "header-col": "M3 3h4v10H3z M8 3h5v10H8z M8 8h5",
  paint: "M4 3h8v5H4z M6 8v5 M4 13h8",
  "paint-bucket":
    "M2.5 7.5 7 3l5 5-4 4a1.5 1.5 0 0 1-2 0z M5.5 2l2 2 M3 8h9 M13 9.5s-1.5 1.8-1.5 3a1.5 1.5 0 0 0 3 0c0-1.2-1.5-3-1.5-3z",
  "arrow-up": "M8 13V3 M4 7l4-4 4 4",
  "arrow-down": "M8 3v10 M4 9l4 4 4-4",
  wrap: "M3 4h8a2 2 0 0 1 0 4H8 M8 8l-2 2 2 2 M3 12h3",
} as const;

export const iconPaths = stroke;
export type IconName = keyof typeof iconPaths;

export function iconMarkup(name: IconName, size = 16): string {
  const definition = iconPaths[name] as unknown as IconDef;
  const path =
    typeof definition === "string"
      ? definition
      : (definition as { d: string }).d;
  const filled =
    typeof definition !== "string" && (definition as { fill: true }).fill;
  return `<svg class="lyo-icon" viewBox="0 0 16 16" width="${size}" height="${size}" fill="${filled ? "currentColor" : "none"}" stroke="${filled ? "none" : "currentColor"}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="${path}" /></svg>`;
}
