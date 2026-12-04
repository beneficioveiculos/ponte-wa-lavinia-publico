// Ponte WhatsApp <-> Lavinia (QR Code)
// Roda 24h no Railway. Recebe a mensagem do cliente, chama a Lavinia no Supabase
// e devolve a resposta pelo mesmo WhatsApp, respeitando o tempo de "digitando".
// Envia tambem a FILA (agradecimento, Google, reengajamento) que o dono decide na tela.
// E avisa o sistema o que o cliente disse (veiculo, agendamento, pedido de humano).
import * as Baileys from "@whiskeysockets/baileys";

// o pacote exporta de dois jeitos dependendo da versao: aceita os dois
const makeWASocket = Baileys.makeWASocket || Baileys.default?.makeWASocket;
const useMultiFileAuthState = Baileys.useMultiFileAuthState || Baileys.default?.useMultiFileAuthState;
const DisconnectReason = Baileys.DisconnectReason || Baileys.default?.DisconnectReason;
const fetchLatestBaileysVersion = Baileys.fetchLatestBaileysVersion || Baileys.default?.fetchLatestBaileysVersion;

if (typeof makeWASocket !== "function") {
  console.error("Baileys nao carregou corretamente (makeWASocket ausente).");
  process.exit(1);
}
import qrcode from "qrcode-terminal";
import pino from "pino";
import http from "node:http";
import fs from "node:fs";

const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const CHAVE = process.env.SUPABASE_CHAVE || "";
const SENHA_PAINEL = process.env.SENHA_PAINEL || "";
const PORTA = Number(process.env.PORT || 8080);
const PASTA_AUTH = process.env.AUTH_DIR || "./auth";
const LOG = pino({ level: "info" });

// estado simples para o painel/health
const estado = {
  conectado: false, numero: null, desde: null, ultimaMensagem: null,
  erros: 0, respostas: 0, proativas: 0,
};
let sock = null;
let qrAtual = null;

// ---------- historico em memoria por contato (ultimas 20 falas) ----------
const historico = new Map();
function guardarHistorico(telefone, de, texto) {
  const lista = historico.get(telefone) || [];
  lista.push({ de, texto });
  while (lista.length > 20) lista.shift();
  historico.set(telefone, lista);
}

// ---------- fala com a Lavinia ----------
/* O Google devolve 503 "high demand" de vez em quando, por poucos segundos.
   Antes a ponte desistia na primeira falha e o cliente recebia "tive um
   probleminha". Agora tenta de novo antes de desistir. */
const ESPERAS = [0, 1200, 2500, 4000];

async function chamarLavinia(telefone, texto) {
  const hist = (historico.get(telefone) || []).slice(-10);
  let ultimoErro = "sem tentativa";
  for (let i = 0; i < ESPERAS.length; i++) {
    if (ESPERAS[i]) await new Promise((r) => setTimeout(r, ESPERAS[i]));
    let resp;
    try {
      resp = await fetch(SUPABASE_URL + "/functions/v1/atendimento/mensagem", {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: CHAVE },
        body: JSON.stringify({ texto, historico: hist, telefone }),
        signal: AbortSignal.timeout(25000),
      });
    } catch (e) {
      ultimoErro = "rede: " + String(e?.message || e);
      console.log("tentativa", i + 1, "falhou -", ultimoErro);
      continue;
    }
    const textoResp = await resp.text();
    let dados = {};
    try { dados = JSON.parse(textoResp); } catch (e) { dados = { ok: false, erro: textoResp.slice(0, 200) }; }
    if (resp.ok && dados.ok !== false) {
      if (i > 0) console.log("deu certo na tentativa", i + 1);
      return dados;
    }
    ultimoErro = "Lavinia: " + (dados.erro || resp.status);
    console.log("tentativa", i + 1, "falhou -", ultimoErro);
  }
  throw new Error(ultimoErro);
}

/* Registra o atendimento no banco para o dashboard da Lavinia IA.
   Nao pode atrapalhar a resposta: se falhar, so avisa no log. */
async function registrarAtendimento(telefone, doCliente, daIa, dados) {
  try {
    const r = await fetch(SUPABASE_URL + "/functions/v1/registrar", {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: CHAVE },
      body: JSON.stringify({
        telefone,
        texto_cliente: doCliente,
        resposta: daIa,
        tokens_entrada: dados?.tokens_entrada || 0,
        tokens_saida: dados?.tokens_saida || 0,
        custo_usd: (Number(dados?.custo_brl) || 0) / 5.93,
      }),
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) console.log("registrar falhou:", j.erro || r.status);
  } catch (e) {
    console.log("registrar falhou:", String(e?.message || e));
  }
}

/* Depois de responder, avisa o sistema o que o cliente disse: veiculo, se
   quer agendar, se pediu humano. Roda depois da resposta, sem atrapalhar. */
async function interpretarConversa(telefone, texto) {
  try {
    const hist = (historico.get(telefone) || []).slice(-10);
    await fetch(SUPABASE_URL + "/functions/v1/interpretar", {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: CHAVE },
      body: JSON.stringify({ texto: texto, historico: hist, telefone: telefone }),
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    console.log("interpretar falhou -", String((e && e.message) || e));
  }
}

function esperar(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ---------- conecta ----------
async function conectar() {
  const { state, saveCreds } = await useMultiFileAuthState(PASTA_AUTH);
  const { version } = await fetchLatestBaileysVersion();
  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: ["Vitrine Auto", "Chrome", "1.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      qrAtual = qr;
      console.log("QR gerado (veja /qr)");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open") {
      estado.conectado = true;
      estado.desde = new Date().toISOString();
      estado.numero = sock.user?.id?.split(":")[0] || null;
      qrAtual = null;
      console.log("CONECTADO como", estado.numero);
    }
    if (connection === "close") {
      estado.conectado = false;
      const codigo = lastDisconnect?.error?.output?.statusCode;
      const deveReconectar = codigo !== DisconnectReason.loggedOut;
      console.log("Conexao caiu. codigo", codigo, "reconectar:", deveReconectar);
      if (deveReconectar) setTimeout(conectar, 3000);
      else console.log("Sessao encerrada (logout). Apague ./auth e escaneie de novo.");
    }
  });

  sock.ev.on("messages.upsert", async (ev) => {
    if (ev.type !== "notify") return;
    for (const m of ev.messages) {
      try {
        await tratar(m);
      } catch (e) {
        estado.erros++;
        LOG.error({ erro: String(e?.message || e) }, "falha ao tratar mensagem");
      }
    }
  });
}

/* O WhatsApp novo identifica o contato por um ID interno (LID, terminado em
   "@lid"), nao pelo telefone. Usando o remoteJid cru, o numero gravado saia
   errado: o dono entrou com 28999768274 e o sistema salvou 32998264847.
   O telefone verdadeiro vem em remoteJidAlt/participantAlt/senderPn. */
function telefoneDe(m, jid) {
  const cands = [
    m.key?.remoteJidAlt,
    m.key?.participantAlt,
    m.key?.senderPn,
    m.key?.participantPn,
    jid,
  ];
  for (const c of cands) {
    const s = String(c || "");
    if (!s.endsWith("@s.whatsapp.net")) continue;
    const d = s.split("@")[0].split(":")[0].replace(/\D/g, "");
    if (d.length >= 10 && d.length <= 13) return d;
  }
  if (!jid.endsWith("@lid")) {
    const d = jid.split("@")[0].split(":")[0].replace(/\D/g, "");
    if (d.length >= 10 && d.length <= 13) return d;
  }
  return "";
}

async function tratar(m) {
  const jid = m.key?.remoteJid || "";
  if (!jid || jid.endsWith("@g.us")) return;
  if (jid === "status@broadcast") return;
  if (m.key?.fromMe) return;
  const texto =
    m.message?.conversation ||
    m.message?.extendedTextMessage?.text ||
    m.message?.imageMessage?.caption ||
    m.message?.videoMessage?.caption ||
    "";
  const limpo = String(texto).trim();
  if (!limpo) return;

  const telefone = telefoneDe(m, jid);
  if (!telefone) {
    console.log("SEM TELEFONE de", jid, "| remoteJidAlt:", m.key?.remoteJidAlt || "(vazio)");
    return;
  }
  estado.ultimaMensagem = new Date().toISOString();
  guardarHistorico(telefone, "cliente", limpo);
  console.log("recebi de", telefone, ":", limpo.slice(0, 80));

  try { await sock.sendPresenceUpdate("composing", jid); } catch (e) {}

  let dados;
  try {
    dados = await chamarLavinia(telefone, limpo);
  } catch (e) {
    console.log("erro na Lavinia:", e.message);
    /* Falhou de verdade depois das tentativas. Em vez de "tive um
       probleminha" (que esfria a venda), mantem a conversa viva. */
    await esperar(1500);
    try { await sock.sendPresenceUpdate("composing", jid); } catch (e2) {}
    await esperar(2200);
    await sock.sendMessage(jid, { text: "Deixa eu confirmar isso com a equipe e ja te respondo, tudo bem?" });
    try { await sock.sendPresenceUpdate("composing", jid); } catch (e2) {}
    await esperar(1800);
    await sock.sendMessage(jid, { text: "Enquanto isso, me conta: qual e o modelo e o ano do seu carro?" });
    estado.erros++;
    return;
  }

  const partes = Array.isArray(dados.partes) && dados.partes.length ? dados.partes : [dados.resposta];
  const esperas = Array.isArray(dados.esperas_ms) && dados.esperas_ms.length ? dados.esperas_ms : [];

  for (let i = 0; i < partes.length; i++) {
    const t = String(partes[i] || "").trim();
    if (!t) continue;
    const ms = Number(esperas[i] || 0) || Math.min(3200, 600 + t.length * 22);
    try { await sock.sendPresenceUpdate("composing", jid); } catch (e) {}
    await esperar(ms);
    await sock.sendMessage(jid, { text: t });
    guardarHistorico(telefone, "ia", t);
    estado.respostas++;
  }
  try { await sock.sendPresenceUpdate("paused", jid); } catch (e) {}

  // sobe o atendimento para o dashboard da Lavinia IA
  const textoFinal = partes.map(function (x) { return String(x || "").trim(); }).filter(Boolean).join("\n");
  if (textoFinal) registrarAtendimento(telefone, limpo, textoFinal, dados);

  // manda o que ele disse para o sistema (veiculo, agendamento, humano)
  interpretarConversa(telefone, limpo);
}

// ---------- fila de envio (agradecimento, Google, reengajamento) ----------
/* Estas mensagens NAO nascem de uma conversa: o dono decide na tela e a
   mensagem tem de sair sozinha na hora certa. A ponte busca a fila a cada
   30 segundos, envia pelo WhatsApp e avisa o Supabase do resultado. */
async function marcarFila(id, erro) {
  try {
    await fetch(SUPABASE_URL + "/functions/v1/admin/fila/" + id, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: CHAVE, "x-senha": SENHA_PAINEL },
      body: JSON.stringify(erro ? { erro: erro } : {}),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) { /* o proximo ciclo tenta de novo */ }
}

async function buscarFila() {
  if (!SENHA_PAINEL) return;
  try {
    const r = await fetch(SUPABASE_URL + "/functions/v1/admin/fila", {
      headers: { apikey: CHAVE, "x-senha": SENHA_PAINEL },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) return;
    const d = await r.json();
    const lista = Array.isArray(d && d.fila) ? d.fila : [];
    for (const item of lista) {
      const fone = String(item.telefone || "").replace(/\D/g, "");
      if (fone.length < 10) continue;
      const destino = fone.length <= 11 ? "55" + fone : fone;
      const jid = destino + "@s.whatsapp.net";
      try {
        try { await sock.sendPresenceUpdate("composing", jid); } catch (e) {}
        await esperar(1200);
        await sock.sendMessage(jid, { text: String(item.texto || "") });
        try { await sock.sendPresenceUpdate("paused", jid); } catch (e) {}
        await marcarFila(item.id, null);
        estado.proativas = (estado.proativas || 0) + 1;
        console.log("fila: enviei", item.motivo, "para", fone);
      } catch (e) {
        const erro = String((e && e.message) || e).slice(0, 200);
        console.log("fila: falhou", item.motivo, "para", fone, "-", erro);
        await marcarFila(item.id, erro);
      }
    }
  } catch (e) {
    console.log("fila: busca falhou -", String((e && e.message) || e));
  }
}

// ---------- servidor para saude e QR ----------
const servidor = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/qr") {
    if (estado.conectado) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end("<h2>WhatsApp conectado</h2><p>Numero: " + (estado.numero || "?") + "</p>");
    }
    if (!qrAtual) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end("<h2>Gerando QR...</h2><p>Atualize em 5 segundos.</p><meta http-equiv='refresh' content='5'>");
    }
    const QRCode = await import("qrcode-terminal");
    let svg = "";
    QRCode.default.generate(qrAtual, { small: true }, (q) => { svg = q; });
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end("<h2>Escaneie no WhatsApp</h2><pre style='font-size:10px;line-height:10px'>" + svg + "</pre><meta http-equiv='refresh' content='20'>");
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(estado, null, 1));
});
servidor.listen(PORTA, () => console.log("ponte no ar na porta", PORTA));

fs.mkdirSync(PASTA_AUTH, { recursive: true });

// busca a fila ao conectar e depois a cada 30 segundos
setTimeout(() => { if (estado.conectado) buscarFila(); }, 15000);
setInterval(() => { if (estado.conectado) buscarFila(); }, 30000);

conectar().catch((e) => {
  LOG.error({ erro: String(e?.message || e) }, "nao consegui iniciar");
  setTimeout(conectar, 5000);
});
