import { build } from "esbuild";

const common = {
  bundle: true,
  platform: "node",
  target: "node18",
  format: "esm",
  sourcemap: false,
  minify: false,
};

await Promise.all([
  build({
    ...common,
    entryPoints: ["src/hook.ts"],
    outfile: "dist/hook.mjs",
  }),
  build({
    ...common,
    entryPoints: ["src/mcp.ts"],
    outfile: "dist/mcp.mjs",
    banner: {
      js: 'import { createRequire as __agyCreateRequire } from "node:module"; const require = __agyCreateRequire(import.meta.url);',
    },
  }),
  build({
    ...common,
    entryPoints: ["src/statusline.ts"],
    outfile: "dist/statusline.mjs",
  }),
  build({
    ...common,
    entryPoints: ["src/lib.ts"],
    outfile: "dist/lib.mjs",
  }),
]);

console.log("Built dist/{hook,mcp,statusline,lib}.mjs");
