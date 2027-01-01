/**
 * Runs bun test with a feature spec compiled in, as a build with those
 * features would have them. See scripts/features.ts.
 *
 *   bun ./scripts/test-features.ts compat [bun test args]
 *   npm run test:compat
 */
import { bunDefineArgs, describeFeatures, resolveFeatures } from "./features";

const [spec, ...testArgs] = process.argv.slice(2);
if (!spec || spec.startsWith("-")) {
  console.error(
    "Usage: bun ./scripts/test-features.ts <spec> [bun test args], e.g. compat or full,-tree",
  );
  process.exit(1);
}

const features = resolveFeatures(spec);
console.log(`Features: ${describeFeatures(features)}`);

const { exitCode } = Bun.spawnSync(
  ["bun", "test", ...bunDefineArgs(features), ...testArgs],
  { stdout: "inherit", stderr: "inherit", stdin: "inherit" },
);
process.exit(exitCode ?? 1);
