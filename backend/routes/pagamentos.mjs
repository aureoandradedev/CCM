import { Router } from "express";

import { ErroPedido, calcularFreteParaExibicao, consultarPedido, criarPedido } from "../lib/pedido.mjs";
import { cobrarCartao, criarPix, estornar, statusPix, token3ds, tokenSop, webhook, capturarCartaoAutorizado, cancelarCartaoAutorizado } from "../lib/pagamentos.mjs";
import { prepareReorder, confirmReorder } from "../lib/reorder.mjs";
import { limitConsulta, limitFrete, limitPagamento, limitPolling, limitToken } from "../lib/rate-limit.mjs";
import { db, exigirAdmin, exigirLogin, usuarioDoBearer } from "../lib/supabase.mjs";

export const pagamentos = Router();

function responderErro(res, e) {
  if (e instanceof ErroPedido) return res.status(e.status).json({ ok: false, erro: e.message, ...e.extra });
  console.error("[pagamentos]", e?.response?.data || e);
  return res.status(500).json({ ok: false, erro: "Erro interno. Tente de novo em instantes." });
}

/** Cria o pedido (preços/totais recalculados no servidor). Login é opcional. */
pagamentos.post("/criar-pedido", limitPagamento, async (req, res) => {
  try {
    const usuario = await usuarioDoBearer(req).catch(() => null);
    res.json(await criarPedido(req.body, usuario));
  } catch (e) {
    responderErro(res, e);
  }
});

pagamentos.post("/consultar-pedido", limitConsulta, async (req, res) => {
  try {
    res.json(await consultarPedido(req.body || {}));
  } catch (e) {
    responderErro(res, e);
  }
});

pagamentos.post("/calcular-frete", limitFrete, async (req, res) => {
  try {
    res.json(await calcularFreteParaExibicao(req.body));
  } catch (e) {
    responderErro(res, e);
  }
});

pagamentos.post("/pix", limitPagamento, async (req, res) => {
  try {
    res.json(await criarPix(req.body || {}));
  } catch (e) {
    responderErro(res, e);
  }
});

pagamentos.get("/pix/:orderId/status", limitPolling, async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await statusPix(req.params.orderId));
  } catch (e) {
    responderErro(res, e);
  }
});

/** Webhook da Cielo: sempre 200 (ela repete em qualquer não-2xx). */
pagamentos.post("/webhook", async (req, res) => {
  res.status(200).send("ok");
  await webhook(req.body || {});
});

pagamentos.post("/cartao", limitPagamento, async (req, res) => {
  try {
    res.json(await cobrarCartao(req.body || {}));
  } catch (e) {
    responderErro(res, e);
  }
});

pagamentos.get("/cartao/sop-token", limitToken, async (_req, res) => {
  try {
    res.set("Cache-Control", "no-store, max-age=0");
    res.json(await tokenSop());
  } catch (e) {
    responderErro(res, e);
  }
});

pagamentos.get("/cartao/3ds-token", limitToken, async (_req, res) => {
  try {
    res.set("Cache-Control", "no-store, max-age=0");
    res.json(await token3ds());
  } catch (e) {
    responderErro(res, e);
  }
});

/** Pacote A: retorna estado do ciclo de pagamento V2 (tentativas, deadline, cutoff). */
pagamentos.get("/payment-state/:orderId", limitPolling, async (req, res) => {
  try {
    const { data, error } = await db().rpc("get_payment_attempt_state", { p_order_id: req.params.orderId });
    if (error) return res.status(500).json({ ok: false, erro: error.message });
    res.set("Cache-Control", "no-store");
    res.json(data);
  } catch (e) {
    responderErro(res, e);
  }
});

/** Pacote A: captura autorização de cartão (admin/compras). */
pagamentos.post("/capture-card/:orderId", limitPagamento, exigirAdmin, async (req, res) => {
  try {
    res.json(await capturarCartaoAutorizado(req.params.orderId, req.usuario));
  } catch (e) {
    responderErro(res, e);
  }
});

/** Pacote A: cancela (void) autorização de cartão (admin/compras). */
pagamentos.post("/void-card/:orderId", limitPagamento, exigirAdmin, async (req, res) => {
  try {
    res.json(await cancelarCartaoAutorizado(req.params.orderId, String(req.body?.reason || "supply_failed"), req.usuario));
  } catch (e) {
    responderErro(res, e);
  }
});

/** Pacote A: prepare reorder — returns items with original + current prices. */
pagamentos.post("/prepare-reorder", limitConsulta, exigirLogin, async (req, res) => {
  try {
    const orderId = String(req.body?.orderId || "").trim();
    if (!orderId) throw new ErroPedido(400, "orderId obrigatório.");
    res.json(await prepareReorder(orderId, req.usuario.id));
  } catch (e) {
    responderErro(res, e);
  }
});

/** Pacote A: confirm reorder — creates new order from cancelled one. */
pagamentos.post("/confirm-reorder", limitPagamento, exigirLogin, async (req, res) => {
  try {
    const orderId = String(req.body?.orderId || "").trim();
    if (!orderId) throw new ErroPedido(400, "orderId obrigatório.");
    const paymentMethod = req.body?.paymentMethod || null;
    res.json(await confirmReorder(orderId, req.usuario.id, paymentMethod));
  } catch (e) {
    responderErro(res, e);
  }
});

pagamentos.post("/estornar-pagamento", limitPagamento, exigirAdmin, async (req, res) => {
  try {
    res.json(await estornar(String(req.body?.orderId || ""), req.usuario));
  } catch (e) {
    responderErro(res, e);
  }
});
