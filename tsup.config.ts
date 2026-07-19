import { readFileSync } from "node:fs";
import { defineConfig } from "tsup";

// $lib_version comes from package.json at build time — a hardcoded copy in
// src once drifted from the released version (event-contract.md §6).
const { version } = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
) as { version: string };

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm", "cjs", "iife"],
  globalName: "somar",
  dts: true,
  clean: true,
  define: { __SOMAR_VERSION__: JSON.stringify(version) },
});
