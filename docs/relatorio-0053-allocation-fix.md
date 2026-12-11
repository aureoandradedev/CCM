# Relatório Final — Migration 0053: Fix Receiving → Allocation Flow

**Data:** 2026-11-19
**Status:** Implementado + validado. NÃO commitado. NÃO pushed. NÃO deployado.

---

## 1. Migration criada

**`supabase/migrations/0053_fix_receiving_allocation_flow.sql`** — 371 linhas

Conteúdo:
- ALTER TABLE `inventory_movements`: adiciona `source_order_item_id` (FK → order_items) e `source_shipment_id` (FK → order_shipments)
- 2 índices parciais (WHERE ... IS NOT NULL)
- Backfill `products.master_product_id` via `winning_offer_id` → `supplier_offers` (relatório inline: 0 atualizados, 65 permanecem NULL — todos sem `winning_offer_id`)
- Backfill `order_items.master_product_id` via `products` (relatório inline: 0 atualizados — products todos NULL)
- RPC `confirm_allocation_atomic` reescrita completa (4 fases)
- REVOKE da função para `public` e `anon`

**Aplicada ao Supabase dev:** Sim (xzvgukvmodlrujnnkfbc)

---

## 2. Bugs corrigidos (4 cascading)

| # | Bug | Correção |
|---|-----|----------|
| 1 | `confirm_allocation_atomic` ignora `p_allocations` — todo estoque ia para inventário livre | RPC reescrita: Phase B itera `p_allocations`, valida cada item, deduz do estoque |
| 2 | `products.master_product_id` nunca populado (gap estrutural) | Backfill via `winning_offer_id` → `supplier_offers`. Resultado: 0 atualizados (todos sem offer) |
| 3 | Sem tracking por order_item nos `inventory_movements` | Novas colunas `source_order_item_id` + `source_shipment_id` |
| 4 | Sem transição de shipment após alocação | Phase C: verifica ALL allocations (todas sessões) → `aguardando_disponibilidade → preparando` |

---

## 3. Queries corrigidas (backend/lib/receiving.mjs)

**2 locais alterados:** `completeReceiving` (linhas ~170-196) e `getSessionAllocationPlan` (linhas ~275-300)

Correções idênticas em ambos:
- `quantity` → `qty` (coluna real de `order_items`)
- Removido `payment_confirmed_at` (não existe em `orders`)
- Adicionado `orders(created_at)` para prioridade de alocação
- Adicionado error check: `if (pendErr) throw new ReceivingError(500, ...)`
- Mapping inclui `orderItemId: p.id` e `createdAt` em vez de `paymentConfirmedAt`

---

## 4. Prioridade de alocação: `created_at` em vez de `paid_at`

- `allocation.ts`: `sortShipments` ordena por `promisedTo` → `createdAt`
- `allocation-review.tsx`: `computeAllocations` usa `createdAt` para sort
- Interfaces `PendingShipmentItem` e `ShipmentGroup`: `paymentConfirmedAt` → `createdAt`
- **Motivo:** `paid_at` não é condição obrigatória; `created_at` sempre existe

---

## 5. RPC: NÃO usa `GREATEST(0, ...)`

A subtração é condicional/guarded:
```sql
IF NOT FOUND OR v_current_stock < v_alloc.allocated_qty THEN
  RAISE EXCEPTION 'Estoque insuficiente para produto %: disponível=%, solicitado=%.'
    USING HINT = 'STOCK_CONFLICT';
END IF;
```
Se `current_quantity < allocatedQty` → erro → rollback de TODA a transação.

---

## 6. Remaining need considera prior allocations (parcial cross-session)

```sql
SELECT coalesce(sum(abs(im.quantity)), 0)
INTO v_prior_allocated
FROM inventory_movements im
WHERE im.source_order_item_id = v_alloc.order_item_id
  AND im.movement_type = 'sale_from_stock';

v_remaining_need := v_order_item.qty - v_prior_allocated;
```

**Ambiguidade auditada:** query retornou 0 duplicatas de `(order_id, master_product_id)` em `order_items`. Mesmo assim, `source_order_item_id` foi adicionado para precisão absoluta.

---

## 7. Shipment transition considera TODAS as alocações

Phase C itera shipments tocados pelo allocation corrente, mas verifica ALL order_items do shipment contra ALL `inventory_movements` (não só sessão corrente):

```sql
FOR v_oi IN (SELECT oi.id, oi.qty FROM order_items oi WHERE oi.shipment_id = v_shipment_id) LOOP
  SELECT coalesce(sum(abs(im.quantity)), 0) INTO v_oi_allocated
  FROM inventory_movements im
  WHERE im.source_order_item_id = v_oi.id AND im.movement_type = 'sale_from_stock';
  IF v_oi_allocated < v_oi.qty THEN v_all_fulfilled := false; EXIT; END IF;
END LOOP;
```

Transição: `aguardando_disponibilidade → preparando` somente quando ALL items fully allocated.

---

## 8. Invariantes enforced na RPC

| Invariante | Implementação |
|---|---|
| Session locked | `SELECT ... FOR UPDATE` na sessão |
| Session completed | `IF v_session.status != 'completed'` → RAISE |
| Idempotency | `IF allocation_confirmed_at IS NOT NULL` → RAISE |
| Allocation ≤ accepted stock | Sum por produto validado antes de processar |
| order_item exists | `SELECT INTO v_order_item ... IF NOT FOUND → RAISE` |
| master_product_id match | Comparação explícita → RAISE se mismatch |
| shipment_id match | Comparação explícita → RAISE se mismatch |
| remaining_need | `qty - SUM(prior allocations)` → over-allocation → RAISE |
| stock sufficiency | `ccm_inventory.quantity FOR UPDATE` → insuficiente → RAISE |
| Negative stock blocked | Erro explícito, NÃO `GREATEST(0, ...)` |

---

## 9. Concurrency guards

- `SELECT ... FOR UPDATE` na `receiving_sessions` (gate)
- `SELECT ... FOR UPDATE` em `ccm_inventory` (per-product, Phase B)
- Toda Phase B → D roda dentro de uma transação (PL/pgSQL block)
- Idempotency: `allocation_confirmed_at IS NOT NULL` → rejeita re-execução

---

## 10. QA rollback MINIMAL executado

| Ação | Resultado |
|---|---|
| `allocation_confirmed_at = NULL` | Reverted |
| `inventory_movements` deletados | 2 rows (receipt) deleted |
| `ccm_inventory` deletados | 2 rows deleted |
| `operational_exceptions` deletados | 0 rows (nenhum existia) |
| Session status | **Mantido** `completed` |
| PO status | **Mantido** `received` |
| Receiving items | **Mantidos** intactos |

---

## 11. QA data corrigido

| Item | Antes | Depois |
|---|---|---|
| `order_items...0101.master_product_id` | NULL | `dafd45b1-125a-4bb4-a521-f78dfa01b894` (Ventilador) |
| `order_items...0102.master_product_id` | NULL | `5d66ae7f-14a6-435f-a3aa-f412d4d34e0d` (Mangueira) |
| `order_shipments...0010.assigned_to` | NULL | `f541dd1e-6198-4df9-a382-d004e6058415` |
| `order_shipments...0010.status` | `aguardando_disponibilidade` | Mantido (inalterado) |

**Sessão pronta para confirmação manual no browser.**

---

## 12. Testes A–I

**Arquivo:** `src/lib/__tests__/allocation-flow.test.ts` — 17 testes, todos passando

| Test | Descrição | Status |
|---|---|---|
| A | Full allocation — exact match (2 sub-tests) | PASS |
| B | Surplus — stock exceeds demand (2 sub-tests) | PASS |
| C | Shortage — demand exceeds stock (2 sub-tests) | PASS |
| D | Partial across 2 sessions | PASS |
| E | Two orders competing — priority (3 sub-tests) | PASS |
| F | Error handling — empty/mismatch (2 sub-tests) | PASS |
| G | Idempotency — same inputs → same plan | PASS |
| H | Over-allocation guard | PASS |
| I | No shared state mutation / concurrency (3 sub-tests) | PASS |

---

## 13. Validação

| Check | Resultado |
|---|---|
| `npx vitest run` (allocation-flow) | 17/17 passed |
| `npm run typecheck` | 0 errors |
| `npm run build` | 106 static pages, 0 errors |

---

## 14. Arquivos alterados

| Arquivo | Tipo | Descrição |
|---|---|---|
| `supabase/migrations/0053_fix_receiving_allocation_flow.sql` | NOVO | Migration completa (schema + backfills + RPC) |
| `backend/lib/receiving.mjs` | EDIT | 2 queries corrigidas (qty, created_at, error handling) |
| `src/lib/allocation.ts` | EDIT | Interfaces + sorting por createdAt + orderItemId |
| `src/components/admin/allocation-review.tsx` | EDIT | Interfaces + computeAllocations com createdAt + orderItemId |
| `src/lib/__tests__/allocation-flow.test.ts` | NOVO | 17 testes (A-I) |
| `docs/relatorio-0053-allocation-fix.md` | NOVO | Este relatório |

**NÃO commitado. NÃO pushed. NÃO deployado.**

**NÃO confirmada a alocação QA — sessão pronta para confirmação manual no browser.**
