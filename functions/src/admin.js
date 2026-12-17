"use strict";

/**
 * caixaAdmin({ acao, dados }) — tabela de despacho do admin (DESIGN §6.3).
 *
 * Cada ação: (1) exige login; (2) confere o papel na tabela PERMISSOES;
 * (3) confere o escopo da sessão quando a ação toca uma sessão; (4) grava
 * auditoria em toda escrita (dentro da mesma transação, quando há uma).
 *
 * Por desenho, nenhuma ação devolve respostas individuais. Dados pessoais só
 * aparecem mascarados (suporte) e só são decifrados onde a tarefa exige
 * (envio de teste, resumo de envios, correção de contato).
 */

const logger = require("firebase-functions/logger");
const { HttpsError } = require("firebase-functions/v2/https");
const { COL, POLITICA, URL_SITE, marcaCaixaDisponivel } = require("./config");
const util = require("./util");
const {
  db,
  erro,
  MSG,
  agoraTs,
  ts,
  ms,
  serializar,
  novoId,
  aleatorio,
  codigoCertificado,
  embaralhar,
  letraCodigo,
  textoLimpo,
  normalizarEspacos,
  chaveComparacao,
  slugValido,
  slugDe,
  dataValida,
  dataPorExtenso,
  lerCsv,
  lerConfig,
  lerSessao,
  FieldValue,
} = util;
const cripto = require("./cripto");
const seg = require("./seguranca");
const auditoria = require("./auditoria");
const envios = require("./envios");
const painel = require("./painel");
const retencao = require("./retencao");
const { testeValido, assuntoDefinido, pendenciasCertificado, pendenciasEnvioCertificado } = require("./prontidao");

const conteudoQ = require("./conteudo/questionario");
const { PRATICAS_ATUAL, obterPraticas } = require("./conteudo/praticas");
const { SEMENTES, validarPercentuais } = require("./conteudo/benchmarks");
const { SEMENTE_ROI, SEMENTES_ROI, roiNumericoDisponivel } = require("./conteudo/roi");
const { ESCOLAS_OFICIAIS, VERSAO_LISTA, proximaOrdem, outrasPorUltimo } = require("./conteudo/escolas");
const { PONTUACAO_ATUAL, obterRegra } = require("./motor/pontuacao");
const { RECOMENDACAO_ATUAL } = require("./motor/recomendacoes");

const JA_EXISTE = 6; // código gRPC ALREADY_EXISTS do Firestore

// ---------------------------------------------------------------------------
// Auxiliares
// ---------------------------------------------------------------------------

function col(nome) {
  return db().collection(COL[nome]);
}

function exigirTexto(v, campo, { min = 1, max = 200, multilinha = false } = {}) {
  const s = textoLimpo(v, max + 1, { multilinha });
  if (s.length < min || s.length > max) {
    throw erro("invalid-argument", `Campo "${campo}" inválido (${min}–${max} caracteres).`, { campo });
  }
  return s;
}

function exigirMotivo(v) {
  const s = textoLimpo(v, 501, { multilinha: true });
  if (s.length < 5) throw erro("invalid-argument", "Informe o motivo (ao menos 5 caracteres).", { campo: "motivo" });
  // O motivo também é gravado fora da auditoria (canceladoMotivo,
  // motivoInvalidacao, historicoRotulos): e-mail digitado nele não fica em claro.
  return auditoria.redigirTexto(s, 500);
}

function exigirConfirmacao(dados) {
  if (dados.confirmacao !== true) {
    throw erro("failed-precondition", "Esta ação exige confirmação explícita.", { motivo: "confirmacao" });
  }
}

/**
 * Lê a sessão ou recusa. Sessão "excluindo" (sessoes.excluir começou e ainda
 * não terminou) é recusada por padrão: nenhuma ação pode criar filhos novos
 * (e-mail de teste, link de projeção, participante, slug) que a cascata já
 * passou e deixaria órfãos. Só quem lê a sessão para retomar a exclusão
 * (sessoes.obter e a própria sessoes.excluir) passa `permitirExcluindo`.
 */
async function exigirSessao(sessaoId, tx, { permitirExcluindo = false } = {}) {
  const s = await lerSessao(sessaoId, tx);
  if (!s) throw erro("not-found", "Sessão não encontrada.", { campo: "sessaoId" });
  if (s.status === "excluindo" && !permitirExcluindo) {
    throw erro("failed-precondition", "Esta sessão está sendo excluída.", { motivo: "excluindo" });
  }
  return s;
}

async function negar(ctx, entidade, detalhes) {
  await auditoria.registrarSemFalhar({
    ator: ctx.uid,
    papel: ctx.papel,
    acao: ctx.acao,
    entidade,
    resultado: "negado",
    detalhes,
  });
  return erro("permission-denied", MSG.semPermissao);
}

async function exigirEscopo(ctx, sessaoId) {
  if (!seg.temEscopo(ctx.info, sessaoId)) throw await negar(ctx, { tipo: "sessao", id: sessaoId }, { motivo: "fora do escopo" });
}

function auditar(ctx, { entidade, motivo, detalhes, resultado = "ok" }, tx) {
  return auditoria.registrar({ ator: ctx.uid, papel: ctx.papel, acao: ctx.acao, entidade, motivo, resultado, detalhes }, tx);
}

/** Remove o que não deve sair nem para o admin (HMACs de teste). */
function sessaoParaSaida(s, cfg) {
  if (!s) return null;
  const out = { ...s };
  if (out.teste) out.teste = { destinatariosMascarados: out.teste.destinatariosMascarados || [] };
  // O k e o limite do selo gravados em sessões antigas não valem mais nada;
  // não chegam ao admin.
  if (out.privacidade) out.privacidade = privacidadeSemLegado(out.privacidade);
  // Rascunho: as versões de código previstas são as atuais (as que a
  // abertura congela), não as gravadas na criação; ver painel.versoesPrevistas.
  if (s.status === "rascunho") out.versoes = painel.versoesPrevistas(s);
  out.padrao = !!(cfg && cfg.sessaoPadrao === s.id);
  out.urlParticipante = s.slug ? `${URL_SITE}/caixa/?s=${encodeURIComponent(s.slug)}` : null;
  return out;
}

function resumoSessao(s, cfg) {
  return {
    id: s.id,
    slug: s.slug,
    titulo: s.titulo,
    data: s.data,
    status: s.status,
    demo: s.demo === true,
    palestrante: s.palestrante || null,
    escolas: (s.escolas || []).length,
    abertaEm: s.abertaEm || null,
    encerradaEm: s.encerradaEm || null,
    // Retenção: dados pessoais da sessão já excluídos (ver src/retencao.js).
    piiExcluidaEm: s.piiExcluidaEm || null,
    criadoEm: s.criadoEm || null,
    padrao: !!(cfg && cfg.sessaoPadrao === s.id),
    // Modelo de ROI congelado: comparado com cfg.roiPublicado, mostra quais
    // sessões abertas ainda não usam o modelo publicado (sessoes.atualizarRoi).
    roi: (s.versoes && s.versoes.roi) || null,
    // A aba Envios do admin parte desta lista e mostra "Último teste"; sem
    // este campo ela dizia "nenhum" mesmo depois do envio de teste.
    certificado: { testeEnviadoEm: (s.certificado && s.certificado.testeEnviadoEm) || null },
    // O Painel e o relatório em PDF partem desta lista para saber se o modo
    // nominal está liberado (só a flag; o resto da privacidade não sai).
    privacidade: { nominalPermitido: !!(s.privacidade && s.privacidade.nominalPermitido === true) },
  };
}

async function escolasPorIds(ids) {
  const unicos = [...new Set(ids.filter((i) => typeof i === "string" && i))];
  if (!unicos.length) return {};
  const refs = unicos.map((id) => col("escolas").doc(id));
  const snaps = await db().getAll(...refs);
  const out = {};
  snaps.forEach((s) => {
    if (s.exists) out[s.id] = { id: s.id, ...s.data() };
  });
  return out;
}

// Catálogo: reais antes das fictícias (as antigas "Escola 1".."Escola 10"
// têm ordem 1..10 e se misturariam com a lista oficial), depois ordem e nome.
function ordenarEscolas(lista) {
  return lista.sort(
    (a, b) =>
      Number(a.ficticia === true) - Number(b.ficticia === true) ||
      (Number.isFinite(a.ordem) ? a.ordem : 1e9) - (Number.isFinite(b.ordem) ? b.ordem : 1e9) ||
      String(a.nome || a.rotulo).localeCompare(String(b.nome || b.rotulo), "pt-BR", { numeric: true, sensitivity: "base" })
  );
}

// ---------------------------------------------------------------------------
// Sementes e versões atuais
// ---------------------------------------------------------------------------

async function criarSeAusente(ref, dados) {
  try {
    await ref.create(dados);
    return true;
  } catch (e) {
    if (e.code === JA_EXISTE) return false;
    throw e;
  }
}

// Campos descritivos de uma semente de benchmark, que podem ser corrigidos
// no próprio documento (como a troca das fontes em 11/12/2026). Grupo,
// versão, publicação e percentuais só mudam com versão nova, porque sessões
// já abertas congelaram o id.
const CAMPOS_ROTULO_SEMENTE = ["rotulo", "nota", "modeloOrigem", "origem", "universo", "ano", "verificacao"];

function mesmoValor(a, b) {
  return JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
}

/**
 * Atualiza os campos descritivos (CAMPOS_ROTULO_SEMENTE) de um
 * benchmark-semente já gravado, desde que o documento coincida com a
 * semente em todos os demais campos. Se qualquer outro campo diverge, o documento não é mais "a
 * semente" e fica intocado. → true se gravou.
 */
async function atualizarRotulosSemente(ref, semente, agora) {
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    const atual = snap.data();
    for (const [campo, valor] of Object.entries(semente)) {
      if (!CAMPOS_ROTULO_SEMENTE.includes(campo) && !mesmoValor(atual[campo], valor)) return false;
    }
    const upd = {};
    for (const campo of CAMPOS_ROTULO_SEMENTE) {
      const valor = semente[campo] === undefined ? null : semente[campo];
      if (!mesmoValor(atual[campo], valor)) upd[campo] = valor;
    }
    if (!Object.keys(upd).length) return false;
    tx.update(ref, { ...upd, atualizadoEm: agora, atualizadoPor: "semente" });
    return true;
  });
}

// Uma semente de versão posterior (as v2 de 11/12/2026) não nasce se o
// grupo já tem, com outro id, uma versão de número igual ou maior criada na
// aba Referências: com o mesmo número, maiorVersao desempataria pela ordem
// dos ids e a sessão trocaria de referência sem ninguém pedir; com número
// maior, a semente nunca seria usada. Semente já gravada segue o caminho
// normal (correção dos campos descritivos).
async function versaoTomada(ref, semente) {
  if ((await ref.get()).exists) return false;
  const snap = await col("benchmarks").where("grupo", "==", semente.grupo).get();
  return snap.docs.some((d) => d.id !== ref.id && (d.get("versao") || 0) >= semente.versao);
}

async function garantirSementes({ escolas = true } = {}) {
  const agora = agoraTs();
  const criados = { benchmarks: [], benchmarksAtualizados: [], benchmarksIgnorados: [], roi: [], escolas: 0, config: false };
  for (const s of SEMENTES) {
    const { id, ...resto } = s;
    const semente = JSON.parse(JSON.stringify(resto));
    const ref = col("benchmarks").doc(id);
    if (s.versao > 1 && (await versaoTomada(ref, s))) {
      criados.benchmarksIgnorados.push(id);
      continue;
    }
    if (await criarSeAusente(ref, { ...semente, criadoEm: agora, criadoPor: "semente" })) {
      criados.benchmarks.push(id);
    } else if (await atualizarRotulosSemente(ref, semente, agora)) {
      criados.benchmarksAtualizados.push(id);
    }
  }
  if (criados.benchmarksAtualizados.length) painel.limparCacheBenchmarks();
  for (const s of SEMENTES_ROI) {
    const { id, ...resto } = s;
    if (await criarSeAusente(col("roi").doc(id), { ...JSON.parse(JSON.stringify(resto)), criadoEm: agora, criadoPor: "semente" })) {
      criados.roi.push(id);
    }
  }
  criados.config = await criarSeAusente(col("config").doc("geral"), {
    sessaoPadrao: null,
    pausaEnvios: false,
    atualizadoEm: agora,
    atualizadoPor: "semente",
  });
  if (escolas) {
    const r = await garantirEscolasOficiais({ completar: true });
    criados.escolas = r.criadas;
    if (r.jaCadastradas.length) criados.escolasJaCadastradas = r.jaCadastradas;
  }
  return criados;
}

function docEscolaOficial(e, agora) {
  return { nome: e.nome, aliases: [], ativo: true, ordem: e.ordem, ficticia: false, historicoRotulos: [], criadoEm: agora, atualizadoEm: agora };
}

/**
 * Grava a lista oficial de escolas (conteudo/escolas.js).
 * → { criadas: número, jaCadastradas: nomes oficiais que já existem no
 *     catálogo com outro id (nome ou apelido igual) e por isso não entraram }
 *
 * - Automático (sem `completar`): roda sempre que o admin lista o catálogo
 *   (aba Escolas, página da sessão, Histórico) e ao criar sessão, mas grava
 *   UMA vez só: o lote leva junto o marcador caixa_config/sementeEscolas, e
 *   com o marcador gravado nada mais acontece. Assim a lista aparece sozinha
 *   depois do deploy, e escola oficial removida (mesmo todas) não volta sem
 *   ninguém pedir.
 * - completar: true (botão "Preparar referências e escolas") cria cada
 *   escola oficial que faltar, uma a uma, e grava o marcador se faltar.
 *
 * Nunca altera escola que já existe (nome corrigido, inativa, ordem) e não
 * duplica nome: oficial cujo nome já está no catálogo com outro id, como
 * nome ou apelido, fica de fora (mesma regra de escolas.salvar).
 */
async function garantirEscolasOficiais({ completar = false } = {}) {
  const marcador = col("config").doc("sementeEscolas");
  if (!completar && (await marcador.get()).exists) return { criadas: 0, jaCadastradas: [] };
  const agora = agoraTs();
  const todas = await escolasListar();
  const ids = new Set(todas.map((e) => e.id));
  // O catálogo inteiro conta (oficiais, inativas e fictícias inclusive),
  // como em escolas.salvar.
  const chaves = new Set();
  for (const e of todas) {
    for (const n of [e.nome, ...(e.aliases || [])]) chaves.add(chaveComparacao(n));
  }
  const ausentes = ESCOLAS_OFICIAIS.filter((e) => !ids.has(e.id));
  const jaCadastradas = ausentes.filter((e) => chaves.has(chaveComparacao(e.nome))).map((e) => e.nome);
  const faltam = ausentes.filter((e) => !jaCadastradas.includes(e.nome));
  const docMarcador = { lista: VERSAO_LISTA, criadoEm: agora, criadoPor: "semente" };

  if (completar) {
    let criadas = 0;
    for (const e of faltam) {
      if (await criarSeAusente(col("escolas").doc(e.id), docEscolaOficial(e, agora))) criadas++;
    }
    await criarSeAusente(marcador, docMarcador);
    return { criadas, jaCadastradas };
  }
  // Tudo num lote: ou entram a lista e o marcador, ou nada.
  const lote = db().batch();
  for (const e of faltam) lote.create(col("escolas").doc(e.id), docEscolaOficial(e, agora));
  lote.create(marcador, docMarcador);
  try {
    await lote.commit();
  } catch (e) {
    // Outra chamada gravou a lista (e o marcador) entre a leitura e o lote.
    if (e.code === JA_EXISTE) return { criadas: 0, jaCadastradas: [] };
    throw e;
  }
  return { criadas: faltam.length, jaCadastradas };
}

function maiorVersao(docs, filtro) {
  let melhor = null;
  for (const d of docs) {
    const v = d.data();
    if (filtro && !filtro(v)) continue;
    if (!melhor || (v.versao || 0) > (melhor.data().versao || 0)) melhor = d;
  }
  return melhor ? melhor.id : null;
}

/** Versões que uma sessão congelaria se abrisse agora. */
async function versoesAtuais() {
  await garantirSementes({ escolas: false });
  const [br, eua, roi] = await Promise.all([
    col("benchmarks").where("grupo", "==", "br").get(),
    col("benchmarks").where("grupo", "==", "eua").get(),
    col("roi").get(),
  ]);
  const publicado = (v) => v.publicacao === "publicado";
  // ROI: o publicado (no máximo um). Sem publicado, a hipótese qualitativa:
  // congelar um modelo ainda não publicado faria a sessão aberta passar a
  // mostrar números sozinha no dia em que ele fosse publicado, sem passar
  // pela atualização explícita e auditada (sessoes.atualizarRoi).
  const qualitativo = roi.docs.some((d) => d.id === SEMENTE_ROI.id) ? SEMENTE_ROI.id : null;
  const roiId = maiorVersao(roi.docs, (v) => v.status === "publicado") || qualitativo || maiorVersao(roi.docs);
  return {
    questionario: conteudoQ.QUESTIONARIO_ATUAL,
    pontuacao: PONTUACAO_ATUAL,
    praticas: PRATICAS_ATUAL,
    recomendacao: RECOMENDACAO_ATUAL,
    benchmarks: { br: maiorVersao(br.docs, publicado), eua: maiorVersao(eua.docs, publicado) },
    roi: roiId,
  };
}

// ---------------------------------------------------------------------------
// Sessões
// ---------------------------------------------------------------------------

// Sem "k": não há número mínimo de respostas por escola (decisão de
// 09/12/2026, ver motor/protecao.js). Sem "amostraLimitadaAbaixoDe": o selo
// "amostra limitada" virou regra fixa do motor (também 09/12/2026), não
// parâmetro da sessão. Sessões antigas podem ter os dois gravados; o motor
// ignora, salvar e duplicar os descartam.
const PADRAO_PRIVACIDADE = Object.freeze({ modo: "anonimo", nominalPermitido: false });

// Privacidade gravada sem os campos legados (k e limite do selo).
function privacidadeSemLegado(priv) {
  const { k: _kLegado, amostraLimitadaAbaixoDe: _amostraLegada, ...resto } = priv && typeof priv === "object" ? priv : {};
  return resto;
}

// Limites do texto do certificado. Título e data precisam ser IGUAIS aos de
// src/pdf/certificado.js (LIMITE_TITULO, LIMITE_DATA): gerarCertificado
// lança erro acima deles, e um valor aceito aqui e recusado lá faria o
// worker falhar o envio de cada participante da sessão. Não importamos o
// módulo do PDF para não carregar pdf-lib em toda chamada do admin; o teste
// "admin: limites do certificado" confere a igualdade. O signatário é campo
// antigo: desde 10/12/2026 a assinatura vem impressa na arte do certificado,
// o PDF não recebe mais este campo e o admin não o mostra. Ele continua
// aceito (com o limite só daqui) e no conteúdo conferido pelo envio de
// teste, para não quebrar sessões e chamadas antigas.
const LIMITES_CERTIFICADO = Object.freeze({ titulo: 180, dataTexto: 60, signatario: 120 });
const ASSUNTO_PADRAO = "Um agradecimento especial pela sua participação!";

function certificadoPadrao(titulo, data) {
  return {
    ativo: true,
    titulo,
    dataTexto: dataPorExtenso(data),
    signatario: null,
    marcaAprovada: false,
    atrasoMinutos: POLITICA.atrasoCertificadoPadraoMin,
    testeEnviadoEm: null,
    suspensoMotivo: null,
  };
}

function emailPadrao() {
  return { assunto: ASSUNTO_PADRAO, assinatura: "Guilherme\nAlun Business", remetenteNome: "Alun Business", from: null, replyTo: null };
}

// Escolas com que uma sessão nova nasce: as ativas que não são fictícias. A
// demonstração também nasce com elas; só cai nas fictícias se não houver
// nenhuma outra ativa. Fictícias continuam podendo ser marcadas à mão no
// rascunho de uma demonstração.
async function escolasPadrao(demo) {
  const snap = await col("escolas").where("ativo", "==", true).get();
  const ativas = ordenarEscolas(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
  const reais = ativas.filter((e) => e.ficticia !== true);
  const lista = demo && !reais.length ? ativas : reais;
  return lista.map((e) => ({ id: e.id, rotulo: e.nome, codigo: null, ordem: e.ordem ?? null }));
}

async function reservarSlug(tx, slug, sessaoId) {
  const ref = col("slugs").doc(slug);
  const s = await tx.get(ref);
  if (s.exists && s.get("sessaoId") !== sessaoId) {
    throw erro("already-exists", "Este slug já está em uso por outra sessão.", { campo: "slug" });
  }
  return { ref, existe: s.exists };
}

async function sessoesCriar(ctx, d) {
  const titulo = exigirTexto(d.titulo, "titulo", { min: 3, max: 150 });
  const slug = String(d.slug || slugDe(titulo)).trim().toLowerCase();
  if (!slugValido(slug)) throw erro("invalid-argument", "Slug inválido: use 3–60 letras minúsculas, números e hífens.", { campo: "slug" });
  if (!dataValida(d.data)) throw erro("invalid-argument", "Data inválida (AAAA-MM-DD).", { campo: "data" });
  const demo = d.demo === true;
  const palestrante = textoLimpo(d.palestrante, 120);
  const descricao = textoLimpo(d.descricao, 500, { multilinha: true });

  const versoes = await versoesAtuais();
  await garantirEscolasOficiais();
  const escolas = await escolasPadrao(demo);
  const id = novoId("ses");
  const agora = agoraTs();
  const ref = col("sessoes").doc(id);
  await db().runTransaction(async (tx) => {
    const { ref: slugRef } = await reservarSlug(tx, slug, id);
    tx.create(slugRef, { sessaoId: id, criadoEm: agora });
    tx.create(ref, {
      slug,
      titulo,
      descricao,
      data: d.data,
      tz: "America/Sao_Paulo",
      palestrante,
      status: "rascunho",
      demo,
      escolas,
      escolaIds: escolas.map((e) => e.id),
      versoes,
      privacidade: { ...PADRAO_PRIVACIDADE },
      metaPublico: null,
      certificado: certificadoPadrao(titulo, d.data),
      email: emailPadrao(),
      teste: { destinatariosHmac: [], destinatariosMascarados: [] },
      agregadoGeracao: 0,
      abertaEm: null,
      encerradaEm: null,
      arquivadaEm: null,
      criadoEm: agora,
      criadoPor: ctx.uid,
      atualizadoEm: agora,
    });
    await auditar(ctx, { entidade: { tipo: "sessao", id }, detalhes: { slug, demo, escolas: escolas.length } }, tx);
  });
  return sessaoParaSaida(await lerSessao(id), await lerConfig());
}

async function sessoesListar(ctx) {
  const cfg = await lerConfig();
  let docs;
  if (ctx.papel === "admin" || (ctx.info.sessoes || []).includes("*")) {
    docs = (await col("sessoes").get()).docs;
  } else {
    const ids = (ctx.info.sessoes || []).filter((s) => typeof s === "string" && s.startsWith("ses_"));
    docs = ids.length ? await db().getAll(...ids.map((i) => col("sessoes").doc(i))) : [];
  }
  return docs
    .filter((s) => s.exists)
    .map((s) => resumoSessao({ id: s.id, ...s.data() }, cfg))
    .sort((a, b) => String(b.data).localeCompare(String(a.data)) || (ms(b.criadoEm) || 0) - (ms(a.criadoEm) || 0));
}

async function sessoesObter(ctx, d) {
  await exigirEscopo(ctx, d.sessaoId);
  // Sessão "excluindo" abre normalmente: é daqui que o admin retoma a exclusão.
  const s = await exigirSessao(d.sessaoId, null, { permitirExcluindo: true });
  const cont = await col("sessoes").doc(s.id).collection("submissoes").where("valida", "==", true).count().get();
  const out = { ...sessaoParaSaida(s, await lerConfig()), contagens: { submissoesValidas: cont.data().count } };
  if (ctx.papel !== "admin") {
    // Mínimo privilégio: o mapa código→escola só serve à operação do admin
    // (e desfaria o modo anônimo do telão). Palestrante e suporte recebem as
    // escolas sem código nem ordem; a ordem do array é a de cadastro, não a
    // do sorteio, então não denuncia a letra.
    out.escolas = (s.escolas || []).map((e) => ({ id: e.id, rotulo: e.rotulo }));
    delete out.teste;
  }
  return out;
}

const CAMPOS_OPERACIONAIS = ["titulo", "descricao", "palestrante", "metaPublico", "certificado", "email"];
const CAMPOS_RASCUNHO = [...CAMPOS_OPERACIONAIS, "data", "slug", "escolas", "privacidade"];

function extrairCampos(d) {
  const fonte = d.campos || d.alteracoes || d.sessao || d;
  const out = {};
  for (const [k, v] of Object.entries(fonte || {})) {
    if (k === "sessaoId" || k === "id" || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

function validarEmailOpcional(v, campo) {
  if (v == null || v === "") return null;
  if (!cripto.validarEmail(v)) throw erro("invalid-argument", `E-mail inválido em "${campo}".`, { campo });
  return cripto.limparEmail(v);
}

/** Converte os campos pedidos em atualização (caminhos com ponto) validada. */
async function montarAtualizacaoSessao(sessao, campos) {
  const upd = {};
  const rascunho = sessao.status === "rascunho";
  const permitidos = rascunho ? CAMPOS_RASCUNHO : CAMPOS_OPERACIONAIS;
  const proibidos = Object.keys(campos).filter((k) => !permitidos.includes(k));
  if (proibidos.length) {
    throw erro("failed-precondition", `Com a sessão "${sessao.status}" não é possível alterar: ${proibidos.join(", ")}.`, {
      motivo: "congelado",
      campos: proibidos,
    });
  }
  const c = campos;
  if ("titulo" in c) upd.titulo = exigirTexto(c.titulo, "titulo", { min: 3, max: 150 });
  if ("descricao" in c) upd.descricao = textoLimpo(c.descricao, 500, { multilinha: true });
  if ("palestrante" in c) upd.palestrante = textoLimpo(c.palestrante, 120);
  if ("metaPublico" in c) {
    const m = c.metaPublico;
    if (m === null || m === "") upd.metaPublico = null;
    else if (Number.isInteger(Number(m)) && Number(m) >= 1 && Number(m) <= 100000) upd.metaPublico = Number(m);
    else throw erro("invalid-argument", "Meta de público inválida.", { campo: "metaPublico" });
  }
  if ("data" in c) {
    if (!dataValida(c.data)) throw erro("invalid-argument", "Data inválida (AAAA-MM-DD).", { campo: "data" });
    upd.data = c.data;
  }
  if ("slug" in c) {
    const s = String(c.slug || "").trim().toLowerCase();
    if (!slugValido(s)) throw erro("invalid-argument", "Slug inválido.", { campo: "slug" });
    if (s !== sessao.slug) upd.slug = s;
  }
  if ("escolas" in c) {
    if (!Array.isArray(c.escolas) || c.escolas.length > 300) throw erro("invalid-argument", "Lista de escolas inválida.", { campo: "escolas" });
    const ids = c.escolas.map((e) => (typeof e === "string" ? e : e && e.id));
    if (ids.some((i) => typeof i !== "string") || new Set(ids).size !== ids.length) {
      throw erro("invalid-argument", "Lista de escolas com itens inválidos ou repetidos.", { campo: "escolas" });
    }
    const docs = await escolasPorIds(ids);
    const faltam = ids.filter((i) => !docs[i] || docs[i].ativo !== true);
    if (faltam.length) throw erro("invalid-argument", "Há escolas inexistentes ou inativas na lista.", { campo: "escolas", ids: faltam });
    upd.escolas = ids.map((i) => ({ id: i, rotulo: docs[i].nome, codigo: null, ordem: docs[i].ordem ?? null }));
    upd.escolaIds = ids;
  }
  if ("privacidade" in c) {
    const p = c.privacidade || {};
    // "k" e "amostraLimitadaAbaixoDe" no pedido são ignorados em silêncio,
    // seja qual for o valor, e os do documento saem: upd.privacidade
    // substitui o mapa inteiro. Recusar quebraria o Salvar de quem ainda tem
    // o admin.js antigo em cache, que manda os dois campos.
    const atual = { ...PADRAO_PRIVACIDADE, ...privacidadeSemLegado(sessao.privacidade) };
    if ("nominalPermitido" in p) atual.nominalPermitido = p.nominalPermitido === true;
    if ("modo" in p) {
      if (!["anonimo", "nominal"].includes(p.modo)) throw erro("invalid-argument", "Modo inválido.", { campo: "privacidade.modo" });
      atual.modo = p.modo;
    }
    if (atual.modo === "nominal" && !atual.nominalPermitido) atual.modo = "anonimo";
    upd.privacidade = atual;
  }
  if ("certificado" in c) {
    const x = c.certificado || {};
    if (typeof x !== "object") throw erro("invalid-argument", "Configuração inválida.", { campo: "certificado" });
    if ("ativo" in x) upd["certificado.ativo"] = x.ativo === true;
    if ("titulo" in x) upd["certificado.titulo"] = exigirTexto(x.titulo, "certificado.titulo", { min: 3, max: LIMITES_CERTIFICADO.titulo });
    if ("dataTexto" in x) upd["certificado.dataTexto"] = exigirTexto(x.dataTexto, "certificado.dataTexto", { min: 4, max: LIMITES_CERTIFICADO.dataTexto });
    if ("signatario" in x) upd["certificado.signatario"] = textoLimpo(x.signatario, LIMITES_CERTIFICADO.signatario) || null;
    if ("marcaAprovada" in x) upd["certificado.marcaAprovada"] = x.marcaAprovada === true;
    if ("suspensoMotivo" in x) upd["certificado.suspensoMotivo"] = textoLimpo(x.suspensoMotivo, 300, { multilinha: true }) || null;
    if ("atrasoMinutos" in x) {
      if (!rascunho) throw erro("failed-precondition", "O atraso só pode mudar com a sessão em rascunho.", { motivo: "congelado" });
      const a = Number(x.atrasoMinutos);
      const { atrasoCertificadoMin: amin, atrasoCertificadoMax: amax } = POLITICA;
      if (!Number.isInteger(a) || a < amin || a > amax) throw erro("invalid-argument", `Atraso inválido (${amin}–${amax} min).`, { campo: "certificado.atrasoMinutos" });
      upd["certificado.atrasoMinutos"] = a;
    }
  }
  if ("email" in c) {
    const x = c.email || {};
    if (typeof x !== "object") throw erro("invalid-argument", "Configuração inválida.", { campo: "email" });
    if ("assunto" in x) upd["email.assunto"] = exigirTexto(x.assunto, "email.assunto", { min: 3, max: 200 });
    if ("assinatura" in x) upd["email.assinatura"] = textoLimpo(x.assinatura, 500, { multilinha: true });
    if ("remetenteNome" in x) upd["email.remetenteNome"] = textoLimpo(x.remetenteNome, 80);
    if ("from" in x) upd["email.from"] = validarEmailOpcional(x.from, "email.from");
    if ("replyTo" in x) upd["email.replyTo"] = validarEmailOpcional(x.replyTo, "email.replyTo");
  }

  // Em rascunho, mudar a data leva junto a data por extenso do certificado
  // enquanto ela ainda for a automática da data anterior. O formulário
  // reenvia sempre o valor exibido (o antigo); um texto diferente digitado
  // pelo admin no mesmo envio prevalece.
  const certAtual = sessao.certificado || {};
  if (upd.data && upd.data !== sessao.data) {
    const automatica = !certAtual.dataTexto || certAtual.dataTexto === dataPorExtenso(sessao.data);
    const enviado = upd["certificado.dataTexto"];
    if (automatica && (enviado === undefined || enviado === certAtual.dataTexto)) {
      upd["certificado.dataTexto"] = dataPorExtenso(upd.data);
    }
  }

  if (testeVencidoPor(sessao, upd) && certAtual.testeEnviadoEm) upd["certificado.testeEnviadoEm"] = null;
  return upd;
}

/**
 * O envio de teste vale para a configuração testada (A04): mudou texto do
 * certificado, aprovação da marca ou remetente/conteúdo do e-mail, o
 * checklist volta a pedir um teste novo. Compara `upd` com `sessao`.
 */
function testeVencidoPor(sessao, upd) {
  const certAtual = sessao.certificado || {};
  const emailAtual = sessao.email || {};
  const norm = (v) => (v === undefined || v === "" ? null : v);
  const mudou = (chave, atual) => chave in upd && norm(upd[chave]) !== norm(atual);
  return (
    mudou("certificado.titulo", certAtual.titulo) ||
    mudou("certificado.dataTexto", certAtual.dataTexto) ||
    mudou("certificado.signatario", certAtual.signatario) ||
    mudou("certificado.marcaAprovada", certAtual.marcaAprovada === true) ||
    mudou("email.assunto", emailAtual.assunto) ||
    mudou("email.assinatura", emailAtual.assinatura) ||
    mudou("email.remetenteNome", emailAtual.remetenteNome) ||
    mudou("email.from", emailAtual.from) ||
    mudou("email.replyTo", emailAtual.replyTo)
  );
}

/**
 * Os campos que o envio de teste confere (os de testeVencidoPor), no formato
 * de `upd`. testeVencidoPor(sessaoAgora, camposTestadosDe(sessaoTestada))
 * diz se o conteúdo mudou desde a leitura usada para gerar o PDF de teste.
 */
function camposTestadosDe(sessao) {
  const c = sessao.certificado || {};
  const e = sessao.email || {};
  return {
    "certificado.titulo": c.titulo,
    "certificado.dataTexto": c.dataTexto,
    "certificado.signatario": c.signatario,
    "certificado.marcaAprovada": c.marcaAprovada === true,
    "email.assunto": e.assunto,
    "email.assinatura": e.assinatura,
    "email.remetenteNome": e.remetenteNome,
    "email.from": e.from,
    "email.replyTo": e.replyTo,
  };
}

// ---------------------------------------------------------------------------
// Certificado pronto para envio: uma regra só (src/prontidao.js) para o
// checklist de abertura, para sessoes.salvar fora do rascunho (A15), para a
// criação do envio na conclusão e para o worker no momento do envio.
// ---------------------------------------------------------------------------

/** Certificado e e-mail como ficarão depois de `upd` (caminhos com ponto). */
function certificadoDepois(s, upd) {
  const r = { ...s, certificado: { ...(s.certificado || {}) }, email: { ...(s.email || {}) } };
  for (const [k, v] of Object.entries(upd)) {
    const [raiz, campo, ...resto] = k.split(".");
    if ((raiz === "certificado" || raiz === "email") && campo && !resto.length) r[raiz][campo] = v;
  }
  return r;
}

/**
 * A15. Fora do rascunho, o envio do certificado só fica ligado se o
 * resultado do salvar cumprir a mesma regra que o checklist exige para abrir
 * (RF-11). Sem isto, bastava abrir com o envio suspenso e ligá-lo depois, por
 * fora do admin, para pular marca aprovada e envio de teste. Cobre: ligar o
 * envio, retirar a aprovação das marcas com ele ligado e qualquer salvar que
 * deixe pendência com ele ligado (inclusive deploy trocado sem o arquivo da
 * marca). Desligar o envio sempre passa.
 *
 * Interação com A04: mudar título, data por extenso, signatário, aprovação
 * das marcas ou assunto, assinatura e remetente do e-mail zera
 * testeEnviadoEm (testeVencidoPor). Com o envio ligado, essa mudança é
 * RECUSADA, em vez de aceita com o teste zerado. Motivos:
 * - aceitar deixaria o envio ligado com uma configuração nunca testada, e o
 *   worker gera cada PDF com a configuração da sessão no momento do envio,
 *   inclusive para quem já está na fila: é o caso que A04 quer impedir;
 * - desligar o envio por conta própria tiraria o certificado, sem aviso, de
 *   quem concluir em seguida (A15 b);
 * - "testar antes" não é possível: o envio de teste usa a configuração salva.
 * O caminho explícito, auditado, é desligar o envio (pausando a fila na aba
 * Envios se houver envios agendados), salvar a mudança, refazer o teste e
 * religar, e o religar passa por esta mesma regra.
 *
 * Em demonstração esta regra não recusa nada (decisão de 09/12/2026: "tira a
 * trava nas sessões de demonstração"). Lá, ligar o envio com pendência,
 * retirar a aprovação das marcas ou mudar o conteúdo testado com o envio
 * ligado passa (A04 zera o teste do mesmo jeito). A proteção passa a ser o
 * envio: a conclusão não cria envio de demonstração com pendência
 * (publico.js) e o worker cancela, sem gerar PDF nem e-mail, o envio de
 * demonstração cuja sessão passou a ter pendência (envios.js). As duas
 * pontas usam pendenciasEnvioDemo (src/prontidao.js), a mesma regra daqui.
 * Sem esta regra, um salvar pode cair no meio de um envio de teste com o
 * envio ligado; enviosTeste confere o conteúdo testado no commit para não
 * dar o item como cumprido para um conteúdo que ninguém testou.
 */
function exigirEnvioCertificadoPronto(s, upd, marcaDisponivel) {
  if (s.demo === true) return;
  const depois = certificadoDepois(s, upd);
  if (depois.certificado.ativo !== true) return;
  const faltam = pendenciasEnvioCertificado(depois, marcaDisponivel);
  if (!faltam.length) return;
  const antes = s.certificado || {};
  const regra = "o certificado precisa cumprir o item “Certificado configurado e testado” do checklist de abertura";
  let msg;
  if (antes.ativo !== true) {
    msg = `Para ligar o envio com a sessão ${s.status}, ${regra}.`;
  } else if (antes.marcaAprovada === true && depois.certificado.marcaAprovada !== true) {
    msg =
      "Com o envio do certificado ligado, a aprovação de uso das marcas não pode ser retirada. Desligue o envio antes (e pause a fila na aba Envios se houver envios agendados).";
  } else if (testeValido(antes.testeEnviadoEm) && !testeValido(depois.certificado.testeEnviadoEm)) {
    msg =
      "Com o envio do certificado ligado, esta alteração mudaria o certificado ou o e-mail já testados e deixaria o envio sem teste. Para alterar: desligue o envio (e pause a fila na aba Envios se houver envios agendados), salve a mudança, refaça o envio de teste e religue o envio.";
  } else {
    msg = `Com o envio do certificado ligado, ${regra}. Para salvar sem cumprir, desligue o envio.`;
  }
  throw erro("failed-precondition", `${msg} Falta: ${faltam.join(", ")}.`, { motivo: "certificado", faltam });
}

async function sessoesSalvar(ctx, d) {
  const campos = extrairCampos(d);
  if (!Object.keys(campos).length) throw erro("invalid-argument", "Nada para salvar.");
  const pre = await exigirSessao(d.sessaoId);
  if (pre.status === "arquivada") throw erro("failed-precondition", "Sessão arquivada não pode ser editada.", { motivo: "arquivada" });
  const updPre = await montarAtualizacaoSessao(pre, campos);
  const ref = col("sessoes").doc(pre.id);
  const marcaDisponivel = marcaCaixaDisponivel();
  await db().runTransaction(async (tx) => {
    const s = await exigirSessao(pre.id, tx);
    if (s.status !== pre.status) throw erro("aborted", "A sessão mudou de status. Recarregue e tente de novo.");
    // A04 e A15 sobre a leitura da transação: um envio de teste feito em
    // outra aba depois da leitura de `pre` conta, mas cai se este salvar
    // mudar o conteúdo testado.
    const upd = { ...updPre };
    if (testeVencidoPor(s, upd) && (s.certificado || {}).testeEnviadoEm) upd["certificado.testeEnviadoEm"] = null;
    if (s.status !== "rascunho") exigirEnvioCertificadoPronto(s, upd, marcaDisponivel);
    if (upd.slug) {
      const { ref: novoSlugRef } = await reservarSlug(tx, upd.slug, s.id);
      tx.set(novoSlugRef, { sessaoId: s.id, criadoEm: agoraTs() });
      if (s.slug) tx.delete(col("slugs").doc(s.slug));
    }
    tx.update(ref, { ...upd, atualizadoEm: agoraTs() });
    // O admin pede motivo ao mexer numa sessão aberta (e, ao ligar o envio do
    // certificado com conclusões já feitas, registra quantas ficam sem envio):
    // ele vai para a auditoria (redigido por auditoria.entrada).
    const certAntes = (s.certificado || {}).ativo === true;
    const ligouEnvio = upd["certificado.ativo"] === true && !certAntes;
    const desligouEnvio = upd["certificado.ativo"] === false && certAntes;
    await auditar(
      ctx,
      {
        entidade: { tipo: "sessao", id: s.id },
        motivo: textoLimpo(d.motivo, 500) || null,
        detalhes: {
          status: s.status,
          campos: Object.keys(upd),
          ...(ligouEnvio || desligouEnvio ? { envioCertificado: ligouEnvio ? "ligado" : "desligado" } : {}),
        },
      },
      tx
    );
  });
  painel.limparCacheVisao(pre.id);
  return sessaoParaSaida(await lerSessao(pre.id), await lerConfig());
}

/**
 * Checklist de abertura. Cada item diz se está cumprido (`ok`) e se impede a
 * abertura (`bloqueia`). A sessão abre com todos os itens bloqueantes
 * cumpridos; um item com `bloqueia: false` pendente continua na lista com o
 * que falta (aviso), sem virar um "cumprido" falso.
 */
async function calcularChecklist(sessao) {
  const itens = [];
  const add = (item, ok, detalhe, { bloqueia = true } = {}) => itens.push({ item, ok: !!ok, bloqueia, detalhe: detalhe || "" });
  add("Título", !!sessao.titulo, sessao.titulo || "Defina o título da sessão.");
  add("Data", dataValida(sessao.data), sessao.data || "Defina a data (AAAA-MM-DD).");
  add("Slug do link", slugValido(sessao.slug), sessao.slug ? `${URL_SITE}/caixa/?s=${sessao.slug}` : "Defina o slug.");

  const escolas = sessao.escolas || [];
  add("Ao menos uma escola", escolas.length >= 1, `${escolas.length} escola(s) na sessão`);
  const docs = await escolasPorIds(escolas.map((e) => e.id));
  const ausentes = escolas.filter((e) => !docs[e.id] || docs[e.id].ativo !== true);
  add("Escolas existentes e ativas", ausentes.length === 0, ausentes.length ? `${ausentes.length} escola(s) inexistente(s) ou inativa(s)` : "OK");
  const ficticias = escolas.filter((e) => docs[e.id] && docs[e.id].ficticia === true);
  add(
    "Sem escolas fictícias em sessão real",
    sessao.demo === true || ficticias.length === 0,
    sessao.demo === true ? "Sessão de demonstração: escolas fictícias permitidas" : ficticias.length ? `${ficticias.length} escola(s) fictícia(s)` : "OK"
  );

  const v = sessao.status === "rascunho" ? await versoesAtuais() : sessao.versoes || {};
  add("Versão do questionário", !!conteudoQ.obter(v.questionario), v.questionario || "ausente");
  // Pontuação: basta estar REGISTRADA (pontuacao.REGRAS), não ser a atual.
  // O rascunho abre na atual (versoesAtuais); o item existe para barrar um
  // id que este código não sabe pontuar.
  add("Versão da pontuação", !!obterRegra(v.pontuacao), v.pontuacao || "ausente");
  add("Versão das práticas", !!obterPraticas(v.praticas), v.praticas || "ausente");
  add("Versão do algoritmo de recomendação", v.recomendacao === RECOMENDACAO_ATUAL, v.recomendacao || "ausente");
  const bm = v.benchmarks || {};
  const [br, eua] = await Promise.all([
    bm.br ? col("benchmarks").doc(bm.br).get() : null,
    bm.eua ? col("benchmarks").doc(bm.eua).get() : null,
  ]);
  const bmOk = (s) => s && s.exists && s.get("publicacao") === "publicado" && validarPercentuais(s.get("percentuais")).ok;
  add("Benchmarks publicados (Brasil e EUA)", bmOk(br) && bmOk(eua), `${bm.br || "—"} · ${bm.eua || "—"}`);
  const roi = v.roi ? await col("roi").doc(v.roi).get() : null;
  add("Modelo de potencial de valor", roi && roi.exists, v.roi || "ausente");

  // Segredos usados por toda participação (cifra do contato e HMAC do
  // e-mail). Um valor fora do formato passa no deploy e só falharia no
  // primeiro participante; aqui barra a abertura. Nunca mostra o valor.
  let chavesOk = false;
  try {
    chavesOk = cripto.decifrarJson(cripto.cifrarJson({ t: 1 })).t === 1 && /^[a-f0-9]{64}$/.test(cripto.hmacEmail("verificacao@caixa.invalid"));
  } catch (_) {
    chavesOk = false;
  }
  add(
    "Chaves de criptografia válidas",
    chavesOk,
    chavesOk
      ? "OK"
      : "CAIXA_CHAVE_DADOS ou CAIXA_CHAVE_HMAC ausente ou fora do formato (32 bytes em base64). Corrija com firebase functions:secrets:set e reimplante as funções."
  );

  // Certificado e e-mail: em sessão real, impedem a abertura (com o envio
  // ligado, a mesma regra que sessoes.salvar aplica fora do rascunho, A15).
  // Em demonstração (decisão de 09/12/2026) continuam na lista com o que
  // falta, mas não impedem abrir: a trava fica no envio, que não sai
  // enquanto o item não estiver cumprido (pendenciasEnvioDemo, usada na
  // conclusão e no worker).
  const demo = sessao.demo === true;
  const opcaoCert = { bloqueia: !demo };
  const notaDemo = (pendente, texto) => (demo && pendente ? ` · ${texto}` : "");
  const c = sessao.certificado || {};
  if (c.ativo === true) {
    const faltam = pendenciasCertificado(sessao, marcaCaixaDisponivel());
    let detalhe = faltam.length ? `Falta: ${faltam.join(", ")}` : "OK";
    detalhe += notaDemo(
      faltam.length > 0,
      "Em demonstração, isso não impede abrir a sessão, mas nenhum certificado sai (nem para os destinatários de teste) enquanto este item não estiver cumprido."
    );
    // Aviso que não bloqueia: textos como "8 e 9 de dezembro de 2026" são
    // legítimos, mas uma data herdada de outra edição precisa ser vista.
    const dataSessao = dataValida(sessao.data) ? dataPorExtenso(sessao.data) : "";
    if (c.dataTexto && dataSessao && !String(c.dataTexto).includes(dataSessao)) {
      detalhe += ` · Atenção: a data do certificado ("${c.dataTexto}") difere da data da sessão ("${dataSessao}").`;
    }
    add("Certificado configurado e testado", faltam.length === 0, detalhe, opcaoCert);
    const e = sessao.email || {};
    const assunto = assuntoDefinido(sessao);
    add(
      "Assunto do e-mail",
      assunto,
      (e.assunto || "Defina o assunto.") +
        notaDemo(!assunto, "Em demonstração, isso não impede abrir a sessão, mas nenhum certificado sai enquanto faltar o assunto."),
      opcaoCert
    );
  } else {
    add(
      "Certificado suspenso com motivo registrado",
      !!c.suspensoMotivo,
      (c.suspensoMotivo || "Informe o motivo da suspensão.") +
        notaDemo(
          !c.suspensoMotivo,
          "Em demonstração, a falta do motivo não impede abrir a sessão. Com o envio desligado, nenhum certificado sai; ao ligá-lo, só sai com o item “Certificado configurado e testado” cumprido."
        ),
      opcaoCert
    );
  }
  return { itens, ok: itens.every((i) => i.ok || !i.bloqueia), versoes: v };
}

async function sessoesChecklist(ctx, d) {
  const s = await exigirSessao(d.sessaoId);
  return (await calcularChecklist(s)).itens;
}

async function sessoesTransicionar(ctx, d) {
  const t = d.transicao || d.para || d.operacao || d.tipo || d.evento;
  if (!["abrir", "encerrar", "reabrir", "arquivar"].includes(t)) {
    throw erro("invalid-argument", "Transição inválida (abrir, encerrar, reabrir ou arquivar).", { campo: "transicao" });
  }
  const pre = await exigirSessao(d.sessaoId);
  const motivo = t === "reabrir" ? exigirMotivo(d.motivo) : textoLimpo(d.motivo, 500) || null;

  let checklist = null;
  let escolasDocs = null;
  if (t === "abrir") {
    if (pre.status !== "rascunho") throw erro("failed-precondition", "Só uma sessão em rascunho pode ser aberta.", { motivo: "status" });
    checklist = await calcularChecklist(pre);
    if (!checklist.ok) {
      throw erro("failed-precondition", "A sessão não cumpre os requisitos de abertura.", { motivo: "checklist", checklist: checklist.itens });
    }
    escolasDocs = await escolasPorIds((pre.escolas || []).map((e) => e.id));
  }

  const ref = col("sessoes").doc(pre.id);
  const agora = agoraTs();
  const novo = await db().runTransaction(async (tx) => {
    const s = await exigirSessao(pre.id, tx);
    const upd = { atualizadoEm: agora };
    if (t === "abrir") {
      if (s.status !== "rascunho") throw erro("failed-precondition", "A sessão mudou de status.", { motivo: "status" });
      // Sorteio dos códigos anônimos: a letra não acompanha a ordem
      // alfabética, então "Escola A" não denuncia o nome.
      const sorteadas = embaralhar(s.escolas || []);
      const codigos = new Map(sorteadas.map((e, i) => [e.id, letraCodigo(i)]));
      upd.escolas = (s.escolas || []).map((e) => ({
        id: e.id,
        rotulo: (escolasDocs[e.id] && escolasDocs[e.id].nome) || e.rotulo,
        codigo: codigos.get(e.id),
        ordem: e.ordem ?? null,
      }));
      upd.escolaIds = upd.escolas.map((e) => e.id);
      upd.versoes = checklist.versoes;
      upd.status = "aberta";
      upd.abertaEm = agora;
    } else if (t === "encerrar") {
      if (s.status !== "aberta") throw erro("failed-precondition", "Só uma sessão aberta pode ser encerrada.", { motivo: "status" });
      upd.status = "encerrada";
      upd.encerradaEm = agora;
    } else if (t === "reabrir") {
      if (s.status !== "encerrada") throw erro("failed-precondition", "Só uma sessão encerrada pode ser reaberta.", { motivo: "status" });
      // Passado o prazo de retenção, os dados pessoais saem (ou já saíram):
      // reabrir perderia a unicidade por e-mail e esticaria o prazo.
      if (s.piiExcluidaEm || retencao.prazoVencido(s, Date.now())) {
        throw erro(
          "failed-precondition",
          "Esta sessão passou do prazo de retenção dos dados pessoais e não pode ser reaberta. Para uma nova edição, duplique a sessão.",
          { motivo: "retencao" }
        );
      }
      upd.status = "aberta";
      upd.reabertaEm = agora;
    } else if (t === "arquivar") {
      if (!["encerrada", "rascunho"].includes(s.status)) {
        throw erro("failed-precondition", "Encerre a sessão antes de arquivar.", { motivo: "status" });
      }
      upd.status = "arquivada";
      upd.arquivadaEm = agora;
    }
    tx.update(ref, upd);
    // Abertura com item pendente que não bloqueia (certificado em
    // demonstração): fica na auditoria que a sessão abriu assim.
    const avisos = checklist ? checklist.itens.filter((i) => !i.ok).map((i) => i.item) : [];
    const detalhes = { transicao: t, de: s.status, para: upd.status, ...(avisos.length ? { pendenciasNaoBloqueantes: avisos } : {}) };
    await auditar(ctx, { entidade: { tipo: "sessao", id: s.id }, motivo, detalhes }, tx);
    return upd.status;
  });
  painel.limparCacheVisao(pre.id);
  return { status: novo, sessao: sessaoParaSaida(await lerSessao(pre.id), await lerConfig()) };
}

async function sessoesDuplicar(ctx, d) {
  const orig = await exigirSessao(d.sessaoId);
  const titulo = d.titulo ? exigirTexto(d.titulo, "titulo", { min: 3, max: 150 }) : `${orig.titulo} (cópia)`.slice(0, 150);
  const data = d.data && dataValida(d.data) ? d.data : orig.data;
  let slug = d.slug ? String(d.slug).trim().toLowerCase() : `${String(orig.slug || "sessao").slice(0, 45)}-${aleatorio(4)}`;
  if (!slugValido(slug)) throw erro("invalid-argument", "Slug inválido.", { campo: "slug" });

  const versoes = await versoesAtuais();
  const id = novoId("ses");
  const agora = agoraTs();
  // Escola que saiu do catálogo (fictícia retirada) não vai para a cópia: ela
  // não aparece na escolha de escolas do rascunho e só travaria o checklist.
  const noCatalogo = await escolasPorIds((orig.escolas || []).map((e) => e.id));
  const escolas = (orig.escolas || [])
    .filter((e) => noCatalogo[e.id])
    .map((e) => ({ id: e.id, rotulo: e.rotulo, codigo: null, ordem: e.ordem ?? null }));
  // Do certificado de origem fica a configuração (título da palestra,
  // signatário, aprovação, atraso). A data por extenso acompanha a data nova
  // (senão a edição nova sairia com a data da anterior), e o teste refaz-se.
  const oc = orig.certificado || {};
  const cert = {
    ...certificadoPadrao(oc.titulo || titulo, data),
    ...oc,
    dataTexto: data !== orig.data || !oc.dataTexto ? dataPorExtenso(data) : oc.dataTexto,
    testeEnviadoEm: null,
  };
  await db().runTransaction(async (tx) => {
    const { ref: slugRef } = await reservarSlug(tx, slug, id);
    tx.create(slugRef, { sessaoId: id, criadoEm: agora });
    // Copia só configuração: nada de pessoas, respostas, jobs, logs nem
    // destinatários de teste (que são pessoas).
    tx.create(col("sessoes").doc(id), {
      slug,
      titulo,
      descricao: orig.descricao || "",
      data,
      tz: orig.tz || "America/Sao_Paulo",
      palestrante: orig.palestrante || "",
      status: "rascunho",
      demo: orig.demo === true,
      escolas,
      escolaIds: escolas.map((e) => e.id),
      versoes,
      // O k e o limite do selo legados da origem ficam para trás (o motor
      // os ignora).
      privacidade: { ...PADRAO_PRIVACIDADE, ...privacidadeSemLegado(orig.privacidade), modo: "anonimo" },
      metaPublico: orig.metaPublico ?? null,
      certificado: cert,
      email: { ...emailPadrao(), ...(orig.email || {}) },
      teste: { destinatariosHmac: [], destinatariosMascarados: [] },
      agregadoGeracao: 0,
      duplicadaDe: orig.id,
      abertaEm: null,
      encerradaEm: null,
      arquivadaEm: null,
      criadoEm: agora,
      criadoPor: ctx.uid,
      atualizadoEm: agora,
    });
    await auditar(ctx, { entidade: { tipo: "sessao", id }, detalhes: { duplicadaDe: orig.id, slug } }, tx);
  });
  return sessaoParaSaida(await lerSessao(id), await lerConfig());
}

async function sessoesTesteDestinatarios(ctx, d) {
  const s = await exigirSessao(d.sessaoId);
  if (s.demo !== true) throw erro("failed-precondition", "Destinatários de teste só existem em sessão de demonstração.", { motivo: "nao_demo" });
  const lista = Array.isArray(d.emails) ? d.emails : [];
  if (lista.length > 20) throw erro("invalid-argument", "No máximo 20 destinatários de teste.", { campo: "emails" });
  const validos = [];
  for (const e of lista) {
    if (!cripto.validarEmail(e)) throw erro("invalid-argument", "Há e-mail inválido na lista.", { campo: "emails" });
    validos.push(cripto.normalizarEmail(e));
  }
  const unicos = [...new Set(validos)];
  await db().runTransaction(async (tx) => {
    await exigirSessao(s.id, tx);
    tx.update(col("sessoes").doc(s.id), {
      "teste.destinatariosHmac": unicos.map((e) => cripto.hmacEmail(e)),
      "teste.destinatariosMascarados": unicos.map((e) => cripto.mascararEmail(e)),
      atualizadoEm: agoraTs(),
    });
    await auditar(ctx, { entidade: { tipo: "sessao", id: s.id }, detalhes: { quantidade: unicos.length } }, tx);
  });
  return { destinatariosMascarados: unicos.map((e) => cripto.mascararEmail(e)) };
}

/**
 * Troca o modelo de ROI congelado numa sessão aberta ou encerrada — para
 * quando o modelo é publicado depois da abertura. Só muda a apresentação do
 * potencial de valor: respostas, pontuação, agregado e demais versões ficam
 * como estão. Em rascunho não se aplica (a sessão ainda não congelou nada e
 * já mostra o publicado atual).
 */
async function sessoesAtualizarRoi(ctx, d) {
  exigirConfirmacao(d);
  const roiId = exigirRoiId(d.roiId, "roiId");
  await exigirEscopo(ctx, d.sessaoId);
  const pre = await exigirSessao(d.sessaoId);
  const ref = col("sessoes").doc(pre.id);
  const r = await db().runTransaction(async (tx) => {
    const s = await exigirSessao(pre.id, tx);
    const m = await tx.get(col("roi").doc(roiId));
    if (!["aberta", "encerrada"].includes(s.status)) {
      throw erro("failed-precondition", "Só sessões abertas ou encerradas têm modelo de ROI congelado para atualizar.", { motivo: "status", status: s.status });
    }
    if (!m.exists) throw erro("not-found", "Modelo de ROI não encontrado.", { campo: "roiId" });
    if (m.get("status") !== "publicado") {
      throw erro("failed-precondition", "Só o modelo de ROI publicado pode ser aplicado a uma sessão.", { motivo: "nao_publicado" });
    }
    const de = (s.versoes && s.versoes.roi) || null;
    if (de === roiId) return { de, alterado: false };
    const agora = agoraTs();
    tx.update(ref, { "versoes.roi": roiId, roiAtualizadoEm: agora, roiAtualizadoPor: ctx.uid, atualizadoEm: agora });
    await auditar(ctx, { entidade: { tipo: "sessao", id: s.id }, motivo: textoLimpo(d.motivo, 500) || null, detalhes: { status: s.status, de, para: roiId } }, tx);
    return { de, alterado: true };
  });
  painel.limparCacheVisao(pre.id);
  return { sessaoId: pre.id, roi: roiId, de: r.de, alterado: r.alterado, sessao: sessaoParaSaida(await lerSessao(pre.id), await lerConfig()) };
}

// ---------------------------------------------------------------------------
// Exclusão definitiva de sessão (sessoes.excluir)
// ---------------------------------------------------------------------------

// Envios em que o worker já está gerando o PDF (processing, generated) ou já
// entregou o doc de `mail` à extensão (sending): apagar agora não impede o
// e-mail de sair, então a exclusão espera alguns minutos. Agendados e à
// espera de retentativa não bloqueiam: são apagados, e o worker relê o envio
// e a sessão antes de criar qualquer e-mail (src/envios.js).
const ENVIOS_EM_CURSO = ["processing", "generated", "sending"];
const ENVIOS_NA_FILA = ["scheduled", "retry_wait"];
// Estados da extensão Trigger Email ainda sem resultado: apagar o doc não
// garante que o e-mail deixe de sair. Doc sem `delivery` ainda não foi pego
// pela extensão e sai sem risco; tentativa abandonada (envios.mailAbandonado)
// também, porque ninguém vai concluí-la.
const MAILS_EM_CURSO = ["PENDING", "PROCESSING", "RETRY"];
// Campos que a exclusão lê de cada doc de `mail` (o anexo com o PDF não vem).
// Sem eles no select, o Firestore devolve os campos como undefined e todo
// doc em curso pareceria recente.
const MAIL_CAMPOS_ENTREGA = ["delivery.state", "delivery.startTime", "delivery.leaseExpireTime", "criadoEm"];
// Ids dos docs de `mail` do /caixa/: "caixa_..." (o /bbts/ grava na mesma
// coleção sem o prefixo). O intervalo [MAIL_ID_DE, MAIL_ID_ATE) pega
// exatamente esses ids: "`" é o caractere seguinte a "_".
const MAIL_ID_DE = "caixa_";
const MAIL_ID_ATE = "caixa`";
const FAILED_PRECONDITION = 9; // código gRPC: a consulta pede um índice que não existe

/**
 * E-mail ainda em entrega no provedor (bloqueia a exclusão): estado sem
 * resultado numa tentativa que não foi abandonada. O doc abandonado não
 * bloqueia: a cascata o apaga, e apagá-lo não faz a extensão enviar nada.
 * `m` é um snapshot com os campos de MAIL_CAMPOS_ENTREGA.
 */
function mailEmCurso(m, agoraMs) {
  const del = m.get("delivery");
  return !!del && MAILS_EM_CURSO.includes(del.state) && !envios.mailAbandonado(del, agoraMs, m.get("criadoEm"));
}

/**
 * Lê os docs de `mail` do /caixa/ ligados à sessão. A consulta fica no
 * intervalo de ids caixa_*: docs de fora com o mesmo sessaoId (a regra do
 * Firestore deixa qualquer conta logada criar docs em `mail`) não ocupam a
 * página nem chegam a ser lidos. `ajustar` acrescenta select e limit; `ler`
 * executa (q.get() ou tx.get(q)). Se o Firestore recusar o intervalo por
 * falta de índice, volta à consulta só por sessaoId e avisa no log, para a
 * exclusão nunca quebrar por causa de índice; quem chama continua filtrando
 * o prefixo na memória. → snapshot da consulta
 */
async function lerMailsDaSessao(sessaoId, ajustar, ler = (q) => q.get()) {
  const porSessao = col("mail").where("sessaoId", "==", sessaoId);
  const id = util.fs().FieldPath.documentId();
  try {
    return await ler(ajustar(porSessao.where(id, ">=", MAIL_ID_DE).where(id, "<", MAIL_ID_ATE)));
  } catch (e) {
    if (!e || e.code !== FAILED_PRECONDITION) throw e;
    logger.warn("Exclusão de sessão: o Firestore recusou a consulta de `mail` por intervalo de id (índice ausente); usando só sessaoId", {
      sessaoId,
      erro: e.message,
    });
    return ler(ajustar(porSessao));
  }
}

/** O que o admin digita para confirmar: o slug (ou o id, se não houver slug). */
function textoConfirmacaoSessao(s) {
  return String(s.slug || s.id);
}

function normalizarConfirmacao(v) {
  return String(v == null ? "" : v)
    .trim()
    .toLowerCase();
}

/**
 * Conta o que a exclusão apagaria e os sinais dos bloqueios. Só lê; os
 * e-mails vêm sem o anexo (select) e só os do /caixa/ (a coleção `mail` é
 * compartilhada com o /bbts/).
 */
async function contarExclusao(s) {
  const ref = col("sessoes").doc(s.id);
  const agoraMs = Date.now();
  const [subs, validas, parts, rascunhos, envSnap, mailSnap, apresSnap, ag, papeisSnap] = await Promise.all([
    ref.collection("submissoes").count().get(),
    ref.collection("submissoes").where("valida", "==", true).count().get(),
    ref.collection("participantes").count().get(),
    col("rascunhos").where("sessaoId", "==", s.id).count().get(),
    col("envios").where("sessaoId", "==", s.id).select("status").get(),
    lerMailsDaSessao(s.id, (q) => q.select(...MAIL_CAMPOS_ENTREGA)),
    col("apresentacoes").where("sessaoId", "==", s.id).select("revogado", "expiraEm").get(),
    col("agregados").doc(s.id).get(),
    col("papeis").where("sessoes", "array-contains", s.id).select().get(),
  ]);
  const statusEnvios = envSnap.docs.map((x) => x.get("status"));
  const mails = mailSnap.docs.filter((m) => m.id.startsWith("caixa_"));
  return {
    contagens: {
      submissoes: subs.data().count,
      submissoesValidas: validas.data().count,
      participantes: parts.data().count,
      rascunhos: rascunhos.data().count,
      envios: statusEnvios.length,
      // Ainda não entregues e que não sairão mais (a exclusão os apaga).
      enviosNaFila: statusEnvios.filter((x) => ENVIOS_NA_FILA.includes(x)).length,
      mails: mails.length,
      apresentacoes: apresSnap.size,
      apresentacoesAtivas: apresSnap.docs.filter((a) => a.get("revogado") !== true && ms(a.get("expiraEm")) > agoraMs).length,
      agregado: ag.exists ? 1 : 0,
      papeis: papeisSnap.size,
    },
    enviosEmCurso: statusEnvios.filter((x) => ENVIOS_EM_CURSO.includes(x)).length,
    mailsEmCurso: mails.filter((m) => mailEmCurso(m, agoraMs)).length,
    // Sem resultado do provedor, mas abandonados: não bloqueiam e saem na
    // cascata; a entrega deles fica incerta (pode ou não ter saído).
    mailsAbandonados: mails.filter((m) => MAILS_EM_CURSO.includes(m.get("delivery.state")) && !mailEmCurso(m, agoraMs)).length,
  };
}

/** Documentos que a exclusão apaga (fora a própria sessão e o slug). */
function totalExclusao(c) {
  return c.submissoes + c.participantes + c.rascunhos + c.envios + c.mails + c.apresentacoes + c.agregado;
}

/** Bloqueios de uma sessão que ainda não está "excluindo". → [{ motivo, mensagem }] */
function bloqueiosExclusao(s, { enviosEmCurso, mailsEmCurso }) {
  const b = [];
  if (s.status === "aberta") b.push({ motivo: "status", mensagem: "Encerre a coleta antes de excluir a sessão." });
  if (enviosEmCurso > 0) {
    b.push({
      motivo: "envios_em_curso",
      mensagem: `Há ${enviosEmCurso} certificado(s) desta sessão sendo gerado(s) ou entregue(s) agora. Aguarde alguns minutos e tente de novo.`,
    });
  }
  if (mailsEmCurso > 0) {
    // Só tentativas recentes (ou sem carimbo de tempo) chegam aqui: as
    // abandonadas não bloqueiam. Por isso nenhuma promessa de prazo.
    b.push({
      motivo: "emails_em_curso",
      mensagem: `Há ${mailsEmCurso} e-mail(s) desta sessão com entrega em andamento no provedor. Aguarde o provedor concluir e tente de novo.`,
    });
  }
  return b;
}

function erroBloqueio(b) {
  return erro("failed-precondition", b.mensagem, { motivo: b.motivo });
}

/** Sessão real com respostas válidas: apagar perde resultado e histórico. */
function exigeAceitePerda(s, contagens) {
  return s.demo !== true && contagens.submissoesValidas > 0 && s.status !== "excluindo";
}

function erroAceitePerda(n) {
  return erro(
    "failed-precondition",
    `Esta sessão não é de demonstração e tem ${n} resposta(s) válida(s). A exclusão apaga respostas, agregado e a sessão do histórico, sem volta. Confirme que entende a perda.`,
    { motivo: "aceite_perda", submissoesValidas: n }
  );
}

/**
 * Marca a sessão como "excluindo" (tombstone), relendo sessão e bloqueios no
 * mesmo commit. A partir daqui exigirSessao recusa a sessão em todas as
 * outras ações e o worker não cria e-mail para ela.
 */
async function marcarExclusao(ctx, pre, { motivo, previstos, aceite }) {
  const ref = col("sessoes").doc(pre.id);
  const agora = agoraTs();
  await db().runTransaction(async (tx) => {
    const s = await exigirSessao(pre.id, tx, { permitirExcluindo: true });
    // Outra aba marcou primeiro: só segue para a cascata (idempotente).
    if (s.status === "excluindo") return;
    const cfg = await lerConfig(tx);
    const envSnap = await tx.get(col("envios").where("sessaoId", "==", s.id).select("status"));
    const mailSnap = await lerMailsDaSessao(s.id, (q) => q.select(...MAIL_CAMPOS_ENTREGA), (q) => tx.get(q));
    // Sem o aceite, confere de novo que não há resposta válida (a sessão
    // pode ter sido reaberta e recebido respostas depois da contagem).
    const validas = !aceite && s.demo !== true ? await tx.get(ref.collection("submissoes").where("valida", "==", true).limit(1)) : null;
    const agoraMs = ms(agora);
    const bloqueios = bloqueiosExclusao(s, {
      enviosEmCurso: envSnap.docs.filter((x) => ENVIOS_EM_CURSO.includes(x.get("status"))).length,
      mailsEmCurso: mailSnap.docs.filter((m) => m.id.startsWith("caixa_") && mailEmCurso(m, agoraMs)).length,
    });
    if (bloqueios.length) throw erroBloqueio(bloqueios[0]);
    if (validas && !validas.empty) throw erroAceitePerda(Math.max(1, previstos.submissoesValidas));
    tx.update(ref, { status: "excluindo", exclusao: { iniciadaEm: agora, por: ctx.uid, statusAnterior: s.status }, atualizadoEm: agora });
    await auditar(
      ctx,
      {
        entidade: { tipo: "sessao", id: s.id },
        motivo,
        detalhes: {
          fase: "inicio",
          statusAnterior: s.status,
          slug: s.slug || null,
          titulo: s.titulo || null,
          demo: s.demo === true,
          padrao: cfg.sessaoPadrao === s.id,
          aceitePerdaRespostas: aceite,
          previstos,
        },
      },
      tx
    );
  });
}

/**
 * Tira o id da sessão do escopo dos papéis (palestrante e suporte): uma
 * transação por documento gravando o array filtrado. O papel continua ativo
 * e com as demais sessões. → { n, completo }
 */
async function tirarSessaoDosPapeis(sessaoId, orc) {
  const snap = await col("papeis").where("sessoes", "array-contains", sessaoId).select().get();
  let n = 0;
  for (const d of snap.docs) {
    if (orc.resta <= 0) return { n, completo: false };
    const mudou = await db().runTransaction(async (tx) => {
      const p = await tx.get(d.ref);
      const sessoes = p.exists ? p.get("sessoes") : null;
      if (!Array.isArray(sessoes) || !sessoes.includes(sessaoId)) return false;
      tx.update(d.ref, { sessoes: sessoes.filter((x) => x !== sessaoId) });
      return true;
    });
    if (mudou) {
      n++;
      orc.resta--;
    }
  }
  return { n, completo: true };
}

/**
 * Cascata da exclusão. Idempotente: cada passo consulta só o que ainda
 * existe, e o orçamento vale para a chamada inteira. A ordem importa:
 * - envios ANTES dos e-mails: o worker só cria um doc de `mail` numa
 *   transação que relê o envio e a sessão, então nenhum e-mail novo nasce
 *   depois desta passada pelos e-mails;
 * - participantes e submissões antes da sessão: o Firestore não apaga
 *   subcoleções junto com o pai, e as órfãs ficariam invisíveis com dados
 *   cifrados;
 * - sessão, slug e agregado saem na transação final (concluirExclusao),
 *   para que uma parada no meio deixe a sessão visível e retomável.
 * → { contagens, completo }
 */
async function cascataExclusao(sessaoId, orc) {
  const ref = col("sessoes").doc(sessaoId);
  const apagar = (lote, x) => lote.delete(x.ref);
  const c = { apresentacoes: 0, envios: 0, mails: 0, rascunhos: 0, participantes: 0, submissoes: 0, papeis: 0 };
  const passos = [
    ["apresentacoes", () => retencao.porLotes(col("apresentacoes").where("sessaoId", "==", sessaoId).select("sessaoId"), orc, apagar)],
    ["envios", () => retencao.porLotes(col("envios").where("sessaoId", "==", sessaoId).select("sessaoId"), orc, apagar)],
    // Só os campos de controle (o anexo com o PDF não vem) e só os docs do
    // /caixa/ (intervalo de ids caixa_*): os de fora, como os do /bbts/, não
    // ocupam a página. O filtro do prefixo fica como defesa para a consulta
    // de reserva, sem o intervalo (lerMailsDaSessao).
    [
      "mails",
      () => retencao.porLotes((lim) => lerMailsDaSessao(sessaoId, (q) => q.select("sessaoId").limit(lim)), orc, apagar, (m) => m.id.startsWith("caixa_")),
    ],
    ["rascunhos", () => retencao.porLotes(col("rascunhos").where("sessaoId", "==", sessaoId).select("sessaoId"), orc, apagar)],
    ["participantes", () => retencao.porLotes(ref.collection("participantes").select(), orc, apagar)],
    // As respostas saem de vez (a retenção só desvincula; aqui é exclusão).
    ["submissoes", () => retencao.porLotes(ref.collection("submissoes").select(), orc, apagar)],
    ["papeis", () => tirarSessaoDosPapeis(sessaoId, orc)],
  ];
  for (const [chave, passo] of passos) {
    if (orc.resta <= 0) return { contagens: c, completo: false };
    const r = await passo();
    c[chave] += r.n;
    // Incompleto com orçamento sobrando só acontece na consulta de reserva
    // dos e-mails (sem o intervalo de ids, por falta de índice) com uma
    // página cheia de docs de fora: esta chamada não avança nesse passo, mas
    // pode haver doc caixa_ depois deles. Os demais passos seguem, e a
    // transação final só apaga a sessão se a conferência não achar e-mail
    // caixa_ dela (na reserva, a conferência também pode tropeçar nos de fora).
    if (!r.completo && orc.resta <= 0) return { contagens: c, completo: false };
  }
  return { contagens: c, completo: true };
}

/**
 * Transação final (leituras antes das escritas): confere que participantes,
 * submissões, envios e e-mails caixa_ acabaram, apaga os slugs desta sessão
 * (nunca o de outra que reaproveitou o nome), o agregado e a sessão, limpa a
 * sessão padrão se for ela e audita.
 * → { jaExcluida } | { sobrou } | { padraoLimpo, contagens }
 */
async function concluirExclusao(ctx, sessaoId, { motivo, contagens }) {
  const ref = col("sessoes").doc(sessaoId);
  const agRef = col("agregados").doc(sessaoId);
  const cfgRef = col("config").doc("geral");
  return db().runTransaction(async (tx) => {
    const sSnap = await tx.get(ref);
    if (!sSnap.exists) return { jaExcluida: true };
    const s = { id: sSnap.id, ...sSnap.data() };
    if (s.status !== "excluindo") throw erro("aborted", "A sessão mudou de status. Recarregue e tente de novo.");
    const cfg = await lerConfig(tx);
    const slugDoc = s.slug ? await tx.get(col("slugs").doc(s.slug)) : null;
    const slugsDaSessao = await tx.get(col("slugs").where("sessaoId", "==", s.id));
    const ag = await tx.get(agRef);
    const restoPart = await tx.get(ref.collection("participantes").limit(1));
    const restoSub = await tx.get(ref.collection("submissoes").limit(1));
    const restoEnv = await tx.get(col("envios").where("sessaoId", "==", s.id).limit(1));
    // Sem a sessão, um e-mail caixa_ que sobrasse (endereço e PDF nominal)
    // não teria mais o que o ligasse a ela até a rede de segurança.
    const restoMail = await lerMailsDaSessao(s.id, (q) => q.select("sessaoId").limit(1), (q) => tx.get(q));
    const sobrouMail = restoMail.docs.some((m) => m.id.startsWith("caixa_"));
    if (!restoPart.empty || !restoSub.empty || !restoEnv.empty || sobrouMail) return { sobrou: true };

    const slugs = new Map();
    for (const x of [slugDoc, ...slugsDaSessao.docs]) {
      if (x && x.exists && x.get("sessaoId") === s.id) slugs.set(x.ref.path, x.ref);
    }
    slugs.forEach((r) => tx.delete(r));
    tx.delete(agRef);
    const padraoLimpo = cfg.sessaoPadrao === s.id;
    if (padraoLimpo) tx.set(cfgRef, { sessaoPadrao: null, atualizadoEm: agoraTs(), atualizadoPor: ctx.uid }, { merge: true });
    tx.delete(ref);
    const statusAnterior = (s.exclusao && s.exclusao.statusAnterior) || null;
    const final = { ...contagens, agregado: ag.exists ? 1 : 0, slugs: slugs.size };
    await auditar(
      ctx,
      {
        entidade: { tipo: "sessao", id: s.id },
        motivo,
        detalhes: { fase: "concluida", statusAnterior, slug: s.slug || null, titulo: s.titulo || null, demo: s.demo === true, padraoLimpo, contagens: final },
      },
      tx
    );
    return { padraoLimpo, contagens: final };
  });
}

/**
 * sessoes.excluir — apaga de vez uma sessão e tudo o que é dela: respostas,
 * cadastros, rascunhos, envios e e-mails do certificado, links de projeção,
 * agregado e slug. Serve para limpar sessões de teste ou criadas por
 * engano; para só tirar da lista, arquivar preserva resultado e histórico.
 * Só admin. Ficam a trilha de auditoria, os catálogos (escolas, benchmarks,
 * ROI) e as outras sessões, inclusive as duplicadas desta.
 *
 * - `simular: true`: conta e mostra os bloqueios, sem pedir confirmação nem
 *   motivo e sem gravar nada além da auditoria da leitura.
 * - Execução: confirmação, motivo e o slug digitado, conferido AQUI (uma
 *   tela desatualizada ou uma chamada direta não apaga a sessão errada).
 *   Sessão real com respostas válidas pede ainda `aceitarPerdaRespostas`.
 *   Sessão aberta, certificado em geração/entrega ou e-mail com entrega
 *   em andamento no provedor bloqueiam. A tentativa que a extensão
 *   abandonou não bloqueia: sai na cascata, e a simulação a conta em
 *   `mailsAbandonados` (a entrega daquele e-mail fica incerta).
 * - Marca a sessão como "excluindo" e apaga em cascata com teto por
 *   chamada. Parou no meio: a sessão segue "excluindo" na lista e a chamada
 *   seguinte, com as mesmas confirmações, retoma. Se ela era a sessão padrão
 *   da landing, o padrão vira null.
 */
async function sessoesExcluir(ctx, d) {
  await exigirEscopo(ctx, d.sessaoId);
  const pre = await exigirSessao(d.sessaoId, null, { permitirExcluindo: true });
  const emExclusao = pre.status === "excluindo";
  const confirmarSlug = textoConfirmacaoSessao(pre);

  if (d.simular === true) {
    const [cfg, conta] = await Promise.all([lerConfig(), contarExclusao(pre)]);
    // Em "excluindo" os bloqueios já passaram na marcação: só falta retomar.
    const bloqueios = emExclusao ? [] : bloqueiosExclusao(pre, conta);
    const total = totalExclusao(conta.contagens);
    await auditar(ctx, {
      entidade: { tipo: "sessao", id: pre.id },
      detalhes: { leitura: "sessoes.excluir", simulacao: true, total, bloqueios: bloqueios.map((b) => b.motivo) },
    });
    return {
      simulacao: true,
      sessao: { id: pre.id, slug: pre.slug || null, titulo: pre.titulo || null, status: pre.status, demo: pre.demo === true, padrao: cfg.sessaoPadrao === pre.id },
      emExclusao,
      podeExcluir: bloqueios.length === 0,
      bloqueios,
      exigeAceitePerda: exigeAceitePerda(pre, conta.contagens),
      confirmarSlug,
      contagens: conta.contagens,
      total,
      mailsAbandonados: conta.mailsAbandonados,
    };
  }

  exigirConfirmacao(d);
  const motivo = exigirMotivo(d.motivo);
  if (normalizarConfirmacao(d.confirmarSlug) !== normalizarConfirmacao(confirmarSlug)) {
    throw erro("failed-precondition", "Para confirmar, digite o slug da sessão exatamente como aparece.", { motivo: "confirmacao_slug", campo: "confirmarSlug" });
  }

  if (!emExclusao) {
    const conta = await contarExclusao(pre);
    const bloqueios = bloqueiosExclusao(pre, conta);
    if (bloqueios.length) throw erroBloqueio(bloqueios[0]);
    const aceite = d.aceitarPerdaRespostas === true;
    if (exigeAceitePerda(pre, conta.contagens) && !aceite) throw erroAceitePerda(conta.contagens.submissoesValidas);
    await marcarExclusao(ctx, pre, { motivo, previstos: conta.contagens, aceite });
  }

  const orc = { lote: POLITICA.exclusaoSessaoLote, resta: POLITICA.exclusaoSessaoMaxDocs };
  const { contagens, completo } = await cascataExclusao(pre.id, orc);
  const fim = completo ? await concluirExclusao(ctx, pre.id, { motivo, contagens }) : null;
  painel.limparCacheVisao(pre.id);
  if (fim && fim.jaExcluida) {
    // Outra chamada terminou primeiro.
    return { simulacao: false, sessaoId: pre.id, concluida: true, excluida: true, jaExcluida: true, contagens, padraoLimpo: false, papeisAjustados: contagens.papeis };
  }
  if (!fim || fim.sobrou) {
    await auditoria.registrarSemFalhar({
      ator: ctx.uid,
      papel: ctx.papel,
      acao: ctx.acao,
      entidade: { tipo: "sessao", id: pre.id },
      motivo,
      detalhes: { fase: "parcial", contagens },
    });
    return { simulacao: false, sessaoId: pre.id, concluida: false, haMais: true, contagens };
  }
  return {
    simulacao: false,
    sessaoId: pre.id,
    concluida: true,
    excluida: true,
    contagens: fim.contagens,
    padraoLimpo: fim.padraoLimpo,
    papeisAjustados: fim.contagens.papeis,
  };
}

// ---------------------------------------------------------------------------
// Configuração geral
// ---------------------------------------------------------------------------

async function configSalvar(ctx, d) {
  const upd = {};
  if ("sessaoPadrao" in d) {
    if (d.sessaoPadrao === null || d.sessaoPadrao === "") upd.sessaoPadrao = null;
    else {
      const s = await exigirSessao(d.sessaoPadrao);
      upd.sessaoPadrao = s.id;
    }
  }
  if ("pausaEnvios" in d) upd.pausaEnvios = d.pausaEnvios === true;
  if (!Object.keys(upd).length) throw erro("invalid-argument", "Nada para salvar.");
  await db().runTransaction(async (tx) => {
    // Relida no mesmo commit: uma exclusão que começou depois da leitura
    // acima não pode ganhar de volta o posto de sessão padrão.
    if (upd.sessaoPadrao) await exigirSessao(upd.sessaoPadrao, tx);
    tx.set(col("config").doc("geral"), { ...upd, atualizadoEm: agoraTs(), atualizadoPor: ctx.uid }, { merge: true });
    await auditar(ctx, { entidade: { tipo: "config", id: "geral" }, detalhes: upd }, tx);
  });
  return lerConfig();
}

// ---------------------------------------------------------------------------
// Escolas
// ---------------------------------------------------------------------------

const RE_ESCOLA = /^esc_[a-z0-9]{4,24}$/;

async function escolasListar() {
  const snap = await col("escolas").get();
  return ordenarEscolas(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
}

/**
 * A sessão impede que a escola saia do catálogo? Escola real: qualquer sessão
 * que a use (o id precisa continuar existindo para corrigir o nome depois).
 * Escola fictícia: só sessão real que chegou a abrir (abertaEm, gravado na
 * abertura e nunca apagado; "aberta"/"encerrada" valem mesmo sem ele). O
 * checklist barra abrir sessão real com fictícia, então na prática ela só está
 * em sessão de demonstração, em rascunho ou em sessão real arquivada direto do
 * rascunho; essas sessões guardam o rótulo congelado e não leem o catálogo
 * depois de abertas (o rascunho perde a escola no próximo salvar, já que a
 * escolha de escolas só mostra o que está no catálogo).
 */
function sessaoSeguraEscola(sessao, escola) {
  if (!escola || escola.ficticia !== true) return true;
  if (sessao.demo === true) return false;
  return !!sessao.abertaEm || sessao.status === "aberta" || sessao.status === "encerrada";
}

// Por transação: cada escola grava até 2 documentos (escola + auditoria), e a
// transação do Firestore aceita 500 escritas.
const LOTE_RETIRAR = 150;

/**
 * Retira do catálogo todas as escolas fictícias (as antigas "Escola 1".."Escola
 * 10" da semente e as importadas como fictícias). Remove as que nenhuma sessão
 * segura (sessaoSeguraEscola) e só desativa as demais. Devolve também os
 * rascunhos que usavam escola removida, para o admin rever as escolas deles.
 */
async function escolasRetirarFicticias(ctx, d) {
  exigirConfirmacao(d);
  const motivo = exigirMotivo(d.motivo);
  const ficticias = (await escolasListar()).filter((e) => e.ficticia === true);
  // jaInativas: presas (sessaoSeguraEscola) que já estavam inativas; nada muda
  // nelas, mas a resposta diz quem as segura (senão o botão parece não agir).
  const out = { removidas: [], desativadas: [], jaInativas: [], rascunhos: [] };
  if (!ficticias.length) return out;

  const sessoes = (await col("sessoes").select("escolaIds", "demo", "status", "abertaEm", "titulo").get()).docs.map((s) => ({ id: s.id, ...s.data() }));
  const usosDe = (id) => sessoes.filter((s) => Array.isArray(s.escolaIds) && s.escolaIds.includes(id));
  const plano = ficticias.map((e) => {
    const presaPor = usosDe(e.id).filter((s) => sessaoSeguraEscola(s, e)).map((s) => ({ id: s.id, titulo: s.titulo || s.id }));
    return { id: e.id, nome: e.nome, remover: presaPor.length === 0, presaPor };
  });

  const agora = agoraTs();
  for (let i = 0; i < plano.length; i += LOTE_RETIRAR) {
    const lote = plano.slice(i, i + LOTE_RETIRAR);
    const feitos = await db().runTransaction(async (tx) => {
      const snaps = [];
      for (const p of lote) snaps.push(await tx.get(col("escolas").doc(p.id)));
      const r = [];
      const inativas = [];
      for (let j = 0; j < lote.length; j++) {
        const p = lote[j];
        const s = snaps[j];
        // Sumiu ou deixou de ser fictícia desde a leitura: fica como está.
        if (!s.exists || s.get("ficticia") !== true) continue;
        if (p.remover) {
          tx.delete(s.ref);
        } else if (s.get("ativo") !== false) {
          tx.update(s.ref, { ativo: false, atualizadoEm: agora });
        } else {
          inativas.push(p);
          continue;
        }
        r.push(p);
      }
      for (const p of r) {
        await auditar(ctx, { entidade: { tipo: "escola", id: p.id }, motivo, detalhes: p.remover ? { removida: true, ficticia: true } : { campos: ["ativo"], ficticia: true } }, tx);
      }
      return { r, inativas };
    });
    for (const p of feitos.r) {
      if (p.remover) out.removidas.push({ id: p.id, nome: p.nome });
      else out.desativadas.push({ id: p.id, nome: p.nome, presaPor: p.presaPor });
    }
    for (const p of feitos.inativas) out.jaInativas.push({ id: p.id, nome: p.nome, presaPor: p.presaPor });
  }

  const removidas = new Set(out.removidas.map((p) => p.id));
  out.rascunhos = sessoes
    .filter((s) => s.status === "rascunho" && (s.escolaIds || []).some((id) => removidas.has(id)))
    .map((s) => ({ id: s.id, titulo: s.titulo || s.id }));
  return out;
}

function limparAliases(v) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map((a) => textoLimpo(a, 150)).filter((a) => a.length >= 2))].slice(0, 20);
}

async function escolasSalvar(ctx, d) {
  const e = d.escola && typeof d.escola === "object" ? d.escola : d;
  const agora = agoraTs();
  if (!e.id) {
    // Criação.
    const nome = exigirTexto(e.nome, "nome", { min: 2, max: 150 });
    const todas = await escolasListar();
    const chave = chaveComparacao(nome);
    if (todas.some((x) => chaveComparacao(x.nome) === chave || (x.aliases || []).some((a) => chaveComparacao(a) === chave))) {
      throw erro("already-exists", "Já existe uma escola com este nome (ou apelido).", { campo: "nome" });
    }
    const id = novoId("esc");
    const ordem = Number.isFinite(Number(e.ordem)) && e.ordem !== null && e.ordem !== "" ? Number(e.ordem) : proximaOrdem(todas);
    const doc = {
      nome,
      aliases: limparAliases(e.aliases),
      ativo: e.ativo !== false,
      ordem,
      ficticia: e.ficticia === true,
      historicoRotulos: [],
      criadoEm: agora,
      atualizadoEm: agora,
    };
    await db().runTransaction(async (tx) => {
      tx.create(col("escolas").doc(id), doc);
      await auditar(ctx, { entidade: { tipo: "escola", id }, detalhes: { nome } }, tx);
    });
    return { id, ...doc };
  }

  if (typeof e.id !== "string" || !RE_ESCOLA.test(e.id)) throw erro("invalid-argument", "Escola inválida.", { campo: "id" });
  const ref = col("escolas").doc(e.id);

  if (d.remover === true || e.remover === true) {
    // Remoção só se nenhuma sessão segura a escola (sessaoSeguraEscola): com
    // submissão real, o id precisa continuar existindo (desative em vez de
    // remover). Escola fictícia só é segurada por sessão real já aberta.
    const pre = await ref.get();
    if (!pre.exists) throw erro("not-found", "Escola não encontrada.");
    const ficticia = pre.get("ficticia") === true;
    const usos = ficticia
      ? await col("sessoes").where("escolaIds", "array-contains", e.id).select("demo", "status", "abertaEm").get()
      : await col("sessoes").where("escolaIds", "array-contains", e.id).limit(1).get();
    if (usos.docs.some((s) => sessaoSeguraEscola(s.data(), { ficticia }))) {
      throw erro("failed-precondition", "Escola usada em sessão não pode ser removida. Desative-a.", { motivo: "em_uso" });
    }
    await db().runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (!s.exists) throw erro("not-found", "Escola não encontrada.");
      // A regra de uso acima dependeu de a escola ser (ou não) fictícia.
      if ((s.get("ficticia") === true) !== ficticia) {
        throw erro("aborted", "A escola mudou enquanto era removida. Tente de novo.", { motivo: "mudou" });
      }
      tx.delete(ref);
      await auditar(ctx, { entidade: { tipo: "escola", id: e.id }, motivo: textoLimpo(d.motivo, 500) || null, detalhes: { removida: true, ficticia } }, tx);
    });
    return { id: e.id, removida: true };
  }

  const atual = await ref.get();
  if (!atual.exists) throw erro("not-found", "Escola não encontrada.");
  const a = atual.data();
  const upd = { atualizadoEm: agora };
  let novoNome = null;
  let motivo = null;
  if ("nome" in e) {
    const nome = exigirTexto(e.nome, "nome", { min: 2, max: 150 });
    if (nome !== a.nome) {
      // Correção de rótulo oficial: exige motivo e fica no histórico; o id
      // nunca muda, então submissões continuam ligadas à mesma escola.
      motivo = exigirMotivo(d.motivo || e.motivo);
      novoNome = nome;
      upd.nome = nome;
      upd.historicoRotulos = [...(a.historicoRotulos || []), { de: a.nome, para: nome, em: agora, por: ctx.uid, motivo }].slice(-50);
    }
  }
  if ("aliases" in e) upd.aliases = limparAliases(e.aliases);
  if ("ativo" in e) upd.ativo = e.ativo === true;
  if ("ordem" in e && Number.isFinite(Number(e.ordem))) upd.ordem = Number(e.ordem);
  if ("ficticia" in e) upd.ficticia = e.ficticia === true;

  // Sessões que mostram esta escola recebem o rótulo corrigido.
  const sessoesUsando = novoNome ? await col("sessoes").where("escolaIds", "array-contains", e.id).get() : null;
  await db().runTransaction(async (tx) => {
    const refsSessoes = sessoesUsando ? sessoesUsando.docs.map((s) => s.ref) : [];
    const snaps = [];
    for (const r of refsSessoes) snaps.push(await tx.get(r));
    tx.update(ref, upd);
    for (const s of snaps) {
      if (!s.exists) continue;
      const escolas = (s.get("escolas") || []).map((x) => (x.id === e.id ? { ...x, rotulo: novoNome } : x));
      tx.update(s.ref, { escolas, atualizadoEm: agora });
    }
    await auditar(ctx, { entidade: { tipo: "escola", id: e.id }, motivo, detalhes: { campos: Object.keys(upd), sessoesAtualizadas: snaps.length } }, tx);
  });
  if (sessoesUsando) sessoesUsando.docs.forEach((s) => painel.limparCacheVisao(s.id));
  return { id: e.id, ...a, ...upd };
}

/** Prévia de importação (função pura sobre o CSV + escolas existentes). */
function previaImportacao(texto, existentes) {
  const { linhas } = lerCsv(texto);
  const chavesExistentes = new Map();
  for (const x of existentes) {
    chavesExistentes.set(chaveComparacao(x.nome), x);
    for (const al of x.aliases || []) chavesExistentes.set(chaveComparacao(al), x);
  }
  const novas = [];
  const duplicadas = [];
  const invalidas = [];
  const vistas = new Map();
  let inicio = 0;
  if (linhas.length && /^(nome|escola|nome da escola)$/i.test(normalizarEspacos(linhas[0].campos[0]))) inicio = 1;
  for (let i = inicio; i < linhas.length; i++) {
    const { numero, campos } = linhas[i];
    const nome = normalizarEspacos(campos[0]);
    const tamanho = Array.from(nome).length;
    if (tamanho < 2 || tamanho > 150 || !/\p{L}/u.test(nome)) {
      invalidas.push({ linha: numero, conteudo: nome.slice(0, 160), motivo: "Nome deve ter de 2 a 150 caracteres." });
      continue;
    }
    const chave = chaveComparacao(nome);
    if (chavesExistentes.has(chave)) {
      duplicadas.push({ linha: numero, nome, existente: chavesExistentes.get(chave).nome, motivo: "já cadastrada" });
      continue;
    }
    if (vistas.has(chave)) {
      duplicadas.push({ linha: numero, nome, existente: vistas.get(chave), motivo: "repetida no arquivo" });
      continue;
    }
    vistas.set(chave, nome);
    const aliases = campos.slice(1).map((c) => normalizarEspacos(c)).filter((c) => c.length >= 2);
    novas.push({ linha: numero, nome, aliases });
  }
  return { novas, duplicadas, invalidas, total: linhas.length - inicio };
}

function lerTextoCsv(d) {
  const t = d.csv ?? d.conteudo ?? d.texto;
  if (typeof t !== "string" || !t.trim()) throw erro("invalid-argument", "Envie o conteúdo do CSV.", { campo: "csv" });
  if (t.length > 200000) throw erro("invalid-argument", "Arquivo grande demais (máx. 200 KB).", { campo: "csv" });
  return t;
}

async function escolasImportarPrevia(ctx, d) {
  const p = previaImportacao(lerTextoCsv(d), await escolasListar());
  if (p.total > 500) throw erro("invalid-argument", "No máximo 500 linhas por importação.", { campo: "csv" });
  return p;
}

async function escolasImportarConfirmar(ctx, d) {
  // Recalcula a prévia no servidor (nunca confia na lista do cliente).
  const existentes = await escolasListar();
  const p = previaImportacao(lerTextoCsv(d), existentes);
  if (p.total > 500) throw erro("invalid-argument", "No máximo 500 linhas por importação.", { campo: "csv" });
  const ficticia = d.ficticia === true;
  let ordem = proximaOrdem(existentes) - 1;
  const agora = agoraTs();
  const criadas = [];
  const lote = db().batch();
  for (const n of p.novas) {
    const id = novoId("esc");
    ordem += 1;
    lote.create(col("escolas").doc(id), {
      nome: n.nome,
      aliases: limparAliases(n.aliases),
      ativo: true,
      ordem,
      ficticia,
      historicoRotulos: [],
      criadoEm: agora,
      atualizadoEm: agora,
    });
    criadas.push({ id, nome: n.nome });
  }
  lote.create(
    col("auditoria").doc(),
    auditoria.entrada({ ator: ctx.uid, papel: ctx.papel, acao: ctx.acao, entidade: { tipo: "escola", id: null }, detalhes: { criadas: criadas.length, duplicadas: p.duplicadas.length, invalidas: p.invalidas.length } })
  );
  await lote.commit();
  return { criadas, duplicadas: p.duplicadas, invalidas: p.invalidas };
}

// ---------------------------------------------------------------------------
// Benchmarks e ROI (versões imutáveis; ROI tem fluxo de status)
// ---------------------------------------------------------------------------

async function benchmarksListar() {
  const snap = await col("benchmarks").get();
  return snap.docs
    .map((d) => {
      const b = d.data();
      return { id: d.id, ...b, modeloOrigem: b.modeloOrigem || null };
    })
    .sort((a, b) => String(a.grupo).localeCompare(String(b.grupo)) || (b.versao || 0) - (a.versao || 0));
}

async function benchmarksCriarVersao(ctx, d) {
  const grupo = d.grupo;
  if (!["br", "eua"].includes(grupo)) throw erro("invalid-argument", "Grupo inválido (br ou eua).", { campo: "grupo" });
  const percentuais = Array.isArray(d.percentuais) ? d.percentuais.map(Number) : null;
  const v = validarPercentuais(percentuais);
  if (!v.ok) throw erro("invalid-argument", v.erro, { campo: "percentuais" });
  const rotulo = exigirTexto(d.rotulo, "rotulo", { min: 3, max: 150 });
  const doc = {
    grupo,
    rotulo,
    percentuais,
    origem: textoLimpo(d.origem, 500),
    universo: textoLimpo(d.universo, 300) || null,
    ano: Number.isInteger(Number(d.ano)) && d.ano !== null && d.ano !== "" ? Number(d.ano) : null,
    verificacao: d.verificacao === "verificado" ? "verificado" : "nao_verificado",
    nota: textoLimpo(d.nota, 500, { multilinha: true }),
    // Com que nomenclatura de níveis a série foi levantada (ex.: a de 2025).
    modeloOrigem: (typeof d.modeloOrigem === "string" && textoLimpo(d.modeloOrigem, 150)) || null,
    publicacao: d.publicacao === "publicado" ? "publicado" : "rascunho",
    criadoEm: agoraTs(),
    criadoPor: ctx.uid,
  };
  const existentes = await col("benchmarks").where("grupo", "==", grupo).get();
  doc.versao = Math.max(0, ...existentes.docs.map((x) => x.get("versao") || 0)) + 1;
  const id = `${grupo}-v${doc.versao}-${aleatorio(4)}`;
  await db().runTransaction(async (tx) => {
    tx.create(col("benchmarks").doc(id), doc);
    await auditar(ctx, { entidade: { tipo: "benchmark", id }, detalhes: { grupo, versao: doc.versao, publicacao: doc.publicacao } }, tx);
  });
  return { id, ...doc };
}

async function roiListar() {
  const snap = await col("roi").get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (b.versao || 0) - (a.versao || 0));
}

function numeroOuNulo(v, campo) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw erro("invalid-argument", `Valor numérico inválido em "${campo}".`, { campo });
  return n;
}

async function roiCriarVersao(ctx, d) {
  const rotulo = exigirTexto(d.rotulo, "rotulo", { min: 3, max: 150 });
  const niveisIn = Array.isArray(d.niveis) ? d.niveis : [];
  const niveis = [1, 2, 3, 4].map((nivel) => {
    const x = niveisIn.find((y) => y && Number(y.nivel) === nivel) || {};
    const min = numeroOuNulo(x.min, `niveis.${nivel}.min`);
    const max = numeroOuNulo(x.max, `niveis.${nivel}.max`);
    if (min !== null && max !== null && min > max) throw erro("invalid-argument", `Mínimo maior que máximo no nível ${nivel}.`, { campo: "niveis" });
    return {
      nivel,
      rotuloCalculadora: textoLimpo(x.rotuloCalculadora, 150) || null,
      unidade: textoLimpo(x.unidade, 40) || null,
      min,
      max,
      central: numeroOuNulo(x.central, `niveis.${nivel}.central`),
      periodo: textoLimpo(x.periodo, 80) || null,
      premissas: textoLimpo(x.premissas, 1000, { multilinha: true }) || null,
    };
  });
  const existentes = await col("roi").get();
  const versao = Math.max(0, ...existentes.docs.map((x) => x.get("versao") || 0)) + 1;
  const id = `roi-v${versao}-${aleatorio(4)}`;
  const doc = {
    versao,
    rotulo,
    status: "rascunho",
    fonte: textoLimpo(d.fonte, 500),
    responsavel: textoLimpo(d.responsavel, 150) || null,
    aprovadoEm: null,
    niveis,
    criadoEm: agoraTs(),
    criadoPor: ctx.uid,
  };
  await db().runTransaction(async (tx) => {
    tx.create(col("roi").doc(id), doc);
    await auditar(ctx, { entidade: { tipo: "roi", id }, detalhes: { versao } }, tx);
  });
  return { id, ...doc };
}

const RE_ROI_ID = /^[A-Za-z0-9_-]{1,80}$/;

function exigirRoiId(v, campo) {
  const id = typeof v === "string" ? v.trim() : "";
  if (!RE_ROI_ID.test(id)) throw erro("invalid-argument", "Modelo de ROI inválido.", { campo });
  return id;
}

function temNumero(linha) {
  return !!linha && ["min", "max", "central"].some((k) => typeof linha[k] === "number" && Number.isFinite(linha[k]));
}

/**
 * Muda o status de um modelo de ROI. Regras da publicação:
 * - exige confirmação explícita para publicar e para despublicar (as duas
 *   mudam o que o painel e o telão mostram);
 * - um modelo com números só é publicado se, publicado, liberaria os números
 *   (roiNumericoDisponivel); um modelo sem número nenhum (qualitativo) pode;
 * - grava quem publicou e quando; sem responsável informado, o responsável
 *   passa a ser quem publicou;
 * - no máximo um publicado: publicar um despublica o anterior (volta a
 *   "validado"), com auditoria de cada um, na mesma transação.
 */
async function roiAlterarStatus(ctx, d) {
  const status = d.status;
  if (!["rascunho", "validado", "publicado"].includes(status)) throw erro("invalid-argument", "Status inválido.", { campo: "status" });
  const id = exigirRoiId(d.id, "id");
  if (status === "publicado") exigirConfirmacao(d);
  const motivo = textoLimpo(d.motivo, 500) || null;
  const ref = col("roi").doc(id);
  // Todas as publicações leem e gravam este documento: duas publicações
  // simultâneas entram em conflito e a segunda refaz a leitura, vendo o
  // publicado pela primeira. Sem isso, a consulta "status == publicado" de
  // cada uma não enxergaria a outra e os dois modelos ficariam publicados.
  const trava = col("config").doc("geral");
  const r = await db().runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists) throw erro("not-found", "Modelo não encontrado.", { campo: "id" });
    const m = s.data();
    const mexeEmPublicado = status === "publicado" || m.status === "publicado";
    if (mexeEmPublicado && d.confirmacao !== true) {
      throw erro("failed-precondition", "Esta ação exige confirmação explícita.", { motivo: "confirmacao" });
    }
    const publicados = mexeEmPublicado ? await tx.get(col("roi").where("status", "==", "publicado")) : null;
    if (mexeEmPublicado) await tx.get(trava);

    if (status === "publicado") {
      if (!m.fonte) throw erro("failed-precondition", "Para publicar, o modelo precisa de fonte.", { motivo: "incompleto" });
      const qualitativo = !(m.niveis || []).some(temNumero);
      if (!qualitativo && !roiNumericoDisponivel({ ...m, status: "publicado" })) {
        throw erro("failed-precondition", "Para publicar um modelo com números, os quatro níveis precisam de unidade e de valor central ou mínimo e máximo.", {
          motivo: "incompleto",
        });
      }
    }

    const agora = agoraTs();
    const upd = { status, atualizadoEm: agora };
    if (status !== "rascunho" && !m.aprovadoEm) upd.aprovadoEm = agora;
    if (status === "rascunho") upd.aprovadoEm = null;
    if (status === "publicado" && m.status !== "publicado") {
      upd.publicadoEm = agora;
      upd.publicadoPor = ctx.uid;
      if (!m.responsavel) upd.responsavel = ctx.uid;
    }
    if (status !== "publicado" && m.status === "publicado") {
      upd.despublicadoEm = agora;
      upd.despublicadoPor = ctx.uid;
    }

    const despublicados = [];
    if (status === "publicado") {
      for (const outro of publicados.docs) {
        if (outro.id === id) continue;
        despublicados.push(outro.id);
        tx.update(outro.ref, { status: "validado", atualizadoEm: agora, despublicadoEm: agora, despublicadoPor: ctx.uid, substituidoPor: id });
        await auditar(ctx, { entidade: { tipo: "roi", id: outro.id }, motivo, detalhes: { de: "publicado", para: "validado", substituidoPor: id } }, tx);
      }
    }
    tx.update(ref, upd);
    if (mexeEmPublicado) {
      const restantes = publicados.docs.filter((x) => x.id !== id).map((x) => x.id);
      const atual = status === "publicado" ? id : restantes[0] || null;
      tx.set(trava, { roiPublicado: atual, roiPublicadoEm: agora, roiPublicadoPor: ctx.uid }, { merge: true });
    }
    await auditar(ctx, { entidade: { tipo: "roi", id }, motivo, detalhes: { de: m.status, para: status, despublicados } }, tx);
    return { modelo: { id, ...m, ...upd }, despublicados };
  });
  // Painel e telão leem o status do modelo a cada visão; o cache curto da
  // visão desta instância sai já.
  painel.limparCacheVisao();
  return { id, status, modelo: r.modelo, despublicados: r.despublicados };
}

async function roiPublicar(ctx, d) {
  return roiAlterarStatus(ctx, { ...d, status: "publicado" });
}

// ---------------------------------------------------------------------------
// Papéis
// ---------------------------------------------------------------------------

async function papeisListar() {
  const snap = await col("papeis").get();
  const docs = snap.docs.map((d) => ({ uid: d.id, origem: "documento", ...d.data() }));
  const parametro = require("./config")
    .adminUids()
    .map((uid) => ({ uid, papel: "admin", sessoes: ["*"], ativo: true, origem: "parametro", rotulo: "Admin de partida (CAIXA_ADMIN_UIDS)" }));
  return [...parametro, ...docs];
}

async function papeisSalvar(ctx, d) {
  const uid = typeof d.uid === "string" ? d.uid.trim() : "";
  if (!/^[A-Za-z0-9:_-]{1,128}$/.test(uid)) throw erro("invalid-argument", "UID inválido.", { campo: "uid" });
  if (require("./config").adminUids().includes(uid)) {
    throw erro("failed-precondition", "Este UID é admin pelo parâmetro de implantação e não é editável aqui.", { motivo: "parametro" });
  }
  if (!seg.PAPEIS.includes(d.papel)) throw erro("invalid-argument", "Papel inválido.", { campo: "papel" });
  const sessoes = Array.isArray(d.sessoes) ? [...new Set(d.sessoes.filter((s) => s === "*" || /^ses_[a-z0-9]{6,20}$/.test(s)))].slice(0, 50) : [];
  const ref = col("papeis").doc(uid);
  const agora = agoraTs();
  await db().runTransaction(async (tx) => {
    const s = await tx.get(ref);
    tx.set(ref, {
      papel: d.papel,
      sessoes: d.papel === "admin" ? ["*"] : sessoes,
      rotulo: textoLimpo(d.rotulo, 120),
      ativo: d.ativo !== false,
      criadoEm: s.exists ? s.get("criadoEm") : agora,
      criadoPor: s.exists ? s.get("criadoPor") : ctx.uid,
      atualizadoEm: agora,
    });
    await auditar(ctx, { entidade: { tipo: "papel", id: uid }, detalhes: { papel: d.papel, ativo: d.ativo !== false, sessoes: sessoes.length } }, tx);
  });
  return { uid, papel: d.papel, sessoes: d.papel === "admin" ? ["*"] : sessoes, ativo: d.ativo !== false };
}

// ---------------------------------------------------------------------------
// Painel e projeção
// ---------------------------------------------------------------------------

async function painelModo(ctx, d) {
  await exigirEscopo(ctx, d.sessaoId);
  if (!["anonimo", "nominal"].includes(d.modo)) throw erro("invalid-argument", "Modo inválido.", { campo: "modo" });
  exigirConfirmacao(d);
  const ref = col("sessoes").doc(String(d.sessaoId));
  await db().runTransaction(async (tx) => {
    const s = await exigirSessao(d.sessaoId, tx);
    if (d.modo === "nominal" && !(s.privacidade && s.privacidade.nominalPermitido === true)) {
      throw erro("failed-precondition", "O modo nominal não foi autorizado para esta sessão.", { motivo: "nominal_nao_permitido" });
    }
    tx.update(ref, { "privacidade.modo": d.modo, atualizadoEm: agoraTs() });
    await auditar(ctx, { entidade: { tipo: "sessao", id: s.id }, detalhes: { de: (s.privacidade || {}).modo || "anonimo", para: d.modo } }, tx);
  });
  painel.limparCacheVisao(d.sessaoId);
  return { modo: d.modo };
}

async function apresentacaoCriar(ctx, d) {
  await exigirEscopo(ctx, d.sessaoId);
  const s = await exigirSessao(d.sessaoId);
  const horas = d.horas == null ? 4 : Number(d.horas);
  if (!Number.isFinite(horas) || horas <= 0 || horas > POLITICA.apresentacaoMaxHoras) {
    throw erro("invalid-argument", `Validade entre 1 minuto e ${POLITICA.apresentacaoMaxHoras} horas.`, { campo: "horas" });
  }
  const token = cripto.novoToken();
  const id = cripto.hashToken(token);
  const agora = agoraTs();
  const expiraEm = ts(ms(agora) + Math.round(horas * 3600 * 1000));
  await db().runTransaction(async (tx) => {
    // Relida no mesmo commit: um link criado depois da marcação de exclusão
    // escaparia da cascata (que apaga os links primeiro).
    await exigirSessao(s.id, tx);
    tx.create(col("apresentacoes").doc(id), { sessaoId: s.id, expiraEm, revogado: false, criadoEm: agora, criadoPor: ctx.uid });
    await auditar(ctx, { entidade: { tipo: "apresentacao", id: id.slice(0, 12) }, detalhes: { sessaoId: s.id, horas } }, tx);
  });
  // O token vai no fragmento (#t=): navegadores não o mandam em requisições
  // nem em Referer, então não aparece em logs de servidor.
  return {
    id,
    url: `${URL_SITE}/caixa/apresentacao/?sessao=${encodeURIComponent(s.id)}#t=${token}`,
    expiraEm,
  };
}

async function apresentacaoListar(ctx, d) {
  await exigirEscopo(ctx, d.sessaoId);
  const snap = await col("apresentacoes").where("sessaoId", "==", String(d.sessaoId)).get();
  const agora = Date.now();
  return snap.docs
    .map((x) => {
      const a = x.data();
      return { id: x.id, sessaoId: a.sessaoId, expiraEm: a.expiraEm, revogado: a.revogado === true, ativo: a.revogado !== true && ms(a.expiraEm) > agora, criadoEm: a.criadoEm, criadoPor: a.criadoPor };
    })
    .sort((a, b) => (ms(b.criadoEm) || 0) - (ms(a.criadoEm) || 0));
}

async function apresentacaoRevogar(ctx, d) {
  const id = String(d.id || "");
  if (!/^[a-f0-9]{64}$/.test(id)) throw erro("invalid-argument", "Link inválido.", { campo: "id" });
  const ref = col("apresentacoes").doc(id);
  const pre = await ref.get();
  if (!pre.exists) throw erro("not-found", "Link não encontrado.");
  await exigirEscopo(ctx, pre.get("sessaoId"));
  await db().runTransaction(async (tx) => {
    tx.update(ref, { revogado: true, revogadoEm: agoraTs(), revogadoPor: ctx.uid });
    await auditar(ctx, { entidade: { tipo: "apresentacao", id: id.slice(0, 12) }, detalhes: { sessaoId: pre.get("sessaoId") } }, tx);
  });
  return { id, revogado: true };
}

// ---------------------------------------------------------------------------
// Envios (job do certificado) e suporte
// ---------------------------------------------------------------------------

async function participanteDe(sessaoId, participanteId) {
  if (!participanteId) return null;
  const s = await col("sessoes").doc(sessaoId).collection("participantes").doc(participanteId).get();
  return s.exists ? s.data() : null;
}

function decifrarSeguro(v) {
  try {
    return v ? cripto.decifrar(v) : "";
  } catch (_) {
    return "";
  }
}

async function enviosResumo(ctx, d) {
  await exigirEscopo(ctx, d.sessaoId);
  const s = await exigirSessao(d.sessaoId);
  const snap = await col("envios").where("sessaoId", "==", s.id).get();
  const contagem = {};
  for (const e of envios.ESTADOS) contagem[e] = 0;
  const itens = snap.docs.map((x) => ({ id: x.id, ...x.data() }));
  itens.forEach((e) => (contagem[e.status] = (contagem[e.status] || 0) + 1));
  itens.sort((a, b) => (ms(b.venceEm) || 0) - (ms(a.venceEm) || 0));
  const lista = itens.slice(0, 300);
  const refs = lista.filter((e) => e.participanteId).map((e) => col("sessoes").doc(s.id).collection("participantes").doc(e.participanteId));
  const partes = refs.length ? await db().getAll(...refs) : [];
  const porId = new Map(partes.filter((p) => p.exists).map((p) => [p.id, p.data()]));
  const cfg = await lerConfig();
  await auditar(ctx, { entidade: { tipo: "sessao", id: s.id }, detalhes: { leitura: "envios.resumo", itens: lista.length } });
  return {
    pausaEnvios: cfg.pausaEnvios === true,
    total: itens.length,
    contagem,
    lista: lista.map((e) => {
      const p = porId.get(e.participanteId);
      const nome = p ? decifrarSeguro(p.nome) : "";
      const email = p ? decifrarSeguro(p.email) : "";
      return {
        id: e.id,
        codigo: e.codigo,
        status: e.status,
        tentativa: e.tentativa,
        venceEm: e.venceEm,
        aceitoEm: e.aceitoEm || null,
        // Redigido também na saída: envios antigos podem ter o texto cru do SMTP.
        erro: e.erro ? util.redigirEmails(e.erro, 300) : null,
        mailDocId: e.mailDocId || null,
        reenvioManual: e.reenvioManual === true,
        primeiroNome: util.primeiroNome(nome) || null,
        emailMascarado: email ? cripto.mascararEmail(email) : null,
      };
    }),
  };
}

async function carregarEnvioComEscopo(ctx, envioId) {
  if (typeof envioId !== "string" || !/^sub_[a-z0-9]{6,20}$/.test(envioId)) throw erro("invalid-argument", "Envio inválido.", { campo: "envioId" });
  const ref = col("envios").doc(envioId);
  const pre = await ref.get();
  if (!pre.exists) throw erro("not-found", "Envio não encontrado.");
  await exigirEscopo(ctx, pre.get("sessaoId"));
  return ref;
}

async function enviosCancelar(ctx, d) {
  const motivo = exigirMotivo(d.motivo);
  const ref = await carregarEnvioComEscopo(ctx, d.envioId || d.id);
  const agora = agoraTs();
  await db().runTransaction(async (tx) => {
    const s = await tx.get(ref);
    // Apagado depois da leitura de carregarEnvioComEscopo (exclusão da sessão).
    if (!s.exists) throw erro("not-found", "Envio não encontrado.");
    const e = s.data();
    // Só antes de "sending": depois disso o e-mail já pode ter saído.
    if (!envios.PENDENTES.includes(e.status)) {
      throw erro("failed-precondition", `Não é possível cancelar um envio em "${e.status}".`, { motivo: "status", status: e.status });
    }
    tx.update(ref, {
      status: "cancelled",
      filaVence: FieldValue().delete(),
      filaConferir: FieldValue().delete(),
      leaseAte: null,
      leaseId: null,
      canceladoMotivo: motivo,
      historico: envios.comHistorico(e.historico, { em: agora, de: e.status, para: "cancelled", nota: "cancelado manualmente" }),
    });
    await auditar(ctx, { entidade: { tipo: "envio", id: s.id }, motivo, detalhes: { de: e.status } }, tx);
  });
  return { id: ref.id, status: "cancelled" };
}

async function enviosReenviar(ctx, d) {
  exigirConfirmacao(d);
  const motivo = exigirMotivo(d.motivo);
  const ref = await carregarEnvioComEscopo(ctx, d.envioId || d.id);
  const agora = agoraTs();
  const r = await db().runTransaction(async (tx) => {
    let incerto = null;
    const s = await tx.get(ref);
    // Apagado depois da leitura de carregarEnvioComEscopo (exclusão da sessão).
    if (!s.exists) throw erro("not-found", "Envio não encontrado.");
    const e = s.data();
    if (!envios.REENVIAVEIS.includes(e.status)) {
      throw erro("failed-precondition", `Reenvio não permitido em "${e.status}".`, { motivo: "status", status: e.status });
    }
    // Status incerto: reconcilia com o provedor ANTES de repetir (PRD RF-08).
    // Se a extensão confirmou depois do prazo, é aceito — não reenvia às cegas;
    // se ainda está em andamento, espera.
    if (e.status === "unknown_delivery" && e.mailDocId) {
      const m = await tx.get(col("mail").doc(e.mailDocId));
      const del = m.exists ? m.get("delivery") || null : null;
      const estado = del && del.state;
      if (estado === "SUCCESS") {
        tx.update(ref, {
          status: "accepted",
          messageId: (del.info && del.info.messageId) || null,
          aceitoEm: agora,
          erro: null,
          filaLimpeza: ts(ms(agora) + POLITICA.limparMailAposDias * 24 * 3600 * 1000),
          historico: envios.comHistorico(e.historico, { em: agora, de: e.status, para: "accepted", nota: "reconciliado: provedor confirmou" }),
        });
        await auditar(ctx, { entidade: { tipo: "envio", id: s.id }, motivo, detalhes: { de: e.status, para: "accepted", reconciliado: true } }, tx);
        return { reconciliado: true };
      }
      if (estado === "PENDING" || estado === "PROCESSING" || estado === "RETRY") {
        // A extensão marca PROCESSING com lease de 60 s e só grava o
        // resultado no fim. Lease vencido há minutos (ou PENDING parado há
        // mais de meia hora) = tentativa abandonada: ninguém vai concluí-la,
        // e o e-mail pode ou não ter saído. Esperar não resolve; reenviar
        // pode duplicar, então exige uma segunda confirmação explícita.
        // Mesma regra da exclusão de sessão (envios.mailAbandonado); aqui
        // sem a reserva do criadoEm, como sempre foi.
        if (!envios.mailAbandonado(del, ms(agora))) {
          throw erro("failed-precondition", "A entrega anterior ainda está em andamento no provedor. Confira mais tarde.", { motivo: "em_andamento", estado });
        }
        if (d.aceitarPossivelDuplicidade !== true) {
          throw erro(
            "failed-precondition",
            "O provedor abandonou a tentativa anterior sem informar o resultado: o e-mail pode ou não ter saído. Confirme o reenvio sabendo que pode chegar em duplicidade.",
            { motivo: "incerto", estado }
          );
        }
        incerto = { estadoProvedor: estado, abandonado: true };
      }
    }
    const tentativa = (e.tentativa || 1) + 1;
    // Nova tentativa distinguível: outro número, outro doc de `mail`
    // (caixa_<sub>_t<n>) e marca de reenvio manual. Abre novo ciclo de
    // retentativas automáticas.
    tx.update(ref, {
      status: "scheduled",
      tentativa,
      cicloInicio: tentativa,
      reenvioManual: true,
      venceEm: agora,
      filaVence: agora,
      filaConferir: FieldValue().delete(),
      // filaLimpeza fica: os docs de `mail` das tentativas anteriores (nome,
      // e-mail e PDF) continuam com prazo; a manutenção preserva o doc da
      // tentativa em curso e reagenda.
      leaseAte: null,
      leaseId: null,
      erro: null,
      historico: envios.comHistorico(e.historico, {
        em: agora,
        de: e.status,
        para: "scheduled",
        nota: incerto
          ? `reenvio manual (tentativa ${tentativa}) com entrega anterior incerta: pode duplicar`
          : `reenvio manual (tentativa ${tentativa})`,
      }),
    });
    await auditar(ctx, { entidade: { tipo: "envio", id: s.id }, motivo, detalhes: { de: e.status, tentativa, ...(incerto ? { incerto: true, ...incerto } : {}) } }, tx);
    return { tentativa };
  });
  if (r.reconciliado) return { id: ref.id, status: "accepted", reconciliado: true };
  return { id: ref.id, status: "scheduled", tentativa: r.tentativa };
}

async function enviosPausa(ctx, d) {
  const v = [d.pausa, d.pausar, d.pausaEnvios, d.ativo].find((x) => typeof x === "boolean");
  if (typeof v !== "boolean") throw erro("invalid-argument", "Informe pausa: true ou false.", { campo: "pausa" });
  await db().runTransaction(async (tx) => {
    tx.set(col("config").doc("geral"), { pausaEnvios: v, atualizadoEm: agoraTs(), atualizadoPor: ctx.uid }, { merge: true });
    await auditar(ctx, { entidade: { tipo: "config", id: "geral" }, motivo: textoLimpo(d.motivo, 500) || null, detalhes: { pausaEnvios: v } }, tx);
  });
  return { pausaEnvios: v };
}

async function enviosTeste(ctx, d) {
  const s = await exigirSessao(d.sessaoId);
  if (!cripto.validarNome(d.nome)) throw erro("invalid-argument", "Nome inválido.", { campo: "nome" });
  if (!cripto.validarEmail(d.email)) throw erro("invalid-argument", "E-mail inválido.", { campo: "email" });
  const nome = normalizarEspacos(d.nome);
  const email = cripto.limparEmail(d.email);
  const codigo = codigoCertificado();
  if (s.demo !== true && (s.certificado || {}).marcaAprovada === true && !marcaCaixaDisponivel()) {
    throw erro(
      "failed-precondition",
      "O uso das marcas está aprovado, mas o arquivo oficial da marca Caixa não está no deploy (functions/assets/marca/caixa-oficial.png). Instale o arquivo, refaça o deploy das funções e repita o teste.",
      { motivo: "marca_ausente" }
    );
  }
  let prep;
  try {
    prep = await envios.prepararMensagem({ sessao: s, nome, email, codigo });
  } catch (e) {
    logger.error("Falha ao gerar o PDF de teste", { sessaoId: s.id, erro: e.message });
    throw erro("unavailable", "Não foi possível gerar o PDF de teste.");
  }
  const id = `caixa_teste_${s.id}_${aleatorio(8)}`;
  const agora = agoraTs();
  const doc = envios.montarDocMail({
    email,
    sessao: s,
    envio: { codigo, sessaoId: s.id, submissaoId: null, id: null },
    mensagem: prep.mensagem,
    pdfBase64: prep.pdfBase64,
    nomeArquivo: prep.nomeArquivo,
    agora,
  });
  doc.origem = "caixa_teste";
  doc.envioId = null;
  await db().runTransaction(async (tx) => {
    // Relida no mesmo commit: o PDF leva segundos, e um e-mail de teste (com
    // nome e endereço) criado depois da marcação de exclusão ficaria órfão.
    const atual = await exigirSessao(s.id, tx);
    // A mesma releitura confere o conteúdo testado. Um salvar em outra aba
    // enquanto o PDF era gerado zera um teste que ainda não existia (A04), e
    // gravar testeEnviadoEm agora daria o item "Certificado configurado e
    // testado" como cumprido para um conteúdo que ninguém testou: o worker o
    // enviaria. Com a A15 desligada em demonstração (09/12/2026), isso pode
    // ocorrer com a sessão aberta e o envio ligado; no rascunho já podia.
    if (testeVencidoPor(atual, camposTestadosDe(s))) {
      throw erro(
        "aborted",
        "A configuração do certificado ou do e-mail mudou durante o envio de teste, que não foi registrado nem enviado. Recarregue e refaça o envio de teste.",
        { motivo: "teste_desatualizado" }
      );
    }
    tx.create(col("mail").doc(id), doc);
    tx.update(col("sessoes").doc(s.id), { "certificado.testeEnviadoEm": agora, atualizadoEm: agora });
    await auditar(ctx, { entidade: { tipo: "sessao", id: s.id }, detalhes: { mailDocId: id, destino: cripto.mascararEmail(email), kb: Math.round(prep.tamanho / 1024) } }, tx);
  });
  return { mailDocId: id, tamanhoKb: Math.round(prep.tamanho / 1024) };
}

async function enviosStatusMail(ctx, d) {
  const id = String(d.mailDocId || "");
  if (!/^caixa_[A-Za-z0-9_]{4,120}$/.test(id)) throw erro("invalid-argument", "Documento inválido.", { campo: "mailDocId" });
  const s = await col("mail").doc(id).get();
  if (!s.exists) return { existe: false, state: null };
  const del = s.get("delivery") || null;
  return {
    existe: true,
    state: del ? del.state || null : null,
    erro: del && del.error ? util.redigirEmails(del.error, 300) : null,
    tentativas: del ? del.attempts || 0 : 0,
    inicio: del ? del.startTime || null : null,
    fim: del ? del.endTime || null : null,
    messageId: del && del.info ? del.info.messageId || null : null,
  };
}

async function suporteBuscar(ctx, d) {
  await exigirEscopo(ctx, d.sessaoId);
  const s = await exigirSessao(d.sessaoId);
  if (!cripto.validarEmail(d.email)) throw erro("invalid-argument", "E-mail inválido.", { campo: "email" });
  const hmac = cripto.hmacEmail(d.email);
  const p = await participanteDe(s.id, hmac);
  await auditar(ctx, { entidade: { tipo: "sessao", id: s.id }, detalhes: { leitura: "suporte.buscar", alvo: cripto.mascararEmail(d.email), encontrado: !!p } });
  if (!p) return { encontrado: false };
  const [sub, env] = await Promise.all([
    p.submissaoId ? col("sessoes").doc(s.id).collection("submissoes").doc(p.submissaoId).get() : null,
    p.submissaoId ? col("envios").doc(p.submissaoId).get() : null,
  ]);
  return {
    encontrado: true,
    nomeMascarado: cripto.mascararNome(decifrarSeguro(p.nome)),
    emailMascarado: cripto.mascararEmail(decifrarSeguro(p.email)),
    submissao: sub && sub.exists ? { id: sub.id, enviadoEm: sub.get("enviadoEm"), valida: sub.get("valida") === true } : null,
    envio: env && env.exists ? { id: env.id, status: env.get("status"), tentativa: env.get("tentativa"), codigo: env.get("codigo") } : null,
  };
}

async function suporteCorrigirContato(ctx, d) {
  await exigirEscopo(ctx, d.sessaoId);
  const s = await exigirSessao(d.sessaoId);
  const motivo = exigirMotivo(d.motivo);
  if (!cripto.validarEmail(d.email)) throw erro("invalid-argument", "E-mail atual inválido.", { campo: "email" });
  const novoNome = d.novoNome == null || d.novoNome === "" ? null : d.novoNome;
  const novoEmail = d.novoEmail == null || d.novoEmail === "" ? null : d.novoEmail;
  if (!novoNome && !novoEmail) throw erro("invalid-argument", "Informe o novo nome e/ou o novo e-mail.");
  if (novoNome && !cripto.validarNome(novoNome)) throw erro("invalid-argument", "Novo nome inválido.", { campo: "novoNome" });
  if (novoEmail && !cripto.validarEmail(novoEmail)) throw erro("invalid-argument", "Novo e-mail inválido.", { campo: "novoEmail" });

  const sessaoRef = col("sessoes").doc(s.id);
  const hAntigo = cripto.hmacEmail(d.email);
  const hNovo = novoEmail ? cripto.hmacEmail(novoEmail) : hAntigo;
  const agora = agoraTs();
  await db().runTransaction(async (tx) => {
    // Relida no mesmo commit: a troca de e-mail recria o participante, que
    // ficaria órfão se a cascata da exclusão já tivesse passado por eles.
    await exigirSessao(s.id, tx);
    const antigoRef = sessaoRef.collection("participantes").doc(hAntigo);
    const a = await tx.get(antigoRef);
    if (!a.exists) throw erro("not-found", "Participante não encontrado nesta sessão.");
    const p = a.data();
    const novoRef = sessaoRef.collection("participantes").doc(hNovo);
    const trocaEmail = hNovo !== hAntigo;
    if (trocaEmail) {
      const n = await tx.get(novoRef);
      if (n.exists) throw erro("already-exists", "O novo e-mail já tem participação nesta sessão.");
    }
    const subRef = p.submissaoId ? sessaoRef.collection("submissoes").doc(p.submissaoId) : null;
    const envRef = p.submissaoId ? col("envios").doc(p.submissaoId) : null;
    const [subSnap, envSnap] = await Promise.all([subRef ? tx.get(subRef) : null, envRef ? tx.get(envRef) : null]);

    const dados = {
      ...p,
      nome: novoNome ? cripto.cifrar(normalizarEspacos(novoNome)) : p.nome,
      email: novoEmail ? cripto.cifrar(cripto.limparEmail(novoEmail)) : p.email,
      corrigidoEm: agora,
    };
    if (trocaEmail) {
      // O id do doc É a chave de unicidade: troca de e-mail recria o doc
      // na mesma transação, sem janela em que os dois existam ou nenhum.
      tx.create(novoRef, dados);
      tx.delete(antigoRef);
      if (subSnap && subSnap.exists) tx.update(subRef, { participanteId: hNovo });
      if (envSnap && envSnap.exists) tx.update(envRef, { participanteId: hNovo });
    } else {
      tx.update(antigoRef, { nome: dados.nome, corrigidoEm: agora });
    }
    await auditar(
      ctx,
      {
        entidade: { tipo: "participante", id: hNovo.slice(0, 12) },
        motivo,
        detalhes: {
          sessaoId: s.id,
          nomeAlterado: !!novoNome,
          emailAlterado: trocaEmail,
          de: cripto.mascararEmail(d.email),
          para: novoEmail ? cripto.mascararEmail(novoEmail) : null,
        },
      },
      tx
    );
  });
  return { corrigido: true };
}

/**
 * Escritas da invalidação de UMA submissão, dentro de uma transação que já
 * leu a submissão e o envio (no Firestore, leituras antes das escritas).
 * Usada por submissoes.invalidar e submissoes.invalidarJanela.
 * → true se cancelou um envio que ainda não tinha saído.
 */
function invalidarNaTransacao(tx, { subRef, envRef, env, motivo, agora, uid, extra }) {
  tx.update(subRef, {
    valida: false,
    motivoInvalidacao: motivo,
    invalidadaEm: agora,
    invalidadaPor: uid,
    // Hora de commit: o painel percebe e recalcula o agregado.
    atualizadoEm: FieldValue().serverTimestamp(),
    ...(extra || {}),
  });
  if (!env || !env.exists || !envios.PENDENTES.includes(env.get("status"))) return false;
  tx.update(envRef, {
    status: "cancelled",
    filaVence: FieldValue().delete(),
    filaConferir: FieldValue().delete(),
    leaseAte: null,
    leaseId: null,
    canceladoMotivo: "submissão invalidada",
    historico: envios.comHistorico(env.get("historico"), { em: agora, de: env.get("status"), para: "cancelled", nota: "submissão invalidada" }),
  });
  return true;
}

async function submissoesInvalidar(ctx, d) {
  const motivo = exigirMotivo(d.motivo);
  const s = await exigirSessao(d.sessaoId);
  if (typeof d.submissaoId !== "string" || !/^sub_[a-z0-9]{6,20}$/.test(d.submissaoId)) {
    throw erro("invalid-argument", "Submissão inválida.", { campo: "submissaoId" });
  }
  const subRef = col("sessoes").doc(s.id).collection("submissoes").doc(d.submissaoId);
  const envRef = col("envios").doc(d.submissaoId);
  const agora = agoraTs();
  let cancelado = false;
  await db().runTransaction(async (tx) => {
    const [sub, env] = await Promise.all([tx.get(subRef), tx.get(envRef)]);
    if (!sub.exists) throw erro("not-found", "Submissão não encontrada.");
    if (sub.get("valida") !== true) throw erro("failed-precondition", "Submissão já invalidada.", { motivo: "invalida" });
    cancelado = invalidarNaTransacao(tx, { subRef, envRef, env, motivo, agora, uid: ctx.uid });
    await auditar(ctx, { entidade: { tipo: "submissao", id: d.submissaoId }, motivo, detalhes: { sessaoId: s.id, envioCancelado: cancelado } }, tx);
  });
  painel.limparCacheVisao(s.id);
  return { submissaoId: d.submissaoId, valida: false, envioCancelado: cancelado };
}

// Instante com fuso explícito: "2026-12-08T14:30" sem fuso seria lido no
// fuso da instância (UTC), três horas fora do horário de Brasília.
const RE_INSTANTE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

function exigirInstante(v, campo) {
  const s = typeof v === "string" ? v.trim() : "";
  const t = RE_INSTANTE.test(s) ? Date.parse(s) : NaN;
  if (!Number.isFinite(t)) {
    throw erro("invalid-argument", `Campo "${campo}" inválido: use data e hora ISO 8601 com fuso (ex.: 2026-12-08T14:30:00-03:00).`, { campo });
  }
  return t;
}

// Submissões por transação: cada uma pode gerar duas escritas (submissão e
// envio), mais a auditoria da parte.
const PARTE_INVALIDAR_JANELA = 200;

/**
 * submissoes.invalidarJanela — mitigação de lote falso (bot, QR vazado) sem
 * App Check: invalida as submissões válidas enviadas entre `de` e `ate`
 * (inclusive), opcionalmente de uma escola só. `simular: true` só conta
 * (total e por escola; a ação é só do admin, que já vê o mapa das escolas).
 * Sem simular: exige confirmação e motivo, invalida no máximo
 * POLITICA.invalidarJanelaMax por chamada (as mais antigas primeiro; `haMais`
 * avisa que sobrou), cancela os envios que ainda não saíram, audita cada
 * parte com a contagem e recalcula o agregado.
 */
async function submissoesInvalidarJanela(ctx, d) {
  const simular = d.simular === true;
  const s = await exigirSessao(d.sessaoId);
  const deMs = exigirInstante(d.de, "de");
  const ateMs = exigirInstante(d.ate, "ate");
  if (ateMs <= deMs) throw erro("invalid-argument", "O fim da janela precisa ser depois do início.", { campo: "ate" });
  if (ateMs - deMs > POLITICA.invalidarJanelaMaxHoras * 3600 * 1000) {
    throw erro("invalid-argument", `A janela pode ter no máximo ${POLITICA.invalidarJanelaMaxHoras} horas.`, { campo: "ate" });
  }
  const escolas = s.escolas || [];
  const escolaId = d.escolaId == null || d.escolaId === "" ? null : String(d.escolaId);
  if (escolaId && !escolas.some((e) => e.id === escolaId)) {
    throw erro("invalid-argument", "Escola fora desta sessão.", { campo: "escolaId" });
  }
  let motivo = null;
  if (!simular) {
    exigirConfirmacao(d);
    motivo = exigirMotivo(d.motivo);
  }

  // Desigualdade num campo só (índice automático); validade e escola são
  // filtradas aqui para não exigir índice composto.
  const snap = await col("sessoes")
    .doc(s.id)
    .collection("submissoes")
    .where("enviadoEm", ">=", ts(deMs))
    .where("enviadoEm", "<=", ts(ateMs))
    .orderBy("enviadoEm")
    .select("enviadoEm", "escolaId", "valida")
    .get();
  const naJanela = snap.docs.filter((x) => !escolaId || x.get("escolaId") === escolaId);
  const validas = naJanela.filter((x) => x.get("valida") === true);
  const janela = { de: new Date(deMs).toISOString(), ate: new Date(ateMs).toISOString() };

  if (simular) {
    const porId = new Map(escolas.map((e) => [e.id, e]));
    const contagem = new Map();
    validas.forEach((x) => contagem.set(x.get("escolaId"), (contagem.get(x.get("escolaId")) || 0) + 1));
    const porEscola = [...contagem.entries()]
      .map(([id, n]) => ({ escolaId: id, rotulo: (porId.get(id) && porId.get(id).rotulo) || id, codigo: (porId.get(id) && porId.get(id).codigo) || null, n }))
      .sort((a, b) => outrasPorUltimo({ id: a.escolaId }, { id: b.escolaId }) || String(a.rotulo).localeCompare(String(b.rotulo), "pt-BR", { numeric: true, sensitivity: "base" }));
    await auditar(ctx, { entidade: { tipo: "sessao", id: s.id }, detalhes: { leitura: "submissoes.invalidarJanela", simulacao: true, janela, escolaId, total: validas.length } });
    return {
      simulacao: true,
      janela,
      escolaId,
      total: validas.length,
      jaInvalidadas: naJanela.length - validas.length,
      maxPorChamada: POLITICA.invalidarJanelaMax,
      haMais: validas.length > POLITICA.invalidarJanelaMax,
      porEscola,
    };
  }

  const alvo = validas.slice(0, POLITICA.invalidarJanelaMax);
  const agora = agoraTs();
  let invalidadas = 0;
  let enviosCancelados = 0;
  for (let i = 0; i < alvo.length; i += PARTE_INVALIDAR_JANELA) {
    const parte = alvo.slice(i, i + PARTE_INVALIDAR_JANELA);
    const r = await db().runTransaction(async (tx) => {
      const envRefs = parte.map((x) => col("envios").doc(x.id));
      const subs = await Promise.all(parte.map((x) => tx.get(x.ref)));
      const envs = await Promise.all(envRefs.map((ref) => tx.get(ref)));
      let n = 0;
      let c = 0;
      subs.forEach((sub, j) => {
        // Invalidada por outra pessoa entre a consulta e a transação: pula.
        if (!sub.exists || sub.get("valida") !== true) return;
        n++;
        if (invalidarNaTransacao(tx, { subRef: parte[j].ref, envRef: envRefs[j], env: envs[j], motivo, agora, uid: ctx.uid, extra: { invalidadaEmLote: true } })) c++;
      });
      if (n) {
        await auditar(
          ctx,
          { entidade: { tipo: "sessao", id: s.id }, motivo, detalhes: { janela, escolaId, invalidadas: n, enviosCancelados: c, parte: i / PARTE_INVALIDAR_JANELA + 1 } },
          tx
        );
      }
      return { n, c };
    });
    invalidadas += r.n;
    enviosCancelados += r.c;
  }
  if (!invalidadas) {
    await auditar(ctx, { entidade: { tipo: "sessao", id: s.id }, motivo, detalhes: { janela, escolaId, invalidadas: 0, enviosCancelados: 0 } });
  }
  painel.limparCacheVisao(s.id);
  if (invalidadas) {
    // O painel já recalcularia no próximo pedido (atualizadoEm mudou); aqui
    // o telão não espera por isso. Falha não desfaz a invalidação.
    try {
      await painel.recalcularAgregado(s.id);
    } catch (e) {
      logger.warn("Falha ao recalcular o agregado após invalidação em lote", { sessaoId: s.id, erro: e.message });
    }
  }
  const restantes = Math.max(0, validas.length - alvo.length);
  return { simulacao: false, janela, escolaId, invalidadas, enviosCancelados, restantes, haMais: restantes > 0 };
}

async function titularesExcluir(ctx, d) {
  const motivo = exigirMotivo(d.motivo);
  const s = await exigirSessao(d.sessaoId);
  if (!cripto.validarEmail(d.email)) throw erro("invalid-argument", "E-mail inválido.", { campo: "email" });
  const excluirRespostas = d.excluirRespostas === true;
  const hmac = cripto.hmacEmail(d.email);
  const sessaoRef = col("sessoes").doc(s.id);
  const partRef = sessaoRef.collection("participantes").doc(hmac);
  const agora = agoraTs();

  const r = await db().runTransaction(async (tx) => {
    const p = await tx.get(partRef);
    if (!p.exists) return { encontrado: false };
    const subId = p.get("submissaoId");
    const subRef = subId ? sessaoRef.collection("submissoes").doc(subId) : null;
    const envRef = subId ? col("envios").doc(subId) : null;
    const sSnap = await tx.get(sessaoRef);
    const [sub, env] = await Promise.all([subRef ? tx.get(subRef) : null, envRef ? tx.get(envRef) : null]);

    tx.delete(partRef);
    if (sub && sub.exists) {
      if (excluirRespostas) {
        tx.delete(subRef);
        // Apagar não deixa data para o painel perceber: incrementa a geração.
        tx.update(sessaoRef, { agregadoGeracao: (sSnap.get("agregadoGeracao") || 0) + 1 });
      } else {
        // A resposta fica sem vínculo com a pessoa (sem nome nem e-mail):
        // some a chave que ligava a ela. Não é "anônima": sem número mínimo
        // por escola, numa escola com uma só resposta o agregado da escola
        // continua sendo o dessa pessoa.
        tx.update(subRef, { participanteId: null });
      }
    }
    if (env && env.exists) {
      const e = env.data();
      // O texto de erro do SMTP pode repetir o endereço: sai redigido.
      const upd = { participanteId: null, erro: e.erro ? util.redigirEmails(e.erro, 300) : null };
      if (envios.PENDENTES.includes(e.status)) {
        Object.assign(upd, {
          status: "cancelled",
          filaVence: FieldValue().delete(),
          filaConferir: FieldValue().delete(),
          leaseAte: null,
          leaseId: null,
          canceladoMotivo: "exclusão a pedido do titular",
          historico: envios.comHistorico(e.historico, { em: agora, de: e.status, para: "cancelled", nota: "titular excluído" }),
        });
      }
      tx.update(envRef, upd);
    }
    await auditar(ctx, { entidade: { tipo: "sessao", id: s.id }, motivo, detalhes: { titular: cripto.mascararEmail(d.email), excluirRespostas } }, tx);
    return { encontrado: true, subId };
  });
  if (!r.encontrado) return { encontrado: false };

  // O doc de `mail` tem nome, e-mail e o PDF: sai junto.
  let mailsApagados = 0;
  if (r.subId) {
    const mails = await col("mail").where("envioId", "==", r.subId).get();
    const lote = db().batch();
    mails.docs.forEach((m) => {
      if (m.id.startsWith("caixa_")) {
        lote.delete(m.ref);
        mailsApagados++;
      }
    });
    if (mailsApagados) await lote.commit();
  }
  painel.limparCacheVisao(s.id);
  return { encontrado: true, excluido: true, respostasExcluidas: excluirRespostas, mailsApagados };
}

// ---------------------------------------------------------------------------
// Exportação, histórico e auditoria
// ---------------------------------------------------------------------------

async function exportarCsv(ctx, d) {
  const s = await exigirSessao(d.sessaoId);
  const { exportarAgregado, nomeArquivoCsv } = require("./motor/csv");
  // Exportação nunca leva "em andamento" (dado operacional, não resultado).
  const visao = await painel.construirVisao(s, { papel: "admin", incluirAndamento: false });
  const conteudo = exportarAgregado(visao, s);
  await auditar(ctx, { entidade: { tipo: "sessao", id: s.id }, detalhes: { exportacao: "csv", modo: visao.sessao && visao.sessao.modo } });
  return { nomeArquivo: nomeArquivoCsv(s, new Date()), conteudo };
}

// Relatório consolidado em PDF (PRD RF-07): o mesmo recorte do CSV (VISAO
// do admin, sem "em andamento"), impresso pelo Chrome da função
// caixaRelatorio. Sai de sessão que chegou a abrir: aberta (resultados
// parciais), encerrada ou arquivada. O modo vem do pedido, não do painel:
// nominal só com nominalPermitido.
//
// Com `escolaId`, sai o relatório de UMA escola (pedido de 17/12/2026): a
// escola ao lado da média das demais escolas juntas, sem nenhuma outra
// escola por nome, código ou resultado próprio (motor/visao.js,
// montarVisaoEscola; relatorio/escola.js). Mesmas regras de estado e modo;
// escola sem resposta válida não tem relatório.
const ESTADOS_RELATORIO = ["aberta", "encerrada", "arquivada"];
// O PDF volta em base64 na resposta da callable, que no Cloud Run tem teto
// de 32 MiB (HTTP/1). 22 MiB de PDF dão ~29,3 MiB em base64. Com as 15
// escolas oficiais o PDF fica perto de 1,5 MiB; o teto só pega sessões com
// centenas de escolas.
const LIMITE_PDF_BYTES = 22 * 1024 * 1024;

// Pedaço de nome de arquivo: sem acento, minúsculo, só letras, números e hífen.
function trechoArquivo(texto, max = 60) {
  return String(texto || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
}

// escola (relatório de uma escola): no nominal, o nome dela; no anônimo, só
// o código, para o nome do arquivo não desfazer o modo.
function nomeArquivoPdf(sessao, agora, modo, escola = null) {
  const base = String((sessao && (sessao.slug || sessao.id)) || "sessao")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "sessao";
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(agora)
      .map((x) => [x.type, x.value])
  );
  const parcial = sessao && sessao.status === "aberta" ? "-parcial" : "";
  const daEscola = escola ? `-escola-${trechoArquivo(modo === "nominal" ? escola.rotulo : escola.chave, 40) || "sem-nome"}` : "";
  return `caixa-relatorio-${base}${parcial}${daEscola}-${modo}-${p.year}${p.month}${p.day}-${p.hour}${p.minute}.pdf`;
}

async function exportarPdf(ctx, d) {
  // O Chrome precisa da memória da função própria; o caixaAdmin recusa antes
  // (ver admin()), isto é a segunda tranca.
  if (ctx.funcao !== "relatorio") throw erro("failed-precondition", "O relatório em PDF sai pela função caixaRelatorio.", { motivo: "funcao" });
  const s = await exigirSessao(d.sessaoId);
  if (!ESTADOS_RELATORIO.includes(s.status) || !s.abertaEm) {
    throw erro("failed-precondition", "O relatório sai de sessão aberta (resultados parciais), encerrada ou arquivada depois de encerrada.", { motivo: "status" });
  }
  if (d.modo !== "nominal" && d.modo !== "anonimo") throw erro("invalid-argument", "Escolha o modo do relatório: nominal ou anônimo.", { campo: "modo" });
  const nominalPermitido = !!(s.privacidade && s.privacidade.nominalPermitido === true);
  if (d.modo === "nominal" && !nominalPermitido) {
    throw erro("failed-precondition", "Esta sessão não permite o modo nominal (configuração de privacidade).", { motivo: "nominal" });
  }
  const escolaId = d.escolaId == null || d.escolaId === "" ? null : d.escolaId;
  if (escolaId !== null && (typeof escolaId !== "string" || !(s.escolas || []).some((e) => e && e.id === escolaId))) {
    throw erro("invalid-argument", "Escola fora desta sessão.", { campo: "escolaId" });
  }
  // Exportação nunca leva "em andamento" (dado operacional, não resultado).
  const visao = escolaId
    ? await painel.construirVisaoEscola(s, { modo: d.modo, escolaId })
    : await painel.construirVisao(s, { papel: "admin", incluirAndamento: false, modo: d.modo });
  if (escolaId && !visao) {
    throw erro("failed-precondition", "Esta escola não tem respostas válidas nesta sessão, então não há relatório dela.", { motivo: "sem_respostas" });
  }
  if (!visao.sessao || visao.sessao.modo !== d.modo) throw erro("internal", MSG.interno);
  // "dados até": o encerramento da coleta; aberta, a hora da geração.
  const encerrada = s.status !== "aberta" && ms(s.encerradaEm);
  const retratoEm = encerrada ? new Date(encerrada).toISOString() : null;
  const logoCaixa = (s.certificado || {}).marcaAprovada === true;
  const r = await require("./relatorio/pdf").gerarPdf(visao, { logoCaixa, retratoEm });
  // Antes da auditoria: uma exportação que não chega ao admin não é registrada como feita.
  if (r.pdf.length > LIMITE_PDF_BYTES) {
    logger.warn("Relatório PDF acima do teto da resposta", { sessaoId: s.id, bytes: r.pdf.length, paginas: r.paginas });
    throw erro("resource-exhausted", `O relatório ficou grande demais para baixar de uma vez (${r.paginas} páginas). Fale com a equipe técnica.`, { motivo: "tamanho" });
  }
  await auditar(ctx, {
    entidade: { tipo: "sessao", id: s.id },
    detalhes: {
      exportacao: escolaId ? "pdf-escola" : "pdf",
      ...(escolaId ? { escolaId, comparacao: visao.comparacao } : {}),
      modo: visao.sessao.modo,
      status: s.status,
      revisao: visao.revisao,
      paginas: r.paginas,
      versaoRelatorio: r.versao,
      ...(r.avisos.length ? { avisosLayout: r.avisos.slice(0, 10) } : {}),
    },
  });
  if (r.avisos.length) logger.warn("Relatório PDF com avisos de layout", { sessaoId: s.id, avisos: r.avisos, ajustes: r.ajustes });
  return {
    nomeArquivo: nomeArquivoPdf(s, new Date(), visao.sessao.modo, escolaId ? visao.escola : null),
    pdfBase64: r.pdf.toString("base64"),
    paginas: r.paginas,
    avisos: r.avisos,
    parcial: s.status === "aberta",
    // A tela confere: pediu o da escola e veio outro (servidor antigo, que
    // não conhece escolaId) não é baixado.
    relatorio: escolaId ? "escola" : "consolidado",
  };
}

async function resumosHistorico(ids) {
  const { resumirSessao } = require("./motor/historico");
  let docs;
  if (Array.isArray(ids) && ids.length) {
    docs = await db().getAll(...ids.slice(0, 30).map((i) => col("sessoes").doc(String(i))));
  } else {
    docs = (await col("sessoes").get()).docs;
  }
  const out = [];
  for (const d of docs) {
    if (!d.exists) continue;
    const s = { id: d.id, ...d.data() };
    // Em exclusão a sessão já saiu do histórico (e recalcular o agregado
    // dela no meio da cascata não faria sentido).
    if (s.status === "rascunho" || s.status === "excluindo") continue;
    const agregado = await painel.obterAgregado(s);
    out.push(resumirSessao({ sessao: s, agregado }));
  }
  return out;
}

async function historicoListar() {
  return resumosHistorico(null);
}

async function historicoComparar(ctx, d) {
  const { compararSessoes } = require("./motor/historico");
  const ids = Array.isArray(d.sessoes) ? d.sessoes : Array.isArray(d.sessaoIds) ? d.sessaoIds : null;
  if (!ids || ids.length < 2) throw erro("invalid-argument", "Escolha ao menos duas sessões.", { campo: "sessoes" });
  const escolaId = d.escolaId ? String(d.escolaId) : null;
  return compararSessoes(await resumosHistorico(ids), escolaId);
}

async function auditoriaListar(ctx, d) {
  return auditoria.listar({ limite: d.limite || d.n || 100 });
}

// ---------------------------------------------------------------------------
// Despacho
// ---------------------------------------------------------------------------

const ACOES = {
  eu: async (ctx) => ({ uid: ctx.uid, papel: ctx.papel, sessoes: ctx.info ? ctx.info.sessoes : [] }),
  "sementes.garantir": async (ctx) => {
    const r = await garantirSementes({ escolas: true });
    await auditar(ctx, {
      entidade: { tipo: "sementes", id: null },
      detalhes: {
        benchmarks: r.benchmarks,
        benchmarksAtualizados: r.benchmarksAtualizados,
        ...(r.benchmarksIgnorados.length ? { benchmarksIgnorados: r.benchmarksIgnorados } : {}),
        roi: r.roi,
        escolas: r.escolas,
      },
    });
    return r;
  },
  "config.obter": async () => lerConfig(),
  "config.salvar": configSalvar,
  "sessoes.listar": sessoesListar,
  "sessoes.obter": sessoesObter,
  "sessoes.criar": sessoesCriar,
  "sessoes.salvar": sessoesSalvar,
  "sessoes.checklist": sessoesChecklist,
  "sessoes.transicionar": sessoesTransicionar,
  "sessoes.duplicar": sessoesDuplicar,
  "sessoes.testeDestinatarios": sessoesTesteDestinatarios,
  "sessoes.atualizarRoi": sessoesAtualizarRoi,
  "sessoes.excluir": sessoesExcluir,
  "escolas.listar": async () => {
    await garantirEscolasOficiais();
    return escolasListar();
  },
  "escolas.salvar": escolasSalvar,
  "escolas.importarPrevia": escolasImportarPrevia,
  "escolas.importarConfirmar": escolasImportarConfirmar,
  "escolas.retirarFicticias": escolasRetirarFicticias,
  "benchmarks.listar": benchmarksListar,
  "benchmarks.criarVersao": benchmarksCriarVersao,
  "roi.listar": roiListar,
  "roi.criarVersao": roiCriarVersao,
  "roi.alterarStatus": roiAlterarStatus,
  "roi.publicar": roiPublicar,
  "papeis.listar": papeisListar,
  "papeis.salvar": papeisSalvar,
  "painel.modo": painelModo,
  "apresentacao.criar": apresentacaoCriar,
  "apresentacao.listar": apresentacaoListar,
  "apresentacao.revogar": apresentacaoRevogar,
  "envios.resumo": enviosResumo,
  "envios.cancelar": enviosCancelar,
  "envios.reenviar": enviosReenviar,
  "envios.pausa": enviosPausa,
  "envios.teste": enviosTeste,
  "envios.statusMail": enviosStatusMail,
  "suporte.buscar": suporteBuscar,
  "suporte.corrigirContato": suporteCorrigirContato,
  "submissoes.invalidar": submissoesInvalidar,
  "submissoes.invalidarJanela": submissoesInvalidarJanela,
  "titulares.excluir": titularesExcluir,
  "exportar.csv": exportarCsv,
  "exportar.pdf": exportarPdf,
  "historico.listar": historicoListar,
  "historico.comparar": historicoComparar,
  "auditoria.listar": auditoriaListar,
};

// Ações que só a função caixaRelatorio atende (Chrome, 2 GiB, uma por vez);
// ela, por sua vez, só atende estas.
const ACOES_RELATORIO = new Set(["exportar.pdf"]);

/**
 * opcoes.funcao: "admin" (caixaAdmin, padrão) ou "relatorio" (caixaRelatorio).
 */
async function admin(request, { funcao = "admin" } = {}) {
  if (!request.auth || !request.auth.uid) throw erro("unauthenticated", MSG.naoAutenticado);
  const { acao, dados } = request.data || {};
  if (!seg.acaoExiste(acao) || !ACOES[acao]) throw erro("invalid-argument", "Ação desconhecida.", { campo: "acao" });
  if (ACOES_RELATORIO.has(acao) !== (funcao === "relatorio")) {
    throw erro("invalid-argument", funcao === "relatorio" ? "Esta função só gera o relatório em PDF." : "O relatório em PDF sai pela função caixaRelatorio.", { campo: "acao" });
  }
  const uid = request.auth.uid;
  const info = await seg.papelDe(uid);
  const ctx = { uid, info, papel: info ? info.papel : null, acao, funcao };
  if (!seg.permitido(acao, ctx.papel)) throw await negar(ctx, null, { motivo: "papel" });
  const d = dados && typeof dados === "object" && !Array.isArray(dados) ? dados : {};
  try {
    return serializar(await ACOES[acao](ctx, d));
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    logger.error("Erro em caixaAdmin", { acao, erro: e.message, stack: e.stack });
    throw erro("internal", MSG.interno);
  }
}

module.exports = {
  admin,
  ACOES,
  sessaoSeguraEscola,
  garantirSementes,
  garantirEscolasOficiais,
  versoesAtuais,
  calcularChecklist,
  pendenciasCertificado,
  pendenciasEnvioCertificado,
  previaImportacao,
  montarAtualizacaoSessao,
  extrairCampos,
  LIMITES_CERTIFICADO,
  ACOES_RELATORIO,
  LIMITE_PDF_BYTES,
};
