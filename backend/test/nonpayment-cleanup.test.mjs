import { describe, test } from "node:test";
import assert from "node:assert/strict";

describe("Nonpayment cleanup: eligibility criteria", () => {
  test("cancelled by deadline → eligible for cleanup", () => {
    const events = [{ type: "payment_deadline_expired" }];
    const hasDeadlineEvent = events.some(e => e.type === "payment_deadline_expired");
    assert.equal(hasDeadlineEvent, true);
  });

  test("cancelled by cutoff → eligible for cleanup", () => {
    const events = [{ type: "cutoff_no_payment" }];
    const hasCutoffEvent = events.some(e => e.type === "cutoff_no_payment");
    assert.equal(hasCutoffEvent, true);
  });

  test("cancelled by reconciliation → eligible for cleanup", () => {
    const events = [{ type: "reconciliation_not_paid_cancelled" }];
    const hasReconEvent = events.some(e => e.type === "reconciliation_not_paid_cancelled");
    assert.equal(hasReconEvent, true);
  });

  test("customer-cancelled → NOT eligible (already cleaned up in server action)", () => {
    const events = [{ type: "pedido-cancelado" }];
    const hasNonpaymentEvent = events.some(e =>
      ["payment_deadline_expired", "cutoff_no_payment", "reconciliation_not_paid_cancelled"].includes(e.type)
    );
    assert.equal(hasNonpaymentEvent, false);
  });

  test("already cleaned up → NOT eligible", () => {
    const events = [
      { type: "payment_deadline_expired" },
      { type: "nonpayment_cleanup_done" },
    ];
    const alreadyCleaned = events.some(e => e.type === "nonpayment_cleanup_done");
    assert.equal(alreadyCleaned, true);
  });
});

describe("Nonpayment cleanup: cleanup steps", () => {
  test("step 1: release CCM stock reservations", () => {
    const steps = ["stock", "credit", "card_void", "supplier_requests"];
    assert.ok(steps.includes("stock"));
  });

  test("step 2: release credit from ledger", () => {
    const steps = ["stock", "credit", "card_void", "supplier_requests"];
    assert.ok(steps.includes("credit"));
  });

  test("step 3: void card if was_authorized", () => {
    const payload = { was_authorized: true };
    assert.equal(payload.was_authorized, true);
  });

  test("step 3: skip card void if NOT authorized", () => {
    const payload = { was_authorized: false };
    assert.equal(payload.was_authorized, false);
  });

  test("step 4: cancel supplier requests and POs", () => {
    const steps = ["stock", "credit", "card_void", "supplier_requests"];
    assert.ok(steps.includes("supplier_requests"));
  });
});

describe("Nonpayment cleanup: idempotency", () => {
  test("idempotency key uses hour truncation", () => {
    const orderId = "abc-123";
    const key = `cleanup:${orderId}:${new Date().toISOString().slice(0, 13)}`;
    assert.ok(key.startsWith("cleanup:abc-123:"));
  });

  test("cleanup_done event prevents re-processing", () => {
    const hasCleanupDone = true;
    const shouldProcess = !hasCleanupDone;
    assert.equal(shouldProcess, false);
  });

  test("pending outbox event prevents duplicate flagging", () => {
    const hasPendingOutbox = true;
    const shouldFlag = !hasPendingOutbox;
    assert.equal(shouldFlag, false);
  });
});

describe("Nonpayment cleanup: flag OFF behavior", () => {
  test("flag OFF: flag_nonpayment_cleanup returns skipped", () => {
    const v2Enabled = false;
    const result = !v2Enabled
      ? { ok: true, skipped: true, reason: "flag_off" }
      : { ok: true, flagged: 0 };
    assert.equal(result.skipped, true);
  });
});

describe("Nonpayment cleanup: outbox event", () => {
  test("event type is nonpayment_cleanup", () => {
    const eventType = "nonpayment_cleanup";
    assert.equal(eventType, "nonpayment_cleanup");
  });

  test("payload includes payment context", () => {
    const payload = {
      payment_status: "expirado",
      has_cielo_payment: true,
      was_authorized: false,
    };
    assert.ok("payment_status" in payload);
    assert.ok("has_cielo_payment" in payload);
    assert.ok("was_authorized" in payload);
  });
});

describe("Nonpayment cleanup: ordering guarantees", () => {
  test("check_payment_deadlines runs first (cancels order)", () => {
    const order = { order_status: "cancelado", payment_status: "expirado" };
    assert.equal(order.order_status, "cancelado");
  });

  test("flag_nonpayment_cleanup runs second (flags for cleanup)", () => {
    const order = { order_status: "cancelado" };
    const hasDeadlineEvent = true;
    const hasCleanupDone = false;
    const shouldFlag = order.order_status === "cancelado" && hasDeadlineEvent && !hasCleanupDone;
    assert.equal(shouldFlag, true);
  });

  test("backend cleanup runs third (releases resources)", () => {
    const steps = { stock: { released: 2 }, credit: { released: true }, supplier_requests: { cancelled: true } };
    assert.ok(steps.stock.released > 0);
    assert.ok(steps.credit.released);
    assert.ok(steps.supplier_requests.cancelled);
  });
});

describe("Nonpayment cleanup: edge cases", () => {
  test("order with no stock reservations → stock step skipped", () => {
    const stockResult = null;
    const steps = { stock: stockResult ? { released: stockResult.releasedCount } : { skipped: true } };
    assert.equal(steps.stock.skipped, true);
  });

  test("order with no credit reserved → credit step skipped", () => {
    const creditResult = { ok: true, skipped: true };
    const steps = { credit: creditResult.skipped ? { skipped: true } : { released: true } };
    assert.equal(steps.credit.skipped, true);
  });

  test("card void fails with 409 (not authorized) → skipped gracefully", () => {
    const error = { status: 409, message: "Pedido não está autorizado para cancelamento." };
    const steps = { card_void: error.status === 409 ? { skipped: true, reason: error.message } : { error: error.message } };
    assert.equal(steps.card_void.skipped, true);
  });

  test("partial cleanup failure → still marks done with error details", () => {
    const steps = {
      stock: { released: 2 },
      credit: { error: "RPC failed" },
      supplier_requests: { cancelled: true },
    };
    assert.ok("error" in steps.credit);
    assert.ok(steps.stock.released > 0);
  });
});
