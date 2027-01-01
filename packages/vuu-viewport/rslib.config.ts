import { defineConfig } from "@rslib/core";
import { featureDefines } from "../../scripts/features";

// Feature flags from VUU_FEATURES (default full): see scripts/features.ts
const define = featureDefines();

export default defineConfig({
  lib: [
    {
      dts: true,
      format: "esm",
      output: {
        cleanDistPath: true,
        distPath: {
          root: "../../dist/vuu-viewport",
        },
      },
      source: {
        define,
        entry: {
          index: "./src/index.ts",
        },
      },
    },
  ],
  output: {
    target: "web",
  },
});
