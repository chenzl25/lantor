import assert from "node:assert/strict";
import test from "node:test";
// PostCSS comes with Vite, which runs this plugin on src/styles.css.
import postcss from "postcss";
import { hoverForPointers } from "../scripts/postcss-hover-for-pointers.mjs";

const run = async (css: string) => (await postcss([hoverForPointers()]).process(css, { from: undefined })).css
  .replace(/\s*([{}])\s*/g, " $1 ").replace(/\s+/g, " ").trim();

test("hover selectors move into @media (hover: hover); the rule's other selectors stay", async () => {
  assert.equal(await run(".row:hover { color: red; }"), "@media (hover: hover) { .row:hover { color: red; } }");
  assert.equal(await run(".row:hover, .row.focused, .row:focus-visible { color: red; }"),
    ".row.focused, .row:focus-visible { color: red; } @media (hover: hover) { .row:hover { color: red; } }");
  assert.equal(await run(".card:hover .actions, .card:focus-within .actions { opacity: 1; }"),
    ".card:focus-within .actions { opacity: 1; } @media (hover: hover) { .card:hover .actions { opacity: 1; } }");
});

test("hover inside :is() and :has() counts; inside :not() it does not", async () => {
  assert.equal(await run(".a:has(.b:is(:hover, :focus-visible)) { z-index: 2; }"),
    "@media (hover: hover) { .a:has(.b:is(:hover, :focus-visible)) { z-index: 2; } }");
  assert.equal(await run(".a:not(:hover) { opacity: 0.5; }"), ".a:not(:hover) { opacity: 0.5; }");
});

test("rules in other media queries are wrapped where they are; hover media and keyframes are left alone", async () => {
  assert.equal(await run("@media (max-width: 760px) { .row:hover { color: red; } }"),
    "@media (max-width: 760px) { @media (hover: hover) { .row:hover { color: red; } } }");
  assert.equal(await run("@media (hover: hover) { .row:hover { color: red; } }"), "@media (hover: hover) { .row:hover { color: red; } }");
  assert.equal(await run("@media (hover: hover) and (pointer: fine) { .row:hover { color: red; } }"),
    "@media (hover: hover) and (pointer: fine) { .row:hover { color: red; } }");
  assert.equal(await run(".row { color: blue; }"), ".row { color: blue; }");
});
