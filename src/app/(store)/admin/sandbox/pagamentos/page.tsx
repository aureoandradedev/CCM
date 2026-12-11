"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDownCircle,
  Ban,
  CheckCircle2,
  Clock,
  CreditCard,
  QrCode,
  RefreshCw,
  RotateCcw,
  XCircle,
} from "lucide-react";

import { apiFetch } from "@/lib/api";
import { formatBRL } from "@/lib/utils/format";

type Transaction = {
  orderId: string;
  orderCode: string;
  customer: { name?: string; document?: string } | null;
  totalCentavos: number;
  paymentMethod: string | null;
  paymentStatus: string | null;
  orderStatus: string;
  paymentProvider: string | null;
  cieloPaymentId: string;
  pixExpiresAt: string | null;
  cardAmountCentavos: number | null;
  cardCapturedAmountCentavos: number | null;
  refundStatus: string | null;
  createdAt: string;
  paidAt: string | null;
  mockStatus: number | null;
  mockTipo: string | null;
  mockBrand: string | null;
};

const MOCK_STATUS_LABELS: Record<number, { label: string; color: string }> = {
  0: { label: "Pendente", color: "bg-yellow-100 text-yellow-800" },
  1: { label: "Autorizado", color: "bg-blue-100 text-blue-800" },
  2: { label: "Pago", color: "bg-green-100 text-green-800" },
  3: { label: "Negado", color: "bg-red-100 text-red-800" },
  10: { label: "Cancelado", color: "bg-gray-100 text-gray-800" },
  11: { label: "Estornado", color: "bg-purple-100 text-purple-800" },
  12: { label: "Aguardando", color: "bg-yellow-100 text-yellow-800" },
  13: { label: "Expirado", color: "bg-orange-100 text-orange-800" },
};

const DB_STATUS_LABELS: Record<string, { label: string; color: string }> = {
  pendente: { label: "Pendente", color: "bg-yellow-100 text-yellow-800" },
  autorizado: { label: "Autorizado", color: "bg-blue-100 text-blue-800" },
  pago: { label: "Pago", color: "bg-green-100 text-green-800" },
  negado: { label: "Negado", color: "bg-red-100 text-red-800" },
  estornado: { label: "Estornado", color: "bg-purple-100 text-purple-800" },
};

function statusBadge(tx: Transaction) {
  if (tx.mockStatus !== null) {
    const s = MOCK_STATUS_LABELS[tx.mockStatus] ?? { label: `Mock ${tx.mockStatus}`, color: "bg-gray-100 text-gray-700" };
    return <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${s.color}`}>{s.label}</span>;
  }
  const ps = tx.paymentStatus ?? "pendente";
  const s = DB_STATUS_LABELS[ps] ?? { label: ps, color: "bg-gray-100 text-gray-700" };
  return <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${s.color}`}>{s.label}</span>;
}

function effectiveStatus(tx: Transaction): number | null {
  return tx.mockStatus;
}

function effectiveTipo(tx: Transaction): string {
  return tx.mockTipo ?? (tx.paymentMethod === "pix" ? "pix" : "cartao");
}

export default function SandboxPagamentos() {
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [filterType, setFilterType] = useState<string>("all");
  const [filterStatus, setFilterStatus] = useState<string>("all");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval>>(null);
  const [toast, setToast] = useState<{ msg: string; ok: boolean } | null>(null);

  const showToast = useCallback((msg: string, ok: boolean) => {
    setToast({ msg, ok });
    setTimeout(() => setToast(null), 4000);
  }, []);

  const fetchData = useCallback(async () => {
    try {
      const res = await apiFetch<{ ok: boolean; transactions: Transaction[] }>("/sandbox/transactions");
      setTransactions(res.transactions ?? []);
      setLastRefresh(new Date());
      setError(null);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Erro ao carregar dados";
      setError(msg);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  useEffect(() => {
    if (autoRefresh) {
      intervalRef.current = setInterval(fetchData, 5000);
      return () => { if (intervalRef.current) clearInterval(intervalRef.current); };
    } else {
      if (intervalRef.current) clearInterval(intervalRef.current);
    }
  }, [autoRefresh, fetchData]);

  async function action(paymentId: string, act: string) {
    setActionLoading(`${paymentId}-${act}`);
    try {
      const res = await apiFetch<{ ok: boolean; erro?: string; msg?: string }>(`/sandbox/transactions/${paymentId}/${act}`, { body: {} });
      if (res.ok) {
        showToast(res.msg ?? `${act} executado com sucesso`, true);
        await fetchData();
      } else {
        showToast(String(res.erro ?? "Erro"), false);
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Erro", false);
    } finally {
      setActionLoading(null);
    }
  }

  const filtered = transactions.filter((tx) => {
    const tipo = effectiveTipo(tx);
    if (filterType !== "all" && tipo !== filterType) return false;
    if (filterStatus !== "all") {
      const ms = tx.mockStatus;
      if (ms !== null && String(ms) !== filterStatus) return false;
      if (ms === null) {
        const ps = tx.paymentStatus ?? "pendente";
        if (ps !== filterStatus) return false;
      }
    }
    return true;
  });

  if (loading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <div className="text-center">
          <RefreshCw className="mx-auto mb-3 size-8 animate-spin text-brand-navy" />
          <p className="text-sm text-brand-ink-soft">Carregando sandbox...</p>
        </div>
      </div>
    );
  }

  if (error && !transactions.length) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <div className="rounded-lg border border-red-200 bg-red-50 p-6 text-center">
          <AlertTriangle className="mx-auto mb-3 size-8 text-red-500" />
          <p className="mb-1 font-semibold text-red-800">Sandbox indisponivel</p>
          <p className="text-sm text-red-600">{error}</p>
          <p className="mt-2 text-xs text-red-400">Verifique se o backend esta rodando com PAGAMENTO_MOCK=true conectado ao Supabase DEV.</p>
        </div>
      </div>
    );
  }

  const pendentes = transactions.filter((t) => t.mockStatus === 0 || t.mockStatus === 12 || t.mockStatus === 1).length;
  const aprovadas = transactions.filter((t) => t.mockStatus === 2 || t.paymentStatus === "pago").length;
  const negadas = transactions.filter((t) => t.mockStatus === 3 || t.mockStatus === 13 || t.mockStatus === 10).length;

  return (
    <div className="space-y-6">
      {toast && (
        <div className={`fixed right-4 top-4 z-50 rounded-lg px-4 py-3 text-sm font-medium shadow-lg transition-all ${toast.ok ? "bg-green-600 text-white" : "bg-red-600 text-white"}`}>
          {toast.msg}
        </div>
      )}

      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-heading text-2xl font-bold text-brand-navy">CCM Pay Sandbox</h1>
          <p className="text-sm text-brand-ink-soft">
            Simulador de instituicao financeira &middot; Ambiente DEV &middot; Modo sandbox ativo
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setAutoRefresh(!autoRefresh)}
            className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${autoRefresh ? "bg-green-100 text-green-800" : "bg-gray-100 text-gray-600"}`}
          >
            <RefreshCw className={`size-3.5 ${autoRefresh ? "animate-spin" : ""}`} />
            {autoRefresh ? "Auto 5s" : "Parado"}
          </button>
          <button
            type="button"
            onClick={fetchData}
            className="flex items-center gap-1.5 rounded-lg bg-brand-navy px-3 py-1.5 text-xs font-medium text-white hover:bg-brand-navy/90"
          >
            <RefreshCw className="size-3.5" />
            Atualizar
          </button>
          {lastRefresh && <span className="text-[10px] text-brand-ink-soft">{lastRefresh.toLocaleTimeString("pt-BR")}</span>}
        </div>
      </div>

      {/* KPI cards */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard icon={<CreditCard className="size-5" />} label="Total" value={String(transactions.length)} tone="navy" />
        <KpiCard icon={<Clock className="size-5" />} label="Pendentes" value={String(pendentes)} tone="yellow" />
        <KpiCard icon={<CheckCircle2 className="size-5" />} label="Aprovadas" value={String(aprovadas)} tone="green" />
        <KpiCard icon={<XCircle className="size-5" />} label="Negadas / Expiradas" value={String(negadas)} tone="red" />
      </div>

      {/* Info banner */}
      <div className="rounded-xl border border-blue-200 bg-blue-50 p-3 text-xs text-blue-800">
        <strong>Sandbox ativo:</strong> Pix fica pendente ate aprovacao manual. Cartao fica autorizado (hold) ate captura ou void. Todas as acoes passam pelo fluxo real de pagamento.
      </div>

      {/* Filters */}
      <div className="flex flex-wrap gap-2">
        <select value={filterType} onChange={(e) => setFilterType(e.target.value)} className="rounded-lg border px-3 py-1.5 text-xs">
          <option value="all">Todos os tipos</option>
          <option value="pix">Pix</option>
          <option value="cartao">Cartao</option>
        </select>
        <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)} className="rounded-lg border px-3 py-1.5 text-xs">
          <option value="all">Todos os status</option>
          <option value="12">Aguardando (Pix)</option>
          <option value="1">Autorizado (Cartao)</option>
          <option value="2">Pago</option>
          <option value="3">Negado</option>
          <option value="10">Cancelado</option>
          <option value="13">Expirado</option>
        </select>
        <span className="self-center text-xs text-brand-ink-soft">{filtered.length} transacao(oes)</span>
      </div>

      {/* Transactions table */}
      {filtered.length === 0 ? (
        <div className="rounded-xl border-2 border-dashed border-gray-200 py-16 text-center">
          <CreditCard className="mx-auto mb-3 size-10 text-gray-300" />
          <p className="text-sm font-medium text-gray-500">Nenhuma transacao encontrada</p>
          <p className="text-xs text-gray-400">As transacoes aparecem automaticamente quando clientes fazem pagamentos</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white shadow-sm">
          <table className="w-full text-left text-sm">
            <thead className="border-b bg-gray-50 text-xs font-semibold uppercase tracking-wider text-gray-500">
              <tr>
                <th className="px-4 py-3">Tipo</th>
                <th className="px-4 py-3">Pedido</th>
                <th className="px-4 py-3">Cliente</th>
                <th className="px-4 py-3 text-right">Valor</th>
                <th className="px-4 py-3">Metodo</th>
                <th className="px-4 py-3">Status Gateway</th>
                <th className="px-4 py-3">Status Pedido</th>
                <th className="px-4 py-3">Data</th>
                <th className="px-4 py-3 text-center">Acoes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {filtered.map((tx) => {
                const tipo = effectiveTipo(tx);
                const ms = effectiveStatus(tx);
                return (
                  <tr key={tx.cieloPaymentId} className="transition-colors hover:bg-gray-50/60">
                    <td className="whitespace-nowrap px-4 py-3">
                      {tipo === "pix" ? (
                        <span className="inline-flex items-center gap-1 text-xs font-medium text-teal-700">
                          <QrCode className="size-3.5" /> Pix
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-xs font-medium text-indigo-700">
                          <CreditCard className="size-3.5" /> {tx.mockBrand ?? "Cartao"}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <span className="font-mono text-xs font-semibold text-brand-navy">{tx.orderCode}</span>
                    </td>
                    <td className="px-4 py-3 text-xs">{tx.customer?.name ?? "-"}</td>
                    <td className="whitespace-nowrap px-4 py-3 text-right font-mono text-xs font-semibold">
                      {formatBRL(tx.totalCentavos / 100)}
                    </td>
                    <td className="px-4 py-3 text-xs">{tx.paymentMethod ?? tipo}</td>
                    <td className="px-4 py-3">{statusBadge(tx)}</td>
                    <td className="px-4 py-3">
                      <span className="text-xs text-brand-ink-soft">{tx.orderStatus}</span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs text-gray-500">
                      {new Date(tx.createdAt).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-center gap-1">
                        {/* Pix pending: approve / reject / expire */}
                        {tipo === "pix" && ms !== null && (ms === 0 || ms === 12) && (
                          <>
                            <ActionBtn icon={<CheckCircle2 className="size-3.5" />} label="Aprovar" tone="green" loading={actionLoading === `${tx.cieloPaymentId}-approve`} onClick={() => action(tx.cieloPaymentId, "approve")} />
                            <ActionBtn icon={<XCircle className="size-3.5" />} label="Rejeitar" tone="red" loading={actionLoading === `${tx.cieloPaymentId}-reject`} onClick={() => action(tx.cieloPaymentId, "reject")} />
                            <ActionBtn icon={<Clock className="size-3.5" />} label="Expirar" tone="orange" loading={actionLoading === `${tx.cieloPaymentId}-expire`} onClick={() => action(tx.cieloPaymentId, "expire")} />
                          </>
                        )}
                        {/* Card authorized: capture / void */}
                        {tipo === "cartao" && (ms === 1 || tx.paymentStatus === "autorizado") && (
                          <>
                            <ActionBtn icon={<ArrowDownCircle className="size-3.5" />} label="Capturar" tone="green" loading={actionLoading === `${tx.cieloPaymentId}-approve`} onClick={() => action(tx.cieloPaymentId, "approve")} />
                            <ActionBtn icon={<Ban className="size-3.5" />} label="Void" tone="red" loading={actionLoading === `${tx.cieloPaymentId}-void`} onClick={() => action(tx.cieloPaymentId, "void")} />
                          </>
                        )}
                        {/* Paid: idempotency test + reverse */}
                        {(ms === 2 || tx.paymentStatus === "pago") && ms !== 1 && (
                          <>
                            <ActionBtn icon={<CheckCircle2 className="size-3.5" />} label="Re-aprovar" tone="blue" loading={actionLoading === `${tx.cieloPaymentId}-approve`} onClick={() => action(tx.cieloPaymentId, "approve")} />
                            <ActionBtn icon={<RotateCcw className="size-3.5" />} label="Estornar" tone="purple" loading={actionLoading === `${tx.cieloPaymentId}-reverse`} onClick={() => action(tx.cieloPaymentId, "reverse")} />
                          </>
                        )}
                        {/* Final states */}
                        {ms !== null && [3, 10, 11, 13].includes(ms) && tx.paymentStatus !== "pago" && (
                          <span className="text-[10px] text-gray-400">Final</span>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function KpiCard({ icon, label, value, tone }: { icon: React.ReactNode; label: string; value: string; tone: "navy" | "yellow" | "green" | "red" }) {
  const bg = { navy: "bg-brand-navy/5 border-brand-navy/10", yellow: "bg-yellow-50 border-yellow-200", green: "bg-green-50 border-green-200", red: "bg-red-50 border-red-200" }[tone];
  const fg = { navy: "text-brand-navy", yellow: "text-yellow-700", green: "text-green-700", red: "text-red-700" }[tone];
  return (
    <div className={`flex items-center gap-3 rounded-xl border p-4 ${bg}`}>
      <div className={fg}>{icon}</div>
      <div>
        <p className="text-xs text-brand-ink-soft">{label}</p>
        <p className={`text-2xl font-bold ${fg}`}>{value}</p>
      </div>
    </div>
  );
}

function ActionBtn({ icon, label, tone, loading, onClick }: { icon: React.ReactNode; label: string; tone: string; loading: boolean; onClick: () => void }) {
  const colors: Record<string, string> = {
    green: "bg-green-50 text-green-700 hover:bg-green-100 border-green-200",
    red: "bg-red-50 text-red-700 hover:bg-red-100 border-red-200",
    orange: "bg-orange-50 text-orange-700 hover:bg-orange-100 border-orange-200",
    blue: "bg-blue-50 text-blue-700 hover:bg-blue-100 border-blue-200",
    purple: "bg-purple-50 text-purple-700 hover:bg-purple-100 border-purple-200",
  };
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={loading}
      title={label}
      className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition disabled:opacity-50 ${colors[tone] ?? colors.blue}`}
    >
      {loading ? <RefreshCw className="size-3 animate-spin" /> : icon}
      <span className="hidden sm:inline">{label}</span>
    </button>
  );
}
