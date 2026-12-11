# Auditoria Bloco 1 V2 — Estoque CCM + Reserva + Trava de Pagamento

Data: 2026-11-25

---

## 1. COMO FUNCIONA O ESTOQUE HOJE

### Dois sistemas desconectados

| Sistema | Tabela | O que rastreia | Quem altera |
|---|---|---|---|
| **Estoque catálogo** | `products.stock` (int, nullable) | Qty vendível no site. Decrementado no checkout. | `create_order_atomic`, `release_order_stock`, admin/import |
| **Estoque CCM** | `ccm_inventory.quantity` (int ≥0) | Qty física no CD da CCM. Entra por recebimento. | `confirm_receiving_and_allocate`, `consume_leftover`, `record_inventory_movement` |

**NÃO existe ponte entre os dois.** `products.stock` é do fornecedor (importação de catálogo); `ccm_inventory` é da CCM (sobras e recebimentos). Nenhum fluxo atual consulta `ccm_inventory` durante checkout ou pagamento.

### products.stock — Comportamento atual

- **Na criação do pedido** (`create_order_atomic` em `0003`/`0032`): Bloqueia `products` rows `FOR UPDATE` em ordem de ID, decrementa `stock` atomicamente. Se `stock < qty` → exception `insufficient_stock`.
- **Flag `orders.stock_reserved`**: Controla idempotência da liberação. `true` na criação, `false` no cancel.
- **Cancel** (`cancel_order_full` em `0052`): Se `stock_reserved=true`, devolve `COALESCE(qty_confirmed, qty)` a `products.stock`.
- **Reopen** (`reserve_order_stock`): Re-decrementa atomicamente.

### ccm_inventory — Comportamento atual

- **Entrada**: `confirm_receiving_and_allocate` (recebimento confirmado → adiciona a `ccm_inventory`).
- **Saída**: `consume_leftover` (manual admin, usa `FOR UPDATE`), alocação pós-recebimento.
- **Sem reserva, sem trava, sem `expires_at`**.
- **Sem link para `products.stock`** — são contadores independentes.

### Vitrine — Como stock é exibido

- `products.stock_status` (enum: `in_stock | supplier | out`) — estático, setado por admin/import.
- `delivery-promise.ts:computeItemEstimate()` usa `stockStatus === "in_stock"` para decidir se disponível hoje.
- **A quantidade real de `ccm_inventory` NUNCA é exposta ao frontend.**

### Conclusão

O sistema hoje não sabe se um produto tem estoque CCM. `products.stock` é estoque do catálogo do fornecedor. Para o Bloco 1, precisamos:
1. Consultar `ccm_inventory.quantity` durante checkout
2. Separar itens em "origem estoque" vs "origem fornecedor"
3. Criar reserva e trava sobre `ccm_inventory`, não sobre `products.stock`

---

## 2. ONDE INSERIR RESERVA

### Fluxo atual de criação de pedido

```
Frontend (checkout) → POST /api/pedidos → backend/lib/pedido.mjs:criarPedido()
  1. montarItens() — valida produtos, lê products.stock, calcula preços
  2. calcularTotais() — descontos, frete
  3. statusIniciais() → { order_status: "aguardando-confirmacao", payment_status: "pendente" }
  4. db().rpc("create_order_atomic") → decrementa products.stock, insere order + items + shipments
  5. create_supplier_requests_for_order() — agrupa por supplier_id, cria supplier_requests
  6. Guest token + address save
```

### Ponto de inserção da RESERVA

**Dentro de `create_order_atomic`**, APÓS inserir os `order_items`, ANTES de retornar:

1. Para cada item com `ccm_inventory.quantity > 0` para aquele `master_product_id`:
   - Inserir em `stock_reservations(type='reservation', order_id, order_item_id, master_product_id, qty)`
2. Itens sem estoque CCM: seguem o fluxo atual (supplier_request)

**Alternativa (preferida)**: Manter `create_order_atomic` inalterado para itens de fornecedor. Adicionar um SEGUNDO passo pós-atomic, similar ao `create_supplier_requests_for_order`, que insere as reservas CCM. Isso minimiza risco de regressão no WJ8848.

### Mudança no `montarItens()`

Precisa consultar `ccm_inventory.quantity` junto com `products`. Se existe estoque CCM:
- Marcar o item com `source: "ccm_stock"` 
- Não incluir em `supplierIds` (para que não gere supplier_request)

### Mudança no `statusIniciais()`

Se TODOS os itens são `source: "ccm_stock"` → `order_status: "aguardando-pagamento"` (pula confirmação de fornecedor).
Se NENHUM item é estoque CCM → `order_status: "aguardando-confirmacao"` (fluxo atual).
Se MISTO → `order_status: "aguardando-confirmacao"` (itens CCM já nascem confirmados, itens de fornecedor seguem o gate).

---

## 3. ONDE INSERIR TRAVA

### Fluxo atual de pagamento

```
Frontend (pix-panel / card-panel) → POST /api/pagamentos/pix (ou /cartao)
  → backend/lib/pagamentos.mjs:criarPix() / cobrarCartao()
    1. carregarPedido(orderId)
    2. guardaPedidoPagavel() — verifica order_status === "aguardando-pagamento"
    3. verificarPricingVersion()
    4. adquirirLockPagamento() — payment-lock.mjs (serialização de gateway, NÃO estoque)
    5. gateway.criarCobrancaPix() / gateway.criarPagamentoCartao()
    6. confirmarPedidoPago() — se aprovado imediatamente (cartão)
```

### Ponto de inserção da TRAVA

**ENTRE os passos 3 e 4** — após `guardaPedidoPagavel()` e `verificarPricingVersion()`, ANTES de `adquirirLockPagamento()`:

```
// NOVO: travar estoque CCM
const lockResult = await travarEstoqueCCM(orderId);
if (lockResult.ajuste) {
  // Recalcular: parte do estoque, parte do fornecedor
  // Retornar ao frontend para mostrar ajuste ANTES de gerar Pix
  return { ok: false, ajuste: lockResult.ajuste };
}
// Continua com adquirirLockPagamento...
```

Isto garante:
- O Pix NÃO é gerado se não há estoque suficiente
- O cliente vê o ajuste ANTES de pagar
- A trava é atômica (RPC com `FOR UPDATE`)

### Baixa definitiva

Em `confirmarPedidoPago()` (linha 90-122), APÓS o `UPDATE orders SET payment_status = 'pago'`:
- Converter travas em baixas (`UPDATE stock_reservations SET type = 'sold'`)
- Registrar `inventory_movement(type='sale_from_stock')`
- Decrementar `ccm_inventory.quantity`

### Webhook duplicado

`confirmarPedidoPago()` já é idempotente: `UPDATE ... WHERE ... neq("payment_status", "pago")`. A baixa de estoque ficará dentro da mesma condição — se `jaEstavaPago`, nenhuma baixa adicional.

---

## 4. SCHEMA MÍNIMO NECESSÁRIO

### Nova tabela: `stock_reservations`

```sql
CREATE TABLE public.stock_reservations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id        uuid NOT NULL REFERENCES orders(id),
  order_item_id   uuid NOT NULL REFERENCES order_items(id),
  master_product_id uuid NOT NULL REFERENCES master_products(id),
  qty             int NOT NULL CHECK (qty > 0),
  type            text NOT NULL CHECK (type IN ('reservation', 'payment_lock', 'sold', 'released')),
  expires_at      timestamptz,                -- NULL para reservation e sold; set para payment_lock
  locked_at       timestamptz,                -- quando a trava de pagamento foi criada
  sold_at         timestamptz,                -- quando a baixa definitiva ocorreu
  released_at     timestamptz,                -- quando foi liberada (expiração ou cancelamento)
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT unique_active_reservation
    UNIQUE (order_item_id, type)
    -- Garante: um item tem no máximo uma reservation, uma lock, etc.
);

CREATE INDEX idx_stock_res_order ON stock_reservations(order_id);
CREATE INDEX idx_stock_res_product ON stock_reservations(master_product_id);
CREATE INDEX idx_stock_res_expires ON stock_reservations(expires_at)
  WHERE type = 'payment_lock' AND expires_at IS NOT NULL;
```

### Ciclo de vida de um registro

```
reservation ──(abrir pagamento)──→ payment_lock (expires_at = now + 15min)
                                       │
                              ┌────────┴────────┐
                       pagamento OK        expirou/cancelou
                              │                  │
                           sold             released
```

### Nova coluna em order_items

```sql
ALTER TABLE order_items ADD COLUMN source text CHECK (source IN ('supplier', 'ccm_stock'));
-- default NULL para retrocompatibilidade; NULL = supplier (fluxo antigo)
```

### Config em ccm_configs

```sql
INSERT INTO ccm_configs (key, scope, value)
VALUES ('payment_lock_ttl_minutes', 'global', '15'::jsonb)
ON CONFLICT (key, scope, COALESCE(scope_ref, '')) DO NOTHING;
```

---

## 5. RPCs/FUNCTIONS NECESSÁRIAS

### RPC 1: `reserve_ccm_stock(p_order_id, p_items)`

**Quando**: Chamada logo após `create_order_atomic`, dentro de `criarPedido()`.

**O que faz**:
1. Para cada item em p_items (os que têm `master_product_id` com estoque CCM):
   - `SELECT quantity FROM ccm_inventory WHERE master_product_id = X FOR UPDATE`
   - Calcula `available = quantity` (reservas NÃO reduzem disponibilidade — spec A2)
   - Insere `stock_reservations(type='reservation', qty=min(pedido, available))`
2. Retorna `{reservations: [{order_item_id, qty_ccm, qty_supplier}]}`

**Nota**: Reserva NÃO decrementa `ccm_inventory.quantity`. Apenas registra a intenção.

### RPC 2: `lock_ccm_stock_for_payment(p_order_id)`

**Quando**: Chamada em `criarPix()` e `cobrarCartao()`, ANTES de `adquirirLockPagamento()`.

**O que faz** (ATÔMICA, uma única transação):
1. Lê TTL de `ccm_configs('payment_lock_ttl_minutes')` → padrão 15
2. Limpa travas expiradas (`UPDATE stock_reservations SET type='released' WHERE type='payment_lock' AND expires_at < now()`)
3. Para cada reservation do pedido:
   - `SELECT quantity FROM ccm_inventory WHERE master_product_id = X FOR UPDATE` (em ordem de ID!)
   - `disponivel = quantity - pagos - travados_ativos` (mesma fórmula A3: `físico - pagos - travados`)
   - `can_lock = MIN(reservation.qty, disponivel)`
   - Se `can_lock < reservation.qty` → `shortage = reservation.qty - can_lock`
   - `UPDATE stock_reservations SET type='payment_lock', qty=can_lock, expires_at=now()+TTL WHERE id=...`
4. Retorna `{locked: [{item_id, qty_locked, qty_shortage}], total_shortage}`

Se `total_shortage > 0`, o backend informa o frontend do ajuste antes de gerar Pix.

### RPC 3: `confirm_ccm_stock_sale(p_order_id)`

**Quando**: Chamada dentro de `confirmarPedidoPago()`, após marcar `payment_status = 'pago'`.

**O que faz** (ATÔMICA):
1. `SELECT ... FROM stock_reservations WHERE order_id = p_order_id AND type = 'payment_lock' FOR UPDATE`
2. Se nenhum registro: retorna (idempotência — já vendido ou sem estoque CCM)
3. Para cada lock não expirado:
   - `UPDATE ccm_inventory SET quantity = quantity - lock.qty WHERE master_product_id = X`
   - `INSERT INTO inventory_movements(type='sale_from_stock', quantity=-lock.qty, source_order_id=p_order_id)`
   - `UPDATE stock_reservations SET type='sold', sold_at=now()`
4. Se lock expirado: `RAISE EXCEPTION 'payment_lock_expired'`

### RPC 4: `release_ccm_stock(p_order_id)`

**Quando**: Chamada dentro de `cancel_order_full()` e `customer_cancel_order()`.

**O que faz**:
1. `UPDATE stock_reservations SET type='released', released_at=now() WHERE order_id = p_order_id AND type IN ('reservation', 'payment_lock')`
2. Se algum era `payment_lock`: as unidades voltam automaticamente (já que `disponivel` calcula `quantity - pagos - travados_ativos`)

### RPC 5: `expire_payment_locks()`

**Quando**: Chamada periodicamente OU lazily (ver seção 6).

**O que faz**:
1. `UPDATE stock_reservations SET type='released', released_at=now() WHERE type='payment_lock' AND expires_at < now()`
2. Retorna contagem de registros liberados

### View auxiliar: `ccm_stock_available`

```sql
CREATE VIEW ccm_stock_available AS
SELECT
  ci.master_product_id,
  ci.quantity AS fisico,
  COALESCE(SUM(sr.qty) FILTER (WHERE sr.type = 'sold'), 0) AS pagos,
  COALESCE(SUM(sr.qty) FILTER (WHERE sr.type = 'payment_lock' AND sr.expires_at > now()), 0) AS travados,
  ci.quantity
    - COALESCE(SUM(sr.qty) FILTER (WHERE sr.type = 'sold'), 0)
    - COALESCE(SUM(sr.qty) FILTER (WHERE sr.type = 'payment_lock' AND sr.expires_at > now()), 0)
    AS disponivel
FROM ccm_inventory ci
LEFT JOIN stock_reservations sr ON sr.master_product_id = ci.master_product_id
  AND sr.type IN ('sold', 'payment_lock')
GROUP BY ci.id, ci.master_product_id, ci.quantity;
```

**Fórmula**: `disponível = físico − pagos − travados_ativos` (exatamente como no spec A3).

---

## 6. ESTRATÉGIA DE EXPIRAÇÃO

### Situação atual

**NÃO existe cron, pg_cron, ou scheduler automático.** O sistema depende de:
- Polling externo (multigiro-wpp para outbox)
- Admin manual (`cleanupOrders` chamado sob demanda)
- Orchestrator lease (single-shot, não periódico)

### Opções avaliadas

| Opção | Prós | Contras |
|---|---|---|
| **A. pg_cron (Supabase)** | Nativo, roda no banco | Precisa habilitar extensão no dashboard Supabase |
| **B. Backend cron (setInterval)** | Simples, sem dependência externa | Morre com o backend; não escala; duplica em múltiplas instâncias |
| **C. Expiração lazy** | Zero infra nova; funciona por construção | Lock fica "vivo" até alguém consultar; vitrine mostra qty errada por até 15min após expiração |
| **D. Lazy + backend heartbeat** | Melhor dos dois mundos | Mínima complexidade adicional |

### Recomendação: **D. Lazy + backend heartbeat**

1. **Lazy (primário)**: Toda query que calcula `disponível` usa `WHERE expires_at > now()` — locks expirados são ignorados automaticamente. A view `ccm_stock_available` já faz isso.

2. **`lock_ccm_stock_for_payment`** limpa expirados no início (`UPDATE ... SET type='released' WHERE expires_at < now()`) — garante consistência antes de travar.

3. **Backend heartbeat (secundário)**: Um `setInterval` simples no backend Express que chama `expire_payment_locks()` a cada 60 segundos. Serve apenas para:
   - Manter os dados limpos (tipo='released' em vez de payment_lock com expires_at passado)
   - Permitir queries simples sem `WHERE expires_at > now()`
   - Não é crítico: se falhar, o lazy resolve

4. **Nenhum Pix fica sem travar**: A trava é verificada/liberada em CADA tentativa de pagamento. Não depende de tela aberta.

---

## 7. IMPACTO NO FLUXO ATUAL

### Funções que precisam de mudança

| Função | Arquivo | Mudança |
|---|---|---|
| `montarItens()` | `backend/lib/pedido.mjs:93` | Consultar `ccm_inventory.quantity` via join. Marcar `source: "ccm_stock"` em itens com estoque. |
| `criarPedido()` | `backend/lib/pedido.mjs:230` | APÓS `create_order_atomic`: chamar `reserve_ccm_stock()` para itens CCM. Ajustar `supplierIds` para excluir itens de estoque. |
| `statusIniciais()` | `backend/lib/pedido.mjs:224` | Se todos itens são CCM stock → `aguardando-pagamento`. Se misto → `aguardando-confirmacao` (itens CCM nascem confirmados). |
| `criarPix()` | `backend/lib/pagamentos.mjs:139` | ANTES de `adquirirLockPagamento`: chamar `lock_ccm_stock_for_payment()`. Se ajuste necessário, retornar ao frontend. |
| `cobrarCartao()` | `backend/lib/pagamentos.mjs:233` | Mesmo que criarPix. |
| `confirmarPedidoPago()` | `backend/lib/pagamentos.mjs:90` | APÓS marcar pago: chamar `confirm_ccm_stock_sale()`. |
| `cancel_order_full()` | `0052:33` | Adicionar chamada a `release_ccm_stock()`. |
| `customer_cancel_order()` | `0052:114` | Adicionar chamada a `release_ccm_stock()`. |
| `create_supplier_requests_for_order()` | `0058:227` | Sem mudança direta — itens com `source='ccm_stock'` já não terão `supplier_id`, então não entram no payload. |
| `create_order_atomic()` | `0003`/`0032` | Sem mudança para itens de fornecedor. Para itens CCM: **NÃO decrementar `products.stock`** (eles não têm). A reserva é em `stock_reservations`, não em `products.stock`. |

### O que NÃO muda

| Componente | Por quê |
|---|---|
| `check_order_request_gate()` | Itens CCM não geram supplier_request. Gate continua checando só supplier_requests. |
| `create_official_pos_from_requests()` | Só cria POs de supplier_requests. Itens CCM não participam. |
| `confirm_receiving_and_allocate()` | Continua adicionando stock ao `ccm_inventory`. Não conflita com reservas. |
| `release_order_stock()` / `reserve_order_stock()` | Continuam operando em `products.stock` para itens de fornecedor. |
| Delivery promise / shipping estimate | `computeItemEstimate()` já usa `stockStatus`. Itens CCM terão `stockStatus: "in_stock"`. |
| Allocation module | Opera sobre recebimentos, não sobre vendas. |

---

## 8. RISCOS DE REGRESSÃO

### Risco ALTO: WJ8848

O pedido WJ8848 é 100% fornecedor (nenhum produto com estoque CCM). **Deve continuar exatamente como hoje.**

**Mitigação**: O Bloco 1 só age quando `ccm_inventory.quantity > 0` para um `master_product_id`. Se o produto não tem estoque CCM, o fluxo é idêntico ao atual. Guard explícito:

```
if (!hasAnyCcmStock(itens)) {
  // fluxo V1 inalterado: create_order_atomic com stock decrement, supplier_requests, etc.
}
```

### Risco MÉDIO: Duplo decremento

Se um produto tem TANTO `products.stock` (do fornecedor) QUANTO `ccm_inventory.quantity`, qual vale?

**Decisão**: Se `ccm_inventory.quantity > 0` → origem é CCM stock. `products.stock` NÃO é decrementado para esse item. São mutuamente exclusivos por item de pedido.

### Risco MÉDIO: `qty_confirmed` em cancelamento

`cancel_order_full` usa `COALESCE(oi.qty_confirmed, oi.qty)` para devolver stock. Para itens CCM (que nascem confirmados), `qty_confirmed` pode estar NULL. Precisa garantir que a devolução de estoque CCM usa `qty` (via `release_ccm_stock`), não a lógica de `products.stock`.

### Risco BAIXO: Expiração de trava sem tela

Se o backend cai e ninguém chama `expire_payment_locks()`, os locks expirados continuam com `type='payment_lock'` no banco. Mas a view `ccm_stock_available` usa `WHERE expires_at > now()`, então locks expirados são automaticamente ignorados no cálculo de disponibilidade. **Self-healing por design.**

### Risco BAIXO: Race no split parcial

Cenário: pedido com 6 unidades, 4 de estoque CCM, 2 de fornecedor. Se entre a criação do pedido e a trava de pagamento o estoque CCM cair de 4 para 2 (outro pagou):
- `lock_ccm_stock_for_payment` retorna `{qty_locked: 2, qty_shortage: 2}`
- As 2 de shortage precisam virar supplier_request retroativamente
- **Complexidade adicional**: criar supplier_request depois do checkout não é trivial

**Mitigação**: Na trava, se `shortage > 0`, retornar ao frontend com ajuste. Frontend mostra: "2 un. retire hoje · 4 un. a partir de [data]". NÃO criar supplier_request retroativamente no Bloco 1 — apenas informar o ajuste e deixar o operacional resolver manualmente ou via fluxo futuro.

---

## 9. TESTES NECESSÁRIOS

### Do zip (obrigatórios — referência em `parte2.test.mjs`)

| # | Teste | Referência |
|---|---|---|
| 1 | 200 pedidos disputando 50 un. → exatamente 50 travadas/vendidas | `parte2.test.mjs:37-42` |
| 2 | Trava expira → estoque volta | `parte2.test.mjs:27-32` |
| 3 | Pagamento aprovado → baixa uma única vez | `parte2.test.mjs:19-26` |
| 4 | Webhook duplicado → nenhuma baixa duplicada | PDF1 seção 8 |
| 5 | Duas sessões tentando travar mesma unidade | `parte2.test.mjs:19-26` (A e B abrindo pagamento) |
| 6 | Reserva normal NÃO reduz disponibilidade | `parte2.test.mjs:33-36` |
| 7 | Trava reduz disponibilidade | `parte2.test.mjs:33-36` |
| 8 | Cancelamento libera reserva e trava | PDF2 A2 |
| 9 | Parcial estoque + fornecedor | `parte2.test.mjs:7-11` |
| 10 | Pedido só com estoque CCM vai direto para pagamento | PDF2 A1 |

### Adicionais (derivados da auditoria)

| # | Teste |
|---|---|
| 11 | Pedido 100% fornecedor (WJ8848) continua exatamente como hoje |
| 12 | Config `payment_lock_ttl_minutes` é respeitada (não hardcoded) |
| 13 | Lock expirado é ignorado no cálculo de disponibilidade (lazy) |
| 14 | Itens CCM stock NÃO geram supplier_request |
| 15 | Itens CCM stock nascem confirmados no pedido misto |
| 16 | Baixa definitiva decrementa `ccm_inventory.quantity` e registra `inventory_movement` |
| 17 | Cancel de pedido com trava ativa libera as unidades |
| 18 | Cancel de pedido já pago NÃO libera estoque (precisa estorno primeiro) |
| 19 | Re-trava após expiração: cliente reabre pagamento, trava novamente se disponível |
| 20 | `confirm_ccm_stock_sale` é idempotente (segunda chamada = no-op) |

### Implementação como node:test

Funções puras para testes 1-10 (portar `regras2.mjs`). Testes 11-20 testam RPCs mockadas e integração de fluxo.

---

## 10. PLANO DE IMPLEMENTAÇÃO EM ETAPAS

### Pré-requisito: feature flag

Inserir em `ccm_configs`:
```sql
INSERT INTO ccm_configs (key, scope, value)
VALUES ('ccm_stock_enabled', 'global', 'false'::jsonb);
```

Toda lógica nova verifica este flag. Se `false` → fluxo V1 inalterado. Permite rollback instantâneo.

---

### Etapa 1: Migration + Schema (SQL)

**Arquivos**: `supabase/migrations/0060_ccm_stock_reservations.sql`

- Criar tabela `stock_reservations`
- Adicionar `order_items.source` (text, nullable)
- Inserir configs: `payment_lock_ttl_minutes` (15), `ccm_stock_enabled` (false)
- Criar RPCs: `reserve_ccm_stock`, `lock_ccm_stock_for_payment`, `confirm_ccm_stock_sale`, `release_ccm_stock`, `expire_payment_locks`
- Criar view `ccm_stock_available`
- Criar RLS policies
- Aplicar no Supabase DEV

**Validação**: Migration aplica sem erro. `typecheck` e `build` passam (nenhuma mudança TS).

---

### Etapa 2: Pure functions + Testes (TS)

**Arquivos**: `src/lib/ccm-stock.ts`, `ccm-etapa1/test/ccm-stock.test.ts`

- Portar `regras2.mjs` para TypeScript puro: `novoEstoque`, `disponivelSite`, `reservar`, `abrirPagamentoV2`, `pagarV2`, `limparTravas`
- Implementar os 10 testes obrigatórios como node:test
- Implementar os 10 testes adicionais

**Validação**: `npm test` passa com 20+ novos testes. `typecheck` passa.

---

### Etapa 3: Backend — Reserva no checkout (pedido.mjs)

**Arquivos**: `backend/lib/pedido.mjs`

- `montarItens()`: Consultar `ccm_inventory` via join. Marcar `source: "ccm_stock"`.
- `criarPedido()`: Se flag ativo e itens CCM:
  - Excluir itens CCM de `supplierIds`
  - Após `create_order_atomic`, chamar `reserve_ccm_stock()`
  - Se todos itens são CCM → `order_status: "aguardando-pagamento"`
- Guard: `if (!ccmStockEnabled) → fluxo V1 inalterado`

**Validação**: `npm test`, `typecheck`, `build`. Teste manual com flag OFF: WJ8848 continua igual.

---

### Etapa 4: Backend — Trava no pagamento (pagamentos.mjs)

**Arquivos**: `backend/lib/pagamentos.mjs`

- `criarPix()`: Antes de lock, chamar `lock_ccm_stock_for_payment()`. Se shortage → retornar ajuste.
- `cobrarCartao()`: Mesmo.
- `confirmarPedidoPago()`: Após marcar pago, chamar `confirm_ccm_stock_sale()`.
- Nova rota: `GET /api/stock/available/:masterProductId` (para frontend calcular ajuste)

**Validação**: `npm test`, `typecheck`, `build`.

---

### Etapa 5: Backend — Cancel + Expiração

**Arquivos**: Migration (adicionar `release_ccm_stock` em cancel RPCs), `backend/lib/pedido.mjs` (heartbeat)

- Estender `cancel_order_full` e `customer_cancel_order` para chamar `release_ccm_stock()`
- Adicionar `setInterval` no backend para `expire_payment_locks()` a cada 60s
- Testar expiração: travar, esperar 15min, verificar liberação

**Validação**: `npm test`, testes de expiração.

---

### Etapa 6: Frontend — Ajuste de disponibilidade

**Arquivos**: Componentes de checkout/pagamento

- Antes de gerar Pix: chamar `/api/stock/lock` que tenta travar
- Se ajuste necessário: mostrar tela "Ajustamos seu pedido: X un. retire hoje · Y un. a partir de [data]" com botão [Continuar]
- Após aceitar: gerar Pix com quantidades ajustadas
- Atualizar vitrine (`disponivelSite`) se necessário

**Validação**: `typecheck`, `build`, teste visual.

---

### Etapa 7: Validação E2E + Ligar flag

- Ligar `ccm_stock_enabled = true` no DEV
- Criar produto de teste com `ccm_inventory.quantity = 10`
- Testar fluxo completo: pedido → reserva → pagamento → trava → Pix → webhook → baixa
- Testar fluxo WJ8848 (100% fornecedor): confirmar que nada mudou
- Testar concorrência: 2 abas, mesmo produto
- Testar expiração: travar, não pagar, esperar 15min
- Rodar suíte completa: `npm test` + `npx vitest run`

**Validação**: Todos os testes passam. Build OK. Browser E2E OK.

---

## Resumo de decisões

| Decisão | Valor |
|---|---|
| Trava padrão | 15 min (configurável via `ccm_configs`) |
| Momento da trava | Ao abrir pagamento (gerar Pix / iniciar cartão) |
| Momento da reserva | Ao criar pedido |
| Fórmula de disponibilidade | `físico − pagos − travados_ativos` |
| Reserva reduz disponibilidade? | **NÃO** |
| Trava reduz disponibilidade? | **SIM** |
| Expiração | Lazy (view/query) + heartbeat backend 60s |
| Feature flag | `ccm_stock_enabled` em `ccm_configs` (OFF por padrão) |
| Tabela de controle | `stock_reservations` (auditável, com ciclo de vida) |
| Concorrência | `SELECT ... FOR UPDATE` em `ccm_inventory`, ordenado por ID |
| Idempotência | `confirm_ccm_stock_sale` → no-op se já `type='sold'` |
| WJ8848 | Zero impacto (guard no flag + sem estoque CCM = fluxo V1) |
