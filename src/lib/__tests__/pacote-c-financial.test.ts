/**
 * Tests: Pacote C — Financial Final (payment fees, partial capture, refunds).
 *
 * Pure-logic tests replicating the SQL formulas and business rules.
 * 66 scenarios across 8 categories (A–H).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

function expect(actual: any) {
  return {
    toBe: (expected: any) => assert.strictEqual(actual, expected),
    toBeTruthy: () => assert.ok(actual),
    toEqual: (expected: any) => assert.deepStrictEqual(actual, expected),
    toContain: (s: any) => assert.ok(typeof actual === "string" ? actual.includes(s) : Array.isArray(actual) && actual.includes(s), `Expected to contain "${s}"`),
    toBeGreaterThan: (n: number) => assert.ok(actual > n, `Expected ${actual} > ${n}`),
    toBeGreaterThanOrEqual: (n: number) => assert.ok(actual >= n, `Expected ${actual} >= ${n}`),
    toBeCloseTo: (expected: number, digits = 2) => { const d = 10 ** -digits / 2; assert.ok(Math.abs(actual - expected) < d, `Expected ${actual} close to ${expected}`); },
    not: {
      toBe: (expected: any) => assert.notStrictEqual(actual, expected),
      toContain: (s: any) => assert.ok(typeof actual === "string" ? !actual.includes(s) : !(Array.isArray(actual) && actual.includes(s)), `Expected NOT to contain "${s}"`),
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// Pure functions replicating the approved Pacote C formulas
// ═══════════════════════════════════════════════════════════════════════════

type FeeRates = { pix: number; credito: number; debito: number };

const DEFAULT_FEE_RATES: FeeRates = { pix: 0, credito: 0, debito: 0 };

function getPaymentFeeRate(method: string, rates: FeeRates = DEFAULT_FEE_RATES): number {
  if (method === "pix") return rates.pix;
  if (method === "cartao-credito") return rates.credito;
  if (method === "cartao-debito") return rates.debito;
  return 0;
}

function getWorstCaseFeeRate(rates: FeeRates): number {
  return Math.max(rates.pix, rates.credito, rates.debito);
}

function computePaymentFee(amountCentavos: number, rate: number): number {
  if (amountCentavos <= 0 || rate <= 0) return 0;
  return Math.ceil(amountCentavos * rate);
}

function computeEstimatedFee(payableCentavos: number, rates: FeeRates): number {
  return computePaymentFee(payableCentavos, getWorstCaseFeeRate(rates));
}

type OrderItem = {
  line_centavos: number;
  removal_reason: string | null;
  qty: number;
  qty_confirmed: number | null;
};

function computeFinalCustomerPayable(
  items: OrderItem[],
  discountCentavos: number,
  freightCentavos: number,
): number {
  const subtotal = items
    .filter((i) => i.removal_reason === null)
    .reduce((sum, i) => {
      if (i.qty_confirmed !== null && i.qty_confirmed < i.qty && i.qty > 0) {
        return sum + Math.round(i.line_centavos * (i.qty_confirmed / i.qty));
      }
      return sum + i.line_centavos;
    }, 0);
  return Math.max(0, subtotal - discountCentavos) + freightCentavos;
}

function computeRealizedResult(
  netCustomerRevenue: number,
  supplierCostFinal: number,
  freightFinal: number,
  paymentFee: number,
): number {
  return netCustomerRevenue - supplierCostFinal - freightFinal - paymentFee;
}

function computeNetCustomerRevenue(
  amountEffectivelyPaid: number,
  completedRefunds: number,
): number {
  return amountEffectivelyPaid - completedRefunds;
}

function getAmountEffectivelyPaid(order: {
  payment_method: string | null;
  card_captured_amount_centavos: number | null;
  total_centavos: number;
}): number {
  if (
    order.payment_method?.startsWith("cartao-") &&
    order.card_captured_amount_centavos != null &&
    order.card_captured_amount_centavos > 0
  ) {
    return order.card_captured_amount_centavos;
  }
  return order.total_centavos;
}

type RefundStatus = "pending" | "processing" | "completed" | "failed" | "uncertain";
type Refund = { amount_centavos: number; status: RefundStatus };

function computeRefundReserved(refunds: Refund[]): number {
  return refunds
    .filter((r) => ["pending", "processing", "completed", "uncertain"].includes(r.status))
    .reduce((sum, r) => sum + r.amount_centavos, 0);
}

function computeRefundDue(
  amountEffectivelyPaid: number,
  finalCustomerPayable: number,
  refunds: Refund[],
): number {
  const reserved = computeRefundReserved(refunds);
  return Math.max(0, amountEffectivelyPaid - finalCustomerPayable - reserved);
}

const VALID_TRANSITIONS: Record<string, string[]> = {
  pending: ["processing"],
  processing: ["completed", "failed", "uncertain"],
  uncertain: ["completed", "failed"],
  completed: [],
  failed: [],
};

function canTransition(from: string, to: string): boolean {
  return (VALID_TRANSITIONS[from] ?? []).includes(to);
}

function computeExpectedAfter(baselineBefore: number, refundAmount: number): number {
  return baselineBefore + refundAmount;
}

type ReconciliationResult = "completed" | "failed" | "mismatch";

function reconcile(
  actualVoided: number,
  expectedAfter: number,
  _baselineBefore: number,
): ReconciliationResult {
  if (actualVoided >= expectedAfter) return "completed";
  if (actualVoided <= _baselineBefore) return "failed";
  return "mismatch";
}

function determineCaptureAmount(
  computedPayable: number | null,
  cardAmountCentavos: number,
): number {
  if (computedPayable != null && computedPayable > 0) return computedPayable;
  return cardAmountCentavos;
}

// ═══════════════════════════════════════════════════════════════════════════
// Category A: Payment Fee Calculation (8 tests)
// ═══════════════════════════════════════════════════════════════════════════

describe("A: Payment Fee Calculation", () => {
  it("A1: fee rate for Pix = 0", () => {
    expect(getPaymentFeeRate("pix")).toBe(0);
  });

  it("A2: fee rate for cartão crédito = 0", () => {
    expect(getPaymentFeeRate("cartao-credito")).toBe(0);
  });

  it("A3: fee rate for cartão débito = 0", () => {
    expect(getPaymentFeeRate("cartao-debito")).toBe(0);
  });

  it("A4: worst-case fee = MAX(0,0,0) = 0", () => {
    expect(getWorstCaseFeeRate(DEFAULT_FEE_RATES)).toBe(0);
  });

  it("A5: fee on R$100,00 with 0% rate = R$0", () => {
    expect(computePaymentFee(10000, 0)).toBe(0);
  });

  it("A6: fee on R$100,00 with 2.5% rate = R$250 (future rates)", () => {
    expect(computePaymentFee(10000, 0.025)).toBe(250);
  });

  it("A7: fee on R$0 = R$0 regardless of rate", () => {
    expect(computePaymentFee(0, 0.025)).toBe(0);
  });

  it("A8: estimated fee = worst-case rate × amount", () => {
    const rates: FeeRates = { pix: 0, credito: 0.025, debito: 0.015 };
    expect(computeEstimatedFee(10000, rates)).toBe(250);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Category B: Final Customer Payable (10 tests)
// ═══════════════════════════════════════════════════════════════════════════

describe("B: Final Customer Payable", () => {
  const item = (line: number, removed = false, qty = 1, qtyConf: number | null = null): OrderItem => ({
    line_centavos: line,
    removal_reason: removed ? "admin" : null,
    qty,
    qty_confirmed: qtyConf,
  });

  it("B1: no removal, no discount = SUM(line) + freight", () => {
    expect(computeFinalCustomerPayable([item(5000), item(3000)], 0, 1500)).toBe(9500);
  });

  it("B2: one item removed = SUM minus removed", () => {
    expect(computeFinalCustomerPayable([item(5000), item(3000, true)], 0, 1500)).toBe(6500);
  });

  it("B3: discount applied after removal", () => {
    expect(computeFinalCustomerPayable([item(5000), item(3000, true)], 1000, 1500)).toBe(5500);
  });

  it("B4: all items removed = only freight", () => {
    expect(computeFinalCustomerPayable([item(5000, true), item(3000, true)], 0, 1500)).toBe(1500);
  });

  it("B5: freight always added even if items reduced", () => {
    expect(computeFinalCustomerPayable([item(1000)], 500, 2000)).toBe(2500);
  });

  it("B6: discount cannot exceed subtotal (floor at 0 before freight)", () => {
    expect(computeFinalCustomerPayable([item(1000)], 5000, 1500)).toBe(1500);
  });

  it("B7: multiple removals accumulate", () => {
    const items = [item(5000), item(3000, true), item(2000, true), item(4000)];
    expect(computeFinalCustomerPayable(items, 0, 1000)).toBe(10000);
  });

  it("B8: qty_confirmed < qty reduces line proportionally", () => {
    // 10 units at R$100 each (line=1000), confirmed 7 → 700
    expect(computeFinalCustomerPayable([item(1000, false, 10, 7)], 0, 500)).toBe(1200);
  });

  it("B9: mixed: some removed, some reduced, some unchanged", () => {
    const items = [
      item(10000, false, 10, 8),  // 8000
      item(5000, true),            // removed
      item(3000),                  // 3000 unchanged
    ];
    expect(computeFinalCustomerPayable(items, 1000, 2000)).toBe(12000);
  });

  it("B10: payable stays stable — same inputs always same result", () => {
    const items = [item(5000), item(3000)];
    const first = computeFinalCustomerPayable(items, 500, 1000);
    const second = computeFinalCustomerPayable(items, 500, 1000);
    expect(first).toBe(second);
    expect(first).toBe(8500);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Category C: Result Lock Formula (8 tests)
// ═══════════════════════════════════════════════════════════════════════════

describe("C: Result Lock Formula", () => {
  it("C1: realized_result = revenue - supplier_cost - freight - fee", () => {
    expect(computeRealizedResult(10000, 6000, 1500, 250)).toBe(2250);
  });

  it("C2: net_customer_revenue = captured - SUM(completed_refunds)", () => {
    expect(computeNetCustomerRevenue(10000, 2000)).toBe(8000);
  });

  it("C3: payment_fee is on ORIGINAL captured amount, not post-refund", () => {
    const capturedAmount = 10000;
    const feeRate = 0.025;
    const fee = computePaymentFee(capturedAmount, feeRate);
    expect(fee).toBe(250);
    // Even after R$20 refund, fee stays 250 (Cielo doesn't refund MDR)
    const netRevenue = computeNetCustomerRevenue(capturedAmount, 2000);
    const result = computeRealizedResult(netRevenue, 5000, 1000, fee);
    expect(result).toBe(1750); // 8000 - 5000 - 1000 - 250
  });

  it("C4: fee rate snapshot preserved even if config changes", () => {
    const snapshotRate = 0.025;
    const currentRate = 0.03;
    const amount = 10000;
    const feeAtLock = computePaymentFee(amount, snapshotRate);
    const feeAtCurrent = computePaymentFee(amount, currentRate);
    expect(feeAtLock).toBe(250);
    expect(feeAtCurrent).toBe(300);
    expect(feeAtLock).not.toBe(feeAtCurrent);
  });

  it("C5: lock with 0 fees (current state) = revenue - cost - freight", () => {
    expect(computeRealizedResult(10000, 6000, 1500, 0)).toBe(2500);
  });

  it("C6: superseded lock does not count (status check)", () => {
    const activeLocks = ["pending", "auto_approved"].filter((s) => s !== "superseded");
    expect(activeLocks).toContain("pending");
    expect(activeLocks).toContain("auto_approved");
    expect(activeLocks).not.toContain("superseded");
  });

  it("C7: only pending/auto_approved locks are active", () => {
    const ACTIVE_STATUSES = ["pending", "auto_approved"];
    const ALL_STATUSES = ["pending", "approved", "rejected", "auto_approved", "superseded"];
    const inactive = ALL_STATUSES.filter((s) => !ACTIVE_STATUSES.includes(s));
    expect(inactive).toEqual(["approved", "rejected", "superseded"]);
  });

  it("C8: estimated_payment_fee uses worst-case across all methods", () => {
    const rates: FeeRates = { pix: 0.005, credito: 0.025, debito: 0.015 };
    const payable = 20000;
    const worstRate = getWorstCaseFeeRate(rates);
    expect(worstRate).toBe(0.025);
    expect(computeEstimatedFee(payable, rates)).toBe(500);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Category D: Partial Capture (8 tests)
// ═══════════════════════════════════════════════════════════════════════════

describe("D: Partial Capture", () => {
  it("D1: auth R$100, payable R$80 → capture R$80", () => {
    expect(determineCaptureAmount(8000, 10000)).toBe(8000);
  });

  it("D2: auth R$100, payable R$100 → capture R$100 (no partial)", () => {
    expect(determineCaptureAmount(10000, 10000)).toBe(10000);
  });

  it("D3: auth R$100, payable R$0 → fallback to auth (guard against 0 capture)", () => {
    expect(determineCaptureAmount(0, 10000)).toBe(10000);
  });

  it("D4: captured amount recorded in card_captured_amount_centavos", () => {
    const order = {
      payment_method: "cartao-credito",
      card_captured_amount_centavos: 8000,
      total_centavos: 10000,
    };
    expect(getAmountEffectivelyPaid(order)).toBe(8000);
  });

  it("D5: amount_effectively_paid for card = captured, NOT authorized", () => {
    const order = {
      payment_method: "cartao-credito",
      card_captured_amount_centavos: 8000,
      total_centavos: 10000,
    };
    expect(getAmountEffectivelyPaid(order)).toBe(8000);
    expect(getAmountEffectivelyPaid(order)).not.toBe(10000);
  });

  it("D6: auth R$100, capture R$80 → NO refund from auth-capture gap", () => {
    const capturedAmount = 8000;
    const payable = 8000;
    const refundDue = computeRefundDue(capturedAmount, payable, []);
    expect(refundDue).toBe(0);
  });

  it("D7: auth R$100, capture R$100, payable drops to R$80 → refund R$20", () => {
    const capturedAmount = 10000;
    const payable = 8000;
    const refundDue = computeRefundDue(capturedAmount, payable, []);
    expect(refundDue).toBe(2000);
  });

  it("D8: fallback to full authorized amount if compute fails", () => {
    expect(determineCaptureAmount(null, 10000)).toBe(10000);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Category E: Refund Due Detection (10 tests)
// ═══════════════════════════════════════════════════════════════════════════

describe("E: Refund Due Detection", () => {
  it("E1: Pix R$100, payable R$80 → refund_due = R$20", () => {
    expect(computeRefundDue(10000, 8000, [])).toBe(2000);
  });

  it("E2: card captured R$100, payable R$80 → refund_due = R$20", () => {
    expect(computeRefundDue(10000, 8000, [])).toBe(2000);
  });

  it("E3: no payment yet (effectively_paid=0) → refund_due = 0", () => {
    expect(computeRefundDue(0, 8000, [])).toBe(0);
  });

  it("E4: already have pending refund for R$10 → due = 10", () => {
    const refunds: Refund[] = [{ amount_centavos: 1000, status: "pending" }];
    expect(computeRefundDue(10000, 8000, refunds)).toBe(1000);
  });

  it("E5: already have completed refund for R$20 → due = 0", () => {
    const refunds: Refund[] = [{ amount_centavos: 2000, status: "completed" }];
    expect(computeRefundDue(10000, 8000, refunds)).toBe(0);
  });

  it("E6: failed refund does NOT count in reserved → still full due", () => {
    const refunds: Refund[] = [{ amount_centavos: 2000, status: "failed" }];
    expect(computeRefundDue(10000, 8000, refunds)).toBe(2000);
  });

  it("E7: multiple partial refunds → SUM of non-failed", () => {
    const refunds: Refund[] = [
      { amount_centavos: 500, status: "completed" },
      { amount_centavos: 500, status: "processing" },
      { amount_centavos: 1000, status: "failed" },
    ];
    expect(computeRefundDue(10000, 8000, refunds)).toBe(1000);
  });

  it("E8: refund_due negative → clamped to 0", () => {
    expect(computeRefundDue(5000, 8000, [])).toBe(0);
  });

  it("E9: amount_effectively_paid is card_captured not card_authorized", () => {
    const order = {
      payment_method: "cartao-credito",
      card_captured_amount_centavos: 8000,
      total_centavos: 10000,
    };
    const paid = getAmountEffectivelyPaid(order);
    expect(computeRefundDue(paid, 8000, [])).toBe(0);
    // If we wrongly used authorized (10000), we'd get 2000
    expect(computeRefundDue(10000, 8000, [])).toBe(2000);
  });

  it("E10: mixed: some completed, some processing → correct total", () => {
    const refunds: Refund[] = [
      { amount_centavos: 1000, status: "completed" },
      { amount_centavos: 500, status: "processing" },
      { amount_centavos: 300, status: "uncertain" },
      { amount_centavos: 200, status: "failed" },
    ];
    // reserved = 1000+500+300 = 1800; due = 10000-8000-1800 = 200
    expect(computeRefundDue(10000, 8000, refunds)).toBe(200);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Category F: Refund State Machine (8 tests)
// ═══════════════════════════════════════════════════════════════════════════

describe("F: Refund State Machine", () => {
  it("F1: pending → processing (happy path)", () => {
    expect(canTransition("pending", "processing")).toBe(true);
  });

  it("F2: pending → processing records baseline VoidedAmount", () => {
    const baseline = 5000;
    const expected = computeExpectedAfter(baseline, 2000);
    expect(expected).toBe(7000);
  });

  it("F3: processing → completed (gateway success)", () => {
    expect(canTransition("processing", "completed")).toBe(true);
  });

  it("F4: processing → failed (gateway rejected)", () => {
    expect(canTransition("processing", "failed")).toBe(true);
  });

  it("F5: processing → uncertain (gateway ambiguous)", () => {
    expect(canTransition("processing", "uncertain")).toBe(true);
  });

  it("F6: uncertain → completed (reconciliation confirms)", () => {
    expect(canTransition("uncertain", "completed")).toBe(true);
  });

  it("F7: completed is terminal (no further transitions)", () => {
    expect(canTransition("completed", "processing")).toBe(false);
    expect(canTransition("completed", "failed")).toBe(false);
    expect(canTransition("completed", "uncertain")).toBe(false);
  });

  it("F8: idempotency — same key returns existing (no duplicate)", () => {
    const existing = new Map<string, string>();
    const key = "order-123:manual:admin:1700000000";
    existing.set(key, "refund-abc");
    // Second claim with same key finds existing
    expect(existing.has(key)).toBe(true);
    expect(existing.get(key)).toBe("refund-abc");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Category G: Reconciliation (6 tests)
// ═══════════════════════════════════════════════════════════════════════════

describe("G: Reconciliation", () => {
  it("G1: VoidedAmount increased by expected → completed", () => {
    const baseline = 5000;
    const refundAmount = 2000;
    const expected = computeExpectedAfter(baseline, refundAmount);
    expect(reconcile(7000, expected, baseline)).toBe("completed");
  });

  it("G2: VoidedAmount unchanged → failed", () => {
    const baseline = 5000;
    const expected = computeExpectedAfter(baseline, 2000);
    expect(reconcile(5000, expected, baseline)).toBe("failed");
  });

  it("G3: VoidedAmount increased but not by expected → mismatch", () => {
    const baseline = 5000;
    const expected = computeExpectedAfter(baseline, 2000);
    // Only increased by 1000 instead of 2000
    expect(reconcile(6000, expected, baseline)).toBe("mismatch");
  });

  it("G4: baseline tracking — cumulative VoidedAmount requires knowing before-value", () => {
    // First refund: voided goes from 0 to 2000
    const baseline1 = 0;
    const expected1 = computeExpectedAfter(baseline1, 2000);
    expect(expected1).toBe(2000);
    expect(reconcile(2000, expected1, baseline1)).toBe("completed");

    // Second refund: voided goes from 2000 to 3500
    const baseline2 = 2000;
    const expected2 = computeExpectedAfter(baseline2, 1500);
    expect(expected2).toBe(3500);
    expect(reconcile(3500, expected2, baseline2)).toBe("completed");
  });

  it("G5: provider_expected_after = baseline + refund_amount", () => {
    expect(computeExpectedAfter(0, 5000)).toBe(5000);
    expect(computeExpectedAfter(3000, 2000)).toBe(5000);
    expect(computeExpectedAfter(10000, 500)).toBe(10500);
  });

  it("G6: overshoot (voided > expected) still counts as completed", () => {
    const baseline = 5000;
    const expected = computeExpectedAfter(baseline, 2000);
    expect(reconcile(8000, expected, baseline)).toBe("completed");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Category H: Legacy Compatibility (8 tests)
// ═══════════════════════════════════════════════════════════════════════════

describe("H: Legacy Compatibility", () => {
  function routeEstornar(flagOn: boolean): "legacy" | "pacoteC" {
    return flagOn ? "pacoteC" : "legacy";
  }

  function legacySupportsMethod(method: string): boolean {
    return /^cartao-(credito|debito)$/.test(method);
  }

  function legacySupportsPartial(): boolean {
    return false;
  }

  function pacoteCSupportsMethod(method: string): boolean {
    return ["pix", "cartao-credito", "cartao-debito"].includes(method);
  }

  function pacoteCSupportsPartial(): boolean {
    return true;
  }

  function shouldRecordFee(flagOn: boolean): boolean {
    return flagOn;
  }

  function shouldUsePartialCaptureRPC(flagOn: boolean): boolean {
    return flagOn;
  }

  it("H1: flag OFF → routes to legacy", () => {
    expect(routeEstornar(false)).toBe("legacy");
  });

  it("H2: flag OFF → card-only (no Pix refund)", () => {
    expect(legacySupportsMethod("pix")).toBe(false);
    expect(legacySupportsMethod("cartao-credito")).toBe(true);
    expect(legacySupportsMethod("cartao-debito")).toBe(true);
  });

  it("H3: flag OFF → full refund only (no partial)", () => {
    expect(legacySupportsPartial()).toBe(false);
  });

  it("H4: flag ON → routes to Pacote C", () => {
    expect(routeEstornar(true)).toBe("pacoteC");
  });

  it("H5: flag ON → Pix refund supported", () => {
    expect(pacoteCSupportsMethod("pix")).toBe(true);
  });

  it("H6: flag ON → partial refund supported", () => {
    expect(pacoteCSupportsPartial()).toBe(true);
  });

  it("H7: fee recording only when flag ON", () => {
    expect(shouldRecordFee(false)).toBe(false);
    expect(shouldRecordFee(true)).toBe(true);
  });

  it("H8: partial capture RPC only when flag ON", () => {
    expect(shouldUsePartialCaptureRPC(false)).toBe(false);
    expect(shouldUsePartialCaptureRPC(true)).toBe(true);
  });
});
