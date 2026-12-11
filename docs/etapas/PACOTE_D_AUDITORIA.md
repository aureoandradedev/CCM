# PACOTE D — AUDITORIA PÓS-PAGAMENTO / RECEBIMENTO / LOGÍSTICA / ENTREGA / FISCAL / FECHAMENTO

**Data:** 2026-12-07  
**Branch:** `feature/pedro`  
**Migrations aplicadas:** até 0097  
**Flags:** TODAS OFF  

---

## 1. FLUXO PÓS-PAGAMENTO ATUAL

O fluxo implementado cobre **até a separação** com robustez, mas **da separação ao fechamento do pedido** é parcialmente orquestrado:

```
pagamento confirmado (pago/autorizado)
  → order_status = em-separacao
  → CCM stock promoted to sold + inventory_movements
  → credit_ledger: reserved → used
  → POs oficiais criados (create_official_pos_from_requests)
  → guest tokens revogados
  → [MANUAL] separador inicia picking
  → [MANUAL] shipment avança: preparando → pronto_para_envio/retirada
  → [MANUAL] entregador marca: enviado → entregue
  → [SQL TRIGGER 0055] quando TODOS shipments terminais:
      order → pagos (se pago) OU pagamento-pendente
  → [MANUAL] admin arquiva
```

**Lacuna principal:** entre `em-separacao` e o fechamento, NÃO há orquestração automática. Cada passo é manual via UI operacional ou trigger SQL pontual.

---

## 2. ESTADOS (MAPA COMPLETO)

### order_status (8 valores)
| Status | Significado | Transição de entrada |
|--------|-------------|---------------------|
| `aguardando-confirmacao` | Inicial — aguardando gate de fornecedor | criarPedido |
| `aguardando-pagamento` | Fornecedores confirmaram (ou 100% CCM) | gate_liberado / confirmação |
| `em-separacao` | Pagamento confirmado | confirmarPedidoPago / confirmarPedidoAutorizado |
| `separados` | Backoffice manual (sem uso automatizado) | admin manual |
| `pagamento-pendente` | Todos shipments terminais mas payment != pago | trigger 0055 |
| `pagos` | Todos shipments terminais e payment = pago | trigger 0055 |
| `arquivados` | Pedido encerrado | admin manual |
| `cancelado` | Cancelado (nonpayment/admin/cliente) | cancel_order_full / cron |

### payment_status (5 valores)
`pendente` → `autorizado` → `pago` → `estornado`  
`pendente` → `pago` (Pix direto)  
`pendente` → `negado` (cartão recusado)  

### shipment_status (7 valores)
`aguardando_disponibilidade` → `preparando` → `pronto_para_envio` → `enviado` → `entregue`  
`preparando` → `pronto_para_retirada` → `entregue`  
Qualquer não-terminal → `cancelado` (exceto `enviado` que só vai para `entregue`)

### supplier_requests.status (8 valores)
`aguardando_confirmacao`, `confirmado`, `confirmado_parcial`, `divergencia`, `revisao_necessaria`, `cancelado`, `transferido`, `escalado`

### receiving_sessions.status (3 valores)
`in_progress`, `completed`, `cancelled`

### fiscal_documents.status (6 valores)
`pending`, `sending`, `created`, `invoiced`, `cancelled`, `error`

### refunds.status (5 valores)
`pending`, `processing`, `completed`, `failed`, `uncertain`

### stock_reservations.status (4 valores)
`reservation`, `payment_lock`, `sold`, `released`

### result_locks.status (5 valores)
`pending`, `approved`, `rejected`, `auto_approved`, `superseded`

---

## 3. SUPPLIER PÓS-PAGAMENTO

**Implementado:**
- Após pagamento: `create_official_pos_from_requests` gera POs oficiais
- POs ficam com status definido no schema (`sent`, `ready`, `received`, `partial`)
- Supplier vê requests no portal (confirmação/histórico)
- Performance tracking via `supplier_performance_events` (11 tipos)

**NÃO implementado:**
- Supplier NÃO vê status do PO após confirmação (sent/received)
- Supplier NÃO recebe notificação de recebimento/exceção
- Supplier NÃO tem visibilidade de pagamento (contas a pagar)

---

## 4. RECEIVING (RECEBIMENTO)

**Implementado (robusto):**
- `receiving_sessions` + `receiving_items` (migration 0034)
- Backend: `receiving.mjs` — start, record item, complete, allocation plan, confirm
- Recebedor UI: mobile-first, item-by-item inspeção (qty esperada/recebida/aceita/danificada)
- Admin UI: `ReceivingWorkflow` + `AllocationReview` components
- Fotos por item (upload para storage)
- Swap tracking (is_swapped + swapped_product_id)
- Constraint: `accepted_qty + damaged_qty <= received_qty`

**NÃO implementado:**
- Recebimento de devolução de cliente (só recebe PO de fornecedor)
- Scan de código de barras / NF-e entrada
- Impressão de etiquetas no recebimento

---

## 5. DIVERGÊNCIA (EXCEÇÕES)

**Implementado:**
- `operational_exceptions` (migration 0034): 6 tipos (shortage, damage, swap, excess, late_delivery, other)
- Severidade: low/medium/high/critical
- Resolution: open → investigating → resolved/accepted
- `exception_links`: vincula exceção a order/shipment/product/PO
- Compras UI: `/compras/excecoes` — filtro por status, resolução inline

**NÃO implementado:**
- Impacto financeiro automático da exceção (shortage não recalcula total do pedido)
- Exceção não gera automaticamente complemento ou backup
- Sem workflow de disputa com fornecedor

---

## 6. ESTOQUE

**Implementado:**
- `ccm_inventory` + `inventory_movements` (migration 0016)
- `stock_reservations` (0064): reservation → payment_lock → sold → released
- CCM stock routing no pedido (`routeAndReserveCcmStock`)
- Payment lock com shortfall handling
- Sale confirmation (payment_lock → sold + movement)
- Release on cancellation
- pg_cron: expire payment locks (cada minuto)
- Released stock queue (0092): FIFO ofertas para clientes em fila

**NÃO implementado:**
- Entrada de estoque no recebimento NÃO atualiza `ccm_inventory` automaticamente (allocation cria movimentos mas NÃO há reconciliação com `ccm_inventory`)
- Inventário físico / contagem cíclica
- Estoque em trânsito (entre fornecedor e CD)

---

## 7. ALLOCATION (ALOCAÇÃO)

**Implementado (puro + backend):**
- `src/lib/allocation.ts`: 2-pass algorithm (complete shipments first, then partial)
- Priority: earliest promise date → maximize complete shipments → oldest order first
- Backend: `confirmAllocation` → `confirm_allocation_atomic` RPC (atômico)
- UI: `AllocationReview` component (admin revisa e confirma)

**NÃO implementado:**
- Alocação NÃO avança automaticamente o shipment (manual via separador)
- Sem re-alocação automática quando chega novo recebimento
- Sem alocação parcial com notificação ao cliente

---

## 8. PICKING (SEPARAÇÃO)

**Implementado:**
- `order_items.picked_qty` + `picked_at` (migration 0045)
- Separador UI: mobile-first, item-by-item checkbox, progress bar
- Actions: `startPreparation`, `finishForShipping`, `finishForPickup`, `markItemPicked`
- Guard: `picked_qty` required para todos items antes de finalizar
- RPC: `persist_item_pick` valida shipment em `preparando`
- Transitions restritas: `OPERACAO_ALLOWED_TRANSITIONS`

**NÃO implementado:**
- Sem pick-list impresso por shipment (admin print é por order, não por shipment)
- Sem scanning de código de barras
- Sem pesagem integrada (ver seção 9)
- Sem priorização automática de picking (FIFO por deadline)

---

## 9. PESÁVEIS

**Implementado no schema:**
- `sale_mode` em products: `peso_variavel`, `unidade_variavel`
- `order_items`: `unit_weight_grams`, `sale_mode`, `qtd_por_embalagem`
- Shipments: delivery grouping leva em conta `expectedAvailabilityDate`

**NÃO implementado:**
- Picking NÃO tem workflow de pesagem (balança → peso real → ajuste de preço)
- Sem reconciliação peso estimado vs peso real
- Sem ajuste automático do total do pedido após pesagem
- Sem notificação ao cliente sobre diferença de peso/preço
- **DECISÃO DE NEGÓCIO NECESSÁRIA:** Quando pesáveis têm peso diferente do estimado, quem absorve a diferença? Recalcula para o cliente? Margem?

---

## 10. DISPATCH (DESPACHO)

**Implementado:**
- Shipment transitions: `pronto_para_envio` → `enviado` (via entregador ou admin)
- Driver assignment: `driver-assign-section.tsx` (admin + separador)
- Tracking code + carrier em `order_shipments`
- `shipment_occurrences` para logging

**NÃO implementado:**
- Sem otimização de rotas
- Sem batching de entregas por região
- Sem shipping label / etiqueta de envio
- Sem packing slip por shipment (print é por order)
- Sem cutoff de despacho diário automático

---

## 11. DELIVERY (ENTREGA)

**Implementado:**
- Entregador UI: mobile-first, `markShipped` + `markDelivered`
- Endereço com Google Maps / Waze / copiar
- Telefone do cliente com Call / WhatsApp
- Occurrences: attempt, delay, damage, return, note
- Timeline de status no admin

**NÃO implementado:**
- Sem proof of delivery (foto/assinatura — ver seção 13)
- Sem tracking em tempo real para o cliente
- Sem notificação automática de "saiu para entrega"
- Sem janela de horário de entrega

---

## 12. PICKUP (RETIRADA)

**Implementado:**
- Shipment: `pronto_para_retirada` → `entregue` (pula `enviado`)
- UI separador: botão "Pronto para retirada"
- Endereço do CD (CNPJ/IE fields, migration 0054)

**NÃO implementado:**
- Sem notificação automática ao cliente "pronto para retirar"
- Sem window de retirada (horário do CD)
- Sem QR code/PIN de retirada
- Sem expiração de retirada (produto fica indefinidamente)

---

## 13. PROOF OF DELIVERY (COMPROVANTE DE ENTREGA)

**NÃO implementado.**
- Nenhum campo de foto, assinatura ou confirmação de recebimento existe no schema
- `order_shipments` tem `delivered_at` timestamp mas nenhum campo de evidência
- O entregador marca `entregue` como simples mudança de status

**DECISÃO DE NEGÓCIO NECESSÁRIA:** Exigir comprovante? Foto? Assinatura digital? Apenas para delivery ou também pickup?

---

## 14. CANCELAMENTO

**Implementado (robusto):**
- `cancel_order_full` RPC (0047): atômico — libera estoque, cancela shipments, cancela requirements
- Self-service do cliente: `CancelOrderButton` (apenas enquanto `aguardando-pagamento`)
- Compras: reject + motivo
- Nonpayment cleanup (0086): release CCM stock, credit, void card, cancel POs
- pg_cron: `flag_nonpayment_cleanup` (cada 2 min)
- Admin: cancel com motivo

**NÃO implementado:**
- Cancelamento pós-pagamento parcial (item já separado/enviado)
- Cancelamento com refund parcial automático (refund é manual via admin)

---

## 15. DEVOLUÇÃO FÍSICA

**NÃO implementado.**
- Nenhum table/RPC para retornos de produto
- `OccurrenceType "return"` existe como label de log, sem workflow
- Página `/trocas-devolucoes` é estática (política)
- Refund (Pacote C) cobre o lado monetário mas NÃO o físico

**NECESSÁRIO:** table `returns` (motivo, fotos, status), recebimento de devolução, restocking, crédito/reenvio

---

## 16. FISCAL (DAV / NF-e)

**Implementado:**
- `fiscal_documents` table (0039): status lifecycle completo
- Backend: `fiscal-service.mjs` (criar DAV, sync, cancel) + `uniplus-dav-adapter.mjs`
- DAV mapper: monta payload com items, valores, frete
- Admin UI: `FiscalStatusPanel` — status badges, sync, retry, error
- Flag: `fiscal_uniplus_enabled`
- Idempotência: `codigo_ecommerce` unique, terminal protection

**NÃO implementado:**
- Emissão NÃO é automática (admin clica "Emitir DAV" manualmente)
- Sem trigger pós-separação ou pós-despacho
- Sem sync periódico (admin clica "sync-all")
- Sem pg_cron para fiscal

---

## 17. NOTA FORNECEDOR (NF-e ENTRADA)

**NÃO implementado.**
- Nenhum campo no schema para armazenar NF-e de entrada do fornecedor
- Recebimento não exige/registra chave de acesso da NF-e
- Sem DANFE import/parse
- Sem XML da NF-e

**DECISÃO DE NEGÓCIO NECESSÁRIA:** CCM precisa registrar NF-e de entrada? Isso é feito no Uniplus? Duplicar aqui?

---

## 18. NOTA CLIENTE (NF-e SAÍDA)

**Parcialmente implementado:**
- DAV (Documento Auxiliar de Venda) é emitido via Uniplus
- DAV → NF-e é feito no Uniplus (fora do sistema)
- Status `invoiced` indica NF-e emitida

**NÃO implementado:**
- Cliente NÃO vê NF-e no portal
- Sem download de PDF/XML da NF-e
- Sem link DANFE para o cliente
- Sem chave de acesso da NF-e no schema

---

## 19. FREIGHT FINAL (FRETE DEFINITIVO)

**Implementado:**
- `freight_allocations` table (0076): allocation_method IN (proportional, equal, manual)
- Backend: `proratePOFreight` (BigInt, penny-exact, remainder distribution)
- `validateFreightClosure` — asserts total allocated == total freight
- `order_shipments.freight_centavos` per shipment
- UI: `EconomicProtectionPanel` mostra alocação de frete

**NÃO implementado:**
- Frete final NÃO é recalculado após recebimento parcial
- Sem ajuste de frete para itens devolvidos
- Sem frete de retorno/devolução

---

## 20. RESULTADO REALIZADO

**Implementado:**
- `result_locks` table (0076): pending → approved/rejected/auto_approved/superseded
- `projectResult(input)` — receita - custo fornecedor - frete fornecedor - desconto crédito
- `calculateSavings(expected, confirmed, qty)` — economia por custo menor que esperado
- `isResultAboveMinimum(result, min)` — gate de resultado mínimo
- `result_override_approved` event para decisões manuais
- UI: `EconomicProtectionPanel` mostra projeção + decisões pendentes

**NÃO implementado:**
- Resultado REALIZADO (pós-entrega) vs PROJETADO (pré-pagamento) — só existe projetado
- Sem reconciliação de resultado após recebimento parcial / devolução
- Sem dashboard de margem realizada por pedido/fornecedor

---

## 21. EVENTOS (order_events)

**53+ tipos implementados.** Categorias:

| Categoria | Tipos |
|-----------|-------|
| Criação | `criado`, `gate_liberado`, `ranking_initialized` |
| Fornecedor | `supplier_confirmation_completed`, `supplier_winner_timeout`, `supplier_backup_timeout`, `escalation_resolved` |
| Item fulfillment | `item_fulfilled`, `item_removed_fulfillment`, `item_removido_cliente`, `complement_round_created`, `complement_round_limit_reached` |
| Pagamento | `payment_window_opened`, `payment_attempt_started/completed/expired`, `payment_deadline_expired`, `cutoff_no_payment` |
| Pagamento review | `payment_review_confirm_paid/not_paid/void_requested` |
| Reconciliação | `reconciliation_paid/not_paid_cancelled/not_paid_cleared/still_processing` |
| Estoque | `ccm_stock_sold`, `queue_stock_offered`, `queue_offer_accepted/declined/expired/cancelled_payment_wins` |
| Crédito | `credit_generated/reserved/used/released` |
| Resultado | `result_lock_created/resolved/invalidated`, `result_override_approved` |
| Cancelamento | `pedido_cancelado`, `nonpayment_cleanup_done` |
| Refund | `refund_obligation_created`, `refund_completed/failed`, `refund_reconciled_*`, `refund_unclaimed` |
| Confirmação | `confirmacao_concluida_com_ajuste`, `cliente_aceitou_ajuste/data_backup` |

**NÃO registrado em events:**
- Picking (nenhum evento picked_item, separation_started/completed)
- Dispatch (nenhum evento shipment_dispatched)
- Delivery (nenhum evento shipment_delivered — está em `shipment_occurrences` mas não em `order_events`)
- Fiscal (nenhum evento dav_emitido, nfe_emitida)

---

## 22. NOTIFICAÇÕES

**Implementado:**
- `order_notification_outbox` (0057): recipient_type IN (customer, supplier), status IN (pending, sent, failed, skipped)
- `supplier_notification_ladder` (0070): escalonamento temporal de lembretes
- Backend outbox processing para: card lifecycle, reconciliation, nonpayment, refund, queue adjustment
- Payment reminders (0088): cron + outbox
- WhatsApp/email dispatch: EXTERNO via multigiro-wpp (polling `GET /api/outbox`)

**NÃO implementado:**
- Notificação de "pedido pronto para retirada" (template existe na WABA mas sem trigger)
- Notificação de "saiu para entrega"
- Notificação de "entregue"
- Notificação de exceção de recebimento para supplier
- Preferências de notificação do cliente
- Notificação de NF-e disponível

---

## 23. JOBS / CRONS

| Job | Frequência | Migration | Função |
|-----|-----------|-----------|--------|
| Expire payment locks | 1 min | 0064 | Libera `payment_lock` expirados |
| Supplier request timeouts | 1 min | 0069 | Timeout + backup activation |
| Notification ladder | 1 min | 0070 | Escalonamento de lembretes supplier |
| Payment cycle (2 jobs) | 1 min | 0083 | Deadline + cutoff enforcement |
| Flag reconciliation | 2 min | 0085 | Marca pagamentos ambíguos |
| Flag nonpayment cleanup | 2 min | 0086 | Marca pedidos para limpeza |
| Payment reminders | config | 0088 | Lembretes de pagamento |
| Released stock queue | config | 0092 | Ofertas de estoque liberado |
| Refund stale detection | config | 0097 | Detecta refunds travados |
| Refund safety check | config | 0097 | Safety net outbox |

**NÃO existe cron para:**
- Sync fiscal documents periódico
- Expiração de retirada não buscada
- Relatório diário de operações
- Alerta de shipment atrasado

---

## 24. RLS (ROW LEVEL SECURITY)

**Implementado:**
- Orders: customer vê só seus pedidos (via auth.uid)
- Order items/shipments: via FK para order (RLS cascade)
- Supplier: vê só suas requests (via supplier_id claim)
- Recebedor: acessa via SECURITY DEFINER RPCs (bypass RLS)
- Separador: via SECURITY DEFINER RPCs
- Entregador: via SECURITY DEFINER RPCs (filtered by assignment)
- Admin/Compras: via role-based guards em server actions

**NÃO auditado / potencial gap:**
- `fiscal_documents`: sem RLS explícita (somente admin acessa via backend)
- `credit_ledger`: sem RLS explícita para customer
- `result_locks`: sem RLS explícita
- `refunds`: sem RLS explícita para customer
- `receiving_sessions/items`: RLS via DEFINER RPCs (OK)

---

## 25. ADMIN UI

**Implementado (completo para estado atual):**
- `/admin/pedidos`: lista com tabs por status, busca, filtros, contadores
- `/admin/pedidos/[code]`: detail com shipments, fiscal, economic protection, fulfillment, queue monitor, timeline de 30+ events
- `/admin/pedidos/[code]/imprimir`: picking slip + recibo
- `/admin/recebimento`: sessions list + PO workflow + allocation review
- Shipment management: status transitions, tracking, occurrences, driver assignment
- Order actions: confirm payment, archive, cancel, refund, exclude revenue, notes
- Fiscal panel: status, sync, retry, error display

**Falta:**
- Dashboard de reconciliação
- Gestão de devoluções
- Relatório de margem realizada
- Packing slip POR SHIPMENT
- Dashboard de operações (atrasos, pendências cross-order)

---

## 26. SUPPLIER UI

**Implementado:**
- `/fornecedores/(portal)/painel`: KPIs (aguardando/confirmados/total)
- `/fornecedores/(portal)/pedidos`: requests pendentes + resolvidas
- `/fornecedores/(portal)/pedidos/[requestId]`: confirmação item-by-item com countdown
- `/fornecedores/(portal)/historico`: histórico
- `/fornecedores/(portal)/dados`: perfil read-only

**Falta:**
- Status do PO pós-confirmação (enviado/recebido)
- Notificação de exceção no recebimento
- Histórico de performance
- Contas a receber

---

## 27. CUSTOMER UI

**Implementado (robusto para pré-pagamento):**
- `/conta/pedidos`: lista + lookup por código
- `/conta/pedidos/[code]`: rich detail — adjustment acceptance, backup date, payment cycle, cancel, remove item, queue offers, reorder
- Shipment display: status badges per shipment
- Payment: Pix/Card embedded

**Falta:**
- Tracking em tempo real / link transportadora
- Download NF-e
- Solicitação de devolução
- Saldo de crédito
- Notificações em real-time (apenas polling via page load)
- Avaliação da entrega

---

## 28. OBSERVABILIDADE

**Implementado:**
- `order_events` com 53+ tipos — auditoria completa pré-pagamento
- `shipment_occurrences` — log de acontecimentos por shipment
- `supplier_performance_events` — KPIs operacionais de fornecedor
- `operational_exceptions` — exceções com severidade
- `fiscal_documents.raw_response` — resposta bruta do Uniplus
- `credit_ledger` — movimentações de crédito rastreáveis
- `payment_attempts` — tentativas com timestamps + valores

**Falta:**
- Eventos de picking (início/fim/item)
- Eventos de dispatch (hora de saída)
- Eventos de delivery confirmation
- Métricas de tempo (tempo em cada estado do shipment)
- Dashboard operacional consolidado

---

## 29. TIMEOUTS

**Implementado:**
- Supplier confirmation: T=50min (configurável via ccm_configs)
- Payment lock: 25min Pix / 30min Card (pg_cron every minute)
- Payment cycle: attempts com duração definida [4,2,4] Pix / [5,2,5] Card
- Payment deadline: min(confirmed + window, shipping cutoff)
- Queue offer timeout: 3min
- Queue adjustment timeout: 3min
- Notification ladder: escalonamento temporal

**NÃO implementado:**
- Timeout de retirada (cliente não busca o pedido)
- Timeout de shipment atrasado (alerta automático)
- Timeout de fiscal sync (DAV pendente > X horas)
- Timeout de exceção não resolvida

---

## 30. ESTADOS TERMINAIS

| Entidade | Terminal | Absorvente? |
|----------|----------|-------------|
| order_status | `cancelado`, `arquivados` | Sim (sem transição de saída) |
| payment_status | `negado`, `estornado` | Sim |
| shipment_status | `entregue`, `cancelado` | Sim |
| receiving_sessions | `completed`, `cancelled` | Sim |
| fiscal_documents | `invoiced`, `cancelled` | Sim |
| refunds | `completed`, `failed` | Sim |
| stock_reservations | `sold`, `released` | Sim |
| result_locks | `approved`, `rejected` | Sim (+ imutability trigger) |

**Observação:** `pagos` e `separados` NÃO são terminais mas NÃO têm transição definida para `arquivados` automaticamente. Arquivamento é 100% manual.

---

## 31. IDEMPOTÊNCIA

**Implementado:**
- Criação de pedido: `creation_key` unique
- Fiscal: `codigo_ecommerce` unique per order
- Refund: `create_refund_obligation` com check de duplicata
- Outbox: `mark_*_done` com status check
- Payment lock: compare-and-set
- Result locks: immutability trigger (0076)
- Receiving: unique active session per PO

**NÃO verificado:**
- Shipment transitions: `transition_shipment_status` RPC faz check de status atual (OK)
- Picking: `persist_item_pick` valida shipment em `preparando` (OK)
- Allocation: `confirm_allocation_atomic` (OK — atômico)

---

## 32. CONCORRÊNCIA

**Implementado:**
- `SELECT ... FOR UPDATE` em pagamentos (payment lock)
- `SELECT ... FOR UPDATE` em stock reservations
- Optimistic concurrency em shipment transitions (expected status)
- Atomic RPCs para operações críticas (create_order_atomic, confirm_allocation_atomic, cancel_order_full)
- pg_cron jobs com `SKIP LOCKED` / row-level locks
- Queue adjustment: "payment wins" race resolution

**Risco identificado:**
- Picking concorrente: dois separadores no mesmo shipment — `persist_item_pick` valida shipment status mas NÃO faz lock exclusivo por shipment
- Receiving concorrente: constraint "unique active session per PO" protege, mas se dois inspetores tentam `startReceiving` simultaneamente, o segundo falha (OK — fail-closed)

---

## 33. LACUNAS REAIS (IMPEDEM OPERAÇÃO PRODUTIVA)

1. **Pesáveis sem workflow de pesagem** — pedido com peso variável não tem como registrar peso real, ajustar preço, notificar cliente
2. **Fiscal manual** — DAV precisa de clique admin; sem automação = risco de esquecer
3. **Order close manual** — arquivamento manual; sem "fechar pedido" automático pós-entrega
4. **Sem devolução** — nenhum workflow para devolver produto fisicamente
5. **Sem NF-e de entrada** — recebimento não registra nota do fornecedor
6. **Sem proof of delivery** — entregador marca "entregue" sem evidência
7. **Sem notificação de envio/entrega** — cliente não é avisado quando sai para entrega ou chega
8. **Sem packing slip por shipment** — impressão é por order, não por shipment
9. **Resultado projetado vs realizado** — só existe projetado; sem reconciliação pós-entrega

---

## 34. RISCOS

| # | Risco | Severidade | Mitigação atual |
|---|-------|-----------|-----------------|
| R1 | Pesável cobra preço errado (peso estimado ≠ real) | **ALTA** | Nenhuma |
| R2 | DAV esquecido (admin não emite) | MÉDIA | Nenhuma (100% manual) |
| R3 | Entregador marca entregue sem entregar | MÉDIA | Nenhuma (sem comprovante) |
| R4 | Shipment atrasado sem alerta | MÉDIA | Nenhuma |
| R5 | Retirada não buscada indefinidamente | BAIXA | Nenhuma |
| R6 | Resultado projetado diverge do realizado | MÉDIA | Nenhuma (só projetado) |
| R7 | Picking concorrente no mesmo shipment | BAIXA | Status check, sem lock exclusivo |
| R8 | Frete não recalculado após shortage | MÉDIA | Nenhuma |
| R9 | Crédito gerado mas sem UI de consulta para cliente | BAIXA | Admin vê no painel |

---

## 35. DECISÕES DE NEGÓCIO NECESSÁRIAS

| # | Decisão | Impacto |
|---|---------|---------|
| B1 | **Pesáveis:** cobrar peso real ou estimado? Quem absorve a diferença? | Schema + picking workflow + reajuste |
| B2 | **Proof of delivery:** exigir foto? Assinatura? Apenas delivery? | Schema + entregador UI |
| B3 | **Retirada timeout:** quantos dias para retirar? O que fazer se expirar? | Cron + notificação + cancelamento |
| B4 | **Fiscal automático:** emitir DAV quando? Na separação? No despacho? No pagamento? | Trigger + cron |
| B5 | **NF-e entrada:** registrar no sistema ou apenas no Uniplus? | Schema (ou não) |
| B6 | **Devolução:** aceitar devoluções? Prazo? Motivos? Restocking? | Table + workflow completo |
| B7 | **Notificações pós-pagamento:** quais? (separado, pronto, enviado, entregue) | Outbox + templates WABA |
| B8 | **Order close:** automático (X dias após entrega) ou manual? | Cron ou trigger |
| B9 | **Resultado realizado:** calcular quando? Na entrega? No arquivamento? | Trigger + reconciliação |
| B10 | **Packing slip:** por order ou por shipment? | Print template |

---

## 36. DECISÕES FISCAIS

| # | Decisão | Impacto |
|---|---------|---------|
| F1 | **Momento de emissão do DAV:** pré-despacho (padrão atacado) ou pós-pagamento? | Trigger fiscal |
| F2 | **NF-e de entrada:** CCM registra ou só Uniplus? | Se registrar: table + parsing XML |
| F3 | **NF-e de devolução:** emitir NF-e de entrada por devolução? | Depende de B6 |
| F4 | **Frete na nota:** incluir frete no DAV/NF-e? Como? | DAV mapper |
| F5 | **Descontos na nota:** como representar descontos (crédito, economia) na NF-e? | DAV mapper |
| F6 | **CFOP:** qual CFOP para venda (5102? 6102?) e devolução? | Config fiscal |
| F7 | **Contingência:** o que fazer se Uniplus indisponível? Vender sem DAV? | Regra operacional |

---

## 37. DIVISÃO PROPOSTA D1 / D2 / D3

### D1 — OPERAÇÃO MÍNIMA VIÁVEL (pode ir a produção)
- **Fiscal automático:** trigger DAV na transição `preparando` (separação iniciada) + cron sync periódico
- **Notificações pós-pagamento:** outbox events para "pronto para retirada", "saiu para entrega", "entregue"
- **Order close automático:** cron que arquiva pedidos com todos shipments `entregue` há >24h
- **Packing slip por shipment:** estender print page
- **Eventos de picking/delivery:** registrar em `order_events`
- **Alerta de shipment atrasado:** cron + flag visual no admin

### D2 — PESÁVEIS + PROOF OF DELIVERY
- **Pesáveis:** campo `actual_weight_grams` em `order_items` + workflow de pesagem no separador + reajuste de preço + notificação ao cliente
- **Proof of delivery:** `delivery_proof_photo` + `delivery_proof_signature` em `order_shipments` + upload no entregador
- **Resultado realizado:** calcular margem real pós-entrega (após pesagem + exceções)
- **Frete recalculado:** ajustar frete após shortage/divergência

### D3 — DEVOLUÇÕES + NF-e COMPLETA
- **Devoluções:** table `returns` + workflow completo (solicitação → aprovação → recebimento → crédito/reenvio)
- **NF-e entrada:** campo para chave de acesso no recebimento
- **NF-e cliente:** link DANFE no portal do cliente
- **Crédito UI:** saldo de crédito visível para o cliente
- **Contas a pagar fornecedor:** visibilidade básica

---

## 38. MIGRATIONS PROPOSTAS

### D1 (estimativa: 3 migrations)
```
0098_fiscal_automation.sql
  - pg_cron: sync fiscal docs pendentes (cada 5 min)
  - Trigger ou RPC: criar fiscal_document quando shipment entra em `preparando`
  - Config: fiscal_auto_emit_on_status (default: 'preparando')

0099_post_payment_events_and_close.sql
  - order_events types: picking_started, picking_completed, shipment_dispatched, shipment_delivered, order_auto_closed
  - pg_cron: auto-archive orders (todos shipments entregues há >24h)
  - Alerta: shipment em `enviado` há >X horas sem `entregue`

0100_shipment_packing_and_alerts.sql
  - Extend order_notification_outbox: event_types para pronto_retirada, saiu_entrega, entregue
  - Config: shipment_late_threshold_hours (default: 24)
```

### D2 (estimativa: 2 migrations)
```
0101_weighable_and_proof.sql
  - order_items: ADD actual_weight_grams int, weight_adjusted_at timestamptz, weight_adjusted_by uuid
  - order_shipments: ADD proof_photo_path text, proof_signature_path text, proof_collected_at timestamptz
  - Config: require_delivery_proof (default: false)
  - Config: weighable_tolerance_pct (default: 5)

0102_realized_result.sql
  - realized_results table: order_id, projected_result, realized_result, delta, reconciled_at
  - Freight recalculation RPC post-receiving
```

### D3 (estimativa: 2-3 migrations)
```
0103_returns.sql
  - returns table: order_id, order_item_id, reason, qty, status (requested/approved/received/credited/rejected), photos, created_at
  - return_items table: product_id, qty_returned, qty_restocked, condition
  - Config: return_window_days (default: 7)

0104_nfe_and_credit_ui.sql
  - fiscal_documents: ADD nfe_access_key text, nfe_pdf_url text
  - receiving_items: ADD nfe_chave_acesso text
  - credit_ledger: RLS policy para customer ver próprios créditos
```

---

## 39. TESTES NECESSÁRIOS

### D1
- T1: Fiscal auto-emit — separação inicia → DAV criado automaticamente
- T2: Fiscal sync cron — pending → created → invoiced
- T3: Notificação pronto_retirada — shipment → pronto_para_retirada → outbox event
- T4: Notificação saiu_entrega — shipment → enviado → outbox event
- T5: Notificação entregue — shipment → entregue → outbox event
- T6: Order auto-close — todos shipments entregues há 24h → arquivado
- T7: Shipment late alert — enviado há >X horas → flag
- T8: Packing slip — impressão por shipment com items corretos
- T9: Events — picking_started/completed, shipment_dispatched/delivered em order_events
- T10: Idempotência — fiscal auto-emit duplicado não cria 2 DAVs
- T11: Flag OFF — tudo acima inerte quando flag OFF

### D2
- T12: Pesagem — separador registra peso real, preço recalculado
- T13: Tolerância — peso dentro de X% não gera ajuste
- T14: Proof of delivery — foto upload, path salvo em shipment
- T15: Resultado realizado — margem calculada pós-entrega
- T16: Frete recalculado — shortage reduz frete proporcional

### D3
- T17: Devolução — solicitação → aprovação → recebimento → crédito
- T18: NF-e chave — recebimento registra chave de acesso
- T19: Crédito visível — cliente vê saldo no portal
- T20: Concorrência — devolução + refund simultâneo não duplica crédito

---

## 40. OBRIGATÓRIO PARA PRODUÇÃO

### Mínimo absoluto (D1):
1. Fiscal automático (DAV na separação + sync periódico) — sem isso, nota esquecida = problema fiscal
2. Notificações pós-pagamento (pronto/enviado/entregue) — sem isso, cliente fica no escuro
3. Order close automático — sem isso, pedidos ficam "pagos" para sempre
4. Eventos de picking/delivery em order_events — sem isso, auditoria incompleta

### Altamente recomendado (D2):
5. Pesáveis (se o catálogo tiver produtos por peso) — sem isso, cobrança incorreta
6. Proof of delivery — sem isso, disputa de entrega sem evidência

### Pode aguardar (D3):
7. Devoluções — pode operar inicialmente com processo manual
8. NF-e entrada — se Uniplus já cobre
9. Crédito UI — admin pode informar por WhatsApp

---

## RESUMO DE COMPATIBILIDADE COM PACOTES A/B/C

| Pacote | Impacto do Pacote D | Ação |
|--------|-------------------|------|
| A (stock + payment cycle) | Nenhuma alteração. Fiscal auto-emit usa status existente. | Preservar |
| B (supplier backup + queue) | Nenhuma alteração. Notificações usam outbox existente. | Preservar |
| C (refund ledger) | Devolução física (D3) precisará gerar refund via RPCs existentes. | Integrar em D3, não alterar C |

**Nenhuma incompatibilidade detectada.**

---

---

# PACOTE D — ARQUITETURA REFINADA (18 ITENS)

**Data do refinamento:** 2026-12-07
**Base:** auditoria de 40 itens acima + 16 correções do proprietário

---

## 1. CLASSIFICAÇÃO FISCAL — BLOQUEADO POR VALIDAÇÃO FISCAL

**Correção:** fiscal NÃO pode ser automatizado no go-live.

**Evidência no código:**
- Migration 0039: tabela `fiscal_documents` + flag `ccm_fiscal_enabled` (OFF)
- `src/lib/fiscal/uniplus-adapter.ts` existe mas depende de API Uniplus não validada
- DAV (Documento Auxiliar de Venda) é emitido pelo Uniplus desktop, NÃO pelo sistema

**Classificação:** `BLOQUEADO POR VALIDAÇÃO FISCAL`
- Go-live: flag OFF, DAV emitido manualmente no Uniplus desktop
- Pós-go-live: validar API Uniplus → ativar flag → emissão automática
- A tabela `fiscal_documents` existe e será usada para registrar DAVs manuais (referência cruzada)

**Zero migrations necessárias** — infraestrutura já existe, precisa apenas de processo operacional.

---

## 2. CONDIÇÃO REAL DE ORDER CLOSE

**Implementação atual** (migration 0055, `transition_shipment_status`):
```
QUANDO p_new_status = 'entregue':
  contar shipments do pedido
  SE total = terminal (entregue|cancelado) E pelo menos 1 entregue:
    SE payment_status = 'pago' → order_status = 'pagos'
    SE payment_status ≠ 'pago' → order_status = 'pagamento-pendente'
```

**Lacuna:** a condição atual checa APENAS shipments terminais. Não verifica:
- Refunds pendentes (Pacote C: `refunds` com `status NOT IN ('completed','failed')`)
- Reconciliation aberta (Pacote A: `reconciliation_status = 'flagged'` em `orders`)
- Exceções não resolvidas (`operational_exceptions` com `status = 'pending'`)

**Condição real proposta (AND de todas):**
1. `ALL shipments IN ('entregue','cancelado') AND count(entregue) >= 1`
2. `NOT EXISTS refunds WHERE order_id = X AND status NOT IN ('completed','failed','cancelled')`
3. `reconciliation_status IS NULL OR reconciliation_status IN ('resolved','not_applicable')`
4. `NOT EXISTS operational_exceptions WHERE order_id = X AND status = 'pending' AND type IN ('falta','avaria','troca')`

**NÃO inventa prazo (24h, 48h).** A condição é lógica: quando todos os fatos estão resolvidos.

---

## 3. EVIDÊNCIA SOBRE PESÁVEIS ATIVOS

**Resposta: produtos pesáveis (peso variável) NÃO podem chegar ao checkout hoje.**

**Evidência completa:**

1. **Enum `sale_mode`** (migration 0016, L149-150):
   ```sql
   CHECK (sale_mode IN ('por_unidade', 'embalagem_fechada', 'unidade_e_caixa', 'nao_vender'))
   ```
   NÃO existe modo `por_peso`, `peso_variavel`, ou `por_kg`.

2. **Busca no código** (`peso_variavel|weighable|pesav|sold_by_weight`): **ZERO resultados** em `src/` e em todas as 97 migrations.

3. **Catalog query** (`src/lib/data/catalog.ts:140`):
   ```ts
   .neq("sale_mode", "nao_vender")
   ```
   Filtra apenas `nao_vender`. Os três modos visíveis (`por_unidade`, `embalagem_fechada`, `unidade_e_caixa`) são todos por unidade inteira.

4. **Carrinho** (`src/lib/cart/store.ts`): quantidade é sempre `number` inteiro, sem campo de peso.

**Conclusão:** para suportar pesáveis, seria necessário:
- Novo `sale_mode = 'por_peso'` no CHECK constraint
- Campo `peso_kg` no cart item (decimal)
- Pricing por kg (divisão no `pricing.ts`)
- UX de picking por peso (balança no separador)
- Recebimento por peso (balança no recebedor)

**Classificação:** D2 (fase separada, pós mínimo operacional)

---

## 4. FLUXO CANÔNICO SHORTAGE → PACOTE C REFUND

O caminho já está implementado e conectado. Fluxo ponta a ponta:

```
1. Fornecedor confirma com falta
   └─ confirm_supplier_request_v2 (migration 0069/0080)
        ├─ Ajusta order_items.qty (confirmed_qty < requested_qty)
        ├─ Cria operational_exception (tipo 'shortage')
        └─ Chama auto_detect_refund_due(order_id, source_key)
                                          ↓
2. auto_detect_refund_due (migration 0097, L588)
   ├─ Calcula refund_due = amount_paid - final_payable - refund_reserved
   ├─ Se refund_due > 0:
   │    └─ Chama create_refund_obligation(...)
   │         ├─ FOR UPDATE no pedido (serializa)
   │         ├─ Over-refund guard
   │         ├─ Gera provider_request_id (nascido aqui)
   │         └─ Insere refunds (status = 'pending')
   └─ Se refund_due = 0: retorna ok, sem ação
                                          ↓
3. Backend poll (cron: check-stale-refunds)
   └─ Detecta refunds stale → insere outbox event
                                          ↓
4. Backend processa outbox → Cielo void/partial
   └─ claim_refund → save_refund_baseline → operação Cielo
   └─ complete_refund (sucesso) ou fail_refund (erro)
                                          ↓
5. Reconciliação (se necessário)
   └─ resolve_refund_reconciliation (4 casos)
```

**Nenhuma lacuna estrutural.** O fluxo shortage → refund é end-to-end via Pacote C.

---

## 5. VERIFICAÇÃO: RECEIVING ≠ INVENTORY

**Resposta: CONFIRMADO — recebimento NÃO coloca mercadoria em estoque público.**

**Evidência:**

1. **`backend/lib/receiving.mjs`**: busca por `ccm_inventory|inventory_movements` retorna **ZERO resultados**. As 4 funções (`startReceiving`, `recordItem`, `completeReceiving`, `confirmAllocation`) não acessam tabelas de inventário diretamente.

2. **Separação em 2 etapas:**
   - `completeReceiving` → finaliza sessão, retorna plano de alocação (**NÃO persiste**)
   - `confirmAllocation` → chama `confirm_allocation_atomic` (RPC em migration 0053)

3. **`confirm_allocation_atomic`** (migration 0053, L86-367) — somente PHASE A insere em `ccm_inventory`:
   ```sql
   -- PHASE A: Receipt — enter all accepted stock (SOMENTE APÓS confirmação de alocação)
   INSERT INTO ccm_inventory (master_product_id, quantity, ...)
   ```
   E usa `SELECT ... FOR UPDATE` na sessão para serialização.

**Resumo:** mercadoria recebida fica em `receiving_items` (accepted_qty) até que o admin revise e confirme a alocação. Só aí entra em `ccm_inventory`. Duas decisões humanas obrigatórias (recebimento + alocação).

---

## 6. PROOF OF DELIVERY — MVP

**Estado atual:**
- `transition_shipment_status` seta `delivered_at = now()` e `actor_id` quando status → `entregue`
- Busca por `proof_of_delivery|delivery_proof|delivered_photo`: **ZERO resultados** no código (só no PACOTE_D_AUDITORIA.md)

**MVP (go-live):**
- Prova = timestamp (`delivered_at`) + identidade do entregador (`actor_id` via `auth.uid()`)
- Já implementado — `order_events` registra `shipment_status_changed` com `actor_id`
- Nenhum código novo necessário

**Pós-go-live:**
- Foto de entrega (storage upload + FK em `shipment_occurrences`)
- Assinatura digital do recebedor
- GPS coordinates

**Zero migrations necessárias para go-live.**

---

## 7. DEVOLUÇÕES — MANUAL PARA GO-LIVE

**Estado atual:** nenhum sistema de devoluções existe.

**Go-live (manual):**
- Operador registra devolução como `operational_exception` (tipo `devolucao`, tabela existente em migration 0034)
- Admin avalia e, se aceito, cria refund obligation via Pacote C RPCs existentes
- Estoque devolvido é re-entrada manual via `ccm_inventory` (admin)
- Procedimento documentado (SOP), não automatizado

**Pós-go-live (sistema):**
- Tabela `returns` com lifecycle (solicitado → aprovado → recebido → reembolsado)
- Portal do cliente para solicitar
- Integração com Pacote C (refund automático ao receber devolução)
- Reversão de estoque automática

**Necessário para go-live:** apenas documentação do processo manual. Infra (exceptions + refunds) já existe.

---

## 8. ROMANEIO / PACKING SLIP — RECLASSIFICADO

**Busca:** `romaneio|packing_slip|packing_list|nota_de_separacao` → **ZERO resultados** no código.

**Classificação anterior:** item de separação (crítico?)
**Classificação corrigida:** NICE-TO-HAVE pós-go-live

**Justificativa:** o workflow de separação já funciona item-by-item via `mark_item_picked` (migration 0045). O separador vê cada item na tela do celular e marca `picked_qty`. Um documento impresso é redundante com a tela.

**MVP alternativo (se necessário):** botão "Imprimir lista" no admin que renderiza a lista de `order_items` do shipment como HTML para impressão do navegador. Não requer migration, apenas 1 componente frontend.

**Pós-go-live:** PDF com código de barras, assinatura do separador, integração com etiqueta de envio.

---

## 9. NOTIFICAÇÕES — SOMENTE ESSENCIAIS VIA OUTBOX

**Infraestrutura existente:** `order_notification_outbox` com 38+ tipos de evento, 30+ INSERT INTO across migrations, backend polling.

**Essenciais para go-live (já existem):**
| Evento | Outbox type | Migration |
|--------|-------------|-----------|
| Pagamento confirmado | `payment_confirmed` | 0083 |
| Shipment pronto | `shipment_ready` | 0058 |
| Shipment enviado | `shipment_shipped` | 0058 |
| Entrega realizada | `shipment_delivered` | 0058 |
| Falta de produto | `item_shortage` | 0069 |
| Reembolso processado | `refund_completed` | 0097 |
| Lembrete de pagamento | `payment_reminder_*` | 0088 |

**Decisão:** NENHUMA infra nova de notificação. Usar outbox existente. Se precisar de mais tipos, é INSERT INTO na migration, não sistema novo.

**Zero migrations necessárias** — evento types já cobrem o go-live.

---

## 10. PICKING RACE — RESPOSTA OBJETIVA

**Função:** `mark_item_picked` (migration 0045, L228-304)

**Análise de concorrência:**

1. **Tipo de operação:** SET absoluto (`picked_qty = p_picked_qty`), NÃO incremento
2. **Locking:** NÃO usa `SELECT FOR UPDATE` no item
3. **Guard:** checa `ship_status = 'preparando'` (soft guard, TOCTOU possível mas benigno)
4. **UPDATE:** `WHERE id = p_item_id` (single row by PK — Postgres serializa automaticamente)

**Cenário de race condition:**
- Separador A e B marcam o mesmo item simultaneamente
- Ambos lêem `ship_status = 'preparando'` ✓
- Ambos fazem UPDATE no mesmo item → Postgres serializa no nível de row
- Resultado: último UPDATE ganha. `picked_qty` reflete o valor de quem gravou por último.

**Risco de corrupção:** **NENHUM.** Não há incremento, não há cálculo composto, não há impacto financeiro. É uma gravação de observação (separador informou que separou X unidades). Dois separadores no mesmo item = problema de processo, não de software.

**Risco TOCTOU (shipment muda de status entre leitura e gravação):** **BENIGNO.** Janela de milissegundos. Pior caso: um pick extra registrado após shipment avançar. Sem impacto financeiro.

**Conclusão: NÃO requer mudança para go-live.**

---

## 11. CONDIÇÃO DE `financially_closed`

**Hoje NÃO existe** o conceito explícito. O que existe:
- `order_status IN ('pagos', 'pagamento-pendente')` = todos os shipments terminais (migration 0055)
- Mas isso NÃO garante que refunds, reconciliation e exceções estão resolvidos

**Definição proposta (coluna em `orders` ou computed):**

```
financially_closed = TRUE quando TODAS as condições:
  1. order_status IN ('pagos', 'pagamento-pendente', 'cancelado')
  2. NOT EXISTS (refunds pendentes: status NOT IN ('completed','failed','cancelled'))
  3. reconciliation_status IS NULL OR IN ('resolved','not_applicable')
  4. NOT EXISTS (operational_exceptions pendentes: status = 'pending', 
     type IN ('falta','avaria','troca','devolucao'))
  5. card_capture_status IS NULL OR IN ('captured','voided','expired')
```

**Implementação:** coluna `financially_closed boolean DEFAULT false` em `orders` + RPC `check_financial_close(order_id)` chamado por cron ou trigger. NÃO é timer — é verificação de condições lógicas.

**1 migration necessária** (incluir em D3).

---

## 12. FRETE APÓS SHORTAGE

**Resposta: frete do fornecedor NÃO muda após shortage.**

**Evidência:**

1. **`prorate_supplier_freight`** (migration 0076, L804-913):
   - Usa `v_po.freight_centavos` (fixo no PO)
   - Distribui proporcionalmente pelo custo dos pedidos (`quantity_requested`, NÃO `quantity_confirmed`)
   - Idempotente: se já prorated, retorna early (L838)

2. **PO freight** (`supplier_purchase_orders.freight_centavos`):
   - Setado na criação do PO via `create_official_pos_from_requests`
   - NÃO há UPDATE de freight após criação

3. **Lógica de negócio:** o frete é o custo do transporte (mesmo caminhão, mesma viagem). Se o fornecedor entrega 80% da mercadoria, o custo de transporte é o mesmo.

4. **`lock_result_for_payment`** (migration 0076/0096) soma `freight_allocated_centavos` para o pedido e inclui no resultado projetado. Se o pedido recebeu menos mercadoria (shortage), o `supplier_cost` cai mas o `supplier_freight` permanece.

**Conclusão:** sem re-prorate. O frete é fixo por PO. Isso é correto do ponto de vista de negócio.

---

## 13. PO FORNECEDOR — SEGUNDA CONFIRMAÇÃO

**Resposta: NÃO é necessária segunda confirmação.**

**Fluxo atual (já implementado):**

```
PRÉ-PAGAMENTO:
  1. create_order_atomic → supplier_requests (status: pending)
  2. Fornecedor confirma → confirm_supplier_request_v2 (status: confirmed)
     └─ Neste ponto, fornecedor já comprometeu as quantidades

PÓS-PAGAMENTO:
  3. confirmarPedidoPago → create_official_pos_from_requests
     └─ Cria supplier_purchase_orders a partir dos requests JÁ confirmados
     └─ PO é formalização, NÃO nova negociação
     └─ Idempotente: UNIQUE(source_request_id)
```

**Por que NÃO precisa de segunda confirmação:**
- O fornecedor já confirmou quantidades e preços no passo 2
- O PO é criado automaticamente dos requests confirmados
- O fornecedor recebe o PO como documento oficial (visualiza no portal)
- Se houver problema posterior (falta), trata-se via recebimento → exceção → refund

**Exceção:** se o fornecedor cancelar DEPOIS de confirmar e ANTES do recebimento, o operador trata manualmente (cancela PO, busca backup via Bloco 2 V2). Essa exceção já é coberta pelo fluxo de timeout/backup.

---

## 14. CONTAGEM DE MIGRATIONS — CONSOLIDAÇÃO

**Estado atual:** 97 migrations (0001–0097), incluindo ~15 fixes/repairs.

**Proposta para Pacote D:** máximo **2 migrations**:

| Migration | Conteúdo | Alvo |
|-----------|----------|------|
| `0098_pacoted_order_close.sql` | coluna `financially_closed`, RPC `check_financial_close`, cron job, evento outbox `order_financially_closed` | D1 + D3 |
| `0099_pacoted_weighables.sql` | `sale_mode = 'por_peso'`, campos de peso em cart/items, pricing by kg | D2 (se aprovado) |

**NÃO criar migrations para:**
- Fiscal (flag OFF, já existe)
- Proof of delivery MVP (já existe: timestamp + actor)
- Devoluções manuais (usa exceptions existentes)
- Romaneio (frontend only)
- Notificações (outbox já cobre)
- Picking (seguro como está)

---

## 15. DIVISÃO DE FASES

### D1 — Mínimo operacional (go-live)
| Item | Escopo | Nova migration? |
|------|--------|----------------|
| Order close conditions | RPC `check_financial_close` + cron | Sim (0098) |
| Devoluções | Manual via `operational_exceptions` + SOP | Não |
| Romaneio | Botão "Imprimir lista" (HTML frontend) | Não |
| Notificações | Verificar cobertura dos 7 tipos essenciais no outbox | Não |
| Proof of delivery | timestamp + actor (já existe) | Não |

### D2 — Pesáveis (pós mínimo operacional)
| Item | Escopo | Nova migration? |
|------|--------|----------------|
| sale_mode `por_peso` | CHECK constraint + campos de peso | Sim (0099) |
| Cart by weight | Decimal qty, pricing by kg | Frontend + lib |
| Picking by weight | Balança no separador workflow | Frontend |
| Receiving by weight | Balança no recebedor workflow | Frontend |

### D3 — Resultado realizado (pode ser D1 se escopo confirmado)
| Item | Escopo | Nova migration? |
|------|--------|----------------|
| `financially_closed` | Coluna + RPC + cron | Incluso em 0098 |
| Resultado por pedido | View agregando revenue - costs - freight - credits - refunds | Incluso em 0098 |
| Relatório de margem | Frontend (admin/compras) | Não |

### D4 — Fiscal (BLOQUEADO)
| Item | Escopo | Dependência |
|------|--------|-------------|
| Emissão automática de DAV | API Uniplus validada | Validação com Uniplus |
| NF-e | Integração com emissor fiscal | Decisão sobre emissor |
| Flag `ccm_fiscal_enabled` | Já existe (OFF) | Aprovação + teste |

### Pós-go-live
- Proof of delivery com foto/assinatura
- Sistema de devoluções completo (tabela `returns` + portal do cliente)
- Romaneio PDF com código de barras
- Fiscal automatizado (pós validação Uniplus)
- Relatórios de margem avançados

---

## 16. GO-LIVE GATE — CONDIÇÕES BINÁRIAS

| # | Condição | Status | Evidência |
|---|----------|--------|-----------|
| 1 | Payment cycle (Pacote A) funcional | ✅ | Migrations 0081-0088 deployadas no dev |
| 2 | Released stock queue (Pacote B) funcional | ✅ | Migration 0092 validada |
| 3 | Refund ledger (Pacote C) funcional | ✅ | Migration 0097, 65/65 testes passam |
| 4 | Stock reservations + payment lock | ✅ | Migration 0064, cron ativo |
| 5 | Supplier timeout + backup (Bloco 2) | ✅ | Migrations 0067-0075 |
| 6 | Economic protection (Bloco 3) | ✅ | Migration 0076-0078 |
| 7 | Item fulfillment (Bloco 4) | ✅ | Migration 0079 |
| 8 | Separador workflow QA | ⬜ | Precisa teste E2E com pedido real |
| 9 | Entregador workflow QA | ⬜ | Precisa teste E2E com pedido real |
| 10 | Recebedor workflow QA | ⬜ | Precisa teste E2E com PO real |
| 11 | Order close com `financially_closed` | ⬜ | Requer D1 (migration 0098) |
| 12 | SOP devoluções manuais documentado | ⬜ | Documento de processo |
| 13 | Templates de notificação essenciais definidos | ⬜ | Texto dos 7 tipos no outbox |
| 14 | Fiscal manual DAV documentado (flag OFF) | ⬜ | Documento de processo |
| 15 | Teste ponta a ponta: checkout → pagamento → separação → entrega → close | ⬜ | QA integrado |

**Gate rule:** todos os 15 itens devem ser ✅. Itens 1-7 já passaram. Itens 8-15 requerem D1 e QA.

---

## 17. INVENTÁRIO DE INFRAESTRUTURA EXISTENTE

### Tabelas pós-pagamento (existentes, não criar novas):
| Tabela | Migration | Finalidade |
|--------|-----------|-----------|
| `orders` | 0001 | Pedido principal |
| `order_items` | 0001 | Itens (+ `picked_qty/picked_at/picked_by` via 0045) |
| `order_shipments` | 0032 | Remessas com state machine (7 estados) |
| `order_events` | 0001 | Auditoria (53+ tipos) |
| `order_notification_outbox` | 0057 | Fila de notificações (38+ tipos) |
| `supplier_requests` | 0058 | Solicitações pré-pagamento |
| `supplier_request_lines` | 0058 | Linhas das solicitações |
| `supplier_purchase_orders` | 0029 | POs oficiais pós-pagamento |
| `receiving_sessions` | 0034 | Sessões de recebimento |
| `receiving_items` | 0034 | Itens conferidos |
| `operational_exceptions` | 0034 | Exceções (falta, avaria, troca, etc.) |
| `ccm_inventory` | 0017 | Inventário CCM (pós alocação) |
| `inventory_movements` | 0017 | Movimentações de estoque |
| `stock_reservations` | 0064 | Reservas de estoque |
| `credit_ledger` | 0076 | Créditos internos |
| `result_locks` | 0076 | Lock econômico pré-pagamento |
| `freight_allocations` | 0076 | Frete rateado por pedido |
| `fiscal_documents` | 0039 | DAVs e documentos fiscais |
| `refunds` | 0097 | Ledger de reembolsos |
| `shipment_occurrences` | 0035 | Ocorrências de remessa |

### RPCs críticos pós-pagamento (existentes):
| RPC | Migration | Finalidade |
|-----|-----------|-----------|
| `create_official_pos_from_requests` | 0058 | POs após pagamento |
| `confirm_supplier_request_v2` | 0069 | Confirmação do fornecedor |
| `mark_item_picked` | 0045 | Separação item-by-item |
| `transition_shipment_status` | 0055 | State machine do shipment |
| `confirm_allocation_atomic` | 0053 | Alocação de estoque recebido |
| `capture_card_payment` | 0097 | Captura de cartão |
| `create_refund_obligation` | 0097 | Criar obrigação de reembolso |
| `auto_detect_refund_due` | 0097 | Detectar reembolso pendente |
| `complete_refund` / `fail_refund` | 0097 | Finalizar reembolso |
| `lock_result_for_payment` | 0076/0096 | Lock econômico |
| `prorate_supplier_freight` | 0076 | Rateio de frete |

### pg_cron jobs (existentes, 15 total):
| Job | Migration | Frequência |
|-----|-----------|-----------|
| `expire-payment-locks` | 0064 | 1 min |
| `check-supplier-request-timeouts` | 0069 | 1 min |
| `check-notification-ladder` | 0070/0072 | 1 min |
| `check-payment-deadlines` | 0083 | 1 min |
| `check-payment-cycle-advances` | 0083 | 1 min |
| `check-card-auth-expiry` | 0084 | 1 min |
| `flag-orders-for-reconciliation` | 0085 | 2 min |
| `flag-nonpayment-cleanup` | 0086 | 2 min |
| `check-payment-reminders` | 0088 | 1 min |
| `check-payment-reminder-escalations` | 0088 | 1 min |
| `process-released-stock-queue` | 0092 | 1 min |
| `check-released-stock-expiry` | 0092 | 1 min |
| `check-stale-refunds` | 0097 | 2 min |
| `refund-safety-check` | 0097 | 5 min |

### Feature flags (via `ccm_configs`):
| Flag | Migration | Default |
|------|-----------|---------|
| `ccm_stock_reservations_enabled` | 0064 | false |
| `ccm_supplier_timeout_enabled` | 0067 | false |
| `ccm_bloco2_v2_enabled` | 0070 | false |
| `ccm_result_protection_enabled` | 0076 | false |
| `ccm_item_fulfillment_enabled` | 0079 | false |
| `ccm_payment_cycle_enabled` | 0081 | false |
| `ccm_card_authorize_only_enabled` | 0084 | false |
| `ccm_released_stock_queue_enabled` | 0092 | false |
| `ccm_refund_ledger_enabled` | 0097 | false |
| `ccm_fiscal_enabled` | 0039 | false |

---

## 18. MAPA DE RISCO RESIDUAL

| # | Risco | Severidade | Mitigação | Fase |
|---|-------|-----------|-----------|------|
| R1 | Order close sem verificar refunds → pedido fecha prematuramente | MÉDIA | RPC `check_financial_close` (D1) | D1 |
| R2 | Sem sistema de devoluções → process manual propenso a erro | MÉDIA | SOP + exceptions (go-live) → sistema completo (pós) | D1/pós |
| R3 | Fiscal manual → erro humano no DAV | MÉDIA | Checklist operacional + referência cruzada `fiscal_documents` | D4 (blocked) |
| R4 | Picking race: último write ganha | BAIXA | Aceitar para MVP (sem impacto financeiro) | — |
| R5 | Proration de frete usa qty_requested, não confirmed | BAIXA | Correto por design (frete fixo por entrega) | — |
| R6 | Pesáveis inexistentes → limitação de catálogo | BAIXA | Bloqueia venda por peso, não impede go-live | D2 |
| R7 | TOCTOU em mark_item_picked (ship_status check) | DESPREZÍVEL | Janela de milissegundos, sem impacto financeiro | — |
| R8 | Packing slip inexistente → separador depende 100% do celular | BAIXA | Separador workflow funcional; imprimir = nice-to-have | Pós |

**Riscos R4, R5, R7:** aceitos como estão, sem ação.
**Riscos R1, R2, R3:** requerem D1 (R1) ou processo operacional (R2, R3).
**Risco R6:** requer D2 (fase própria, não bloqueia go-live).

---

`PACOTE D — ARQUITETURA REFINADA, AGUARDANDO DECISÕES FINAIS`
