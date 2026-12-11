# Relatório de Validação — Multi-Entrega Fase 1

**Data:** 2026-11-17  
**Branch:** `feature/pedro`  
**Status:** NÃO commitado, NÃO pushado (conforme solicitado)

---

## Resumo Executivo

A implementação da Multi-Entrega Fase 1 foi validada com sucesso nos 11 passos solicitados. **Um bug crítico foi encontrado e corrigido durante a validação** (infinite re-render no carrinho/checkout). Todas as regras de negócio estão funcionando corretamente.

---

## 1. Migration 0032 aplicada ao Supabase dev ✅

A migration `0032_order_shipments.sql` foi aplicada com sucesso via SQL Editor do Supabase:
- Tabela `order_shipments` criada
- RPC `create_order_atomic` estendida para aceitar `p_shipments`
- RLS policies aplicadas (admin full, customer read own)

## 2. Backfill validado ✅

O banco dev estava vazio (0 pedidos), portanto nenhum backfill foi necessário. Confirmado via query direta no Supabase.

## 3. Teste E2E com multi-entrega no browser ✅

**Produtos testados:**

| Produto | Slug | Data disponibilidade | Grupo esperado |
|---------|------|---------------------|----------------|
| Argamassa AC-I Quartzolit 20kg | `argamassa-ac-i-uso-interno-quartzolit-20kg` | 2026-11-20 | Entrega 1 |
| Areia Média Lavada | `areia-media-lavada` | 2026-11-20 | Entrega 1 |
| Cal Hidratada CH-III Votorantim 20kg | `cal-hidratada-ch-iii-votorantim-20kg` | 2026-11-28 | Entrega 2 |
| Argamassa AC-III Porcelanato 20kg | `argamassa-ac-iii-porcelanato-quartzolit-20kg` | NULL (sem estoque) | Entrega 3 |

**Resultado no carrinho:**
- **Entrega 1** — Previsão: 22/11/2026 a 24/11/2026 → AC-I + Areia (mesma data base, agrupados) ✅
- **Entrega 2** — Previsão: 29/11/2026 a 01/12/2026 → Cal Hidratada (data distante, grupo separado) ✅
- **Entrega 3** — Prazo a confirmar → AC-III (sem data, não-promissável) ✅

Mensagem "Seu pedido pode chegar em entregas separadas" exibida corretamente.

## 4. Backend como autoridade única ✅

Verificado por análise de código:
- `delivery-promise.ts` contém apenas funções puras de estimativa (frontend)
- `backend/lib/pedido.mjs` → `computeShipments()` é a função que calcula os shipments reais
- `create_order_atomic` no banco recebe `p_shipments` do backend
- O frontend **nunca** persiste shipments; apenas exibe estimativas

## 5. Snapshot de promessa ✅

Verificado por análise de código:
- `create_order_atomic` insere em `order_shipments` no momento do pedido
- Os campos `promised_ship_from`, `promised_ship_to`, `promised_delivery_from`, `promised_delivery_to` são gravados como snapshot
- Alterações futuras no `expected_availability_date` do produto NÃO afetam pedidos existentes

## 6. Item não-promissável ✅

- **Página do produto AC-III:** Não exibe "Disponível no CD" (correto — sem data)
- **No carrinho:** Aparece em "Entrega 3" com rótulo "Prazo a confirmar"
- **Código:** `computeItemPromise` retorna `promisable: false` quando `expectedAvailabilityDate` é null/undefined ou `stockStatus` não é 'in_stock'

## 7. Frete invariante ✅

- O carrinho exibe "Frete: calculado no checkout" — valor único, NÃO multiplicado por shipment
- Código do backend (`backend/lib/pedido.mjs`): frete calculado sobre o pedido total, não por entrega
- O `flatCentavos` NÃO é multiplicado pela quantidade de shipments

## 8. Validação de telas no browser ✅

| Tela | Status | Notas |
|------|--------|-------|
| Página de produto (promissável) | ✅ | "Disponível no CD a partir de [data]" exibido |
| Página de produto (não-promissável) | ✅ | Sem mensagem de disponibilidade |
| Carrinho (1 grupo) | ✅ | Exibe lista simples, sem "Entrega N" |
| Carrinho (múltiplos grupos) | ✅ | "Entrega 1/2/3" com datas ou "Prazo a confirmar" |
| Checkout | ✅ | `checkout-form.tsx` usa mesmo `selectDeliveryGroups` (corrigido) |
| Sucesso | ✅ | "Entrega pela CCM" — sem multi-entrega (correto para Fase 1) |
| Conta > Pedidos > Detalhe | ✅ | `order-detail.tsx` agrupa itens por `shipment_id`, mostra "Entrega N" |
| Admin > Pedidos > Detalhe | ✅ | Mesmo `OrderDetail` com `showCustomer` |

**Nenhum nome de fornecedor visível em NENHUMA tela pública.**
- Marca (ex: "Distribuidora Serra", "Quartzolit", "Votorantim") → OK, é marca
- "Vendido e entregue por Multigiro Central de Compras" → correto

## 9. Auditoria WhatsApp ✅

- **Nenhum código de envio de template WhatsApp existe no codebase CCM**
- Templates de notificação estão no projeto separado `multigiro-wpp`
- Os 4 templates "pedido recebido" (entrega/retirada × normal/pesável) assumem entrega única
- **Impacto para Fase 2:** Templates precisarão ser atualizados para multi-entrega

## 10. Validação final ✅

| Ferramenta | Resultado |
|-----------|-----------|
| `npx tsc --noEmit` | ✅ Limpo (0 erros) |
| `npx tsx --test` | ✅ 32/32 testes passando |
| `npm run build` | ✅ Build completo |

## 11. Nenhum commit, nenhum push ✅

Conforme solicitado, nenhum commit ou push foi realizado.

---

## Bug encontrado e corrigido

### `selectDeliveryGroups` — Infinite re-render (React Error #185)

**Arquivo:** `src/lib/cart/store.ts`  
**Severidade:** Crítica (crash da página de carrinho e checkout em produção)

**Causa raiz:**  
O seletor `selectDeliveryGroups` criava novos objetos JavaScript a cada chamada (via `.map()` + `groupCartLinesForEstimate()`). Quando usado com `useShallow` do Zustand, o shallow comparison sempre detectava "mudança" (referências diferentes) → re-render → novo shallow → nova "mudança" → loop infinito.

**Correção aplicada:**  
Memoização a nível de módulo com cache key baseada nos campos que afetam agrupamento (`productId`, `expectedAvailabilityDate`, `stockStatus`). O seletor agora retorna a mesma referência quando os dados não mudaram.

```typescript
// ANTES (crashava):
export function selectDeliveryGroups(state: CartState) {
  const lines = Object.values(state.lines).map(l => ({...l, ...}));
  return groupCartLinesForEstimate(lines); // sempre nova referência
}

// DEPOIS (corrigido):
const EMPTY_GROUPS = [];
let _dgKey = "";
let _dgResult = EMPTY_GROUPS;

export function selectDeliveryGroups(state: CartState) {
  // ... cache key computation ...
  if (key === _dgKey) return _dgResult; // referência estável
  // ... compute and cache ...
}
```

**Consumidores afetados (ambos usavam `useShallow`):**
- `src/components/cart/cart-page.tsx` linha 22
- `src/components/checkout/checkout-form.tsx` linha 368

---

## Arquivos modificados nesta validação

| Arquivo | Tipo de mudança |
|---------|----------------|
| `src/lib/cart/store.ts` | Bugfix: memoização do `selectDeliveryGroups` |

Todos os demais arquivos da Multi-Entrega Fase 1 já estavam implementados e foram apenas **validados** (não alterados).

---

## Recomendações para próximos passos

1. **Fase 2 — Templates WhatsApp:** Atualizar templates `pedido_recebido_*` no `multigiro-wpp` para suportar múltiplas entregas
2. **Deploy:** A branch `feature/pedro` pode ser deployada após review do Pedro. Lembrar de aplicar migration 0032 no Supabase de produção
3. **Monitoramento:** Após deploy, verificar que o `create_order_atomic` está recebendo e gravando shipments corretamente
