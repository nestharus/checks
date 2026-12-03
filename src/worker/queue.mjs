import { filterDiffByGlob, matchesFileGlob } from "../file-glob.mjs";
import { isSettled, threadsForCheck } from "../history.mjs";
import { STATUS, OUTCOME, NEUTRAL_CAUSE } from "../parse.mjs";
import { runPool } from "../runner.mjs";

// Scopes each check and schedules ready checks within the concurrency limit.
export function createCheckQueue(config, markers) {
  const {
    checks: CHECKS,
    diff: DIFF,
    stat: STAT,
    fullDiff: FULL_DIFF,
    fullStat: FULL_STAT,
    concurrency: CONCURRENCY,
  } = config;
  const CHECK_SCOPES = new Map(
    CHECKS.map(check => {
      if (check.files === undefined) {
        return [check.slug, { diff: DIFF, stat: STAT, fullDiff: FULL_DIFF, fullStat: FULL_STAT }];
      }
      const review = filterDiffByGlob(DIFF, check.files);
      const full = filterDiffByGlob(FULL_DIFF, check.files);
      return [
        check.slug,
        { diff: review.diff, stat: review.stat, fullDiff: full.diff, fullStat: full.stat },
      ];
    }),
  );

  function unchangedNote(check) {
    return check.files === undefined ?
        "No changes since the last full review."
      : `No changed files match ${check.files}.`;
  }

  // Builds the in-memory state table every other function reads/writes. Every
  // check starts queued; the pool below takes them in order.
  function buildStates() {
    return new Map(
      CHECKS.map(check => {
        const scope = CHECK_SCOPES.get(check.slug);
        const skipped = scope.diff === "";
        return [
          check.slug,
          {
            check,
            status: skipped ? STATUS.COMPLETE : STATUS.QUEUED,
            outcome: skipped ? OUTCOME.PASS : null,
            cause: null,
            note: skipped ? unchangedNote(check) : "Waiting for an agent slot.",
            checkRunId: null,
            cost: 0,
            durationMs: 0,
          },
        ];
      }),
    );
  }

  function threadsForScopedCheck(rawThreadNodes, check) {
    return threadsForCheck(rawThreadNodes, check.slug, markers).filter(
      thread =>
        check.files === undefined ||
        (thread.path !== null && matchesFileGlob(thread.path, check.files)),
    );
  }

  function requeueChecksWithOpenThreads(states, rawThreadNodes) {
    for (const state of states.values()) {
      if (state.status !== STATUS.COMPLETE) continue;
      const hasOpenThreads = threadsForScopedCheck(rawThreadNodes, state.check).some(
        thread => !isSettled(thread),
      );
      if (hasOpenThreads) {
        state.status = STATUS.QUEUED;
        state.outcome = null;
        state.note = "Waiting to resolve previously-flagged findings.";
      }
    }
  }

  async function runQueuedChecks(states, rawThreadNodes, runCheck) {
    const queued = [...states.values()].filter(state => state.status === STATUS.QUEUED);
    await runPool(queued, CONCURRENCY, async state => {
      try {
        await runCheck(state, rawThreadNodes);
      } catch (error) {
        // runCheck is written to absorb its own failures, so reaching here means
        // something outside its handlers threw (a bug in the summary builder, an
        // OOM, a malformed history item). Contain it to this one check: runPool
        // is a generic pool, so an exception escaping this callback rejects the
        // whole pool, abandons every still-queued check, and races the crash
        // path's aggregate PATCH against in-flight repaints -- the exact failure
        // mode the per-check catch exists to prevent.
        console.error(
          `Weave Checks: check "${state.check.slug}" threw outside its own handler: ${error.stack ?? error}`,
        );
        state.status = STATUS.COMPLETE;
        state.outcome = OUTCOME.NEUTRAL;
        state.cause = NEUTRAL_CAUSE.INFRASTRUCTURE;
        state.note = `Coordinator error: ${error.message ?? error}`;
      }
    });
  }

  return {
    checkScopes: CHECK_SCOPES,
    buildStates,
    unchangedNote,
    threadsForScopedCheck,
    requeueChecksWithOpenThreads,
    runQueuedChecks,
  };
}
