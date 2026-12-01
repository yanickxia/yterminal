import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

import { openUrl as pluginOpenUrl } from "@tauri-apps/plugin-opener";
import { invoke } from "@tauri-apps/api/core";
import { openPath, openUrl } from "./opener";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("openUrl", () => {
  it("forwards the uri to @tauri-apps/plugin-opener openUrl", async () => {
    await openUrl("https://example.com/path?q=1");
    expect(pluginOpenUrl).toHaveBeenCalledTimes(1);
    expect(pluginOpenUrl).toHaveBeenCalledWith("https://example.com/path?q=1");
  });

  it("propagates plugin rejection so callers can log it", async () => {
    (pluginOpenUrl as any).mockRejectedValueOnce(new Error("scope denied"));
    await expect(openUrl("file:///etc/passwd")).rejects.toThrow("scope denied");
  });
});

describe("openPath", () => {
  it("goes through the validating backend command, not the plugin", async () => {
    await openPath("/tmp/report.pdf");
    expect(invoke).toHaveBeenCalledWith("open_local_path", { path: "/tmp/report.pdf" });
  });
});
