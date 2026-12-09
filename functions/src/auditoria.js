"use strict";

/**
 * Trilha de auditoria do /caixa/ (caixa_auditoria).
 *
 * Registra quem fez o quê, quando, com que motivo e com que resultado — sem
 * dados pessoais em claro. Detalhes passam por um filtro que descarta chaves
 * com cara de PII e valores com cara de e-mail, para que um descuido em quem
 * chama não vire vazamento permanente no log.
 */

const { COL } = require("./config");
const { db, agoraTs, serializar, redigirEmails } = require("./util");

const CHAVES_PROIBIDAS = /^(nome|email|e-mail|novoNome|novoEmail|contato|to|token|senha|password)$/i;

/**
 * Texto livre que vai para a trilha (motivo digitado por admin/suporte):
 * e-mails inteiros viram "[e-mail omitido]", máscaras ficam. Nomes não dão
 * para filtrar com segurança; a tela orienta a não escrevê-los.
 */
function redigirTexto(s, max = 500) {
  return redigirEmails(String(s), max);
}

function limparDetalhes(v, profundidade = 0) {
  if (v == null || profundidade > 4) return v == null ? null : "[…]";
  if (typeof v === "string") {
    // Mantém máscaras como "a•••@x.com"; apaga e-mails inteiros.
    return redigirTexto(v, 500);
  }
  if (typeof v === "number" || typeof v === "boolean") return v;
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => limparDetalhes(x, profundidade + 1));
  if (typeof v === "object") {
    if (typeof v.toMillis === "function") return v;
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (CHAVES_PROIBIDAS.test(k)) continue;
      out[k] = limparDetalhes(val, profundidade + 1);
    }
    return out;
  }
  return String(v).slice(0, 200);
}

/**
 * Monta a entrada. `tx` opcional: dentro de uma transação a auditoria entra no
 * mesmo commit da mudança (ou nenhuma das duas acontece).
 */
function entrada({ ator, papel, acao, entidade, motivo, resultado = "ok", detalhes }) {
  return {
    ator: ator || "sistema",
    papel: papel || null,
    acao: String(acao || "desconhecida"),
    entidade: entidade && entidade.tipo ? { tipo: String(entidade.tipo), id: entidade.id == null ? null : String(entidade.id) } : null,
    quando: agoraTs(),
    motivo: motivo ? redigirTexto(motivo, 500) : null,
    resultado,
    detalhes: limparDetalhes(detalhes || {}),
  };
}

async function registrar(dados, tx) {
  const ref = db().collection(COL.auditoria).doc();
  const doc = entrada(dados);
  if (tx) {
    tx.create(ref, doc);
    return ref.id;
  }
  await ref.create(doc);
  return ref.id;
}

/** Nunca deixa a auditoria derrubar a operação principal (ex.: registrar negação). */
async function registrarSemFalhar(dados) {
  try {
    return await registrar(dados);
  } catch (e) {
    require("firebase-functions/logger").error("Falha ao gravar auditoria", { acao: dados && dados.acao, erro: e.message });
    return null;
  }
}

async function listar({ limite = 100 } = {}) {
  const n = Math.max(1, Math.min(500, Number(limite) || 100));
  const snap = await db().collection(COL.auditoria).orderBy("quando", "desc").limit(n).get();
  return snap.docs.map((d) => serializar({ id: d.id, ...d.data() }));
}

module.exports = { registrar, registrarSemFalhar, listar, limparDetalhes, redigirTexto, entrada };
