export type Platform = "macos" | "windows" | "linux" | "unknown";

type NavigatorShape = {
  userAgentData?: { platform?: string } | undefined;
  platform?: string;
  userAgent?: string;
};

function classify(value: string | undefined): Platform | undefined {
  const text = value?.toLowerCase() ?? "";
  if (text.includes("mac")) return "macos";
  if (text.includes("win")) return "windows";
  if (text.includes("linux")) return "linux";
  return undefined;
}

export function detectPlatform(nav: NavigatorShape | undefined): Platform {
  return (
    classify(nav?.userAgentData?.platform) ??
    classify(nav?.platform) ??
    classify(nav?.userAgent) ??
    "unknown"
  );
}

export const isMacPlatform = (platform: Platform) => platform === "macos";
export const isWindowsPlatform = (platform: Platform) => platform === "windows";
export const shortcutLabel = (
  platform: Platform,
  key: string,
  compactMac = false,
) =>
  isMacPlatform(platform) && compactMac
    ? `⌘${key}`
    : `${isMacPlatform(platform) ? "⌘" : "Ctrl"} ${key}`;
