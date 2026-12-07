export type Platform = "macos" | "windows" | "android" | "linux" | "unknown";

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
  if (
    [nav?.userAgentData?.platform, nav?.userAgent, nav?.platform].some(
      (value) => value?.toLowerCase().includes("android"),
    )
  )
    return "android";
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

export const isAndroidPlatform = (platform: Platform) => platform === "android";
export const isMobilePlatform = isAndroidPlatform;

export function defaultDeviceName(
  platform: Platform,
): "Mac" | "Windows" | "Android" | "Linux" {
  return (
    {
      macos: "Mac",
      windows: "Windows",
      android: "Android",
      linux: "Linux",
      unknown: "Mac",
    } as const
  )[platform];
}

export async function registerWorkspaceCloseGuard(
  android: boolean,
  flush: () => Promise<void>,
  page: Document,
  host: Window,
  currentWindow: () => {
    onCloseRequested(
      listener: (event: { preventDefault(): void }) => Promise<void>,
    ): Promise<() => void>;
    destroy(): Promise<void>;
  },
) {
  const onFailure = () => host.dispatchEvent(new Event("blur"));
  if (!android) {
    try {
      const desktop = currentWindow();
      return await desktop.onCloseRequested(async (event) => {
        event.preventDefault();
        try {
          await flush();
          await desktop.destroy();
        } catch {
          onFailure();
        }
      });
    } catch {
      // Fall back to the page lifecycle if the native close hook is unavailable.
    }
  }
  const save = () => {
    void flush().catch(onFailure);
  };
  const onVisibility = () => {
    if (page.visibilityState === "hidden") save();
  };
  page.addEventListener("visibilitychange", onVisibility);
  host.addEventListener("pagehide", save);
  return () => {
    page.removeEventListener("visibilitychange", onVisibility);
    host.removeEventListener("pagehide", save);
  };
}
