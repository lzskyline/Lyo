import type { SemanticColor } from "../../doc-schema/src/generated/schema";

export const semanticColorLabels: Record<SemanticColor, string> = {
  default: "默认",
  gray: "灰色",
  red: "红色",
  orange: "橙色",
  yellow: "黄色",
  green: "绿色",
  blue: "蓝色",
  purple: "紫色",
};

export const semanticColors = Object.keys(
  semanticColorLabels,
) as SemanticColor[];
