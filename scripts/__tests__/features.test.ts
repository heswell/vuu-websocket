import { describe, expect, test } from "bun:test";
import {
  bunDefineArgs,
  FEATURE_NAMES,
  featureDefines,
  PROFILES,
  resolveFeatures,
} from "../features";

describe("feature specs", () => {
  test("full is the default", () => {
    expect(resolveFeatures(undefined)).toEqual(PROFILES.full);
    expect(resolveFeatures("")).toEqual(PROFILES.full);
    expect(FEATURE_NAMES.every((name) => PROFILES.full[name])).toBe(true);
  });

  test("compat has no features", () => {
    expect(FEATURE_NAMES.some((name) => PROFILES.compat[name])).toBe(false);
  });

  test("a profile with features added or removed", () => {
    expect(resolveFeatures("compat,tree")).toEqual({
      ...PROFILES.compat,
      tree: true,
    });
    expect(resolveFeatures("full,-tree")).toEqual({
      ...PROFILES.full,
      tree: false,
    });
  });

  test("a spec that starts with a feature builds on compat", () => {
    expect(resolveFeatures("viewportExport")).toEqual({
      ...PROFILES.compat,
      viewportExport: true,
    });
  });

  test("an unknown feature, or a profile after the first, is an error", () => {
    expect(() => resolveFeatures("compat,nope")).toThrow('unknown feature "nope"');
    expect(() => resolveFeatures("tree,full")).toThrow("can only come first");
  });

  test("defines for rslib and bun", () => {
    const features = resolveFeatures("compat,tree");
    expect(featureDefines(features)).toEqual({
      __VUU_FEATURE_TREE__: "true",
      __VUU_FEATURE_PIVOT__: "false",
      __VUU_FEATURE_VIEWPORT_EXPORT__: "false",
    });
    expect(bunDefineArgs(features)).toEqual([
      "--define",
      "__VUU_FEATURE_TREE__=true",
      "--define",
      "__VUU_FEATURE_PIVOT__=false",
      "--define",
      "__VUU_FEATURE_VIEWPORT_EXPORT__=false",
    ]);
  });
});
