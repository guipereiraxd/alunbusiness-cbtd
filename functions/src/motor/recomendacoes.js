"use strict";

// Algoritmo de recomendação (PRD §9.1) — determinístico e explicável.
//
// Por que não há IA aqui: o PRD exige que a mesma entrada produza sempre a
// mesma saída, com justificativa legível ("por que agora") e práticas
// rastreáveis a uma versão congelada do catálogo. Recomendações são
// hipóteses a validar com a escola, não prova de que uma prática não existe.

const { obter, QUESTIONARIO_ATUAL } = require("../conteudo/questionario");
const {
  PRATICAS_ATUAL,
  obterPraticas,
  obterAcoes,
  HORIZONTE,
  SALVAGUARDA,
  SALVAGUARDA_IA,
} = require("../conteudo/praticas");
const { REGRA_LEGADA, exigirRegra, nivelDaMedia, mediaExibicao, pesoDe } = require("./pontuacao");

// A rec-v1 (até três dimensões de menor média abaixo do nível 4) não tem
// régua própria: o nível de cada dimensão e o limite "abaixo do nível 4" vêm
// da regra de pontuação congelada na sessão (3,5 na pont-v1; 3,75 na
// pont-v2). Abaixo do limite a dimensão é candidata a prioridade; do limite
// para cima, só entra como consolidação. Quem exibe o limite lê
// VISAO.escala.corteRecomendacao; aqui não há constante com ele.
const RECOMENDACAO_ATUAL = "rec-v1";

const MAX_PRIORIDADES = 3;
const MAX_CONSOLIDACAO = 2;
const MAX_PRATICAS_POR_DIMENSAO = 2;

// Dimensões cujas recomendações levam uma salvaguarda específica além da
// geral. A Q09 trata de IA: qualquer piloto indicado ali envolve
// ferramentas que podem receber dados sensíveis.
const SALVAGUARDAS_EXTRAS = Object.freeze({ Q09: Object.freeze([SALVAGUARDA_IA]) });

function salvaguardasDa(dimensao) {
  const extras = Object.prototype.hasOwnProperty.call(SALVAGUARDAS_EXTRAS, dimensao) ? SALVAGUARDAS_EXTRAS[dimensao] : [];
  return [SALVAGUARDA, ...extras];
}

function numero(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function formatarDecimal(v, casas) {
  return v.toFixed(casas).replace(".", ",");
}

// P antes de C no empate; depois id crescente. Comparação de string simples
// (não localeCompare) porque os ids têm largura fixa e o resultado precisa
// ser idêntico em qualquer runtime.
function rankOrigem(p) {
  if (p.id.startsWith("P")) return 0;
  if (p.id.startsWith("C")) return 1;
  return 2;
}
function ordemPratica(a, b) {
  return rankOrigem(a) - rankOrigem(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

// Escolhe até 2 práticas da dimensão. Nunca acima do alvo (que já é o
// próximo nível), nunca repetida entre dimensões. Se não houver prática do
// nível-alvo, recua para o nível imediatamente inferior; se ainda faltar,
// usa a complementar mais próxima do alvo — nos dois recuos a prioridade é
// marcada como consolidação, como pede o PRD.
function escolherPraticas(catalogo, dimensao, alvo, usadas) {
  const daDimensao = catalogo.filter(
    (p) => p.dimensao === dimensao && !usadas.has(p.id) && Number.isInteger(p.nivelAlvo) && p.nivelAlvo <= alvo
  );

  const exatas = daDimensao.filter((p) => p.nivelAlvo === alvo).sort(ordemPratica);
  if (exatas.length) return { praticas: exatas.slice(0, MAX_PRATICAS_POR_DIMENSAO), recuo: false };

  const inferiores = daDimensao.filter((p) => p.nivelAlvo === alvo - 1).sort(ordemPratica);
  if (inferiores.length) return { praticas: inferiores.slice(0, MAX_PRATICAS_POR_DIMENSAO), recuo: true };

  const complementares = daDimensao
    .filter((p) => p.origem === "complementar" || p.id.startsWith("C"))
    .sort((a, b) => b.nivelAlvo - a.nivelAlvo || ordemPratica(a, b));
  return { praticas: complementares.slice(0, MAX_PRATICAS_POR_DIMENSAO), recuo: complementares.length > 0 };
}

function fraseEvidencia(media, n, regra) {
  // mediaExibicao: o texto não pode dizer "Média 2,50 … nível 2".
  const m = `Média ${formatarDecimal(mediaExibicao(media, regra), 2)}`;
  if (!Number.isInteger(n) || n < 0) return m;
  return `${m} em ${n} ${n === 1 ? "resposta" : "respostas"}`;
}

function porQueAgora({ media, nivelDimensao, alvo }, n, { consolidacaoGeral, recuo, regra }) {
  const base = fraseEvidencia(media, n, regra);
  if (consolidacaoGeral || nivelDimensao >= 4) {
    return `${base}: a dimensão já está no nível 4; o foco é consolidar e renovar capacidades.`;
  }
  const passo = `${base}: a dimensão está no nível ${nivelDimensao} e o passo seguinte é o nível ${alvo}.`;
  return recuo ? `${passo.slice(0, -1)}; as práticas indicadas consolidam a base do nível atual.` : passo;
}

/**
 * recomendar({ mediasQ, n, praticasVersao, regra, media?, nivel?, questionarioVersao?, catalogo? })
 *  - mediasQ: { Q01: média não arredondada, … } (só dimensões numéricas contam)
 *  - n: respostas que sustentam as médias (entra no "por que agora")
 *  - regra: regra de pontuação da sessão (pontuacao.regraDaSessao). Dela
 *    saem o nível de cada dimensão, o limite do nível 4 e o arredondamento
 *    do texto. Sem regra vale a pont-v1 (só nos testes de referência).
 *  - media: média geral exata; se ausente, é a média das dimensões com os
 *    pesos da regra (sujeita a arredondamento binário — passe a exata
 *    sempre que tiver)
 *  - nivel: nível do escopo já calculado na agregação (estatisticas). É
 *    devolvido como veio, sem recálculo; só na falta dele o nível sai da
 *    média geral pela regra.
 *  - catalogo: substitui o catálogo da versão (usado em testes de recuo)
 */
function recomendar({ mediasQ, n, praticasVersao, media, nivel, questionarioVersao, catalogo, regra = REGRA_LEGADA } = {}) {
  exigirRegra(regra);
  const corteN4 = regra.cortes[2];
  const versaoPraticas = praticasVersao || PRATICAS_ATUAL;
  const lista = Array.isArray(catalogo) ? catalogo : obterPraticas(versaoPraticas);
  if (!lista) throw new Error(`Versão de práticas desconhecida: ${versaoPraticas}`);
  // Ações e indicadores da mesma versão do catálogo; um catálogo avulso
  // (`catalogo`) com versão sem tabela própria usa a da versão atual.
  const acoes = obterAcoes(versaoPraticas) || obterAcoes(PRATICAS_ATUAL);

  const q = obter(questionarioVersao) || obter(QUESTIONARIO_ATUAL);
  const titulos = Object.fromEntries(q.perguntas.map((p) => [p.codigo, p.titulo]));
  const medias = mediasQ && typeof mediasQ === "object" ? mediasQ : {};

  const avaliadas = q.perguntas
    .map((p) => p.codigo)
    .filter((c) => Object.prototype.hasOwnProperty.call(medias, c) && numero(medias[c]))
    .map((c) => {
      const nivelDimensao = nivelDaMedia(medias[c], regra);
      return { codigo: c, media: medias[c], nivelDimensao, alvo: Math.min(4, nivelDimensao + 1) };
    })
    .sort((a, b) => a.media - b.media || (a.codigo < b.codigo ? -1 : a.codigo > b.codigo ? 1 : 0));

  const abaixo = avaliadas.filter((d) => d.media < corteN4);
  const consolidacaoGeral = abaixo.length === 0;
  const escolhidas = consolidacaoGeral
    ? avaliadas.slice(0, MAX_CONSOLIDACAO)
    : abaixo.slice(0, MAX_PRIORIDADES);

  const usadas = new Set();
  const prioridades = escolhidas.map((d) => {
    const { praticas, recuo } = escolherPraticas(lista, d.codigo, d.alvo, usadas);
    for (const p of praticas) usadas.add(p.id);
    const modelo = acoes.porAlvo[`${d.codigo}:${d.alvo}`] || acoes.geral[d.codigo] || { acao: null, indicador: null };
    return {
      dimensao: d.codigo,
      titulo: titulos[d.codigo] || d.codigo,
      media: d.media,
      nivelDimensao: d.nivelDimensao,
      alvo: d.alvo,
      consolidacao: consolidacaoGeral || recuo,
      praticas: praticas.map((p) => ({
        id: p.id,
        categoria: p.categoria,
        texto: p.texto,
        nivelAlvo: p.nivelAlvo,
      })),
      acao: modelo.acao,
      indicador: modelo.indicador,
      horizonteDias: HORIZONTE[d.alvo] ?? null,
      porQueAgora: porQueAgora(d, n, { consolidacaoGeral, recuo, regra }),
      salvaguardas: salvaguardasDa(d.codigo),
    };
  });

  // Média de reserva: com os pesos da regra (na pont-v1 todos valem 1 e a
  // conta é a média simples de sempre).
  let mediaGeral = numero(media) ? media : null;
  if (mediaGeral === null && avaliadas.length) {
    mediaGeral =
      avaliadas.reduce((s, d) => s + pesoDe(regra, d.codigo) * d.media, 0) /
      avaliadas.reduce((s, d) => s + pesoDe(regra, d.codigo), 0);
  }
  const nivelEscopo = Number.isInteger(nivel) && nivel >= 1 && nivel <= 4 ? nivel : nivelDaMedia(mediaGeral, regra);

  return {
    nivel: nivelEscopo,
    media: mediaGeral,
    n: Number.isInteger(n) ? n : null,
    prioridades,
    salvaguarda: SALVAGUARDA,
    versoes: { praticas: versaoPraticas, recomendacao: RECOMENDACAO_ATUAL },
  };
}

// As constantes saem também para o relatório em PDF, que descreve a regra em
// texto (relatorio/gerador.js, notaAlgoritmo) sem repetir os números.
module.exports = { RECOMENDACAO_ATUAL, recomendar, formatarDecimal, salvaguardasDa, MAX_PRIORIDADES, MAX_CONSOLIDACAO, MAX_PRATICAS_POR_DIMENSAO };
