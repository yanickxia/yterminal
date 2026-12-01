import { invoke } from "@tauri-apps/api/core";
import { openUrl as pluginOpenUrl } from "@tauri-apps/plugin-opener";
import { isWeb } from "./platform";

export async function openUrl(uri: string): Promise<void> {
  if (isWeb) {
    const url = new URL(uri);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("Only HTTP(S) links are supported");
    }
    window.open(url.href, "_blank", "noopener,noreferrer");
    return;
  }
  await pluginOpenUrl(uri);
}

/**
 * Hand a local file to the OS default application. Goes through a Rust command
 * rather than the opener plugin's open-path permission: a path scraped from
 * terminal output is untrusted, and the backend refuses anything executable.
 */
export async function openPath(path: string): Promise<void> {
  await invoke("open_local_path", { path });
}

/**
 * Delegated click handler for rendered Markdown. Following an anchor would
 * navigate the app's own WebView away from the UI, so web links go to the
 * system browser and every other href is ignored.
 */
export function openRenderedLink(event: {
  target: EventTarget | null;
  preventDefault(): void;
}): void {
  const target = event.target as Element | null;
  const anchor = target?.closest?.("a[href]");
  if (!anchor) return;
  event.preventDefault();
  const href = anchor.getAttribute("href") ?? "";
  if (/^https?:\/\//i.test(href)) {
    void openUrl(href).catch((err) => console.warn("openUrl failed", href, err));
  }
}
