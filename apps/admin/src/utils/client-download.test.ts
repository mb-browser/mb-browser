import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DOWNLOAD_OPTIONS,
  detectDownloadPlatform,
  parseReleasesRepo,
  releaseAssetUrl,
  releasePageUrl
} from "./client-download";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../..");

describe("parseReleasesRepo", () => {
  it("accepts owner/name", () => {
    expect(parseReleasesRepo("mb-browser/mb-browser")).toBe("mb-browser/mb-browser");
    expect(parseReleasesRepo("  acme/app.desktop_1 ")).toBe("acme/app.desktop_1");
  });

  it("rejects empty or malformed values", () => {
    for (const raw of [undefined, null, "", "mb-browser", "a/b/c", "https://github.com/a/b", "-a/b", "a/..", "a /b"])
      expect(parseReleasesRepo(raw as string | undefined)).toBeNull();
  });
});

describe("release urls", () => {
  it("point at the latest release with a fixed file name", () => {
    expect(releaseAssetUrl("acme/app", "MB-Browser-macOS-arm64.dmg")).toBe(
      "https://github.com/acme/app/releases/latest/download/MB-Browser-macOS-arm64.dmg"
    );
    expect(releasePageUrl("acme/app")).toBe("https://github.com/acme/app/releases/latest");
  });
});

describe("detectDownloadPlatform", () => {
  it("prefers client hints", () => {
    expect(detectDownloadPlatform("", "macOS")).toBe("macos");
    expect(detectDownloadPlatform("", "Windows")).toBe("windows");
    expect(detectDownloadPlatform("", "Linux")).toBe("linux");
    expect(detectDownloadPlatform("Mozilla/5.0 (Linux; Android 14)", "Android")).toBeNull();
  });

  it("falls back to the user agent", () => {
    expect(detectDownloadPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("macos");
    expect(detectDownloadPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("windows");
    expect(detectDownloadPlatform("Mozilla/5.0 (X11; Linux x86_64)")).toBe("linux");
  });

  it("returns null for mobile and unknown systems", () => {
    expect(detectDownloadPlatform("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)")).toBeNull();
    expect(detectDownloadPlatform("Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile")).toBeNull();
    expect(detectDownloadPlatform("Mozilla/5.0 (X11; CrOS x86_64 14541.0.0)")).toBeNull();
    expect(detectDownloadPlatform("curl/8.0")).toBeNull();
  });
});

describe("release workflow", () => {
  it("uploads every fixed file name the login page links to", () => {
    const workflow = readFileSync(join(repoRoot, ".github/workflows/release.yml"), "utf8");
    for (const option of DOWNLOAD_OPTIONS) {
      for (const asset of option.assets)
        expect(workflow).toContain(`'${asset.fileName}'`);
    }
  });
});
