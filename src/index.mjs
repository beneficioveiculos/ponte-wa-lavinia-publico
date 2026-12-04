// Ponte WhatsApp <-> Lavinia (QR Code + codigo de pareamento)
import * as Baileys from "@whiskeysockets/baileys";

const makeWASocket = Baileys.makeWASocket || Baileys.default?.makeWASocket;
const useMultiFileAuthState = Baileys.useMultiFileAuthState || Baileys.default?.useMultiFileAuthState;
const DisconnectReason = Baileys.DisconnectReason || Baileys.default?.DisconnectReason;
const fetchLatestBaileysVersion = Baileys.fetchLatestBaileysVersion || Baileys.default?.fetchLatestBaileysVersion;
const Browsers = Baileys.Browsers || Baileys.default?.Browsers;

if (typeof makeWASocket !== "function") {
  console.error("Baileys nao carregou corretamente (makeWASocket ausente).");
  process.exit(1);
}
import QRCodeLib from "qrcode";
import qrcode from "qrcode-terminal";
import pino from "pino";
import http from "node:http";
import fs from "node:fs";

const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const CHAVE = process.env.SUPABASE_CHAVE || "";
const PORTA = Number(process.env.PORT || 8080);
const PASTA_AUTH = process.env.AUTH_DIR || "./auth";
const PAREAmento = (process.env.PAIRING_NUMBER || "").replace(/\D/g, "");
const LOG = pino({ level: "info" });

const estado = { conectado: false, numero: null, desde: null, ultimaMensagem: null, erros: 0, respostas: 0, codigoPareamento: null };
let sock = null;
let qrAtual = null;
const historico = new Map();

function guardarHistorico(telefone, de, texto) {
  const lista = historico.get(telefone) || [];
  lista.push({ de, texto });
  while (lista.length > 20) lista.shift();
  historico.set(telefone, lista);
}

/* O Google devolve 503 "high demand" de vez em quando, por poucos segundos.
   Antes a ponte desistia na primeira falha e o cliente recebia "tive um
   probleminha" no meio de uma venda. Agora insiste antes de desistir. */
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

function esperar(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function conectar() {
  const { state, saveCreds } = await useMultiFileAuthState(PASTA_AUTH);
  const { version } = await fetchLatestBaileysVersion();
  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: (Browsers && Browsers.ubuntu) ? Browsers.ubuntu("Chrome") : ["Vitrine Auto", "Chrome", "1.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on("creds.update", saveCreds);

  // codigo de pareamento (mais facil que QR): aparece em /codigo
  if (!state.creds.registered && PAREAmento && PAREAmento.length >= 12) {
    setTimeout(async () => {
      try {
        const codigo = await sock.requestPairingCode(PAREAmento);
        estado.codigoPareamento = codigo;
        console.log("CODIGO DE PAREAMENTO:", codigo);
      } catch (e) {
        console.log("falha ao pedir codigo:", e.message);
      }
    }, 4000);
  }

  sock.ev.on("connection.update", async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      qrAtual = qr;
      console.log("QR gerado (veja /qr ou /qr.png)");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open") {
      estado.conectado = true;
      estado.desde = new Date().toISOString();
      estado.numero = sock.user?.id?.split(":")[0] || null;
      estado.codigoPareamento = null;
      qrAtual = null;
      console.log("CONECTADO como", estado.numero);
    }
    if (connection === "close") {
      estado.conectado = false;
      const codigo = lastDisconnect?.error?.output?.statusCode;
      console.log("Conexao caiu. codigo", codigo);
      if (codigo !== DisconnectReason.loggedOut) setTimeout(conectar, 3000);
      else console.log("Sessao encerrada (logout). Apague a pasta auth e escaneie de novo.");
    }
  });

  sock.ev.on("messages.upsert", async (ev) => {
    if (ev.type !== "notify") return;
    for (const m of ev.messages) {
      try { await tratar(m); }
      catch (e) { estado.erros++; LOG.error({ erro: String(e?.message || e) }, "falha ao tratar mensagem"); }
    }
  });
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

  const telefone = jid.split("@")[0].replace(/\D/g, "");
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
       probleminha" (que esfria a venda), mantem a conversa viva e ganha
       tempo para a equipe assumir. */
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

  const partes = Array.isArray(dados.partes) && dados.partes.length ? dados.partes : [dados.resposta || dados.texto || ""];
  const esperas = Array.isArray(dados.esperas_ms) ? dados.esperas_ms : [];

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
}

const servidor = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (url.pathname === "/qr.png") {
    if (!qrAtual) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ erro: estado.conectado ? "ja conectado" : "qr ainda nao gerado" }));
    }
    try {
      const png = await QRCodeLib.toBuffer(qrAtual, { type: "png", width: 720, margin: 2 });
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
      return res.end(png);
    } catch (e) {
      res.writeHead(500);
      return res.end("erro ao gerar imagem");
    }
  }

  if (url.pathname === "/codigo") {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ codigo: estado.codigoPareamento, conectado: estado.conectado, numero: estado.numero }));
  }

  if (url.pathname === "/qr") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (estado.conectado) return res.end("<h2>WhatsApp conectado</h2><p>Numero: " + (estado.numero || "?") + "</p>");
    return res.end("<html><head><meta name='viewport' content='width=device-width,initial-scale=1'><meta http-equiv='refresh' content='15'></head><body style='font-family:sans-serif;text-align:center;background:#fff'><h2>Escaneie no WhatsApp</h2><img src='/qr.png?t=" + Date.now() + "' style='width:min(90vw,420px);image-rendering:pixelated'><p>WhatsApp &gt; Aparelhos conectados &gt; Conectar aparelho</p></body></html>");
  }

  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(estado, null, 1));
});
servidor.listen(PORTA, () => console.log("ponte no ar na porta", PORTA));

fs.mkdirSync(PASTA_AUTH, { recursive: true });

conectar().catch((e) => {
  LOG.error({ erro: String(e?.message || e) }, "nao consegui iniciar");
  setTimeout(conectar, 5000);
});
