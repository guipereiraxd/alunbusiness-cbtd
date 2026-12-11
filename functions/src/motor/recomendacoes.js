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
const { nivelDaMedia, mediaExibicao } = require("./pontuacao");

const RECOMENDACAO_ATUAL = "rec-v1";

// Abaixo deste valor a dimensão ainda não chegou ao nível 4 e é candidata a
// prioridade; acima, só entra como consolidação.
const CORTE_N4 = 3.5;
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

function fraseEvidencia(media, n) {
  // mediaExibicao: o texto não pode dizer "Média 2,50 … nível 2".
  const m = `Média ${formatarDecimal(mediaExibicao(media), 2)}`;
  if (!Number.isInteger(n) || n < 0) return m;
  return `${m} em ${n} ${n === 1 ? "resposta" : "respostas"}`;
}

function porQueAgora({ media, nivelDimensao, alvo }, n, { consolidacaoGeral, recuo }) {
  const base = fraseEvidencia(media, n);
  if (consolidacaoGeral || nivelDimensao >= 4) {
    return `${base}: a dimensão já está no nível 4; o foco é consolidar e renovar capacidades.`;
  }
  const passo = `${base}: a dimensão está no nível ${nivelDimensao} e o passo seguinte é o nível ${alvo}.`;
  return recuo ? `${passo.slice(0, -1)}; as práticas indicadas consolidam a base do nível atual.` : passo;
}

/**
 * recomendar({ mediasQ, n, praticasVersao, media?, questionarioVersao?, catalogo? })
 *  - mediasQ: { Q01: média não arredondada, … } (só dimensões numéricas contam)
 *  - n: respostas que sustentam as médias (entra no "por que agora")
 *  - media: média geral exata; se ausente, é a média simples das dimensões
 *    (equivalente quando todas pesam 1, mas sujeita a arredondamento binário
 *    — passe a exata sempre que tiver)
 *  - catalogo: substitui o catálogo da versão (usado em testes de recuo)
 */
function recomendar({ mediasQ, n, praticasVersao, media, questionarioVersao, catalogo } = {}) {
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
      const nivelDimensao = nivelDaMedia(medias[c]);
      return { codigo: c, media: medias[c], nivelDimensao, alvo: Math.min(4, nivelDimensao + 1) };
    })
    .sort((a, b) => a.media - b.media || (a.codigo < b.codigo ? -1 : a.codigo > b.codigo ? 1 : 0));

  const abaixo = avaliadas.filter((d) => d.media < CORTE_N4);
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
      porQueAgora: porQueAgora(d, n, { consolidacaoGeral, recuo }),
      salvaguardas: salvaguardasDa(d.codigo),
    };
  });

  let mediaGeral = numero(media) ? media : null;
  if (mediaGeral === null && avaliadas.length) {
    mediaGeral = avaliadas.reduce((s, d) => s + d.media, 0) / avaliadas.length;
  }

  return {
    nivel: nivelDaMedia(mediaGeral),
    media: mediaGeral,
    n: Number.isInteger(n) ? n : null,
    prioridades,
    salvaguarda: SALVAGUARDA,
    versoes: { praticas: versaoPraticas, recomendacao: RECOMENDACAO_ATUAL },
  };
}

// As constantes saem também para o relatório em PDF, que descreve a regra em
// texto (relatorio/gerador.js, notaAlgoritmo) sem repetir os números.
module.exports = { RECOMENDACAO_ATUAL, recomendar, formatarDecimal, salvaguardasDa, CORTE_N4, MAX_PRIORIDADES, MAX_CONSOLIDACAO, MAX_PRATICAS_POR_DIMENSAO };
