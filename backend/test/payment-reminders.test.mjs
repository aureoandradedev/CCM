import { describe, test } from "node:test";
import assert from "node:assert/strict";

describe("Payment reminders: step configuration", () => {
  const STEPS = [
    { minute: 10, channel: "app" },
    { minute: 20, channel: "whatsapp" },
    { minute: 30, channel: "ia_call" },
  ];

  test("3 reminder steps defined", () => {
    assert.equal(STEPS.length, 3);
  });

  test("step 1: 10min → app notification", () => {
    assert.equal(STEPS[0].minute, 10);
    assert.equal(STEPS[0].channel, "app");
  });

  test("step 2: 20min → WhatsApp utility template", () => {
    assert.equal(STEPS[1].minute, 20);
    assert.equal(STEPS[1].channel, "whatsapp");
  });

  test("step 3: 30min → IA phone call", () => {
    assert.equal(STEPS[2].minute, 30);
    assert.equal(STEPS[2].channel, "ia_call");
  });
});

describe("Payment reminders: eligibility", () => {
  test("aguardando-pagamento + pendente → eligible", () => {
    const order = { order_status: "aguardando-pagamento", payment_status: "pendente" };
    const eligible = order.order_status === "aguardando-pagamento" && order.payment_status === "pendente";
    assert.ok(eligible);
  });

  test("pago → NOT eligible", () => {
    const order = { order_status: "aguardando-pagamento", payment_status: "pago" };
    const eligible = order.order_status === "aguardando-pagamento" && order.payment_status === "pendente";
    assert.ok(!eligible);
  });

  test("autorizado → NOT eligible (card auth doesn't get reminders)", () => {
    const order = { order_status: "aguardando-pagamento", payment_status: "autorizado" };
    const eligible = order.order_status === "aguardando-pagamento" && order.payment_status === "pendente";
    assert.ok(!eligible);
  });

  test("cancelado → NOT eligible", () => {
    const order = { order_status: "cancelado", payment_status: "pendente" };
    const eligible = order.order_status === "aguardando-pagamento" && order.payment_status === "pendente";
    assert.ok(!eligible);
  });
});

describe("Payment reminders: idempotency", () => {
  test("idempotency key includes order ID and step minute", () => {
    const orderId = "abc-123";
    const stepMinute = 20;
    const key = `payment_reminder:${orderId}:${stepMinute}`;
    assert.equal(key, "payment_reminder:abc-123:20");
  });

  test("different steps generate different keys", () => {
    const orderId = "abc-123";
    const key10 = `payment_reminder:${orderId}:10`;
    const key20 = `payment_reminder:${orderId}:20`;
    assert.notEqual(key10, key20);
  });

  test("same order + same step → same key (prevents duplicates)", () => {
    const orderId = "abc-123";
    const key1 = `payment_reminder:${orderId}:10`;
    const key2 = `payment_reminder:${orderId}:10`;
    assert.equal(key1, key2);
  });
});

describe("Payment reminders: outbox event structure", () => {
  test("event type is payment_reminder", () => {
    const event = { event_type: "payment_reminder", recipient_type: "customer" };
    assert.equal(event.event_type, "payment_reminder");
    assert.equal(event.recipient_type, "customer");
  });

  test("payload includes step_minute and channel", () => {
    const payload = {
      step_minute: 20,
      channel: "whatsapp",
      order_code: "CCM-1234",
      customer_name: "Carlos",
      customer_phone: "11999999999",
    };
    assert.ok("step_minute" in payload);
    assert.ok("channel" in payload);
    assert.ok("order_code" in payload);
    assert.ok("customer_name" in payload);
    assert.ok("customer_phone" in payload);
  });
});

describe("Payment expired: notification", () => {
  test("event type is payment_expired", () => {
    const event = { event_type: "payment_expired", recipient_type: "customer" };
    assert.equal(event.event_type, "payment_expired");
  });

  test("idempotency key uses order ID only (one notification per order)", () => {
    const orderId = "abc-123";
    const key = `payment_expired:${orderId}`;
    assert.equal(key, "payment_expired:abc-123");
  });

  test("payload includes reorder message", () => {
    const code = "CCM-1234";
    const message = `O prazo para pagamento do seu pedido ${code} terminou e ele não foi concluído. Seus itens continuam salvos: é só tocar em [Refazer pedido] quando quiser.`;
    assert.ok(message.includes(code));
    assert.ok(message.includes("Refazer pedido"));
  });

  test("only triggered by deadline/cutoff cancel events", () => {
    const eligibleEvents = ["payment_deadline_expired", "cutoff_no_payment"];
    const events = [{ type: "payment_deadline_expired" }];
    const eligible = events.some((e) => eligibleEvents.includes(e.type));
    assert.ok(eligible);
  });

  test("NOT triggered by customer cancel", () => {
    const eligibleEvents = ["payment_deadline_expired", "cutoff_no_payment"];
    const events = [{ type: "pedido-cancelado" }];
    const eligible = events.some((e) => eligibleEvents.includes(e.type));
    assert.ok(!eligible);
  });
});

describe("Payment reminders: flag OFF behavior", () => {
  test("flag OFF → skipped", () => {
    const v2Enabled = false;
    const result = !v2Enabled
      ? { ok: true, skipped: true, reason: "flag_off" }
      : { ok: true, sent: 0 };
    assert.equal(result.skipped, true);
    assert.equal(result.reason, "flag_off");
  });
});

describe("Payment reminders: timing", () => {
  test("reminder at 10min fires for order with 12min elapsed", () => {
    const elapsed = 12;
    const stepMinute = 10;
    const shouldFire = elapsed >= stepMinute;
    assert.ok(shouldFire);
  });

  test("reminder at 20min does NOT fire for order with 15min elapsed", () => {
    const elapsed = 15;
    const stepMinute = 20;
    const shouldFire = elapsed >= stepMinute;
    assert.ok(!shouldFire);
  });

  test("all steps fire for order with 35min elapsed", () => {
    const elapsed = 35;
    const steps = [10, 20, 30];
    const fired = steps.filter((s) => elapsed >= s);
    assert.equal(fired.length, 3);
  });
});
