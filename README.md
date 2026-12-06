# Pancho Artesanal Burguer — sistema completo

Loja com cardápio, pedidos pelo site, cadastro do cliente com endereço salvo,
painel do dono com pedidos, financeiro, taxas de entrega por distância e
pagamento por Pix, dinheiro com troco e cartão na maquininha.

Guaramirim/SC — R. Bonifácio Valer, 20, Bananal do Sul, CEP 89275-090 —
WhatsApp (47) 98849-3651 — Ter a Dom, a partir das 18h.

> **Atenção — pendências do dono antes do go-live:** as taxas de entrega
> (hoje R$ 5 / R$ 12 / R$ 15 / R$ 30) e os preços de Chicken Burguer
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
- **Taxa de entrega automática** — pela localização do aparelho ou pelo
  endereço (com geocodificação); o cliente nunca escolhe a faixa. Sem
  localização, o pedido entra com taxa "a combinar no WhatsApp".
- **Pagamentos** — Pix (a chave aparece no checkout; o pedido só vai para
  preparo depois que o dono toca em "Confirmar Pix recebido"; a comanda sai
  com "PAGO COM PIX ✓"), dinheiro com troco calculado (valor menor que o
  total é recusado) e cartão na maquininha na entrega/retirada. Não há
  cartão online — fica para depois, com gateway.
- **Painel do dono (`/admin`, link no rodapé da loja)** — quadro de pedidos
  por etapa (Novos, Em montagem, Saiu para entrega, Finalizados), com
  atualização a cada 15 s; comanda térmica de 80 mm para imprimir
  (`/receipt/:id`); botão "Avisar o cliente no WhatsApp" em cada etapa;
  pedido de balcão buscando cliente já cadastrado; financeiro (faturamento
  do dia e do mês, ticket médio, mais vendidos, por forma de pagamento);
  edição de cardápio; editor de faixas de entrega com validação de
  continuidade (primeira faixa em 0 km, sem buraco nem sobreposição);
  ajustes (WhatsApp, chave Pix, ponto da loja).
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

## Confirmação automática do Pix — por que ainda é manual

Não dá para confirmar Pix automaticamente só mandando o comprovante para o
WhatsApp e "aceitando" por lá: o WhatsApp comum não avisa o sistema quando um
pagamento caiu, e ler o comprovante (imagem/PDF) não prova que o dinheiro
entrou na conta. Confirmação automática precisa de um **gateway de pagamento
com webhook**:

- **Opção recomendada: Mercado Pago (Pix).** Criar conta Mercado Pago da
  Pancho, gerar as credenciais (Access Token) no painel de desenvolvedores e
  integrar a API de Pix: o sistema cria a cobrança Pix, mostra o QR Code ao
  cliente, e o Mercado Pago chama um webhook do site quando o pagamento é
  aprovado — aí o pedido é liberado para preparo sozinho.
- **Alternativa:** receber o comprovante no pedido (upload) e o dono confirmar
  em 1 toque — esse fluxo já existe hoje ("Confirmar Pix recebido") e continua
  sendo o caminho até o gateway ser integrado.
- **Não fazer:** "ler" o WhatsApp ou o extrato do banco por fora — não há API
  oficial do WhatsApp comum para isso e não há acesso automático ao banco.

## Sessões

O login do cliente e do dono é guardado no Postgres (tabela `sessions`), não
na memória do servidor: o plano gratuito do Render dorme e reinicia, e o
armazenamento em memória perdia todos os logins a cada reinício.
