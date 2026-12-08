# Pancho Artesanal Burguer — sistema completo

Loja com cardápio, pedidos pelo site, cadastro do cliente com endereço salvo,
painel do dono com pedidos, financeiro, taxas de entrega por distância e
pagamento por Pix, dinheiro com troco e cartão na maquininha.

Guaramirim/SC — R. Bonifácio Valer, 20, Bananal do Sul, CEP 89275-090 —
WhatsApp (47) 98849-3651 — Ter a Dom, a partir das 18h.

> **Atenção — pendências do dono antes do go-live:** as taxas de entrega
> (hoje R$ 5 até 5 km, R$ 12 até 15 km e R$ 17 até 20 km de rota; acima disso só retirada) e os preços de Chicken Burguer
> (R$ 29,00), Orion Burguer (R$ 25,00) e Meat Dog (R$ 28,00) são os da lista
> detalhada do cardápio; os preços promocionais (R$ 23 / R$ 19 / R$ 22)
> ainda precisam de confirmação do dono. O ponto no mapa hoje é o centro do
> bairro Bananal do Sul (-26.47291, -48.95569) — confirmar a latitude e a
> longitude exatas da loja em Ajustes. A chave Pix está vazia até o dono
> cadastrar.

## O que o sistema faz

- **Loja (`/`)** — cardápio com 72 itens, busca e filtros por categoria,
  sacola, checkout, cadastro/login do cliente com nome, celular e endereço
  salvos, histórico e repetição de pedido.
- **Taxa de entrega automática pela rota de rua** — distância do trajeto
  tipo Google Maps (não linha reta), pela localização do aparelho ou pelo
  endereço geocodificado. Faixas padrão: até 5 km R$ 5, até 15 km R$ 12,
  até 20 km R$ 17; acima do limite (Ajustes, padrão 20 km de rota) o site
  recusa a entrega e oferece retirada. O cliente vê só o valor da taxa,
  sem faixa nem distância; o dono vê a rota usada no pedido. Sem chave do
  Google (`GOOGLE_MAPS_API_KEY` no Render), usa OSRM/OpenStreetMap com
  cache e ~1 req/s — demo de uso leve; para volume real, chave do Google
  ou `OSRM_BASE_URL` próprio/comercial. Se a rota falhar, nenhuma taxa é
  inventada pela linha reta: fica "a combinar" ou pede endereço melhor.
- **Pagamentos** — Pix automático via Mercado Pago quando o token da Pancho
  estiver no Render (QR Code/copia-e-cola no site, webhook libera sozinho);
  sem token, fallback manual com a chave Pix e confirmação do dono no painel.
  O pedido só vai para preparo com Pix confirmado; a comanda sai com
  "PAGO COM PIX ✓". Dinheiro com troco calculado (valor menor que o
  total é recusado) e cartão na maquininha na entrega/retirada. Não há
  cartão online — fica para depois, com gateway.
- **Painel do dono (`/admin`, link no rodapé da loja)** — quadro de pedidos
  por etapa (Novos, Em montagem, Saiu para entrega, Finalizados), com
  atualização a cada 15 s; comanda térmica de 58 mm ou 80 mm para imprimir
  (`/receipt/:id`); botão "Avisar o cliente no WhatsApp" em cada etapa;
  pedido de balcão buscando cliente já cadastrado; financeiro (faturamento
  do dia e do mês, ticket médio, mais vendidos, por forma de pagamento);
  aba Clientes (busca, histórico, total gasto, ticket médio, edição, observações/promoção e senha temporária); edição de cardápio; editor de faixas de entrega com validação de
  continuidade (primeira faixa em 0 km, sem buraco nem sobreposição);
  ajustes (WhatsApp, chave Pix, ponto da loja).
- **Estoque de insumos & gestão (aba separada no painel, só admin)** —
  insumos com unidade, saldo, estoque mínimo, custo e fornecedor; ficha
  técnica editável por produto (semente inicial a partir dos ingredientes
  do cardápio); compra manual com chave/link da nota guardados (sem leitura
  automática de QR de NFC-e nesta versão); perda/contagem; alertas e lista
  de compras; movimentações e gestão por mês (compras, CMV estimado,
  perdas), sem zerar. Começa desligado e sem saldo inventado: o dono lança
  o saldo inicial (ou uma compra), confere as fichas e ativa. Com o controle
  ligado, pedido aceito para preparo baixa os insumos uma única vez; Pix não
  pago não baixa; cancelamento depois da baixa devolve uma única vez; pedido
  manual em dinheiro/cartão baixa ao registrar.
- **Visual** — humanizado: papel kraft, terracota e sálvia, títulos
  serifados, botões em formato de etiqueta; modo Claro/Escuro com a escolha
  salva no aparelho.

## Rodar localmente

```bash
# PostgreSQL local (exemplo Ubuntu/Debian)
sudo apt install postgresql
sudo -u postgres psql -c "CREATE USER pancho WITH PASSWORD 'pancho';"
sudo -u postgres psql -c "CREATE DATABASE pancho OWNER pancho;"
export DATABASE_URL=postgres://pancho:pancho@127.0.0.1:5432/pancho

npm install
npm run seed   # cria as tabelas e importa os 72 produtos e as faixas
npm start      # http://localhost:3000
```

Sem `DATABASE_URL`, o app não inicia — é preciso um Postgres (local ou Neon).
Para testar localmente, instale o PostgreSQL e crie o banco:

Senha do admin local: `pancho123` (definida por `ADMIN_PASSWORD` em
produção — troque antes de abrir para clientes).

## Publicar no Render Free + Neon Free (grátis, para teste/aprovação)

1. Crie um banco **Neon Free** (Postgres) e copie a string de conexão.
2. No **Render**, crie um Web Service a partir deste repositório
   (ou use o `render.yaml` — Blueprint). Nome sugerido: `panchoburguer`.
3. Configure as variáveis de ambiente (veja `.env.example`):
   `DATABASE_URL` (do Neon), `SESSION_SECRET`, `ADMIN_PASSWORD`,
   `WHATSAPP_NUMBER`, `PIX_KEY`, `PIX_NAME`, `STORE_LAT`, `STORE_LNG`.
4. Build: `npm install` — Start: `npm run seed && npm start`.
5. Teste o link gratuito (`https://panchoburguer.onrender.com`):
   pedido no Pix (bloqueado até "Confirmar Pix recebido"), pedido em
   dinheiro com troco, cartão na maquininha, comanda, quadro de pedidos,
   financeiro e distância automática.
6. **Atenção:** o plano Free do Render dorme após 15 min sem acesso e
   demora 30–60 s para acordar no primeiro acesso. Não é adequado para
   produção real.

## Depois da aprovação do dono — domínio e plano pago

1. Compre `panchoburguer.com.br` no Registro.br (R$ 40/ano), **no nome e
   CNPJ do dono**, nunca no nome de quem vendeu o site.
2. No Render, adicione o domínio personalizado e crie o registro DNS
   indicado no painel do Registro.br. HTTPS é automático.
3. Suba o Web Service para o plano pago do Render (US$ 7/mês) na estreia,
   mantendo o Neon Free — ou o plano completo Render (US$ 13,30/mês).
   O banco e os dados continuam os mesmos; só o endereço muda.
4. Troque a senha do admin, cadastre a chave Pix e as taxas confirmadas,
   apague os pedidos/clientes de teste e abra para clientes reais.

## Estrutura

```
server.js            Express + rotas (loja, cliente, pedidos, admin, comanda)
db/db.js             Conexão Postgres (pg) ou em memória (pg-mem, só local)
db/schema.sql        Tabelas: settings, products, delivery_zones, customers, orders, order_events
db/seed.js           Importa data/products.json (72 itens + faixas)
data/products.json   Cardápio real da Pancho + faixas de entrega
public/              index.html + app.js (loja), admin.html + admin.js (painel), style.css
test/smoke.js        Teste de fumaça (API + fluxo de pedido)
render.yaml          Blueprint do Render
```

## Pix automático via Mercado Pago (pronto para ativar)

O código já cria a cobrança Pix no Mercado Pago, mostra QR Code e
copia-e-cola no site, recebe o webhook, confere o pagamento na API e libera
o pedido sem WhatsApp e sem toque do dono. Pix não pago expira e cancela
automaticamente (padrão: 30 minutos, mínimo aceito pela API do Mercado Pago).

Para ativar, a Pancho precisa de conta Mercado Pago com chave Pix cadastrada
e uma aplicação em "Suas integrações". Cole somente no Render, nunca no chat:

- `MERCADO_PAGO_ACCESS_TOKEN`
- `MERCADO_PAGO_WEBHOOK_SECRET` (segredo gerado ao configurar o webhook)
- Webhook no Mercado Pago: `https://panchoburguer.onrender.com/api/webhooks/mercadopago`
  com o evento de pagamentos (`payment`).

Sem o token, o site mantém o fallback honesto: chave Pix manual da loja e
confirmação do dono no painel. Comprovante no WhatsApp comum não confirma
pagamento sozinho.

## Sessões

O login do cliente e do dono é guardado no Postgres (tabela `sessions`), não
na memória do servidor: o plano gratuito do Render dorme e reinicia, e o
armazenamento em memória perdia todos os logins a cada reinício.


## Esqueci minha senha e aba Clientes

O login do cliente é **celular cadastrado + senha**. Em "Minha conta" há
"Esqueci minha senha": o cliente informa o WhatsApp cadastrado e a resposta
é sempre genérica (não revela se o número existe), com limite de
3 solicitações por hora por conta.

Não há hoje provedor de WhatsApp Business API/SMS configurado, então o
envio **não é automático** — é assistido pelo dono, sem fingir envio:

1. A solicitação aparece na aba **Clientes** do painel ("Senha temporária
   solicitada").
2. O dono clica em **Gerar senha temporária**. A temporária é simples de
   digitar (`pancho` + 6 dígitos aleatórios), exclusiva daquela conta,
   guardada só como hash, válida por 30 minutos e uma única vez — nunca é
   uma senha fixa igual para todos.
3. O painel abre o WhatsApp do cliente com a mensagem pronta: entrar com o
   celular cadastrado + a temporária e criar uma nova senha ao entrar. Sem
   trocar a senha, o cliente não consegue fazer pedido.

Para envio automático futuro, contrate um provedor de WhatsApp/SMS e
configure no Render:

- `PASSWORD_RESET_WEBHOOK_URL` — URL da ponte/webhook do provedor que
  recebe `POST` JSON com `type`, `phone`, `name`, `temporary_password`,
  `expires_at` e `message`, e entrega por WhatsApp/SMS.
- `PASSWORD_RESET_WEBHOOK_TOKEN` — token opcional enviado como
  `Authorization: Bearer …` para essa ponte.

Com o webhook configurado, a solicitação gera a temporária e chama o
webhook; se ele falhar, a solicitação volta a ficar visível para o dono
enviar pelo `wa.me`.

Na aba **Clientes**, o dono vê todos os clientes (busca por nome/WhatsApp),
endereço, cadastro, quantidade de pedidos, total gasto, ticket médio,
último pedido e histórico resumido. Dá para adicionar/editar cliente
(telefone duplicado é recusado com mensagem), anotar observações e
promoção personalizada e enviar a oferta pelo WhatsApp. A promoção **não**
é descontada automaticamente no pedido — aplicar desconto mexeria no
cálculo de total/Pix/troco, então ela é combinada com o cliente por
enquanto.

## Google, e-mail, menu lateral, Turbine e pontos (2026-12-07)

Esta seção substitui o fluxo manual de senha temporária descrito acima como
caminho do cliente. A temporária continua no painel só como emergência.

- **Entrar com Google** e **e-mail/senha com recuperação automática**.
  Cliente novo do Google completa WhatsApp e endereço na primeira vez.
  Cliente antigo com o mesmo e-mail é vinculado sem duplicar, preservando
  pedidos, endereço e pontos.
- **Menu lateral** (botão ☰ Menu): Home, Cardápio, Carrinho/Sacola, Localização, Ligar, WhatsApp, Meus pedidos, Minha conta e
  Programa de pontos, com aberto/fechado, endereço, funcionamento e
  pagamento. Endereço usado: R. Bonifácio Valer, 20, Bananal do Sul,
  Guaramirim/SC, CEP 89275-090 (não o endereço antigo do Deeliv).
- **Turbine seu pedido** na sacola: bebidas/porções que ainda não estão na
  sacola, com botão + sem sair da sacola. O dono pode marcar produtos
  específicos em Cardápio → "Mostrar no Turbine seu pedido"; sem marcação,
  entram Bebidas/Cervejas/Drinks/Porções automaticamente.
- **Programa de pontos**: desativado por padrão. O dono ativa e configura
  em Ajustes (pontos por real, valor do ponto, mínimo para resgatar,
  validade e teto por pedido). Padrão sugerido ao ativar: 1 ponto por real,
  1 ponto = R$ 0,02 (2% de cashback), mínimo de 200 pontos, validade de
  180 dias e desconto máximo de 10% do subtotal por pedido. Pontos entram quando o pedido é entregue, uma única
  vez; cancelamento estorna resgate e ganho. O desconto sai do subtotal,
  sem a taxa de entrega, e aparece na sacola, no pedido, na comanda e no
  painel. A aba Clientes mostra o saldo e permite ajuste manual registrado.

Sem as variáveis abaixo, o site **não quebra**: o botão do Google e a
recuperação por e-mail mostram "ainda não configurado" e o restante
(cardápio, pedidos, Pix, troco, painel, menu, Turbine) funciona normal.

### Guia das contas — passo a passo

**1) Google (login com Google)**

1. Acesse console.cloud.google.com com a conta Google que vai ser dona do
   projeto (de teste agora; do dono depois) e crie um projeto, ex.:
   `pancho-burguer`.
2. Em "APIs e serviços" → "Tela de consentimento OAuth": tipo Externo,
   nome do app `Pancho Artesanal Burguer`, e-mail de suporte e de contato.
   Salve (escopos padrão bastam: openid, e-mail, perfil).
3. Em "APIs e serviços" → "Credenciais" → "Criar credenciais" →
   "ID do cliente OAuth" → tipo "Aplicativo da Web", nome `Pancho site`.
4. Em "Origens JavaScript autorizadas", adicione exatamente:
   `https://panchoburguer.onrender.com`
5. Em "URIs de redirecionamento autorizados", adicione exatamente:
   `https://panchoburguer.onrender.com/auth/google/callback`
6. Crie e copie o **Client ID** e o **Client Secret**. Não mande o Secret
   no chat nem commite no GitHub.
7. No Render: serviço `panchoburguer` → Environment → adicione
   `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
   `GOOGLE_REDIRECT_URI=https://panchoburguer.onrender.com/auth/google/callback`
   e `APP_BASE_URL=https://panchoburguer.onrender.com`. Salve e aguarde o
   redeploy. Quando o domínio próprio entrar, adicione também a origem e o
   redirect do domínio novo no Google e atualize as variáveis.

**2) E-mail (recuperação automática) — Resend**

1. Crie conta em resend.com.
2. Para enviar para qualquer cliente é preciso verificar um domínio
   próprio (Domains → Add Domain e criar os registros DNS indicados).
   Sem domínio verificado, o Resend só envia para o e-mail da própria
   conta — serve para testar, não para clientes reais. Alternativa:
   Brevo (brevo.com), que permite verificar um remetente único por e-mail;
   nesse caso use `EMAIL_PROVIDER=brevo`.
3. Em API Keys, crie uma chave e copie. Não mande a chave no chat.
4. No Render → Environment, adicione `EMAIL_PROVIDER=resend` (ou `brevo`),
   `EMAIL_API_KEY` (a chave) e `EMAIL_FROM` (remetente verificado, ex.:
   `Pancho Artesanal Burguer <pedidos@seudominio.com.br>` no Resend, ou só
   o e-mail verificado no Brevo). Salve e aguarde o redeploy.

**3) Ordem de teste depois de configurar**

1. Abrir o site, Minha conta → Entrar com Google → completar WhatsApp e
   endereço → fazer um pedido de teste.
2. Sair, criar conta com e-mail/senha, sair, "Esqueci minha senha",
   abrir o link do e-mail, criar nova senha e entrar com ela.
3. Menu lateral, Turbine na sacola e, se ativar os pontos em Ajustes,
   entregar um pedido de teste e conferir o saldo e o resgate.
