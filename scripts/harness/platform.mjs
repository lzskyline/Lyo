export function commandLookupArgs(tool) {
  return [tool];
}

export function lookupCommand(platform) {
  return platform === "win32" ? "where" : "which";
}

export function defaultChromePath(platform) {
  return platform === "win32"
    ? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
    : platform === "darwin"
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      : "google-chrome";
}

export function shouldSkipRecovery(platform) {
  return !["darwin", "linux", "freebsd"].includes(platform);
}
