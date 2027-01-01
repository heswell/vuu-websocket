import {
  getPublishablePackage,
  PUBLISHABLE_PACKAGES,
  type PublishablePackageName,
  PUBLISHABLE_PACKAGE_NAMES_TEXT,
} from "./publishable-packages";
import { describeFeatures, resolveFeatures } from "./features";

type Options = {
  features?: string;
  packageName?: PublishablePackageName;
};

const printHelp = () => {
  console.log(`Usage: npm run build:packages -- [options]

Builds every publishable package by default.

Options:
  --package <name>  Build only one of: ${PUBLISHABLE_PACKAGE_NAMES_TEXT}.
  --features <spec> Features to build in (default full, or VUU_FEATURES):
                    full, compat, compat,tree, full,-viewportExport. See
                    scripts/features.ts.
  --help            Print this help message.`);
};

const getOptionValue = (args: string[], index: number, flag: string) => {
  const inlineValue = args[index].slice(`${flag}=`.length);
  if (args[index].startsWith(`${flag}=`)) {
    if (!inlineValue) throw new Error(`The ${flag} option requires a value.`);
    return { nextIndex: index, value: inlineValue };
  }

  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`The ${flag} option requires a value.`);
  }
  return { nextIndex: index + 1, value };
};

const parseOptions = (): Options => {
  const options: Options = {};
  const args = process.argv.slice(2);

  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === "--help") {
      printHelp();
      process.exit(0);
    }
    if (argument === "--package" || argument.startsWith("--package=")) {
      const { nextIndex, value } = getOptionValue(args, index, "--package");
      const selectedPackage = getPublishablePackage(value);
      if (!selectedPackage) {
        throw new Error(
          `Unsupported package "${value}". Use one of: ${PUBLISHABLE_PACKAGE_NAMES_TEXT}.`,
        );
      }
      options.packageName = selectedPackage.name;
      index = nextIndex;
      continue;
    }
    if (argument === "--features" || argument.startsWith("--features=")) {
      const { nextIndex, value } = getOptionValue(args, index, "--features");
      options.features = value;
      index = nextIndex;
      continue;
    }
    throw new Error(`Unknown argument "${argument}". Use --help for usage.`);
  }

  return options;
};

const runNpm = (args: string[], env: Record<string, string>) => {
  console.log(`> npm ${args.join(" ")}`);
  const result = Bun.spawnSync(["npm", ...args], {
    env: { ...process.env, ...env },
    stderr: "inherit",
    stdout: "inherit",
  });

  if (result.exitCode !== 0) {
    throw new Error(`npm ${args[0]} failed with exit code ${result.exitCode}.`);
  }
};

const { features: featuresSpec, packageName } = parseOptions();
const features = featuresSpec ?? process.env.VUU_FEATURES ?? "full";
// Fails on a bad spec before anything is built.
console.log(`Features: ${describeFeatures(resolveFeatures(features))}`);
const packagesToBuild = packageName
  ? [getPublishablePackage(packageName)!]
  : PUBLISHABLE_PACKAGES;

for (const { name } of packagesToBuild) {
  runNpm(["run", "build", "--workspace", name], { VUU_FEATURES: features });
}
