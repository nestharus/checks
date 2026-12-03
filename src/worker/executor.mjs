import { writeFileSync } from "node:fs";

import { readCriteria } from "../criteria.mjs";
import {
  DEDUP_CLUSTER,
  DEDUP_MODEL,
  DEDUP_SCHEMA,
  RESOLUTION_SCHEMA,
  STATUS,
  OUTCOME,
  NEUTRAL_CAUSE,
  formatReviewComment,
  parseAddedLines,
} from "../parse.mjs";
import {
  formatHistorySection,
  formatResolutionSection,
  isSettled,
  validateResolutions,
} from "../history.mjs";
import { decodeAgentInvocation, evaluateCheck, resultPath, runClaude } from "../runner.mjs";
import { invocationCost, invocationDuration, totalCost, totalDuration } from "../metrics.mjs";

// The three transcript phases a check run can produce evidence for. Single
// source of truth for the transcriptSessions object keys and every
// recordAttempt() call site below -- a typo here would throw at runtime
// (`transcriptSessions["resolv"]` is undefined) instead of being caught
// statically.
const TRANSCRIPT_PHASE = { MAIN: "main", RESOLVE: "resolve", DEDUP: "dedup" };

/** Runs one check, including its independent resolution and deduplication judges. */
export function createCheckExecutor(config, deps, { queue, githubOps, reporter }) {
  const { evaluate = evaluateCheck, runAgent = runClaude } = deps;
  const {
    repoDir: REPO_DIR,
    tempDir: TEMP_DIR,
    provider: PROVIDER_IMPL,
    branding: BRANDING,
    schemaText: SCHEMA,
    prNumber: PR_NUMBER,
    headSha: HEAD_SHA,
  } = config;
  const { checkScopes: CHECK_SCOPES, threadsForScopedCheck, unchangedNote } = queue;
  const {
    markers: MARKERS,
    createCheckRun,
    isStillLiveHead,
    applyResolutions,
    postReview,
  } = githubOps;
  const { recordCostError, updateMasterBestEffort, completeCheckRun } = reporter;

  // The environment contract every CI agent invocation shares: traffic goes
  // wherever the provider sends it, the runner's own Claude settings are
  // excluded (`--setting-sources ""`, so a stray settings file on the runner
  // can't change what a check sees), the provider's coordinator-only secrets
  // never reach the child, and cost-lookup failures accumulate per check. The
  // local runner can invert the settings isolation -- see local.mjs.
  function agentEnvironment() {
    return {
      repoDir: REPO_DIR,
      tempDir: TEMP_DIR,
      provider: PROVIDER_IMPL,
      settingSources: "",
      onCostError: recordCostError,
    };
  }

  function runCheckAgent(options) {
    return runAgent({ ...options, ...agentEnvironment() });
  }

  function resolutionPromptFor(check, openThreads, scope) {
    const criteria = readCriteria(check, REPO_DIR);
    return [
      `You are resolving previously-flagged findings for the ${BRANDING.productName} "${check.name}" on a pull request.`,
      "",
      "For each previously-flagged issue below, decide whether it STILL APPLIES at the PR's current HEAD.",
      check.files === undefined ?
        "Read the current file at the flagged location if you need to. Read adjacent files only when needed."
      : `This check is scoped to ${check.files}; only matching changed files and threads are included, and no repository-reading tools are available.`,
      check.files === undefined ?
        "Do NOT modify files. You have read-only tools."
      : "Do NOT modify files.",
      "",
      "Set `resolved` to true ONLY in these cases:",
      "- The flagged code has been changed and now satisfies the check criteria.",
      "- The flagged lines were deleted outright.",
      "- The file was removed from the PR entirely (the change was reverted).",
      "- The check criteria file changed in this PR such that this is no longer a violation.",
      "",
      "Set `resolved` to false in all other cases, including:",
      "- The code was moved but still violates the criteria.",
      "- The violation was only partially addressed.",
      "- You are uncertain whether the issue is fixed.",
      "",
      "You must provide a non-empty `evidence` string for every entry. When resolving,",
      "explain concretely what changed; when not resolving, explain why the issue still applies.",
      "The resolution will be audited, so a missing or vague evidence field is rejected.",
      "",
      "## Review criteria",
      "",
      criteria,
      "",
      "## Previously flagged issues, still open",
      "",
      // PR scope, not review scope: this judge decides whether a past finding
      // still applies to the PR as a whole, so it must see every file the PR
      // touches. Handing it the incremental diff would make each file the
      // latest push skipped look like it had left the PR.
      formatResolutionSection(openThreads, parseAddedLines(scope.fullDiff)),
      "",
      "## Changed files",
      "",
      "```",
      scope.fullStat,
      "```",
      "",
      "## Diff",
      "",
      "```diff",
      scope.fullDiff,
      "```",
    ].join("\n");
  }

  function dedupPromptFor(check, checkThreads, accepted) {
    return [
      `You are deduplicating new review findings against already-flagged review threads for the ${BRANDING.productName} "${check.name}" on a pull request.`,
      "",
      "A new finding is a duplicate if it flags the same underlying issue as an existing comment, even if the",
      "wording, exact line, or file differs slightly (e.g. after a rebase shifted line numbers). This includes a",
      "comment marked (already resolved) -- a human dismissing a thread is a decision to drop that finding, not",
      "an invitation to re-raise it, so treat it as a duplicate too even though the underlying code is unchanged.",
      "Return the 0-based indices of new findings that duplicate an existing comment. Return an empty array if none do.",
      "",
      "## Existing comments",
      "",
      formatHistorySection(checkThreads),
      "",
      "## New findings",
      "",
      accepted.map((s, index) => `${index}. ${s.file}:${s.line} -- ${s.comment}`).join("\n"),
    ].join("\n");
  }

  // The check's own review. Everything it needs -- prompt construction, the
  // agent invocation, the structured-output retry, and diff validation -- lives
  // in runner.mjs and is shared verbatim with the local runner; this wrapper
  // only supplies the GitHub-side inputs (the rendered review-thread history)
  // and the CI environment contract.
  // Independent judgment of whether each previously-open thread still applies,
  // run as its own agent invocation on the check's own model -- deciding this
  // requires applying the check's own criteria to the code at HEAD, which is
  // exactly the check's own competence, not a narrow textual comparison like
  // judgeDuplicates. Runs concurrently with invokeClaude() in runCheck() so it
  // adds no wall-clock, and (unlike the main review) is applied regardless of
  // whether the check's own run this time comes back neutral.
  //
  // Fails CLOSED, the opposite of judgeDuplicates: any CLI, parsing, or
  // validation error resolves nothing. A missed resolution just leaves a stale
  // comment for a human to dismiss; a wrongly-resolved one silently buries a
  // real unfixed issue.
  //
  // `recordAttempt`, when provided, lets the caller attach this attempt's
  // session/transcript to the per-phase evidence block in the check-run
  // summary.
  async function judgeResolutions(check, openThreads, recordAttempt) {
    if (openThreads.length === 0) return { resolutions: [], error: null, cost: 0, duration: 0 };
    const scope = CHECK_SCOPES.get(check.slug);

    const invocation = await runCheckAgent({
      slug: check.slug,
      suffix: "resolve",
      model: check.model,
      cluster: check.cluster,
      schemaText: JSON.stringify(RESOLUTION_SCHEMA),
      promptText: resolutionPromptFor(check, openThreads, scope),
      toolsDisabled: check.files !== undefined,
    });
    recordAttempt("Resolution judge", invocation);
    const decoded = decodeAgentInvocation(invocation, {
      label: "Resolution judge",
    });
    if (!decoded.ok) {
      return {
        resolutions: [],
        error: decoded.error,
        cost: invocationCost(invocation),
        duration: invocationDuration(invocation),
      };
    }

    const resolutions = validateResolutions(decoded.resultObject.resolutions, openThreads);
    return {
      resolutions,
      raw: decoded.resultObject.resolutions ?? [],
      error: null,
      cost: invocationCost(invocation),
      duration: invocationDuration(invocation),
    };
  }

  // Cheap second pass: the check's own agent is told about open threads so it
  // mostly self-avoids repeats, but that's a prompt instruction, not a
  // guarantee. This is the enforced backstop, run only when there is something
  // to compare -- a fixed cheap model judging semantic (not just positional)
  // overlap against the existing open comments. Fails open (keeps every
  // finding) on any CLI or parsing error, since a missed duplicate just costs
  // one redundant comment while a false drop would silently swallow a real one.
  //
  // `recordAttempt`, when provided, lets the caller attach this attempt's
  // session/transcript to the per-phase evidence block in the check-run
  // summary.
  async function judgeDuplicates(check, checkThreads, accepted, recordAttempt) {
    if (accepted.length === 0 || checkThreads.length === 0)
      return { accepted, cost: 0, duration: 0 };

    const invocation = await runCheckAgent({
      slug: check.slug,
      suffix: "dedup",
      model: DEDUP_MODEL,
      cluster: DEDUP_CLUSTER,
      schemaText: JSON.stringify(DEDUP_SCHEMA),
      promptText: dedupPromptFor(check, checkThreads, accepted),
      toolsDisabled: check.files !== undefined,
    });
    recordAttempt("Dedup judge", invocation);
    const decoded = decodeAgentInvocation(invocation, {
      label: "Duplicate judge",
    });
    if (!decoded.ok) {
      return {
        accepted,
        cost: invocationCost(invocation),
        duration: invocationDuration(invocation),
      };
    }

    const duplicateIndices = new Set(
      Array.isArray(decoded.resultObject.duplicate_indices) ?
        decoded.resultObject.duplicate_indices
      : [],
    );
    return {
      accepted: accepted.filter((_, index) => !duplicateIndices.has(index)),
      cost: invocationCost(invocation),
      duration: invocationDuration(invocation),
    };
  }

  // Runs the deduplication backstop and formats the survivors as postable review
  // comments tagged with this check's marker (so a future run can recognize
  // them). Only called when the check's own verdict is non-neutral, since a
  // neutral run has no new findings to dedup or post.
  //
  // `recordAttempt`, when provided, is forwarded to the dedup judge so the
  // invocation's transcript reaches the per-phase evidence block.
  async function applyFindings(check, checkThreads, result, recordAttempt) {
    const dedup = await judgeDuplicates(check, checkThreads, result.accepted, recordAttempt);
    const dedupDropped = result.accepted.length - dedup.accepted.length;
    const comments = dedup.accepted.map(suggestion => {
      const comment = formatReviewComment(suggestion);
      return { ...comment, body: MARKERS.append(comment.body, check.slug) };
    });

    return {
      ...result,
      // The surviving findings, unformatted, for a summary that lists them
      // itself when inline comments are off.
      findings: dedup.accepted,
      comments,
      dedupDropped,
      cost: totalCost([result.cost, dedup.cost]),
      duration: totalDuration([result.duration, dedup.duration]),
    };
  }

  return async function runCheck(state, rawThreadNodes) {
    const { check } = state;
    state.status = STATUS.RUNNING;
    state.note = `${check.description} Agent is reviewing changed lines.`;

    const checkScope = CHECK_SCOPES.get(check.slug);
    const checkThreads = threadsForScopedCheck(rawThreadNodes, check);
    const openThreads = checkThreads.filter(thread => !isSettled(thread));

    // Per-phase transcript evidence for the check-run summary's collapsible
    // section. Each entry is { phase, sessions:[{label,sessionId,text}] };
    // the summary builds one <details> per phase so a reviewer can drill into
    // the agent's reasoning without scrolling past the dedup tally above it.
    // Initialized per phase so calls can append without one phase's failure
    // (e.g. resolution judge skipping on zero open threads) hiding the others.
    const transcriptSessions = {
      [TRANSCRIPT_PHASE.MAIN]: [],
      [TRANSCRIPT_PHASE.RESOLVE]: [],
      [TRANSCRIPT_PHASE.DEDUP]: [],
    };
    const recordAttempt = (phase, label, invocation) => {
      transcriptSessions[phase].push({
        label,
        sessionId: invocation.sessionId,
        // The provider-reported cost is what the check-run summary carries
        // for this attempt; threading it (and how it was measured) onto each
        // session record lets the summary header show it next to the session
        // id, alongside the per-event projection it already shows.
        cost: invocation.cost,
        costLabel: invocation.costLabel,
        // `transcript` is the parsed array of raw JSONL lines; rejoined the
        // same way runClaude() (could have) so the on-disk bytes and the in-
        // summary bytes agree at the byte level minus trailing-newline noise.
        text: invocation.transcript.join("\n"),
      });
    };

    // Hoisted out of the try block so a throw partway through (e.g. a stale-head
    // abort, or a GitHub mutation failure) still lets the catch below report
    // whatever agent phases actually ran, instead of the neutral fallback
    // silently reporting zero cost/duration for spend that already happened.
    let initialResult = null;
    let judgment = null;
    let result = null;

    try {
      // Inside the try, not before it: creating the per-check run is a GitHub
      // write like any other, so a failure here has to neutral out this one
      // check rather than throw out of runPool and abandon every other check. The
      // completeCheckRun call below is skipped when it leaves checkRunId null.
      const run = await createCheckRun(check);
      state.checkRunId = run.id;
      await updateMasterBestEffort();

      // Independent of each other by design: the resolution judge answers "do
      // this check's past findings still apply", the main agent answers "does
      // this diff introduce a new violation". Running them concurrently costs
      // no extra wall-clock and means a resolution still lands even if the
      // main agent's run this time comes back neutral.
      [initialResult, judgment] = await Promise.all([
        checkScope.diff === "" ?
          Promise.resolve({
            outcome: OUTCOME.PASS,
            reason: unchangedNote(check),
            accepted: [],
            proseFallbacks: [],
            rejected: [],
            cost: 0,
            duration: 0,
          })
        : evaluate({
            check,
            diff: checkScope.diff,
            stat: checkScope.stat,
            addedLines: parseAddedLines(checkScope.diff),
            schemaText: SCHEMA,
            historySection: formatHistorySection(checkThreads),
            productName: BRANDING.productName,
            onAttempt: (label, invocation) =>
              recordAttempt(TRANSCRIPT_PHASE.MAIN, label, invocation),
            ...agentEnvironment(),
          }),
        judgeResolutions(check, openThreads, (label, invocation) =>
          recordAttempt(TRANSCRIPT_PHASE.RESOLVE, label, invocation),
        ),
      ]);

      // Both agent calls above can each take minutes -- re-check the live head
      // immediately before the first GitHub mutation (resolving/dismissing
      // threads) rather than trusting the one-time check the top-level try
      // block made before this check even started. See isStillLiveHead().
      if (!(await isStillLiveHead())) {
        throw new Error(
          `PR #${PR_NUMBER} head moved on from ${HEAD_SHA} during this check's run; aborting before mutating threads`,
        );
      }

      const resolutionOutcome = await applyResolutions(check, checkThreads, openThreads, judgment);

      result = initialResult;
      if (result.outcome !== OUTCOME.NEUTRAL) {
        result = await applyFindings(check, checkThreads, result, (label, invocation) =>
          recordAttempt(TRANSCRIPT_PHASE.DEDUP, label, invocation),
        );
        if (result.outcome === OUTCOME.FAIL && result.comments.length === 0) {
          // Every accepted suggestion turned out to duplicate an already-flagged
          // comment (open or dismissed) -- nothing new was posted, so the check
          // found no new violation. The still-open reconciliation below turns
          // this back to FAIL if any of those duplicates are still actionable;
          // otherwise a dismissed or resolved finding must not leave the check
          // in a flagged state with no comment a human can act on.
          result = {
            ...result,
            outcome: OUTCOME.PASS,
            reason: `No new violations in this diff: all ${result.dedupDropped} finding(s) were already flagged on this PR.`,
          };
        } else if (result.outcome === OUTCOME.FAIL && result.comments.length > 0) {
          // applyFindings() just made its own Claude call (the dedup judge), so
          // re-check the live head again rather than trusting the check made
          // before applyResolutions above.
          if (!(await isStillLiveHead())) {
            throw new Error(
              `PR #${PR_NUMBER} head moved on from ${HEAD_SHA} during this check's run; aborting before posting a review`,
            );
          }
          try {
            await postReview(check, result);
          } catch (error) {
            // Preserve the cost/duration already spent on the main review and
            // dedup judge above -- a failure to post shouldn't erase spend that
            // already happened.
            result = {
              outcome: OUTCOME.NEUTRAL,
              // A rejected review POST can mean rate limiting as well as a bad
              // payload, so every API failure here is infrastructure.
              cause: NEUTRAL_CAUSE.INFRASTRUCTURE,
              error: `Could not post review: ${error.message}`,
              cost: result.cost,
              duration: result.duration,
            };
          }
        }
      }
      result = {
        ...result,
        ...resolutionOutcome,
        stillOpenCount: openThreads.length - resolutionOutcome.resolvedOpenCount,
      };
      // A thread the resolution judge left open counts as a live issue even
      // when this run's own review passed or errored -- otherwise a check could
      // go green while its own unresolved comments still sit on the PR.
      // The reason is rewritten too: leaving a PASS reason on a flagged row
      // reads as a contradiction. An operational error (outcome "neutral")
      // stays neutral regardless -- an error is never a pass, and its own
      // error text is more useful than this one.
      if (result.outcome === OUTCOME.PASS && result.stillOpenCount > 0) {
        result.outcome = OUTCOME.FAIL;
        result.reason = `No new violations in this diff, but ${result.stillOpenCount} previously-flagged issue(s) from this check are still open on this PR.`;
      }

      writeFileSync(
        resultPath(TEMP_DIR, check.slug, "result.json"),
        `${JSON.stringify(result, null, 2)}\n`,
      );
      writeFileSync(
        resultPath(TEMP_DIR, check.slug, "resolutions.json"),
        `${JSON.stringify(judgment.raw ?? [], null, 2)}\n`,
      );
      state.result = result;
      state.outcome = result.outcome;
      state.cause =
        result.outcome === OUTCOME.NEUTRAL ? (result.cause ?? NEUTRAL_CAUSE.INFRASTRUCTURE) : null;
      state.status = STATUS.COMPLETE;
      state.cost = totalCost([result.cost, judgment.cost]);
      state.durationMs = totalDuration([result.duration, judgment.duration]);
      // Attach the per-phase transcript evidence so completeCheckRun can render
      // the collapsible reviewer's-transcript section below the existing
      // summary lines. Empty phases are intentional: a phase that didn't run
      // is omitted from the section by formatTranscriptSection's own filter.
      state.transcriptSessions = transcriptSessions;
      state.note = result.outcome === OUTCOME.NEUTRAL ? result.error : result.reason;
    } catch (error) {
      state.result = {
        outcome: OUTCOME.NEUTRAL,
        cause: NEUTRAL_CAUSE.INFRASTRUCTURE,
        error: error.message ?? String(error),
      };
      state.outcome = OUTCOME.NEUTRAL;
      state.cause = NEUTRAL_CAUSE.INFRASTRUCTURE;
      state.status = STATUS.COMPLETE;
      state.note = state.result.error;
      // The throw can land after the agent phases already ran (e.g. a
      // stale-head abort or a GitHub mutation failure) -- report whatever
      // spend actually happened instead of silently zeroing it out. `result`
      // (post-dedup, if applyFindings ran) supersedes `initialResult` when
      // present since dedup's cost/duration are already folded into it.
      state.cost = totalCost([(result ?? initialResult)?.cost, judgment?.cost]);
      state.durationMs = totalDuration([(result ?? initialResult)?.duration, judgment?.duration]);
      // Same reasoning as the cost/duration preservation above: whatever
      // phases ran before the throw already produced transcript evidence, and
      // a stale-head abort or mutation failure is exactly when a reader most
      // needs to see what the agent did. transcriptSessions is populated
      // in-place by recordAttempt() as each phase completes, so it already
      // reflects everything that ran regardless of where the throw landed.
      state.transcriptSessions = transcriptSessions;
    }

    if (state.checkRunId === null) {
      // createCheckRun never returned an id (it exhausted its retries), so
      // there is no per-check run to publish this outcome on -- the aggregate
      // table row is the only place a reader will see it. Say why, rather than
      // leaving a bare API error in a row whose check never appeared on the PR.
      state.note = `Could not create check run: ${state.note}`;
    } else {
      try {
        await completeCheckRun(state);
      } catch (error) {
        // Keep the master current even if an individual check-run update failed.
        state.outcome = OUTCOME.NEUTRAL;
        state.cause = NEUTRAL_CAUSE.INFRASTRUCTURE;
        state.note = `Could not complete check run: ${error.message}`;
      }
    }
    await updateMasterBestEffort();
  };
}
