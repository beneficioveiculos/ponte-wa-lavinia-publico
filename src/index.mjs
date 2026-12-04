// Ponte WhatsApp <-> Lavinia (QR Code)
import * as Baileys from "@whiskeysockets/baileys";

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
const PORTA = Number(process.env.PORT || 8080);
const PASTA_AUTH = process.env.AUTH_DIR || "./auth";
const LOG = pino({ level: "info" });

const estado = { conectado: false, numero: null, desde: null, ultimaMensagem: null, erros: 0, respostas: 0 };
let sock = null;
let qrAtual = null;

const historico = new Map();
function guardarHistorico(telefone, de, texto) {
  const lista = historico.get(telefone) || [];
  lista.push({ de, texto });
  while (lista.length > 20) lista.shift();
  historico.set(telefone, lista);
}

async function chamarLavinia(telefone, texto) {
  const hist = (historico.get(telefone) || []).slice(-10);
  const resp = await fetch(SUPABASE_URL + "/functions/v1/atendimento/mensagem", {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: CHAVE },
    body: JSON.stringify({ texto, historico: hist }),
  });
  const dados = await resp.json().catch(() => ({}));
  if (!resp.ok || !dados.ok) {
    throw new Error("Lavinia: " + (dados.erro || resp.status));
  }
  return dados;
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
    browser: ["Vitrine Auto", "Chrome", "1.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      qrAtual = qr;
      console.log("\n=== ESCANEIE O QR CODE NO WHATSAPP (28 99988-6075) ===\n");
      qrcode.generate(qr, { small: true });
      console.log("\nO QR aparece tambem em /qr\n");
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

  try { await sock.sendPresenceUpdate("composing", jid); } catch (e) {}

  let dados;
  try {
    dados = await chamarLavinia(telefone, limpo);
  } catch (e) {
    console.log("erro na Lavinia:", e.message);
    await esperar(1500);
    await sock.sendMessage(jid, { text: "Oi! Tive um probleminha aqui agora. Pode me chamar de novo em instantes?" });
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
}

const servidor = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/qr") {
    if (estado.conectado) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end("<h2>WhatsApp conectado</h2><p>Numero: " + (estado.numero || "?") + "</p>");
    }
    if (!qrAtual) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end("<h2>Gerando QR...</h2><meta http-equiv='refresh' content='5'>");
    }
    const QRCode = await import("qrcode-terminal");
    let arte = "";
    QRCode.default.generate(qrAtual, { small: true }, (q) => { arte = q; });
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end("<h2>Escaneie no WhatsApp</h2><pre style='font-size:10px;line-height:10px'>" + arte + "</pre><meta http-equiv='refresh' content='20'>");
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(estado, null, 1));
});
servidor.listen(PORTA, () => console.log("ponte no ar na porta", PORTA));

fs.mkdirSync(PASTA_AUTH, { recursive: true });

conectar().catch((e) => {
  LOG.error({ erro: String(e?.message || e) }, "nao consegui iniciar");
  setTimeout(conectar, 5000);
});
