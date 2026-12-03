import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const digest = (bytes) => createHash("sha256").update(bytes).digest("base64");

// Only emitted, content-addressed resources: never public uploads, API data,
// source maps, compression sidecars, or arbitrary runtime fetches.
export function isShellAsset(path) {
  return /^assets\/[^/]+-[\w-]{8,}\.(?:js|css|woff2?|ttf|otf|png|svg|webp|avif|ico)$/.test(path);
}

const FONT_EXT_RE = /-[\w-]{8,}\.(woff2|woff|ttf)$/;

// Every browser that supports Service Workers supports woff2 (and woff), so
// precaching legacy .woff/.ttf copies alongside an emitted .woff2 (or .ttf
// alongside .woff) wastes ~870 KB and dozens of requests on every cold install.
export function selectPrecacheAssets(paths) {
  const candidates = paths.filter(isShellAsset);
  const woff2Stems = new Set();
  const woffStems = new Set();
  for (const path of candidates) {
    const match = path.match(FONT_EXT_RE);
    if (!match) continue;
    const stem = path.slice(0, path.length - match[0].length);
    if (match[1] === "woff2") woff2Stems.add(stem);
    else if (match[1] === "woff") woffStems.add(stem);
  }
  return candidates
    .filter((path) => {
      const match = path.match(FONT_EXT_RE);
      if (!match) return true;
      const stem = path.slice(0, path.length - match[0].length);
      if (match[1] === "woff") return !woff2Stems.has(stem);
      if (match[1] === "ttf") return !woff2Stems.has(stem) && !woffStems.has(stem);
      return true;
    })
    .sort();
}

export function appShellPlugin() {
  let directory;
  return {
    name: "lantor-app-shell",
    apply: "build",
    enforce: "post",
    configResolved(config) { directory = resolve(config.root, config.build.outDir); },
    async writeBundle(_options, bundle) {
      const worker = await readFile(new URL("./app-shell-worker.js", import.meta.url), "utf8");
      const htmlPath = resolve(directory, "index.html");
      const originalHtml = await readFile(htmlPath, "utf8");
      const entries = await Promise.all(selectPrecacheAssets(Object.keys(bundle)).map(async (path) => ({
        url: `/${path}`, integrity: `sha256-${digest(await readFile(resolve(directory, path)))}`,
      })));
      const version = createHash("sha256").update(originalHtml).update(worker).update(JSON.stringify(entries)).digest("hex").slice(0, 20);
      const html = originalHtml.replace("</head>", `    <meta name="lantor-shell-version" content="${version}" />\n  </head>`);
      entries.unshift({ url: "/index.html", integrity: `sha256-${digest(html)}` });
      await writeFile(htmlPath, html);
      await writeFile(resolve(directory, "sw.js"), worker.replace("self.__LANTOR_APP_SHELL__", JSON.stringify({ version, entries })));
    },
  };
}
