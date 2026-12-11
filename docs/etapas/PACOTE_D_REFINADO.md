# PACOTE D — ARQUITETURA REFINADA

**Data:** 2026-12-07  
**Branch:** `feature/pedro`  
**Migrations aplicadas:** até 0097  
**Flags:** TODAS OFF  
**Status:** `AGUARDANDO DECISÕES FINAIS`

---

## 1. CLASSIFICAÇÃO FISCAL

**Correção:** Fiscal NÃO será automatizado no Pacote D. Reclassificado como **BLOQUEADO POR VALIDAÇÃO FISCAL**.

**Situação atual:**
- Tabela `fiscal_documents` existe (migration 0039) com adapter Uniplus DAV
- Flag `ccm_fiscal_dav_enabled` = OFF
- DAV (Documento Auxiliar de Venda) é emitido via Uniplus — sistema externo, manual
- NÃO existe NF-e, NÃO existe integração SEFAZ, NÃO existe CFOP/NCM no schema

**Regra para go-live:**
- Fiscal = processo 100% manual fora do sistema
- O campo `fiscal_documents.status` pode ser usado pelo operador para registrar "DAV emitido" após emissão manual no Uniplus
- Nenhuma migration, nenhum backend, nenhuma automação fiscal no Pacote D
- **D4 = BLOQUEADO**: só implementar quando contador definir obrigações (NF-e vs DAV vs isenção), CFOP, e momento de emissão

**Decisão pendente:** contador (item 17).

---

## 2. CONDIÇÃO REAL DE ORDER CLOSE

**Correção:** O timer de 24h é removido. Fechamento por condições lógicas.

**Situação atual (código):**
- `archiveOrder()` em `actions.ts:278` → UPDATE cru para `arquivados`, ZERO validações
- `moveOrder()` em `actions.ts:224` → checa apenas FLUXO (`pagos → arquivados`)
- `cleanupOrders()` em `actions.ts:345` → archiva `pagos` com `updated_at < 24h`. Sem outras condições
- Trigger 0055 → promove order para `pagos` quando todos shipments são terminais. Nunca seta `arquivados`

**Condição proposta para `order_close_eligible` (RPC):**
```
TODAS as condições devem ser TRUE:
1. order_status = 'pagos'
2. ALL shipments IN ('entregue', 'cancelado') com pelo menos 1 'entregue'
3. ALL order_items.fulfillment_status IN ('atendido', 'cancelado')
4. ZERO refunds com status IN ('pending', 'processing', 'uncertain')
5. ZERO operational_exceptions com resolution_status IN ('open', 'investigating')
6. card_captured_amount confirmado (se pagamento cartão)
7. fiscal_status conforme decisão do contador (inicialmente: ignorado)
```

**Ausente no código:** condições 3–7 não são verificadas em nenhum path de archive. Isso é o gap principal do D1.

**Decisão pendente:** condição fiscal (item 17).

---

## 3. EVIDÊNCIA SOBRE PESÁVEIS ATIVOS

**Resultado da auditoria: NÃO EXISTE o conceito de pesáveis no sistema.**

**Evidência:**
- Enum `sale_mode` (migration 0016): `por_unidade | embalagem_fechada | unidade_e_caixa | nao_vender`
- NÃO existe `peso_variavel`, `pesavel`, ou qualquer modo baseado em peso
- Zero código de reconciliação de peso (`actual_weight`, `expected_weight`, `pesagem`, `balanca` = 0 matches em todo o codebase)
- Zero integração com balança
- `criarPedido` (pedido.mjs) NÃO checa `sale_mode` — o único guard é o filtro `nao_vender` no catálogo

**Conclusão:** Pesáveis NÃO é um bloqueador de produção porque o modo **simplesmente não existe**. Se a Multigiro quiser vender por peso no futuro, será um Pacote separado (novo sale_mode + UI de pesagem + reconciliação pós-entrega).

**D2 (pesáveis) ELIMINADO da divisão.** Não há nada para implementar.

---

## 4. FLUXO CANÔNICO: SHORTAGE PÓS-PAGAMENTO → PACOTE C

**Situação atual (auditada em código):**

```
completeReceiving(sessionId)                       [receiving.mjs:121]
  → computa shortages como DADOS (items.filter(expected > received))
  → retorna {allocations, shortages, damages} ao caller
  → NÃO persiste exceções
  → NÃO chama Pacote C

confirmAllocation(sessionId, allocations, actorId)  [receiving.mjs:325]
  → chama confirm_allocation_atomic RPC             [migration 0053]
  → Phase A: adiciona accepted_qty em ccm_inventory
  → Phase B: deduz alocações de ccm_inventory
  → Phase C: promove shipments para 'preparando'
  → Phase D: cria operational_exceptions (shortage/damage)
  → NÃO ajusta campos financeiros (line_centavos, unit_price = intocados)
  → NÃO chama create_refund_obligation, auto_detect_refund_due, compute_refund_due
```

**Gap confirmado:** ZERO código conecta shortage de recebimento ao Pacote C.

**Fluxo canônico proposto (D1):**

```
1. completeReceiving computa shortage (já existe)
2. confirmAllocation persiste operational_exception (já existe)
3. NOVO: após confirmAllocation, se exception.type = 'shortage':
   a. operador Compras revisa exceção na UI
   b. operador decide: "complementar" ou "reduzir pedido"
   c. Se REDUZIR:
      - Ajustar order_items.qty (não line_centavos — recalcular)
      - Recalcular line_centavos = new_qty × unit_price
      - Chamar auto_detect_refund_due(order_id) [Pacote C já existe]
      - Se refund_due > 0 → create_refund_obligation automático
      - Marcar exception como 'resolved'
   d. Se COMPLEMENTAR:
      - Criar nova supplier_request para o delta
      - Exception fica 'aguardando_complemento'
      - Quando complemento chega e é alocado → resolve exception
      - Se complemento falha/timeout → volta para decisão (c)
4. Irrevogabilidade: a decisão de reduzir é irrevogável após create_refund_obligation
```

**Campos alterados na redução:**
- `order_items.qty` → new_qty
- `order_items.line_centavos` → recalculado (qty × unit_price)
- `orders.total_centavos` → recalculado (SUM de line_centavos + freight)
- `refunds.amount_centavos` → diferença do total original

**Decisão pendente:** Complemento antes de refund? (item 16). Regra comercial — o owner decide.

---

## 5. REGRA RECEIVING vs INVENTORY

**Auditoria confirmou: recebimento CAN leak para estoque livre.**

**Mecanismo em `confirm_allocation_atomic` (migration 0053):**
- Phase A: adiciona TODA `accepted_qty` em `ccm_inventory.quantity` (estoque físico geral)
- Phase B: deduz as alocações do admin de `ccm_inventory.quantity`
- Se admin aloca MENOS que o recebido → diferença fica como estoque livre
- Isso é by design para surplus/leftover

**O problema não é o surplus.** É que:
1. Nenhuma validação garante que o admin alocou pelo menos a quantidade vinculada aos pedidos do PO
2. `stock_reservations` (migration 0064, flag OFF) é um sistema SEPARADO e DESCONECTADO — nunca é escrito pelo fluxo de recebimento
3. Os dois sistemas de estoque (`ccm_inventory` e `stock_reservations`) não se cruzam

**Regra para D1:**
- `confirm_allocation_atomic` deve validar: `SUM(allocations para order_items do PO) >= MIN(accepted_qty, originally_ordered_qty)` antes de liberar surplus
- Enquanto `ccm_stock_enabled = false`, o surplus é inofensivo (ninguém compra via stock_reservations)
- Quando o flag ligar: **bridge entre confirm_allocation e stock_reservations é obrigatório**

**Verificado:** `src/lib/data/catalog.ts` tem ZERO referências a `ccm_inventory` — o catálogo público NÃO exibe estoque do CD. A disponibilidade para o cliente vem de `stock_reservations` e ofertas de fornecedor. Logo **não há leak para o cliente**.

**Risco atual:** BAIXO (flag OFF, catálogo não usa ccm_inventory). Bridge é prerequisite para ligar `ccm_stock_enabled`.

---

## 6. MVP PROOF OF DELIVERY / PICKUP

**Colunas existentes em `order_shipments` (migration 0032/0035):**
- `delivered_at` (timestamptz) — já setado por trigger quando status → 'entregue'
- `shipped_at` (timestamptz) — já setado quando status → 'enviado'
- `assigned_to` (uuid) — entregador atribuído

**Colunas AUSENTES para proof of delivery:**

| Campo | Delivery | Retirada | Obrigatório? |
|-------|----------|----------|-------------|
| `delivered_by` (uuid) | quem entregou | N/A | Sim |
| `recipient_name` (text) | quem recebeu | N/A | Recomendado |
| `proof_photo_path` (text) | foto no storage | N/A | Opcional |
| `pickup_code` (text) | N/A | PIN gerado na criação | Sim |
| `pickup_confirmed_at` (timestamptz) | N/A | timestamp | Sim |
| `pickup_confirmed_by` (uuid) | N/A | operador | Sim |

**Migration necessária:** Sim, 3–6 colunas em `order_shipments` + geração de `pickup_code` em `create_order_atomic` para `delivery_method = 'pickup'`.

---

## 7. ESCOPO MÍNIMO DE DEVOLUÇÃO PARA GO-LIVE

**Devolução = processo 100% manual no go-live.**

Fluxo:
1. Cliente reporta problema → admin registra `operational_exception` type='devolucao'
2. Cliente devolve fisicamente no CD
3. Operador confirma recebimento físico → resolve exception
4. Se produto retornado ao estoque: operador registra `inventory_movement` type='return'
5. Se reembolso: operador usa fluxo existente do Pacote C (`create_refund_obligation`)

**Não implementar no Pacote D:**
- Formulário de solicitação de devolução pelo cliente
- Logística reversa automatizada
- Tracking de devolução
- SLA / prazo automático
- Crédito em carteira (store credit)

**Pós-go-live:** sistema completo de RMA (Return Merchandise Authorization) com self-service, tracking, SLA.

---

## 8. CLASSIFICAÇÃO PACKING SLIP (ROMANEIO)

**Situação atual:** Zero código. Nenhuma migration, nenhum template, nenhuma referência no codebase (0 matches para "romaneio", "packing_slip").

**Classificação:**

| Nível | Descrição |
|-------|-----------|
| **Recomendado para go-live** | PDF simples listando itens do shipment (nome, qty, peso se aplicável), gerado na transição `pronto_para_envio` |
| Obrigatório? | NÃO — entrega pode funcionar sem romaneio impresso se operação for pequena |
| Pós-go-live | Versão com código de barras, conferência no entregador, integração com balança |

**Se implementar (recomendado):**
- Backend: função pura que recebe shipment + order_items → gera HTML/PDF
- Sem migration (é um relatório gerado, não uma entidade de dados)
- Sem template Meta/WhatsApp — romaneio é interno

---

## 9. NOTIFICAÇÕES ESSENCIAIS

**Apenas 4 notificações são essenciais para go-live:**

| # | Evento | Canal | Mecanismo |
|---|--------|-------|-----------|
| 1 | Pedido pronto para retirada | WhatsApp template existente | outbox → template `pedido_pronto_retirada` |
| 2 | Pedido saiu para entrega | WhatsApp template a criar | outbox → trigger na transição shipment `enviado` |
| 3 | Pedido entregue | WhatsApp template a criar | outbox → trigger na transição shipment `entregue` |
| 4 | Problema exigindo ação do cliente | WhatsApp texto livre ou template | outbox → quando exception precisa de decisão do cliente |

**Mecanismo:** Usar `outbox_events` existente (migration 0085). Trigger no shipment status change insere evento → polling do backend processa → envia via provider WhatsApp.

**Sem migration para notificações.** Templates são configurados no Meta Business (externo). Código de envio é backend-only.

---

## 10. CONCLUSÃO SOBRE PICKING RACE

**Auditoria confirmou: race condition EXISTE mas é de baixa severidade.**

**RPC `mark_item_picked`** (migration 0045, linha 228):
- Sem `SELECT FOR UPDATE`
- `picked_qty` é overwrite direto (`SET picked_qty = p_picked_qty`), não increment
- Sem CHECK constraint `picked_qty <= qty`
- Qualquer user `operacao` pode picar qualquer item de qualquer shipment `preparando`
- Dois pickers simultâneos → last-write-wins (silencioso)

**Risco real:** Baixo no MVP (operação pequena, provavelmente 1–2 separadores). Mas over-picking é possível (picked_qty > qty) sem nenhum guard.

**Fix mínimo para D1 (2 alterações, mesma migration):**
1. `ALTER TABLE order_items ADD CONSTRAINT order_items_picked_qty_check CHECK (picked_qty IS NULL OR picked_qty <= qty);`
2. Na RPC `mark_item_picked`: adicionar `WHERE picked_by IS NULL OR picked_by = v_caller_id` ao UPDATE

---

## 11. CONDIÇÃO DE REALIZED RESULT (`financially_closed`)

**Definição:** um pedido é `financially_closed` quando NÃO existe nenhuma obrigação financeira incerta.

**Condição:**
```sql
financially_closed(order_id) = TRUE quando:
  1. ZERO refunds com status IN ('pending', 'processing', 'uncertain')
  2. ZERO operational_exceptions com resolution_status IN ('open', 'investigating')
     E tipo que pode ter impacto financeiro (shortage, damage, devolucao)
  3. Se cartão: card_captured_amount_centavos = amount esperado
     (captura total confirmada, sem partial capture pendente)
  4. ZERO freight_allocations com status pendente para o pedido
  5. ZERO complement rounds abertos (fulfillment_status != 'complemento_pendente'
     em nenhum order_item)
```

**Fórmula de resultado realizado:**
```
resultado_realizado =
  SUM(order_items.line_centavos)                    -- receita dos itens
  - SUM(refunds.amount_centavos WHERE completed)    -- devoluções efetivadas
  - SUM(freight_allocations.amount_centavos)         -- custo de frete rateado
  - SUM(credit_ledger.amount WHERE movement_type='used')  -- créditos usados
  + orders.freight_centavos                          -- frete cobrado do cliente
```

**Implementação:** RPC `compute_realized_result(p_order_id)` que retorna o cálculo somente se `financially_closed = TRUE`, senão retorna NULL com array de bloqueios.

---

## 12. REGRA DE FREIGHT APÓS SHORTAGE

**Auditoria do sistema de freight:**
- `freight_allocations` (migration 0076): ratreia custo de frete do fornecedor rateado por pedido
- `orders.freight_centavos`: frete cobrado ao cliente (definido no checkout, fixo)
- `order_shipments.freight_centavos`: frete por shipment

**Regra proposta: NÃO recalcular frete automaticamente após shortage.**

Motivos:
1. O frete do fornecedor (`freight_allocations`) é definido por PO e não muda retroativamente porque chegaram menos unidades
2. O frete cobrado ao cliente foi aceito no checkout — alterar seria confuso
3. Se o shortage elimina um shipment inteiro (todos itens daquele fornecedor = 0), o `freight_centavos` do shipment cancelado pode ser zerado
4. Reembolso de frete ao cliente = decisão comercial manual, não automática

**Para D1:** Se shipment cancelado por shortage total → frete do shipment deve ser incluído no cálculo de refund_due. Caso contrário, frete intocado.

**Decisão pendente:** "O frete cobrado ao cliente deve ser devolvido proporcionalmente ao shortage?" (item 16).

---

## 13. NECESSIDADE REAL DE NOVA ETAPA DO SUPPLIER PO

**Fluxo atual do PO (auditado):**

```
Pré-pagamento:
  supplier_requests → fornecedor confirma (supplier_confirmation_status)
    → statuses: aguardando_confirmacao_fornecedor | confirmado |
                confirmado_parcial | divergencia | revisao_necessaria
  → cliente aceita ajustes → pagamento

Pós-pagamento:
  confirmarPedidoPago → create_official_pos_from_requests
    → supplier_purchase_orders criados com status padrão

Recebimento:
  receiving_session → receiving_items → confirm_allocation_atomic
```

**A confirmação do fornecedor (migration 0057) é PRÉ-pagamento.** Depois do pagamento, o PO oficial é criado e enviado. A questão: o fornecedor precisa confirmar de novo o PO oficial?

**Resposta: NÃO para go-live.**

Motivos:
1. A confirmação pré-pagamento já garantiu disponibilidade e preço
2. O PO oficial tem exatamente os mesmos itens/quantidades confirmados
3. Uma segunda confirmação duplicaria o fluxo sem valor agregado
4. O recebimento (receiving) já é a "confirmação de facto" — se chegou diferente, shortage/damage são registrados

**Para go-live:** `sent` é suficiente. O PO é criado, fornecedor notificado, próximo passo = recebimento.

**Pós-go-live:** se o volume justificar, adicionar aceite digital do PO oficial no portal.

---

## 14. NOVA DIVISÃO D1 / D2 / D3 / D4

### D1 — FECHAMENTO OPERACIONAL MÍNIMO (go-live gate)

| # | Item | Migration? | Tipo |
|---|------|-----------|------|
| 1 | RPC `order_close_eligible` (condições lógicas) | Sim | SQL |
| 2 | Substituir `cleanupOrders` pelo RPC com condições | Não | Backend |
| 3 | Picking race fix (CHECK + WHERE guard) | Sim (mesma) | SQL |
| 4 | Proof of delivery MVP (colunas + pickup_code) | Sim (mesma) | SQL |
| 5 | Shortage → Pacote C bridge (exception → auto_detect_refund_due) | Sim (mesma) | SQL + Backend |
| 6 | Devolução manual (exception type='devolucao') | Não | Backend/UI |
| 7 | 4 notificações essenciais (pronto, saiu, entregue, problema) | Não | Backend |
| 8 | Packing slip recomendado (PDF gerado) | Não | Backend |

**Total migrations D1: 1 (uma única migration com todos os DDL)**

### D2 — RESULTADO REALIZADO (pós go-live imediato)

| # | Item | Migration? | Tipo |
|---|------|-----------|------|
| 1 | RPC `financially_closed(order_id)` | Sim | SQL |
| 2 | RPC `compute_realized_result(order_id)` | Sim (mesma) | SQL |
| 3 | Auto-archive: cron que archiva orders `financially_closed` | Sim (mesma) | SQL |
| 4 | Admin UI: resultado do pedido (receita - custos - reembolsos) | Não | Frontend |

**Total migrations D2: 1**

### D3 — HARDENING PÓS-GO-LIVE

| # | Item | Migration? |
|---|------|-----------|
| 1 | Receiving ↔ stock_reservations bridge (quando flag ligar) | Sim |
| 2 | Sistema de devoluções completo (RMA, self-service, tracking) | Sim |
| 3 | Rastreio de entrega externo (integração transportadora) | Sim |
| 4 | Packing slip com código de barras + conferência | Não |
| 5 | Dashboard operacional (tempo médio, SLA, performance) | Não |
| 6 | Credit UI (saldo de crédito do cliente, extrato) | Sim |
| 7 | Notificações avançadas (promoção, recompra, NPS) | Não |

### D4 — BLOQUEADO POR VALIDAÇÃO FISCAL

| # | Item | Depende de |
|---|------|-----------|
| 1 | Definição do momento de emissão (separação? entrega? pagamento?) | Contador |
| 2 | NF-e vs DAV vs isenção — qual documento | Contador + legislação |
| 3 | CFOP / NCM / CST para cada produto | Contador |
| 4 | Integração SEFAZ ou API de emissão | Escolha de provider |
| 5 | Cancelamento fiscal / carta de correção | Contador |

**D4 NÃO TEM PRAZO. Depende 100% de definição contábil/fiscal.**

---

## 15. MIGRATIONS REALMENTE NECESSÁRIAS

### D1: UMA migration (`0098_operational_close.sql`)

Conteúdo:
1. CHECK constraint: `order_items.picked_qty <= qty`
2. Guard no `mark_item_picked`: WHERE `picked_by IS NULL OR picked_by = caller`
3. Colunas proof of delivery: `delivered_by`, `recipient_name`, `proof_photo_path`
4. Colunas pickup: `pickup_code`, `pickup_confirmed_at`, `pickup_confirmed_by`
5. Geração de `pickup_code` em `create_order_atomic` (delivery_method = 'pickup')
6. RPC `order_close_eligible(p_order_id)` → boolean + motivo
7. RPC `resolve_shortage_to_refund(p_exception_id, p_action)` → bridge para Pacote C

### D2: UMA migration (`0099_realized_result.sql`)

Conteúdo:
1. RPC `financially_closed(p_order_id)` → boolean + array de bloqueios
2. RPC `compute_realized_result(p_order_id)` → record com breakdown
3. pg_cron job: auto-archive orders WHERE `financially_closed AND pagos AND age > X`

### NÃO criar migration para:
- Templates de notificação (são config no Meta Business)
- Packing slip (relatório gerado, não entidade)
- Dashboard (apenas queries de leitura)
- Devolução manual (usa `operational_exceptions` existente)
- Nada fiscal (D4 bloqueado)

**Total: 2 migrations para D1+D2.**

---

## 16. DECISÕES QUE DEPENDEM DO OWNER

| # | Decisão | Opções | Impacto |
|---|---------|--------|---------|
| 1 | **Shortage: complementar antes de reduzir?** | (A) Sempre tentar complemento primeiro, timeout X dias, depois reduz. (B) Operador escolhe imediatamente. (C) Reduzir direto, sem complemento. | Define o fluxo do item 4 |
| 2 | **Frete: devolver proporcionalmente ao shortage?** | (A) Sim, proporcional. (B) Não, frete fixo. (C) Só se shipment inteiro cancelado. | Impacta cálculo de refund_due |
| 3 | **Packing slip: implementar para go-live?** | (A) Sim, PDF simples. (B) Não, go-live sem romaneio. | Se A: +1 função backend, sem migration |
| 4 | **Auto-archive: após quanto tempo de financially_closed?** | (A) 7 dias. (B) 30 dias. (C) Nunca auto — só manual. | Impacta cron do D2 |
| 5 | **Picking: um separador por shipment?** | (A) Sim, atribuir separador ao shipment (1 coluna). (B) Não, qualquer operação pode picar qualquer item (fix apenas com CHECK). | Se A: +1 coluna na migration |
| 6 | **Devolução: registrar exception manualmente é suficiente para go-live?** | (A) Sim. (B) Preciso de um form mínimo para o admin. | Se B: +1 rota admin |
| 7 | **Notificação "problema exigindo ação": como chega ao cliente?** | (A) WhatsApp texto livre do operador. (B) Template parametrizado. (C) Nenhuma — cliente liga. | Se B: +1 template Meta |

---

## 17. DECISÕES QUE DEPENDEM DO CONTADOR

| # | Decisão | Por que é bloqueante para D4 |
|---|---------|------------------------------|
| 1 | **Momento de emissão do documento fiscal** — na separação, no envio, na entrega, ou no pagamento? | Define quando chamar o serviço fiscal e se bloqueia a transição de status |
| 2 | **Tipo de documento** — DAV (já modelado), NF-e, cupom fiscal, ou isento? | DAV está modelado; NF-e precisa de SEFAZ; cupom precisa de ECF |
| 3 | **CFOP de cada operação** — venda para consumidor final dentro do estado, fora do estado, com ST? | Sem CFOP não há como gerar documento válido |
| 4 | **NCM dos produtos** — já está no catálogo ou precisa ser importado? | Campo pode já existir nos dados do fornecedor |
| 5 | **Cancelamento fiscal** — se pedido é cancelado/devolvido após emissão, qual procedimento? Carta de correção, NF-e de devolução, estorno? | Define se o cancel flow precisa de integração fiscal |

**Nenhuma dessas decisões impede o go-live de D1/D2/D3.** O Pacote D4 fica bloqueado até que o contador defina. O sistema funciona sem fiscal para validação operacional — a emissão manual no Uniplus continua como hoje.

---

## 18. GO-LIVE GATE FINAL

Condições binárias. Todas devem ser TRUE para go-live:

### Obrigatórias (bloqueia go-live se FALSE)

| # | Condição | Status atual |
|---|----------|-------------|
| 1 | `order_close_eligible` RPC implementado e testado | FALSE — não existe |
| 2 | Picking CHECK constraint aplicado | FALSE — não existe |
| 3 | Proof of delivery MVP (colunas + pickup_code) implementado | FALSE — colunas ausentes |
| 4 | Shortage → Pacote C bridge funcional | FALSE — gap confirmado |
| 5 | 4 notificações essenciais configuradas e testadas | FALSE — 0/4 implementadas |
| 6 | Devolução manual documentada como SOP | FALSE — sem procedimento |
| 7 | `cleanupOrders` desabilitado ou substituído por close gate | FALSE — 24h timer ativo |
| 8 | Todos os flags A/B/C ligados e validados em staging | Parcial — C validado, A/B não testados integrados |
| 9 | Um pedido completo (criar → pagar → receber → separar → entregar → fechar) executado em staging | FALSE |
| 10 | Backup do banco antes de go-live | FALSE |

### Recomendadas (não bloqueia, mas risco operacional)

| # | Condição | Status atual |
|---|----------|-------------|
| 11 | Packing slip implementado | FALSE |
| 12 | Separador atribuído por shipment | FALSE |
| 13 | Received↔stock_reservations bridge (se `ccm_stock_enabled` = true) | N/A (flag OFF) |

### Pós-go-live (não impede operação)

| # | Item |
|---|------|
| 14 | `financially_closed` + resultado realizado (D2) |
| 15 | Auto-archive com cron (D2) |
| 16 | Sistema de devoluções completo (D3) |
| 17 | Rastreio externo (D3) |
| 18 | Integração fiscal (D4) |
| 19 | Dashboard operacional (D3) |
| 20 | Credit UI (D3) |

---

## STATUS FINAL

```
PACOTE D — ARQUITETURA REFINADA, AGUARDANDO DECISÕES FINAIS
```

**Próximos passos:**
1. Owner responde as 7 decisões do item 16
2. Contador responde as 5 decisões do item 17 (não bloqueia D1/D2/D3)
3. Após respostas do owner → implementar D1 (1 migration + backend + UI)
4. Após D1 validado → go-live gate check
5. D2 pode ser implementado em paralelo ou logo após go-live
6. D3 é backlog priorizado
7. D4 espera o contador

**NÃO implementado. NÃO criado migration. NÃO executado db push.**
