# Pacote C — Auditoria Final v3 (14 itens)

> **Data**: 2026-12-07  
> **Status**: AUDITORIA — NÃO implementar — NÃO executar db push  
> **Branch alvo**: `feature/pedro`  
> **Pré-requisitos fechados**: Pacote A ✅ Pacote B ✅

---

## 1. Fórmula Corrigida do Resultado Realizado

**Fonte única de receita líquida** (correção exigida — a v2 duplicava receita):

```
net_customer_revenue = amount_captured_or_paid − SUM(successful_refunds)
realized_result      = net_customer_revenue − supplier_cost − freight − payment_fee
```

Onde:
- `amount_captured_or_paid`:
  - **Pix**: `pix_amount_centavos` (imutável após pagamento confirmado)
  - **Cartão**: `card_captured_amount_centavos` ← NOVO campo (valor efetivamente capturado, pode ser menor que o autorizado)
- `SUM(successful_refunds)`: soma de `amount_centavos` da tabela `refunds` WHERE `status = 'completed'` AND `order_id = X`
- `supplier_cost`: `SUM(COALESCE(supplier_cost_centavos, unit_price_centavos) × COALESCE(qty_confirmed, qty))` dos `order_items` com `fulfillment_status` elegível (ver item 3)
- `freight`: `SUM(freight_allocated_centavos)` de `freight_allocations`
- `payment_fee`: `fee_centavos` do `payment_attempts` com `status = 'completed'` mais recente. Para cartão usa o valor **capturado** (não autorizado). Para Pix usa `pix_amount_centavos`. Fee = `ROUND(base × rate)`.

**NÃO entra no resultado realizado**: credit_discount (é interno/gordura, não custo), discount_centavos do pedido original (já está refletido no total_centavos pago pelo cliente).

**Momento do cálculo**: o resultado realizado NÃO é calculado em tempo real. Ele é derivável a qualquer momento dos campos persistidos. A `result_locks` guarda o **projetado** (snapshot pré-pagamento). O realizado é consulta sob demanda.

---

## 2. Exemplo Numérico Completo

### Cenário: Pedido com confirmação parcial + cartão + captura parcial + refund

**Pedido original**:
- Item A: 5 × R$20,00 = R$100,00
- Item B: 3 × R$10,00 = R$30,00  
- Subtotal: R$130,00 / Frete: R$15,00 / Desconto: R$0,00
- **Total (total_centavos)**: R$145,00

**Confirmação parcial (admin/fornecedor)**:
- Item A: `qty_confirmed = 4` → `line_centavos = 8000`
- Item B: `qty_confirmed = 0`, `fulfillment_status = 'removido'` → `line_centavos = 0`
- Novo total_centavos recalculado em 0048: `8000 + 0 + 1500 - 0 = 9500` (R$95,00)

**Result lock** (pré-pagamento, 0076 alterada pela 0096):
- revenue = 9500 (total_centavos atualizado)
- supplier_cost = `12,00 × 4` = 4800 (custo fornecedor item A)
- freight = 1500
- worst_case_fee = `ROUND(9500 × 0.00)` = 0 (rates são 0 inicialmente)
- projected_result = `9500 - 4800 - 1500 - 0 - 0(credit)` = **3200**
- fee_rate_snapshot = `{"pix": 0, "cartao_credito": 0, "cartao_debito": 0}`

**Pagamento via cartão**:
- Autorização: R$95,00 → `card_amount_centavos = 9500`
- Captura parcial (item A confirmado em 3 pelo fornecedor antes da captura): capturar R$75,00
  - `card_captured_amount_centavos = 7500`
  - `fee_centavos = ROUND(7500 × 0.00) = 0`
  - `fee_source = 'config'`, `fee_rate_snapshot = {"rate": 0, "method": "cartao_credito"}`

**final_customer_payable** (pós todas as confirmações):
- `SUM(line_centavos)` dos itens elegíveis = 6000 (item A: 3 × 2000)
- + freight = 1500 − discount = 0
- = **7500**

**Refund detection**:
- `amount_effectively_paid = card_captured_amount_centavos = 7500`
- `final_customer_payable = 7500`
- `completed_refunds = 0`
- `refund_due = 7500 - 7500 - 0 = 0` → nenhum refund necessário ✅

**Se captura fosse de R$95,00 (total autorizado)**:
- `amount_effectively_paid = 9500`
- `final_customer_payable = 7500`
- `refund_due = 9500 - 7500 - 0 = 2000` → refund de R$20,00 criado automaticamente

**Resultado realizado** (cenário captura parcial R$75):
```
net_customer_revenue = 7500 − 0 = 7500
realized_result = 7500 − (1200×3) − 1500 − 0 = 7500 − 3600 − 1500 − 0 = 2400
```

---

## 3. Definição Exata de `final_customer_payable`

### Fórmula

```sql
final_customer_payable = SUM(oi.line_centavos)  -- itens elegíveis
                       + o.freight_centavos
                       - o.discount_centavos
```

### Auditoria de `line_centavos` por estado

`line_centavos` É a fonte de verdade. Já é mantido por `confirm_order_partial` (0048):
- Confirmados: `line_centavos = qty_confirmed × unit_price_centavos` (0048:230)
- Removidos (`qty_confirmed = 0`): `line_centavos = 0` (0048:235)
- Não confirmados (`qty_confirmed IS NULL`): `line_centavos` = valor original (`qty × unit_price_centavos`)

### Quais `fulfillment_status` são elegíveis (incluídos na soma)

| `fulfillment_status` | `qty_confirmed` | `line_centavos` | Incluído? | Razão |
|---|---|---|---|---|
| `NULL` (não iniciado) | `NULL` | original | **SIM** | Item ainda pendente, cliente deve por ele |
| `NULL` (não iniciado) | `> 0` | confirmado | **SIM** | Confirmado, aguardando fornecedor |
| `NULL` (não iniciado) | `= 0` | 0 | SIM (vale 0) | Removido na confirmação parcial |
| `'aguardando_fornecedor'` | `> 0` | confirmado | **SIM** | Em trânsito do fornecedor |
| `'atendido'` | `> 0` | confirmado | **SIM** | Entregue, cobrado integralmente |
| `'complemento_pendente'` | `> 0` | confirmado | **SIM** | Parcial, mas qty_confirmed×preço já é o valor correto |
| `'removido'` | `= 0` | 0 | SIM (vale 0) | Removido, line_centavos já é 0 |

**Conclusão**: NÃO é necessário filtrar por `fulfillment_status`. Basta somar `line_centavos` de TODOS os itens do pedido, porque `line_centavos` já reflete o valor correto em cada cenário. Items removidos já têm `line_centavos = 0`.

### Implementação como função SQL

```sql
CREATE OR REPLACE FUNCTION compute_final_customer_payable(p_order_id uuid)
RETURNS int LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_items_total int;
  v_order record;
BEGIN
  SELECT freight_centavos, discount_centavos
    INTO v_order FROM orders WHERE id = p_order_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Order not found: %', p_order_id; END IF;

  SELECT COALESCE(SUM(line_centavos), 0) INTO v_items_total
    FROM order_items WHERE order_id = p_order_id;

  RETURN GREATEST(v_items_total
    + COALESCE(v_order.freight_centavos, 0)
    - COALESCE(v_order.discount_centavos, 0), 0);
END;
$$;
```

**Nota**: `GREATEST(..., 0)` impede valores negativos se desconto > total (impossível hoje, defesa).

---

## 4. Modelo de Captura Parcial (Cartão)

### Novo campo

```sql
ALTER TABLE orders ADD COLUMN card_captured_amount_centavos int;
```

- `card_amount_centavos` (existente) = valor **autorizado** (set por `confirm_card_authorized`, 0084:70)
- `card_captured_amount_centavos` (NOVO) = valor **efetivamente capturado**
- Podem diferir: auth R$100 → capture R$80

### Ciclo de vida

```
authorize(amount) → card_amount_centavos = amount
                    card_captured_amount_centavos = NULL
                    payment_status = 'autorizado'

capture(captured_amount) → card_captured_amount_centavos = captured_amount
                           payment_status = 'pago'

void()           → card_captured_amount_centavos permanece NULL
                   payment_status = 'cancelado'
```

### Alteração de `capture_card_payment` RPC

Assinatura atual (0084:111): `(p_order_id uuid, p_actor_id uuid)`  
Nova assinatura: `(p_order_id uuid, p_captured_amount int, p_actor_id uuid)`

```sql
DROP FUNCTION IF EXISTS capture_card_payment(uuid, uuid);

CREATE OR REPLACE FUNCTION capture_card_payment(
  p_order_id uuid,
  p_captured_amount int,
  p_actor_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_order record;
BEGIN
  SELECT * INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Order not found');
  END IF;
  IF v_order.payment_status <> 'autorizado' THEN
    RETURN jsonb_build_object('ok', false, 'error',
      'Expected autorizado, got ' || COALESCE(v_order.payment_status, 'NULL'));
  END IF;
  IF p_captured_amount <= 0 OR p_captured_amount > v_order.card_amount_centavos THEN
    RETURN jsonb_build_object('ok', false, 'error',
      'captured_amount must be > 0 and <= authorized (' || v_order.card_amount_centavos || ')');
  END IF;

  UPDATE orders SET
    payment_status = 'pago',
    paid_at = now(),
    card_captured_at = now(),
    card_captured_amount_centavos = p_captured_amount
  WHERE id = p_order_id;

  RETURN jsonb_build_object('ok', true, 'captured_amount', p_captured_amount);
END;
$$;
```

### Backend `capturarCartaoAutorizado()` (pagamentos.mjs:497)

Atualmente usa `card_amount_centavos` como amount a capturar. Deve mudar para:

```js
const finalPayable = await computeFinalCustomerPayable(order.id); // RPC call
const captureAmount = Math.min(finalPayable, Number(order.card_amount_centavos));
const resp = await gateway.capturarCartao(order.cielo_payment_id, captureAmount);
// then call capture_card_payment RPC with captured_amount = captureAmount
```

---

## 5. Momento Correto de Congelar Fee do Cartão

### No result_lock (pré-pagamento): fee ESTIMADA com pior caso

O result lock acontece ANTES de o cliente escolher Pix/cartão. Usa o `worst_case_fee_rate`:

```sql
v_worst_rate := get_worst_case_fee_rate(); -- MAX(pix_rate, cartao_credito_rate, cartao_debito_rate)
v_estimated_fee := ROUND(v_revenue::numeric * v_worst_rate);
```

Snapshot salvo em `result_locks`:
- `estimated_payment_fee_centavos` = fee estimada
- `fee_rate_snapshot` = jsonb com as 3 rates usadas

### No payment_attempt (pós-pagamento): fee REAL

**Para Pix**: no momento do webhook confirmando pagamento (`paid_at`).
```
fee = ROUND(pix_amount_centavos × pix_rate)
```

**Para Cartão**: no momento da **captura** (NÃO da autorização).
```
fee = ROUND(card_captured_amount_centavos × cartao_credito_rate)
```

Razão: a Cielo cobra MDR sobre o valor capturado. Captura parcial = fee sobre o valor menor. Autorização sem captura (void) = zero fee.

### Fee no payment_attempts

```sql
fee_centavos       int,            -- valor calculado
fee_source         text DEFAULT 'config',  -- origem (config/manual/override)
fee_rate_snapshot  jsonb           -- {"rate": 0, "method": "cartao_credito"}
```

Fee é registrada quando `status = 'completed'` no payment_attempt:
- Pix: no processamento do webhook
- Cartão: no processamento da captura (outbox `capture_card_ready`)

---

## 6. Modelo Final da Tabela `refunds`

```sql
CREATE TABLE public.refunds (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id            uuid NOT NULL REFERENCES orders(id),
  payment_attempt_id  uuid REFERENCES payment_attempts(id),

  -- Valor
  amount_centavos     int NOT NULL CHECK (amount_centavos > 0),
  reason              text NOT NULL,  -- 'qty_reduction', 'item_removal', 'overcapture', 'admin_initiated'

  -- Ciclo de vida
  status              text NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','processing','completed','failed','uncertain')),
  
  -- Idempotência (Cielo)
  idempotency_key     text NOT NULL UNIQUE,  -- formato: 'refund_{order_id}_{seq}'
  
  -- Provider
  provider            text,           -- 'cielo', 'mock'
  provider_refund_id  text,           -- RequestId retornado pela Cielo
  provider_status     int,            -- HTTP status da chamada
  provider_return_code text,          -- ReturnCode da Cielo
  provider_response   jsonb,          -- resposta completa

  -- Auditoria
  requested_by        uuid,           -- NULL = auto-detected, UUID = admin
  requested_at        timestamptz NOT NULL DEFAULT now(),
  processed_at        timestamptz,
  completed_at        timestamptz,
  failed_at           timestamptz,
  failure_reason      text,
  retry_count         int NOT NULL DEFAULT 0,

  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX refunds_order_idx ON refunds(order_id);
CREATE INDEX refunds_status_idx ON refunds(status) WHERE status IN ('pending', 'processing', 'uncertain');
```

### Regras

- **Append-only**: nunca DELETE, nunca UPDATE em amount_centavos/order_id
- **Over-refund guard**: `SUM(amount_centavos) WHERE status IN ('pending','processing','completed') <= amount_effectively_paid` (verificado transacionalmente em `create_refund_obligation`)
- **Status flow**: `pending → processing → completed|failed|uncertain`
- `uncertain`: provider retornou timeout ou status ambíguo. Requer intervenção admin.
- `failed`: pode ser retentado (admin cria nova obrigação via outbox, nova idempotency_key)
- `refund_status` em `orders`: atualizado para refletir o estado agregado:
  - Nenhum refund → NULL
  - Algum pending/processing → `'processando'`
  - Todos completed + SUM = total pago → `'estornado'`
  - Algum completed mas SUM < total pago → `'parcial'` (NOVO estado — adicionar ao CHECK)
  - Algum failed/uncertain → `'falhou'` ou `'incerto'`

---

## 7. Algoritmo Transacional de `refund_due`

### Fórmula

```sql
refund_due = amount_effectively_paid
           - final_customer_payable
           - SUM(refunds.amount_centavos WHERE status IN ('pending','processing','completed'))
```

- Se `refund_due < 0` → setar 0 (nunca negativo)
- Se `refund_due = 0` → nenhuma obrigação a criar
- Se `refund_due > 0` → criar obrigação de refund

### `amount_effectively_paid`

```sql
CASE
  WHEN payment_method LIKE 'cartao-%' THEN
    COALESCE(card_captured_amount_centavos, card_amount_centavos, 0)
  WHEN payment_method = 'pix' THEN
    COALESCE(pix_amount_centavos, 0)
  ELSE 0
END
```

Nota: se cartão autorizado mas NÃO capturado (`card_captured_amount_centavos IS NULL`), o refund_due deve ser 0 — o correto é void (cancelar autorização), não refund. Guard:

```sql
IF v_order.payment_status = 'autorizado' THEN
  -- Void, não refund. Sair sem criar obrigação.
  RETURN jsonb_build_object('ok', true, 'action', 'void_not_refund');
END IF;
```

### RPC `compute_refund_due` (na 0097, depende da tabela refunds)

```sql
CREATE OR REPLACE FUNCTION compute_refund_due(p_order_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_order record;
  v_paid int;
  v_payable int;
  v_already_refunded int;
  v_due int;
BEGIN
  SELECT payment_method, payment_status,
         card_captured_amount_centavos, card_amount_centavos,
         pix_amount_centavos
    INTO v_order FROM orders WHERE id = p_order_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Order not found');
  END IF;

  -- Guard: não pago → sem refund
  IF v_order.payment_status NOT IN ('pago') THEN
    RETURN jsonb_build_object('ok', true, 'refund_due', 0, 'reason', 'not_paid');
  END IF;

  -- amount_effectively_paid
  v_paid := CASE
    WHEN v_order.payment_method LIKE 'cartao-%' THEN
      COALESCE(v_order.card_captured_amount_centavos, v_order.card_amount_centavos, 0)
    WHEN v_order.payment_method = 'pix' THEN
      COALESCE(v_order.pix_amount_centavos, 0)
    ELSE 0
  END;

  -- final_customer_payable
  v_payable := compute_final_customer_payable(p_order_id);

  -- completed + pending + processing refunds
  SELECT COALESCE(SUM(amount_centavos), 0) INTO v_already_refunded
    FROM refunds
    WHERE order_id = p_order_id AND status IN ('pending', 'processing', 'completed');

  v_due := GREATEST(v_paid - v_payable - v_already_refunded, 0);

  RETURN jsonb_build_object(
    'ok', true,
    'amount_effectively_paid', v_paid,
    'final_customer_payable', v_payable,
    'already_refunded', v_already_refunded,
    'refund_due', v_due
  );
END;
$$;
```

---

## 8. Estratégia de Idempotência RequestId da Cielo

### O Problema

Na Cielo, cada `PUT /void?amount=N` com um **novo RequestId** cria uma **nova devolução**. Se retentarmos com RequestId diferente, o cliente recebe duas devoluções. CRÍTICO.

### Estratégia

1. Cada linha na tabela `refunds` gera um `idempotency_key` **persistido e imutável** no momento da criação:
   ```
   idempotency_key = 'refund_{order_id_short}_{seq}'
   ```
   Onde `seq` é um sequencial por order (1, 2, 3...).

2. O `idempotency_key` é passado como `RequestId` no header da chamada Cielo.

3. **Retry**: se a chamada falha (timeout, 5xx), o worker outbox **reusa o mesmo idempotency_key** → mesmo RequestId → Cielo retorna a resposta existente (idempotente).

4. **Nova obrigação**: se admin decide criar um refund ADICIONAL (ex: segundo refund parcial), cria-se uma NOVA linha em `refunds` com `seq + 1` → novo idempotency_key → novo RequestId → nova devolução legítima.

5. `failed` → admin pode criar nova obrigação (nova linha, novo key). A antiga fica como registro histórico.

### Implementação no Gateway

```js
// gateway.mjs - devolver() já existe, precisa aceitar RequestId
async function devolver(paymentId, amountCentavos, requestId) {
  return cielo.devolverPix(paymentId, amountCentavos, requestId);
}

// cielo.mjs - devolverPix() precisa passar RequestId como header
async function devolverPix(paymentId, amountCentavos, requestId) {
  const headers = { ...baseHeaders };
  if (requestId) headers['RequestId'] = requestId;
  const resp = await fetch(`${base}/1/sales/${paymentId}/void?amount=${amountCentavos}`, {
    method: 'PUT', headers
  });
  // ...parse response
}
```

---

## 9. Estratégia de Auto-Criação de Obrigação de Refund

### Triggers / Pontos de Detecção

O `refund_due` pode surgir em 3 momentos:

| Momento | Evento | Quem chama |
|---|---|---|
| Captura parcial de cartão | `capture_card_payment` captura < autorizado | Worker outbox pós-captura |
| Confirmação parcial admin | `confirm_order_partial` reduz items | Backend pós-confirmação |
| Remoção de item pós-pagamento | Admin remove item que já foi pago | Backend pós-remoção |

### Fluxo

```
[Evento modificador] → compute_refund_due(order_id)
                      → se refund_due > 0:
                          → create_refund_obligation(order_id, refund_due, reason)
                              → INSERT refunds (status='pending')
                              → INSERT outbox (event='refund_requested')
                              → UPDATE orders.refund_status = 'processando'
```

### Worker outbox para `refund_requested`

```
[outbox: refund_requested]
  → claim_refund(refund_id) -- status pending→processing
  → gateway.devolver(paymentId, amount, idempotencyKey)
  → se sucesso: complete_refund(refund_id, provider_response)
  → se falha recuperável: fail_refund(refund_id, reason) -- pode retentar
  → se ambíguo: fail_refund(refund_id, 'uncertain') -- admin intervém
```

### Guard contra duplicação

`create_refund_obligation` recalcula `refund_due` **dentro da mesma transação** (FOR UPDATE no order). Se `refund_due = 0`, não cria nada (idempotente). Eventos concorrentes serializam no lock do pedido.

### Admin override

Admin pode chamar endpoint para:
1. Reprocessar `failed` → cria nova obrigação com novo idempotency_key
2. Resolver `uncertain` → marcar como completed (se verificou manualmente) ou criar nova obrigação
3. Iniciar refund manual → chama `create_refund_obligation` com `reason = 'admin_initiated'`

---

## 10. Conteúdo Final de 0096 (`payment_fee_and_capture`)

### 10.1 Config row

```sql
INSERT INTO ccm_configs (key, scope, value) VALUES
  ('payment_fee_rates', 'global', '{"pix": 0, "cartao_credito": 0, "cartao_debito": 0}')
ON CONFLICT (key, scope) DO NOTHING;
```

### 10.2 Coluna em `orders`

```sql
ALTER TABLE orders ADD COLUMN IF NOT EXISTS card_captured_amount_centavos int;
```

### 10.3 Colunas em `result_locks`

```sql
ALTER TABLE result_locks
  ADD COLUMN IF NOT EXISTS estimated_payment_fee_centavos int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fee_rate_snapshot jsonb;
```

### 10.4 Colunas em `payment_attempts`

```sql
ALTER TABLE payment_attempts
  ADD COLUMN IF NOT EXISTS fee_centavos int,
  ADD COLUMN IF NOT EXISTS fee_source text DEFAULT 'config',
  ADD COLUMN IF NOT EXISTS fee_rate_snapshot jsonb;
```

### 10.5 Helper: `get_payment_fee_rates`

```sql
CREATE OR REPLACE FUNCTION get_payment_fee_rates()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(
    (SELECT value::jsonb FROM ccm_configs
     WHERE key = 'payment_fee_rates' AND scope = 'global' LIMIT 1),
    '{"pix": 0, "cartao_credito": 0, "cartao_debito": 0}'::jsonb
  );
$$;
```

### 10.6 Helper: `get_worst_case_fee_rate`

```sql
CREATE OR REPLACE FUNCTION get_worst_case_fee_rate()
RETURNS numeric LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_rates jsonb;
  v_max numeric := 0;
  v_key text;
  v_val numeric;
BEGIN
  v_rates := get_payment_fee_rates();
  FOR v_key IN SELECT jsonb_object_keys(v_rates) LOOP
    v_val := COALESCE((v_rates->>v_key)::numeric, 0);
    IF v_val > v_max THEN v_max := v_val; END IF;
  END LOOP;
  RETURN v_max;
END;
$$;
```

### 10.7 Helper: `compute_final_customer_payable`

(Ver item 3 — a mesma função.)

### 10.8 ALTER `lock_result_for_payment`

Adicionar após o cálculo de `v_projected_result` (0076:646):

```sql
-- Fee estimation with worst-case rate
v_worst_rate := get_worst_case_fee_rate();
v_estimated_fee := ROUND(v_revenue::numeric * v_worst_rate)::int;
v_fee_rates := get_payment_fee_rates();

-- Subtract estimated fee from projected result
v_projected_result := v_projected_result - v_estimated_fee;
```

E no INSERT de result_locks, adicionar:
```sql
estimated_payment_fee_centavos = v_estimated_fee,
fee_rate_snapshot = v_fee_rates
```

Variáveis a declarar: `v_worst_rate numeric; v_estimated_fee int; v_fee_rates jsonb;`

### 10.9 DROP + CREATE `capture_card_payment`

(Ver item 4 — nova assinatura com `p_captured_amount`.)

### Nota sobre feature flag

Não necessário. Rates começam em 0, colunas novas são nullable ou DEFAULT 0, migrations são aditivas. Nenhuma mudança quebra o fluxo existente.

---

## 11. Conteúdo Final de 0097 (`refunds_and_obligations`)

### 11.1 Tabela `refunds`

(Ver item 6 — schema completo.)

### 11.2 Atualizar CHECK de `refund_status` em `orders`

```sql
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_refund_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_refund_status_check
  CHECK (refund_status IS NULL OR refund_status IN
    ('processando', 'estornado', 'falhou', 'incerto', 'parcial'));
```

### 11.3 RPC `compute_refund_due`

(Ver item 7 — função completa.)

### 11.4 RPC `create_refund_obligation`

```sql
CREATE OR REPLACE FUNCTION create_refund_obligation(
  p_order_id uuid,
  p_reason text,
  p_requested_by uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_due_result jsonb;
  v_due int;
  v_seq int;
  v_key text;
  v_refund_id uuid;
BEGIN
  -- Lock order
  PERFORM 1 FROM orders WHERE id = p_order_id FOR UPDATE;

  -- Compute refund_due (atomic, inside same transaction)
  v_due_result := compute_refund_due(p_order_id);
  IF NOT (v_due_result->>'ok')::boolean THEN
    RETURN v_due_result;
  END IF;

  v_due := (v_due_result->>'refund_due')::int;
  IF v_due <= 0 THEN
    RETURN jsonb_build_object('ok', true, 'created', false, 'reason', 'no_refund_due');
  END IF;

  -- Generate idempotency key
  SELECT COALESCE(MAX(
    (regexp_match(idempotency_key, '_(\d+)$'))[1]::int
  ), 0) + 1 INTO v_seq
  FROM refunds WHERE order_id = p_order_id;

  v_key := 'refund_' || LEFT(p_order_id::text, 8) || '_' || v_seq;

  -- Insert refund obligation
  INSERT INTO refunds (order_id, amount_centavos, reason, status, idempotency_key, requested_by)
  VALUES (p_order_id, v_due, p_reason, 'pending', v_key, p_requested_by)
  RETURNING id INTO v_refund_id;

  -- Outbox event
  INSERT INTO order_notification_outbox (order_id, event_type, payload, status, idempotency_key)
  VALUES (p_order_id, 'refund_requested', jsonb_build_object('refund_id', v_refund_id), 'pending',
          'outbox_' || v_key);

  -- Update order refund_status
  UPDATE orders SET refund_status = 'processando' WHERE id = p_order_id;

  RETURN jsonb_build_object('ok', true, 'created', true, 'refund_id', v_refund_id,
    'amount', v_due, 'idempotency_key', v_key);
END;
$$;
```

### 11.5 RPC `claim_refund`

```sql
CREATE OR REPLACE FUNCTION claim_refund(p_refund_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_refund record;
BEGIN
  SELECT * INTO v_refund FROM refunds WHERE id = p_refund_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'not_found'); END IF;
  IF v_refund.status <> 'pending' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_pending', 'current', v_refund.status);
  END IF;

  UPDATE refunds SET status = 'processing', processed_at = now()
    WHERE id = p_refund_id;

  RETURN jsonb_build_object('ok', true);
END;
$$;
```

### 11.6 RPC `complete_refund`

```sql
CREATE OR REPLACE FUNCTION complete_refund(
  p_refund_id uuid,
  p_provider text,
  p_provider_refund_id text,
  p_provider_status int,
  p_provider_return_code text,
  p_provider_response jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_refund record;
  v_total_refunded int;
  v_paid int;
  v_order record;
BEGIN
  SELECT * INTO v_refund FROM refunds WHERE id = p_refund_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'not_found'); END IF;
  IF v_refund.status <> 'processing' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_processing');
  END IF;

  UPDATE refunds SET
    status = 'completed', completed_at = now(),
    provider = p_provider, provider_refund_id = p_provider_refund_id,
    provider_status = p_provider_status,
    provider_return_code = p_provider_return_code,
    provider_response = p_provider_response
  WHERE id = p_refund_id;

  -- Update order refund_status based on aggregate
  SELECT * INTO v_order FROM orders WHERE id = v_refund.order_id;

  SELECT COALESCE(SUM(amount_centavos), 0) INTO v_total_refunded
    FROM refunds WHERE order_id = v_refund.order_id AND status = 'completed';

  v_paid := CASE
    WHEN v_order.payment_method LIKE 'cartao-%' THEN
      COALESCE(v_order.card_captured_amount_centavos, v_order.card_amount_centavos, 0)
    WHEN v_order.payment_method = 'pix' THEN
      COALESCE(v_order.pix_amount_centavos, 0)
    ELSE 0
  END;

  UPDATE orders SET refund_status = CASE
    WHEN v_total_refunded >= v_paid THEN 'estornado'
    ELSE 'parcial'
  END WHERE id = v_refund.order_id;

  RETURN jsonb_build_object('ok', true, 'total_refunded', v_total_refunded);
END;
$$;
```

### 11.7 RPC `fail_refund`

```sql
CREATE OR REPLACE FUNCTION fail_refund(
  p_refund_id uuid,
  p_reason text,
  p_provider_response jsonb DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_refund record;
BEGIN
  SELECT * INTO v_refund FROM refunds WHERE id = p_refund_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'not_found'); END IF;
  IF v_refund.status <> 'processing' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_processing');
  END IF;

  UPDATE refunds SET
    status = CASE WHEN p_reason = 'uncertain' THEN 'uncertain' ELSE 'failed' END,
    failed_at = now(),
    failure_reason = p_reason,
    provider_response = COALESCE(p_provider_response, provider_response),
    retry_count = retry_count + 1
  WHERE id = p_refund_id;

  UPDATE orders SET refund_status =
    CASE WHEN p_reason = 'uncertain' THEN 'incerto' ELSE 'falhou' END
  WHERE id = v_refund.order_id;

  RETURN jsonb_build_object('ok', true);
END;
$$;
```

### 11.8 RLS

```sql
ALTER TABLE refunds ENABLE ROW LEVEL SECURITY;

CREATE POLICY service_role_refunds ON refunds FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY admin_read_refunds ON refunds FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND role = 'admin'));
```

### 11.9 Grants

```sql
GRANT EXECUTE ON FUNCTION compute_refund_due(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION create_refund_obligation(uuid, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION claim_refund(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION complete_refund(uuid, text, text, int, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION fail_refund(uuid, text, jsonb) TO service_role;
REVOKE ALL ON FUNCTION compute_refund_due(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION create_refund_obligation(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION claim_refund(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION complete_refund(uuid, text, text, int, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION fail_refund(uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
```

---

## 12. Arquivos Exatos a Alterar

### Novos (2)

| Arquivo | Conteúdo |
|---|---|
| `supabase/migrations/0096_payment_fee_and_capture.sql` | Seções 10.1–10.9 |
| `supabase/migrations/0097_refunds_and_obligations.sql` | Seções 11.1–11.9 |

### Alterados (5)

| Arquivo | Alteração |
|---|---|
| `backend/lib/pagamentos.mjs` | (1) `capturarCartaoAutorizado()`: computar capture amount via `compute_final_customer_payable`, chamar RPC com novo param. (2) `estornar()`: remover guard que bloqueia Pix, delegar para outbox/refunds ao invés de chamar gateway direto. (3) Registrar `fee_centavos` no payment_attempt após captura/pagamento Pix. (4) Nova função `processarRefund()`: claim → gateway.devolver com idempotencyKey → complete/fail. (5) Nova função `reprocessarRefund()`: admin retry para failed/uncertain. |
| `backend/routes/outbox.mjs` | Adicionar `'refund_requested'` ao array de eventos processados por `process-card-lifecycle` (ou criar handler dedicado). Chamar `processarRefund()`. |
| `backend/routes/pagamentos.mjs` | Endpoint `POST /estornar-pagamento`: aceitar `amount` opcional no body. Se omitido = refund total (backward compat). Validar que amount > 0 e <= paid. Chamar `create_refund_obligation` em vez de fazer refund direto. |
| `src/lib/orders.ts` | Adicionar tipo `RefundRow`. Adicionar `card_captured_amount_centavos` ao tipo Order. Adicionar `'parcial'` ao tipo de refund_status. |
| `src/components/admin/order-actions.tsx` | Botão de refund: (1) mostrar input de valor quando `refund_status` é NULL ou `'parcial'`, (2) default = total pago − já reembolsado, (3) validar min 1 / max restante, (4) enviar amount no body do POST. |

### NÃO alterados (confirmado)

| Arquivo | Razão |
|---|---|
| `backend/lib/ccm-economic-protection.mjs` | Chama `lock_result_for_payment` RPC — assinatura (uuid, text) não muda. Fee é interna ao RPC. |
| `backend/lib/cielo.mjs` | `devolverPix()` já aceita amount e suporta parcial. Precisará aceitar `requestId` como header — alteração MÍNIMA (1 param extra). |
| `backend/lib/gateway.mjs` | `devolver()` precisa passar `requestId` para cielo. Alteração mínima (1 param extra). |

**Correção**: `cielo.mjs` e `gateway.mjs` precisam de alteração mínima (adicionar param requestId). Total real: **2 novos + 7 alterados**.

---

## 13. Testes Finais

### A. Fee (6 testes)

1. `get_payment_fee_rates()` retorna default `{pix:0, cartao_credito:0, cartao_debito:0}`
2. `get_worst_case_fee_rate()` = 0 quando todas as rates são 0
3. `get_worst_case_fee_rate()` retorna MAX quando rates variam (ex: pix=0.01, cc=0.03 → 0.03)
4. `lock_result_for_payment` inclui `estimated_payment_fee_centavos` e `fee_rate_snapshot` no result_lock
5. Fee no payment_attempt: Pix = `ROUND(pix_amount × rate)`
6. Fee no payment_attempt: cartão = `ROUND(captured_amount × rate)`, NÃO authorized_amount

### B. final_customer_payable (6 testes)

7. Pedido sem confirmação parcial: payable = `SUM(line_centavos) + freight - discount`
8. Confirmação parcial: payable reflete `qty_confirmed × price`
9. Item removido (`qty_confirmed = 0`): line_centavos = 0, não contribui
10. Todos os items removidos: payable = freight - discount (ou 0 se negativo)
11. GREATEST guard: payable nunca < 0
12. Pedido com `fulfillment_status = 'atendido'` e `'complemento_pendente'`: ambos contribuem

### C. Captura parcial cartão (6 testes)

13. `capture_card_payment(order_id, 8000, actor)` grava `card_captured_amount_centavos = 8000`
14. Captura > autorizado: RPC rejeita com erro
15. Captura = 0: RPC rejeita
16. Dupla captura (já `pago`): RPC rejeita
17. Captura parcial: `card_captured_amount_centavos ≠ card_amount_centavos`
18. Backend `capturarCartaoAutorizado` passa `final_customer_payable` como capture amount

### D. Pix refund (3 testes)

19. `estornar()` aceita Pix (guard removido)
20. Pix refund parcial: `devolverPix(paymentId, 2000)` funciona
21. Pix refund com `idempotency_key` → mesmo RequestId no retry

### E. Refund obligations (9 testes)

22. `compute_refund_due`: paid=10000, payable=8000, refunded=0 → due=2000
23. `compute_refund_due`: paid=10000, payable=10000 → due=0
24. `compute_refund_due`: refund de 1000 pending + due=2000 → nova obrigação=1000
25. `create_refund_obligation`: cria refund + outbox event + sets refund_status='processando'
26. `create_refund_obligation`: idempotente quando due=0 (não cria)
27. Over-refund guard: SUM(pending+processing+completed) nunca > paid
28. `complete_refund`: atualiza status, calcula aggregate, seta refund_status='estornado' ou 'parcial'
29. `fail_refund`: marca failed/uncertain, atualiza order refund_status
30. Concorrência: dois calls simultâneos serializam no FOR UPDATE do order

### F. Regressão (4 testes)

31. Fluxo Pix completo sem refund: nenhum campo novo afeta o happy path
32. Fluxo cartão completo sem captura parcial: `card_captured_amount_centavos = card_amount_centavos`
33. Result lock com flag OFF: retorna `skipped`, nenhum campo novo é exigido
34. `credit_ledger` não é alterado: movimentos existentes intactos

**Total: 34 testes**

---

## 14. Blockers Técnicos Remanescentes

### RESOLVIDO: Cross-dependency 0096↔0097

`compute_refund_due` referencia a tabela `refunds` → obrigatoriamente na 0097 (depois da criação da tabela). `compute_final_customer_payable` não referencia `refunds` → pode ficar na 0096. ✅

### RESOLVIDO: Signature change de `capture_card_payment`

A assinatura muda de `(uuid, uuid)` para `(uuid, int, uuid)`. PostgreSQL trata como função diferente (overload por tipos). Mas para evitar ambiguidade, a 0096 faz `DROP FUNCTION IF EXISTS capture_card_payment(uuid, uuid)` antes do CREATE. ✅

### RESOLVIDO: CHECK constraint de refund_status

Precisa adicionar `'parcial'` ao CHECK. 0097 faz `DROP CONSTRAINT + ADD CONSTRAINT`. ✅

### RESOLVIDO: `order_items.qty CHECK (qty > 0)`

Não é blocker. Partial confirmation usa `qty_confirmed` (pode ser 0), não altera `qty`. O CHECK original em `qty` permanece válido. ✅

### ATENÇÃO: `ccm_configs.value` é `text`

`payment_fee_rates` será um JSON stringificado em campo `text`. A helper `get_payment_fee_rates` faz `value::jsonb` — funciona, mas se alguém inserir texto inválido, o cast falha em runtime. Mitigação: o INSERT inicial garante JSON válido e a config só é alterada por admin. Risco aceito.

### ATENÇÃO: Cielo `RequestId` header

`devolverPix()` em `cielo.mjs:101-117` atualmente NÃO envia `RequestId`. Precisa adicionar como header opcional. A API Cielo aceita `RequestId` em qualquer chamada PUT/POST — verificar documentação de cabeçalhos. Se a Cielo não suportar `RequestId` em void/refund como header customizado, usar `MerchantOrderId` como fallback para rastreabilidade (menos forte em idempotência). **Validar com a documentação Cielo antes da implementação.**

### ZERO blockers impeditivos. Implementação pode prosseguir após aprovação.

---

> **PARE.** NÃO implementar. NÃO executar db push. NÃO iniciar logística/fiscal.
