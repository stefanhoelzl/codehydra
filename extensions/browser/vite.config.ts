import { defineConfig, mergeConfig } from "vite";
import baseConfig from "../vite.config.ext";

/** Browser extension Vite config: a single CommonJS entry, no dependencies. */
export default mergeConfig(
  baseConfig,
  defineConfig({
    build: {
      lib: {
        entry: "src/extension.ts",
      },
      outDir: "dist",
    },
  })
);
