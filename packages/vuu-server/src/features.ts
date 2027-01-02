// Build-time feature flags: see scripts/features.ts. A builder replaces each
// __VUU_FEATURE_*__ constant (rslib source.define, bun --define), so a build
// with a feature off drops its code. With no define a feature is on.

declare const __VUU_FEATURE_TREE__: boolean | undefined;

/** Parent-key trees: the tree option of a viewport. */
export const FEATURE_TREE: boolean =
  typeof __VUU_FEATURE_TREE__ === "undefined" ? true : __VUU_FEATURE_TREE__;

declare const __VUU_FEATURE_PIVOT__: boolean | undefined;

/** Horizontal pivot: the pivot option of a viewport. */
export const FEATURE_PIVOT: boolean =
  typeof __VUU_FEATURE_PIVOT__ === "undefined" ? true : __VUU_FEATURE_PIVOT__;

declare const __VUU_FEATURE_VIEWPORT_EXPORT__: boolean | undefined;

/** The EXPORT_VIEWPORT rpc and its HTTP route. */
export const FEATURE_VIEWPORT_EXPORT: boolean =
  typeof __VUU_FEATURE_VIEWPORT_EXPORT__ === "undefined"
    ? true
    : __VUU_FEATURE_VIEWPORT_EXPORT__;

/** The features this build of vuu-server has. */
export const vuuServerFeatures = Object.freeze({
  tree: FEATURE_TREE,
  pivot: FEATURE_PIVOT,
  viewportExport: FEATURE_VIEWPORT_EXPORT,
});
