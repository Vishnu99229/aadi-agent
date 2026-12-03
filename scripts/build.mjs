#!/usr/bin/env node
// npm run build: compiles src/ to dist/ (one .js per .ts, ESM, no bundling), so Aadi
// starts with `node dist/index.js` and needs no tsx at runtime.
//
// esbuild, not tsc: TypeScript 7 ships native compilers for no Android target, so tsc
// cannot run on the phone. esbuild only strips types (as tsx did); type checking stays
// in CI (npx tsc --noEmit). prompts/ and docs/ are not copied: the code resolves them
// from the release folder, one level above dist/.
import { build } from "esbuild";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const src = join(root, "src");
const out = join(root, "dist");

function collect(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collect(path));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      files.push(path);
    }
  }
  return files;
}

const started = Date.now();
const entryPoints = collect(src);
rmSync(out, { recursive: true, force: true });
await build({
  entryPoints,
  outdir: out,
  outbase: src,
  platform: "node",
  format: "esm",
  target: "node20",
  bundle: false,
  sourcemap: false,
  logLevel: "warning",
  tsconfig: join(root, "tsconfig.json"),
});
if (!existsSync(join(out, "index.js"))) {
  console.error("Build failed: dist/index.js was not produced.");
  process.exit(1);
}
console.log(`Built ${entryPoints.length} files into dist/ in ${Date.now() - started} ms.`);
