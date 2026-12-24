// envio.mjs — KILL SWITCH da Lavinia (v63, 23/12/2026)
//
// PORTÃO ÚNICO de envio para CLIENTE. Nenhum caminho da ponte fala com o
// WhatsApp sem passar por aqui: resposta à mensagem, recado de mídia, aviso
// de falha técnica, fila (confirmação/lembrete/resgate) e resgate.
//
// A verdade é UMA chave no banco: `config.envio_ativo`.
//   - valor ausente, vazio, "false" ou qualquer coisa != ligado  -> BLOQUEADO
//   - "true" | "1" | "on" | "sim" | "yes" | "ligado"             -> liberado
//
// Falha de leitura NÃO libera: mantém o último estado conhecido e, se nunca
// leu, bloqueia (padrão desligado). É de propósito: chave de segurança que
// abre sozinha quando a rede pisca não é chave de segurança.

const CACHE_MS = 10000; // relê no máximo a cada 10 s (liga/desliga em ~10 s)
const RESERVA_SEG = 60; // se o servidor cair, tenta de novo em 1 min

const estado = {
  ativo: false,
  valor: null,
  lidoEm: 0,
  erro: "nunca lido",
  leituras: 0,
  barradas: 0,
  enviadas: 0,
};

let cfg = { url: "", chave: "" };
let emVoo = null;
const ouvintes = [];

export function configurarEnv({ url, chave }) {
  cfg = { url: String(url || "").replace(/\/+$/, ""), chave: String(chave || "") };
}

export function aoAtualizar(fn) {
  if (typeof fn === "function") ouvintes.push(fn);
}
function avisar() {
  for (const f of ouvintes) {
    try { f(estadoAtual()); } catch (e) { /* ouvinte quebrado não derruba o envio */ }
  }
}

export function estadoAtual() {
  return { ...estado };
}

/** Lê a chave. Cache curto; `forcar` ignora o cache. */
export async function envioAtivo(forcar = false) {
  const agora = Date.now();
  if (!forcar && estado.lidoEm && agora - estado.lidoEm < CACHE_MS) return estado.ativo;
  if (emVoo) return (await emVoo).ativo;
  emVoo = (async () => {
    try {
      const r = await fetch(cfg.url + "/functions/v1/atendimento/envio", {
        headers: { apikey: cfg.chave },
        signal: AbortSignal.timeout(10000),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || typeof d?.envio_ativo !== "boolean") {
        throw new Error("resposta inesperada: " + r.status + " " + JSON.stringify(d).slice(0, 120));
      }
      const antes = estado.ativo;
      estado.ativo = d.envio_ativo;
      estado.valor = String(d.valor ?? (d.envio_ativo ? "true" : "false"));
      estado.erro = null;
      estado.lidoEm = Date.now();
      estado.leituras++;
      if (antes !== estado.ativo) {
        console.log(
          estado.ativo
            ? "KILL SWITCH: ENVIO LIBERADO"
            : "KILL SWITCH: ENVIO BLOQUEADO - nada sai para cliente",
        );
        avisar();
      }
      return estado;
    } catch (e) {
      // NÃO abre por falha: mantém o último estado conhecido.
      estado.erro = String((e && e.message) || e).slice(0, 200);
      estado.lidoEm = Date.now() - (CACHE_MS - RESERVA_SEG * 1000);
      console.log("KILL SWITCH: nao consegui ler a chave -", estado.erro,
        "| mantendo envio", estado.ativo ? "liberado" : "bloqueado");
      return estado;
    } finally {
      emVoo = null;
    }
  })();
  return (await emVoo).ativo;
}

/** Envia texto para o cliente. Devolve {enviado, motivo}. */
export async function enviarCliente(sock, jid, texto, intencao = "resposta") {
  const t = String(texto || "").trim();
  if (!t) return { enviado: false, motivo: "texto vazio" };
  if (!(await envioAtivo())) {
    estado.barradas++;
    console.log("KILL SWITCH: barrado", intencao, "para", jid);
    return { enviado: false, motivo: "envio desativado (kill switch)" };
  }
  await sock.sendMessage(jid, { text: t });
  estado.enviadas++;
  return { enviado: true };
}

/** Registra que o cliente escreveu e não vai ser respondido. Nunca lança. */
export async function registrarNaoRespondida(telefone, texto, motivo) {
  try {
    const r = await fetch(cfg.url + "/functions/v1/atendimento/nao-respondida", {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: cfg.chave },
      body: JSON.stringify({ telefone, texto, motivo }),
      signal: AbortSignal.timeout(15000),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.ok === false) {
      console.log("nao-respondida falhou:", d.erro || r.status);
      return false;
    }
    return true;
  } catch (e) {
    console.log("nao-respondida falhou:", String((e && e.message) || e));
    return false;
  }
}
