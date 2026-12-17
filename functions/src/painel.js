"use strict";

/**
 * Painel ao vivo e telão (caixaPainel) + manutenção do snapshot agregado.
 *
 * Fluxo de frescor (DESIGN §7): o snapshot caixa_agregados/{sid} é derivável
 * das submissões válidas. A cada pedido olhamos só a submissão mais recente
 * (1 leitura); se ela é mais nova que a base do snapshot — ou se alguém
 * marcou a sessão como "agregado invalidado" (exclusão de respostas) —
 * recalculamos do zero e gravamos de forma monotônica.
 *
 * O que sai daqui é sempre a VISAO do motor: agregada por escola e, no
 * modo anônimo, sem nome nem id real de escola. Nenhum nome ou e-mail de
 * quem respondeu. Sem número mínimo por escola (protecao.js), numa escola
 * com uma só resposta os números da escola são os dessa pessoa: por isso
 * não dizemos "sem dados pessoais".
 */

const logger = require("firebase-functions/logger");
const { COL, POLITICA } = require("./config");
const { db, erro, MSG, agoraTs, ms, lerSessao } = require("./util");
const { papelDe, temEscopo, exigirLimiteToken } = require("./seguranca");
const cripto = require("./cripto");

// ---------------------------------------------------------------------------
// Agregado
// ---------------------------------------------------------------------------

/**
 * Decide se o snapshot precisa ser recalculado (função pura, testada).
 *
 * - `ultimaAtualizacaoMs`: maior `atualizadoEm` entre as submissões (gravado
 *   com serverTimestamp, ou seja, hora de COMMIT; uma submissão ainda não
 *   vista sempre terá hora maior que a de qualquer leitura já feita).
 * - `geracaoSessao`: contador que a sessão incrementa quando submissões são
 *   APAGADAS (exclusão de titular) — apagar não deixa rastro de data.
 * - `regra` (opcional): a regra de pontuação da sessão. Em regra com pesos,
 *   bloco com respostas e sem `somaQuadTotaisPesos` foi gravado por código
 *   que não conhece a regra (função que ficou na versão anterior numa
 *   publicação parcial): a média sairia certa, mas o desvio padrão ficaria
 *   vazio para sempre numa sessão já encerrada. Recalcular refaz o campo.
 *   Em sessão pont-v1 a regra não muda nada aqui.
 */
function agregadoVelho({ agregado, ultimaAtualizacaoMs, geracaoSessao, regra }) {
  if (!agregado) return true;
  const base = ms(agregado.baseAtualizadoEm);
  if (ultimaAtualizacaoMs != null && (base == null || ultimaAtualizacaoMs > base)) return true;
  if ((geracaoSessao || 0) > (agregado.geracao || 0)) return true;
  if (regra && regra.comPesos === true) {
    const porEscola = agregado.porEscola && typeof agregado.porEscola === "object" ? agregado.porEscola : {};
    for (const b of Object.values(porEscola)) {
      if (b && Number.isInteger(b.n) && b.n > 0 && !(Number.isInteger(b.somaQuadTotaisPesos) && b.somaQuadTotaisPesos >= 0)) return true;
    }
  }
  return false;
}

/**
 * Gravação monotônica (DESIGN §7): só sobrescreve se o cálculo novo viu um
 * estado igual ou mais recente — geração maior, ou mesma geração com base
 * (maior atualizadoEm lido) maior ou igual. Dentro de uma geração nada é
 * apagado, então base igual significa exatamente o mesmo conjunto.
 * Não depende de relógio de instância.
 */
function podeSobrescrever(gravado, novo) {
  if (!gravado) return true;
  const gG = gravado.geracao || 0;
  const gN = novo.geracao || 0;
  if (gN !== gG) return gN > gG;
  const bG = ms(gravado.baseAtualizadoEm);
  const bN = ms(novo.baseAtualizadoEm);
  if (bG == null) return true;
  return bN != null && bN >= bG;
}

async function recalcularAgregado(sessaoId) {
  const { agregar } = require("./motor/agregacao");
  const { regraDaSessao } = require("./motor/pontuacao");
  const { ts } = require("./util");
  const banco = db();
  const sessaoRef = banco.collection(COL.sessoes).doc(sessaoId);
  // Ordem importa: a geração é lida ANTES das submissões. Se uma exclusão
  // acontecer no meio, gravamos a geração antiga e o próximo pedido refaz.
  const sSnap = await sessaoRef.get();
  const geracao = (sSnap.exists && sSnap.get("agregadoGeracao")) || 0;
  // A regra de pontuação é a congelada na sessão dona do agregado: é ela que
  // decide o formato do bloco (o campo do desvio com pesos) e o nível de uma
  // submissão sem nível válido gravado. Sessão que não existe mais não tem
  // regra nem agregado: nada é somado e nada é gravado (transação abaixo).
  const regra = sSnap.exists ? regraDaSessao({ id: sessaoId, ...sSnap.data() }) : null;
  // Lê TODAS (válidas e invalidadas) numa consulta só: a base precisa
  // refletir também a invalidação mais recente; agregar() ignora as
  // inválidas. Volume esperado: centenas a poucos milhares por sessão.
  const snap = await sessaoRef.collection("submissoes").get();
  let baseMs = null;
  const lista = [];
  snap.forEach((d) => {
    const s = d.data();
    const t = ms(s.atualizadoEm);
    if (t != null && (baseMs == null || t > baseMs)) baseMs = t;
    lista.push({ escolaId: s.escolaId, respostas: s.respostas, nivel: s.nivel, valida: s.valida });
  });
  const porEscola = regra ? agregar(lista, regra).porEscola : {};

  const ref = banco.collection(COL.agregados).doc(sessaoId);
  return banco.runTransaction(async (tx) => {
    // A sessão é relida no mesmo commit: um recálculo que começou antes de
    // uma exclusão (telão em polling, histórico aberto) não pode recriar o
    // agregado que a exclusão apaga. Sessão apagada ou em exclusão: não grava.
    const sessaoTx = await tx.get(sessaoRef);
    const atual = await tx.get(ref);
    const gravado = atual.exists ? atual.data() : null;
    if (!sessaoTx.exists || sessaoTx.get("status") === "excluindo") return gravado;
    const novo = {
      revisao: ((gravado && gravado.revisao) || 0) + 1,
      calculadoEm: agoraTs(),
      baseAtualizadoEm: baseMs == null ? null : ts(baseMs),
      geracao,
      porEscola,
    };
    if (!podeSobrescrever(gravado, novo)) return gravado;
    tx.set(ref, novo);
    return novo;
  });
}

async function obterAgregado(sessao) {
  const { regraDaSessao } = require("./motor/pontuacao");
  const banco = db();
  const sid = sessao.id;
  const [ultima, agSnap] = await Promise.all([
    banco.collection(COL.sessoes).doc(sid).collection("submissoes").orderBy("atualizadoEm", "desc").limit(1).get(),
    banco.collection(COL.agregados).doc(sid).get(),
  ]);
  const agregado = agSnap.exists ? agSnap.data() : null;
  const ultimaAtualizacaoMs = ultima.empty ? null : ms(ultima.docs[0].get("atualizadoEm"));
  if (!agregadoVelho({ agregado, ultimaAtualizacaoMs, geracaoSessao: sessao.agregadoGeracao, regra: regraDaSessao(sessao) })) return agregado;
  return recalcularAgregado(sid);
}

// ---------------------------------------------------------------------------
// Visão
// ---------------------------------------------------------------------------

// Percentuais de benchmark nunca mudam (correção = documento novo), mas
// `sementes.garantir` pode corrigir rótulo, nota e modelo de origem de uma
// semente no próprio documento. O cache tem prazo para que essa correção
// chegue às instâncias do painel sem depender de reciclagem.
const CACHE_BENCHMARK_MS = 5 * 60 * 1000;
const cacheBenchmarks = new Map();

async function lerBenchmark(id) {
  if (!id) return null;
  const emCache = cacheBenchmarks.get(id);
  if (emCache && Date.now() - emCache.em < CACHE_BENCHMARK_MS) return emCache.valor;
  const snap = await db().collection(COL.benchmarks).doc(id).get();
  const v = snap.exists ? { id: snap.id, ...snap.data() } : null;
  if (v) cacheBenchmarks.set(id, { em: Date.now(), valor: v });
  return v;
}

function limparCacheBenchmarks() {
  cacheBenchmarks.clear();
}

// Modelos de ROI não têm cache: o status é lido a cada visão, para que
// despublicar um modelo tire os números do telão na hora.
async function lerRoi(id) {
  if (!id) return null;
  const snap = await db().collection(COL.roi).doc(id).get();
  return snap.exists ? { id: snap.id, ...snap.data() } : null;
}

/** Modelo publicado agora (no máximo um, pela regra de publicação), ou null. */
async function lerRoiPublicado() {
  const snap = await db().collection(COL.roi).where("status", "==", "publicado").get();
  let melhor = null;
  for (const d of snap.docs) {
    const v = { id: d.id, ...d.data() };
    if (!melhor || (v.versao || 0) > (melhor.versao || 0) || ((v.versao || 0) === (melhor.versao || 0) && v.id < melhor.id)) melhor = v;
  }
  return melhor;
}

/**
 * Modelo de ROI que a visão da sessão usa. Em rascunho nada foi congelado
 * ainda, então a pré-visualização mostra o modelo que a abertura congelaria
 * (o publicado atual). Depois de aberta, vale o id congelado em
 * `versoes.roi`, que só muda pela ação explícita `sessoes.atualizarRoi`.
 */
async function modeloRoiDaSessao(sessao) {
  const congelado = (sessao.versoes || {}).roi || null;
  if (sessao.status === "rascunho") {
    const publicado = await lerRoiPublicado();
    if (publicado) return publicado;
  }
  return lerRoi(congelado);
}

async function contarEmAndamento(sessaoId) {
  // Só igualdades → sem índice composto. Inclui rascunhos abandonados ainda
  // não expirados (a limpeza diária os remove): é uma estimativa para o admin.
  const snap = await db()
    .collection(COL.rascunhos)
    .where("sessaoId", "==", sessaoId)
    .where("finalizado", "==", false)
    .count()
    .get();
  return snap.data().count;
}

/**
 * Conclusões (válidas ou não) gravadas na última janela de ritmo. Desigualdade
 * num campo só da subcoleção: índice automático, sem índice composto.
 */
async function contarUltimoMinuto(sessaoId, agoraMs = Date.now()) {
  const { ts } = require("./util");
  const snap = await db()
    .collection(COL.sessoes)
    .doc(sessaoId)
    .collection("submissoes")
    .where("enviadoEm", ">=", ts(agoraMs - POLITICA.ritmoJanelaMs))
    .count()
    .get();
  return snap.data().count;
}

/**
 * Alerta de ritmo anômalo (função pura, testada): mais conclusões no último
 * minuto do que max(ritmoAnomaloMinimo, meta de público × fração) sugere lote
 * falso (bot, QR vazado). O admin confere e, se for o caso, usa
 * submissoes.invalidarJanela. → { ultimoMinuto, limite, anomalo }
 */
function avaliarRitmo({ conclusoes, metaPublico }) {
  const meta = Number.isInteger(metaPublico) && metaPublico > 0 ? metaPublico : 0;
  const limite = Math.max(POLITICA.ritmoAnomaloMinimo, Math.ceil(meta * POLITICA.ritmoAnomaloFracaoMeta));
  const n = Number.isInteger(conclusoes) && conclusoes > 0 ? conclusoes : 0;
  return { ultimoMinuto: n, limite, anomalo: n > limite };
}

/**
 * Monta a VISAO do motor para uma sessão.
 * opcoes.papel: "admin" | "palestrante" | "telao" (só admin vê em andamento
 * e o ritmo; nunca na projeção nem na exportação: incluirAndamento:false)
 * opcoes.modo: força um modo (ex.: histórico do admin) sem alterar a sessão.
 */
/**
 * Versões que valem para mostrar a sessão. Em rascunho nada foi congelado:
 * questionário, pontuação, práticas e recomendação são as versões atuais do
 * código, as mesmas que a abertura congela (admin.versoesAtuais). Sem isso,
 * um rascunho criado antes de uma versão nova (prat-v3, por exemplo)
 * pré-visualizaria textos que a abertura não vai usar. Benchmarks e ROI
 * ficam como gravados aqui; o ROI do rascunho tem regra própria em
 * modeloRoiDaSessao. Depois de aberta, vale o congelado, sem exceção.
 */
function versoesPrevistas(sessao) {
  const v = (sessao && sessao.versoes) || {};
  if (!sessao || sessao.status !== "rascunho") return v;
  const { QUESTIONARIO_ATUAL } = require("./conteudo/questionario");
  const { PONTUACAO_ATUAL } = require("./motor/pontuacao");
  const { PRATICAS_ATUAL } = require("./conteudo/praticas");
  const { RECOMENDACAO_ATUAL } = require("./motor/recomendacoes");
  return { ...v, questionario: QUESTIONARIO_ATUAL, pontuacao: PONTUACAO_ATUAL, praticas: PRATICAS_ATUAL, recomendacao: RECOMENDACAO_ATUAL };
}

async function construirVisao(sessao, { papel, modo, incluirAndamento } = {}) {
  const { montarVisao } = require("./motor/visao");
  const versoes = sessao.versoes || {};
  const bm = versoes.benchmarks || {};
  const operacional = papel === "admin" && incluirAndamento !== false;
  const [agregado, br, eua, roiModelo, emAndamento, ultimoMinuto] = await Promise.all([
    obterAgregado(sessao),
    lerBenchmark(bm.br),
    lerBenchmark(bm.eua),
    modeloRoiDaSessao(sessao),
    operacional ? contarEmAndamento(sessao.id) : Promise.resolve(null),
    operacional ? contarUltimoMinuto(sessao.id) : Promise.resolve(null),
  ]);
  return montarVisao({
    sessao: sessao.status === "rascunho" ? { ...sessao, versoes: versoesPrevistas(sessao) } : sessao,
    // modo explícito (histórico/exportação do admin) sem alterar a sessão;
    // o motor ainda exige nominalPermitido para honrar "nominal".
    modo: modo || undefined,
    agregado,
    benchmarks: { br, eua },
    roiModelo,
    papel,
    emAndamento: papel === "admin" ? emAndamento : null,
    ritmo: operacional && Number.isInteger(ultimoMinuto) ? avaliarRitmo({ conclusoes: ultimoMinuto, metaPublico: sessao.metaPublico }) : null,
    agora: new Date(),
  });
}

// Relatório de UMA escola (exportar.pdf com escolaId, só admin): os mesmos
// insumos da exportação, montados pela VISAO da escola (motor/visao.js,
// montarVisaoEscola), que não leva nada das outras escolas além da média
// delas juntas. → null se a escola não tem resposta válida na sessão.
async function construirVisaoEscola(sessao, { modo, escolaId } = {}) {
  const { montarVisaoEscola } = require("./motor/visao");
  const bm = (sessao.versoes || {}).benchmarks || {};
  const [agregado, br, eua, roiModelo] = await Promise.all([
    obterAgregado(sessao),
    lerBenchmark(bm.br),
    lerBenchmark(bm.eua),
    modeloRoiDaSessao(sessao),
  ]);
  return montarVisaoEscola({
    sessao,
    modo: modo || undefined,
    agregado,
    benchmarks: { br, eua },
    roiModelo,
    agora: new Date(),
    escolaId,
  });
}

// ---------------------------------------------------------------------------
// caixaPainel({ sessaoId, token? })
// ---------------------------------------------------------------------------

// Cache por instância. A chave inclui a VERSÃO da sessão (atualizadoEm,
// modo e geração do agregado), lida antes do cache: caixaAdmin e caixaPainel
// são serviços diferentes, então o limparCacheVisao chamado pelo admin não
// alcança este Map em produção. É a versão na chave que garante que a troca
// nominal↔anônimo, uma transição de status ou o ROI atualizado apareçam já
// na busca seguinte. limparCacheVisao segue útil no mesmo processo (testes).
const cacheVisao = new Map();

function limparCacheVisao(sessaoId) {
  for (const k of cacheVisao.keys()) if (!sessaoId || k.startsWith(`${sessaoId}|`)) cacheVisao.delete(k);
}

function versaoDaSessao(sessao) {
  const p = sessao.privacidade || {};
  return [ms(sessao.atualizadoEm) || 0, sessao.status || "", p.modo || "", sessao.agregadoGeracao || 0, (sessao.versoes && sessao.versoes.roi) || ""].join(":");
}

/** Valida o token do link de projeção; → true/false. */
async function tokenApresentacaoValido(token, sessaoId) {
  if (!cripto.tokenValido(token)) return false;
  const hash = cripto.hashToken(token);
  exigirLimiteToken(hash);
  const snap = await db().collection(COL.apresentacoes).doc(hash).get();
  if (!snap.exists) return false;
  const a = snap.data();
  return a.sessaoId === sessaoId && a.revogado !== true && ms(a.expiraEm) != null && ms(a.expiraEm) > Date.now();
}

async function painel(request) {
  const d = request.data || {};
  const sessaoId = d.sessaoId;
  if (typeof sessaoId !== "string") throw erro("invalid-argument", MSG.invalido, { campo: "sessaoId" });

  let papel = null;
  if (request.auth && request.auth.uid) {
    const info = await papelDe(request.auth.uid);
    if (info && (info.papel === "admin" || info.papel === "palestrante") && temEscopo(info, sessaoId)) {
      papel = info.papel;
    }
  }
  if (!papel && d.token != null) {
    if (await tokenApresentacaoValido(d.token, sessaoId)) papel = "telao";
  }
  if (!papel) {
    if (!request.auth && d.token == null) throw erro("unauthenticated", MSG.naoAutenticado);
    throw erro("permission-denied", MSG.semPermissao);
  }

  // "Em andamento" é dado de operação, só para o admin (PRD RF-06 A): a
  // projeção (telão) pede { projecao: true } e recebe a visão sem ele, mesmo
  // aberta com conta admin. Fora isso o papel não muda a visão, então a
  // projeção do admin divide o cache com a do palestrante.
  const comAndamento = papel === "admin" && d.projecao !== true;

  const sessao = await lerSessao(sessaoId);
  // Em exclusão (sessoes.excluir) a sessão já não existe para o painel e o
  // telão: nada de recalcular agregado no meio da cascata.
  if (!sessao || sessao.status === "excluindo") throw erro("not-found", "Sessão não encontrada.");

  const base = `${sessaoId}|${comAndamento ? "a" : "p"}`;
  const chave = `${base}|${versaoDaSessao(sessao)}`;
  const emCache = cacheVisao.get(chave);
  if (emCache && Date.now() - emCache.em < POLITICA.cachePainelMs) return emCache.visao;

  // Sessão em rascunho é aceita (pré-visualização do admin): o motor usa
  // códigos provisórios e, sem submissões, mostra "Aguardando participantes".
  try {
    const visao = await construirVisao(sessao, { papel, incluirAndamento: comAndamento });
    // Versões antigas da mesma sessão/balde saem do cache.
    for (const k of cacheVisao.keys()) if (k.startsWith(`${base}|`) && k !== chave) cacheVisao.delete(k);
    cacheVisao.set(chave, { em: Date.now(), visao });
    return visao;
  } catch (e) {
    logger.error("Falha ao montar a visão do painel", { sessaoId, erro: e.message, stack: e.stack });
    throw erro("unavailable", MSG.servico);
  }
}

module.exports = {
  painel,
  construirVisao,
  construirVisaoEscola,
  versoesPrevistas,
  avaliarRitmo,
  contarUltimoMinuto,
  obterAgregado,
  recalcularAgregado,
  agregadoVelho,
  podeSobrescrever,
  limparCacheVisao,
  limparCacheBenchmarks,
  lerRoiPublicado,
  modeloRoiDaSessao,
  tokenApresentacaoValido,
};
