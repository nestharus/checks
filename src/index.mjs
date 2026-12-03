// Programmatic entry point. The supported interfaces are the `weave-checks`
// CLI and the GitHub action; this re-exports the pieces they are built from
// for callers that embed a review in their own tooling.

export { DEFAULT_BRANDING, brandingFrom, childCheckRunName } from "./branding.mjs";
export { buildMatrix, discoverChecks, parseCheckFile } from "./discover.mjs";
export { writeRangeDiff, writeWorkingTreeDiff, resolveDiffBase } from "./gitdiff.mjs";
export { readIgnorePathspecs } from "./ignore.mjs";
export { PROVIDER, createProvider, parseProviderEnv, runChecks } from "./local.mjs";
export {
  GENERIC_POLICY,
  MODEL_FOR_INTELLIGENCE,
  MODEL_HAIKU,
  MODEL_OPUS,
  MODEL_SONNET,
  RESULT_SCHEMA,
  SUPPORTED_CLUSTERS,
  SUPPORTED_INTELLIGENCE,
  WEAVE_POLICY,
  modelForIntelligence,
  policyFrom,
} from "./parse.mjs";
