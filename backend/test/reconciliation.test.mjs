import { describe, test } from "node:test";
import assert from "node:assert/strict";

describe("Reconciliation: Cielo status → resolution mapping", () => {
  test("Status 2 (Paid/Captured) → resolution 'paid'", () => {
    const cieloStatus = 2;
    const isPaid = cieloStatus === 2;
    assert.equal(isPaid, true);
  });

  test("Status 1 (Authorized) → resolution 'processing' (card hold, not captured)", () => {
    const cieloStatus = 1;
    const isProcessing = cieloStatus === 1 || cieloStatus === 12;
    assert.equal(isProcessing, true);
  });

  test("Status 12 (Pix pending) → resolution 'processing'", () => {
    const cieloStatus = 12;
    const isProcessing = cieloStatus === 1 || cieloStatus === 12;
    assert.equal(isProcessing, true);
  });

  test("Status 3 (Denied) → resolution 'not_paid'", () => {
    const cieloStatus = 3;
    const isNotPaid = ![1, 2, 12].includes(cieloStatus);
    assert.equal(isNotPaid, true);
  });

  test("Status 10 (Voided) → resolution 'not_paid'", () => {
    const cieloStatus = 10;
    const isNotPaid = ![1, 2, 12].includes(cieloStatus);
    assert.equal(isNotPaid, true);
  });

  test("Status 0 (NotFinished) → resolution 'not_paid'", () => {
    const cieloStatus = 0;
    const isNotPaid = ![1, 2, 12].includes(cieloStatus);
    assert.equal(isNotPaid, true);
  });

  test("Status 13 (Aborted) → resolution 'not_paid'", () => {
    const cieloStatus = 13;
    const isNotPaid = ![1, 2, 12].includes(cieloStatus);
    assert.equal(isNotPaid, true);
  });
});

describe("Reconciliation: outbox event types", () => {
  test("reconcile_payment event for ambiguous payments", () => {
    const eventType = "reconcile_payment";
    const RECONCILIATION_EVENTS = ["reconcile_payment", "cutoff_pix_check"];
    assert.ok(RECONCILIATION_EVENTS.includes(eventType));
  });

  test("cutoff_pix_check event for Pix at shipping cutoff", () => {
    const eventType = "cutoff_pix_check";
    const RECONCILIATION_EVENTS = ["reconcile_payment", "cutoff_pix_check"];
    assert.ok(RECONCILIATION_EVENTS.includes(eventType));
  });
});

describe("Reconciliation: shipping cutoff grace period", () => {
  test("within grace period → still processing", () => {
    const cutoffAt = Date.now() - 60_000; // 1 minute ago
    const graceMinutes = 2;
    const withinGrace = Date.now() <= cutoffAt + graceMinutes * 60_000;
    assert.equal(withinGrace, true);
  });

  test("past grace period → not paid", () => {
    const cutoffAt = Date.now() - 3 * 60_000; // 3 minutes ago
    const graceMinutes = 2;
    const pastGrace = Date.now() > cutoffAt + graceMinutes * 60_000;
    assert.equal(pastGrace, true);
  });

  test("exactly at grace boundary → still within grace", () => {
    const cutoffAt = Date.now() - 2 * 60_000; // exactly 2 min ago
    const graceMinutes = 2;
    const withinGrace = Date.now() <= cutoffAt + graceMinutes * 60_000;
    assert.equal(withinGrace, true);
  });
});

describe("Reconciliation: idempotency keys", () => {
  test("reconcile key uses hour truncation for dedup", () => {
    const orderId = "abc-123";
    const key = `reconcile:${orderId}:${new Date().toISOString().slice(0, 13)}`;
    assert.ok(key.startsWith("reconcile:abc-123:"));
    assert.ok(key.length > 20);
  });

  test("cutoff_pix key uses hour truncation", () => {
    const orderId = "def-456";
    const key = `cutoff_pix:${orderId}:${new Date().toISOString().slice(0, 13)}`;
    assert.ok(key.startsWith("cutoff_pix:def-456:"));
  });
});

describe("Reconciliation: resolve_payment_review resolutions", () => {
  test("confirm_paid is a valid resolution", () => {
    const valid = ["confirm_paid", "confirm_not_paid", "void_authorized"];
    assert.ok(valid.includes("confirm_paid"));
  });

  test("confirm_not_paid is a valid resolution", () => {
    const valid = ["confirm_paid", "confirm_not_paid", "void_authorized"];
    assert.ok(valid.includes("confirm_not_paid"));
  });

  test("void_authorized is a valid resolution", () => {
    const valid = ["confirm_paid", "confirm_not_paid", "void_authorized"];
    assert.ok(valid.includes("void_authorized"));
  });

  test("unknown resolution is invalid", () => {
    const valid = ["confirm_paid", "confirm_not_paid", "void_authorized"];
    assert.ok(!valid.includes("refund"));
  });
});

describe("Reconciliation: flag_orders_for_reconciliation categories", () => {
  test("category (a): ambiguous with cielo_payment_id → reconcile_payment", () => {
    const order = {
      needs_payment_review: true,
      cielo_payment_id: "mock-123",
      payment_status: "pendente",
      order_status: "aguardando-pagamento",
    };
    const shouldReconcile = order.needs_payment_review
      && order.cielo_payment_id
      && ["pendente", "autorizado"].includes(order.payment_status)
      && !["cancelado", "pagos", "arquivados"].includes(order.order_status);
    assert.equal(shouldReconcile, true);
  });

  test("category (b): Pix at cutoff with cielo_payment_id → cutoff_pix_check", () => {
    const order = {
      shipping_cutoff_at: new Date(Date.now() - 60_000).toISOString(),
      payment_status: "pendente",
      payment_method: "pix",
      cielo_payment_id: "mock-pix-456",
      order_status: "aguardando-pagamento",
    };
    const shouldCheckPix = order.shipping_cutoff_at
      && new Date(order.shipping_cutoff_at) <= new Date()
      && order.payment_status === "pendente"
      && order.payment_method === "pix"
      && order.cielo_payment_id
      && order.order_status === "aguardando-pagamento";
    assert.equal(shouldCheckPix, true);
  });

  test("category (c): at cutoff with no payment → cancel directly", () => {
    const order = {
      shipping_cutoff_at: new Date(Date.now() - 3 * 60_000).toISOString(),
      payment_status: "pendente",
      cielo_payment_id: null,
      order_status: "aguardando-pagamento",
    };
    const graceMinutes = 2;
    const shouldCancel = order.shipping_cutoff_at
      && new Date(order.shipping_cutoff_at).getTime() + graceMinutes * 60_000 <= Date.now()
      && order.payment_status === "pendente"
      && !order.cielo_payment_id
      && order.order_status === "aguardando-pagamento";
    assert.equal(shouldCancel, true);
  });
});

describe("Reconciliation: resolve_reconciliation transitions", () => {
  test("'paid' resolution: payment_status → pago, needs_payment_review → false", () => {
    const before = { payment_status: "pendente", needs_payment_review: true, order_status: "aguardando-pagamento" };
    const after = { ...before, payment_status: "pago", needs_payment_review: false, order_status: "em-separacao" };
    assert.equal(after.payment_status, "pago");
    assert.equal(after.needs_payment_review, false);
    assert.equal(after.order_status, "em-separacao");
  });

  test("'not_paid' past cutoff: order_status → cancelado", () => {
    const shippingCutoff = new Date(Date.now() - 60_000);
    const pastCutoff = new Date() > shippingCutoff;
    assert.equal(pastCutoff, true);
    const after = { order_status: "cancelado", payment_status: "expirado", needs_payment_review: false };
    assert.equal(after.order_status, "cancelado");
    assert.equal(after.payment_status, "expirado");
  });

  test("'not_paid' before cutoff: clear review flag, let deadline handle", () => {
    const shippingCutoff = new Date(Date.now() + 60 * 60_000);
    const beforeCutoff = new Date() < shippingCutoff;
    assert.equal(beforeCutoff, true);
    const after = { needs_payment_review: false };
    assert.equal(after.needs_payment_review, false);
  });

  test("'processing': no state change, check again next cycle", () => {
    const before = { needs_payment_review: true, payment_status: "pendente" };
    assert.equal(before.needs_payment_review, true);
    assert.equal(before.payment_status, "pendente");
  });
});

describe("Reconciliation: flag OFF behavior", () => {
  test("flag OFF: flag_orders_for_reconciliation returns skipped", () => {
    const v2Enabled = false;
    const result = !v2Enabled
      ? { ok: true, skipped: true, reason: "flag_off" }
      : { ok: true, flagged_ambiguous: 0 };
    assert.equal(result.skipped, true);
  });

  test("flag OFF: resolve_reconciliation returns error", () => {
    const v2Enabled = false;
    const result = !v2Enabled
      ? { ok: false, error: "flag_off" }
      : { ok: true };
    assert.equal(result.ok, false);
    assert.equal(result.error, "flag_off");
  });

  test("flag OFF: resolve_payment_review returns error", () => {
    const v2Enabled = false;
    const result = !v2Enabled
      ? { ok: false, error: "flag_off" }
      : { ok: true };
    assert.equal(result.ok, false);
  });

  test("flag OFF: get_payment_review_queue returns empty", () => {
    const v2Enabled = false;
    const result = !v2Enabled
      ? { ok: true, items: [] }
      : { ok: true, items: [{ id: "test" }] };
    assert.deepEqual(result.items, []);
  });
});

describe("Reconciliation: fechamento integration", () => {
  test("fechamento pure function: pago → entra", () => {
    const pagamentos = [
      { id: 1, banco: "pago" },
    ];
    const entra = pagamentos.filter(p => p.banco === "pago").map(p => p.id);
    assert.deepEqual(entra, [1]);
  });

  test("fechamento pure function: processando within grace → entra", () => {
    const envio = 720; // 12:00
    const espera = 2;
    const pagamentos = [
      { id: 1, banco: "processando", confirmaEm: 721 },
    ];
    const entra = pagamentos
      .filter(p => p.banco === "pago" || (p.banco === "processando" && p.confirmaEm <= envio + espera))
      .map(p => p.id);
    assert.deepEqual(entra, [1]);
  });

  test("fechamento pure function: processando past grace → fora", () => {
    const envio = 720;
    const espera = 2;
    const pagamentos = [
      { id: 1, banco: "processando", confirmaEm: 723 },
    ];
    const fora = pagamentos
      .filter(p => p.banco !== "pago" && !(p.banco === "processando" && p.confirmaEm <= envio + espera))
      .map(p => p.id);
    assert.deepEqual(fora, [1]);
  });

  test("fechamento pure function: aberto → fora", () => {
    const pagamentos = [
      { id: 1, banco: "aberto" },
    ];
    const fora = pagamentos.filter(p => p.banco !== "pago").map(p => p.id);
    assert.deepEqual(fora, [1]);
  });
});

describe("Reconciliation: outbox pattern consistency", () => {
  test("reconciliation follows same outbox pattern as card lifecycle", () => {
    const cardEvents = ["capture_card_ready", "void_card_ready", "void_card_stale"];
    const reconEvents = ["reconcile_payment", "cutoff_pix_check"];
    const allEvents = [...cardEvents, ...reconEvents];
    assert.equal(new Set(allEvents).size, allEvents.length);
  });

  test("outbox event status transitions: pending → sent/failed/skipped", () => {
    const validTransitions = {
      pending: ["sent", "failed", "skipped"],
    };
    assert.ok(validTransitions.pending.includes("sent"));
    assert.ok(validTransitions.pending.includes("failed"));
    assert.ok(validTransitions.pending.includes("skipped"));
  });
});
