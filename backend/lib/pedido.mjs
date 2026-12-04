/**
 * Criação de pedido SERVER-SIDE (porte do handlerCriarPedido do mercado para o
 * modelo do CCM: varejo x atacado por quantidade, desconto Pix, frete simples).
 *
 * O cliente manda só ids + quantidades + dados de contato/entrega. Preços,
 * totais, frete, status e código nascem aqui. Idempotência por creation_key.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";

import { config } from "./config.mjs";
import { db, registrarEvento } from "./supabase.mjs";
import { atacadoAtivo, calcularFrete, descontoPixCentavos, metodoEhPix, metodoOnline, precoUnitarioCentavos, centavos } from "./precos.mjs";
import { computeShipments } from "./delivery-promise.mjs";
import { routeAndReserveCcmStock } from "./ccm-stock.mjs";
import { rankAllProducts, extractWinnerBackup } from "./ranking.mjs";
import { getTimeoutConfigs, calculateEffectiveTimeout, computeExpiresAt, computeExpiresAtBusiness, computeLadderSteps, getSupplierCalendar, minutesUntilCutoff } from "./supplier-timeout.mjs";

export class ErroPedido extends Error {
  constructor(status, erro, extra = {}) {
    super(erro);
    this.status = status;
    this.extra = extra;
  }
}

const METODOS = new Set(["pix", "cartao-pendente", "cartao-credito", "cartao-debito", "na-entrega", "boleto", "faturado"]);

/* ---------------- validações reaproveitadas do mercado ---------------- */
const digitos = (v) => String(v ?? "").replace(/\D+/g, "");

export function validarCPF(raw) {
  const c = digitos(raw);
  if (c.length !== 11 || /^(\d)\1{10}$/.test(c)) return false;
  const dv = (base) => {
    let s = 0;
    for (let i = 0; i < base.length; i++) s += Number(base[i]) * (base.length + 1 - i);
    const r = (s * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return dv(c.slice(0, 9)) === Number(c[9]) && dv(c.slice(0, 10)) === Number(c[10]);
}
export function validarCNPJ(raw) {
  const c = digitos(raw);
  if (c.length !== 14 || /^(\d)\1{13}$/.test(c)) return false;
  const calc = (len) => {
    const w = len === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    let s = 0;
    for (let i = 0; i < len; i++) s += Number(c[i]) * w[i];
    const r = s % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return calc(12) === Number(c[12]) && calc(13) === Number(c[13]);
}

function hojeSaoPaulo() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

/* ---------------- rate limit por cliente / documento (memória) ------------- */
const janelas = new Map();
setInterval(() => {
  const agora = Date.now();
  for (const [k, w] of janelas) {
    if (w.every((t) => agora - t >= config.pedidoRateWindowMs)) janelas.delete(k);
  }
}, 5 * 60_000);
function checarRateLimit(customerHash) {
  const agora = Date.now();
  const w = janelas.get(customerHash) || [];
  const recentes = w.filter((t) => agora - t < config.pedidoRateWindowMs);
  if (recentes.length >= config.pedidoRateMax) throw new ErroPedido(429, "Muitos pedidos em pouco tempo. Aguarde um minuto.");
  recentes.push(agora);
  janelas.set(customerHash, recentes);
}

function customerHashDe(document) {
  if (!config.pedidoHmacSecret || config.pedidoHmacSecret.length < 32) {
    console.error("[pedido] PEDIDO_HMAC_SECRET não configurado (mínimo 32 caracteres).");
    throw new ErroPedido(503, "Serviço temporariamente indisponível.");
  }
  return "c_" + createHmac("sha256", config.pedidoHmacSecret).update(digitos(document)).digest("hex").slice(0, 32);
}

function cartHash(itens) {
  const base = itens
    .map((i) => `${i.productId}x${i.qty}`)
    .sort()
    .join("|");
  return createHmac("sha256", "cart").update(base).digest("hex").slice(0, 16);
}

async function lerSettings() {
  const { data } = await db().from("site_settings").select("key, value").in("key", ["frete", "descontos", "entrega_bloqueio"]);
  const map = Object.fromEntries((data || []).map((r) => [r.key, r.value || {}]));
  return { frete: map.frete || {}, descontos: map.descontos || {}, bloqueio: map.entrega_bloqueio || {} };
}

/* ---------------- montagem canônica dos itens ---------------- */
export async function montarItens(itensBrutos) {
  if (!Array.isArray(itensBrutos) || !itensBrutos.length) throw new ErroPedido(400, "Carrinho vazio.");
  if (itensBrutos.length > 200) throw new ErroPedido(400, "Carrinho com itens demais.");

  const agrupado = new Map();
  for (const it of itensBrutos) {
    const id = String(it?.productId || "").trim();
    const qty = Math.floor(Number(it?.qty));
    if (!id || !Number.isInteger(qty) || qty < 1) throw new ErroPedido(400, "Item inválido no carrinho.");
    agrupado.set(id, (agrupado.get(id) || 0) + qty);
  }

  const ids = [...agrupado.keys()];
  const { data: produtos, error } = await db()
    .from("products")
    .select("id, sku, name, unit, images, retail_price, wholesale_price, wholesale_min_qty, supplier_id, category_slug, stock, max_per_order, max_per_order_enabled, active, cost_centavos, winning_offer_id, master_product_id, expected_availability_date")
    .in("id", ids);
  if (error) {
    console.error("[pedido] Falha ao ler produtos:", error.message);
    throw new ErroPedido(500, "Falha ao carregar os produtos. Tente novamente.");
  }
  const porId = new Map((produtos || []).map((p) => [p.id, p]));

  const rejeitados = [];
  const itens = [];
  for (const [id, qty] of agrupado) {
    const p = porId.get(id);
    if (!p || !p.active) {
      rejeitados.push({ productId: id, erro: "indisponivel" });
      continue;
    }
    if (p.stock !== null && p.stock !== undefined && p.stock <= 0) {
      rejeitados.push({ productId: id, erro: "esgotado", nome: p.name });
      continue;
    }
    const teto = p.max_per_order_enabled && p.max_per_order ? Number(p.max_per_order) : config.pedidoMaxQtdUn;
    if (qty > teto) {
      rejeitados.push({ productId: id, erro: "acima-do-limite", nome: p.name, limite: teto });
      continue;
    }
    if (p.stock !== null && p.stock !== undefined && qty > p.stock) {
      rejeitados.push({ productId: id, erro: "sem-estoque", nome: p.name, limite: p.stock });
      continue;
    }
    const unit = precoUnitarioCentavos(p, qty);
    const retail = centavos(p.retail_price);
    itens.push({
      product_id: p.id,
      supplier_id: p.supplier_id,
      category_slug: p.category_slug,
      name: p.name,
      sku: p.sku,
      image: p.images?.[0] || null,
      unit: p.unit,
      qty,
      price_tier: atacadoAtivo(p, qty) ? "wholesale" : "retail",
      unit_price_centavos: unit,
      retail_price_centavos: retail,
      line_centavos: unit * qty,
      supplier_cost_centavos: p.cost_centavos ?? null,
      supplier_offer_id: p.winning_offer_id ?? null,
      master_product_id: p.master_product_id ?? null,
      expected_availability_date: p.expected_availability_date ?? null,
      stock: p.stock ?? null,
    });
  }
  if (rejeitados.length) throw new ErroPedido(422, "Alguns itens não puderam ser adicionados.", { itens: rejeitados });
  return itens;
}

/** Bloqueio de entregas (admin › Conteúdo): ativo e sem data, ou ativo até a data informada. */
export function entregaBloqueada(bloqueio) {
  if (bloqueio?.ativo !== true) return false;
  return !bloqueio.data || hojeSaoPaulo() < String(bloqueio.data);
}

/** Já pagou algum pedido com este documento? (desconto de primeira compra) */
export async function ehPrimeiraCompra(document) {
  const doc = digitos(document);
  if (!doc) return false;
  const { count } = await db().from("orders").select("id", { count: "exact", head: true }).eq("customer->>document", doc).eq("payment_status", "pago");
  return !count;
}

/**
 * Descontos (regras do admin em site_settings.descontos):
 *  - por seção: % sobre os itens daquela categoria
 *  - primeira compra: % sobre o subtotal (não acumula com o Pix: vale o maior)
 *  - Pix: % sobre o subtotal
 */
export function calcularTotais({ itens, paymentMethod, deliveryMethod, settings, primeiraCompra = false }) {
  const retail = itens.reduce((s, i) => s + i.retail_price_centavos * i.qty, 0);
  const subtotal = itens.reduce((s, i) => s + i.line_centavos, 0);
  const d = settings.descontos || {};
  const secoes = d.secoes || {};
  let descontoSecao = 0;
  for (const it of itens) {
    const pct = Number(secoes[it.category_slug] || 0);
    if (pct > 0) descontoSecao += Math.round((it.line_centavos * pct) / 100);
  }
  const base = subtotal - descontoSecao;
  const pix = metodoEhPix(paymentMethod) ? descontoPixCentavos(base, d) : 0;
  const pctPrimeira = d.primeiraCompra?.ativo && primeiraCompra ? Number(d.primeiraCompra.percentual || 0) : 0;
  const primeira = pctPrimeira > 0 ? Math.round((base * pctPrimeira) / 100) : 0;
  const detalhe = [];
  if (descontoSecao) detalhe.push({ tipo: "secao", valor: descontoSecao });
  let principal = 0;
  if (primeira >= pix && primeira > 0) {
    principal = primeira;
    detalhe.push({ tipo: "primeira-compra", pct: pctPrimeira, valor: primeira });
  } else if (pix > 0) {
    principal = pix;
    detalhe.push({ tipo: "pix", pct: Number(d.pixPct ?? 5), valor: pix });
  }
  const desconto = descontoSecao + principal;
  const { freightCentavos, rule } = calcularFrete({ deliveryMethod, subtotalCentavos: subtotal, frete: settings.frete });
  return {
    retail_subtotal_centavos: retail,
    subtotal_centavos: subtotal,
    wholesale_savings_centavos: retail - subtotal,
    discount_centavos: desconto,
    discount_commercial_centavos: desconto,
    discount_credit_centavos: 0,
    discount_detail: detalhe.length ? detalhe : null,
    freight_centavos: freightCentavos,
    freight_rule: rule,
    total_centavos: subtotal - desconto + freightCentavos,
  };
}

export function statusIniciais(paymentMethod) {
  if (paymentMethod != null && !METODOS.has(paymentMethod)) throw new ErroPedido(400, "Forma de pagamento inválida.");
  return { order_status: "aguardando-confirmacao", payment_status: "pendente" };
}

/* ---------------- criação ---------------- */
export async function criarPedido(body, usuario = null) {
  const b = body || {};
  const customer = b.customer || {};
  const name = String(customer.name || "").trim();
  const document = digitos(customer.document);
  const phone = digitos(customer.phone);
  const email = String(customer.email || "").trim().toLowerCase();

  if (!validarCPF(document) && !validarCNPJ(document)) throw new ErroPedido(400, "CPF ou CNPJ inválido.");
  if (name.length < 3) throw new ErroPedido(400, "Nome do cliente obrigatório.");
  if (phone.length < 10) throw new ErroPedido(400, "Telefone com DDD obrigatório.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ErroPedido(400, "E-mail inválido.");

  const paymentMethod = b.paymentMethod ? String(b.paymentMethod) : null;
  const { order_status, payment_status } = statusIniciais(paymentMethod);
  const deliveryMethod = b.deliveryMethod === "pickup" ? "pickup" : "delivery";

  const customerHash = customerHashDe(document);
  checarRateLimit(customerHash);

  const settings = await lerSettings();

  let address = null;
  if (deliveryMethod === "delivery") {
    const a = b.address || {};
    const cep = digitos(a.cep);
    if (cep.length !== 8) throw new ErroPedido(422, "CEP inválido.");
    for (const [k, label] of [["street", "rua"], ["number", "número"], ["district", "bairro"], ["city", "cidade"], ["state", "UF"]]) {
      if (!String(a[k] || "").trim()) throw new ErroPedido(422, `Endereço incompleto: falta ${label}.`);
    }
    if (entregaBloqueada(settings.bloqueio)) {
      throw new ErroPedido(422, settings.bloqueio?.mensagem || "Entregas temporariamente suspensas. Escolha retirada no fornecedor.", { code: "entrega-bloqueada" });
    }
    const state = String(a.state).trim().toUpperCase().slice(0, 2);
    const city = String(a.city).trim();
    const area = settings.frete?.deliveryArea;
    const FAIL_CLOSED = "Área de entrega temporariamente indisponível. Escolha retirada no fornecedor.";
    if (!area || area.mode !== "cities" && area.mode !== "uf") {
      throw new ErroPedido(422, FAIL_CLOSED, { code: "fora-da-area" });
    }
    const norm = (s) => String(s).trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
    const areaReject = area.rejectMessage || "Ainda não entregamos nessa região.";
    if (area.mode === "cities") {
      const allowed = Array.isArray(area.allowedCities) ? area.allowedCities : [];
      if (allowed.length === 0) {
        throw new ErroPedido(422, FAIL_CLOSED, { code: "fora-da-area" });
      }
      const normalizedAllowed = allowed.map(norm);
      if (!normalizedAllowed.includes(norm(city))) {
        throw new ErroPedido(422, areaReject, { code: "fora-da-area" });
      }
    } else if (area.mode === "uf") {
      const allowedUFs = Array.isArray(area.allowedUFs) ? area.allowedUFs : [];
      if (allowedUFs.length === 0) {
        throw new ErroPedido(422, FAIL_CLOSED, { code: "fora-da-area" });
      }
      if (!allowedUFs.map((s) => String(s).toUpperCase()).includes(state)) {
        throw new ErroPedido(422, areaReject, { code: "fora-da-area" });
      }
    }
    address = {
      cep,
      street: String(a.street).trim(),
      number: String(a.number).trim(),
      complement: String(a.complement || "").trim() || null,
      district: String(a.district).trim(),
      city: String(a.city).trim(),
      state,
      reference: String(a.reference || "").trim() || null,
    };
  }

  const itens = await montarItens(b.items);
  const primeiraCompra = settings.descontos?.primeiraCompra?.ativo ? await ehPrimeiraCompra(document) : false;
  const totais = calcularTotais({ itens, paymentMethod: paymentMethod ?? "", deliveryMethod, settings, primeiraCompra });
  if (paymentMethod && metodoOnline(paymentMethod) && totais.total_centavos < 1) throw new ErroPedido(400, "Valor mínimo para pagamento online é R$ 0,01.");

  // idempotência: mesmo cliente + mesmo requestId + mesmo carrinho = mesmo pedido
  const clientRequestId = String(b.clientRequestId || "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientRequestId))
    throw new ErroPedido(400, "clientRequestId deve ser um UUID válido.");
  const creationKey = `${customerHash}:${clientRequestId}:${cartHash(b.items)}`;
  {
    const { data: existente } = await db().from("orders").select("id, code, order_status, payment_status, pricing_version, total_centavos, freight_centavos, discount_centavos, subtotal_centavos").eq("creation_key", creationKey).maybeSingle();
    if (existente) return respostaPedido(existente, true);
  }

  const supplierIds = [...new Set(itens.map((i) => i.supplier_id).filter(Boolean))];
  const orderData = {
    profile_id: usuario?.id || null,
    customer: { name, document, phone, email },
    address,
    delivery_method: deliveryMethod,
    delivery_cep: address?.cep || null,
    delivery_date: b.deliveryDate || null,
    delivery_window: b.deliveryWindow || null,
    notes: String(b.notes || "").trim().slice(0, 500) || null,
    origin: String(b.origin || "site").slice(0, 30),
    payment_method: paymentMethod || null,
    payment_status,
    order_status,
    ...totais,
    pricing_version: 1,
    items_count: itens.reduce((s, i) => s + i.qty, 0),
    supplier_ids: supplierIds,
    creation_key: creationKey,
    customer_hash: customerHash,
    client_request_id: clientRequestId,
  };
  const orderItems = itens.map(({ category_slug: _, expected_availability_date: _ead, stock: _stk, ...rest }) => rest);

  const shipments = computeShipments(itens, deliveryMethod, totais.freight_centavos);

  const { data: criado, error } = await db().rpc("create_order_atomic", { p_order: orderData, p_items: orderItems, p_shipments: shipments });
  if (error) {
    if (/insufficient_stock/.test(error.message || "")) {
      const m = error.message.match(/insufficient_stock:([^:]+)/);
      throw new ErroPedido(409, `Estoque insuficiente para "${(m?.[1] || "produto").trim()}". Atualize o carrinho e tente novamente.`);
    }
    if (/orphan_items/.test(error.message || "")) {
      console.error("[pedido] Itens sem shipment atribuído:", error.message);
      throw new ErroPedido(500, "Erro interno ao agrupar entregas. Tente novamente.");
    }
    throw new ErroPedido(500, "Falha ao criar o pedido.");
  }
  if (criado.reaproveitado) return respostaPedido(criado, true);

  await registrarEvento(criado.id, "criado", { paymentMethod, deliveryMethod, itens: itens.length, total: totais.total_centavos }, usuario ? { kind: "customer", id: usuario.id } : { kind: "system" });

  // Query order_items (needed for both CCM reservation and supplier request flows)
  let oiMap = new Map();
  try {
    const { data: orderItemRows } = await db()
      .from("order_items")
      .select("id, product_id")
      .eq("order_id", criado.id);
    oiMap = new Map((orderItemRows || []).map((r) => [r.product_id, r.id]));
  } catch (e) {
    console.error("[order_items] query", criado.id, e?.message ?? e);
  }

  // CCM stock: route items and create reservations (no-op when flag OFF)
  // FAIL-CLOSED: when flag is ON and routing fails, re-throw to prevent
  // inconsistent supplier_requests (would use full qty instead of adjusted).
  let ccmRouting = null;
  try {
    ccmRouting = await routeAndReserveCcmStock(criado.id, itens, oiMap);
  } catch (e) {
    console.error("[ccm-stock] routing failed (fail-closed)", criado.id, e?.message ?? e);
    throw e instanceof ErroPedido ? e : new ErroPedido(500, "Falha no roteamento de estoque CCM.");
  }

  // G1/G8: Create supplier_requests (quantities adjusted for CCM routing)
  if (supplierIds.length > 0) {
    try {
      const suppliersPayload = supplierIds.map((sid) => {
        const supplierItems = itens.filter((i) => i.supplier_id === sid);
        const items = [];
        for (const i of supplierItems) {
          let qty = i.qty;
          if (ccmRouting) {
            qty = ccmRouting.supplierQtyByProduct.get(i.product_id) ?? i.qty;
            if (qty <= 0) continue;
          }
          items.push({
            order_item_id: oiMap.get(i.product_id) ?? null,
            master_product_id: i.master_product_id ?? null,
            product_name: i.name,
            quantity: qty,
            unit: i.unit ?? "un",
            unit_cost_centavos: i.supplier_cost_centavos ?? i.unit_price_centavos,
          });
        }
        return { supplier_id: sid, items };
      }).filter((s) => s.items.length > 0);

      if (suppliersPayload.length > 0) {
        await db().rpc("create_supplier_requests_for_order", {
          p_order_id: criado.id,
          p_suppliers: suppliersPayload,
        });

        // Bloco 2 V2: ranking + snapshot + roles + residual_qty + expires_at
        await initializeSupplierRoles(criado.id, suppliersPayload, itens, oiMap);
      } else if (ccmRouting && !ccmRouting.disabled) {
        // 100% CCM: no supplier_requests needed → advance directly to aguardando-pagamento
        await db().from("orders")
          .update({ order_status: "aguardando-pagamento" })
          .eq("id", criado.id)
          .eq("order_status", "aguardando-confirmacao");
        await registrarEvento(criado.id, "gate_liberado", { ccm_only: true, reason: "all_items_ccm" });
      }
    } catch (e) {
      console.error("[supplier_requests] pos-checkout", criado.id, e?.message ?? e);
    }
  } else if (ccmRouting && !ccmRouting.disabled) {
    // No suppliers at all + CCM active → 100% CCM, advance to aguardando-pagamento
    try {
      await db().from("orders")
        .update({ order_status: "aguardando-pagamento" })
        .eq("id", criado.id)
        .eq("order_status", "aguardando-confirmacao");
      await registrarEvento(criado.id, "gate_liberado", { ccm_only: true, reason: "no_suppliers" });
    } catch (e) {
      console.error("[ccm-gate] advance failed", criado.id, e?.message ?? e);
    }
  }

  // Gerar guest access token (7 dias)
  let accessToken = null;
  try {
    const tokenRaw = randomBytes(32).toString("hex");
    const tokenHash = createHash("sha256").update(tokenRaw).digest("hex");
    const expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    const { error: tokenErr } = await db().from("order_access_tokens").insert({
      order_id: criado.id,
      token_hash: tokenHash,
      expires_at: expiresAt,
      scope: "read_pay",
    });
    if (!tokenErr) accessToken = tokenRaw;
  } catch (e) {
    console.error("[access_token] generate", criado.id, e?.message ?? e);
  }

  // Save address for authenticated user (delivery only, deduplicate)
  if (usuario?.id && deliveryMethod === "delivery" && address) {
    try {
      const { data: existing } = await db()
        .from("addresses")
        .select("id")
        .eq("profile_id", usuario.id)
        .eq("cep", address.cep)
        .eq("street", address.street)
        .eq("number", address.number)
        .eq("district", address.district)
        .limit(1)
        .maybeSingle();
      if (!existing) {
        const meta = b.addressMeta || {};
        const addrLabel = typeof meta.label === "string" && meta.label.trim() ? meta.label.trim() : "Obra";
        const wantsDefault = !!meta.setAsDefault;
        const { count } = await db()
          .from("addresses")
          .select("id", { count: "exact", head: true })
          .eq("profile_id", usuario.id);
        const isFirst = !count;
        const makeDefault = isFirst || wantsDefault;
        if (wantsDefault && !isFirst) {
          await db().from("addresses").update({ is_default: false }).eq("profile_id", usuario.id).eq("is_default", true);
        }
        await db().from("addresses").insert({
          profile_id: usuario.id,
          label: addrLabel,
          cep: address.cep,
          street: address.street,
          number: address.number,
          complement: address.complement,
          district: address.district,
          city: address.city,
          state: address.state,
          reference: address.reference,
          is_default: makeDefault,
        });
      }
    } catch (e) {
      console.error("[address] save", criado.id, e?.message ?? e);
    }
  }

  return respostaPedido(criado, false, accessToken);
}

/**
 * Bloco 2 V2: after supplier_requests are created, compute ranking,
 * save snapshots, assign roles (vencedor/reserva), set expires_at,
 * and initialize residual_qty. When T <= T_min, create backup immediately.
 *
 * Gated by ccm_supplier_backup_enabled flag. When OFF, only initializes
 * residual_qty (required for cron to work when flag is later turned ON).
 */
async function initializeSupplierRoles(orderId, suppliersPayload, itens, oiMap) {
  try {
    // Check if backup feature is enabled
    const { data: flagOn } = await db().rpc("is_ccm_supplier_backup_enabled");

    // Build residuals: for every order_item that goes to a supplier, set residual_qty
    const residuals = [];
    for (const sp of suppliersPayload) {
      for (const item of sp.items) {
        if (item.order_item_id) {
          residuals.push({
            order_item_id: item.order_item_id,
            residual_qty: item.quantity,
          });
        }
      }
    }

    if (!flagOn) {
      // Flag OFF: only initialize residual_qty (critical for cron when flag turns ON)
      if (residuals.length > 0) {
        await db().rpc("initialize_order_supplier_roles", {
          p_order_id: orderId,
          p_roles: null,
          p_residuals: residuals,
        });
      }
      return;
    }

    // === Flag ON: full ranking + roles + expires_at ===

    // 1. Collect unique master_product_ids
    const masterIds = [...new Set(
      itens.filter((i) => i.master_product_id).map((i) => i.master_product_id),
    )];

    if (masterIds.length === 0) {
      // No master products → just set residual_qty
      if (residuals.length > 0) {
        await db().rpc("initialize_order_supplier_roles", {
          p_order_id: orderId,
          p_roles: null,
          p_residuals: residuals,
        });
      }
      return;
    }

    // 2. Fetch all active supplier_offers for these master_products
    const { data: offers, error: offErr } = await db()
      .from("supplier_offers")
      .select("id, master_product_id, supplier_id, cost_centavos, unit_cost_centavos, stock, lead_time_days, status")
      .in("master_product_id", masterIds)
      .eq("status", "ativa");

    if (offErr || !offers || offers.length === 0) {
      console.log("[ranking] no offers found, skipping ranking", offErr?.message);
      if (residuals.length > 0) {
        await db().rpc("initialize_order_supplier_roles", {
          p_order_id: orderId,
          p_roles: null,
          p_residuals: residuals,
        });
      }
      return;
    }

    // 3. Compute ranking per master_product
    const rankings = rankAllProducts(offers);

    // 4. Save ranking snapshots and determine winner/backup per product
    const winnerSuppliers = new Map();
    const backupSuppliers = new Map();

    for (const ranking of rankings) {
      const productOffers = offers.filter((o) => o.master_product_id === ranking.master_product_id);
      const { winner, backup } = extractWinnerBackup(ranking, productOffers);

      if (winner) {
        winnerSuppliers.set(ranking.master_product_id, winner);
      }
      if (backup) {
        backupSuppliers.set(ranking.master_product_id, backup);
      }

      // Save snapshot via RPC
      await db().rpc("save_ranking_snapshot", {
        p_order_id: orderId,
        p_master_product_id: ranking.master_product_id,
        p_winner_supplier_id: winner?.supplier_id ?? null,
        p_winner_offer_id: winner?.offer_id ?? null,
        p_winner_score: winner?.score ?? null,
        p_backup_supplier_id: backup?.supplier_id ?? null,
        p_backup_offer_id: backup?.offer_id ?? null,
        p_backup_score: backup?.score ?? null,
        p_ranking_snapshot: ranking.offers,
      });
    }

    // 5. Query created supplier_requests to get request_ids per supplier
    const { data: requests } = await db()
      .from("supplier_requests")
      .select("id, supplier_id")
      .eq("order_id", orderId)
      .eq("role", "manual");

    if (!requests || requests.length === 0) return;

    // 6. Calculate effective timeout using business time (Pacote A)
    const timeoutConfig = await getTimeoutConfigs();

    // Load supplier calendar (business hours + holidays) for business-time computation
    let supplierCalendar = { businessHours: null, holidays: [], cutoffTime: null };
    let cutoffMinutes = null;
    try {
      const firstSupplierId = requests[0]?.supplier_id;
      if (firstSupplierId) {
        supplierCalendar = await getSupplierCalendar(firstSupplierId);
        if (supplierCalendar.cutoffTime) {
          cutoffMinutes = minutesUntilCutoff(supplierCalendar.cutoffTime, {
            businessHours: supplierCalendar.businessHours,
            holidays: supplierCalendar.holidays,
            useBusinessTime: true,
          });
        }
      }
    } catch (e) {
      // cutoff lookup failed — use T_config
    }

    const { T_efetivo, backupAt, reason: tReason } = calculateEffectiveTimeout({
      T: timeoutConfig.T,
      piso: timeoutConfig.piso,
      respReserva: timeoutConfig.respReserva,
      minutesUntilCutoff: cutoffMinutes,
    });

    const expiresAt = computeExpiresAtBusiness(
      T_efetivo, supplierCalendar.businessHours, supplierCalendar.holidays,
    );

    // 7. Build roles payload: determine which supplier_request is winner vs backup
    const roles = [];
    const allWinnerSupplierIds = new Set([...winnerSuppliers.values()].map((w) => w.supplier_id));

    for (const req of requests) {
      const isWinner = allWinnerSupplierIds.has(req.supplier_id);
      roles.push({
        request_id: req.id,
        role: isWinner ? "vencedor" : "reserva",
        expires_at: isWinner ? expiresAt : null,
      });
    }

    // 8. Atomically set roles + residual_qty
    await db().rpc("initialize_order_supplier_roles", {
      p_order_id: orderId,
      p_roles: roles,
      p_residuals: residuals,
    });

    // 9. Pre-compute ladder steps in business time for winner requests
    const sentAt = new Date();
    for (const req of requests) {
      if (allWinnerSupplierIds.has(req.supplier_id)) {
        try {
          const ladderSteps = computeLadderSteps(
            sentAt, T_efetivo,
            supplierCalendar.businessHours, supplierCalendar.holidays,
          );
          for (const step of ladderSteps) {
            await db().from("supplier_notification_ladder").insert({
              supplier_request_id: req.id,
              step_minutes: step.step_minutes,
              fire_at: step.fire_at,
              channel: "outbox",
              idempotency_key: `${req.id}:ladder:${step.step_minutes}`,
            }).onConflict("idempotency_key").ignore();
          }
        } catch (e) {
          console.error("[ladder-precompute]", orderId, e?.message ?? e);
        }
      }
    }

    await registrarEvento(orderId, "ranking_initialized", {
      products_ranked: rankings.length,
      winners: [...winnerSuppliers.entries()].map(([mp, w]) => ({ master_product_id: mp, supplier_id: w.supplier_id })),
      T_efetivo,
      backupAt,
      reason: tReason,
      business_time: true,
    });
  } catch (e) {
    console.error("[ranking] initialization failed (non-fatal)", orderId, e?.message ?? e);
  }
}

function respostaPedido(o, reaproveitado, accessToken = null) {
  const resp = {
    ok: true,
    orderId: o.id,
    orderCode: o.code,
    orderStatus: o.order_status,
    paymentStatus: o.payment_status,
    pricingVersion: o.pricing_version,
    reaproveitado,
    totais: {
      subtotalCentavos: o.subtotal_centavos,
      discountCentavos: o.discount_centavos,
      freightCentavos: o.freight_centavos,
      totalCentavos: o.total_centavos,
    },
    shipments: o.shipments || [],
  };
  if (accessToken) resp.accessToken = accessToken;
  return resp;
}

/** Só para exibir no checkout (o pedido recalcula tudo de novo ao ser criado). */
export async function calcularFreteParaExibicao(body) {
  const b = body || {};
  const itens = await montarItens(b.items);
  const settings = await lerSettings();
  const primeiraCompra = settings.descontos?.primeiraCompra?.ativo && b.document ? await ehPrimeiraCompra(b.document) : false;
  const t = calcularTotais({ itens, paymentMethod: String(b.paymentMethod || "pix"), deliveryMethod: b.deliveryMethod === "pickup" ? "pickup" : "delivery", settings, primeiraCompra });
  return { ok: true, ...t, bloqueioEntrega: entregaBloqueada(settings.bloqueio) };
}

/** Consulta sem login: CPF/CNPJ + código. Devolve o pedido só se os dois baterem. */
export async function consultarPedido({ document, code }) {
  const doc = digitos(document);
  const cod = String(code || "").trim().toUpperCase();
  if (!(validarCPF(doc) || validarCNPJ(doc)) || !/^[A-Z]{2}\d{4}$/.test(cod)) throw new ErroPedido(404, "Pedido não encontrado.");
  const { data: order } = await db().from("orders").select("id, code, created_at, order_status, payment_status, payment_method, total_centavos, subtotal_centavos, discount_centavos, freight_centavos, wholesale_savings_centavos, items_count, delivery_method, customer, address, pricing_version, paid_at, notes").eq("code", cod).maybeSingle();
  if (!order || digitos(order.customer?.document) !== doc) throw new ErroPedido(404, "Pedido não encontrado.");
  const { data: items } = await db().from("order_items").select("*").eq("order_id", order.id).order("name");
  // não expõe o documento inteiro
  order.customer = { ...order.customer, document: "***" + doc.slice(-4), email: "" };
  return { ok: true, order, items: items || [] };
}
