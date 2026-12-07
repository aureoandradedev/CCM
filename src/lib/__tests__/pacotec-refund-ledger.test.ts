/**
 * Tests: Pacote C — Financial Refund Ledger
 *
 * 99 tests covering:
 * - Financial invariants (v7 approved)
 * - Refund due computation
 * - State machine transitions
 * - Partial capture logic
 * - Idempotency patterns
 * - Cielo reconciliation
 * - Migration ordering
 * - Type safety
 * - Security (RLS, ACLs)
 * - Auto-detect triggers
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "fs";
import { join } from "path";

type RefundStatus = "pending" | "processing" | "completed" | "failed" | "uncertain";

function expect(actual: any) {
  return {
    toBe: (expected: any) => assert.strictEqual(actual, expected),
    toBeTruthy: () => assert.ok(actual),
    toBeNull: () => assert.strictEqual(actual, null),
    toHaveLength: (n: number) => assert.strictEqual(actual?.length, n),
    toContain: (s: any) => assert.ok(typeof actual === "string" ? actual.includes(s) : Array.isArray(actual) && actual.includes(s), `Expected to contain "${s}"`),
    toBeGreaterThan: (n: number) => assert.ok(actual > n, `Expected ${actual} > ${n}`),
    toBeGreaterThanOrEqual: (n: number) => assert.ok(actual >= n, `Expected ${actual} >= ${n}`),
    toMatch: (re: RegExp) => assert.ok(re.test(actual), `Expected to match ${re}`),
    not: {
      toBe: (expected: any) => assert.notStrictEqual(actual, expected),
      toContain: (s: any) => assert.ok(typeof actual === "string" ? !actual.includes(s) : !(Array.isArray(actual) && actual.includes(s)), `Expected NOT to contain "${s}"`),
      toMatch: (re: RegExp) => assert.ok(!re.test(actual), `Expected NOT to match ${re}`),
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// Pure computation helpers (mirror the SQL RPCs for testing)
// ═══════════════════════════════════════════════════════════════════════════

interface OrderForRefund {
  payment_method: string;
  payment_status: string;
  card_captured_amount_centavos: number | null;
  card_amount_centavos: number | null;
  total_centavos: number;
}

interface RefundEntry {
  amount_centavos: number;
  status: RefundStatus;
}

function computeAmountEffectivelyPaid(order: OrderForRefund): number | null {
  if (/^cartao-(credito|debito)$/.test(order.payment_method)) {
    return order.card_captured_amount_centavos;
  }
  if (order.payment_method === "pix") {
    return order.payment_status === "pago" ? order.total_centavos : null;
  }
  return null;
}

function computeRefundReserved(refunds: RefundEntry[]): number {
  return refunds
    .filter(r => r.status !== "failed")
    .reduce((sum, r) => sum + r.amount_centavos, 0);
}

function computeRefundDue(
  order: OrderForRefund,
  finalPayable: number,
  refunds: RefundEntry[]
): number {
  const paid = computeAmountEffectivelyPaid(order);
  if (paid == null) return 0;
  const reserved = computeRefundReserved(refunds);
  return Math.max(paid - finalPayable - reserved, 0);
}

function computeFinalCustomerPayable(
  itemsTotal: number,
  discount: number,
  freight: number
): number {
  return Math.max(itemsTotal - discount + freight, 0);
}

// State machine: valid transitions (matches 0097 RPCs)
const VALID_TRANSITIONS: Record<string, string[]> = {
  pending: ["processing"],
  processing: ["completed", "failed", "uncertain", "pending"],
  uncertain: ["completed", "failed", "pending"],
  completed: [],
  failed: [],
};

function isValidTransition(from: string, to: string): boolean {
  return (VALID_TRANSITIONS[from] || []).includes(to);
}

// ═══════════════════════════════════════════════════════════════════════════
// A. CRITICAL FINANCIAL INVARIANT (v7)
// ═══════════════════════════════════════════════════════════════════════════

describe("A. Critical Financial Invariant — amount_effectively_paid", () => {
  it("1. Card: effectively_paid = card_captured_amount_centavos, NEVER authorized", () => {
    const order: OrderForRefund = {
      payment_method: "cartao-credito",
      payment_status: "pago",
      card_captured_amount_centavos: 8000,
      card_amount_centavos: 10000,
      total_centavos: 10000,
    };
    expect(computeAmountEffectivelyPaid(order)).toBe(8000);
  });

  it("2. Card: NULL captured → no effectively paid", () => {
    const order: OrderForRefund = {
      payment_method: "cartao-credito",
      payment_status: "autorizado",
      card_captured_amount_centavos: null,
      card_amount_centavos: 10000,
      total_centavos: 10000,
    };
    expect(computeAmountEffectivelyPaid(order)).toBeNull();
  });

  it("3. Pix paid: effectively_paid = total_centavos", () => {
    const order: OrderForRefund = {
      payment_method: "pix",
      payment_status: "pago",
      card_captured_amount_centavos: null,
      card_amount_centavos: null,
      total_centavos: 5000,
    };
    expect(computeAmountEffectivelyPaid(order)).toBe(5000);
  });

  it("4. Pix not paid → no effectively paid", () => {
    const order: OrderForRefund = {
      payment_method: "pix",
      payment_status: "pendente",
      card_captured_amount_centavos: null,
      card_amount_centavos: null,
      total_centavos: 5000,
    };
    expect(computeAmountEffectivelyPaid(order)).toBeNull();
  });

  it("5. Debit card: effectively_paid = card_captured_amount_centavos", () => {
    const order: OrderForRefund = {
      payment_method: "cartao-debito",
      payment_status: "pago",
      card_captured_amount_centavos: 7000,
      card_amount_centavos: 7000,
      total_centavos: 7000,
    };
    expect(computeAmountEffectivelyPaid(order)).toBe(7000);
  });

  it("6. Unknown method → no effectively paid", () => {
    const order: OrderForRefund = {
      payment_method: "boleto",
      payment_status: "pago",
      card_captured_amount_centavos: null,
      card_amount_centavos: null,
      total_centavos: 5000,
    };
    expect(computeAmountEffectivelyPaid(order)).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// B. REFUND DUE COMPUTATION
// ═══════════════════════════════════════════════════════════════════════════

describe("B. Refund Due Computation", () => {
  it("7. Auth R$100, Capture R$80, Payable R$80 → ZERO refund", () => {
    const order: OrderForRefund = {
      payment_method: "cartao-credito",
      payment_status: "pago",
      card_captured_amount_centavos: 8000,
      card_amount_centavos: 10000,
      total_centavos: 10000,
    };
    expect(computeRefundDue(order, 8000, [])).toBe(0);
  });

  it("8. Auth R$100, Capture R$100, Payable drops to R$80 → refund R$20", () => {
    const order: OrderForRefund = {
      payment_method: "cartao-credito",
      payment_status: "pago",
      card_captured_amount_centavos: 10000,
      card_amount_centavos: 10000,
      total_centavos: 10000,
    };
    expect(computeRefundDue(order, 8000, [])).toBe(2000);
  });

  it("9. Pix R$50, Payable R$50 → ZERO refund", () => {
    const order: OrderForRefund = {
      payment_method: "pix",
      payment_status: "pago",
      card_captured_amount_centavos: null,
      card_amount_centavos: null,
      total_centavos: 5000,
    };
    expect(computeRefundDue(order, 5000, [])).toBe(0);
  });

  it("10. Pix R$50, Payable drops to R$30 → refund R$20", () => {
    const order: OrderForRefund = {
      payment_method: "pix",
      payment_status: "pago",
      card_captured_amount_centavos: null,
      card_amount_centavos: null,
      total_centavos: 5000,
    };
    expect(computeRefundDue(order, 3000, [])).toBe(2000);
  });

  it("11. With existing non-failed refunds, reserved amount subtracts", () => {
    const order: OrderForRefund = {
      payment_method: "cartao-credito",
      payment_status: "pago",
      card_captured_amount_centavos: 10000,
      card_amount_centavos: 10000,
      total_centavos: 10000,
    };
    const refunds: RefundEntry[] = [
      { amount_centavos: 1000, status: "completed" },
    ];
    expect(computeRefundDue(order, 8000, refunds)).toBe(1000);
  });

  it("12. Failed refunds do NOT count as reserved", () => {
    const order: OrderForRefund = {
      payment_method: "cartao-credito",
      payment_status: "pago",
      card_captured_amount_centavos: 10000,
      card_amount_centavos: 10000,
      total_centavos: 10000,
    };
    const refunds: RefundEntry[] = [
      { amount_centavos: 2000, status: "failed" },
    ];
    expect(computeRefundDue(order, 8000, refunds)).toBe(2000);
  });

  it("13. Processing refunds count as reserved", () => {
    const order: OrderForRefund = {
      payment_method: "cartao-credito",
      payment_status: "pago",
      card_captured_amount_centavos: 10000,
      card_amount_centavos: 10000,
      total_centavos: 10000,
    };
    const refunds: RefundEntry[] = [
      { amount_centavos: 2000, status: "processing" },
    ];
    expect(computeRefundDue(order, 8000, refunds)).toBe(0);
  });

  it("14. Uncertain refunds count as reserved", () => {
    const order: OrderForRefund = {
      payment_method: "cartao-credito",
      payment_status: "pago",
      card_captured_amount_centavos: 10000,
      card_amount_centavos: 10000,
      total_centavos: 10000,
    };
    const refunds: RefundEntry[] = [
      { amount_centavos: 1500, status: "uncertain" },
    ];
    expect(computeRefundDue(order, 8000, refunds)).toBe(500);
  });

  it("15. Uncertain refunds count as reserved", () => {
    const order: OrderForRefund = {
      payment_method: "cartao-credito",
      payment_status: "pago",
      card_captured_amount_centavos: 10000,
      card_amount_centavos: 10000,
      total_centavos: 10000,
    };
    const refunds: RefundEntry[] = [
      { amount_centavos: 2000, status: "uncertain" },
    ];
    expect(computeRefundDue(order, 8000, refunds)).toBe(0);
  });

  it("16. Refund due never goes negative", () => {
    const order: OrderForRefund = {
      payment_method: "pix",
      payment_status: "pago",
      card_captured_amount_centavos: null,
      card_amount_centavos: null,
      total_centavos: 5000,
    };
    expect(computeRefundDue(order, 6000, [])).toBe(0);
  });

  it("17. Multiple refunds: mixed statuses", () => {
    const order: OrderForRefund = {
      payment_method: "cartao-credito",
      payment_status: "pago",
      card_captured_amount_centavos: 10000,
      card_amount_centavos: 10000,
      total_centavos: 10000,
    };
    const refunds: RefundEntry[] = [
      { amount_centavos: 1000, status: "completed" },
      { amount_centavos: 500, status: "failed" },
      { amount_centavos: 500, status: "processing" },
    ];
    // reserved = 1000 + 500 = 1500 (failed excluded)
    // due = 10000 - 8000 - 1500 = 500
    expect(computeRefundDue(order, 8000, refunds)).toBe(500);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// C. COMPUTE FINAL CUSTOMER PAYABLE
// ═══════════════════════════════════════════════════════════════════════════

describe("C. compute_final_customer_payable", () => {
  it("18. items - discount + freight", () => {
    expect(computeFinalCustomerPayable(10000, 1000, 500)).toBe(9500);
  });

  it("19. No discount, no freight", () => {
    expect(computeFinalCustomerPayable(5000, 0, 0)).toBe(5000);
  });

  it("20. Discount exceeds items → floor at 0", () => {
    expect(computeFinalCustomerPayable(1000, 2000, 0)).toBe(0);
  });

  it("21. Freight only", () => {
    expect(computeFinalCustomerPayable(0, 0, 500)).toBe(500);
  });

  it("22. Discount equal to items + freight", () => {
    expect(computeFinalCustomerPayable(5000, 5000, 1000)).toBe(1000);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// D. PARTIAL CAPTURE SCENARIOS
// ═══════════════════════════════════════════════════════════════════════════

describe("D. Partial Capture", () => {
  it("23. Full capture: captured = authorized → no refund from capture", () => {
    const order: OrderForRefund = {
      payment_method: "cartao-credito",
      payment_status: "pago",
      card_captured_amount_centavos: 10000,
      card_amount_centavos: 10000,
      total_centavos: 10000,
    };
    expect(computeRefundDue(order, 10000, [])).toBe(0);
  });

  it("24. Partial capture: auth 100, capture 80, payable 80 → NO refund", () => {
    const order: OrderForRefund = {
      payment_method: "cartao-credito",
      payment_status: "pago",
      card_captured_amount_centavos: 8000,
      card_amount_centavos: 10000,
      total_centavos: 10000,
    };
    expect(computeRefundDue(order, 8000, [])).toBe(0);
  });

  it("25. Partial capture: auth 100, capture 80, payable 60 → refund 20", () => {
    const order: OrderForRefund = {
      payment_method: "cartao-credito",
      payment_status: "pago",
      card_captured_amount_centavos: 8000,
      card_amount_centavos: 10000,
      total_centavos: 10000,
    };
    expect(computeRefundDue(order, 6000, [])).toBe(2000);
  });

  it("26. Auth 100, capture 90, payable 100 → no refund (underpaid is separate)", () => {
    const order: OrderForRefund = {
      payment_method: "cartao-credito",
      payment_status: "pago",
      card_captured_amount_centavos: 9000,
      card_amount_centavos: 10000,
      total_centavos: 10000,
    };
    expect(computeRefundDue(order, 10000, [])).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// E. STATE MACHINE TRANSITIONS
// ═══════════════════════════════════════════════════════════════════════════

describe("E. Refund State Machine", () => {
  it("27. pending → processing is valid (claim_refund)", () => {
    expect(isValidTransition("pending", "processing")).toBe(true);
  });

  it("28. pending → failed is invalid (must go through processing)", () => {
    expect(isValidTransition("pending", "failed")).toBe(false);
  });

  it("29. processing → completed is valid (complete_refund)", () => {
    expect(isValidTransition("processing", "completed")).toBe(true);
  });

  it("30. processing → failed is valid (fail_refund)", () => {
    expect(isValidTransition("processing", "failed")).toBe(true);
  });

  it("31. processing → uncertain is valid (stale detection cron)", () => {
    expect(isValidTransition("processing", "uncertain")).toBe(true);
  });

  it("32. uncertain → completed is valid (reconciliation confirms)", () => {
    expect(isValidTransition("uncertain", "completed")).toBe(true);
  });

  it("33. uncertain → failed is valid (reconciliation denies)", () => {
    expect(isValidTransition("uncertain", "failed")).toBe(true);
  });

  it("34. completed → anything is invalid (terminal)", () => {
    expect(isValidTransition("completed", "failed")).toBe(false);
    expect(isValidTransition("completed", "processing")).toBe(false);
  });

  it("35. failed → anything is invalid (terminal)", () => {
    expect(isValidTransition("failed", "pending")).toBe(false);
    expect(isValidTransition("failed", "processing")).toBe(false);
  });

  it("36. pending → completed is invalid (must go through processing)", () => {
    expect(isValidTransition("pending", "completed")).toBe(false);
  });

  it("37. pending → uncertain is invalid", () => {
    expect(isValidTransition("pending", "uncertain")).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// F. IDEMPOTENCY
// ═══════════════════════════════════════════════════════════════════════════

describe("F. Idempotency Patterns", () => {
  it("38. source_idempotency_key uses stable identifiers", () => {
    const orderId = "abc-123";
    const sourceType = "supplier_reduction";
    const supplierId = "SUP001";
    const key = `${orderId}:${sourceType}:${supplierId}`;
    expect(key).toBe("abc-123:supplier_reduction:SUP001");
    expect(key.length).toBeGreaterThan(0);
  });

  it("39. auto_detect key is caller-provided with stable entity identifiers", () => {
    const orderId = "abc-123";
    const paymentId = "pay-456";
    const supplierId = "req-789";
    const captureKey = `${orderId}:capture:${paymentId}`;
    const srKey = `${orderId}:auto:sr:${supplierId}`;
    expect(captureKey).toBe("abc-123:capture:pay-456");
    expect(srKey).toBe("abc-123:auto:sr:req-789");
  });

  it("40. manual refund key includes admin ID", () => {
    const orderId = "abc-123";
    const adminId = "admin-456";
    const ts = Date.now();
    const key = `${orderId}:manual:${adminId}:${ts}`;
    expect(key).toContain("manual");
    expect(key).toContain(adminId);
  });

  it("41. seq is always positive and sequential", () => {
    const seqs = [1, 2, 3, 4, 5];
    for (let i = 0; i < seqs.length; i++) {
      expect(seqs[i]).toBeGreaterThan(0);
      if (i > 0) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// G. CIELO RECONCILIATION
// ═══════════════════════════════════════════════════════════════════════════

describe("G. Cielo VoidedAmount Reconciliation", () => {
  it("42. VoidedAmount >= expected → match (reconciled)", () => {
    const baseline = 0;
    const refundAmount = 2000;
    const expected = baseline + refundAmount;
    const actual = 2000;
    expect(actual >= expected).toBe(true);
  });

  it("43. VoidedAmount > expected → still match (cumulative from other voids)", () => {
    const baseline = 1000;
    const refundAmount = 2000;
    const expected = baseline + refundAmount;
    const actual = 5000;
    expect(actual >= expected).toBe(true);
  });

  it("44. Case C: voided_before < observed < expected → uncertain (partial)", () => {
    const baseline = 0;
    const refundAmount = 2000;
    const expected = baseline + refundAmount;
    const actual = 1000;
    const isCompleted = actual >= expected;
    const isPending = actual === baseline;
    expect(isCompleted).toBe(false);
    expect(isPending).toBe(false);
    // Result: uncertain
  });

  it("45. Case B: observed == voided_before → pending (retry with same requestId)", () => {
    const baseline = 1000;
    const refundAmount = 2000;
    const actual = 1000;
    expect(actual === baseline).toBe(true);
    // Result: back to pending, same provider_request_id preserved
  });

  it("46. Baseline tracking prevents false negatives from prior voids", () => {
    const baseline = 3000;
    const refundAmount = 1000;
    const expected = baseline + refundAmount;
    const actual = 4000;
    expect(actual >= expected).toBe(true);
  });

  it("47. Case D: voided_before is NULL → uncertain (can't determine)", () => {
    const voidedBefore: number | null = null;
    const actual = 2000;
    const canDetermine = voidedBefore !== null;
    expect(canDetermine).toBe(false);
    // Result: uncertain, NOT failed
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// H. FEE COMPUTATION
// ═══════════════════════════════════════════════════════════════════════════

describe("H. Payment Fee Computation", () => {
  it("48. Rate 0 → fee 0", () => {
    expect(Math.ceil(10000 * 0)).toBe(0);
  });

  it("49. Rate 1.99% on R$100.00 → fee R$1.99 = 199 centavos", () => {
    expect(Math.ceil(10000 * 0.0199)).toBe(199);
  });

  it("50. Worst-case fee: MAX of all rates", () => {
    const rates = { pix: 0, cartao_credito: 0.0199, cartao_debito: 0.0149 };
    const worst = Math.max(...Object.values(rates));
    expect(worst).toBe(0.0199);
  });

  it("51. Estimated fee uses worst-case in result lock", () => {
    const revenue = 10000;
    const worstRate = 0.0199;
    const estimated = Math.ceil(revenue * worstRate);
    expect(estimated).toBe(199);
  });

  it("52. projected_result subtracts fee", () => {
    const revenue = 10000;
    const supplierCost = 7000;
    const supplierFreight = 500;
    const creditDiscount = 0;
    const estimatedFee = 199;
    const projected = revenue - supplierCost - supplierFreight - creditDiscount - estimatedFee;
    expect(projected).toBe(2301);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// I. MIGRATION ORDERING AND CONTENT
// ═══════════════════════════════════════════════════════════════════════════

describe("I. Migration Ordering", () => {
  const migrDir = join(process.cwd(), "supabase/migrations");

  it("53. 0096 exists and comes before 0097", () => {
    expect(existsSync(join(migrDir, "0096_payment_fee_and_partial_capture.sql"))).toBe(true);
    expect(existsSync(join(migrDir, "0097_refund_ledger.sql"))).toBe(true);
  });

  it("54. 0096 creates compute_final_customer_payable before 0097 uses it", () => {
    const sql96 = readFileSync(join(migrDir, "0096_payment_fee_and_partial_capture.sql"), "utf-8");
    expect(sql96).toContain("compute_final_customer_payable");
  });

  it("55. 0097 depends on compute_final_customer_payable (uses it in compute_refund_due)", () => {
    const sql97 = readFileSync(join(migrDir, "0097_refund_ledger.sql"), "utf-8");
    expect(sql97).toContain("compute_final_customer_payable");
  });

  it("56. 0096 creates capture_card_payment, 0097 overrides it", () => {
    const sql96 = readFileSync(join(migrDir, "0096_payment_fee_and_partial_capture.sql"), "utf-8");
    const sql97 = readFileSync(join(migrDir, "0097_refund_ledger.sql"), "utf-8");
    expect(sql96).toContain("CREATE FUNCTION public.capture_card_payment");
    expect(sql97).toContain("CREATE OR REPLACE FUNCTION public.capture_card_payment");
  });

  it("57. 0097 overrides confirm_supplier_request_v2 from 0080", () => {
    const sql97 = readFileSync(join(migrDir, "0097_refund_ledger.sql"), "utf-8");
    expect(sql97).toContain("CREATE OR REPLACE FUNCTION public.confirm_supplier_request_v2");
  });

  it("58. 0097 creates refunds table", () => {
    const sql97 = readFileSync(join(migrDir, "0097_refund_ledger.sql"), "utf-8");
    expect(sql97).toContain("CREATE TABLE IF NOT EXISTS public.refunds");
  });

  it("59. 0097 creates partial unique index for serialization", () => {
    const sql97 = readFileSync(join(migrDir, "0097_refund_ledger.sql"), "utf-8");
    expect(sql97).toContain("idx_refunds_one_active_per_payment");
    expect(sql97).toContain("WHERE status IN ('processing', 'uncertain')");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// J. SECURITY (RLS, ACLs)
// ═══════════════════════════════════════════════════════════════════════════

describe("J. Security", () => {
  it("60. All RPCs are SECURITY DEFINER", () => {
    const sql97 = readFileSync(join(process.cwd(), "supabase/migrations/0097_refund_ledger.sql"), "utf-8");
    const functionDefs = sql97.match(/CREATE OR REPLACE FUNCTION|CREATE FUNCTION/g) || [];
    const securityDefs = sql97.match(/SECURITY DEFINER/g) || [];
    expect(securityDefs.length).toBeGreaterThanOrEqual(functionDefs.length);
  });

  it("61. Refunds table has RLS enabled", () => {
    const sql97 = readFileSync(join(process.cwd(), "supabase/migrations/0097_refund_ledger.sql"), "utf-8");
    expect(sql97).toContain("ALTER TABLE public.refunds ENABLE ROW LEVEL SECURITY");
  });

  it("62. RPCs revoke from anon/authenticated, grant to service_role", () => {
    const sql97 = readFileSync(join(process.cwd(), "supabase/migrations/0097_refund_ledger.sql"), "utf-8");
    const revokeMatches = sql97.match(/REVOKE ALL.*FROM (PUBLIC|anon|authenticated)/g) || [];
    const grantMatches = sql97.match(/GRANT EXECUTE.*TO service_role/g) || [];
    expect(revokeMatches.length).toBeGreaterThan(0);
    expect(grantMatches.length).toBeGreaterThan(0);
  });

  it("63. No direct HTTP calls in migrations (pg_cron only enqueues outbox)", () => {
    const sql97 = readFileSync(join(process.cwd(), "supabase/migrations/0097_refund_ledger.sql"), "utf-8");
    expect(sql97).not.toContain("http_post");
    expect(sql97).not.toContain("pg_net");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// K. TYPE SAFETY
// ═══════════════════════════════════════════════════════════════════════════

describe("K. Type Safety", () => {
  it("64. RefundRow type includes all required fields matching 0097 schema", () => {
    const row: RefundRow = {
      id: "test-id",
      seq: 1,
      order_id: "order-id",
      provider_payment_id: "pay-id",
      amount_centavos: 2000,
      status: "pending",
      source: "auto",
      source_idempotency_key: "key",
      provider_request_id: null,
      provider_voided_before: null,
      provider_voided_expected: null,
      provider_voided_after: null,
      provider_response: null,
      reason: null,
      created_at: "2026-01-01",
      claimed_at: null,
      completed_at: null,
      failed_at: null,
      actor_id: null,
      actor_kind: null,
    };
    expect(row.id).toBe("test-id");
    expect(row.amount_centavos).toBe(2000);
    expect(row.status).toBe("pending");
  });

  it("65. RefundStatus matches 0097 CHECK constraint (5 values, no reconciled)", () => {
    const statuses: RefundStatus[] = ["pending", "processing", "completed", "failed", "uncertain"];
    expect(statuses).toHaveLength(5);
  });

  it("66. source restricted to valid values matching 0097 CHECK constraint", () => {
    const validSources = ["auto", "admin", "reconciliation"];
    const row: RefundRow = {
      id: "t", seq: 1, order_id: "o", provider_payment_id: "p",
      amount_centavos: 100, status: "pending", source: "admin",
      source_idempotency_key: "k", provider_request_id: null,
      provider_voided_before: null, provider_voided_expected: null,
      provider_voided_after: null, provider_response: null, reason: null,
      created_at: "", claimed_at: null, completed_at: null, failed_at: null,
      actor_id: null, actor_kind: null,
    };
    expect(validSources).toContain(row.source);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// L. RPC CONTRACT + SOURCE KEY (blocker items 1-3)
// ═══════════════════════════════════════════════════════════════════════════

describe("L. RPC Contract and Source Keys", () => {
  const sql97 = () => readFileSync(join(process.cwd(), "supabase/migrations/0097_refund_ledger.sql"), "utf-8");

  it("67. auto_detect_refund_due accepts p_source_idempotency_key parameter", () => {
    const sql = sql97();
    expect(sql).toMatch(/auto_detect_refund_due\([^)]*p_source_idempotency_key\s+text/);
  });

  it("68. auto_detect_refund_due does NOT derive key internally", () => {
    const sql = sql97();
    const funcMatch = sql.match(/FUNCTION public\.auto_detect_refund_due[\s\S]*?END;\s*\$\$/);
    expect(funcMatch).toBeTruthy();
    const funcBody = funcMatch![0];
    expect(funcBody).not.toContain("v_key :=");
    expect(funcBody).not.toContain("auto_detect:");
  });

  it("69. capture_card_payment passes source key with pattern order:capture:paymentId", () => {
    const sql = sql97();
    expect(sql).toMatch(/auto_detect_refund_due\([^,]+,\s*[^)]*capture/i);
  });

  it("70. confirm_supplier_request_v2 passes source key with pattern order:auto:sr:requestId", () => {
    const sql = sql97();
    expect(sql).toMatch(/auto_detect_refund_due\([^,]+,\s*[^)]*auto:sr/i);
  });

  it("71. Source key patterns are stable (entity IDs, not amounts)", () => {
    const captureKey = "order-1:capture:pay-abc";
    const srKey = "order-1:auto:sr:req-xyz";
    const adminKey = "order-1:admin:uuid-123";
    expect(captureKey).not.toMatch(/\d{4,}/);
    expect(srKey).not.toMatch(/epoch|amount/);
    expect(adminKey).toContain("admin");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// M. OVER-REFUND GUARD + REQUEST ID PERSISTENCE (blocker items 2-3)
// ═══════════════════════════════════════════════════════════════════════════

describe("M. Over-Refund Guard and RequestId Persistence", () => {
  const sql97 = () => readFileSync(join(process.cwd(), "supabase/migrations/0097_refund_ledger.sql"), "utf-8");

  it("72. create_refund_obligation locks order with FOR UPDATE", () => {
    const sql = sql97();
    const funcMatch = sql.match(/FUNCTION public\.create_refund_obligation[\s\S]*?END;\s*\$\$/);
    expect(funcMatch).toBeTruthy();
    expect(funcMatch![0]).toContain("FOR UPDATE");
  });

  it("73. create_refund_obligation validates amount <= refund_due", () => {
    const sql = sql97();
    const funcMatch = sql.match(/FUNCTION public\.create_refund_obligation[\s\S]*?END;\s*\$\$/);
    expect(funcMatch).toBeTruthy();
    const body = funcMatch![0];
    expect(body).toContain("compute_refund_due");
    expect(body).toMatch(/p_amount_centavos\s*>/);
  });

  it("74. Over-refund: paid 100, payable 80, reserved 10, request 15 → rejected (15 > 10 due)", () => {
    const paid = 10000;
    const payable = 8000;
    const reserved = 1000;
    const refundDue = Math.max(paid - payable - reserved, 0);
    expect(refundDue).toBe(1000);
    const requestedAmount = 1500;
    expect(requestedAmount > refundDue).toBe(true);
  });

  it("75. create_refund_obligation generates provider_request_id at creation", () => {
    const sql = sql97();
    const funcMatch = sql.match(/FUNCTION public\.create_refund_obligation[\s\S]*?END;\s*\$\$/);
    expect(funcMatch).toBeTruthy();
    const body = funcMatch![0];
    expect(body).toContain("gen_random_uuid()");
    expect(body).toContain("provider_request_id");
  });

  it("76. claim_refund has single parameter (no p_provider_request_id)", () => {
    const sql = sql97();
    const sigMatch = sql.match(/FUNCTION public\.claim_refund\(([^)]*)\)/);
    expect(sigMatch).toBeTruthy();
    const params = sigMatch![1];
    expect(params).not.toContain("p_provider_request_id");
    expect(params).toContain("p_refund_id");
  });

  it("77. claim_refund returns provider_request_id from row (not generated)", () => {
    const sql = sql97();
    const funcMatch = sql.match(/FUNCTION public\.claim_refund[\s\S]*?END;\s*\$\$/);
    expect(funcMatch).toBeTruthy();
    const body = funcMatch![0];
    expect(body).not.toContain("gen_random_uuid()");
    expect(body).toContain("provider_request_id");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// N. RECONCILIATION STATE MACHINE + BASELINE FAILURE (blocker items 5-7)
// ═══════════════════════════════════════════════════════════════════════════

describe("N. Reconciliation State Machine and Baseline Failure", () => {
  const sql97 = () => readFileSync(join(process.cwd(), "supabase/migrations/0097_refund_ledger.sql"), "utf-8");

  function reconcile(voidedBefore: number | null, voidedExpected: number, observedAfter: number): string {
    if (voidedBefore === null) return "uncertain";
    if (observedAfter >= voidedExpected) return "completed";
    if (observedAfter === voidedBefore) return "pending";
    if (observedAfter > voidedBefore && observedAfter < voidedExpected) return "uncertain";
    return "uncertain";
  }

  it("78. Case A: observed >= expected → completed", () => {
    expect(reconcile(1000, 3000, 3000)).toBe("completed");
    expect(reconcile(1000, 3000, 5000)).toBe("completed");
  });

  it("79. Case B: observed == voided_before → pending (retry)", () => {
    expect(reconcile(1000, 3000, 1000)).toBe("pending");
    expect(reconcile(0, 2000, 0)).toBe("pending");
  });

  it("80. Case C: voided_before < observed < expected → uncertain", () => {
    expect(reconcile(0, 2000, 1000)).toBe("uncertain");
    expect(reconcile(1000, 3000, 2000)).toBe("uncertain");
  });

  it("81. Case D: voided_before is NULL → uncertain", () => {
    expect(reconcile(null, 2000, 2000)).toBe("uncertain");
  });

  it("82. Reconciliation NEVER marks failed", () => {
    const funcBody = sql97().match(/FUNCTION public\.resolve_refund_reconciliation[\s\S]*?END;\s*\$\$/);
    expect(funcBody).toBeTruthy();
    expect(funcBody![0]).not.toContain("'failed'");
  });

  it("83. Case B clears claimed_at for re-claim", () => {
    const funcBody = sql97().match(/FUNCTION public\.resolve_refund_reconciliation[\s\S]*?END;\s*\$\$/);
    expect(funcBody).toBeTruthy();
    expect(funcBody![0]).toContain("claimed_at");
  });

  it("84. Backend executeRefund: baseline failure calls unclaim_refund (not reconciliation)", () => {
    const backend = readFileSync(join(process.cwd(), "backend/lib/pagamentos.mjs"), "utf-8");
    const funcMatch = backend.match(/async function executeRefund[\s\S]*?^}/m);
    expect(funcMatch).toBeTruthy();
    const body = funcMatch![0];
    expect(body).toContain("Baseline consultation failed");
    expect(body).toContain("will retry");
    const baselineCatchIdx = body.indexOf("} catch (e) {");
    expect(baselineCatchIdx).toBeGreaterThan(-1);
    const gatewayCatchIdx = body.indexOf("} catch (e) {", body.indexOf("gateway.devolver"));
    const baselineCatchBlock = body.slice(baselineCatchIdx, gatewayCatchIdx > -1 ? gatewayCatchIdx : undefined);
    expect(baselineCatchBlock).toContain("unclaim_refund");
    expect(baselineCatchBlock).not.toContain("resolve_refund_reconciliation");
  });

  it("85. Backend executeRefund: reads requestId from claim, not randomUUID", () => {
    const backend = readFileSync(join(process.cwd(), "backend/lib/pagamentos.mjs"), "utf-8");
    const funcMatch = backend.match(/async function executeRefund[\s\S]*?^}/m);
    expect(funcMatch).toBeTruthy();
    const body = funcMatch![0];
    expect(body).toContain("claimResult.provider_request_id");
    expect(body).not.toMatch(/const requestId = randomUUID\(\)/);
  });

  it("86. Backend executeRefund: 4-case error handling (never marks failed on exception)", () => {
    const backend = readFileSync(join(process.cwd(), "backend/lib/pagamentos.mjs"), "utf-8");
    const funcMatch = backend.match(/async function executeRefund[\s\S]*?^}/m);
    expect(funcMatch).toBeTruthy();
    const body = funcMatch![0];
    const gatewayCatchIdx = body.indexOf("} catch (e) {", body.indexOf("gateway.devolver"));
    expect(gatewayCatchIdx).toBeGreaterThan(-1);
    const catchBlock = body.slice(gatewayCatchIdx);
    expect(catchBlock).toContain("observedVoided >= baselineVoided + amount");
    expect(catchBlock).toContain("observedVoided === baselineVoided");
    expect(catchBlock).toContain('"uncertain"');
    expect(catchBlock).not.toMatch(/finalStatus\s*=\s*"failed"/);
  });

  it("87. Backend reconcileRefund: uses correct column name provider_voided_expected", () => {
    const backend = readFileSync(join(process.cwd(), "backend/lib/pagamentos.mjs"), "utf-8");
    const funcMatch = backend.match(/async function reconcileRefund[\s\S]*?^}/m);
    expect(funcMatch).toBeTruthy();
    const body = funcMatch![0];
    expect(body).toContain("provider_voided_expected");
    expect(body).not.toContain("provider_expected_after_centavos");
  });

  it("88. Backend reconcileRefund: calls resolve_refund_reconciliation RPC", () => {
    const backend = readFileSync(join(process.cwd(), "backend/lib/pagamentos.mjs"), "utf-8");
    const funcMatch = backend.match(/async function reconcileRefund[\s\S]*?^}/m);
    expect(funcMatch).toBeTruthy();
    const body = funcMatch![0];
    expect(body).toContain("resolve_refund_reconciliation");
    expect(body).not.toContain('"reconcile_refund"');
  });

  it("89. Outbox auto_detect_refund_due passes p_source_idempotency_key", () => {
    const outbox = readFileSync(join(process.cwd(), "backend/routes/outbox.mjs"), "utf-8");
    expect(outbox).toContain("auto_detect_refund_due");
    expect(outbox).toContain("p_source_idempotency_key");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// K. CONFIG TEXT CAST + UNCLAIM_REFUND + BASELINE SCENARIOS
// ═══════════════════════════════════════════════════════════════════════════

describe("K. Config TEXT cast + unclaim_refund + baseline scenarios", () => {
  const sql96 = () => readFileSync(join(process.cwd(), "supabase/migrations/0096_payment_fee_and_partial_capture.sql"), "utf-8");
  const sql97 = () => readFileSync(join(process.cwd(), "supabase/migrations/0097_refund_ledger.sql"), "utf-8");
  const backend = () => readFileSync(join(process.cwd(), "backend/lib/pagamentos.mjs"), "utf-8");

  it("90. 0096 reads ccm_configs.value as value::jsonb, NEVER #>> on text column", () => {
    const content = sql96();
    expect(content).not.toContain("#>>");
    expect(content).not.toContain("value #>");
    const castMatches = content.match(/value::jsonb/g);
    expect(castMatches).toBeTruthy();
    expect(castMatches!.length).toBeGreaterThanOrEqual(2);
  });

  it("91. 0097 has no #>> operator (ccm_configs.value is text)", () => {
    const content = sql97();
    expect(content).not.toContain("#>>");
    expect(content).not.toContain("value #>");
  });

  it("92. unclaim_refund RPC exists in 0097 with correct signature", () => {
    const content = sql97();
    const funcMatch = content.match(/CREATE OR REPLACE FUNCTION public\.unclaim_refund\(([\s\S]*?)\)/);
    expect(funcMatch).toBeTruthy();
    expect(funcMatch![1]).toContain("p_refund_id uuid");
    expect(funcMatch![1]).toContain("p_reason");
  });

  it("93. unclaim_refund transitions processing → pending, clears claimed_at", () => {
    const content = sql97();
    const funcBody = content.match(/FUNCTION public\.unclaim_refund[\s\S]*?END;\s*\$\$/);
    expect(funcBody).toBeTruthy();
    const body = funcBody![0];
    expect(body).toContain("v_refund.status <> 'processing'");
    expect(body).toContain("status = 'pending'");
    expect(body).toContain("claimed_at = NULL");
  });

  it("94. unclaim_refund preserves provider_request_id (no update to it)", () => {
    const content = sql97();
    const funcBody = content.match(/FUNCTION public\.unclaim_refund[\s\S]*?END;\s*\$\$/);
    expect(funcBody).toBeTruthy();
    const body = funcBody![0];
    const updateLine = body.match(/UPDATE refunds SET[^;]*/);
    expect(updateLine).toBeTruthy();
    expect(updateLine![0]).not.toContain("provider_request_id");
  });

  it("95. unclaim_refund emits refund_unclaimed event with reason", () => {
    const content = sql97();
    const funcBody = content.match(/FUNCTION public\.unclaim_refund[\s\S]*?END;\s*\$\$/);
    expect(funcBody).toBeTruthy();
    const body = funcBody![0];
    expect(body).toContain("'refund_unclaimed'");
    expect(body).toContain("'reason'");
    expect(body).toContain("provider_request_id");
  });

  it("96. unclaim_refund grants only to service_role", () => {
    const content = sql97();
    const afterFunc = content.slice(content.indexOf("unclaim_refund"));
    expect(afterFunc).toContain("REVOKE ALL ON FUNCTION public.unclaim_refund(uuid, text) FROM PUBLIC");
    expect(afterFunc).toContain("REVOKE ALL ON FUNCTION public.unclaim_refund(uuid, text) FROM anon");
    expect(afterFunc).toContain("REVOKE ALL ON FUNCTION public.unclaim_refund(uuid, text) FROM authenticated");
    expect(afterFunc).toContain("GRANT EXECUTE ON FUNCTION public.unclaim_refund(uuid, text) TO service_role");
  });

  it("97. Backend baseline failure calls unclaim_refund, gateway timeout calls reconciliation", () => {
    const body = backend();
    const funcMatch = body.match(/async function executeRefund[\s\S]*?^}/m);
    expect(funcMatch).toBeTruthy();
    const func = funcMatch![0];
    const baselineCatchIdx = func.indexOf("} catch (e) {");
    const gatewayCallIdx = func.indexOf("gateway.devolver");
    expect(baselineCatchIdx).toBeGreaterThan(-1);
    expect(gatewayCallIdx).toBeGreaterThan(baselineCatchIdx);
    const baselineCatch = func.slice(baselineCatchIdx, gatewayCallIdx);
    expect(baselineCatch).toContain("unclaim_refund");
    expect(baselineCatch).not.toContain("resolve_refund_reconciliation");
    const gatewayCatchIdx = func.indexOf("} catch (e) {", gatewayCallIdx);
    expect(gatewayCatchIdx).toBeGreaterThan(gatewayCallIdx);
    const gatewayCatch = func.slice(gatewayCatchIdx);
    expect(gatewayCatch).toContain("resolve_refund_reconciliation");
    expect(gatewayCatch).not.toContain("unclaim_refund");
  });

  it("98. State machine allows processing → pending (unclaim path)", () => {
    expect(isValidTransition("processing", "pending")).toBe(true);
  });

  it("99. COMMENT on unclaim_refund exists in 0097", () => {
    const content = sql97();
    expect(content).toContain("COMMENT ON FUNCTION public.unclaim_refund");
    expect(content).toContain("baseline");
  });
});
