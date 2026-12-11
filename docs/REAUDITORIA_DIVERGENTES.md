# Reauditoria dos itens divergentes

Comparacao direta entre o documento original e a nossa auditoria.

---

## B12 — delivery-promise
**Doc original diz**: "Ignora o estoque da CCM quando ha data do fornecedor; faixa de 1 a 3 dias; feriado ignorado (prometeu entrega em 25/12); separa em duas entregas e divide o frete. Deve: Estoque CCM primeiro; data exata pela rota; calendario sempre; tudo junto na ultima data."
**Nossa auditoria disse**: "NAO E BUG — fila de priorizacao de pedidos"
**Veredicto**: **AUDITORIA ERROU**. O doc fala do `delivery-promise.ts`, nao de fila de priorizacao. No codigo, `computeItemPromise` (delivery-promise.ts:146) verifica `expectedAvailabilityDate` ANTES de stock: se o produto tem data do fornecedor, usa-a mesmo que haja estoque CCM. Feriados sao aceitos como parametro (holidays) mas o componente que chama pode nao passa-los. E entrega usa faixa (min/max) em vez de data exata pela rota. O doc tem razao: ha gaps reais (prioridade CCM stock, feriados nao garantidos, faixa vs exata). Nao e bloqueador para homologacao mas e um refinamento necessario.

---

## B17 — Avisos (notificacoes)
**Doc original diz**: "Eventos gravados, envio depende de programa fora do repositorio. Deve: Enviador com WhatsApp oficial (utilidade), app e SMS reserva."
**Nossa auditoria disse**: "JA RESOLVIDO — coleta de CEP no PDP"
**Veredicto**: **AUDITORIA ERROU (confusao de item)**. B17 no documento e sobre NOTIFICACOES ao cliente (WhatsApp, app, SMS), nao sobre CEP. O codigo tem o `order_notification_outbox` que grava eventos, mas o envio real depende de um programa externo (multigiro-wpp). O doc pede um enviador integrado. NAO esta resolvido; e uma dependencia externa. Para homologacao, o outbox existe, mas o envio precisa do programa externo configurado.

---

## B19 — Estorno Pix
**Doc original diz**: "Devolucao automatica so no cartao. Deve: Devolucao Pix automatica."
**Nossa auditoria disse**: "NAO E BUG — estoque zerado na vitrine"
**Veredicto**: **AUDITORIA ERROU (confusao de item)**. B19 no doc e sobre ESTORNO/DEVOLUCAO PIX, nao sobre estoque na vitrine. No codigo, `estornarLegacy` (pagamentos.mjs:646-647) verifica `payment_method` contra `/^cartao-(credito|debito)$/` e `payment_provider` contra `cielo/mock`, rejeitando Pix. Com Pacote C (linhas 786-790), `estornar` tambem filtra por `cielo/mock` — Pix usa provider `cielo2` (linha 284), que NAO esta na lista `["cielo", "mock"]`. **CONFIRMADO**: estorno automatico de Pix e bloqueado pelo filtro de provider. Correcao necessaria: aceitar `cielo2` no filtro.

---

## B20 — Testes
**Doc original diz**: "10 arquivos de teste nao rodam; 48 testes so conferem texto. Deve: Todos no comando de teste; testes de comportamento."
**Nossa auditoria disse**: "NAO E BUG — webhook de status"
**Veredicto**: **AUDITORIA ERROU (confusao de item)**. B20 no doc e sobre QUALIDADE DOS TESTES, nao sobre webhooks. O doc aponta que alguns testes do projeto nao rodam (ferramentas nao instaladas, caminhos errados) e que os 48 testes do checkout so verificam texto no arquivo, nao comportamento real. Isso e uma observacao valida de qualidade de testes, nao um bug funcional. Nao e bloqueador para homologacao, mas os testes de comportamento devem ser escritos.

---

## N2 — Cancelamento silencioso
**Doc original diz**: "Item nao pago so nao entra no pedido oficial (sem mensagem de cancelamento). Tira ~65 a 100 avisos de cancelamento por dia do fornecedor."
**Nossa auditoria disse**: "DISCUTIVEL — cancelamento silencioso e perigoso para o cliente"
**Veredicto**: **AUDITORIA CORRETA MAS INCOMPLETA**. O doc NAO propoe esconder do CLIENTE; propoe nao mandar mensagem ao FORNECEDOR. O fornecedor so ve o pedido oficial consolidado (N1), que contem apenas itens pagos. Itens nao pagos simplesmente nao aparecem no PO, sem mensagem separada. O rodape do PO lista "3 itens confirmados nao entram neste pedido". Isso e razoavel: o fornecedor nao precisa saber de cada cancelamento individual. O CLIENTE continua sendo notificado normalmente. Nossa preocupacao era incorreta.

---

## N3 — Prazo estendido para confirmacoes tardias
**Doc original diz**: "Pedido confirmado mais de [2]h depois de feito: prazo para pagar ate o envio, com lembretes. Pagos sobem de ~57% para ~72%."
**Nossa auditoria disse**: "JA IMPLEMENTADO — Pacote A"
**Veredicto**: **AUDITORIA PARCIALMENTE CORRETA**. O Pacote A implementa `payment_deadline_at = min(now() + 40min, shipping_cutoff_at)` via `open_payment_window` (0081:382). Isso da o prazo minimo de 40min ou ate o envio. POREM, o doc propoe especificamente que pedidos confirmados >2h depois da criacao tenham prazo ATE O ENVIO (nao min(40, envio)). Ou seja: se o pedido foi feito as 22h e confirmado as 8h20 (>2h), o prazo deveria ser ate o envio (13h30), nao 40 min a partir de agora (9h00). **GAP**: o `open_payment_window` nao distingue confirmacao rapida vs tardia. Sempre aplica a mesma formula. O cenario "pedido noturno com confirmacao na manha seguinte" nao tem tratamento especial.

---

## N8 — Horario-limite real no produto
**Doc original diz**: "Horario-limite real no produto" (secao 2: "Peça até 13h para receber terça, calculado pelo envio do fornecedor e pela rota do CEP do cliente")
**Nossa auditoria disse**: "DISCUTIVEL — notificacao push"
**Veredicto**: **AUDITORIA ERROU (confusao de item)**. N8 no doc e sobre o HORARIO-LIMITE exibido na pagina do produto, calculado dinamicamente pelo envio do fornecedor e rota do CEP. Nao e sobre notificacao push. Isso se conecta ao B13 (cutoff hardcoded em 12:30). O doc pede que o cutoff-hint use o horario real do fornecedor + rota, nao um valor fixo. Ja estamos corrigindo o B13, e N8 sera resolvido junto.

---

## N19 — Pagamento apos prazo
**Doc original diz**: "Pago depois do prazo: se a confirmacao e o estoque ainda valem, o pedido segue; senao, devolucao automatica na hora, com aviso."
**Nossa auditoria disse**: "JA IMPLEMENTADO — reativacao via prepare_reorder"
**Veredicto**: **AUDITORIA PARCIALMENTE CORRETA**. O `prepare_reorder` (migration 0087) permite REFAZER um pedido, mas NAO reativa o pedido original. O doc propoe algo diferente: se o pagamento chega apos o prazo mas a confirmacao e estoque ainda sao validos, o pedido ORIGINAL segue normalmente (sem precisar refazer). Se nao forem validos, devolucao automatica. **GAP**: nao existe logica que, ao receber pagamento tardio, verifique se as confirmacoes e estoque ainda valem e reative o pedido original. Hoje o pedido vencido fica "morto" e so pode ser refeito. Esse gap conecta-se ao B6.

---

## Resumo de erros na auditoria

| Item | Auditoria original | Interpretacao correta | Impacto |
|------|---|---|---|
| B12 | "Fila de priorizacao" | delivery-promise com gaps (CCM stock priority, feriados, faixa vs exata) | Baixo para homologacao |
| B17 | "CEP no PDP" | Notificacoes dependem de programa externo (multigiro-wpp) | Medio — precisa do enviador |
| B19 | "Estoque na vitrine" | Estorno Pix bloqueado pelo filtro de provider | **ALTO — corrigir** |
| B20 | "Webhook de status" | Qualidade dos testes (nao rodam, so conferem texto) | Baixo para homologacao |
| N2 | "Perigoso para o cliente" | Silencioso so para o FORNECEDOR, cliente continua notificado | Proposta valida |
| N3 | "Ja implementado" | Implementado mas sem distincao rapido vs tardio (>2h) | **GAP — refinamento** |
| N8 | "Notificacao push" | Horario-limite real no produto (conecta com B13) | Ja estamos corrigindo (B13) |
| N19 | "Ja implementado (reorder)" | Reorder != reativacao do pedido original | **GAP — conecta com B6** |
