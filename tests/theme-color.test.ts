import assert from "node:assert/strict";
import test from "node:test";
import { resolveThemeColor, syncDocumentThemeColor, THEME_COLORS } from "../src/theme-color";

class FakeMeta {
  name = "theme-color";
  content: string;
  private attrs = new Map<string, string>();
  removed = false;

  constructor(content: string, media?: string) {
    this.content = content;
    if (media) this.attrs.set("media", media);
  }

  hasAttribute(name: string) {
    return this.attrs.has(name);
  }

  remove() {
    this.removed = true;
  }
}

function createFakeDocument(initialMetas: FakeMeta[]) {
  let metas = [...initialMetas];
  const doc = {
    head: {
      querySelectorAll() {
        return metas.filter((m) => !m.removed);
      },
      appendChild(meta: FakeMeta) {
        metas.push(meta);
        return meta;
      },
    },
    documentElement: {
      style: { backgroundColor: "" },
    },
    createElement() {
      return new FakeMeta("");
    },
    activeMetas() {
      return metas.filter((m) => !m.removed);
    },
  };
  return doc;
}

test("resolveThemeColor matches solid light and dark mobile surfaces", () => {
  assert.equal(resolveThemeColor("light", "home"), THEME_COLORS.light.home);
  assert.equal(resolveThemeColor("light", "content"), THEME_COLORS.light.content);
  assert.equal(resolveThemeColor("dark", "home"), THEME_COLORS.dark.home);
  assert.equal(resolveThemeColor("dark", "content"), THEME_COLORS.dark.content);
  for (const surfaceColors of Object.values(THEME_COLORS)) {
    for (const hex of Object.values(surfaceColors)) {
      assert.match(hex, /^#[0-9a-f]{6}$/i, "theme colors must be opaque 6-digit hex");
    }
  }
});

test("syncDocumentThemeColor replaces media-scoped tags with one live tag and mirrors root bg", () => {
  const doc = createFakeDocument([
    new FakeMeta("#f3f5f8", "(prefers-color-scheme: light)"),
    new FakeMeta("#242b35", "(prefers-color-scheme: dark)"),
  ]);

  syncDocumentThemeColor(doc as unknown as Document, "#f3f5f8");
  assert.equal(doc.activeMetas().length, 1);
  assert.equal(doc.activeMetas()[0].content, "#f3f5f8");
  assert.equal(doc.activeMetas()[0].hasAttribute("media"), false);
  assert.equal(doc.documentElement.style.backgroundColor, "#f3f5f8");

  syncDocumentThemeColor(doc as unknown as Document, "#303844");
  assert.equal(doc.activeMetas().length, 1);
  assert.equal(doc.activeMetas()[0].content, "#303844");
  assert.equal(doc.documentElement.style.backgroundColor, "#303844");
});
