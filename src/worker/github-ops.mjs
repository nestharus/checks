import { childCheckRunName } from "../branding.mjs";
import { CHECK_RUN_STATUS, HTTP_METHOD, REVIEW_EVENT } from "../parse.mjs";
import {
  extractThreadsPage,
  isSettled,
  markerCodec,
  RESOLUTION_REPLY_PREFIX,
  REVIEW_THREADS_QUERY,
  reviewsToDismiss,
  reviewsToHide,
} from "../history.mjs";
import { isRetryableGraphQLBody, requestWithRetry, truncateBody } from "../githubapi.mjs";

/** Performs the worker's GitHub operations using the shared retry policy. */
export function createGitHubOperations(config, { fetchFn = fetch, sleepFn } = {}) {
  const {
    token: TOKEN,
    repository: REPOSITORY,
    prNumber: PR_NUMBER,
    headSha: HEAD_SHA,
    branding: BRANDING,
  } = config;
  const MARKERS = markerCodec(BRANDING.markerPrefix);
  const transport = { fetchFn, ...(sleepFn === undefined ? {} : { sleepFn }) };

  // Every GitHub REST call in this file goes through here, so the retry policy
  // in githubapi.mjs applies uniformly -- a 503 on any single call is survivable
  // rather than terminal. See that module for why 5xx retries are safe even on
  // the non-idempotent POSTs below.
  async function github(method, apiPath, body) {
    const response = await requestWithRetry(
      `${config.apiUrl}/${apiPath}`,
      {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      { label: `${method} ${apiPath}`, ...transport },
    );
    if (!response.ok) {
      throw new Error(
        `${method} ${apiPath}: ${response.status} ${truncateBody(response.text)} (after ${response.attempts} attempt(s))`,
      );
    }
    if (response.text === "") return null;
    try {
      return JSON.parse(response.text);
    } catch (error) {
      // A 2xx whose body isn't JSON means GitHub served something other than the
      // API (an edge/proxy page). Say so, with the status and a bounded excerpt
      // -- a bare `SyntaxError: Unexpected token '<'` names neither the call nor
      // the reason.
      throw new Error(
        `${method} ${apiPath}: ${response.status} response was not valid JSON (${error.message}): ${truncateBody(response.text)}`,
      );
    }
  }

  // Thread history and resolution live only in GraphQL -- REST has no
  // review-thread-resolved field and no resolve mutation.
  //
  // GraphQL needs body-level retry classification on top of the shared status
  // classification: GitHub answers several of its own internal failures with
  // HTTP 200 and an `errors` payload, so a status-only rule would treat an
  // outage as a permanent answer (see isRetryableGraphQLBody).
  async function graphql(query, variables, label = "POST graphql") {
    const response = await requestWithRetry(
      config.graphqlUrl,
      {
        method: HTTP_METHOD.POST,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query, variables }),
      },
      { label, shouldRetryResponse: isRetryableGraphQLBody, ...transport },
    );
    let json;
    try {
      json = JSON.parse(response.text);
    } catch (error) {
      throw new Error(
        `${label}: ${response.status} response was not valid JSON (${error.message}): ${truncateBody(response.text)}`,
      );
    }
    if (!response.ok || json.errors) {
      throw new Error(
        `${label}: ${response.status} ${truncateBody(JSON.stringify(json.errors ?? json))} (after ${response.attempts} attempt(s))`,
      );
    }
    return json.data;
  }

  async function fetchLivePRHeadSha() {
    const pr = await github(HTTP_METHOD.GET, `repos/${REPOSITORY}/pulls/${PR_NUMBER}`);
    return pr.head.sha;
  }

  // Guards the two GitHub-mutating actions in runCheck -- resolving/dismissing
  // threads and posting a review -- against a PR push landing mid-run. A single
  // check invocation can take minutes, so the one-time liveHeadSha check made
  // at startup (see the top-level try block) is not enough by itself: by the time a check
  // actually resolves a thread or posts a review, a newer push may have already
  // moved the PR's head. Re-checking immediately before each mutation means a
  // stale run never dismisses/resolves threads or posts a review for a PR state
  // that no longer exists.
  async function isStillLiveHead() {
    const liveHeadSha = await fetchLivePRHeadSha();
    return liveHeadSha === HEAD_SHA;
  }

  async function fetchAllReviewThreads() {
    const [owner, repo] = REPOSITORY.split("/");
    const nodes = [];
    let after = null;
    for (;;) {
      const data = await graphql(
        REVIEW_THREADS_QUERY,
        {
          owner,
          repo,
          number: Number(PR_NUMBER),
          after,
        },
        "POST graphql (reviewThreads)",
      );
      const page = extractThreadsPage(data);
      nodes.push(...page.nodes);
      if (!page.pageInfo.hasNextPage) break;
      after = page.pageInfo.endCursor;
    }
    return nodes;
  }

  async function resolveThread(threadId) {
    await graphql(
      "mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }",
      { id: threadId },
      "POST graphql (resolveReviewThread)",
    );
  }

  // Requires the App to be allowed to dismiss reviews on this branch -- some
  // branch-protection configs restrict dismissal to admins/a named list. A
  // denial here is caught by the caller and surfaced as a history error rather
  // than failing the check.
  async function dismissReview(reviewId) {
    await github(
      HTTP_METHOD.PUT,
      `repos/${REPOSITORY}/pulls/${PR_NUMBER}/reviews/${reviewId}/dismissals`,
      {
        message: "All issues flagged in this review have been resolved.",
        event: REVIEW_EVENT.DISMISS,
      },
    );
  }

  // Minimizes the review SUMMARY (the comment GitHub renders at the top of the
  // thread list with the reasoning sentence `**<check-run name>**`).
  // PullRequestReview implements GitHub's Minimizable interface, so the review's
  // own GraphQL id is the subjectId -- no parallel IssueComment lookup needed.
  // `classifier: RESOLVED` matches the "3-dot -> Hide -> Resolved" UI: the
  // summary collapses to "Marked as resolved" exactly like a hidden thread.
  async function minimizeReview(reviewGraphqlId) {
    await graphql(
      "mutation($id: ID!, $c: ReportedContentClassifiers!) { minimizeComment(input: { subjectId: $id, classifier: $c }) { minimizedComment { isMinimized } } }",
      { id: reviewGraphqlId, c: "RESOLVED" },
      "POST graphql (minimizeComment)",
    );
  }

  function checkRunPath(id) {
    return `repos/${REPOSITORY}/check-runs/${id}`;
  }

  async function createCheckRun(check) {
    return github(HTTP_METHOD.POST, `repos/${REPOSITORY}/check-runs`, {
      name: childCheckRunName(BRANDING, check),
      head_sha: HEAD_SHA,
      external_id: `${config.runId}/${check.slug}`,
      status: CHECK_RUN_STATUS.IN_PROGRESS,
      details_url: `${config.serverUrl}/${REPOSITORY}/actions/runs/${config.runId}`,
      output: {
        title: `Running ${check.name}`,
        summary: check.description,
      },
    });
  }

  // Runs an awaitable application-level mutation and records any failure under
  // `historyErrors` tagged with `errorLabel`. Returns true on success so the
  // caller can perform its own side effect (push to a tally, increment a
  // counter) only when the mutation actually took effect -- a failed mutation
  // silently skipping its tally update would let the dedup judge or summary
  // treat an unaddressed thread/review as resolved/minimized. Used by every
  // "best-effort" PR mutation in applyResolutions: post-reply, resolve thread,
  // dismiss review, minimize review.
  async function attemptHistory(operation, errorLabel, historyErrors) {
    try {
      await operation();
      return true;
    } catch (error) {
      historyErrors.push(`${errorLabel}: ${error.message ?? error}`);
      return false;
    }
  }

  // Applies the resolution judge's verdict: posts an audit reply on each thread
  // being resolved (so the resolution is explained and traceable, not a silent
  // disappearance), resolves it via GraphQL, and dismisses any review left with
  // nothing unresolved. Runs UNCONDITIONALLY in runCheck -- independent of the
  // check's own verdict this run -- so a fixed issue still gets resolved even
  // when the main review came back neutral. Best-effort: one resolve/dismiss
  // failure is recorded as a history error, not fatal to the check.
  async function applyResolutions(check, checkThreads, openThreads, judgment) {
    const historyErrors = [];
    const threadById = new Map(checkThreads.map(t => [t.threadId, t]));
    const openIds = new Set(openThreads.map(t => t.threadId));
    // GitHub may refuse resolveReviewThread even after this check posted its
    // audit reply. Re-attempt the mutation on every run, but never re-post the
    // same reply or ask the judge the same question again.
    const resolutionRetries = checkThreads
      .filter(thread => thread.resolutionReplied && !thread.isResolved)
      .map(thread => ({
        threadId: thread.threadId,
        evidence: "Previously judged resolved by this check.",
      }));
    const resolutions = [...judgment.resolutions, ...resolutionRetries];
    // Track only IDs whose resolveThread actually succeeded. reviewsToDismiss
    // and reviewsToHide honor this set, so a failed mutation keeps the parent
    // review visible. `resolvedOpenIds` counts only findings judged this run;
    // an already-replied thread is a retry, not a new still-open finding.
    const resolvedIds = [];
    const resolvedOpenIds = [];

    for (const { threadId, evidence } of resolutions) {
      // The caller already validated HEAD wasn't stale before applyResolutions
      // was entered, but the resolution judge above may have produced many
      // threads and each reply/resolve mutation is a live HTTP call -- a push
      // landing mid-loop would otherwise resolve/dismiss against a head that
      // no longer matches this check run. Aborting on any move keeps a stale
      // run from leaving marks on a newer PR's review threads. The small
      // added cost (`fetchLivePRHeadSha` makes one extra REST call per
      // resolution) only fires when the loop runs.
      if (await threadSafeStale()) break;
      const thread = threadById.get(threadId);
      // Comment-less threads can't receive an audit reply but still resolve.
      // A retry target already has its audit reply, so don't post a duplicate.
      // Best-effort: a reply failure is recorded but the resolve proceeds,
      // since an unexplained resolution is better than none.
      if (thread?.commentId != null && !thread.resolutionReplied) {
        await attemptHistory(
          () => postResolutionReply(check, thread, evidence),
          `reply ${thread.commentId}`,
          historyErrors,
        );
      }
      if (await threadSafeStale()) break;
      if (
        await attemptHistory(() => resolveThread(threadId), `resolve ${threadId}`, historyErrors)
      ) {
        resolvedIds.push(threadId);
        if (openIds.has(threadId)) resolvedOpenIds.push(threadId);
      }
    }

    const dismissIds = reviewsToDismiss(checkThreads, resolvedIds);
    // Successful dismissals only feed reviewsToHide below; failed/skipped
    // dismissals stay in `dismissIds` for history-error accounting but not
    // for hide targeting -- minimizing a summary whose state isn't actually
    // DISMISSED would leak that this run is about to do the dismiss.
    const dismissedThisRun = [];
    for (const reviewId of dismissIds) {
      if (await threadSafeStale()) break;
      if (
        await attemptHistory(
          () => dismissReview(reviewId),
          `dismiss review ${reviewId}`,
          historyErrors,
        )
      ) {
        dismissedThisRun.push(reviewId);
      }
    }

    // Hide review summaries that are fully resolved. reviewsToHide folds in two
    // independent qualifying paths (see its own doc comment): primarily, any
    // review with every one of this check's threads resolved -- regardless of
    // review state, so a COMMENTED review (what postReview() always creates,
    // and what dismissReview() can never touch) still gets hidden -- plus, as a
    // secondary path, reviews dismissed on THIS run (dismissedThisRun) or a
    // PRIOR run whose minimize step silently failed. Each minimize is
    // best-effort: a single failure must not block the rest, and for the
    // dismissed path a failure does not unsay the dismiss (the review state is
    // already DISMISSED on GitHub; only its visibility remains). resolvedIds is
    // passed through so a review whose last open thread was just resolved THIS
    // run (not yet reflected in checkThreads' start-of-run isResolved snapshot)
    // still qualifies via the primary path instead of waiting for a later run.
    const hideTargets = reviewsToHide(checkThreads, dismissedThisRun, resolvedIds);
    let hiddenCount = 0;
    for (const { reviewId, reviewGraphqlId } of hideTargets) {
      if (await threadSafeStale()) break;
      if (
        await attemptHistory(
          () => minimizeReview(reviewGraphqlId),
          `hide review ${reviewId}`,
          historyErrors,
        )
      ) {
        hiddenCount += 1;
      }
    }

    return {
      resolvedCount: resolvedIds.length,
      resolvedOpenCount: resolvedOpenIds.length,
      dismissedCount: dismissedThisRun.length,
      hiddenCount,
      historyErrors,
      resolutionError: judgment.error,
    };
  }

  // Wrap isStillLiveHead so the per-mutation loop in applyResolutions is
  // reversible at any point: a stale head returns true (meaning "stop the
  // loop") without throwing, because the caller still has to record the
  // outcome it produced up to that point. The throw in runCheck below
  // happens once, at the first mutation, to abandon the whole check on a
  // stale head -- this helper is for in-loop reuse where throwing would
  // skip the summary writing.
  async function threadSafeStale() {
    try {
      return !(await isStillLiveHead());
    } catch {
      // Treat a transient GitHub error as "still live" rather than aborting:
      // a flapping PR fetch mid-run is more likely than a real head move,
      // and the destructiveness of stopping on it (missed resolutions) is
      // higher than the destructiveness of continuing (one extra resolve
      // against a momentarily-stale head).
      return false;
    }
  }

  // Posts a reply on the opening comment of a thread about to be resolved,
  // carrying the judge's own evidence so the resolution is auditable rather
  // than a silent disappearance. GitHub collapses resolved threads, so without
  // this a reviewer has no way to see why something was marked done. The reply
  // carries the check marker only as a trailing tag -- threadsForCheck reads
  // the thread's FIRST comment, so a reply never registers as a new thread.
  // Best-effort: a failure is recorded by the caller and the resolve proceeds.
  async function postResolutionReply(check, thread, evidence) {
    await github(
      HTTP_METHOD.POST,
      `repos/${REPOSITORY}/pulls/${PR_NUMBER}/comments/${thread.commentId}/replies`,
      {
        body: MARKERS.append(
          `${RESOLUTION_REPLY_PREFIX}${childCheckRunName(BRANDING, check)}.**\n\n${evidence}`,
          check.slug,
        ),
      },
    );
  }

  async function postReview(check, result) {
    if (result.comments.length === 0) return;
    // GitHub rejects a review whose line comments omit `side` (and multi-line
    // comments omit `start_side`). All the comments here anchor to the PR's
    // HEAD (= the check's `commit_id` and RIGHT in line-colloquial terms), so
    // stamp both to RIGHT explicitly on every one -- including multi-line
    // suggestions whose start_line differs from line.
    const comments = result.comments.map(comment => ({
      ...comment,
      side: "RIGHT",
      ...(comment.start_line !== undefined ? { start_side: "RIGHT" } : {}),
    }));
    await github(HTTP_METHOD.POST, `repos/${REPOSITORY}/pulls/${PR_NUMBER}/reviews`, {
      commit_id: HEAD_SHA,
      // Use a COMMENT review so the check run's own conclusion, rather than
      // GitHub's separate review-approval gate, controls merge requirements.
      event: REVIEW_EVENT.COMMENT,
      body: `**${childCheckRunName(BRANDING, check)}**\n\n${result.reason}`,
      comments,
    });
  }

  return {
    github,
    markers: MARKERS,
    checkRunPath,
    createCheckRun,
    fetchAllReviewThreads,
    isStillLiveHead,
    applyResolutions,
    postReview,
  };
}
