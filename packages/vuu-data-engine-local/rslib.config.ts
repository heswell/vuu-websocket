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
          root: "../../dist/vuu-data-engine-local",
        },
      },
      source: {
        define,
        entry: {
          index: "./src/index.ts",
          react: "./src/react.ts",
          legacy: "./src/legacy.ts",
        },
        tsconfigPath: "./tsconfig.build.json",
      },
    },
  ],
  output: {
    target: "web",
  },
  tools: {
    swc: {
      jsc: {
        transform: {
          react: { runtime: "automatic" },
        },
      },
    },
  },
});
