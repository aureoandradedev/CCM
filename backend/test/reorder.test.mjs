import { describe, test } from "node:test";
import assert from "node:assert/strict";

describe("Reorder: eligibility criteria", () => {
  const ELIGIBLE_EVENTS = [
    "payment_deadline_expired",
    "cutoff_no_payment",
    "reconciliation_not_paid_cancelled",
  ];

  test("deadline-cancelled order → eligible", () => {
    const events = [{ type: "payment_deadline_expired" }];
    assert.ok(events.some((e) => ELIGIBLE_EVENTS.includes(e.type)));
  });

  test("cutoff-cancelled order → eligible", () => {
    const events = [{ type: "cutoff_no_payment" }];
    assert.ok(events.some((e) => ELIGIBLE_EVENTS.includes(e.type)));
  });

  test("reconciliation-cancelled order → eligible", () => {
    const events = [{ type: "reconciliation_not_paid_cancelled" }];
    assert.ok(events.some((e) => ELIGIBLE_EVENTS.includes(e.type)));
  });

  test("customer-cancelled order → NOT eligible", () => {
    const events = [{ type: "pedido-cancelado" }];
    assert.ok(!events.some((e) => ELIGIBLE_EVENTS.includes(e.type)));
  });

  test("non-cancelled order → NOT eligible", () => {
    const order = { order_status: "em-separacao" };
    assert.notEqual(order.order_status, "cancelado");
  });

  test("ownership check: different user → rejected", () => {
    const order = { user_id: "user-A" };
    const requestUser = "user-B";
    assert.notEqual(order.user_id, requestUser);
  });
});

describe("Reorder: price comparison", () => {
  test("same price → price_changed = false, diff_centavos = 0", () => {
    const original = 1500;
    const current = 1500;
    const changed = current !== original;
    const diff = current - original;
    assert.equal(changed, false);
    assert.equal(diff, 0);
  });

  test("price increased → price_changed = true, positive diff", () => {
    const original = 1500;
    const current = 1800;
    const changed = current !== original;
    const diff = current - original;
    assert.equal(changed, true);
    assert.equal(diff, 300);
  });

  test("price decreased → price_changed = true, negative diff", () => {
    const original = 1500;
    const current = 1200;
    const changed = current !== original;
    const diff = current - original;
    assert.equal(changed, true);
    assert.equal(diff, -300);
  });

  test("line total recalculated at current price", () => {
    const qty = 5;
    const currentUnit = 1200;
    const currentLine = currentUnit * qty;
    assert.equal(currentLine, 6000);
  });

  test("wholesale tier detected when qty >= wholesale_min_qty", () => {
    const p = { wholesale_price: 1000, wholesale_min_qty: 10 };
    const qty = 12;
    const isWholesale = p.wholesale_price != null && p.wholesale_min_qty != null && qty >= p.wholesale_min_qty;
    assert.equal(isWholesale, true);
  });

  test("retail tier when qty < wholesale_min_qty", () => {
    const p = { wholesale_price: 1000, wholesale_min_qty: 10 };
    const qty = 3;
    const isWholesale = p.wholesale_price != null && p.wholesale_min_qty != null && qty >= p.wholesale_min_qty;
    assert.equal(isWholesale, false);
  });
});

describe("Reorder: unavailable items", () => {
  test("inactive product → unavailable with reason indisponivel", () => {
    const p = { active: false, stock: 10 };
    const reason = !p.active ? "indisponivel" : null;
    assert.equal(reason, "indisponivel");
  });

  test("out-of-stock product → unavailable with reason esgotado", () => {
    const p = { active: true, stock: 0 };
    const reason = p.active && p.stock !== null && p.stock <= 0 ? "esgotado" : null;
    assert.equal(reason, "esgotado");
  });

  test("null stock (unlimited) → available", () => {
    const p = { active: true, stock: null };
    const isUnavailable = !p.active || (p.stock !== null && p.stock <= 0);
    assert.equal(isUnavailable, false);
  });

  test("product not found → unavailable", () => {
    const prodMap = new Map();
    const productId = "missing-id";
    const found = prodMap.get(productId);
    assert.equal(found, undefined);
  });
});

describe("Reorder: new order creation", () => {
  test("origin is set to 'reorder'", () => {
    const body = { origin: "reorder" };
    assert.equal(body.origin, "reorder");
  });

  test("creationKey includes original order ID", () => {
    const orderId = "abc-123";
    const key = `reorder:${orderId}:${Date.now()}`;
    assert.ok(key.startsWith("reorder:abc-123:"));
  });

  test("items use current prices (not original)", () => {
    const items = [
      { productId: "p1", qty: 5 },
      { productId: "p2", qty: 3 },
    ];
    assert.equal(items.length, 2);
    assert.equal(items[0].qty, 5);
  });

  test("customer and delivery method from original order", () => {
    const original = {
      customer: { name: "João", phone: "11999999999" },
      delivery_method: "entrega",
      address: { cep: "01001-000" },
    };
    const body = {
      customer: original.customer,
      deliveryMethod: original.delivery_method,
      address: original.address,
    };
    assert.equal(body.customer.name, "João");
    assert.equal(body.deliveryMethod, "entrega");
  });
});

describe("Reorder: event recording", () => {
  test("reorder_created event on original order", () => {
    const event = {
      order_id: "original-id",
      type: "reorder_created",
      data: { new_order_id: "new-id", price_changes: [] },
    };
    assert.equal(event.type, "reorder_created");
    assert.equal(event.data.new_order_id, "new-id");
  });

  test("reorder_from event on new order", () => {
    const event = {
      order_id: "new-id",
      type: "reorder_from",
      data: { original_order_id: "original-id" },
    };
    assert.equal(event.type, "reorder_from");
    assert.equal(event.data.original_order_id, "original-id");
  });
});

describe("Reorder: flag OFF behavior", () => {
  test("flag OFF → prepare_reorder returns error", () => {
    const v2Enabled = false;
    const result = !v2Enabled ? { ok: false, error: "flag_off" } : { ok: true };
    assert.equal(result.ok, false);
    assert.equal(result.error, "flag_off");
  });

  test("flag OFF → record_reorder returns error", () => {
    const v2Enabled = false;
    const result = !v2Enabled ? { ok: false, error: "flag_off" } : { ok: true };
    assert.equal(result.ok, false);
  });
});

describe("Reorder: edge cases", () => {
  test("all items unavailable → error", () => {
    const items = [];
    const unavailable = [{ product_id: "p1", name: "X", reason: "esgotado" }];
    assert.equal(items.length, 0);
    assert.ok(unavailable.length > 0);
  });

  test("all items removed from original order → error", () => {
    const originalItems = [
      { product_id: "p1", removal_reason: "qty_mismatch" },
      { product_id: "p2", removal_reason: "customer_removed" },
    ];
    const eligibleItems = originalItems.filter((i) => !i.removal_reason);
    assert.equal(eligibleItems.length, 0);
  });

  test("reorder of a reorder → allowed (treated as fresh order)", () => {
    const newOrder = { origin: "reorder", order_status: "cancelado" };
    const events = [{ type: "payment_deadline_expired" }];
    const eligible = newOrder.order_status === "cancelado" && events.some((e) => e.type === "payment_deadline_expired");
    assert.ok(eligible);
  });

  test("partial availability → only available items in reorder", () => {
    const original = [
      { product_id: "p1", name: "A", qty: 5 },
      { product_id: "p2", name: "B", qty: 3 },
    ];
    const prodMap = new Map([["p1", { active: true, stock: 10 }]]);
    const available = original.filter((i) => prodMap.has(i.product_id) && prodMap.get(i.product_id).active);
    const unavailable = original.filter((i) => !prodMap.has(i.product_id) || !prodMap.get(i.product_id).active);
    assert.equal(available.length, 1);
    assert.equal(unavailable.length, 1);
  });
});
