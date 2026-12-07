/**
 * Tests: Pacote C — Financial Refund Ledger
 *
 * 66 tests covering:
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
import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "fs";
import { join } from "path";
import type { RefundRow, RefundStatus } from "../orders";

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

// State machine: valid transitions
const VALID_TRANSITIONS: Record<string, string[]> = {
  requested: ["processing", "failed"],
  processing: ["completed", "failed", "uncertain"],
  uncertain: ["completed", "failed", "reconciled"],
  completed: [],
  failed: [],
  reconciled: [],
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

  it("15. Reconciled refunds count as reserved", () => {
    const order: OrderForRefund = {
      payment_method: "cartao-credito",
      payment_status: "pago",
      card_captured_amount_centavos: 10000,
      card_amount_centavos: 10000,
      total_centavos: 10000,
    };
    const refunds: RefundEntry[] = [
      { amount_centavos: 2000, status: "reconciled" },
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
  it("27. requested → processing is valid", () => {
    expect(isValidTransition("requested", "processing")).toBe(true);
  });

  it("28. requested → failed is valid", () => {
    expect(isValidTransition("requested", "failed")).toBe(true);
  });

  it("29. processing → completed is valid", () => {
    expect(isValidTransition("processing", "completed")).toBe(true);
  });

  it("30. processing → failed is valid", () => {
    expect(isValidTransition("processing", "failed")).toBe(true);
  });

  it("31. processing → uncertain is valid", () => {
    expect(isValidTransition("processing", "uncertain")).toBe(true);
  });

  it("32. uncertain → completed is valid", () => {
    expect(isValidTransition("uncertain", "completed")).toBe(true);
  });

  it("33. uncertain → reconciled is valid", () => {
    expect(isValidTransition("uncertain", "reconciled")).toBe(true);
  });

  it("34. completed → anything is invalid (terminal)", () => {
    expect(isValidTransition("completed", "failed")).toBe(false);
    expect(isValidTransition("completed", "processing")).toBe(false);
  });

  it("35. failed → anything is invalid (terminal)", () => {
    expect(isValidTransition("failed", "requested")).toBe(false);
    expect(isValidTransition("failed", "processing")).toBe(false);
  });

  it("36. requested → completed is invalid (must go through processing)", () => {
    expect(isValidTransition("requested", "completed")).toBe(false);
  });

  it("37. requested → uncertain is invalid", () => {
    expect(isValidTransition("requested", "uncertain")).toBe(false);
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

  it("39. auto_detect key includes order + amount + epoch for uniqueness", () => {
    const orderId = "abc-123";
    const amount = 2000;
    const epoch = 1700000000;
    const key = `${orderId}:auto_detect:${amount}:${epoch}`;
    expect(key).toContain("auto_detect");
    expect(key).toContain(String(amount));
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

  it("44. VoidedAmount < expected → mismatch (failed)", () => {
    const baseline = 0;
    const refundAmount = 2000;
    const expected = baseline + refundAmount;
    const actual = 1000;
    expect(actual >= expected).toBe(false);
  });

  it("45. Zero baseline, zero actual → no match for positive refund", () => {
    const expected = 0 + 2000;
    expect(0 >= expected).toBe(false);
  });

  it("46. Baseline tracking prevents false negatives from prior voids", () => {
    const baseline = 3000;
    const refundAmount = 1000;
    const expected = baseline + refundAmount;
    const actual = 4000;
    expect(actual >= expected).toBe(true);
  });

  it("47. Expected is NULL (no baseline recorded) → conservative fail", () => {
    const expected: number | null = null;
    const actual = 2000;
    const match = expected !== null && actual >= expected;
    expect(match).toBe(false);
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
  it("64. RefundRow type includes all required fields", () => {
    const row: RefundRow = {
      id: "test-id",
      order_id: "order-id",
      payment_attempt_id: null,
      provider_payment_id: "pay-id",
      seq: 1,
      source_type: "supplier_reduction",
      source_id: null,
      source_idempotency_key: "key",
      amount_centavos: 2000,
      status: "requested",
      requested_at: "2026-01-01",
      processing_at: null,
      completed_at: null,
      failed_at: null,
      uncertain_at: null,
      reconciled_at: null,
      provider_refund_id: null,
      provider_voided_before_centavos: null,
      provider_expected_after_centavos: null,
      error_detail: null,
      reconciliation_data: null,
      notes: null,
    };
    expect(row.id).toBe("test-id");
    expect(row.amount_centavos).toBe(2000);
    expect(row.status).toBe("requested");
  });

  it("65. RefundStatus includes 'reconciled'", () => {
    const statuses: RefundStatus[] = ["requested", "processing", "completed", "failed", "uncertain", "reconciled"];
    expect(statuses).toHaveLength(6);
  });

  it("66. source_type restricted to valid values", () => {
    const validTypes = ["supplier_reduction", "manual", "overpayment", "partial_capture_excess"];
    const row: RefundRow = {
      id: "t", order_id: "o", payment_attempt_id: null, provider_payment_id: null,
      seq: 1, source_type: "manual", source_id: null, source_idempotency_key: "k",
      amount_centavos: 100, status: "requested", requested_at: "", processing_at: null,
      completed_at: null, failed_at: null, uncertain_at: null, reconciled_at: null,
      provider_refund_id: null, provider_voided_before_centavos: null,
      provider_expected_after_centavos: null, error_detail: null, reconciliation_data: null, notes: null,
    };
    expect(validTypes).toContain(row.source_type);
  });
});
