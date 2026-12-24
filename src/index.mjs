// Ponte WhatsApp <-> Lavinia (QR Code)
// Roda 24h no Railway. Recebe a mensagem do cliente, chama a Lavinia no Supabase
// e devolve a resposta pelo mesmo WhatsApp, respeitando o tempo de "digitando".
// v2 (23/12/2026): TODO envio para cliente passa por src/envio.mjs (kill switch).
import * as Baileys from "@whiskeysockets/baileys";

const makeWASocket = Baileys.makeWASocket || Baileys.default?.makeWASocket;
const useMultiFileAuthState = Baileys.useMultiFileAuthState || Baileys.default?.useMultiFileAuthState;
const DisconnectReason = Baileys.DisconnectReason || Baileys.default?.DisconnectReason;
const fetchLatestBaileysVersion = Baileys.fetchLatestBaileysVersion || Baileys.default?.fetchLatestBaileysVersion;
const downloadMediaMessage = Baileys.downloadMediaMessage || Baileys.default?.downloadMediaMessage;

if (typeof makeWASocket !== "function") {
  console.error("Baileys nao carregou corretamente (makeWASocket ausente).");
  process.exit(1);
}
import qrcode from "qrcode-terminal";
import pino from "pino";
import http from "node:http";
import fs from "node:fs";
import {
  configurarEnv,
  envioAtivo,
  estadoAtual as estadoKillSwitch,
  enviarCliente,
  registrarNaoRespondida,
} from "./envio.mjs";
import { programarFollowup, estadoFollowup } from "./followup.mjs";

const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const CHAVE = process.env.SUPABASE_CHAVE || "";
const SENHA_PAINEL = process.env.SENHA_PAINEL || "";
const PORTA = Number(process.env.PORT || 8080);
const PASTA_AUTH = process.env.AUTH_DIR || "./auth";
const LOG = pino({ level: "info" });

/* KILL SWITCH: o portao unico de envio (src/envio.mjs) le
   `config.envio_ativo`. Aqui ele recebe a URL e a chave. */
configurarEnv({ url: SUPABASE_URL, chave: CHAVE });

const estado = {
  conectado: false, numero: null, desde: null, ultimaMensagem: null,
  erros: 0, respostas: 0, proativas: 0, repetidas: 0, resgates: 0,
  juntadas: 0, naoRespondidas: 0,
};
let sock = null;
let qrAtual = null;

// ---------- historico em memoria por contato (ultimas 20 falas) ----------
const nomesZap = new Map(); // telefone -> nome do perfil do WhatsApp
const historico = new Map();
function guardarHistorico(telefone, de, texto) {
  const lista = historico.get(telefone) || [];
  lista.push({ de, texto });
  while (lista.length > 20) lista.shift();
  historico.set(telefone, lista);
}

const jaVi = new Map();
function repetida(id) {
  if (!id) return false;
  const agora = Date.now();
  for (const [k, v] of jaVi) if (agora - v.t > 600000) jaVi.delete(k);
  const v = jaVi.get(id);
  if (v && v.confirmada) return true;
  if (v && agora - v.t < 90000) return true; // ainda sendo processada
  jaVi.set(id, { t: agora, confirmada: false });
  return false;
}
function confirmar(id) {
  if (!id) return;
  const v = jaVi.get(id);
  if (v) v.confirmada = true;
}
function soltar(id) {
  if (!id) return;
  jaVi.delete(id);
}

/* Fila por contato: uma resposta por vez por cliente. */
const filas = new Map();
function porContato(telefone, tarefa) {
  const anterior = filas.get(telefone) || Promise.resolve();
  const nova = anterior
    .catch(() => {})
    .then(tarefa)
    .catch((e) => console.log("erro na fila do contato:", String((e && e.message) || e)))
    .finally(() => { if (filas.get(telefone) === nova) filas.delete(telefone); });
  filas.set(telefone, nova);
  return nova;
}

/* Junta mensagens picadas: o cliente escreve "oi" / "queria saber" / "do gol"
   em tres mensagens. Sem isso ela respondia o "oi" sozinho. */
const JUNTAR_MS = Number(process.env.JUNTAR_MS || 5000);
const JUNTAR_MAX_MS = Number(process.env.JUNTAR_MAX_MS || 30000);
/* O WhatsApp novo manda a presenca ("digitando") com o ID interno do
   contato ("<numero>@lid"), nao com o telefone. Sem traduzir, o "digitando"
   nunca encontrava o contato em `juntando` — foi o que fez a Lavinia
   responder em 5s mesmo com o cliente digitando (medido nos logs em 19/12).
   A traducao e aprendida toda vez que chega mensagem, porque a mensagem
   sempre traz o telefone certo em remoteJidAlt. */
const lidParaTelefone = new Map();  // "1234567890@lid" -> "5528999..."
const digitandoAgora = new Set();   // telefones que o WhatsApp disse estar digitando
const juntando = new Map();         // telefone -> { textos, timer, desde, jid, ids, midias }

function juntarMensagem(jid, telefone, texto, tipoMidia) {
  const atual = juntando.get(telefone) || { textos: [], midias: [], timer: null, desde: Date.now(), jid, ids: [] };
  if (atual.timer) clearTimeout(atual.timer);
  if (texto) atual.textos.push(texto);
  if (tipoMidia) atual.midias.push(tipoMidia);
  atual.jid = jid;
  atual.timer = setTimeout(() => soltarJuntar(telefone), esperarJuntar(atual));
  juntando.set(telefone, atual);
}

function esperarJuntar(atual) {
  const restanteJanela = atual.desde + JUNTAR_MAX_MS - Date.now();
  const base = digitandoAgora.has(atual.telefone) ? 1500 : JUNTAR_MS;
  return Math.max(300, Math.min(base, Math.max(300, restanteJanela)));
}

function soltarJuntar(telefone) {
  const atual = juntando.get(telefone);
  if (!atual) return;
  juntando.delete(telefone);
  estado.juntadas++;
  const texto = atual.textos.join(" ").trim();
  const nMidias = atual.midias.length;
  porContato(telefone, async () => {
    if (nMidias > 0) {
      // TODAS as fotos/audios viram UM recado so (defeito de 20/12: 8 fotos = 8 respostas)
      await responderMidia(atual.jid, telefone, nMidias, texto);
      return;
    }
    if (texto) await responder(atual.jid, telefone, texto);
  });
}

// ---------- utilidades ----------
function esperar(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function chamarLavinia(telefone, texto) {
  try {
    const r = await fetch(SUPABASE_URL + "/functions/v1/atendimento/mensagem", {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: CHAVE },
      body: JSON.stringify({ telefone, texto, nome: nomesZap.get(telefone) || null }),
      signal: AbortSignal.timeout(60000),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, erro: d.erro || ("HTTP " + r.status) };
    return { ok: true, resposta: d.resposta || d.texto || "", ...d };
  } catch (e) {
    return { ok: false, erro: String((e && e.message) || e) };
  }
}

async function avisarDono(telefone, textoCliente, erro) {
  try {
    await fetch(SUPABASE_URL + "/functions/v1/atendimento/transbordo", {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: CHAVE },
      body: JSON.stringify({ telefone, texto: textoCliente, motivo: "falha tecnica", detalhe: erro }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {}
}

async function registrarAtendimento(telefone, doCliente, daIa, dados) {
  try {
    await fetch(SUPABASE_URL + "/functions/v1/atendimento/registrar", {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: CHAVE },
      body: JSON.stringify({ telefone, do_cliente: doCliente, da_ia: daIa, ...(dados || {}) }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {}
}

async function conectar() {
  fs.mkdirSync(PASTA_AUTH, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(PASTA_AUTH);
  let versao = undefined;
  try { ({ version: versao } = await fetchLatestBaileysVersion()); } catch (e) {}

  sock = makeWASocket({
    version: versao,
    auth: state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      qrAtual = qr;
      console.log("QR disponivel: abra /qr e escaneie");
    }
    if (connection === "open") {
      qrAtual = null;
      estado.conectado = true;
      estado.desde = new Date().toISOString();
      estado.numero = (sock.user && sock.user.id ? sock.user.id.split(":")[0] : null);
      console.log("CONECTADO como", estado.numero);
    }
    if (connection === "close") {
      estado.conectado = false;
      const codigo = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output && lastDisconnect.error.output.statusCode;
      console.log("conexao fechada, codigo", codigo);
      if (codigo === DisconnectReason.loggedOut) {
        console.log("SESSAO ENCERRADA: apague a pasta auth e escaneie de novo");
      } else {
        setTimeout(() => conectar().catch((e) => console.log("erro ao reconectar:", String((e && e.message) || e))), 5000);
      }
    }
  });

  sock.ev.on("presence.update", ({ id, presences }) => {
    try {
      const bruto = String(id || "");
      const chave = bruto.includes("@") ? bruto : bruto + "@s.whatsapp.net";
      const telefone = lidParaTelefone.get(chave) || chave.split("@")[0].replace(/\D/g, "");
      if (!telefone || telefone.length < 10) return;
      const p = presences && presences[chave];
      const estadoPresenca = p && (p.lastKnownPresence || p);
      const estaDigitando = estadoPresenca === "composing" || estadoPresenca === "recording";
      if (estaDigitando) digitandoAgora.add(telefone);
      else digitandoAgora.delete(telefone);
      const atual = juntando.get(telefone);
      if (!estaDigitando && atual && atual.timer) {
        clearTimeout(atual.timer);
        atual.timer = setTimeout(() => soltarJuntar(telefone), 1200);
      }
    } catch (e) {}
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const m of messages) await tratar(m);
  });
}

async function tratar(m) {
  try {
    if (!m.message) return;
    if (m.key.fromMe) return;
    const jid = m.key.remoteJid || "";
    if (!jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid")) return;
    if (repetida(m.key.id)) return;

    const alt = m.key.remoteJidAlt ? String(m.key.remoteJidAlt) : "";
    const bruto = alt || jid;
    const telefone = bruto.split("@")[0].replace(/\D/g, "");
    if (telefone.length < 10) return;
    // aprende a traducao "@lid" -> telefone (defeito do "digitando", 19/12)
    if (jid.endsWith("@lid")) lidParaTelefone.set(jid, telefone);
    if (alt.includes("@lid")) lidParaTelefone.set(alt, telefone);
    lidParaTelefone.set(telefone + "@s.whatsapp.net", telefone);

    const nome = m.pushName;
    if (nome) nomesZap.set(telefone, nome);
    estado.ultimaMensagem = new Date().toISOString();

    let texto = "";
    let tipo = "texto";
    const msg = m.message;
    if (msg.conversation) texto = msg.conversation;
    else if (msg.extendedTextMessage?.text) texto = msg.extendedTextMessage.text;
    else if (msg.imageMessage) tipo = "imagem";
    else if (msg.audioMessage) tipo = "audio";
    else if (msg.videoMessage) tipo = "video";
    else if (msg.documentMessage) tipo = "documento";
    else if (msg.stickerMessage) tipo = "figurinha";

    if (tipo === "audio") {
      const t = await transcreverAudio(m);
      texto = t || "[audio nao transcrito]";
    }

    guardarHistorico(telefone, "cliente", texto || ("[" + tipo + "]"));
    confirmar(m.key.id);

    if (tipo !== "texto" && tipo !== "audio") {
      // midia: acumula no MESMO balde do texto (correcao de 20/12)
      juntarMensagem(jid, telefone, "", tipo);
      return;
    }
    if (!texto) return;
    juntarMensagem(jid, telefone, texto, null);
  } catch (e) {
    console.log("erro ao tratar mensagem:", String((e && e.message) || e));
  }
}

async function transcreverAudio(m) {
  try {
    const buffer = await downloadMediaMessage(m, "buffer", {}, { logger: pino({ level: "silent" }) });
    if (!buffer) return "";
    const r = await fetch(SUPABASE_URL + "/functions/v1/transcrever", {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: CHAVE },
      body: JSON.stringify({ audio: Buffer.from(buffer).toString("base64") }),
      signal: AbortSignal.timeout(120000),
    });
    const d = await r.json().catch(() => ({}));
    return d.texto || "";
  } catch (e) {
    console.log("transcricao falhou:", String((e && e.message) || e));
    return "";
  }
}

/* A loja NAO faz avaliacao por foto. A frase nunca diz "nao consegui abrir
   essa foto". Um recado so, mesmo com 8 fotos na mesma rajada. */
async function responderMidia(jid, telefone, quantidade, textoJunto) {
  const frase = "Pra avaliar seu veiculo a gente precisa ver o carro de perto — a avaliacao e presencial e leva uns 20 minutos, e voce traz o carro aqui. Me diz o modelo, o ano e a km dele?";
  try {
    try { await sock.sendPresenceUpdate("composing", jid); } catch (e) {}
    await esperar(1200);
    await enviarCliente(sock, jid, frase, "midia");
    try { await sock.sendPresenceUpdate("paused", jid); } catch (e) {}
    if (textoJunto) await responder(jid, telefone, textoJunto);
  } catch (e) {
    console.log("erro ao responder midia:", String((e && e.message) || e));
  }
}

async function responder(jid, telefone, texto) {
  try {
    try { await sock.sendPresenceUpdate("composing", jid); } catch (e) {}
    const r = await chamarLavinia(telefone, texto);
    if (!r.ok || !r.resposta) {
      await avisarDono(telefone, texto, r.erro || "sem resposta");
      estado.erros++;
      const enviado = await enviarCliente(sock, jid, "Opa, deu um probleminha aqui do meu lado. Pode me mandar sua mensagem de novo em instantes?", "falha");
      if (!enviado.enviado) await registrarNaoRespondida(telefone, texto, enviado.motivo || "falha tecnica");
      return;
    }
    const t = String(r.resposta).trim();
    estado.respostas++;
    await enviarCliente(sock, jid, t, "resposta");
    try { await sock.sendPresenceUpdate("paused", jid); } catch (e) {}
  } catch (e) {
    console.log("erro ao responder:", String((e && e.message) || e));
  }
}

/* DESLIGADO em 23/12: o resgate automatico disparava retomada para lead
   antigo. A funcao sem_resposta no Supabase responde 503. Vazio de proposito. */
async function resgatarSemResposta() {
  return;
}

// ---------- fila de envio ----------
async function marcarFila(id, erro) {
  try {
    await fetch(SUPABASE_URL + "/functions/v1/admin/fila/" + id, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: CHAVE, "x-senha": SENHA_PAINEL },
      body: JSON.stringify(erro ? { erro: erro } : {}),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {}
}

/* ESPACAMENTO (18/12, do sistema de referencia): no maximo UMA mensagem
   proativa a cada 60 segundos. Sem isso, quando a fila tem 8 resgates
   vencidos ao mesmo tempo, a ponte dispara 8 em seguida e o WhatsApp
   entende como disparo em massa. */
let ultimaProativa = 0;
const ESPACO_PROATIVA_MS = 60000;

async function buscarFila() {
  if (!SENHA_PAINEL) return;
  /* KILL SWITCH: fila parada. As linhas continuam PENDENTES no banco
     (enviado_em nulo), entao quando o envio voltar elas saem — nada se perde. */
  if (!(await envioAtivo())) {
    if (!buscarFila.avisou) {
      console.log("KILL SWITCH: fila de envio parada (nada sai)");
      buscarFila.avisou = true;
    }
    return;
  }
  buscarFila.avisou = false;
  if (Date.now() - ultimaProativa < ESPACO_PROATIVA_MS) {
    const faltam = Math.ceil((ESPACO_PROATIVA_MS - (Date.now() - ultimaProativa)) / 1000);
    console.log("fila: aguardando espacamento de 60s (" + faltam + "s)");
    return;
  }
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
        const r = await enviarCliente(sock, jid, String(item.texto || ""), "fila:" + item.motivo);
        if (!r.enviado) throw new Error(r.motivo);
        try { await sock.sendPresenceUpdate("paused", jid); } catch (e) {}
        await marcarFila(item.id, null);
        estado.proativas = (estado.proativas || 0) + 1;
        ultimaProativa = Date.now();
        console.log("fila: enviei", item.motivo, "para", fone);
        break;   // uma por vez: a proxima espera 60s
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
  res.end(JSON.stringify({ ...estado, envio: estadoKillSwitch(), followup: estadoFollowup() }, null, 1));
});
servidor.listen(PORTA, () => console.log("ponte no ar na porta", PORTA));

fs.mkdirSync(PASTA_AUTH, { recursive: true });

setTimeout(() => { if (estado.conectado) buscarFila(); }, 15000);
setInterval(() => { if (estado.conectado) buscarFila(); }, 30000);

/* FOLLOWUP DIARIO (23/12): o banco nao tem pg_cron. Uma vez por dia util,
   ~09:00 BRT, chama programa_followup(false) e programa_reengajamento().
   As chaves config.followup_ativo / config.reengajamento_ativo decidem se
   algo entra na fila — as funcoes nao dependem de a ponte estar conectada. */
programarFollowup({ url: SUPABASE_URL, chave: CHAVE, pasta: PASTA_AUTH });

setTimeout(() => { if (estado.conectado) resgatarSemResposta(); }, 60000);
setInterval(() => { if (estado.conectado) resgatarSemResposta(); }, 120000);

conectar().catch((e) => {
  LOG.error({ erro: String(e?.message || e) }, "nao consegui iniciar");
  setTimeout(conectar, 5000);
});
