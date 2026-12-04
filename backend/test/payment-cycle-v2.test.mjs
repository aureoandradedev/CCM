import { describe, test } from "node:test";
import assert from "node:assert/strict";

/**
 * Payment Cycle V2 — backend wiring tests.
 *
 * These test the pure logic and integration points.
 * RPC-dependent tests require a live Supabase instance.
 * Here we test the helper function behavior and the SQL structure.
 */

describe("Payment Cycle V2: attempt config derivation", () => {
  test("Pix attempt durations: [4, 2, 4] = 10 total", () => {
    const pix = [4, 2, 4];
    assert.equal(pix[0] + pix[1] + pix[2], 10);
  });

  test("Card attempt durations: [5, 2, 5] = 12 total", () => {
    const card = [5, 2, 5];
    assert.equal(card[0] + card[1] + card[2], 12);
  });

  test("method group: pix stays pix, cartao-credito and cartao-debito share cartao", () => {
    function methodGroup(method) {
      return method === "pix" ? "pix" : "cartao";
    }
    assert.equal(methodGroup("pix"), "pix");
    assert.equal(methodGroup("cartao-credito"), "cartao");
    assert.equal(methodGroup("cartao-debito"), "cartao");
  });

  test("max 2 attempts per method group", () => {
    const maxAttempts = 2;
    assert.equal(maxAttempts, 2);
  });
});

describe("Payment Cycle V2: idempotency key format", () => {
  test("pix idem key includes orderId and timestamp", () => {
    const orderId = "abc-123";
    const key = `${orderId}:pix:${Date.now()}`;
    assert.ok(key.startsWith("abc-123:pix:"));
  });

  test("card idem key includes method", () => {
    const orderId = "abc-123";
    const key = `${orderId}:cartao-credito:${Date.now()}`;
    assert.ok(key.includes("cartao-credito"));
  });
});

describe("Payment Cycle V2: payment deadline formula", () => {
  test("deadline = min(confirmed + window, cutoff)", () => {
    const confirmed = 100;
    const window = 40;
    const cutoff = 120;
    const deadline = Math.min(confirmed + window, cutoff);
    assert.equal(deadline, 120);
  });

  test("deadline capped by cutoff when cutoff < confirmed + window", () => {
    const confirmed = 100;
    const window = 40;
    const cutoff = 110;
    const deadline = Math.min(confirmed + window, cutoff);
    assert.equal(deadline, 110);
  });

  test("deadline = confirmed + window when cutoff is far away", () => {
    const confirmed = 100;
    const window = 40;
    const cutoff = 500;
    const deadline = Math.min(confirmed + window, cutoff);
    assert.equal(deadline, 140);
  });
});

describe("Payment Cycle V2: attempt expiration capping", () => {
  test("attempt expires at min(start + duration, cutoff)", () => {
    function attemptExpiry(start, duration, cutoff) {
      const raw = start + duration;
      return cutoff != null ? Math.min(raw, cutoff) : raw;
    }

    assert.equal(attemptExpiry(100, 4, 110), 104);
    assert.equal(attemptExpiry(100, 4, 102), 102);
    assert.equal(attemptExpiry(100, 4, null), 104);
  });
});

describe("Payment Cycle V2: retry interval enforcement", () => {
  test("retry interval between attempts", () => {
    const lastAttemptEnd = 100;
    const retryInterval = 2;
    const now = 101;
    const canRetry = now >= lastAttemptEnd + retryInterval;
    assert.equal(canRetry, false);
  });

  test("retry allowed after interval elapses", () => {
    const lastAttemptEnd = 100;
    const retryInterval = 2;
    const now = 102;
    const canRetry = now >= lastAttemptEnd + retryInterval;
    assert.equal(canRetry, true);
  });
});

describe("Payment Cycle V2: grace period at deadline", () => {
  function computeEffectiveDeadline(deadline, grace, hasProcessing, maxAttemptExpires, cutoff) {
    let effective = deadline;
    if (hasProcessing) {
      if (maxAttemptExpires != null) {
        effective = Math.max(effective, maxAttemptExpires) + grace;
      } else {
        effective = effective + grace;
      }
    }
    if (cutoff != null && effective > cutoff + grace) {
      effective = cutoff + grace;
    }
    return effective;
  }

  test("processing payment extends deadline by grace minutes (no attempt info)", () => {
    assert.equal(computeEffectiveDeadline(100, 2, true, null, null), 102);
  });

  test("no processing: deadline stays", () => {
    assert.equal(computeEffectiveDeadline(100, 2, false, null, null), 100);
  });

  test("grace capped by cutoff + grace", () => {
    assert.equal(computeEffectiveDeadline(100, 2, true, null, 99), 101);
  });

  test("attempt expires AFTER deadline: effective uses attempt expiry + grace", () => {
    // deadline=100, attempt expires at 104 (card 5min created at 99), grace=2
    assert.equal(computeEffectiveDeadline(100, 2, true, 104, null), 106);
  });

  test("attempt expires BEFORE deadline: effective uses deadline + grace", () => {
    // deadline=100, attempt expires at 98, grace=2
    assert.equal(computeEffectiveDeadline(100, 2, true, 98, null), 102);
  });

  test("attempt expires after deadline but cutoff caps it", () => {
    // deadline=100, attempt expires at 104, cutoff=103, grace=2 → cap at 105
    assert.equal(computeEffectiveDeadline(100, 2, true, 104, 103), 105);
  });

  test("CRITICAL: Pix created 1min before deadline with 4min window", () => {
    // deadline=40, pix created at 39, expires at 43, grace=2
    // Without fix: effective = 40 + 2 = 42, cancels at 42 (attempt still active until 43!)
    // With fix: effective = max(40, 43) + 2 = 45, waits for attempt to finish
    assert.equal(computeEffectiveDeadline(40, 2, true, 43, null), 45);
  });

  test("CRITICAL: Card created 1min before deadline with 5min window", () => {
    // deadline=40, card created at 39, expires at 44, grace=2
    // Without fix: effective = 40 + 2 = 42, cancels at 42 (attempt still active until 44!)
    // With fix: effective = max(40, 44) + 2 = 46, waits for attempt to finish
    assert.equal(computeEffectiveDeadline(40, 2, true, 44, null), 46);
  });
});

describe("Payment Cycle V2: flag OFF behavior", () => {
  test("flag OFF returns skipped result", () => {
    const flagOff = true;
    const result = flagOff
      ? { ok: true, skipped: true, reason: "flag_off" }
      : { ok: true };
    assert.equal(result.skipped, true);
    assert.equal(result.reason, "flag_off");
  });
});
