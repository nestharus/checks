// Runs all Weave Checks from one GitHub Actions job.
//
// Per-check runs are `success` only for a PASS verdict; every other outcome is
// `neutral`. The aggregate is `failure` only for infrastructure errors,
// including coordinator failures. A completed review with findings stays
// neutral so dismissed findings never leave a permanently-red status row.
//
// The action creates one aggregate Check Run before starting this script.
// This worker creates the per-check runs, runs the agents in a bounded local
// pool, and updates the aggregate's short status table after every result.
// That provides live PR feedback without a GitHub Actions matrix repeating
// checkout, Node setup, CLI installation, or token minting.
//
// Cross-run memory: every comment a check posts is read back on the next run
// (a manual re-run or a plain `synchronize` push) via review-thread history
// (history.mjs) so the agent sees what it already flagged and never repeats a
// duplicate -- including a finding whose thread was resolved without the
// underlying code changing (e.g. a human clicked "Resolve conversation" to
// dismiss it): that resolution is final and the finding must never be
// re-raised. A separate resolution judge -- its own agent invocation, run
// concurrently with the check's own review -- independently decides whether
// each previously-OPEN thread still applies at the PR's current HEAD, so a
// fixed (or now-irrelevant) issue gets resolved even when the check's own run
// this time is neutral. Once every thread a review opened is resolved, that
// review is dismissed.
//
// Entry points: readWorkerConfig() turns the action's environment into a
// config object and runWorker() runs one pass. Both are exported so the
// whole coordinator can be driven against a fake GitHub and a fake agent in
// tests (worker.test.mjs); `node src/worker.mjs` wires them to process.env.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { brandingFromEnv } from "./branding.mjs";
import { checkSetDigest } from "./criteria.mjs";
import {
  RESULT_SCHEMA,
  RUN_MARKER,
  GITHUB_CONCLUSION,
  CHECK_RUN_STATUS,
  HTTP_METHOD,
  formatReviewedMarker,
} from "./parse.mjs";
import { PROVIDER, createProvider, parseProviderEnv } from "./provider.mjs";
import { createCheckExecutor } from "./worker/executor.mjs";
import { createGitHubOperations } from "./worker/github-ops.mjs";
import { createCheckQueue } from "./worker/queue.mjs";
import { createReporter } from "./worker/reporter.mjs";

// The CI default provider. `inherit` is not offered here: the worker isolates
// every check from the runner's own Claude settings (`--setting-sources ""`),
// so there is nothing to inherit.
export const DEFAULT_CI_PROVIDER = PROVIDER.WEAVE_ROUTER;

// Reads and validates one pass's configuration from the environment the
// action sets. Taking `env` as an argument (rather than reading process.env
// inline) is what makes the coordinator testable without spawning it.
export function readWorkerConfig(env) {
  const required = name => {
    const value = env[name];
    if (value === undefined || value === "") throw new Error(`Missing ${name}`);
    return value;
  };
  const providerName = env.WEAVE_CHECKS_PROVIDER || DEFAULT_CI_PROVIDER;
  if (providerName === PROVIDER.INHERIT) {
    throw new Error("provider inherit is local-only; use anthropic or weave-router in CI");
  }
  return {
    headSha: required("HEAD_SHA"),
    mergeBaseSha: required("MERGE_BASE_SHA"),
    repoDir: required("REPO_DIR"),
    token: required("WEAVE_CHECKS_APP_TOKEN"),
    tempDir: required("WEAVE_CHECKS_TEMP_DIR"),
    prNumber: required("PR_NUMBER"),
    summaryPath: required("SUMMARY_PATH"),
    completePath: required("COMPLETE_PATH"),
    // Optional: where to write the machine-readable results the action turns
    // into its outputs (see writeResults below).
    resultsPath: env.RESULTS_PATH || null,
    // The action always creates the aggregate before this script starts, so
    // there is exactly one to update and no need to look one up.
    masterCheckRunId: required("MASTER_CHECK_RUN_ID"),
    repository: required("GITHUB_REPOSITORY"),
    apiUrl: env.GITHUB_API_URL || "https://api.github.com",
    graphqlUrl:
      env.GITHUB_GRAPHQL_URL || `${env.GITHUB_API_URL || "https://api.github.com"}/graphql`,
    serverUrl: env.GITHUB_SERVER_URL || "https://github.com",
    runId: env.GITHUB_RUN_ID || "local",
    checks: JSON.parse(readFileSync(required("MATRIX_PATH"), "utf8")).check,
    // Two diffs, two audiences, and they must not be conflated.
    //
    // `diff` is the REVIEW scope: what this run is asking the checks to look
    // at. From the second run on a PR it is incremental (see prepare.mjs), so
    // lines an earlier run already reviewed are absent and cannot be flagged
    // twice.
    //
    // `fullDiff` is the PR scope: merge-base..HEAD, always, exactly GitHub's
    // own three-dot diff. Anything answering "is this still part of the PR?"
    // MUST read it. threadDiffEvidence() reports a file missing from the lines
    // it is given as "no longer part of the PR diff", which the resolution
    // judge treats as grounds to close the thread -- so feeding it the
    // incremental lines would close still-valid threads on every file the
    // latest push did not happen to touch.
    //
    // On the first run of a PR, and on every fallback, the two are identical.
    diff: readFileSync(required("DIFF_PATH"), "utf8"),
    stat: readFileSync(required("STAT_PATH"), "utf8"),
    fullDiff: readFileSync(required("FULL_DIFF_PATH"), "utf8"),
    fullStat: readFileSync(required("FULL_STAT_PATH"), "utf8"),
    // Optional: the schema is a constant of this package.
    schemaText:
      env.SCHEMA_PATH ? readFileSync(env.SCHEMA_PATH, "utf8") : JSON.stringify(RESULT_SCHEMA),
    concurrency: positiveInteger(env.WEAVE_CHECK_PARALLEL, 4),
    // Only the selected provider's credentials are read, so a consumer on
    // Anthropic never needs Weave secrets and a Router consumer missing one
    // fails here, before a single check run is created.
    provider: createProvider(providerName, {
      env,
      providerEnv: parseProviderEnv(env.WEAVE_CHECKS_PROVIDER_ENV),
    }),
    branding: brandingFromEnv(env),
    // Named in user-facing text ("excluded by .weave-checks/.ignore").
    checksDir: env.WEAVE_CHECKS_DIR || ".weave-checks",
  };
}

// Runs one coordinator pass. `deps` exists for tests: `fetchFn`/`sleepFn`
// reach the GitHub transport, `evaluate` replaces the check's own review
// (runner.mjs's evaluateCheck), and `runAgent` replaces the judges' agent
// invocation (runner.mjs's runClaude).
//
// Resolves when the pass is over, whatever happened. A coordinator error is
// reported on the aggregate and by the returned `{ ok: false }`; the script
// entry point turns that into a non-zero exit.
export async function runWorker(config, deps = {}) {
  const {
    headSha: HEAD_SHA,
    mergeBaseSha: MERGE_BASE_SHA,
    repoDir: REPO_DIR,
    tempDir: TEMP_DIR,
    completePath: COMPLETE_PATH,
    masterCheckRunId: MASTER_CHECK_RUN_ID,
    checks: CHECKS,
    fullDiff: FULL_DIFF,
    branding: BRANDING,
  } = config;
  const IGNORE_FILE = `${config.checksDir}/.ignore`;
  const CHECK_DIGEST = checkSetDigest(CHECKS, REPO_DIR);
  const githubOps = createGitHubOperations(config, deps);
  const { github, checkRunPath, fetchAllReviewThreads } = githubOps;
  const queue = createCheckQueue(config, githubOps.markers);

  mkdirSync(TEMP_DIR, { recursive: true });

  let states;
  const reporter = createReporter(config, githubOps, CHECK_DIGEST, () => states);
  const { updateMasterBestEffort, updateMaster, writeResults, fallbackSummary } = reporter;
  const runCheck = createCheckExecutor(config, deps, { queue, githubOps, reporter });

  try {
    if (FULL_DIFF.trim() === "") {
      // Every path this PR touches is excluded by the checks directory's ignore
      // file (PR preparation applies it to `git diff` itself), so there is
      // nothing for any check to look at. Close the aggregate green and create
      // no per-check runs: queueing the full matrix here would pay for every
      // check to conclude, separately, that an empty diff contains no
      // violations.
      //
      // The aggregate is the only run branch protection waits on, so publishing
      // it as `success` here is what unblocks the PR -- the per-check runs it
      // normally summarizes are never created in this path.
      console.log(
        `${BRANDING.aggregateName}: no changed paths outside ${IGNORE_FILE}; skipping every check`,
      );
      await github(HTTP_METHOD.PATCH, checkRunPath(MASTER_CHECK_RUN_ID), {
        status: CHECK_RUN_STATUS.COMPLETED,
        conclusion: GITHUB_CONCLUSION.SUCCESS,
        // Marked reviewed even though no check ran: nothing here was left
        // unread, because there was nothing to read. Withholding the marker
        // would let an ignored-paths-only push pin the review base until some
        // later run happened to re-establish it.
        external_id: formatReviewedMarker(HEAD_SHA, CHECK_DIGEST, MERGE_BASE_SHA),
        output: {
          title: `${BRANDING.aggregateName}: no reviewable changes`,
          summary:
            `Every path changed by this PR is excluded by \`${IGNORE_FILE}\`, ` +
            "so no check ran.",
        },
      });
      writeResults([]);
      writeFileSync(COMPLETE_PATH, `${RUN_MARKER.NO_REVIEWABLE_CHANGES}\n`);
      return { ok: true, marker: RUN_MARKER.NO_REVIEWABLE_CHANGES };
    }

    if (CHECKS.length === 0) {
      throw new Error("No checks are configured to review this non-empty diff.");
    }

    states = queue.buildStates();
    await updateMasterBestEffort();

    const rawThreadNodes = await fetchAllReviewThreads();
    queue.requeueChecksWithOpenThreads(states, rawThreadNodes);

    await queue.runQueuedChecks(states, rawThreadNodes, runCheck);
    await updateMaster(true);
    writeResults([...states.values()]);
    writeFileSync(COMPLETE_PATH, `${RUN_MARKER.COMPLETED}\n`);
    return { ok: true, marker: RUN_MARKER.COMPLETED, states: [...states.values()] };
  } catch (error) {
    console.error(`${BRANDING.aggregateName} worker fatal: ${error.stack ?? error}`);
    // A coordinator error means the aggregate cannot represent a completed
    // review. Publish failure so branch protection cannot accept an incomplete
    // run as a pass; individual findings remain neutral child runs.
    let finalisedAggregate = false;
    try {
      await github(HTTP_METHOD.PATCH, checkRunPath(MASTER_CHECK_RUN_ID), {
        status: CHECK_RUN_STATUS.COMPLETED,
        conclusion: GITHUB_CONCLUSION.FAILURE,
        output: {
          title: `${BRANDING.aggregateName}: coordinator error`,
          summary: fallbackSummary(error),
        },
      });
      finalisedAggregate = true;
    } catch {}
    // Only mark the run as complete if our PATCH succeeded: the action's
    // always-on cleanup step (close-aggregate) treats this marker as "the
    // worker already closed the run, no-op". Writing it unconditionally would
    // leave the aggregate stuck `in_progress` if the PATCH above was itself
    // swallowed by a transient API error -- the cleanup PATCH would never get a
    // chance to retry. When the PATCH failed, leave the marker absent so the
    // cleanup step gives it one more try (with a generic "coordinator stopped"
    // summary; the specific String(error) is already in the job log).
    if (finalisedAggregate) {
      writeFileSync(COMPLETE_PATH, `${RUN_MARKER.CRASHED}\n`);
    }
    return { ok: false, error };
  }
}

function positiveInteger(value, fallback) {
  const parsed = Number(value ?? fallback);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

async function main() {
  const outcome = await runWorker(readWorkerConfig(process.env));
  if (!outcome.ok) process.exitCode = 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    // readWorkerConfig() threw: nothing was touched on GitHub, so the action's
    // cleanup step is what closes the aggregate.
    console.error(`Weave Checks worker could not start: ${error.stack ?? error}`);
    process.exitCode = 1;
  }
}
