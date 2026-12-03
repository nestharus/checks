import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatDuration, formatUsd, totalCost, totalDuration } from "./metrics.mjs";

describe("cost and duration arithmetic", () => {
  it("propagates an unknown component through a sum", () => {
    assert.equal(totalCost([0.1, 0.2]), 0.3);
    assert.equal(totalCost([0.1, null]), null);
    assert.equal(totalDuration([100, 250]), 350);
    assert.equal(totalDuration([null, 250]), null);
  });

  it("renders unknown metrics as an em dash", () => {
    assert.equal(formatUsd(null), "—");
    assert.equal(formatUsd(1.235), "$1.24");
    assert.equal(formatDuration(null), "—");
    assert.equal(formatDuration(0), "—");
    assert.equal(formatDuration(450), "450ms");
    assert.equal(formatDuration(59995), "1m0s");
    assert.equal(formatDuration(90000), "1m30s");
  });
});
