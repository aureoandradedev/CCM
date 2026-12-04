/**
 * Reorder — allows a customer to re-create a cancelled order at current prices.
 *
 * Spec ref: section 7.1 "itens salvos; [Refazer pedido]"
 * Spec ref: section 7.4 "ao refazer, preços acompanham a plataforma,
 *           mostrados item a item"
 *
 * Flow:
 *   1. prepare: reads items from cancelled order + looks up current prices
 *   2. confirm: creates new order via criarPedido with same items/customer/delivery
 */
import { db } from "./supabase.mjs";
import { ErroPedido, criarPedido } from "./pedido.mjs";
import { precoUnitarioCentavos, centavos, atacadoAtivo } from "./precos.mjs";

export async function prepareReorder(orderId, userId) {
  const { data, error } = await db().rpc("prepare_reorder", {
    p_order_id: orderId,
    p_profile_id: userId,
  });
  if (error) throw new ErroPedido(500, error.message);
  if (!data?.ok) throw new ErroPedido(422, data?.error || "Não foi possível refazer o pedido.");

  const originalItems = data.items;
  const productIds = originalItems
    .map((i) => i.product_id)
    .filter(Boolean);

  if (!productIds.length) {
    throw new ErroPedido(422, "Nenhum produto disponível para refazer o pedido.");
  }

  const { data: products, error: prodErr } = await db()
    .from("products")
    .select("id, sku, name, unit, images, retail_price, wholesale_price, wholesale_min_qty, active, stock")
    .in("id", productIds);

  if (prodErr) throw new ErroPedido(500, prodErr.message);

  const prodMap = new Map((products || []).map((p) => [p.id, p]));

  const items = [];
  const unavailable = [];
  const priceChanges = [];

  for (const orig of originalItems) {
    const p = prodMap.get(orig.product_id);
    if (!p || !p.active) {
      unavailable.push({ product_id: orig.product_id, name: orig.name, reason: "indisponivel" });
      continue;
    }
    if (p.stock !== null && p.stock !== undefined && p.stock <= 0) {
      unavailable.push({ product_id: orig.product_id, name: orig.name, reason: "esgotado" });
      continue;
    }

    const qty = orig.qty;
    const currentUnit = precoUnitarioCentavos(p, qty);
    const currentRetail = centavos(p.retail_price);
    const currentLine = currentUnit * qty;
    const originalUnit = orig.original_unit_price_centavos;
    const originalLine = orig.original_line_centavos;

    const changed = currentUnit !== originalUnit;
    if (changed) {
      priceChanges.push({
        product_id: orig.product_id,
        name: orig.name,
        qty,
        original_unit_centavos: originalUnit,
        current_unit_centavos: currentUnit,
        diff_centavos: currentUnit - originalUnit,
        original_line_centavos: originalLine,
        current_line_centavos: currentLine,
      });
    }

    items.push({
      product_id: orig.product_id,
      name: orig.name,
      sku: orig.sku || p.sku,
      image: orig.image || (p.images?.[0] ?? null),
      unit: orig.unit || p.unit,
      qty,
      price_tier: atacadoAtivo(p, qty) ? "wholesale" : "retail",
      current_unit_price_centavos: currentUnit,
      current_retail_price_centavos: currentRetail,
      current_line_centavos: currentLine,
      original_unit_price_centavos: originalUnit,
      original_line_centavos: originalLine,
      price_changed: changed,
    });
  }

  return {
    ok: true,
    original_order_id: data.original_order_id,
    original_code: data.original_code,
    delivery_method: data.delivery_method,
    customer: data.customer,
    address: data.address,
    address_id: data.address_id,
    items,
    unavailable,
    price_changes: priceChanges,
    has_price_changes: priceChanges.length > 0,
    has_unavailable: unavailable.length > 0,
  };
}

export async function confirmReorder(orderId, userId, paymentMethod = null) {
  const prepared = await prepareReorder(orderId, userId);

  if (!prepared.items.length) {
    throw new ErroPedido(422, "Nenhum produto disponível para refazer o pedido.");
  }

  const body = {
    items: prepared.items.map((i) => ({
      productId: i.product_id,
      qty: i.qty,
    })),
    customer: prepared.customer,
    deliveryMethod: prepared.delivery_method,
    address: prepared.address,
    addressId: prepared.address_id,
    paymentMethod,
    creationKey: `reorder:${orderId}:${Date.now()}`,
    origin: "reorder",
  };

  const result = await criarPedido(body, { id: userId });

  await db().rpc("record_reorder", {
    p_original_order_id: orderId,
    p_new_order_id: result.id,
    p_price_changes: prepared.price_changes,
  });

  return {
    ok: true,
    new_order: result,
    original_order_id: orderId,
    original_code: prepared.original_code,
    price_changes: prepared.price_changes,
    unavailable: prepared.unavailable,
  };
}
