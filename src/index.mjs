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

function juntarMensagem(telefone, jid, texto, idMensagem, tipoMidia) {
  let p = juntando.get(telefone);
  if (!p) {
    p = { textos: [], timer: null, desde: Date.now(), jid, ids: [], midias: [] };
    juntando.set(telefone, p);
  }
  if (texto) p.textos.push(texto);
  /* MIDIA (20/12, caso Roney): antes a foto NAO passava por aqui — ia direto
     para a fila do contato. O cliente mandou 8 fotos e recebeu 8 mensagens
     iguais, e a mensagem de texto dele ficou presa atras. Agora a midia
     junta como o texto: 5 s de espera e UM recado so. */
  if (tipoMidia) p.midias.push(tipoMidia);
  if (idMensagem) p.ids.push(idMensagem);
  p.jid = jid;
  agendarJuntar(telefone);
}

function agendarJuntar(telefone) {
  const p = juntando.get(telefone);
  if (!p) return;
  if (p.timer) clearTimeout(p.timer);
  p.timer = setTimeout(() => soltarJuntar(telefone), JUNTAR_MS);
}

function soltarJuntar(telefone, forcar) {
  const p = juntando.get(telefone);
  if (!p) return;
  const esperou = Date.now() - p.desde;
  if (!forcar && digitandoAgora.has(telefone) && esperou < JUNTAR_MAX_MS) {
    if (p.timer) clearTimeout(p.timer);
    p.timer = setTimeout(() => soltarJuntar(telefone), 1500);
    return;
  }
  if (p.timer) clearTimeout(p.timer);
  juntando.delete(telefone);
  const texto = p.textos.join(" ").replace(/\s+/g, " ").trim();
  /* so midia, sem texto: UM recado sobre o que ele mandou, por mais fotos
     que sejam (era 1 recado por foto). */
  if (!texto && p.midias && p.midias.length) {
    const tipo = p.midias[p.midias.length - 1];
    const quantas = p.midias.length;
    console.log("midia juntada de", telefone, "-", quantas, "arquivo(s), tipo:", tipo);
    porContato(telefone, async () => {
      estado.ultimaMensagem = new Date().toISOString();
      if (!(await envioAtivo())) {
        const okReg = await registrarNaoRespondida(telefone, "(" + tipo + " sem texto)", "kill switch");
        estado.naoRespondidas = (estado.naoRespondidas || 0) + 1;
        console.log("KILL SWITCH: midia de", telefone, "registrada e nao respondida", okReg ? "" : "(FALHOU registrar)");
        for (const id of p.ids) confirmar(id);
        return;
      }
      await responderMidia(p.jid, telefone, tipo);
      for (const id of p.ids) confirmar(id);
    });
    return;
  }
  if (!texto) {
    for (const id of p.ids) soltar(id);
    return;
  }
  const ids = p.ids.slice();
  if (ids.length > 1) estado.juntadas = (estado.juntadas || 0) + 1;
  console.log("respondendo", telefone, "apos", Math.round(esperou / 1000) + "s,", ids.length, "mensagem(ns) juntada(s)");
  porContato(telefone, async () => {
    estado.ultimaMensagem = new Date().toISOString();
    guardarHistorico(telefone, "cliente", texto);
    /* KILL SWITCH: desligado, nada sai e nada e gerado. A mensagem do
       cliente fica REGISTRADA (mensagens + marcador de sistema) para o
       dono responder pelo WhatsApp dele. */
    if (!(await envioAtivo())) {
      const okReg = await registrarNaoRespondida(telefone, texto, "kill switch");
      estado.naoRespondidas = (estado.naoRespondidas || 0) + 1;
      console.log("KILL SWITCH: mensagem de", telefone, "registrada e nao respondida", okReg ? "" : "(FALHOU registrar)");
      for (const id of ids) confirmar(id);
      return;
    }
    const saiu = await responder(p.jid, telefone, texto);
    for (const id of ids) {
      if (saiu !== false) confirmar(id);
      else soltar(id);
    }
  });
}

// ---------- fala com a Lavinia ----------
const ESPERAS = [0, 1200, 2500, 4000];

async function chamarLavinia(telefone, texto) {
  const hist = (historico.get(telefone) || []).slice(-10);
  const nomeCliente = nomesZap.get(telefone) || "";
  let ultimoErro = "sem tentativa";
  for (let i = 0; i < ESPERAS.length; i++) {
    if (ESPERAS[i]) await new Promise((r) => setTimeout(r, ESPERAS[i]));
    let resp;
    try {
      resp = await fetch(SUPABASE_URL + "/functions/v1/atendimento/mensagem", {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: CHAVE },
        body: JSON.stringify({ texto, historico: hist, telefone, nome_cliente: nomeCliente }),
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

/* Avisa o dono no WhatsApp quando a IA falha. */
const avisosRecentes = new Map();
async function avisarDono(telefone, textoCliente, erro) {
  try {
    const agora = Date.now();
    for (const [k, t] of avisosRecentes) if (agora - t > 1800000) avisosRecentes.delete(k);
    if (avisosRecentes.has(telefone)) return;
    avisosRecentes.set(telefone, agora);
    const r = await fetch(SUPABASE_URL + "/functions/v1/atendimento/config", {
      headers: { apikey: CHAVE },
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return;
    const corpo = await r.json();
    const dono = String((corpo && corpo.config && corpo.config.telefone_dono) || "").replace(/\D/g, "");
    if (dono.length < 10) return;
    const destino = (dono.length <= 11 ? "55" + dono : dono) + "@s.whatsapp.net";
    const msg = "ALERTA - falha na Lavinia\n\nCliente " + telefone + " ficou sem resposta automatica.\n" +
      "Mensagem dele: \"" + String(textoCliente).slice(0, 160) + "\"\nErro: " + String(erro).slice(0, 100) +
      "\n\nResponda esse cliente manualmente.";
    /* Este envio e para o DONO, nao para cliente: fica fora do kill switch
       de proposito (e por ele que o dono descobre a falha). */
    await sock.sendMessage(destino, { text: msg });
    console.log("avisei o dono sobre a falha com", telefone);
  } catch (e) {
    console.log("nao consegui avisar o dono:", String((e && e.message) || e));
  }
}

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

  /* O WhatsApp avisa quando o contato esta digitando. Usamos isso para
     segurar a resposta ate ele parar. */
  sock.ev.on("presence.update", (u) => {
    try {
      const jid = String(u?.id || "");
      /* o evento costuma vir como "<numero>@lid": traduz para o telefone
         que a conversa usa. Se nao houver traducao ainda, tenta os dois. */
      let fone = lidParaTelefone.get(jid) || "";
      /* 2o caminho: casa pelo proprio identificador guardado na conversa.
         Funciona mesmo quando a presenca chega antes de qualquer mensagem
         deste contato (cliente digitando pela primeira vez). */
      if (!fone) {
        for (const [tel, pend] of juntando) {
          if (pend && pend.jid === jid) { fone = tel; break; }
        }
      }
      /* 3o caminho: o formato antigo, que ja vinha com o telefone. */
      if (!fone) {
        const bruto = jid.split("@")[0].split(":")[0].replace(/\D/g, "");
        if (bruto.length >= 10 && bruto.length <= 13 && (juntando.has(bruto) || jid.endsWith("@s.whatsapp.net"))) {
          fone = bruto;
        }
      }
      if (!fone || fone.length < 10) return;
      const lista = u?.presences ? Object.values(u.presences) : [];
      const alguemDigitando = lista.some((p) => p && (p.lastKnownPresence === "composing"));
      if (alguemDigitando) {
        if (!digitandoAgora.has(fone)) {
          console.log("cliente digitando:", fone, "- segurando a resposta");
        }
        digitandoAgora.add(fone);
        if (juntando.has(fone)) agendarJuntar(fone);
      } else {
        digitandoAgora.delete(fone);
        if (juntando.has(fone)) {
          const p = juntando.get(fone);
          if (p && p.timer) clearTimeout(p.timer);
          if (p) p.timer = setTimeout(() => soltarJuntar(fone), 1200);
        }
      }
    } catch (e) {}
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
   "@lid"), nao pelo telefone. O telefone verdadeiro vem em remoteJidAlt. */
function telefoneDe(m, jid) {
  const cands = [m.key?.remoteJidAlt, m.key?.participantAlt, m.key?.senderPn, m.key?.participantPn, jid];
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
  const nomeZap = String(m.pushName || "").trim().slice(0, 60);
  if (!jid || jid.endsWith("@g.us")) return;
  if (jid === "status@broadcast") return;
  if (m.key?.fromMe) return;
  if (repetida(m.key?.id)) {
    estado.repetidas = (estado.repetidas || 0) + 1;
    const quem = telefoneDe(m, jid) || jid;
    console.log("mensagem repetida ignorada:", m.key?.id, "| de:", quem);
    return;
  }
  const texto =
    m.message?.conversation ||
    m.message?.extendedTextMessage?.text ||
    m.message?.imageMessage?.caption ||
    m.message?.videoMessage?.caption ||
    "";
  let limpo = String(texto).trim();

  if (!limpo) {
    const tipo =
      (m.message?.audioMessage && "audio") ||
      (m.message?.imageMessage && "foto") ||
      (m.message?.videoMessage && "video") ||
      (m.message?.stickerMessage && "figurinha") ||
      (m.message?.documentMessage && "documento") ||
      "";
    if (!tipo) {
      console.log("mensagem sem texto e sem midia, id liberado:", m.key?.id);
      soltar(m.key?.id);
      return;
    }
    const telefoneMidia = telefoneDe(m, jid);
    if (telefoneMidia && tipo === "audio") {
      const transcrito = await transcreverAudio(m);
      if (transcrito && transcrito.replace(/\[inaudivel\]/gi, "").trim().length >= 2) {
        console.log("audio transcrito de", telefoneMidia, ":", transcrito.slice(0, 70));
        if (nomeZap && nomeZap.length >= 2) nomesZap.set(telefoneMidia, nomeZap);
        try { await sock.presenceSubscribe(jid); } catch (e) {}
        juntarMensagem(telefoneMidia, jid, transcrito, m.key?.id);
        return;
      }
      console.log("audio nao transcrito de", telefoneMidia, "- cai no pedido por escrito");
    }
    if (telefoneMidia) {
      console.log("midia sem texto de", telefoneMidia, "tipo:", tipo);
      /* vai para o acumulador, nao para a fila: varias fotos = um recado */
      juntarMensagem(telefoneMidia, jid, "", m.key?.id, tipo);
    } else {
      console.log("midia sem texto e sem telefone, de", jid);
      soltar(m.key?.id);
    }
    return;
  }

  const telefone = telefoneDe(m, jid);
  if (!telefone) {
    console.log("SEM TELEFONE de", jid, "| remoteJidAlt:", m.key?.remoteJidAlt || "(vazio)");
    soltar(m.key?.id);
    return;
  }

  if (nomeZap && nomeZap.length >= 2) nomesZap.set(telefone, nomeZap);

  /* guarda a traducao do ID interno para o telefone, para a presenca achar */
  try {
    const lid = String(m.key?.remoteJid || "");
    if (lid.endsWith("@lid")) lidParaTelefone.set(lid, telefone);
    const alt = String(m.key?.remoteJidAlt || "");
    if (alt.endsWith("@lid")) lidParaTelefone.set(alt, telefone);
    if (m.key?.senderLid) lidParaTelefone.set(String(m.key.senderLid), telefone);
  } catch (e) {}

  try { await sock.presenceSubscribe(jid); } catch (e) {}
  console.log("recebi de", telefone, "(" + (nomeZap || "sem nome") + "):", limpo.slice(0, 60));
  juntarMensagem(telefone, jid, limpo, m.key?.id);
}

/* AUDIO (ligado em 17/12, a pedido do dono).
   Antes, audio caia no "me escreve por favor" — e cliente que manda audio
   raramente gosta de digitar. Agora a ponte baixa o audio, manda para a
   funcao /transcrever (mesma chave do Google que a Lavinia ja usa) e o texto
   transcrito segue o caminho normal: entra na fila de 5s, vira historico e a
   Lavinia responde como se o cliente tivesse escrito. */
async function transcreverAudio(m) {
  try {
    const buffer = await downloadMediaMessage(m, "buffer", {}, { logger: pino({ level: "silent" }) });
    if (!buffer) return "";
    const b64 = Buffer.from(buffer).toString("base64");
    const resp = await fetch(SUPABASE_URL + "/functions/v1/transcrever", {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: CHAVE },
      body: JSON.stringify({
        audio_base64: b64,
        mimetype: m.message?.audioMessage?.mimetype || "audio/ogg",
        segundos: Number(m.message?.audioMessage?.seconds || 0),
      }),
      signal: AbortSignal.timeout(60000),
    });
    const dados = await resp.json().catch(() => ({}));
    if (!resp.ok || !dados?.ok || !dados?.texto) {
      console.log("audio: transcricao falhou -", String(dados?.erro || resp.status).slice(0, 160));
      return "";
    }
    return String(dados.texto).replace(/\s+/g, " ").trim();
  } catch (e) {
    console.log("audio: erro ao transcrever -", String((e && e.message) || e));
    return "";
  }
}

async function responderMidia(jid, telefone, tipo) {
  /* Sem "Oi!" aqui: este recado cai no MEIO de uma conversa ja em andamento
     e cumprimentar parecia comecar do zero.

     FOTO (20/12, pedido do dono): antes ela dizia "Nao consegui abrir essa
     foto por aqui", o que soa a defeito e ainda dava a entender que a loja
     deveria ver a imagem. A loja NAO faz avaliacao por foto. A resposta
     certa diz exatamente isso, com naturalidade e puxando para a avaliacao
     presencial — o cliente TRAZ o carro. */
  const frases = {
    audio: "Nao consegui ouvir esse audio aqui, consegue me escrever o que voce precisa?",
    foto: "A gente nao faz avaliacao por foto, viu? A avaliacao e presencial: voce traz o carro aqui na loja e a gente olha tudo junto, em uns 20 minutinhos. Quer que eu ja deixe um horario pra voce?",
    video: "A gente nao avalia por video, viu? A avaliacao e presencial: voce traz o carro aqui na loja, em uns 20 minutinhos. Quer que eu ja deixe um horario?",
    figurinha: "Rs, essa figurinha eu nao consegui abrir. Me conta, como posso te ajudar?",
    documento: "Por aqui eu so consigo ler texto. Me escreve o que voce precisa?",
  };
  const frase = frases[tipo] || "Me conta por escrito o que voce precisa?";
  console.log("recado de midia para", telefone, "tipo:", tipo);
  try { await sock.sendPresenceUpdate("composing", jid); } catch (e) {}
  await esperar(1200);
  try {
    await enviarCliente(sock, jid, frase, "midia");
    guardarHistorico(telefone, "ia", frase);
    estado.respostas++;
  } catch (e) {
    estado.erros++;
    console.log("falha ao responder midia:", String((e && e.message) || e));
    return false;
  }
  try { await sock.sendPresenceUpdate("paused", jid); } catch (e) {}
  return true;
}

async function responder(jid, telefone, limpo) {
  try { await sock.sendPresenceUpdate("composing", jid); } catch (e) {}

  let dados;
  try {
    dados = await chamarLavinia(telefone, limpo);
  } catch (e) {
    console.log("erro na Lavinia:", e.message);
    estado.erros++;
    try { await sock.sendPresenceUpdate("composing", jid); } catch (e2) {}
    await esperar(1400);
    let saiu = true;
    try {
      await enviarCliente(sock, jid, "Opa, deu um probleminha aqui do meu lado. Pode me mandar sua mensagem de novo em instantes?", "falha");
      guardarHistorico(telefone, "ia", "(falha tecnica)");
      estado.respostas++;
    } catch (e2) {
      saiu = false;
      console.log("nao consegui nem avisar o cliente:", String((e2 && e2.message) || e2));
    }
    try { await sock.sendPresenceUpdate("paused", jid); } catch (e2) {}
    registrarAtendimento(telefone, limpo, "(falha tecnica: a IA nao respondeu)", {});
    await avisarDono(telefone, limpo, String(e.message || e));
    return saiu;
  }

  const partes = Array.isArray(dados.partes) && dados.partes.length ? dados.partes : [dados.resposta];
  const esperas = Array.isArray(dados.esperas_ms) && dados.esperas_ms.length ? dados.esperas_ms : [];

  for (let i = 0; i < partes.length; i++) {
    const t = String(partes[i] || "").trim();
    if (!t) continue;
    const ms = Number(esperas[i] || 0) || Math.min(3200, 600 + t.length * 22);
    try { await sock.sendPresenceUpdate("composing", jid); } catch (e) {}
    await esperar(ms);
    await enviarCliente(sock, jid, t, "resposta");
    guardarHistorico(telefone, "ia", t);
    estado.respostas++;
  }
  try { await sock.sendPresenceUpdate("paused", jid); } catch (e) {}

  const textoFinal = partes.map(function (x) { return String(x || "").trim(); }).filter(Boolean).join("\n");
  if (textoFinal) registrarAtendimento(telefone, limpo, textoFinal, dados);

  interpretarConversa(telefone, limpo);
  return true;
}

// ---------- resgate: cliente que escreveu e ficou sem resposta ----------
const jaResgatado = new Map();
async function resgatarSemResposta() {
  if (!SENHA_PAINEL) return;
  if (!(await envioAtivo())) return;
  try {
    const r = await fetch(SUPABASE_URL + "/functions/v1/sem_resposta", {
      headers: { apikey: CHAVE, "x-senha": SENHA_PAINEL },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) return;
    const d = await r.json();
    const lista = Array.isArray(d && d.clientes) ? d.clientes : [];
    for (const item of lista) {
      const fone = String(item.telefone || "").replace(/\D/g, "");
      const texto = String(item.texto || "").trim();
      if (fone.length < 10 || !texto) continue;
      const chave = fone + "|" + String(item.quando || "");
      const agora = Date.now();
      for (const [k, t] of jaResgatado) if (agora - t > 3600000) jaResgatado.delete(k);
      if (jaResgatado.has(chave)) continue;
      jaResgatado.set(chave, agora);
      const destino = (fone.length <= 11 ? "55" + fone : fone) + "@s.whatsapp.net";
      if (item.nome && String(item.nome).length >= 2) nomesZap.set(fone, String(item.nome));
      console.log("RESGATE: cliente", fone, "ficou sem resposta -", texto.slice(0, 55));
      estado.resgates = (estado.resgates || 0) + 1;
      await porContato(fone, async () => {
        await responder(destino, fone, texto);
      });
    }
  } catch (e) {
    console.log("resgate falhou -", String((e && e.message) || e));
  }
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
