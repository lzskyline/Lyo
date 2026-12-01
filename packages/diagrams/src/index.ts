export async function renderDiagram(
  engine: "mermaid" | "plantuml",
  source: string,
): Promise<string> {
  if (engine === "mermaid") {
    await import("mermaid");
  }
  if (engine === "plantuml") {
    await import("@plantuml/core");
  }
  return source;
}
