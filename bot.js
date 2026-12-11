const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const QRCode = require('qrcode');
const express = require('express');
const fs = require('fs');

// ===== CONFIG SYNC PAY =====
const SYNC_CLIENT_ID = 'e87b2845-932a-419c-a561-20af0280d65c';
const SYNC_CLIENT_SECRET = 'dfa7ca01-f012-4400-875e-8fc9656959e4';
const SYNC_BASE = 'https://api.syncpayments.com.br/api/partner/v1';
const MEU_WEBHOOK_URL = 'https://tameness-hunter-ship.ngrok-free.dev/'; // ex: 'https://tameness-hunter-ship.ngrok-free.dev' - deixa vazio se usar webhook global do painel
const WEBHOOK_PORT = 3000;
// ============================

// ===== CAIXAS =====
const CAIXAS = {
  '1': { nome: 'ROXINHA', preco: 32, chave: 'roxinha' },
  '2': { nome: 'APEX', preco: 43, chave: 'apex' },
  '3': { nome: 'CLASSIC', preco: 64, chave: 'classic' },
  '4': { nome: 'JK', preco: 82, chave: 'jk' },
  '5': { nome: 'PLATINUM', preco: 130, chave: 'platinum' },
  '6': { nome: 'INFINITY BLACK', preco: 170, chave: 'infinity_black' },
}

let ESTOQUE = {
  roxinha: ["Creme de pele 1", "Creme de pele 2", "Hidratante 1"],
  apex: ["Sérum 1", "Hidratante 1", "Máscara 1"],
  classic: ["Kit Skincare 1", "Sérum + Hidratante 1"],
  jk: ["Kit Completo 1", "Creme Anti-idade 1"],
  platinum: ["Kit Premium 1", "Kit Premium 2"],
  infinity_black: ["Kit Luxo 1", "Kit Luxo 2"],
};

if (fs.existsSync('./estoque.json')) {
  ESTOQUE = JSON.parse(fs.readFileSync('./estoque.json', 'utf8'));
}
function salvarEstoque() {
  fs.writeFileSync('./estoque.json', JSON.stringify(ESTOQUE, null, 2));
}

// ===== CUPONS / CÓDIGOS DE TESTE =====
let CUPONS = {};
if (fs.existsSync('./cupons.json')) {
  CUPONS = JSON.parse(fs.readFileSync('./cupons.json', 'utf8'));
}
function salvarCupons() {
  fs.writeFileSync('./cupons.json', JSON.stringify(CUPONS, null, 2));
}
function gerarCodigoAleatorio() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789';
  const bloco = () => Array.from({length: 4}, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  return `${bloco()}-${bloco()}-${bloco()}-${bloco()}`;
}
// ======================================

// ===== CARTEIRA / SALDO =====
let CARTEIRAS = {};
if (fs.existsSync('./carteiras.json')) {
  CARTEIRAS = JSON.parse(fs.readFileSync('./carteiras.json', 'utf8'));
}
function salvarCarteiras() {
  fs.writeFileSync('./carteiras.json', JSON.stringify(CARTEIRAS, null, 2));
}
function getSaldo(from) {
  return CARTEIRAS[from] || 0;
}
// ============================

const ENDERECO_RETIRADA = "Obrigado por adquirir na JOKER STORE, qualquer problema, contato os Adm's do grupo.";
// ============================

const pagamentosAtivos = new Map();
const pagamentosPorChat = new Map();
const ultimaResposta = new Map();
const ultimaMsgBot = new Map();

const STATUS_FINAIS = ['completed', 'failed', 'refused', 'med', 'refunded'];
const MAX_CONSULTAS = 5;
const INTERVALO_MS = 5 * 60 * 1000;

let syncToken = null;
let syncTokenExpira = 0;

async function getSyncToken() {
  if (syncToken && Date.now() < syncTokenExpira) return syncToken;
  const res = await fetch(`${SYNC_BASE}/auth-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ client_id: SYNC_CLIENT_ID, client_secret: SYNC_CLIENT_SECRET })
  });
  const dados = await res.json();
  syncToken = dados.access_token || dados.token;
  syncTokenExpira = Date.now() + 55 * 60 * 1000;
  return syncToken;
}

async function enviarNovo(sock, from, novoTexto) {
  const keyAntiga = ultimaMsgBot.get(from);
  if (keyAntiga) {
    try { await sock.sendMessage(from, { delete: keyAntiga }); } catch (e) {}
  }
  const enviada = await sock.sendMessage(from, { text: novoTexto });
  ultimaMsgBot.set(from, enviada.key);
  return enviada;
}

async function processarStatus(identifier, statusRaw, sock, valorPagoWebhook = null) {
  const pag = pagamentosAtivos.get(identifier);
  if (!pag) return;

  let status = String(statusRaw).toLowerCase();
  if (status === 'anti_fraud_blocked') status = 'refused';
  if (status === 'pending_approval') status = 'pending';
  if (status === 'expired' || status === 'processing_error') status = 'failed';
  if (status === 'paid' || status === 'approved') status = 'completed';

  pag.status = status;

  if (status === 'completed') {
    const valorEsperado = pag.valor;
    const valorPago = valorPagoWebhook !== null ? Number(valorPagoWebhook) : Number(valorEsperado);

    if (valorPago < valorEsperado) {
      pagamentosAtivos.delete(identifier);
      pagamentosPorChat.delete(pag.from);
      await sock.sendMessage(pag.from, { text: `❌ *PAGAMENTO RECUSADO!*\n\n📦 Caixa: *${pag.caixa.nome}*\n💰 Valor da caixa: R$ ${Number(valorEsperado).toFixed(2)}\n💸 Você pagou: R$ ${Number(valorPago).toFixed(2)}\n\nVocê pagou MENOS que o valor da caixa, então a compra NÃO foi liberada.\n\nChama pra resolver ou digita /menu pra gerar outro.` });
      return;
    }

    pagamentosAtivos.delete(identifier);
    pagamentosPorChat.delete(pag.from);

    const chave = pag.caixa.chave;
    if (!ESTOQUE[chave] || ESTOQUE[chave].length === 0) {
      await sock.sendMessage(pag.from, { text: `✅ *Pagamento confirmado!* Mas o estoque da ${pag.caixa.nome} acabou. Chama pra resolver!` });
      return;
    }

    const indice = Math.floor(Math.random() * ESTOQUE[chave].length);
    const premio = ESTOQUE[chave].splice(indice, 1)[0];
    salvarEstoque();

    await sock.sendMessage(pag.from, { text: `🎉 *PAGAMENTO CONFIRMADO!* 🎉\n\n📦 Você comprou: *${pag.caixa.nome}*\n🧴 *Você ganhou: ${premio}*\n\n${ENDERECO_RETIRADA}\n\nDigite /menu pra comprar outra caixa!` });
    return;
  }

  if (status === 'med') {
    pagamentosAtivos.delete(identifier);
    pagamentosPorChat.delete(pag.from);
    await sock.sendMessage(pag.from, { text: `⚠️ *Contestação MED aberta!*\nID: ${identifier}\n\nA entrega foi suspensa até resolver.` });
  } else if (status === 'refunded') {
    pagamentosAtivos.delete(identifier);
    pagamentosPorChat.delete(pag.from);
    await sock.sendMessage(pag.from, { text: `↩️ *Pagamento estornado.*\nID: ${identifier}\n\nPedido cancelado.` });
  } else if (STATUS_FINAIS.includes(status)) {
    pagamentosAtivos.delete(identifier);
    pagamentosPorChat.delete(pag.from);
    await sock.sendMessage(pag.from, { text: `❌ *Pagamento não concluído.*\nID: ${identifier}\nStatus: ${status}\n\nSe quiser, gera outro com /menu` });
  }
}

async function conferirStatus(identifier, sock) {
  const pag = pagamentosAtivos.get(identifier);
  if (!pag) return;
  if (STATUS_FINAIS.includes(pag.status)) return;
  if (pag.tentativas >= MAX_CONSULTAS) return;
  pag.tentativas++;
  try {
    const token = await getSyncToken();
    const check = await fetch(`${SYNC_BASE}/transaction/${identifier}`, {
      headers: { 'Accept': 'application/json', 'Authorization': `Bearer ${token}` }
    });
    if (check.status === 429) return;
    if (check.status === 404) return;
    const res = await check.json();
    const status = res.data?.status || res.status || '';
    const valorPago = res.data?.amount || res.data?.valor || res.amount || null;
    await processarStatus(identifier, status, sock, valorPago);
    if (!STATUS_FINAIS.includes(pag.status) && pag.tentativas < MAX_CONSULTAS) {
      setTimeout(() => conferirStatus(identifier, sock), INTERVALO_MS);
    }
  } catch (e) { console.log('Erro no check:', e.message); }
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState('sessao');
  const sock = makeWASocket({ auth: state, logger: pino({ level: 'silent' }) });
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) { console.log('Escaneia o QR abaixo:'); qrcode.generate(qr, { small: true }); }
    if (connection === 'close') {
      const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      if (shouldReconnect) start();
    }
    if (connection === 'open') console.log('✅ Bot Caixas conectado!');
  });

  const app = express();
  app.use(express.json());
  app.post('/webhook/sync', async (req, res) => {
    console.log('Webhook Sync:', JSON.stringify(req.body));
    const body = req.body || {};
    const data = body.data || body;
    const identifier = data.reference_id || data.identifier || data.transaction?.reference_id;
    const status = data.status || data.transaction?.status;
    const valorPago = data.amount || data.valor || data.transaction?.amount || null;
    if (identifier && status) await processarStatus(identifier, status, sock, valorPago);
    res.status(200).json({ ok: true });
  });
  app.listen(WEBHOOK_PORT, () => console.log(`🌐 Webhook na porta ${WEBHOOK_PORT}`));

  sock.ev.on('messages.upsert', async ({ messages }) => {
    const msg = messages[0];
    if (!msg.message) return;
    const from = msg.key.remoteJid;
    const texto = (msg.message.conversation || msg.message.extendedTextMessage?.text || '').trim();
    if (from.endsWith('@g.us')) return;
    if (msg.key.fromMe && !texto.startsWith('/')) return;

    if (!texto.startsWith('/') && !['1','2','3','4','5','6'].includes(texto) && !msg.key.fromMe) {
      const agora = Date.now();
      const ultimo = ultimaResposta.get(from) || 0;
      if (agora - ultimo > 24 * 60 * 60 * 1000) {
        ultimaResposta.set(from, agora);
        await sock.sendMessage(from, { text: `Olá, não estou on no momento!\nDigite /menu para ver as caixas.` });
      }
      return;
    }

    // ===== /gerarcodigo QUANTIDADE VALOR =====
    if (texto.startsWith('/gerarcodigo')) {
      if (!msg.key.fromMe) {
        await sock.sendMessage(from, { text: `❌ Só o dono pode gerar código.` });
        return;
      }
      const partes = texto.split(' ');
      const qtd = parseInt(partes[1]) || 1;
      const valor = parseFloat(partes[2]) || 0;
      if (!valor) {
        await sock.sendMessage(from, { text: `Usa assim: /gerarcodigo 1 32\n\n1 = quantidade de códigos\n32 = valor do código` });
        return;
      }
      const caixaDoCodigo = Object.values(CAIXAS).find(c => c.preco === valor);
      if (!caixaDoCodigo) {
        await sock.sendMessage(from, { text: `❌ Não tem caixa de R$ ${valor}. Caixas: 32, 43, 64, 82, 130, 170` });
        return;
      }
      let lista = '';
      for (let i = 0; i < qtd; i++) {
        const codigo = gerarCodigoAleatorio();
        CUPONS[codigo] = { valor, caixa: caixaDoCodigo.chave, nomeCaixa: caixaDoCodigo.nome, usado: false, usadoPor: null };
        lista += `🎟️ ${codigo} - ${caixaDoCodigo.nome} (R$ ${valor})\n`;
      }
      salvarCupons();
      await sock.sendMessage(from, { text: `✅ *${qtd} código(s) gerado(s)!*\n\n${lista}\nPra resgatar: /resgatar CODIGO` });
      return;
    }

    // ===== /resgatar CODIGO - VIRA SALDO =====
    if (texto.startsWith('/resgatar') || texto.startsWith('/resgata')) {
      const codigo = texto.split(' ')[1]?.toUpperCase().trim();
      if (!codigo) {
        await sock.sendMessage(from, { text: `Usa assim: /resgatar CF4SIK-LRGM-9F6A-15H8JU` });
        return;
      }
      const cupom = CUPONS[codigo];
      if (!cupom) {
        await sock.sendMessage(from, { text: `❌ Código inválido. Confere e tenta de novo.` });
        return;
      }
      if (cupom.usado) {
        await sock.sendMessage(from, { text: `❌ Esse código já foi usado! Cada código só pode ser usado 1 vez.` });
        return;
      }
      cupom.usado = true;
      cupom.usadoPor = from;
      salvarCupons();

      CARTEIRAS[from] = getSaldo(from) + cupom.valor;
      salvarCarteiras();

      await sock.sendMessage(from, { text: `🎉 *CÓDIGO RESGATADO!* 🎉\n\n💰 *R$ ${cupom.valor.toFixed(2)} adicionados na sua carteira!*\n\n💳 Seu saldo agora: *R$ ${CARTEIRAS[from].toFixed(2)}*\n\nDigite /menu e escolha sua caixa, o saldo será usado na hora!` });
      return;
    }

    // ===== /saldo =====
    if (texto === '/saldo' || texto === '/carteira') {
      await sock.sendMessage(from, { text: `💳 *SUA CARTEIRA*\n\nSaldo: *R$ ${getSaldo(from).toFixed(2)}*\n\nResgata um código com /resgatar CODIGO` });
      return;
    }

    if (texto === '/menu' || texto.toLowerCase() === 'menu' || texto.toLowerCase() === 'oi') {
      await enviarNovo(sock, from,
`💳 *MENU DE CC'S* 💳

💰 Seu saldo: *R$ ${getSaldo(from).toFixed(2)}*

1️⃣ *ROXINHA* - R$ 32
🟢 ${ESTOQUE.roxinha.length} ITENS DISPONÍVEIS

2️⃣ *APEX* - R$ 43
🟢 ${ESTOQUE.apex.length} ITENS DISPONÍVEIS

3️⃣ *CLASSIC* - R$ 64
🟢 ${ESTOQUE.classic.length} ITENS DISPONÍVEIS

4️⃣ *JK* - R$ 82
🟢 ${ESTOQUE.jk.length} ITENS DISPONÍVEIS

5️⃣ *PLATINUM* - R$ 130
🟢 ${ESTOQUE.platinum.length} ITENS DISPONÍVEIS

6️⃣ *INFINITY BLACK* - R$ 170
🟢 ${ESTOQUE.infinity_black.length} ITENS DISPONÍVEIS

Digite o número referente ao cc que você quer!
Ex: *1* pra ROXINHA

💳 /saldo - ver sua carteira
❌ /cancelarpagamento - cancela pagamento aberto`
      );
      return;
    }

    if (['1','2','3','4','5','6'].includes(texto)) {
      const caixa = CAIXAS[texto];

      if (!ESTOQUE[caixa.chave] || ESTOQUE[caixa.chave].length === 0) {
        await enviarNovo(sock, from, `😔 *${caixa.nome} esgotada!*\n\nEscolhe outra caixa, digita /menu`);
        return;
      }

      // ===== USA SALDO PRIMEIRO =====
      if (getSaldo(from) >= caixa.preco) {
        CARTEIRAS[from] = getSaldo(from) - caixa.preco;
        salvarCarteiras();

        const indice = Math.floor(Math.random() * ESTOQUE[caixa.chave].length);
        const premio = ESTOQUE[caixa.chave].splice(indice, 1)[0];
        salvarEstoque();

        await sock.sendMessage(from, { text: `🎉 *COMPRA COM SALDO!* 🎉\n\n💳 Você comprou: *${caixa.nome}*\n💰 Pagou com saldo: R$ ${caixa.preco}\n💳 Saldo restante: R$ ${CARTEIRAS[from].toFixed(2)}\n🧴 *Aqui está o seu material: ${premio}*\n\n${ENDERECO_RETIRADA}` });
        return;
      }

      const valorDesejado = caixa.preco;
      const taxaFixa = 2;
      const taxaPercentual = valorDesejado * 0.03;
      const valor = valorDesejado + taxaFixa + taxaPercentual;

      try {
        const token = await getSyncToken();
        const payload = {
          amount: Number(valor.toFixed(2)),
          description: `${caixa.nome} - R$ ${valorDesejado} - ${from.split('@')[0]}`,
        };
        if (MEU_WEBHOOK_URL) payload.webhook_url = MEU_WEBHOOK_URL;

        const res = await fetch(`${SYNC_BASE}/cash-in`, {
          method: 'POST',
          headers: { 'Accept': 'application/json', 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const dados = await res.json();
        console.log(dados);

        if (res.status === 401) { await sock.sendMessage(from, { text: `❌ Token da Sync expirado/inválido. Tenta de novo em 10 seg.` }); syncToken = null; return; }
        if (res.status === 403) { await sock.sendMessage(from, { text: `❌ Conta Sync não aprovada ou termos não aceitos. Resolve no painel da Sync.` }); return; }
        if (res.status === 422) { await sock.sendMessage(from, { text: `❌ Erro da Sync: ${dados.message || 'dados inválidos'}` }); return; }

        const pix = dados.pix_code;
        const id = dados.identifier;
        const total = dados.amount || valor;
        if (!pix || !id) { await sock.sendMessage(from, { text: `❌ Erro ao gerar o Pix, tenta de novo.` }); return; }

        await sock.sendMessage(from, { text: `💰 *Pagamento criado!*\n\n📦 ${caixa.nome}\nValor da caixa: R$ ${valorDesejado}\nTaxa fixa: R$ ${taxaFixa}\nTaxa 3%: R$ ${taxaPercentual.toFixed(2)}\nTotal a pagar: R$ ${Number(total).toFixed(2)}\n\nID: ${id}\n\nEscaneia o QR ou copia o código abaixo 👇\n\nA confirmação é automática!` });

        const qrBuffer = await QRCode.toBuffer(pix, { width: 400, margin: 1 });
        await sock.sendMessage(from, { image: qrBuffer, caption: `Total: R$ ${Number(total).toFixed(2)} - ID: ${id}` });

        const pixLimpo = `${pix}`.replace(/\s/g, '').trim();
        await sock.sendMessage(from, { text: pixLimpo, linkPreview: false });

        pagamentosAtivos.set(id, { from, valor: total, valorDesejado, caixa, status: 'pending', tentativas: 0 });
        pagamentosPorChat.set(from, id);
        setTimeout(() => conferirStatus(id, sock), INTERVALO_MS);

      } catch (e) {
        console.log('Erro criar caixa:', e);
        await sock.sendMessage(from, { text: `❌ Erro ao criar pagamento, tenta de novo.` });
      }
      return;
    }

    if (texto === '/cancelarpagamento') {
      const id = pagamentosPorChat.get(from);
      if (!id || !pagamentosAtivos.get(id)) {
        await sock.sendMessage(from, { text: `Você não tem nenhum pagamento em aberto pra cancelar.\n\nDigite /menu pra voltar.` });
        return;
      }
      pagamentosAtivos.delete(id);
      pagamentosPorChat.delete(from);
      await sock.sendMessage(from, { text: `❌ *Pagamento cancelado!*\nID: ${id}\n\nSe quiser, gera outro com /menu` });
      return;
    }
  });
}

start();