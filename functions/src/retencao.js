"use strict";

/**
 * Retenção de dados pessoais (aviso de privacidade, seção "Por quanto
 * tempo": nome, e-mail e o vínculo com a resposta ficam até 90 dias após a
 * sessão). Roda dentro da manutenção diária (caixaManutencao).
 *
 * Para cada sessão encerrada ou arquivada cujo encerramento passou do prazo:
 * - apaga as cópias em `mail` ligadas à sessão (certificados e testes);
 * - apaga os itens de `caixa_envios` (HMAC do e-mail, código, histórico);
 * - apaga `participantes` (nome e e-mail cifrados; o id é a HMAC);
 * - tira o vínculo das submissões (participanteId → null), que ficam como
 *   respostas anônimas;
 * - apaga rascunhos remanescentes da sessão;
 * - limpa os destinatários de teste (HMAC e máscara) da sessão demo;
 * - grava `piiExcluidaEm` na sessão e audita só contagens.
 * Submissões e agregados ficam (o painel e o histórico continuam iguais).
 *
 * Nunca toca sessão aberta ou em rascunho. Trabalha em lotes com teto por
 * execução e é idempotente: cada passo consulta só o que ainda falta, e a
 * sessão só ganha `piiExcluidaEm` quando todos os passos terminam.
 */

const { COL, POLITICA } = require("./config");
const { db, ts, ms, dataValida } = require("./util");
const auditoria = require("./auditoria");

const DIA_MS = 24 * 3600 * 1000;
const STATUS_ELEGIVEIS = ["encerrada", "arquivada"];

/**
 * Data de referência do prazo → { ms, campo } ou null.
 * Ordem: encerradaEm (gravado ao encerrar); sem ele (sessão antiga ou
 * arquivada direto do rascunho), o fim do dia da sessão em Brasília; por
 * último, arquivadaEm. Sem nenhuma referência a sessão não é tocada.
 */
function referenciaEncerramento(sessao) {
  if (!sessao) return null;
  const enc = ms(sessao.encerradaEm);
  if (enc != null) return { ms: enc, campo: "encerradaEm" };
  if (dataValida(sessao.data)) return { ms: Date.parse(`${sessao.data}T23:59:59.999-03:00`), campo: "data" };
  const arq = ms(sessao.arquivadaEm);
  if (arq != null) return { ms: arq, campo: "arquivadaEm" };
  return null;
}

function prazoDias(sessao) {
  return sessao && sessao.demo === true ? POLITICA.retencaoPiiDemoDias : POLITICA.retencaoPiiDias;
}

/** O prazo de retenção da sessão já passou? (Não olha piiExcluidaEm.) */
function prazoVencido(sessao, agoraMs) {
  if (!sessao || !STATUS_ELEGIVEIS.includes(sessao.status)) return false;
  const ref = referenciaEncerramento(sessao);
  if (!ref) return false;
  return agoraMs > ref.ms + prazoDias(sessao) * DIA_MS;
}

/** A sessão ainda precisa da exclusão? Função pura, testada. */
function precisaExcluir(sessao, agoraMs) {
  return !!sessao && !sessao.piiExcluidaEm && prazoVencido(sessao, agoraMs);
}

/**
 * Apaga (ou atualiza) os documentos de uma consulta em lotes, gastando do
 * orçamento compartilhado. → { n, completo } (completo: a consulta esvaziou).
 * `filtro` opcional decide doc a doc. Página cheia sem nenhum doc
 * aproveitável não tem como avançar: devolve incompleto (a sessão fica sem
 * a marca e a auditoria mostra o passo parado) em vez de repetir a mesma
 * página para sempre ou marcar a sessão como limpa.
 */
async function porLotes(consulta, orc, aplicar, filtro) {
  let n = 0;
  for (;;) {
    if (orc.resta <= 0) return { n, completo: false };
    const lim = Math.min(orc.lote, orc.resta);
    const snap = await consulta.limit(lim).get();
    const alvos = filtro ? snap.docs.filter(filtro) : snap.docs;
    if (alvos.length) {
      const lote = db().batch();
      alvos.forEach((d) => aplicar(lote, d));
      await lote.commit();
      n += alvos.length;
      orc.resta -= alvos.length;
    }
    if (snap.size < lim) return { n, completo: true };
    if (!alvos.length) return { n, completo: false };
  }
}

/** Executa os passos de uma sessão. → { contagens, completo } */
async function excluirDaSessao(sessaoId, orc) {
  const banco = db();
  const sessaoRef = banco.collection(COL.sessoes).doc(sessaoId);
  const apagar = (lote, d) => lote.delete(d.ref);
  const c = { mails: 0, envios: 0, participantes: 0, submissoesDesvinculadas: 0, rascunhos: 0 };
  const passos = [
    // Cópias em `mail` (e-mail em claro, nome e PDF): só os campos de
    // controle, sem trazer o anexo para a memória.
    ["mails", () => porLotes(banco.collection(COL.mail).where("sessaoId", "==", sessaoId).select("sessaoId"), orc, apagar, (m) => m.id.startsWith("caixa_"))],
    ["envios", () => porLotes(banco.collection(COL.envios).where("sessaoId", "==", sessaoId).select("sessaoId"), orc, apagar)],
    ["participantes", () => porLotes(sessaoRef.collection("participantes").select(), orc, apagar)],
    // Vínculo resposta↔pessoa: a HMAC do e-mail. Desigualdade num campo só
    // (índice automático); null não entra, então a consulta encolhe.
    [
      "submissoesDesvinculadas",
      () => porLotes(sessaoRef.collection("submissoes").where("participanteId", ">", "").select("participanteId"), orc, (lote, d) => lote.update(d.ref, { participanteId: null })),
    ],
    ["rascunhos", () => porLotes(banco.collection(COL.rascunhos).where("sessaoId", "==", sessaoId).select("sessaoId"), orc, apagar)],
  ];
  // Passo parado (página só com documentos de fora) não impede os demais;
  // orçamento esgotado encerra a sessão por hoje.
  let completo = true;
  for (const [chave, passo] of passos) {
    const r = await passo();
    c[chave] += r.n;
    if (!r.completo) {
      completo = false;
      if (orc.resta <= 0) break;
    }
  }
  return { contagens: c, completo };
}

/**
 * Uma execução da retenção. `agora` e `limites` são injetáveis para teste.
 * → contadores (só números) para o log da manutenção.
 */
async function excluirPiiVencida({ agora = new Date(), limites } = {}) {
  const agoraMs = agora instanceof Date ? agora.getTime() : Number(agora);
  const lim = {
    lote: POLITICA.retencaoLote,
    maxDocs: POLITICA.retencaoMaxDocsPorExecucao,
    maxSessoes: POLITICA.retencaoMaxSessoesPorExecucao,
    ...(limites || {}),
  };
  const banco = db();
  const st = { sessoesVencidas: 0, sessoesConcluidas: 0, sessoesPendentes: 0, mails: 0, envios: 0, participantes: 0, submissoesDesvinculadas: 0, rascunhos: 0 };

  const snap = await banco
    .collection(COL.sessoes)
    .where("status", "in", STATUS_ELEGIVEIS)
    .select("status", "encerradaEm", "arquivadaEm", "data", "demo", "piiExcluidaEm")
    .get();
  const vencidas = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((s) => precisaExcluir(s, agoraMs))
    .sort((a, b) => referenciaEncerramento(a).ms - referenciaEncerramento(b).ms || (a.id < b.id ? -1 : 1));
  st.sessoesVencidas = vencidas.length;

  const orc = { lote: lim.lote, resta: lim.maxDocs };
  let tratadas = 0;
  for (const pre of vencidas) {
    if (tratadas >= lim.maxSessoes || orc.resta <= 0) break;
    tratadas++;
    const sessaoRef = banco.collection(COL.sessoes).doc(pre.id);
    // Relê antes de apagar: a sessão pode ter mudado desde a listagem.
    const atual = await sessaoRef.get();
    const s = atual.exists ? { id: atual.id, ...atual.data() } : null;
    if (!precisaExcluir(s, agoraMs)) continue;

    const { contagens, completo } = await excluirDaSessao(s.id, orc);
    for (const k of Object.keys(contagens)) st[k] += contagens[k];
    const ref = referenciaEncerramento(s);
    const detalhes = { ...contagens, concluida: completo, prazoDias: prazoDias(s), referencia: ref.campo, demo: s.demo === true };

    if (!completo) {
      st.sessoesPendentes++;
      await auditoria.registrarSemFalhar({ ator: "sistema", acao: "retencao.excluirPii", entidade: { tipo: "sessao", id: s.id }, detalhes });
      continue;
    }
    const marcou = await banco.runTransaction(async (tx) => {
      const f = await tx.get(sessaoRef);
      const fresca = f.exists ? { id: f.id, ...f.data() } : null;
      if (!precisaExcluir(fresca, agoraMs)) return false;
      const upd = { piiExcluidaEm: ts(agoraMs) };
      // Destinatários de teste da sessão demo: HMAC e máscara do e-mail.
      if (fresca.teste) upd.teste = { destinatariosHmac: [], destinatariosMascarados: [] };
      tx.update(sessaoRef, upd);
      await auditoria.registrar({ ator: "sistema", acao: "retencao.excluirPii", entidade: { tipo: "sessao", id: s.id }, detalhes }, tx);
      return true;
    });
    if (marcou) st.sessoesConcluidas++;
  }
  return st;
}

module.exports = {
  referenciaEncerramento,
  prazoDias,
  prazoVencido,
  precisaExcluir,
  excluirPiiVencida,
  STATUS_ELEGIVEIS,
};
