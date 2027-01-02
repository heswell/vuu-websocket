/**
 * Build-time feature flags.
 *
 * The baseline of every package is compatibility with the Scala Vuu server.
 * Each feature listed here goes beyond that baseline and can be left out of a
 * build. A package reads a feature through a compile-time constant, replaced
 * by the builder (rslib `source.define`, or `bun --define` / `bun test
 * --define` when running source), so a build without the feature drops its
 * code. A package's src/features.ts defaults every feature to on when no
 * define is given.
 *
 * Choose features with a spec, from VUU_FEATURES or --features:
 *
 *   full              every feature (the default, and what is published)
 *   compat            no features: the Scala Vuu baseline
 *   compat,tree       the baseline plus tree
 *   full,-tree        every feature but tree
 */

export const FEATURES = {
  tree: {
    define: "__VUU_FEATURE_TREE__",
    description:
      "Parent-key trees: the tree option on CREATE_VP and CHANGE_VP, and on EngineDataSource",
    packages: [
      "@heswell/vuu-viewport",
      "@heswell/vuu-server",
      "@heswell/vuu-data-engine-local",
    ],
  },
  pivot: {
    define: "__VUU_FEATURE_PIVOT__",
    description:
      "Horizontal pivot: the pivot option on CREATE_VP and CHANGE_VP, the VP_PIVOT_COLUMNS message, and pivot on EngineDataSource",
    packages: [
      "@heswell/vuu-viewport",
      "@heswell/vuu-server",
      "@heswell/vuu-data-engine-local",
    ],
  },
  viewportExport: {
    define: "__VUU_FEATURE_VIEWPORT_EXPORT__",
    description:
      "The EXPORT_VIEWPORT rpc and its HTTP route, streaming a viewport snapshot as NDJSON",
    packages: ["@heswell/vuu-server"],
  },
} as const;

export type FeatureName = keyof typeof FEATURES;
export type FeatureSet = Record<FeatureName, boolean>;

export const FEATURE_NAMES = Object.keys(FEATURES) as FeatureName[];

const allFeatures = (enabled: boolean) =>
  Object.fromEntries(FEATURE_NAMES.map((name) => [name, enabled])) as FeatureSet;

export const PROFILES = {
  full: allFeatures(true),
  compat: allFeatures(false),
} as const satisfies Record<string, FeatureSet>;

export type ProfileName = keyof typeof PROFILES;

export const DEFAULT_FEATURES_SPEC: ProfileName = "full";

const isProfileName = (name: string): name is ProfileName => name in PROFILES;
const isFeatureName = (name: string): name is FeatureName => name in FEATURES;

/**
 * Resolves a spec: an optional profile first, then features to add (name) or
 * remove (-name). A spec that starts with a feature builds on compat.
 */
export const resolveFeatures = (
  spec: string | undefined = process.env.VUU_FEATURES,
): FeatureSet => {
  const parts = (spec?.trim() || DEFAULT_FEATURES_SPEC)
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const [first] = parts;
  const features: FeatureSet = {
    ...(first && isProfileName(first) ? PROFILES[first] : PROFILES.compat),
  };
  for (const part of parts) {
    if (isProfileName(part)) {
      if (part !== first) {
        throw new Error(
          `Feature spec "${spec}": a profile (${part}) can only come first.`,
        );
      }
      continue;
    }
    const enabled = !part.startsWith("-");
    const name = enabled ? part : part.slice(1);
    if (!isFeatureName(name)) {
      throw new Error(
        `Feature spec "${spec}": unknown feature "${name}". Use a profile (${Object.keys(PROFILES).join(", ")}) or a feature (${FEATURE_NAMES.join(", ")}).`,
      );
    }
    features[name] = enabled;
  }
  return features;
};

/** The defines for rslib's source.define: constant name to JSON value. */
export const featureDefines = (
  features: FeatureSet = resolveFeatures(),
): Record<string, string> =>
  Object.fromEntries(
    FEATURE_NAMES.map((name) => [
      FEATURES[name].define,
      JSON.stringify(features[name]),
    ]),
  );

/** The same defines as arguments to `bun --define` or `bun test --define`. */
export const bunDefineArgs = (features: FeatureSet = resolveFeatures()) =>
  Object.entries(featureDefines(features)).flatMap(([name, value]) => [
    "--define",
    `${name}=${value}`,
  ]);

export const describeFeatures = (features: FeatureSet) =>
  FEATURE_NAMES.map((name) => `${name}=${features[name] ? "on" : "off"}`).join(
    " ",
  );
