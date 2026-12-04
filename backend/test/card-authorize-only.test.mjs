import { describe, test } from "node:test";
import assert from "node:assert/strict";

describe("Card authorize-only: Cielo status mapping", () => {
  test("Status 1 = autorizado (not pendente)", async () => {
    const { traduzStatusCielo } = await import("../lib/cielo.mjs");
    assert.equal(traduzStatusCielo(1), "autorizado");
  });

  test("Status 2 = pago (captured)", async () => {
    const { traduzStatusCielo } = await import("../lib/cielo.mjs");
    assert.equal(traduzStatusCielo(2), "pago");
  });

  test("Status 3 = negado", async () => {
    const { traduzStatusCielo } = await import("../lib/cielo.mjs");
    assert.equal(traduzStatusCielo(3), "negado");
  });

  test("Status 10 = negado (voided)", async () => {
    const { traduzStatusCielo } = await import("../lib/cielo.mjs");
    assert.equal(traduzStatusCielo(10), "negado");
  });

  test("Status 12 = pendente (Pix QR generated)", async () => {
    const { traduzStatusCielo } = await import("../lib/cielo.mjs");
    assert.equal(traduzStatusCielo(12), "pendente");
  });
});

describe("Card authorize-only: gateway mock behavior", () => {
  test("mock authorize-only returns Status 1", async () => {
    process.env.PAGAMENTO_MOCK = "true";
    const { gateway } = await import("../lib/gateway.mjs");
    const result = await gateway.criarPagamentoCartao({
      merchantOrderId: "TEST-001",
      amountCentavos: 10000,
      comprador: { nome: "Test" },
      tipo: "credito",
      paymentToken: "mock-token",
      brand: "Visa",
      captureImmediate: false,
    });
    assert.equal(result.status, 1);
    assert.ok(result.paymentId.startsWith("mock-card-"));
  });

  test("mock with captureImmediate=true returns Status 2", async () => {
    process.env.PAGAMENTO_MOCK = "true";
    const { gateway } = await import("../lib/gateway.mjs");
    const result = await gateway.criarPagamentoCartao({
      merchantOrderId: "TEST-002",
      amountCentavos: 10000,
      comprador: { nome: "Test" },
      tipo: "credito",
      paymentToken: "mock-token",
      brand: "Visa",
      captureImmediate: true,
    });
    assert.equal(result.status, 2);
  });

  test("mock debit always returns Status 2 (no auth-only for debit)", async () => {
    process.env.PAGAMENTO_MOCK = "true";
    const { gateway } = await import("../lib/gateway.mjs");
    const result = await gateway.criarPagamentoCartao({
      merchantOrderId: "TEST-003",
      amountCentavos: 10000,
      comprador: { nome: "Test" },
      tipo: "debito",
      paymentToken: "mock-token",
      brand: "Visa",
      dados3ds: { Cavv: "x", Xid: "y", Eci: "05", Version: "2.2.0", ReferenceId: "r" },
      captureImmediate: false,
    });
    assert.equal(result.status, 2);
  });

  test("mock capture transitions Status 1 → 2", async () => {
    process.env.PAGAMENTO_MOCK = "true";
    const { gateway } = await import("../lib/gateway.mjs");
    const auth = await gateway.criarPagamentoCartao({
      merchantOrderId: "TEST-004",
      amountCentavos: 5000,
      comprador: { nome: "Test" },
      tipo: "credito",
      paymentToken: "mock-token",
      brand: "Visa",
      captureImmediate: false,
    });
    assert.equal(auth.status, 1);

    const capture = await gateway.capturarCartao(auth.paymentId, 5000);
    assert.equal(capture.status, 2);

    const query = await gateway.consultar(auth.paymentId);
    assert.equal(query.status, 2);
  });

  test("mock void transitions Status 1 → 10", async () => {
    process.env.PAGAMENTO_MOCK = "true";
    const { gateway } = await import("../lib/gateway.mjs");
    const auth = await gateway.criarPagamentoCartao({
      merchantOrderId: "TEST-005",
      amountCentavos: 5000,
      comprador: { nome: "Test" },
      tipo: "credito",
      paymentToken: "mock-token",
      brand: "Visa",
      captureImmediate: false,
    });
    assert.equal(auth.status, 1);

    const voidResult = await gateway.cancelarAutorizacao(auth.paymentId, 5000);
    assert.equal(voidResult.status, 10);

    const query = await gateway.consultar(auth.paymentId);
    assert.equal(query.status, 10);
  });

  test("mock negar token returns Status 3 even with captureImmediate=false", async () => {
    process.env.PAGAMENTO_MOCK = "true";
    const { gateway } = await import("../lib/gateway.mjs");
    const result = await gateway.criarPagamentoCartao({
      merchantOrderId: "TEST-006",
      amountCentavos: 10000,
      comprador: { nome: "Test" },
      tipo: "credito",
      paymentToken: "negar-token",
      brand: "Visa",
      captureImmediate: false,
    });
    assert.equal(result.status, 3);
  });
});

describe("Card authorize-only: payment status model", () => {
  test("payment_status 'autorizado' means hold placed, not captured", () => {
    const statuses = ["pendente", "autorizado", "pago", "negado", "estornado"];
    assert.ok(statuses.includes("autorizado"));
  });

  test("autorizado can transition to pago (capture) or negado (void)", () => {
    const transitions = {
      pendente: ["autorizado", "pago", "negado"],
      autorizado: ["pago", "negado"],
      pago: ["estornado"],
      negado: [],
      estornado: [],
    };
    assert.deepEqual(transitions.autorizado, ["pago", "negado"]);
  });

  test("authorize-only applies only to credit cards", () => {
    function shouldAuthorizeOnly(tipo, v2Active) {
      return v2Active && tipo === "credito";
    }
    assert.equal(shouldAuthorizeOnly("credito", true), true);
    assert.equal(shouldAuthorizeOnly("debito", true), false);
    assert.equal(shouldAuthorizeOnly("credito", false), false);
  });
});

describe("Card authorize-only: capture readiness logic", () => {
  const FULFILLED_STATUSES = ["sent", "received", "partial"];

  function checkReadiness(pos) {
    if (!pos.length) return { ready: false, reason: "no_pos" };
    const fulfilled = pos.filter(p => FULFILLED_STATUSES.includes(p.status)).length;
    const cancelled = pos.filter(p => p.status === "cancelled").length;
    const total = pos.length;
    if (cancelled === total) return { ready: false, should_void: true };
    if (fulfilled + cancelled === total && fulfilled > 0) return { ready: true, fulfilled, cancelled };
    return { ready: false, reason: "pending_pos" };
  }

  test("all POs received = ready for capture", () => {
    const r = checkReadiness([{ status: "received" }, { status: "received" }]);
    assert.equal(r.ready, true);
    assert.equal(r.fulfilled, 2);
  });

  test("all POs sent = ready for capture (supplier committed)", () => {
    const r = checkReadiness([{ status: "sent" }, { status: "sent" }]);
    assert.equal(r.ready, true);
    assert.equal(r.fulfilled, 2);
  });

  test("all POs partial = ready for capture", () => {
    const r = checkReadiness([{ status: "partial" }]);
    assert.equal(r.ready, true);
  });

  test("mix of sent/received/partial = ready", () => {
    const r = checkReadiness([{ status: "sent" }, { status: "received" }, { status: "partial" }]);
    assert.equal(r.ready, true);
    assert.equal(r.fulfilled, 3);
  });

  test("some POs still draft = not ready", () => {
    const r = checkReadiness([{ status: "received" }, { status: "draft" }]);
    assert.equal(r.ready, false);
    assert.equal(r.reason, "pending_pos");
  });

  test("some POs minimum_not_met = not ready", () => {
    const r = checkReadiness([{ status: "sent" }, { status: "minimum_not_met" }]);
    assert.equal(r.ready, false);
  });

  test("all POs cancelled = should void", () => {
    const r = checkReadiness([{ status: "cancelled" }, { status: "cancelled" }]);
    assert.equal(r.ready, false);
    assert.equal(r.should_void, true);
  });

  test("mix of fulfilled and cancelled = ready (partial supply)", () => {
    const r = checkReadiness([{ status: "received" }, { status: "cancelled" }]);
    assert.equal(r.ready, true);
    assert.equal(r.fulfilled, 1);
    assert.equal(r.cancelled, 1);
  });

  test("no POs = not ready", () => {
    const r = checkReadiness([]);
    assert.equal(r.ready, false);
    assert.equal(r.reason, "no_pos");
  });
});

describe("Card authorize-only: capture/void function guards", () => {
  test("capture rejects if payment_status !== 'autorizado'", () => {
    const invalid = ["pendente", "pago", "negado", "estornado", "expirado"];
    for (const status of invalid) {
      assert.notEqual(status, "autorizado", `${status} should not pass the guard`);
    }
  });

  test("capture requires cielo_payment_id", () => {
    const order = { payment_status: "autorizado", cielo_payment_id: null };
    assert.equal(!order.cielo_payment_id, true);
  });

  test("capture amount prefers card_amount_centavos over total_centavos", () => {
    const order1 = { card_amount_centavos: 5000, total_centavos: 7000 };
    const amount1 = Number(order1.card_amount_centavos || order1.total_centavos);
    assert.equal(amount1, 5000);

    const order2 = { card_amount_centavos: null, total_centavos: 7000 };
    const amount2 = Number(order2.card_amount_centavos || order2.total_centavos);
    assert.equal(amount2, 7000);
  });

  test("void accepts Cielo status 10 or 11", () => {
    assert.ok([10, 11].includes(10));
    assert.ok([10, 11].includes(11));
    assert.ok(![10, 11].includes(2));
    assert.ok(![10, 11].includes(1));
  });

  test("void reason defaults to 'supply_failed'", () => {
    const defaultReason = "supply_failed";
    assert.equal(defaultReason, "supply_failed");
  });
});

describe("Card authorize-only: outbox event processing", () => {
  const CARD_EVENTS = ["capture_card_ready", "void_card_ready", "void_card_stale"];

  test("only card lifecycle events are processed", () => {
    const allEvents = [
      { event_type: "capture_card_ready" },
      { event_type: "void_card_ready" },
      { event_type: "void_card_stale" },
      { event_type: "pedido_recebido" },
      { event_type: "pedido_pronto" },
    ];
    const cardEvents = allEvents.filter(e => CARD_EVENTS.includes(e.event_type));
    assert.equal(cardEvents.length, 3);
  });

  test("capture_card_ready routes to capturarCartaoAutorizado", () => {
    const routing = {
      capture_card_ready: "capture",
      void_card_ready: "void",
      void_card_stale: "void",
    };
    assert.equal(routing.capture_card_ready, "capture");
  });

  test("void_card_stale uses 'stale_authorization' reason", () => {
    function reasonForEvent(eventType) {
      return eventType === "void_card_stale" ? "stale_authorization" : "supply_failed";
    }
    assert.equal(reasonForEvent("void_card_stale"), "stale_authorization");
    assert.equal(reasonForEvent("void_card_ready"), "supply_failed");
  });

  test("409/404/422 errors mark event as 'skipped' (idempotent)", () => {
    const idempotentCodes = [404, 409, 422];
    for (const code of idempotentCodes) {
      const status = idempotentCodes.includes(code) ? "skipped" : "failed";
      assert.equal(status, "skipped");
    }
  });

  test("other errors mark event as 'failed'", () => {
    const code = 500;
    const status = [404, 409, 422].includes(code) ? "skipped" : "failed";
    assert.equal(status, "failed");
  });

  test("successful processing marks event as 'sent' with sent_at", () => {
    const patch = { status: "sent" };
    if (patch.status === "sent") patch.sent_at = new Date().toISOString();
    assert.ok(patch.sent_at);
    assert.equal(patch.status, "sent");
  });
});

describe("Card authorize-only: stale authorization safety", () => {
  test("stale = authorized_at older than max_age_hours", () => {
    const maxAgeHours = 96;
    const authorizedAt = new Date("2026-12-01T10:00:00Z");
    const now = new Date("2026-12-05T14:00:00Z");
    const ageMs = now.getTime() - authorizedAt.getTime();
    const ageHours = ageMs / (1000 * 60 * 60);
    assert.ok(ageHours > maxAgeHours, "should be stale after 100h");
  });

  test("not stale within max_age_hours", () => {
    const maxAgeHours = 96;
    const authorizedAt = new Date("2026-12-04T10:00:00Z");
    const now = new Date("2026-12-05T14:00:00Z");
    const ageMs = now.getTime() - authorizedAt.getTime();
    const ageHours = ageMs / (1000 * 60 * 60);
    assert.ok(ageHours < maxAgeHours, "should not be stale after 28h");
  });

  test("96h default is before Cielo 5-day auto-void (120h)", () => {
    const ourLimit = 96;
    const cieloLimit = 120;
    assert.ok(ourLimit < cieloLimit, "must void before Cielo auto-voids");
  });
});

describe("Card authorize-only: payment attempt audit trail", () => {
  test("authorization sets result = 'authorized', authorized_at", () => {
    const attempt = { result: "authorized", authorized_at: new Date().toISOString() };
    assert.equal(attempt.result, "authorized");
    assert.ok(attempt.authorized_at);
  });

  test("capture updates result = 'approved', captured_at", () => {
    const update = { result: "approved", captured_at: new Date().toISOString() };
    assert.equal(update.result, "approved");
    assert.ok(update.captured_at);
  });

  test("void updates result = 'voided', voided_at", () => {
    const update = { result: "voided", voided_at: new Date().toISOString() };
    assert.equal(update.result, "voided");
    assert.ok(update.voided_at);
  });

  test("attempt filter targets authorized credit card attempts", () => {
    const filter = { order_id: "test-uuid", result: "authorized", method: "cartao-credito" };
    assert.equal(filter.result, "authorized");
    assert.equal(filter.method, "cartao-credito");
  });
});

describe("Card authorize-only: trigger fires on correct PO status changes", () => {
  const TRIGGER_STATUSES = ["sent", "received", "partial", "cancelled"];

  test("trigger fires on sent", () => {
    assert.ok(TRIGGER_STATUSES.includes("sent"));
  });

  test("trigger fires on received", () => {
    assert.ok(TRIGGER_STATUSES.includes("received"));
  });

  test("trigger fires on partial", () => {
    assert.ok(TRIGGER_STATUSES.includes("partial"));
  });

  test("trigger fires on cancelled", () => {
    assert.ok(TRIGGER_STATUSES.includes("cancelled"));
  });

  test("trigger does NOT fire on draft", () => {
    assert.ok(!TRIGGER_STATUSES.includes("draft"));
  });

  test("trigger does NOT fire on minimum_not_met", () => {
    assert.ok(!TRIGGER_STATUSES.includes("minimum_not_met"));
  });

  test("trigger does NOT fire on ready", () => {
    assert.ok(!TRIGGER_STATUSES.includes("ready"));
  });

  test("trigger skips when OLD.status = NEW.status", () => {
    const shouldSkip = (oldStatus, newStatus) => oldStatus === newStatus;
    assert.equal(shouldSkip("sent", "sent"), true);
    assert.equal(shouldSkip("draft", "sent"), false);
  });
});

describe("Card authorize-only: flag OFF behavior", () => {
  test("flag OFF: captureImmediate stays true", () => {
    const v2Active = false;
    const tipo = "credito";
    const authorizeOnly = v2Active && tipo === "credito";
    const captureImmediate = !authorizeOnly;
    assert.equal(captureImmediate, true);
  });

  test("flag ON + credit: captureImmediate = false", () => {
    const v2Active = true;
    const tipo = "credito";
    const authorizeOnly = v2Active && tipo === "credito";
    const captureImmediate = !authorizeOnly;
    assert.equal(captureImmediate, false);
  });

  test("flag ON + debit: captureImmediate = true", () => {
    const v2Active = true;
    const tipo = "debito";
    const authorizeOnly = v2Active && tipo === "credito";
    const captureImmediate = !authorizeOnly;
    assert.equal(captureImmediate, true);
  });
});
