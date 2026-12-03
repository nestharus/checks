// Reads the provider-resolved cost off a finished agent invocation. runClaude
// attaches it (see there): under Weave Router it is the committed per-session
// total from the router's own telemetry, otherwise the CLI's client-reported
// estimate. A direct passthrough -- every provider guarantees `cost` is either
// null (lookup couldn't produce a number, or was never attempted) or a finite
// number, so this never needs to re-validate that. Null is never collapsed to
// 0, exactly as invocationDuration() does for a missing duration. The total is
// summed across all agent phases by totalCost().
export function invocationCost(invocation) {
  return invocation.cost;
}

// Reads duration_ms off an agent invocation's parsed `cli` object. This
// mirrors invocationCost so that partial failures still contribute
// wall-clock time to the summary. Inlined rather than sharing a
// metric-key helper: duration_ms is the only field this shape is used for.
export function invocationDuration(invocation) {
  const cli = invocation.cli;
  if (cli === null) return null;
  return typeof cli.duration_ms === "number" ? cli.duration_ms : null;
}

// Sums the numeric, finite values in `values`, treating `null` as "unknown"
// rather than "zero": if any entry is null, the whole sum is unknown (null)
// rather than silently reporting a partial total as if it were complete.
// Non-numeric, non-null entries (undefined, NaN) are skipped -- those only
// arise from an agent phase that legitimately didn't run and already
// reports an explicit 0 elsewhere, not from a missing measurement.
function sumFiniteNumbers(values) {
  let sum = 0;
  for (const v of values) {
    if (v === null) return null;
    if (typeof v === "number" && Number.isFinite(v)) sum += v;
  }
  return sum;
}

// Sums cost across the agent calls a single check ran. Accepts an array of
// numeric cost values and returns the rounded-down USD total, or null
// (unknown) if any contributing invocation's cost couldn't be read --
// see sumFiniteNumbers().
export function totalCost(values) {
  const sum = sumFiniteNumbers(values);
  if (sum === null) return null;
  // Round to 4 dp -- dollars that small don't render meaningfully below two
  // places anyway, but the aggregation needs extra precision so a dozen checks
  // don't drift by a penny. The display formatter below rounds again to 2dp.
  return Math.round(sum * 10000) / 10000;
}

// Sums duration across the agent calls a single check ran. Returns null
// (unknown) if any contributing invocation's duration couldn't be read --
// see sumFiniteNumbers().
export function totalDuration(values) {
  const sum = sumFiniteNumbers(values);
  return sum === null ? null : Math.round(sum);
}

export function formatUsd(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `$${value.toFixed(2)}`;
}

export function formatDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) {
    const tenths = seconds.toFixed(1);
    // toFixed(1) can round up to "60.0" at the boundary (e.g. 59995ms),
    // which would render as "60.0s" instead of rolling into a minute.
    return tenths === "60.0" ? "1m0s" : `${tenths}s`;
  }
  const totalSeconds = Math.round(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  const remainder = totalSeconds % 60;
  return `${minutes}m${remainder}s`;
}
