import assert from "node:assert/strict";
import test from "node:test";
import { attachmentAssetUrl, setDesktopWebBaseUrl } from "../src/apiClient";

test("attachmentAssetUrl routes desktop thumbnails through loopback web server when available", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  try {
    // Web mode: always relative `/api/attachments/:id`.
    (globalThis as { window?: unknown }).window = {};
    setDesktopWebBaseUrl("http://127.0.0.1:8787/");
    assert.equal(
      attachmentAssetUrl("/tmp/photo.png", "att-1", true),
      "/api/attachments/att-1?w=480",
    );
    assert.equal(
      attachmentAssetUrl("/tmp/photo.png", "att-1", false),
      "/api/attachments/att-1",
    );

    // Desktop Tauri mode with loopback web_base_url: thumbnail uses resized HTTP route.
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        convertFileSrc: (filePath: string) => `asset://localhost${filePath}`,
      },
    };
    setDesktopWebBaseUrl("http://127.0.0.1:8787/");
    assert.equal(
      attachmentAssetUrl("/tmp/photo.png", "att-1", true),
      "http://127.0.0.1:8787/api/attachments/att-1?w=480",
    );
    // Full-size desktop lightbox continues to use local asset protocol directly.
    assert.equal(
      attachmentAssetUrl("/tmp/photo.png", "att-1", false),
      "asset://localhost/tmp/photo.png",
    );

    // Desktop Tauri mode without web_base_url falls back to asset protocol without throwing.
    setDesktopWebBaseUrl(null);
    assert.equal(
      attachmentAssetUrl("/tmp/photo.png", "att-1", true),
      "asset://localhost/tmp/photo.png",
    );
  } finally {
    setDesktopWebBaseUrl(null);
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});
