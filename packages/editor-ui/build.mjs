// Builds the UI into dist/ui/: app.js (src/main.ts and the TS client,
// bundled by esbuild, no runtime dependency), index.html and app.css. The
// Worker serves dist/ as its static assets (worker/wrangler.jsonc), under
// /ui/ on its editor host.

import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const root = dirname(fileURLToPath(import.meta.url));
const out = join(root, "dist", "ui");

rmSync(join(root, "dist"), { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: [join(root, "src", "main.ts")],
  outfile: join(out, "app.js"),
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: true,
  sourcemap: true,
  legalComments: "none",
  logLevel: "warning",
});

for (const file of ["index.html", "app.css"]) {
  cpSync(join(root, "static", file), join(out, file));
}
console.log(`editor UI built in ${out}`);

// Include the local stakeholder demos only when their launcher requests them.
if (process.env.FOLLIA_BRIEFING === "1") {
  const source = join(root, "../../examples/briefing");
  const target = join(out, "briefing");
  mkdirSync(target, { recursive: true });
  await build({
    entryPoints: [join(source, "briefing.js")],
    outfile: join(target, "briefing.js"),
    bundle: true,
    format: "esm",
    target: "es2022",
  });
  for (const file of ["budget.html", "pricing.html", "briefing.css"]) {
    cpSync(join(source, file), join(target, file));
  }
}
