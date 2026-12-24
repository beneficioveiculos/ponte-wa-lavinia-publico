// followup.mjs — GANCHO DIÁRIO do follow-up / reengajamento (23/12/2026)
//
// O banco NAO tem pg_cron: nada chama public.programa_followup nem
// public.programa_reengajamento. Sem isso, as duas funcoes existem e nunca rodam.
//
// Aqui a ponte (processo 24h no Railway) chama as duas UMA vez por dia util,
// por volta das 09:00 de Brasilia.
//
// As duas funcoes SQL tem trava propria: so gravam na fila_mensagens quando
// config.followup_ativo / config.reengajamento_ativo estiverem 'true'.
// Chamar com as chaves em 'false' nao enfileira nada — e so o encanamento.
//
// Regras deste modulo:
//   - uma vez por dia (arquivo de estado em disco, sobrevive a reinicio/deploy)
//   - so de segunda a sexta
//   - janela 09:00-20:00 BRT: se o processo subir as 10:00 e ainda nao rodou
//     hoje, roda (recupera o dia); depois das 20h nao roda mais
//   - se a chamada falhar, NAO marca como feito: tenta de novo no proximo tick
//   - nunca lanca: erro aqui nao pode derrubar a ponte

import fs from "node:fs";
import path from "node:path";

const TZ = "America/Sao_Paulo";
const HORA_INICIO = 9;
const HORA_FIM = 20;
const INTERVALO_MS = 5 * 60 * 1000; // confere a cada 5 min
const ARQUIVO = "followup-diario.json";

const estado = {
  ultimoDia: null,      // 'YYYY-MM-DD' do ultimo dia em que rodou com sucesso
  ultimaExecucao: null, // ISO do ultimo sucesso
  tentativas: 0,
  erro: null,
  resultado: null,      // { followup: n, reengajamento: n }
};

let cfg = { url: "", chave: "", pasta: "", fetchImpl: globalThis.fetch };
let timer = null;
let rodando = false;

export function configurarFollowup({ url, chave, pasta, fetchImpl }) {
  cfg.url = String(url || "").replace(/\/+$/, "");
  cfg.chave = String(chave || "");
  cfg.pasta = String(pasta || "");
  if (typeof fetchImpl === "function") cfg.fetchImpl = fetchImpl;
}

export function estadoFollowup() {
  return { ...estado };
}

/** Data/hora de agora no fuso da loja, sem depender do fuso do servidor. */
export function agoraBR(d = new Date()) {
  const dia = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(d);
  const hora = Number(new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ, hour: "2-digit", hourCycle: "h23",
  }).format(d));
  const dow = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short" }).format(d);
  return { dia, hora, dow, diaUtil: dow !== "Sat" && dow !== "Sun" };
}

function lerEstado() {
  if (!cfg.pasta) return;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(cfg.pasta, ARQUIVO), "utf8"));
    if (j && typeof j === "object") {
      estado.ultimoDia = j.ultimoDia || null;
      estado.ultimaExecucao = j.ultimaExecucao || null;
    }
  } catch (e) { /* arquivo ainda nao existe: primeira execucao */ }
}

function gravarEstado() {
  if (!cfg.pasta) return;
  try {
    fs.mkdirSync(cfg.pasta, { recursive: true });
    fs.writeFileSync(
      path.join(cfg.pasta, ARQUIVO),
      JSON.stringify({ ultimoDia: estado.ultimoDia, ultimaExecucao: estado.ultimaExecucao }),
    );
  } catch (e) {
    console.log("FOLLOWUP: nao consegui gravar o estado -", String((e && e.message) || e));
  }
}

async function rpc(nome, corpo) {
  const r = await cfg.fetchImpl(cfg.url + "/rest/v1/rpc/" + nome, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: cfg.chave },
    body: JSON.stringify(corpo || {}),
    signal: AbortSignal.timeout(20000),
  });
  const texto = await r.text();
  if (!r.ok) throw new Error(nome + " HTTP " + r.status + " " + texto.slice(0, 160));
  let dados = null;
  try { dados = JSON.parse(texto); } catch (e) { dados = texto; }
  return dados;
}

/** Chama as duas funcoes. Devolve true se as duas responderam. */
export async function rodarFollowup() {
  // p_dry=false -> e a chamada de VERDADE. Quem decide se grava e a chave no banco.
  const fu = await rpc("programa_followup", { p_dry: false });
  const re = await rpc("programa_reengajamento", {});
  const nFu = Array.isArray(fu) ? fu.filter((x) => x && x.situacao === "PASSARIA").length : 0;
  const nRe = typeof re === "number" ? re : 0;
  estado.resultado = { followup: nFu, reengajamento: nRe };
  return estado.resultado;
}

/** Um tick: decide se e hora de rodar. Seguro para chamar a cada 5 min. */
export async function tick(agora = new Date()) {
  if (rodando) return { rodou: false, motivo: "ja rodando" };
  if (!cfg.url || !cfg.chave) return { rodou: false, motivo: "sem url/chave" };
  const t = agoraBR(agora);
  if (!t.diaUtil) return { rodou: false, motivo: "fim de semana" };
  if (t.hora < HORA_INICIO) return { rodou: false, motivo: "antes das 09:00" };
  if (t.hora >= HORA_FIM) return { rodou: false, motivo: "depois das 20:00" };
  if (estado.ultimoDia === t.dia) return { rodou: false, motivo: "ja rodou hoje" };

  rodando = true;
  try {
    const r = await rodarFollowup();
    estado.ultimoDia = t.dia;
    estado.ultimaExecucao = new Date().toISOString();
    estado.tentativas = 0;
    estado.erro = null;
    gravarEstado();
    console.log(
      "FOLLOWUP DIARIO " + t.dia + ": followup passaria=" + r.followup +
      " reengajamento=" + r.reengajamento + " (chaves decidem se grava)",
    );
    return { rodou: true, resultado: r };
  } catch (e) {
    estado.tentativas++;
    estado.erro = String((e && e.message) || e).slice(0, 200);
    console.log("FOLLOWUP DIARIO falhou (tentativa " + estado.tentativas + ") -", estado.erro);
    return { rodou: false, motivo: "erro", erro: estado.erro };
  } finally {
    rodando = false;
  }
}

/** Liga o gancho: le o estado salvo, confere agora e a cada 5 min. */
export function programarFollowup(opcoes) {
  if (opcoes) configurarFollowup(opcoes);
  lerEstado();
  const primeira = setTimeout(() => { tick().catch(() => {}); }, 20000);
  if (primeira.unref) primeira.unref();
  timer = setInterval(() => { tick().catch(() => {}); }, INTERVALO_MS);
  if (timer.unref) timer.unref();
  console.log("FOLLOWUP: gancho diario ligado (dia util, ~09:00 BRT, ultimo dia=" + (estado.ultimoDia || "nenhum") + ")");
  return timer;
}

export function pararFollowup() {
  if (timer) clearInterval(timer);
  timer = null;
}
