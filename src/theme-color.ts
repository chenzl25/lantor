export type ResolvedTheme = "light" | "dark";
export type TopBarSurface = "home" | "content";

export const THEME_COLORS: Record<ResolvedTheme, Record<TopBarSurface, string>> = {
  light: {
    home: "#f3f5f8",
    content: "#f7f8fa",
  },
  dark: {
    home: "#242b35",
    content: "#303844",
  },
};

export function resolveThemeColor(theme: ResolvedTheme, surface: TopBarSurface = "home"): string {
  return THEME_COLORS[theme][surface];
}

/**
 * Replaces any static/media-scoped theme-color tags with a single authoritative
 * meta tag matching the active theme and top surface, and mirrors it onto the
 * root element so iOS Safari / standalone PWAs paint a seamless solid status
 * bar without gray haze or color-mismatch bleeding.
 */
export function syncDocumentThemeColor(doc: Document, color: string): void {
  const existing = Array.from(doc.head.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
  let primary = existing.find((meta) => !meta.hasAttribute("media")) ?? null;
  for (const meta of existing) {
    if (meta !== primary) meta.remove();
  }
  if (!primary) {
    primary = doc.createElement("meta");
    primary.name = "theme-color";
    doc.head.appendChild(primary);
  }
  if (primary.content !== color) {
    primary.content = color;
  }
  if (doc.documentElement.style.backgroundColor !== color) {
    doc.documentElement.style.backgroundColor = color;
  }
}
