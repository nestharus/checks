import { readFileSync, writeFileSync } from "node:fs";

import {
  STATUS,
  OUTCOME,
  NEUTRAL_CAUSE,
  GITHUB_CONCLUSION,
  CHECK_RUN_STATUS,
  HTTP_METHOD,
  everyCheckReviewed,
  formatReviewedMarker,
  publicOutcome,
} from "../parse.mjs";
import { formatDuration, formatUsd, totalCost, totalDuration } from "../metrics.mjs";
import { formatTranscriptSection } from "../streamsplit.mjs";

// GitHub limits check-run summaries by UTF-8 bytes. Reserve space for the
// verdict and counts, and keep full transcripts on disk when they won't fit.
const MAX_CHECK_RUN_SUMMARY_BYTES = 60000;

export function createReporter(config, { github, checkRunPath }, CHECK_DIGEST, getStates) {
  const {
    masterCheckRunId: MASTER_CHECK_RUN_ID,
    summaryPath: SUMMARY_PATH,
    headSha: HEAD_SHA,
    mergeBaseSha: MERGE_BASE_SHA,
    branding: BRANDING,
    provider: PROVIDER_IMPL,
  } = config;

  // Per-check accumulation of cost-lookup failures (one entry per agent phase
  // that couldn't be priced), keyed by check slug. Surfaced on that check's
  // own run summary in completeCheckRun() -- a check whose review still
  // landed a real verdict shouldn't have a cost-lookup hiccup buried where
  // nobody sees it, since an unpriced check is the thing a spend-conscious
  // reader is most likely to go looking for.
  const COST_ERRORS = new Map();

  // Records a cost-lookup failure against the check it belongs to, so
  // completeCheckRun() can surface it on that check's own run summary. Passed to
  // every agent invocation below as runner.mjs's `onCostError` hook.
  function recordCostError({ slug, suffix, error }) {
    console.error(`[${slug}/${suffix}] cost unavailable: ${error}`);
    const errors = COST_ERRORS.get(slug) ?? [];
    errors.push(`${suffix}: ${error}`);
    COST_ERRORS.set(slug, errors);
  }

  async function completeCheckRun(state) {
    const { check, checkRunId, result } = state;
    const costErrors = COST_ERRORS.get(check.slug);
    // Every non-PASS child outcome stays neutral: findings are already on the
    // review, and operational misses are represented as failure by the
    // aggregate so incomplete reviews cannot satisfy branch protection.
    const conclusion =
      result.outcome === OUTCOME.PASS ? GITHUB_CONCLUSION.SUCCESS : GITHUB_CONCLUSION.NEUTRAL;
    // Cost is the most-watched number on the status-checks list (people open it
    // from the PR header and the table is the first thing visible), so surface
    // it in the title seen next to the check name, not only in the body. The
    // full cost + duration line is repeated inside the summary so the check
    // detail page shows the same number without scrolling.
    const costLine = `Cost ${formatUsd(state.cost)} · ${formatDuration(state.durationMs)}`;
    // Build the summary as an ordered list of CHUNKS rather than lines: the
    // transcripts block is multi-line (one <details> per phase, with its own
    // paragraphs and fences inside), so any collapse-on-overflow logic that
    // filters at the LINE level would either split a code fence or drop a
    // partial phase. Leaving the chunk boundary coarse-grained means the
    // overflow path can drop the entire transcript block (or the entire
    // suggestion tally) without mangling braces and fences.
    // Only ever read when outcome !== NEUTRAL (see conditionalLines below), but
    // computed unconditionally -- a NEUTRAL result (CLI crash, 400 from the
    // router, structured-output miss) carries no
    // comments/proseFallbacks/rejected/dedupDropped
    // at all, so an eager read here throws before the gate below even applies,
    // masking the real error behind "Cannot read properties of undefined".
    const tallyLine =
      result.outcome === OUTCOME.NEUTRAL ?
        ""
      : `${result.comments.length} findings posted; ${result.proseFallbacks.length} converted to prose before duplicate filtering because an unsafe range or replacement was removed; ${result.rejected.length} dropped after anchor validation; ${result.dedupDropped} dropped as duplicates of already-flagged comments.`;
    const conditionalLines = [
      result.outcome === OUTCOME.NEUTRAL ? `Error: ${result.error}` : result.reason,
      result.outcome !== OUTCOME.NEUTRAL ? tallyLine : null,
      result.resolvedCount ?
        `Resolved ${result.resolvedCount} previously-flagged thread(s).`
      : null,
      result.stillOpenCount ?
        `${result.stillOpenCount} previously-flagged thread(s) still open.`
      : null,
      result.dismissedCount ? `Dismissed ${result.dismissedCount} fully-resolved review(s).` : null,
      result.hiddenCount ?
        `Hid ${result.hiddenCount} dismissed review summary(s) (resolved reason).`
      : null,
      result.resolutionError ? `Resolution judge error: ${result.resolutionError}` : null,
      result.historyErrors?.length ? `History errors: ${result.historyErrors.join("; ")}` : null,
      costErrors?.length ? `Cost lookup errors: ${costErrors.join("; ")}` : null,
    ].filter(line => line !== null);
    const transcripts = transcriptsSection(state);
    // Each chunk is the (now-filtered) plaintext header/separator plus the
    // optional transcripts section. Building them as separate blocks makes
    // the overflow handler below a trivial "drop chunk N" rather than a
    // multi-line string scan. The separators are real `""` chunks that join()
    // renders as a blank line -- filtering only `null` (not `""`) is what
    // makes that gap actually show up in the posted summary.
    const buildChunks = withTranscripts => {
      const transcriptChunk = withTranscripts ? transcripts : null;
      return [
        costLine,
        "",
        ...conditionalLines,
        // Only include the second gap when there's a collapsible below it --
        // no transcript chunk means no gap to open one, so nothing to show.
        transcriptChunk === null ? null : "",
        transcriptChunk,
      ].filter(chunk => chunk !== null);
    };
    // First attempt: include the transcripts section. If the joined summary
    // exceeds the documented 65535-byte limit, drop the transcripts chunk
    // first -- the diagnostic artifact on disk still has the full JSONL,
    // so dropping is recoverable, not lossy.
    let summary = buildChunks(true).join("\n");
    if (Buffer.byteLength(summary, "utf8") > MAX_CHECK_RUN_SUMMARY_BYTES) {
      summary = buildChunks(false).join("\n");
      // Belt-and-braces: if even the transcript-free summary exceeds the
      // cap (which the conditional lines are engineered to avoid), collapse
      // to cost + reason only. The PATCH must succeed; the cost line + reason
      // already encode the operationally relevant answer for a reader who
      // would otherwise have no summary at all.
      if (Buffer.byteLength(summary, "utf8") > MAX_CHECK_RUN_SUMMARY_BYTES) {
        summary = [
          costLine,
          "",
          result.outcome === OUTCOME.NEUTRAL ? `Error: ${result.error}` : result.reason,
        ].join("\n");
      }
    }

    const payload = {
      status: CHECK_RUN_STATUS.COMPLETED,
      conclusion,
      output: {
        // GitHub renders this title to the RIGHT of the check name on the PR's
        // status-checks list, so the check name itself is already in the
        // display -- prefixing it again ("Weave Check / X: pass") is redundant
        // and clutters the line. Outcome + cost is the only info that needs to
        // ride alongside the check name.
        title: `${result.outcome} · ${formatUsd(state.cost)}`,
        summary,
      },
    };

    await github(HTTP_METHOD.PATCH, checkRunPath(checkRunId), payload);
  }

  async function updateMaster(final = false) {
    const all = [...getStates().values()];
    const running = all.filter(state => state.status === STATUS.RUNNING).length;
    const queued = all.filter(state => state.status === STATUS.QUEUED).length;
    const pass = all.filter(state => state.outcome === OUTCOME.PASS).length;
    // "fail" here is just the internal OUTCOME.FAIL counter -- every external
    // check-run conclusion for those states is already neutral (see
    // completeCheckRun). The tally stays distinct in the table because the
    // top-line summary shows where findings landed; the *conclusion* on the
    // PR status row is neutral for ALL of them.
    const fail = all.filter(state => state.outcome === OUTCOME.FAIL).length;
    const neutral = all.filter(state => state.outcome === OUTCOME.NEUTRAL).length;
    const complete = all.filter(state => state.status === STATUS.COMPLETE);
    const totalCostUsd = totalCost(complete.map(state => state.cost));
    const totalDurationMs = totalDuration(complete.map(state => state.durationMs));
    const hasCompleteMetrics =
      complete.length > 0 &&
      complete.every(state => Number.isFinite(state.cost) && Number.isFinite(state.durationMs));

    const header =
      hasCompleteMetrics ?
        `**${BRANDING.aggregateName}** — ${pass} passed · ${fail} flagged · ${neutral} neutral · ${running} running · ${queued} queued — ${formatUsd(totalCostUsd)} total (${PROVIDER_IMPL.costLabel}), ${formatDuration(totalDurationMs)}`
      : `**${BRANDING.aggregateName}** — ${pass} passed · ${fail} flagged · ${neutral} neutral · ${running} running · ${queued} queued`;

    const summary = [
      header,
      "",
      "| Check | Status | Cost | Duration | Current detail |",
      "| --- | --- | --- | --- | --- |",
      ...all.map(state => {
        // An unpriced row has cost/durationMs set to null -- formatUsd/
        // formatDuration render those as "—" rather than a misleading
        // "$0.00"/"0s" for metrics that simply weren't recorded.
        const cost = state.status === STATUS.COMPLETE ? formatUsd(state.cost) : "—";
        const duration = state.status === STATUS.COMPLETE ? formatDuration(state.durationMs) : "—";
        return `| ${state.check.name} | ${statusLabel(state)} | ${cost} | ${duration} | ${markdownCell(state.note)} |`;
      }),
    ].join("\n");

    writeFileSync(SUMMARY_PATH, `${summary}\n`);

    // Title still distinguishes pass/fail/neutral in the running count -- it's
    // an internal tally for ops, not the GitHub conclusion. "fail" here means
    // "agent verdict was FAIL", which now publishes as `neutral` on the PR
    // status row but is still useful to enumerate when scanning the table.
    const payload = {
      output: {
        title:
          final ?
            hasCompleteMetrics ?
              `${BRANDING.aggregateName}: ${pass} pass · ${fail} flagged · ${neutral} neutral · ${formatUsd(totalCostUsd)}`
            : `${BRANDING.aggregateName}: ${pass} pass · ${fail} flagged · ${neutral} neutral`
          : hasCompleteMetrics ?
            `${BRANDING.aggregateName}: ${pass} pass · ${fail} flagged · ${neutral} neutral · ${running} running · ${formatUsd(totalCostUsd)}`
          : `${BRANDING.aggregateName}: ${running} running · ${queued} queued`,
        summary,
      },
    };
    if (final) {
      payload.status = CHECK_RUN_STATUS.COMPLETED;
      // A finding or unusable model output is not an infrastructure failure.
      // Keep those neutral; fail only when a check hit an infrastructure error
      // (or has an unknown/incomplete state, which defaults to infrastructure).
      const infrastructureFailure = all.some(state =>
        state.outcome === OUTCOME.NEUTRAL ?
          state.cause !== NEUTRAL_CAUSE.INVALID_OUTPUT
        : state.outcome !== OUTCOME.PASS && state.outcome !== OUTCOME.FAIL,
      );
      payload.conclusion =
        pass === all.length && all.length > 0 ? GITHUB_CONCLUSION.SUCCESS
        : infrastructureFailure ? GITHUB_CONCLUSION.FAILURE
        : GITHUB_CONCLUSION.NEUTRAL;
      // This marker records which check set completed a usable review, not
      // merely the head commit. Findings count as completed reviews; any miss,
      // including invalid model output, withholds it so the next run widens back
      // to the merge base.
      if (everyCheckReviewed(all)) {
        payload.external_id = formatReviewedMarker(HEAD_SHA, CHECK_DIGEST, MERGE_BASE_SHA);
      }
    }
    await github(HTTP_METHOD.PATCH, checkRunPath(MASTER_CHECK_RUN_ID), payload);
  }

  // Serializes and coalesces the mid-run aggregate repaints, and never lets one
  // fail a check.
  //
  // Two problems it solves:
  //
  // 1. A repaint is cosmetic -- the table is rewritten on the next result and
  //    once more at the end of the run -- but it was awaited from outside
  //    runCheck's try block, so a single 503 on it unwound the worker pool and
  //    abandoned every remaining check. Swallowing the error (after
  //    githubapi.mjs has already retried it) is the correct blast radius: the
  //    run continues and the next repaint carries the missed state anyway.
  //
  // 2. With a 16-wide pool, every check start and every check result
  //    fires a PATCH against the SAME check run -- concurrent writes to one
  //    resource are exactly the shape GitHub answers with a
  //    secondary-rate-limit 403. At most one PATCH is in flight here, with at
  //    most one more queued behind it; a third caller collapses into that
  //    queued one, which reads whatever `states` holds when it actually runs
  //    and is therefore fresher than what the collapsed caller would have sent.
  //
  // The FINAL update deliberately does not go through here: it carries the
  // aggregate's conclusion, so it must be serial with respect to these repaints
  // (see the drain in the top-level block) and must be loud when it fails.
  let masterUpdateChain = Promise.resolve();
  let masterUpdateQueued = false;

  function updateMasterBestEffort() {
    if (masterUpdateQueued) return masterUpdateChain;
    masterUpdateQueued = true;
    masterUpdateChain = masterUpdateChain.then(async () => {
      // Cleared before the PATCH, not after: a caller arriving while this one is
      // in flight should be able to queue a trailing repaint carrying its state.
      masterUpdateQueued = false;
      try {
        await updateMaster();
      } catch (error) {
        console.error(
          `Weave Checks: aggregate status update failed, continuing: ${error.message ?? error}`,
        );
      }
    });
    return masterUpdateChain;
  }

  // Writes RESULTS_PATH: one entry per check plus totals, in the public
  // outcome vocabulary ("flagged", not "fail"). Written only for a pass that
  // finished; a crashed pass leaves no results rather than partial ones.
  function writeResults(finalStates) {
    if (config.resultsPath === null) return;
    const count = outcome => finalStates.filter(state => state.outcome === outcome).length;
    const results = {
      provider: PROVIDER_IMPL.id,
      costLabel: PROVIDER_IMPL.costLabel,
      headSha: HEAD_SHA,
      aggregateCheckRunId: MASTER_CHECK_RUN_ID,
      checks: finalStates.map(state => ({
        slug: state.check.slug,
        name: state.check.name,
        intelligence: state.check.intelligence,
        model: state.check.model,
        outcome: publicOutcome(state.outcome),
        checkRunId: state.checkRunId,
        cost: state.cost ?? null,
        durationMs: state.durationMs ?? null,
        detail: state.note ?? null,
        ...(state.cause === null ? {} : { cause: state.cause }),
      })),
      totals: {
        pass: count(OUTCOME.PASS),
        flagged: count(OUTCOME.FAIL),
        neutral: count(OUTCOME.NEUTRAL),
        cost: totalCost(finalStates.map(state => state.cost)),
        durationMs: totalDuration(finalStates.map(state => state.durationMs)),
      },
    };
    writeFileSync(config.resultsPath, `${JSON.stringify(results, null, 2)}\n`);
  }

  // Summary for the top-level catch's closing PATCH. A coordinator error can
  // land AFTER every check already ran and published its own run -- the final
  // aggregate PATCH exhausting its retries is exactly that case -- and closing
  // the aggregate with nothing but a stack trace would throw away every real
  // verdicts a reader can still act on. updateMaster() writes SUMMARY_PATH
  // before it PATCHes, so the file holds the newest table even when the PATCH
  // that would have published it failed.
  function fallbackSummary(error) {
    const detail = String(error);
    // undefined only when the crash beat buildStates(), i.e. no check ever ran.
    if (getStates() === undefined) return detail;
    let table;
    try {
      table = readFileSync(SUMMARY_PATH, "utf8");
    } catch {
      return detail;
    }
    const combined = `${detail}\n\n${table}`;
    return Buffer.byteLength(combined, "utf8") > MAX_CHECK_RUN_SUMMARY_BYTES ? detail : combined;
  }

  return {
    completeCheckRun,
    updateMaster,
    updateMasterBestEffort,
    writeResults,
    fallbackSummary,
    recordCostError,
  };
}

function statusLabel(state) {
  if (state.status === STATUS.QUEUED) return "queued";
  if (state.status === STATUS.RUNNING) return "running";
  // No "fail" label anymore -- a non-PASS outcome (FAIL verdict,
  // operational error) renders as neutral on the summary table too, so
  // the table agrees with the per-check run's conclusion.
  return state.outcome === OUTCOME.PASS ? "✓ pass" : "· neutral";
}

function markdownCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\n/g, " ")
    .slice(0, 350);
}

// Joins every transcript phase into a single block of <details>...`</details>`
// elements, one per phase, ready to append to the summary. Returns null (so
// the upstream .filter() drops it) when no phase produced an attempt at all --
// a check whose run was operational-error-only should not surface an empty
// collapsible that confuses a reader looking for the verdict's reasoning.
function transcriptsSection(state) {
  const sessions = state.transcriptSessions;
  const blocks = [
    formatTranscriptSection("Reviewer", sessions.main),
    formatTranscriptSection("Resolution judge", sessions.resolve),
    formatTranscriptSection("Dedup judge", sessions.dedup),
  ].filter(block => block !== "");
  if (blocks.length === 0) return null;
  return blocks.join("\n\n");
}
