# AUDITORIA — Bloco 2 V2: Fornecedor Vencedor + Reserva

**Data:** 2026-11-26  
**Branch:** `feature/pedro` (HEAD `0ca90f0`)  
**Escopo:** Somente auditoria — nenhum código alterado.

---

## 1. Como funciona ranking/seleção de fornecedor HOJE

### Ranking engine (`src/lib/ranking/engine.ts`)

Pontuação ponderada 0-100 sobre 3 dimensões:

| Dimensão | Peso | Fórmula |
|----------|------|---------|
| Custo | 60 | `(min_cost / cost) × 100` |
| Estoque | 20 | Saturação logarítmica `log(1+stock)/log(1+500)×100` |
| Prazo | 20 | `(min_effective / effective) × 100`, effective = lead+1 |

**Elegibilidade:** somente `supplier_offers` com `status = 'ativa'`.  
**Flags:** `out_of_stock`, `missing_cost`, `price_outlier` (cost > 3× mediana), `low_stock` (<5), `ambiguous_rank` (gap < 3 pontos).  
**Ambiguidade:** quando as 2 melhores recomendáveis diferem menos de 3 pontos → `recommended_offer_id = null`, pendência humana.

### Seleção (`src/lib/admin/auto-sourcing.ts`)

1. `rankProductOffers(offers)` → ranking
2. Se `auto_switch_enabled = true` → chama RPC `auto_switch_sourcing_safe` (migration 0023)
3. RPC faz 8 guards atômicos (oferta ativa, supplier operacional, custo não mudou, anti-TOCTOU, pricing dentro do limite)
4. Se `auto_switch_enabled = false` → gera `procurement_exception` tipo `'review_ranking'`

### Fluxo no pedido (`backend/lib/pedido.mjs`)

O `supplier_id` vem direto do campo `products.supplier_id` (definido pelo sourcing_selections). O backend **não faz ranking no momento do pedido** — usa o fornecedor já selecionado na publicação do produto:

```
products.select("... supplier_id ... winning_offer_id ...")
itens.push({ supplier_id: p.supplier_id, ... })
```

**Consequência para o Bloco 2:** a lógica de vencedor/reserva precisa atuar no momento do checkout (quando `create_supplier_requests_for_order` é chamado), não na publicação. Hoje existe um único fornecedor por produto.

---

## 2. `supplier_request` atual (migration 0058)

### Tabelas

| Tabela | Função |
|--------|--------|
| `supplier_requests` | 1 request por fornecedor×pedido. Status: `aguardando_confirmacao → confirmado/confirmado_parcial/divergencia/revisao_necessaria/cancelado` |
| `supplier_request_lines` | 1 linha por order_item. `quantity_requested`, `quantity_confirmed`, `cost_confirmed_centavos`, `status` por item |
| `supplier_request_mirrors` | Espelhos/fotos uploaded pelo fornecedor |

### RPCs

| RPC | Função | Permissão |
|-----|--------|-----------|
| `create_supplier_requests_for_order(order_id, suppliers[])` | Cria requests no checkout. Locks order FOR UPDATE. Idempotente via `idempotency_key`. Insere outbox. | service_role |
| `confirm_supplier_request(request_id, supplier_id, confirmations[])` | Fornecedor confirma item a item. Atualiza `order_items.qty_confirmed`. Outbox. | authenticated (owns_supplier) |
| `check_order_request_gate(order_id)` | Verifica se todos resolvidos. Se sim sem ajustes → avança para `aguardando-pagamento`. Se com ajustes → `customer_acceptance_required`. | service_role |
| `create_official_pos_from_requests(order_id)` | Pós-pagamento: cria POs oficiais a partir de requests confirmadas. | service_role |
| `cancel_order_requests(order_id)` | Cancela todas as requests pendentes (pré-pagamento). | service_role |
| `mark_request_viewed(request_id)` | Idempotente, marca viewed_at. | authenticated |

### Campos-chave para Bloco 2

- `supplier_requests.round_number` (int, default 1) — **já existe** e suporta múltiplas rodadas
- `supplier_requests.expires_at` (timestamptz, nullable) — **já existe** mas não é usado
- `supplier_requests.idempotency_key` — formato `{order_id}:sr:{supplier_id}:r{round}`
- Falta: coluna `role` (vencedor/reserva), `claim_at`, `backup_sent_at`

---

## 3. Timers / Jobs existentes

### pg_cron (único job ativo)

| Job | Intervalo | O que faz |
|-----|-----------|-----------|
| `expire-payment-locks` | `* * * * *` (cada minuto) | Libera `stock_reservations` com `payment_lock` expirado |

### Outbox pattern

- `order_notification_outbox` — inserida dentro das RPCs transacionalmente
- `backend/routes/outbox.mjs` — rota de polling/processamento
- Não há worker assíncrono dedicado; processamento é síncrono via chamada HTTP

### Timers configuráveis existentes

| Config | Valor | Local |
|--------|-------|-------|
| `payment_lock_ttl_minutes` | 15 | ccm_configs |
| `po_confirmation_timeout_hours` | 48 | ccm_configs |

**Conclusão:** a infraestrutura de pg_cron já existe. Para o T=45min, podemos adicionar um novo cron job ou estender o outbox com um campo `scheduled_at`.

---

## 4. Horários / Cortes

### Estrutura

- `supplier_commercial_terms.business_hours` — JSON `{"1":{"open":"08:00","close":"17:00"}, ...}` (1=seg..7=dom)
- `supplier_commercial_terms.lead_time_minutes` — minutos antes do fechamento para processar (default 30)
- `supplier_commercial_terms.cutoff_time` — fallback simples (time)
- `supplier_commercial_terms.dias_pedido` — int[] dias da semana em que CCM envia pedido
- `supplier_commercial_terms.prazo_entrega_cd_dias` — dias úteis de lead time

### RPC `effective_cutoff(supplier_id, dow)`

Cadeia de fallback: `business_hours[dow].close − lead_time_minutes → cutoff_time → global (horario_corte_ciclo) → 17:30`

Retorna `(cutoff_time, is_open)`.

### `holiday_calendars`

- Escopos: national / state / municipal
- `resolve_holidays(state, city)` → date[] mergeados
- `add_business_days_v2(date, int, date[])` — avança dias úteis

**Para o Bloco 2:** a infra de horários é robusta. O T dinâmico pode usar `effective_cutoff` para saber o cutoff do vencedor e calcular T proporcionalmente.

---

## 5. Como encaixar T=45 min (timer padrão)

### Ponto de inserção

Após `create_supplier_requests_for_order`, ao criar a request do **vencedor**, registrar `expires_at = now() + T` na request.

### Mecanismo de expiração

**Opção A — pg_cron dedicado** (recomendada):
```sql
SELECT cron.schedule('check-winner-timeout', '*/1 * * * *', $$
  SELECT public.check_winner_timeouts()
$$);
```
A cada minuto, verifica requests com `role='vencedor'` e `expires_at <= now()` e `status='aguardando_confirmacao'` → dispara promoção do reserva.

**Opção B — Outbox com scheduled_at:** menos preciso (depende do polling do backend), mas sem novo cron.

### Recomendação

Opção A. O padrão de pg_cron já está estabelecido (migration 0064). Custo: 1 cron job + 1 RPC.

---

## 6. Como calcular T dinâmico

### Regra de negócio (spec)

Quando falta menos de X horas para o corte do fornecedor vencedor, T é reduzido proporcionalmente para ainda dar tempo de acionar o reserva antes que o corte de ambos passe.

### Implementação proposta

```
T_efetivo = MIN(T_padrao, tempo_ate_corte_vencedor - margem_reserva)
margem_reserva = tempo necessário para o reserva confirmar antes do seu próprio corte
```

**Cálculo:**
1. `cutoff_vencedor = effective_cutoff(supplier_vencedor, dow_hoje)`
2. `cutoff_reserva = effective_cutoff(supplier_reserva, dow_hoje)`
3. `margem_reserva = MAX(cutoff_reserva - cutoff_vencedor, 0) + buffer_seguranca` (config, default 15min)
4. `T_efetivo = MIN(T_padrao, cutoff_vencedor - agora - margem_reserva)`
5. Se `T_efetivo < T_minimo` (config, default 10min) → enviar vencedor e reserva simultaneamente

**Dependências:** `effective_cutoff` já existe. Precisa de lógica TS no backend para calcular `T_efetivo` antes de criar as requests.

---

## 7. Modelo vencedor / reserva

### Conceito

Para cada `master_product_id` em um pedido, o ranking produz posição 1 (vencedor) e posição 2 (reserva). Ambos recebem `supplier_requests` mas com papéis diferentes.

### Schema proposto (extensão de `supplier_requests`)

```sql
ALTER TABLE supplier_requests
  ADD COLUMN role text CHECK (role IN ('vencedor', 'reserva', 'manual'))
    DEFAULT 'manual';
```

### Fluxo

1. No checkout, `criarPedido` chama o ranking para cada item
2. Vencedor: request com `role='vencedor'`, `expires_at = now() + T_efetivo`
3. Reserva: request com `role='reserva'`, `status='aguardando_acionamento'` (novo status)
4. Vencedor confirma a tempo → reserva é cancelada
5. Vencedor não confirma/recusa → reserva é ativada (`status='aguardando_confirmacao'`)
6. Reserva confirma → fluxo segue normal
7. Reserva não confirma → escala para time (manual)

### Novo status para supplier_requests

Adicionar ao CHECK constraint:
- `'aguardando_acionamento'` — reserva dormindo, esperando timeout do vencedor

---

## 8. Estratégia de claim atômico

### Problema

Quando o timeout T expira, precisamos atomicamente:
1. Marcar o vencedor como `expirado` (ou `cancelado`)
2. Ativar o reserva (`aguardando_acionamento → aguardando_confirmacao`)
3. Atualizar `expires_at` do reserva (novo T)
4. Outbox para notificar reserva

### RPC proposta: `promote_backup_supplier`

```sql
CREATE FUNCTION promote_backup_supplier(p_winner_request_id uuid)
RETURNS jsonb
-- Locks: winner_request FOR UPDATE, backup_request FOR UPDATE
-- Atomicidade: tudo numa transação
-- Idempotência: se backup já está ativo, retorna noop
-- Guards:
--   1. Winner deve estar em 'aguardando_confirmacao'
--   2. Backup deve estar em 'aguardando_acionamento'
--   3. Mesmo order_id
```

### Concorrência

- Se o vencedor confirma no mesmo instante do timeout → lock serializa: quem pegar o lock primeiro vence
- Se o vencedor confirmou → promote vê status ≠ 'aguardando_confirmacao' → noop
- Se promote executou → confirm vê status = 'cancelado/expirado' → retorna erro "já expirado"

**Garantia:** `SELECT ... FOR UPDATE` em ambas as requests na mesma transação, ordenado por `id` para evitar deadlock.

---

## 9. Tratamento reserva sem resposta

### Cenários

1. **Reserva não responde no T:** escala para time
2. **Reserva confirma parcial:** segue fluxo normal de `confirmado_parcial` (já existe)
3. **Reserva recusa:** escala para time
4. **Ambos falharam:** order fica em `revisao_necessaria`

### RPC proposta: `escalate_to_team`

```sql
CREATE FUNCTION escalate_to_team(p_order_id uuid)
RETURNS jsonb
-- 1. Atualiza order com flag needs_team_intervention = true
-- 2. Insere outbox: 'escalacao_time'
-- 3. Insere order_event: 'escalacao_time'
-- 4. Insere supplier_performance_event para ambos (timeout)
```

### Config

- `team_escalation_channel` em ccm_configs (Slack webhook / email / outbox tipo)
- Sem fallback automático para outro fornecedor (spec diz: "time decide")

---

## 10. Decisão de data pior

### Situação

Reserva tem `prazo_entrega_cd_dias` maior que o vencedor → data de entrega piora.

### Regra (spec)

1. Calcular nova `expected_delivery_date` com o prazo do reserva
2. Se pior que a original → `customer_acceptance_required = true` (campo já existe em `orders`)
3. Notificar cliente: "O fornecedor mudou. Nova previsão: X. Deseja manter o pedido?"
4. Cliente aceita → fluxo segue; cliente recusa → cancelamento

### Implementação

Já existe o padrão em `check_order_request_gate`:
- `customer_acceptance_required = true` quando há ajustes
- O frontend já tem tela de aceite (confirmações parciais)
- Estender para incluir cenário de "data pior"

Dentro de `promote_backup_supplier`, após ativar o reserva, recalcular a data e setar o flag se necessário.

---

## 11. Integração com gate de pagamento

### Fluxo atual

```
checkout → create_order_atomic → criarPedido
  → create_supplier_requests_for_order (status: aguardando-confirmacao)
  → fornecedor confirma (confirm_supplier_request)
  → check_order_request_gate
    → se tudo OK: order_status = 'aguardando-pagamento'
    → se ajustes: customer_acceptance_required = true
  → pagamento
    → confirm_ccm_stock_sale (se CCM ativo)
    → create_official_pos_from_requests
```

### Impacto do Bloco 2

- O gate `check_order_request_gate` já funciona com múltiplas requests (conta total vs. resolved)
- Com vencedor + reserva, a request do reserva em `aguardando_acionamento` **não deve contar** no gate
- Ajuste: `WHERE status <> 'cancelado' AND status <> 'aguardando_acionamento'`
- Quando reserva é ativada, ela entra na contagem automaticamente ao mudar para `aguardando_confirmacao`

**Risco baixo:** modificar 1 cláusula WHERE no `check_order_request_gate`.

---

## 12. Integração com estoque CCM

### Fluxo atual (`backend/lib/ccm-stock.mjs`)

1. `routeAndReserveCcmStock` verifica `ccm_stock_available` (físico - pagos - travados)
2. Itens cobertos pelo CCM → `reserve_ccm_stock` (reservation)
3. Itens não cobertos → `supplierQtyByProduct` com qty ajustada → supplier_requests
4. Pagamento → `lock_ccm_stock_for_payment` → `confirm_ccm_stock_sale`

### Impacto do Bloco 2

- O routing CCM acontece **antes** das supplier_requests
- Bloco 2 (vencedor/reserva) atua **somente nos itens que passaram para supplier flow**
- Itens 100% CCM não geram supplier_requests → não afetados
- Itens parciais (CCM cobre parte, resto vai para fornecedor): a qty do fornecedor já está ajustada em `supplierQtyByProduct`

**Interação:** nenhuma modificação no fluxo CCM. O Bloco 2 opera somente sobre o residual que vai para fornecedores.

**Flag:** `ccm_supplier_backup_enabled` (novo, separado de `ccm_stock_enabled`)

---

## 13. Schema mínimo

### Alterações em tabelas existentes

```sql
-- supplier_requests: adicionar role + novo status
ALTER TABLE supplier_requests
  ADD COLUMN role text DEFAULT 'manual'
    CHECK (role IN ('vencedor', 'reserva', 'manual'));

-- Estender CHECK de status
ALTER TABLE supplier_requests
  DROP CONSTRAINT sr_status_check,
  ADD CONSTRAINT sr_status_check CHECK (status IN (
    'aguardando_confirmacao',
    'aguardando_acionamento',  -- NOVO: reserva dormindo
    'confirmado',
    'confirmado_parcial',
    'divergencia',
    'revisao_necessaria',
    'cancelado',
    'expirado',                -- NOVO: vencedor não respondeu
    'escalado'                 -- NOVO: escalado para time
  ));

-- orders: flag de intervenção
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS needs_team_intervention boolean DEFAULT false;
```

### Nova tabela: `supplier_request_timers`

```sql
CREATE TABLE supplier_request_timers (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  supplier_request_id uuid NOT NULL REFERENCES supplier_requests(id) ON DELETE CASCADE,
  order_id           uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  timer_type         text NOT NULL CHECK (timer_type IN ('winner_timeout', 'backup_timeout')),
  t_padrao_minutes   int NOT NULL DEFAULT 45,
  t_efetivo_minutes  int NOT NULL,
  fires_at           timestamptz NOT NULL,
  fired              boolean NOT NULL DEFAULT false,
  fired_at           timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_srt_fires ON supplier_request_timers (fires_at)
  WHERE NOT fired;
CREATE INDEX idx_srt_request ON supplier_request_timers (supplier_request_id);
```

### Nova tabela: `supplier_request_ranking_snapshot`

```sql
CREATE TABLE supplier_request_ranking_snapshot (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id           uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  master_product_id  uuid NOT NULL REFERENCES master_products(id),
  winner_offer_id    uuid REFERENCES supplier_offers(id),
  winner_supplier_id text REFERENCES suppliers(id),
  winner_score       numeric(6,2),
  backup_offer_id    uuid REFERENCES supplier_offers(id),
  backup_supplier_id text REFERENCES suppliers(id),
  backup_score       numeric(6,2),
  ranking_snapshot   jsonb NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_srrs_order ON supplier_request_ranking_snapshot (order_id);
```

### Configs novas em `ccm_configs`

| Key | Scope | Default | Descrição |
|-----|-------|---------|-----------|
| `ccm_supplier_backup_enabled` | global | `false` | Feature flag master (default OFF) |
| `winner_timeout_minutes` | global | `45` | T padrão |
| `winner_timeout_min_minutes` | global | `10` | T mínimo (abaixo disso envia simultâneo) |
| `backup_timeout_minutes` | global | `30` | T do reserva após promoção |
| `team_escalation_buffer_minutes` | global | `15` | Margem de segurança para cálculo T dinâmico |

---

## 14. Migrations previstas

| # | Nome proposto | O que faz |
|---|---------------|-----------|
| 0067 | `supplier_request_backup.sql` | `role` column + novos status + `supplier_request_timers` + `supplier_request_ranking_snapshot` + `orders.needs_team_intervention` + configs + feature flag |
| 0068 | `supplier_backup_rpcs.sql` | RPCs: `create_winner_backup_requests`, `promote_backup_supplier`, `escalate_to_team`, `check_winner_timeouts` (chamada pelo cron), `fire_timer` |
| 0069 | `supplier_backup_cron.sql` | pg_cron job `check-winner-timeout` cada minuto + ajuste em `check_order_request_gate` para ignorar `aguardando_acionamento` |

**Princípio:** cada migration é idempotente (IF NOT EXISTS, ON CONFLICT DO NOTHING) e retrocompatível (defaults seguros, feature flag OFF).

---

## 15. Riscos de regressão

| # | Risco | Severidade | Mitigação |
|---|-------|-----------|-----------|
| R1 | `check_order_request_gate` conta errada com novo status | ALTA | Adicionar `aguardando_acionamento` ao WHERE de exclusão; testar com cenário "1 vencedor confirmado + 1 reserva dormindo" |
| R2 | `cancel_order_requests` cancela o reserva dormindo inadvertidamente | MÉDIA | Verificar que cancela ambos (desejado: sim, se pedido cancelado antes do timeout) |
| R3 | Concorrência: vencedor confirma enquanto cron promove reserva | ALTA | FOR UPDATE serializa; testar com `pg_sleep` simulando latência |
| R4 | `create_official_pos_from_requests` gera PO para request do reserva cancelada | MÉDIA | Já filtra por `status IN ('confirmado', 'confirmado_parcial', 'divergencia')` — reserva cancelada não entra |
| R5 | Backend `criarPedido` assume 1 supplier_id por produto | MÉDIA | Bloco 2 não muda isso — o `products.supplier_id` continua sendo o vencedor da publicação. O que muda é que no supplier_requests criamos 2 requests |
| R6 | Frontend de confirmação do fornecedor não sabe sobre `role` | BAIXA | Request do reserva só vira visível quando promovida; confirma via mesma RPC |
| R7 | Performance: ranking no momento do checkout | MÉDIA | Ranking é puro (CPU-bound), sem I/O. Para 50-200 itens/pedido, < 10ms. Se necessário, cachear ranking por 5min |
| R8 | Timer impreciso: pg_cron roda a cada minuto | BAIXA | Tolerância de ±60s é aceitável para T=45min. Especificar que T é "mínimo 45 min" |
| R9 | Flag `ccm_supplier_backup_enabled` OFF: todo o novo código deve ser bypass transparente | ALTA | Padrão: `role='manual'`, sem timers, sem promoção. Gate funciona igual |

---

## 16. Plano incremental completo

### Fase 1 — Schema + RPCs (puro SQL, testável sem frontend)

**Etapa 1.1:** Migration 0067 — schema
- Adicionar `role`, novos status, tabelas `supplier_request_timers` e `supplier_request_ranking_snapshot`
- `orders.needs_team_intervention`
- Configs + feature flag `ccm_supplier_backup_enabled = false`
- Aplicar no Supabase DEV

**Etapa 1.2:** Migration 0068 — RPCs
- `create_winner_backup_requests(order_id, winner_data, backup_data)` — cria par de requests + timer
- `promote_backup_supplier(winner_request_id)` — atômico: expira vencedor, ativa reserva
- `escalate_to_team(order_id)` — flag + outbox
- `check_winner_timeouts()` — scan e fire de timers expirados

**Etapa 1.3:** Migration 0069 — cron + gate fix
- pg_cron `check-winner-timeout`
- Ajustar `check_order_request_gate` para excluir `aguardando_acionamento`

**Validação Fase 1:** testes SQL puros (10 cenários mínimos via RPC direto)

### Fase 2 — Backend (pedido.mjs + novo módulo)

**Etapa 2.1:** `backend/lib/supplier-backup.mjs`
- Função `computeWinnerBackup(itens, oiMap)`: chama ranking, calcula T_efetivo
- Retorna `{winner, backup, t_efetivo}` por master_product_id

**Etapa 2.2:** Integrar em `criarPedido`
- Se `ccm_supplier_backup_enabled = true`:
  - Em vez de `create_supplier_requests_for_order`, chamar `create_winner_backup_requests`
- Se `false`: fluxo atual inalterado

**Etapa 2.3:** Outbox handler para notificação de reserva ativada

**Validação Fase 2:** testes node:test (8 cenários)

### Fase 3 — Frontend + UX

**Etapa 3.1:** Painel compras: indicador de role (vencedor/reserva) na lista de requests
**Etapa 3.2:** Timeline do pedido: eventos de promoção e escalação
**Etapa 3.3:** Cliente: tela de "data pior" (reusar padrão `customer_acceptance_required`)
**Etapa 3.4:** Admin: configuração de T padrão, T mínimo, feature flag

**Validação Fase 3:** browser + E2E

---

## 17. Testes necessários

### SQL (Fase 1) — via RPC direto no Supabase

| # | Cenário | Validação |
|---|---------|-----------|
| T1 | Vencedor confirma antes de T | Reserva cancelada automaticamente. Gate avança. |
| T2 | Vencedor não responde em T | promote_backup_supplier executa. Reserva ativada. Timer do reserva criado. |
| T3 | Vencedor e reserva não respondem | Escalação para time. `needs_team_intervention = true`. |
| T4 | Vencedor confirma NO MESMO INSTANTE do timeout | Lock serializa. Se confirmou primeiro: reserva cancelada. Se promote primeiro: vencedor recebe erro "expirado". |
| T5 | Reserva confirma parcial | `confirmado_parcial` + `customer_acceptance_required` (fluxo existente). |
| T6 | Data pior com reserva | `customer_acceptance_required = true` + notificação "data mudou". |
| T7 | Pedido cancelado antes do timeout | `cancel_order_requests` cancela ambos. Timers ficam `fired=false` mas sem efeito. |
| T8 | Flag OFF: fluxo idêntico ao atual | Nenhum role, nenhum timer, gate funciona igual. |
| T9 | 100% CCM: nenhuma supplier_request criada | Bloco 2 não interfere. |
| T10 | Misto CCM + fornecedor | CCM cobre parte, resto vai para vencedor/reserva. |

### Backend (Fase 2) — node:test

| # | Cenário | Validação |
|---|---------|-----------|
| T11 | `computeWinnerBackup` com ranking normal | Retorna vencedor (pos 1) + reserva (pos 2) + T_efetivo |
| T12 | Ranking ambíguo | Ambos simultaneamente (T_efetivo = 0) |
| T13 | Só 1 fornecedor para o produto | Vencedor = único, sem reserva |
| T14 | T dinâmico: cutoff do vencedor em 30min | T_efetivo reduzido; se < T_minimo, envio simultâneo |
| T15 | Integração: `criarPedido` com flag ON | `create_winner_backup_requests` chamada em vez de `create_supplier_requests_for_order` |
| T16 | Integração: `criarPedido` com flag OFF | Fluxo idêntico, `create_supplier_requests_for_order` chamada |
| T17 | Outbox: notificação de promoção do reserva | Evento correto no outbox |
| T18 | Outbox: notificação de escalação | Evento correto no outbox |

### Frontend (Fase 3)

| # | Cenário | Validação |
|---|---------|-----------|
| T19 | Painel compras: request com role "vencedor" | Badge/indicador visual correto |
| T20 | Painel compras: request com role "reserva" dormindo | Aparece como "aguardando vencedor" |
| T21 | Timeline: promoção de reserva | Evento visível com timestamp |
| T22 | Cliente: data pior aceita | Fluxo avança para pagamento |
| T23 | Cliente: data pior recusada | Cancelamento self-service |
| T24 | Admin: configurar T padrão | Salva em ccm_configs, próximo pedido usa novo valor |
| T25 | Admin: ligar/desligar feature flag | Toggle funciona, próximo pedido usa fluxo correto |

### Regressão

| # | Cenário | Validação |
|---|---------|-----------|
| T26 | Pedido normal (flag OFF): checkout → confirmação → pagamento → PO | Fluxo completo sem quebra |
| T27 | Pedido com múltiplos fornecedores (flag OFF) | Funciona como antes |
| T28 | Cancelamento pré-pagamento | `cancel_order_requests` cancela tudo (vencedor + reserva se houver) |
| T29 | Stock CCM + fornecedor misto | CCM routing + supplier_requests ambos corretos |
| T30 | Typecheck + build | Zero erros |

---

## Resumo de decisões-chave

| Decisão | Escolha | Alternativa descartada | Razão |
|---------|---------|----------------------|-------|
| Timer | pg_cron a cada minuto | Outbox com scheduled_at | Padrão já estabelecido (0064), precisão melhor |
| Feature flag | `ccm_supplier_backup_enabled` separada | Reusar `ccm_stock_enabled` | Conceitos independentes |
| Novo status | `aguardando_acionamento` + `expirado` + `escalado` | Reusar `cancelado` para todos | Semântica distinta, auditoria melhor |
| Tabela de timers | Separada (`supplier_request_timers`) | Coluna em supplier_requests | Permite múltiplos timers por request, histórico limpo |
| Ranking snapshot | Tabela separada | Coluna jsonb em orders | Consulta mais fácil, não infla a tabela orders |
| Claim atômico | FOR UPDATE em ambas requests | Advisory lock | FOR UPDATE é o padrão do projeto, mais simples |
| Data pior | Reusar `customer_acceptance_required` | Nova flag | Campo já existe e o frontend já suporta |

---

**FIM DA AUDITORIA — Aguardando aprovação para iniciar implementação.**
