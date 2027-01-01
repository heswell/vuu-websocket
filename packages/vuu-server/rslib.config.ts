import { defineConfig } from "@rslib/core";
import { featureDefines } from "../../scripts/features";

// Feature flags from VUU_FEATURES (default full): see scripts/features.ts
const define = featureDefines();

const distRoot = "../../dist/vuu-server";
const dts = { distPath: `${distRoot}/src` };

export default defineConfig({
  lib: [
    {
      dts,
      format: "esm",
      output: {
        cleanDistPath: true,
        distPath: { root: distRoot },
        target: "node",
      },
      source: {
        define,
        entry: {
          index: "./src/index.ts",
        },
      },
    },
    {
      // No Node or Bun dependencies: runs in a browser or Web Worker.
      dts,
      format: "esm",
      output: {
        cleanDistPath: false,
        distPath: { root: distRoot },
        target: "web",
      },
      source: {
        define,
        entry: {
          browser: "./src/browser.ts",
        },
      },
    },
  ],
});
