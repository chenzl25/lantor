// Hover styles belong to pointers that can hover. A touch screen applies
// `:hover` on tap and keeps it until something else is tapped, so a tapped
// row or button stayed highlighted after the finger lifted, and nothing
// marked the press itself. This PostCSS plugin moves every `:hover` selector
// into `@media (hover: hover)`, so mice and trackpads keep their hover styles
// and touch screens get none; touch feedback is the pressed (`:active`) state
// in src/styles.css instead.
//
// A rule's other selectors (`:focus-visible`, `.focused`, ...) stay where they
// are. Rules already inside `@media (hover: hover)` are left alone, and so is
// a `:hover` that only appears inside `:not(...)`, whose meaning would flip.
const HOVER_MEDIA = "(hover: hover)";

function hoverOutsideNot(selector) {
  let rest = selector;
  // Drop :not(...) groups, including nested parentheses, before looking.
  for (let start = rest.indexOf(":not("); start !== -1; start = rest.indexOf(":not(")) {
    let depth = 0, end = start + 4;
    for (; end < rest.length; end += 1) {
      if (rest[end] === "(") depth += 1;
      else if (rest[end] === ")" && --depth === 0) break;
    }
    rest = rest.slice(0, start) + rest.slice(end + 1);
  }
  return rest.includes(":hover");
}

function insideHoverMedia(node) {
  for (let parent = node.parent; parent && parent.type !== "root"; parent = parent.parent) {
    if (parent.type === "atrule" && parent.name === "media" && /\(\s*hover\s*:\s*hover\s*\)/.test(parent.params)) return true;
    if (parent.type === "atrule" && /keyframes$/.test(parent.name)) return true;
  }
  return false;
}

export function hoverForPointers() {
  return {
    postcssPlugin: "lantor-hover-for-pointers",
    Once(root, { AtRule }) {
      const rules = [];
      root.walkRules((rule) => {
        if (rule.selector.includes(":hover") && !insideHoverMedia(rule)) rules.push(rule);
      });
      for (const rule of rules) {
        const hover = rule.selectors.filter(hoverOutsideNot);
        if (!hover.length) continue;
        const rest = rule.selectors.filter((selector) => !hoverOutsideNot(selector));
        const media = new AtRule({ name: "media", params: HOVER_MEDIA });
        if (rest.length) {
          media.append(rule.clone({ selectors: hover }));
          rule.selectors = rest;
          rule.after(media);
        } else {
          rule.before(media);
          media.append(rule);
        }
      }
    },
  };
}
hoverForPointers.postcss = true;
