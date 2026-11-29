import { build } from "esbuild";
await build({
  entryPoints: ["index.ts"],
  outfile: "dist/index.js",
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  external: ["openclaw", "openclaw/*"],
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
  metafile: true,
  legalComments: "eof",
}).then(async (result) => {
  const { writeFile } = await import("node:fs/promises");
  await writeFile("dist/build-meta.json", JSON.stringify(result.metafile, null, 2));
});
