/**
 * CCM Pay Sandbox — API routes for the payment simulator panel.
 *
 * All routes are admin-only and fail-closed in production.
 * The sandbox controls the mock gateway to simulate a financial institution.
 */
import { Router } from "express";

import {
  isSandboxAvailable,
  listTransactions,
  getTransaction,
  approvePix,
  rejectPix,
  expirePix,
  approveCard,
  voidCard,
  reversePayment,
  getSandboxConfig,
} from "../lib/sandbox.mjs";
import { exigirAdmin } from "../lib/supabase.mjs";

const sandbox = Router();

function failClosed(req, res, next) {
  if (!isSandboxAvailable()) {
    return res.status(404).json({ ok: false, erro: "rota não encontrada" });
  }
  next();
}

function responderErro(res, e) {
  const status = e?.status || 500;
  return res.status(status).json({ ok: false, erro: e?.message || "Erro interno." });
}

sandbox.use(failClosed);
sandbox.use(exigirAdmin);

sandbox.get("/config", async (_req, res) => {
  try {
    res.json(getSandboxConfig());
  } catch (e) {
    responderErro(res, e);
  }
});

sandbox.get("/transactions", async (_req, res) => {
  try {
    const transactions = await listTransactions();
    res.json({ ok: true, transactions });
  } catch (e) {
    responderErro(res, e);
  }
});

sandbox.get("/transactions/:paymentId", async (req, res) => {
  try {
    const tx = getTransaction(req.params.paymentId);
    if (!tx) return res.status(404).json({ ok: false, erro: "Transação não encontrada." });
    res.json({ ok: true, transaction: { paymentId: req.params.paymentId, ...tx } });
  } catch (e) {
    responderErro(res, e);
  }
});

sandbox.post("/transactions/:paymentId/approve", async (req, res) => {
  try {
    const tx = getTransaction(req.params.paymentId);
    if (!tx) return res.status(404).json({ ok: false, erro: "Transação não encontrada." });

    let result;
    if (tx.tipo === "pix") {
      result = await approvePix(req.params.paymentId);
    } else if (tx.tipo === "cartao") {
      result = await approveCard(req.params.paymentId);
    } else {
      return res.status(400).json({ ok: false, erro: "Tipo desconhecido." });
    }
    res.json(result);
  } catch (e) {
    responderErro(res, e);
  }
});

sandbox.post("/transactions/:paymentId/reject", async (req, res) => {
  try {
    const tx = getTransaction(req.params.paymentId);
    if (!tx) return res.status(404).json({ ok: false, erro: "Transação não encontrada." });

    if (tx.tipo === "pix") {
      res.json(await rejectPix(req.params.paymentId));
    } else if (tx.tipo === "cartao") {
      res.json(await voidCard(req.params.paymentId, "sandbox_reject"));
    } else {
      return res.status(400).json({ ok: false, erro: "Tipo desconhecido." });
    }
  } catch (e) {
    responderErro(res, e);
  }
});

sandbox.post("/transactions/:paymentId/expire", async (req, res) => {
  try {
    res.json(await expirePix(req.params.paymentId));
  } catch (e) {
    responderErro(res, e);
  }
});

sandbox.post("/transactions/:paymentId/void", async (req, res) => {
  try {
    const reason = req.body?.reason || "sandbox_void";
    res.json(await voidCard(req.params.paymentId, reason));
  } catch (e) {
    responderErro(res, e);
  }
});

sandbox.post("/transactions/:paymentId/reverse", async (req, res) => {
  try {
    res.json(await reversePayment(req.params.paymentId));
  } catch (e) {
    responderErro(res, e);
  }
});

export default sandbox;
