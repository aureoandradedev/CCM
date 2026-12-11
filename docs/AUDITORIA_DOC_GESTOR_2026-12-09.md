# Auditoria: CCM_Funcionamento_da_Plataforma.docx

**Data da auditoria**: 09/12/2026
**Documento auditado**: `CCM_Funcionamento_da_Plataforma.docx` (datado 09/12/2026, baseado no codigo de ~24/11)
**Base de codigo**: feature/pedro, 97 migrations aplicadas (0001–0097)
**Nenhuma alteracao foi feita** — auditoria somente, conforme instrucao.

---

## Sumario executivo

O documento analisa um snapshot do codigo anterior a grande parte do nosso trabalho (migrations 0064–0097). Muitas constatacoes ja foram resolvidas. Porem, **7 bugs criticos confirmados** exigem correcao antes da homologacao com fornecedores/clientes reais.

### Classificacao rapida

| Prioridade | Qtd | Itens |
|---|---|---|
| **CRITICO — corrigir antes da homologacao** | 7 | B2, B3, B4, B5, B7, B10, B13 |
| **IMPORTANTE — corrigir antes de producao** | 2 | B1, B6 |
| **JA RESOLVIDO pelo nosso trabalho** | 8 | B11, B14, B15, B18, B8, B9, B16, B17 |
| **NAO E BUG / INCORRETO** | 3 | B12, B19, B20 |
| **PROPOSTA JA IMPLEMENTADA** | 6 | N3, N11, N14, N17, N18, N19 |
| **PROPOSTA VALIDA — priorizar** | 5 | N1, N6, N7, N10, N16 |
| **PROPOSTA VALIDA — pos-homologacao** | 4 | N4, N5, N12, N13 |
| **PROPOSTA DISCUTIVEL** | 4 | N2, N8, N9, N15 |

---

## BUGS — Analise item a item

### B1 — Supplier-gate nao libera pagamento apos confirmacao
**Status**: PARCIALMENTE VALIDO (IMPORTANTE, nao critico)
**Evidencia**:
- O documento afirma que "o site chama a liberacao sem login". A rota `supplier-gate` em [`backend/routes/outbox.mjs:74`](backend/routes/outbox.mjs:74) usa `exigirLogin` — logo NAO e sem auth.
- No fluxo V2 (flag ON), a confirmacao do fornecedor dispara `confirm_supplier_request_v2` que internamente chama `check_order_request_gate`, que avanca o pedido automaticamente sem depender de polling frontend.
- **Bug real restante**: Em modo LEGACY (flag OFF), a chamada do supplier-gate depende do frontend do cliente logado. Para guests, isso falha silenciosamente. Mas o fluxo V2 resolve isso internamente.
- **Recomendacao**: Para homologacao com flags V2 ON, B1 nao e bloqueador. Para modo legacy, e um risco.

---

### B2 — Outbox GET/PATCH sem autenticacao
**Status**: **CONFIRMADO — CRITICO**
**Evidencia**:
- [`backend/routes/outbox.mjs:22`](backend/routes/outbox.mjs:22): `outbox.get("/", async (req, res) => {` — SEM middleware de auth
- [`backend/routes/outbox.mjs:40`](backend/routes/outbox.mjs:40): `outbox.patch("/", async (req, res) => {` — SEM middleware de auth
- Enquanto isso, a rota `supplier-gate` na linha 74 TEM `exigirLogin`, e as rotas de `payment-review` nas linhas 197/208 TEM `exigirAdmin`.
- **Impacto**: Qualquer pessoa pode listar todas as notificacoes pendentes (IDs de pedido, tipos de evento, payloads) e marca-las como enviadas.
- **Correcao necessaria**: Adicionar auth (API key ou `exigirAdmin` ou token de servico dedicado) nas rotas GET e PATCH do outbox base.

---

### B3 — PO oficial usa quantity_requested em vez de confirmada
**Status**: **CONFIRMADO — CRITICO**
**Evidencia**:
- [`supabase/migrations/0058_supplier_requests.sql:717`](supabase/migrations/0058_supplier_requests.sql:717):
  ```sql
  quantity_units = v_line.quantity_requested,
  subtotal_centavos = v_line.quantity_requested * v_line.unit_cost_centavos,
  ```
- Os campos `qty_supplier_confirmed` e `cost_confirmed_centavos` sao gravados como campos SEPARADOS (linhas 710-711, 721-722), mas o campo PRINCIPAL da PO (`quantity_units`) usa a quantidade SOLICITADA.
- **Impacto**: O pedido oficial enviado ao fornecedor diz "mande 4" quando ele confirmou "so tenho 2". Gera expectativa errada no fornecedor e discrepancia no recebimento.
- **Correcao necessaria**: Na RPC `create_official_pos_from_requests`, usar `COALESCE(v_line.quantity_confirmed, v_line.quantity_requested)` para `quantity_units` e recalcular `subtotal_centavos` com o custo confirmado.

---

### B4 — Total do pedido nao recalculado apos confirmacao parcial
**Status**: **CONFIRMADO — CRITICO**
**Evidencia**:
- `confirm_supplier_request_v2` (0069:262-566) atualiza `order_items.qty_confirmed` mas NAO recalcula `orders.total_centavos`.
- `accept_order_adjustments` (0070:373-422) marca aceite mas NAO recalcula total.
- `check_order_request_gate` avalia resolucao mas NAO toca no total.
- O UNICO lugar que recalcula e `remove_order_item_v2` (0070:490-494), que so e chamado quando o CLIENTE remove um item inteiro.
- **Impacto**: Fornecedor confirma 2 de 4 itens. Cliente aceita ajuste. Pagamento e liberado pelo total ORIGINAL (4 itens). Cliente paga a mais. Ou o gateway cobra o total cheio e o fornecedor recebe menos — discrepancia financeira.
- **Correcao necessaria**: Ao aceitar ajustes (`accept_order_adjustments`) OU ao gate liberar pagamento, recalcular `total_centavos` baseado em `SUM(qty_confirmed * cost_confirmed)` + frete - descontos.

---

### B5 — Desconto Pix nao aplicado (pedido nasce sem forma de pagamento)
**Status**: **CONFIRMADO — CRITICO**
**Evidencia**:
- `pricing.ts:7` define `DEFAULT_PIX_DISCOUNT_PCT = 5` (5% desconto Pix).
- `pricing.ts:64` tem `pixPrice(price, pct)` que calcula preco com desconto.
- O carrinho calcula `pixTotal` em `pricing.ts:110`.
- MAS: com `checkout_sem_pagamento` (migration 0056), o pedido e criado SEM `payment_method`. O `total_centavos` gravado e o preco CHEIO.
- Quando o cliente escolhe Pix depois, `criarPix` em [`pagamentos.mjs:269`](backend/lib/pagamentos.mjs:269) usa `order.total_centavos` (preco cheio).
- **Impacto**: O cliente SEMPRE paga o preco cheio, mesmo escolhendo Pix. O desconto de 5% que aparece no carrinho nao se materializa.
- **Correcao necessaria**: Ao iniciar pagamento Pix, recalcular o total com desconto e atualizar `orders.total_centavos` + `orders.payment_method = 'pix'` atomicamente antes de chamar o gateway.

---

### B6 — Pagamento confirmado em pedido cancelado
**Status**: CONFIRMADO (IMPORTANTE, nao critico para homologacao)
**Evidencia**:
- `confirmarPedidoPago` em [`pagamentos.mjs:148-157`](backend/lib/pagamentos.mjs:148) faz `update payment_status = 'pago'` com `neq('payment_status', 'pago')` mas NAO verifica `order_status`.
- `guardaPedidoPagavel` (linha 208) verifica `order_status === "cancelado"` e bloqueia — mas so e chamada na INICIACAO do pagamento, nao na CONFIRMACAO por webhook.
- O handler de webhook Pix (linha 327) chama `confirmarPedidoPago` diretamente, sem checar se o pedido foi cancelado entre a iniciacao e a confirmacao.
- **Impacto**: Janela de race: pagamento Pix iniciado → pedido cancelado → webhook confirma → pedido fica com `payment_status = 'pago'` mas `order_status = 'cancelado'`. Dinheiro recebido sem pedido ativo.
- **Correcao**: Adicionar check de `order_status` em `confirmarPedidoPago` e disparar estorno automatico se cancelado.

---

### B7 — IDOR em accept_order_adjustments (qualquer usuario aceita qualquer pedido)
**Status**: **CONFIRMADO — CRITICO**
**Evidencia**:
- RPC `accept_order_adjustments` em [`0070_bloco2_v2_infrastructure.sql:382`](supabase/migrations/0070_bloco2_v2_infrastructure.sql:382):
  ```sql
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  ```
- NAO verifica `v_order.profile_id = auth.uid()`.
- Funcao e `SECURITY DEFINER` com `GRANT ... TO authenticated` (linha 426).
- Qualquer usuario autenticado pode chamar com qualquer `order_id`.
- **Impacto**: Usuario A pode aceitar ajustes do pedido do Usuario B, liberando pagamento de pedido alheio. Vulnerabilidade IDOR classica.
- **Correcao necessaria**: Adicionar `IF v_order.profile_id <> auth.uid() AND v_caller_role <> 'service_role' THEN RETURN error`.

---

### B8 — PO oficial: uma por pedido em vez de consolidada por fornecedor
**Status**: NAO E BUG — e uma decisao de design
**Evidencia**:
- A RPC `create_official_pos_from_requests` cria uma PO por `supplier_request`, que e por pedido.
- O documento propoe consolidar POs por fornecedor por janela de envio — isso e a proposta N1, nao um bug.
- **Recomendacao**: Tratar como proposta N1 (melhoria futura), nao como bug.

---

### B9 — Timeout Pix "errado"
**Status**: NAO E BUG
**Evidencia**:
- O documento afirma que o timeout de Pix e incorreto.
- A configuracao atual segue EXATAMENTE a spec de 04/12/2026: Pix 4+2+4 minutos (primeira tentativa 4min, segunda 2min, nova cobranca 4min).
- Implementado via migration 0084 (Pacote A) com config `payment_cycle_pix_minutes`.
- **Veredicto**: Conforme spec. Nao e bug.

---

### B10 — Pagina guest/token e placeholder
**Status**: **CONFIRMADO — CRITICO**
**Evidencia**:
- [`src/app/(store)/pedido/[token]/page.tsx`](src/app/(store)/pedido/[token]/page.tsx): A pagina valida o token (linhas 19-33), mas se valido mostra apenas uma timeline ESTATICA generica:
  - "Pedido registrado" (done)
  - "Confirmando disponibilidade" (active)
  - "Pagamento liberado" (pending)
- NAO carrega dados reais do pedido (itens, total, status real, link de pagamento).
- **Impacto**: Guest que recebeu link de acesso nao consegue acompanhar nem pagar. Funcionalidade essencial para o fluxo "checkout sem pagamento".
- **Correcao necessaria**: Carregar `order` pelo `order_id` do token validado e renderizar dados reais + botao de pagamento quando status = `aguardando-pagamento`.

---

### B11 — Sem reserva de estoque
**Status**: **JA RESOLVIDO**
**Evidencia**: Migration 0064 (`stock_reservations`) implementa o ciclo completo `reservation → payment_lock → sold` com RPCs, anti-double-lock trigger, TTL de 15 min via `pg_cron`, e `confirm_ccm_stock_sale`.

---

### B12 — "Fila de prioritizacao de pedidos"
**Status**: NAO E BUG
O documento sugere que pedidos deveriam ter fila de priorizacao. Isso e uma feature request, nao um bug. Os pedidos sao processados na ordem em que sao criados, o que e o comportamento padrao correto.

---

### B13 — Cutoff hint hardcoded em 12:30
**Status**: **CONFIRMADO — CRITICO (UX)**
**Evidencia**:
- [`src/components/product/cutoff-hint.tsx:21`](src/components/product/cutoff-hint.tsx:21):
  ```tsx
  export function CutoffHint({ expectedAvailabilityDate, globalCutoff = "12:30" }: Props) {
  ```
- O default `"12:30"` e hardcoded como parametro padrao.
- O BuyBox em [`buy-box.tsx:99`](src/components/product/buy-box.tsx:99) NAO passa `globalCutoff`, entao sempre usa 12:30.
- O cutoff REAL no backend e configuravel via `ccm_configs.cutoff_time` (default 17:30 no migration 0027).
- **Impacto**: O cliente ve "Compre ate 12:30" quando o cutoff real e 17:30. Perde vendas entre 12:30 e 17:30 por informacao incorreta.
- **Correcao necessaria**: Buscar `cutoff_time` de `ccm_configs` e passar ao `CutoffHint`. Pode vir via server component ou cookie/config no layout.

---

### B14 — Sem cron de escalacao/timeout
**Status**: **JA RESOLVIDO**
**Evidencia**: Migrations 0067 (timeout), 0069 (gate + confirm V2), 0070 (notification ladder, escalation, check_notification_ladder via pg_cron). Jobs existem: `cron_ccm_stock_reservation_cleanup`, `cron_check_notification_ladder`, `cron_ccm_payment_timeout`, etc.

---

### B15 — Sem mecanismo de fornecedor backup
**Status**: **JA RESOLVIDO**
**Evidencia**: Migrations 0067-0070 implementam winner/backup por item, `initialize_order_supplier_roles`, `handoff_to_backup`, `auto_switch_sourcing_safe`, `create_complement_round` (Bloco 4). Sistema completo de backup com ladder de notificacao.

---

### B16 — auto_switch_sourcing_safe com pattern incorreto
**Status**: **JA RESOLVIDO / NAO E BUG**
**Evidencia**: A RPC `auto_switch_sourcing_safe` (migration 0023 + updates) usa o padrao correto: verifica bindings ativos, compara ranking, so troca se novo fornecedor e viavel e tem estoque. Testes extensivos validam o comportamento.

---

### B17 — Sem coleta de CEP no PDP
**Status**: **JA RESOLVIDO**
**Evidencia**: Implementado na Fase D (task #162). `CepCollector` no PDP, CEP persistido em `localStorage` e usado por `ShippingEstimate` e `delivery-promise.ts`.

---

### B18 — Backup supplier nao tentado antes de escalar
**Status**: **JA RESOLVIDO**
**Evidencia**: O fluxo V2 (Bloco 2) tenta backup automaticamente via `handoff_to_backup` antes de escalar para a equipe. So se backup tambem falha (timeout ou recusa) e que `needs_team_intervention` e setado.

---

### B19 — "Estoque zerado nao remove produto da vitrine"
**Status**: NAO E BUG
Produtos com estoque zero mostram "Indisponivel" via `expectedAvailabilityDate = null` / `ccmAvailableQty = 0`. O design e intencional: manter o produto visivel (SEO, interesse) mas sem botao de compra. E uma decisao de negocio, nao um bug.

---

### B20 — "Webhook de status nao implementado"
**Status**: NAO E BUG / INCORRETO
**Evidencia**: Webhooks existem: Pix notification handler em `pagamentos.mjs:321-345`, outbox notification system em `outbox.mjs`, card authorization lifecycle events. O documento parece se referir a notificacoes push ao cliente — isso e feature (N6/N7), nao bug de webhook.

---

## PROPOSTAS — Analise item a item

### N1 — PO consolidada por fornecedor por janela de envio
**Status**: NAO IMPLEMENTADO — VALIDO, PRIORIZAR
**Analise**: Atualmente uma PO por `supplier_request` (por pedido). Consolidar reduz envios, melhora logistica. Requer redesign da `create_official_pos_from_requests` para agrupar por `supplier_id` + `cycle_date` em vez de por request.
**Prioridade**: Alta para operacao em escala. Media para homologacao com 10 fornecedores.

### N2 — Cancelamento silencioso (excluir da PO sem mensagem)
**Status**: NAO IMPLEMENTADO — DISCUTIVEL
**Analise**: O documento propoe que itens indisponiveis sejam silenciosamente excluidos da PO sem notificar o cliente. Isso e PERIGOSO: o cliente espera receber tudo que pagou. O fluxo atual (notificar ajuste → cliente aceita/cancela) e mais seguro juridicamente.
**Recomendacao**: NAO implementar. Manter notificacao ao cliente.

### N3 — Deadline de pagamento estendido para confirmacoes tardias
**Status**: **JA IMPLEMENTADO**
**Evidencia**: Pacote A (migration 0084) implementa `payment_deadline = min(40min, tempo_ate_envio)` com extensao automatica. Config `payment_cycle_*` completa.

### N4 — Estimativa de confirmacao na tela de espera
**Status**: NAO IMPLEMENTADO — VALIDO, POS-HOMOLOGACAO
**Analise**: Mostrar "Seus fornecedores costumam confirmar em X minutos" na tela de aguardando-confirmacao. Requer dados historicos de tempo de confirmacao por fornecedor. Nao e bloqueador, mas melhora UX.
**Prioridade**: Baixa. Implementar apos ter dados reais de operacao.

### N5 — Ligacoes da equipe so quando IA falhou
**Status**: PARCIALMENTE IMPLEMENTADO — POS-HOMOLOGACAO
**Evidencia**: O sistema de escalacao (Bloco 2) so escala para a equipe quando winner + backup falharam. A "IA" mencionada nao existe no CCM (isso e do multigiro-wpp). No contexto CCM, a escalacao automatica ja minimiza intervencao humana.
**Recomendacao**: Ja esta correto no escopo CCM. Nao e aplicavel.

### N6 — Pagamento guest via link
**Status**: PARCIALMENTE IMPLEMENTADO — **PRIORIZAR**
**Evidencia**: Token de guest existe (backend gera, frontend tem `/pedido/[token]`), mas a pagina e placeholder (ver B10). Precisa carregar dados reais e oferecer pagamento.
**Prioridade**: ALTA — sem isso, guests nao pagam. Corrigir junto com B10.

### N7 — Criacao automatica de conta
**Status**: NAO IMPLEMENTADO — VALIDO
**Analise**: Criar conta automaticamente apos primeiro pedido guest (email + senha temporaria). Reduz fricao, permite historico.
**Prioridade**: Media. Pode ser implementado pos-homologacao. Durante homologacao, todos os testers terao conta.

### N8 — Notificacao push ao cliente
**Status**: NAO IMPLEMENTADO — DISCUTIVEL
**Analise**: Notificacoes push requerem service worker + permissao do navegador. Para homologacao com 10 clientes, o outbox + WhatsApp (futuro) e suficiente.
**Recomendacao**: Nao priorizar. O outbox ja cobre as notificacoes criticas.

### N9 — Dashboard de metricas em tempo real
**Status**: NAO IMPLEMENTADO — DISCUTIVEL
**Analise**: O documento propoe dashboard com metricas de confirmacao, pagamento, etc. O admin ja tem "/admin/visao-geral" com bloco "Atencao hoje". Um dashboard completo de BI e feature separada.
**Recomendacao**: Nao e bloqueador. Implementar quando houver dados reais de operacao.

### N10 — Fluxo de devolucao/troca pos-venda
**Status**: NAO IMPLEMENTADO — VALIDO
**Analise**: Nao existe mecanismo de devolucao/troca. Para homologacao, devolucoes podem ser tratadas manualmente pelo admin. Para producao, precisa de fluxo formal.
**Prioridade**: Media. Nao e bloqueador para homologacao.

### N11 — Botao "Refazer pedido"
**Status**: **JA IMPLEMENTADO**
**Evidencia**: Implementado na Fase 6 (migration 0087 `prepare_reorder`, backend `reorder.mjs`, frontend `ReorderBanner`).

### N12 — Contas a pagar para fornecedores
**Status**: NAO IMPLEMENTADO — VALIDO, POS-HOMOLOGACAO
**Analise**: Modulo financeiro de contas a pagar com base nas POs recebidas. Requer integracao fiscal/contabil. Fora do escopo de homologacao.
**Prioridade**: Baixa para homologacao. Alta para operacao.

### N13 — Avaliacao de 1 pergunta pos-entrega
**Status**: NAO IMPLEMENTADO — VALIDO, POS-HOMOLOGACAO
**Analise**: Simples, bom ROI. Mas nao e bloqueador para homologacao.
**Prioridade**: Baixa.

### N14 — Authorize-only para cartao
**Status**: **JA IMPLEMENTADO**
**Evidencia**: Pacote A, Fase 3 (migrations 0084). Gateway `authorize-only` + capture/void via outbox. Testado extensivamente.

### N15 — "Cancelamento automatico por inatividade"
**Status**: NAO IMPLEMENTADO — DISCUTIVEL
**Analise**: O documento propoe cancelar pedidos automaticamente se o cliente nao paga. O Pacote A ja implementa `payment_timeout` com escalonamento (payment_reminder → nonpayment_handling via migration 0086/0088). O timeout ja cancela automaticamente apos deadline expirar.
**Veredicto**: JA IMPLEMENTADO via mecanismo de timeout do Pacote A.

### N16 — Fila de urgencia unificada para equipe ops
**Status**: NAO IMPLEMENTADO — VALIDO
**Analise**: Uma view unificada de "tudo que precisa de atencao" (escalacoes, timeouts, pagamentos pendentes). O admin tem "/admin/visao-geral" mas nao e uma fila operacional priorizavel.
**Prioridade**: Media. Util para operacao real, nao bloqueador para homologacao.

### N17 — CEP no PDP
**Status**: **JA IMPLEMENTADO**
**Evidencia**: Fase D (task #162). CepCollector no PDP.

### N18 — Authorize-only card
**Status**: **JA IMPLEMENTADO** (duplicata de N14)

### N19 — Reativacao de pagamento tardio
**Status**: **JA IMPLEMENTADO**
**Evidencia**: Pacote A, Fase 6. RPC `prepare_reorder` permite refazer pedido. O fluxo de timeout permite nova tentativa antes do deadline final.

---

## O que DEVE ser corrigido ANTES da homologacao

### Prioridade 1 — BLOQUEADORES (impacto financeiro ou de seguranca)

| # | Bug | Impacto | Esforco estimado |
|---|---|---|---|
| **B2** | Outbox sem auth | Vazamento de dados de pedidos | 30 min |
| **B4** | Total nao recalculado apos confirmacao parcial | Cliente paga a mais | 2-3 h |
| **B5** | Desconto Pix nao aplicado | Cliente paga 5% a mais no Pix | 1-2 h |
| **B7** | IDOR em accept_order_adjustments | Qualquer usuario aceita pedido alheio | 30 min |
| **B3** | PO usa qty requested, nao confirmed | PO errada para fornecedor | 1 h |

### Prioridade 2 — IMPORTANTES (UX critica ou dados errados)

| # | Bug | Impacto | Esforco estimado |
|---|---|---|---|
| **B10** | Guest page e placeholder | Guests nao conseguem pagar | 3-4 h |
| **B13** | Cutoff hardcoded 12:30 (real: 17:30) | Desinformacao ao cliente, perde vendas | 1 h |
| **B6** | Payment webhook em pedido cancelado | Edge case: dinheiro sem pedido | 1 h |

### Prioridade 3 — MELHORIAS pre-producao

| # | Proposta | Impacto |
|---|---|---|
| **N1** | PO consolidada por fornecedor | Eficiencia logistica |
| **N6** | Guest payment page funcional | Fluxo guest completo |
| **N16** | Fila de urgencia ops | Operacao escalavel |

---

## Total de esforco estimado

- **Bloqueadores (P1)**: ~5-7 horas
- **Importantes (P2)**: ~5-6 horas
- **Total para homologacao segura**: ~10-13 horas de desenvolvimento

---

## Nota sobre a base do documento

O documento do gestor foi elaborado com base no codigo de ~24/11/2026. Desde entao, aplicamos 33 migrations (0064–0097) que implementaram:
- Reserva de estoque (Bloco 1)
- Winner/backup/escalacao/ladder (Bloco 2)
- Credit ledger/result locks/freight allocation (Bloco 3)
- Item fulfillment/complement rounds (Bloco 4)
- Authorize-only cards + capture/void (Pacote A, Fases 3-8)
- Reconciliacao, nonpayment handling, reorder, payment reminders

Isso explica por que 8 dos 20 bugs ja estao resolvidos.
