"use client";

import { Check, Copy, QrCode, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { formatBRL } from "@/lib/utils/format";

const API_BASE = (process.env.NEXT_PUBLIC_API_BASE ?? "http://localhost:4000/api").replace(/\/$/, "");

interface PixResp {
  ok: boolean;
  qrCodeString?: string;
  qrCodeBase64?: string;
  expiraEm?: string;
  status?: string;
}

export function GuestPixPanel({ token, totalCentavos }: { token: string; totalCentavos: number }) {
  const [pix, setPix] = useState<PixResp | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const [copiado, setCopiado] = useState(false);
  const [restante, setRestante] = useState<number | null>(null);
  const [paid, setPaid] = useState(false);
  const paidRef = useRef(false);

  const gerar = async () => {
    setErro(null);
    try {
      const res = await fetch(`${API_BASE}/outbox/guest-pay/${encodeURIComponent(token)}`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) { setErro(data.erro ?? "Erro ao gerar Pix."); return; }
      if (data.status === "pago") { paidRef.current = true; setPaid(true); return; }
      setPix(data);
    } catch {
      setErro("Erro de conexão. Tente novamente.");
    }
  };

  useEffect(() => {
    const t = window.setTimeout(() => void gerar(), 0);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  useEffect(() => {
    if (!pix) return;
    const id = window.setInterval(async () => {
      if (paidRef.current) return;
      try {
        const res = await fetch(`${API_BASE}/outbox/guest-pix-status/${encodeURIComponent(token)}`);
        const s = await res.json();
        if (s.status === "pago") {
          paidRef.current = true;
          window.clearInterval(id);
          setPaid(true);
        }
      } catch { /* retry next tick */ }
    }, 4000);
    return () => window.clearInterval(id);
  }, [pix, token]);

  useEffect(() => {
    if (!pix?.expiraEm) return;
    const fim = new Date(pix.expiraEm).getTime();
    const tick = () => setRestante(Math.max(0, Math.floor((fim - Date.now()) / 1000)));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [pix?.expiraEm]);

  const copiar = async () => {
    if (!pix?.qrCodeString) return;
    try {
      await navigator.clipboard.writeText(pix.qrCodeString);
      setCopiado(true);
      toast.success("Código Pix copiado.");
      window.setTimeout(() => setCopiado(false), 2000);
    } catch {
      toast.error("Não foi possível copiar. Selecione o texto e copie manualmente.");
    }
  };

  if (paid) {
    return (
      <div className="rounded-2xl border border-brand-green/40 bg-brand-green/5 p-5 text-center text-sm">
        <p className="font-semibold text-brand-green">Pagamento confirmado! Recarregue a pagina para ver o status atualizado.</p>
        <Button variant="brand" className="mt-3" onClick={() => window.location.reload()}>
          Atualizar pagina
        </Button>
      </div>
    );
  }

  if (erro) {
    return (
      <div className="rounded-2xl border border-brand-red/30 bg-brand-red/5 p-5 text-sm">
        <p className="font-semibold text-brand-red">{erro}</p>
        <Button variant="outline" className="mt-3" onClick={() => void gerar()}>
          <RefreshCw className="size-4" /> Tentar de novo
        </Button>
      </div>
    );
  }

  if (!pix) {
    return (
      <div className="flex flex-col items-center gap-3 py-6 text-sm text-brand-ink-soft" aria-live="polite">
        <QrCode className="size-8 animate-pulse text-brand-navy" />
        Gerando QR Code Pix…
      </div>
    );
  }

  const mm = restante !== null ? String(Math.floor(restante / 60)).padStart(2, "0") : "--";
  const ss = restante !== null ? String(restante % 60).padStart(2, "0") : "--";

  return (
    <div className="flex flex-col items-center text-center" aria-live="polite">
      <p className="font-heading text-2xl font-extrabold text-brand-navy dark:text-foreground">{formatBRL(totalCentavos / 100)}</p>

      <div className="mt-4 flex size-[200px] items-center justify-center rounded-2xl border border-brand-line bg-white p-2">
        {pix.qrCodeBase64 ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={`data:image/png;base64,${pix.qrCodeBase64}`} alt="QR Code Pix" width={184} height={184} className="size-[184px] object-contain" />
        ) : (
          <div className="px-4 text-xs text-brand-ink-soft">
            <QrCode className="mx-auto mb-2 size-10 text-brand-navy/50" />
            QR indisponível neste ambiente. Use o código copia e cola.
          </div>
        )}
      </div>

      <p className="mt-3 inline-flex items-center gap-2 text-sm font-semibold text-brand-navy dark:text-foreground">
        <span className="size-2 animate-pulse rounded-full bg-brand-yellow-2" aria-hidden="true" />
        Aguardando pagamento — {mm}:{ss}
      </p>

      {pix.qrCodeString && (
        <div className="mt-4 w-full max-w-sm">
          <label className="mb-1 block text-xs font-semibold text-brand-ink-soft">Pix copia e cola</label>
          <div className="flex items-center gap-2 rounded-lg border border-brand-line bg-white px-3 py-2">
            <input readOnly value={pix.qrCodeString} className="min-w-0 flex-1 bg-transparent text-xs text-brand-ink select-all outline-none" />
            <button type="button" onClick={copiar} className="shrink-0 text-brand-navy hover:text-brand-blue transition-colors">
              {copiado ? <Check className="size-4 text-brand-green" /> : <Copy className="size-4" />}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
