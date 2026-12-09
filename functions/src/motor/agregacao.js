"use strict";

// Agregação por escola e CAIXA (PRD §7.2).
//
// O "bloco" é a menor unidade somável: guarda só somas e contagens (nunca
// respostas individuais), então pode ser gravado no snapshot
// caixa_agregados, combinado entre escolas sem reler submissões e
// reprocessado do zero a partir das válidas. Médias sempre saem de
// soma/contagem inteiras — nunca de média de médias — para que a
// classificação nas fronteiras (1,5 · 2,5 · 3,5) seja exata.

const { CODIGOS } = require("../conteudo/questionario");
const { nivelDaMedia } = require("./pontuacao");
const { maioresRestos, percentuaisExatos } = require("./percentuais");

function blocoVazio(codigos = CODIGOS) {
  return {
    n: 0,
    soma: 0,
    // Soma dos quadrados dos totais individuais (inteiros): permite o desvio
    // padrão das médias individuais sem guardar cada pessoa.
    somaQuadTotais: 0,
    somaQ: Object.fromEntries(codigos.map((c) => [c, 0])),
    niveis: [0, 0, 0, 0],
    niveisQ: Object.fromEntries(codigos.map((c) => [c, [0, 0, 0, 0]])),
  };
}

function inteiroNaoNegativo(v) {
  return Number.isInteger(v) && v >= 0 ? v : 0;
}

// Dados lidos do Firestore podem vir incompletos (snapshot antigo, campo
// novo). Normalizar evita NaN no painel; o que falta vira zero e
// somaQuadTotais ausente vira null (sem desvio padrão, em vez de errado).
function normalizarBloco(b, codigos = CODIGOS) {
  const out = blocoVazio(codigos);
  if (!b || typeof b !== "object") return out;
  out.n = inteiroNaoNegativo(b.n);
  out.soma = inteiroNaoNegativo(b.soma);
  out.somaQuadTotais = Number.isInteger(b.somaQuadTotais) && b.somaQuadTotais >= 0 ? b.somaQuadTotais : null;
  if (out.n === 0) out.somaQuadTotais = 0;
  for (const c of codigos) {
    out.somaQ[c] = inteiroNaoNegativo(b.somaQ && b.somaQ[c]);
    const nq = b.niveisQ && Array.isArray(b.niveisQ[c]) ? b.niveisQ[c] : [];
    out.niveisQ[c] = [0, 1, 2, 3].map((i) => inteiroNaoNegativo(nq[i]));
  }
  const nv = Array.isArray(b.niveis) ? b.niveis : [];
  out.niveis = [0, 1, 2, 3].map((i) => inteiroNaoNegativo(nv[i]));
  return out;
}

// Submissão completa = as dez perguntas com pontos inteiros de 1 a 4.
// Dados incompletos nunca entram nos resultados (PRD §7.1).
function lerSubmissao(s, codigos) {
  if (!s || s.valida !== true) return null;
  if (typeof s.escolaId !== "string" || s.escolaId === "") return null;
  if (!s.respostas || typeof s.respostas !== "object") return null;
  const pontos = {};
  let total = 0;
  for (const c of codigos) {
    const r = s.respostas[c];
    const p = r && r.pontos;
    if (!Number.isInteger(p) || p < 1 || p > 4) return null;
    pontos[c] = p;
    total += p;
  }
  // O nível individual foi gravado no envio com a versão congelada de
  // pontuação; respeitá-lo evita "recálculo silencioso" se um dia houver
  // outra versão. Só derivamos quando o campo não é um nível válido.
  const nivel =
    Number.isInteger(s.nivel) && s.nivel >= 1 && s.nivel <= 4
      ? s.nivel
      : nivelDaMedia(total / codigos.length);
  return { escolaId: s.escolaId, pontos, total, nivel };
}

function somarNoBloco(bloco, sub, codigos) {
  bloco.n += 1;
  bloco.soma += sub.total;
  if (bloco.somaQuadTotais !== null) bloco.somaQuadTotais += sub.total * sub.total;
  bloco.niveis[sub.nivel - 1] += 1;
  for (const c of codigos) {
    bloco.somaQ[c] += sub.pontos[c];
    bloco.niveisQ[c][sub.pontos[c] - 1] += 1;
  }
}

// submissoes: [{ escolaId, respostas:{Qxx:{pontos}}, nivel, valida }]
function agregar(submissoes, codigos = CODIGOS) {
  const porEscola = {};
  for (const s of submissoes || []) {
    const sub = lerSubmissao(s, codigos);
    if (!sub) continue;
    if (!Object.prototype.hasOwnProperty.call(porEscola, sub.escolaId)) {
      porEscola[sub.escolaId] = blocoVazio(codigos);
    }
    somarNoBloco(porEscola[sub.escolaId], sub, codigos);
  }
  return { porEscola };
}

function combinar(blocos, codigos = CODIGOS) {
  const out = blocoVazio(codigos);
  for (const bruto of blocos || []) {
    const b = normalizarBloco(bruto, codigos);
    out.n += b.n;
    out.soma += b.soma;
    out.somaQuadTotais =
      out.somaQuadTotais === null || b.somaQuadTotais === null ? null : out.somaQuadTotais + b.somaQuadTotais;
    for (let i = 0; i < 4; i++) out.niveis[i] += b.niveis[i];
    for (const c of codigos) {
      out.somaQ[c] += b.somaQ[c];
      for (let i = 0; i < 4; i++) out.niveisQ[c][i] += b.niveisQ[c][i];
    }
  }
  return out;
}

// Estatísticas de um bloco. n=0 → null: "sem respostas" nunca vira zero.
function estatisticas(blocoBruto, codigos = CODIGOS) {
  const b = normalizarBloco(blocoBruto, codigos);
  if (b.n === 0) return null;
  const n = b.n;
  const media = b.soma / (codigos.length * n);
  const mediasQ = {};
  const niveisQ = {};
  for (const c of codigos) {
    mediasQ[c] = b.somaQ[c] / n;
    niveisQ[c] = nivelDaMedia(mediasQ[c]);
  }
  const valores = codigos.map((c) => mediasQ[c]);
  const amplitudeQ = Math.max(...valores) - Math.min(...valores);

  // Desvio padrão POPULACIONAL das médias individuais: descreve a dispersão
  // de quem respondeu, sem pretensão de inferir para uma população (não há
  // amostragem representativa). Var(m) = Var(total)/k², k = nº de perguntas.
  let desvioPadrao = null;
  if (b.somaQuadTotais !== null) {
    const mediaTotal = b.soma / n;
    const varTotal = Math.max(0, b.somaQuadTotais / n - mediaTotal * mediaTotal);
    desvioPadrao = Math.sqrt(varTotal) / codigos.length;
  }

  return {
    n,
    media,
    nivel: nivelDaMedia(media),
    mediasQ,
    niveisQ,
    distribuicao: {
      contagens: b.niveis.slice(),
      percentuais: maioresRestos(b.niveis),
      exatos: percentuaisExatos(b.niveis),
    },
    amplitudeQ,
    desvioPadrao,
  };
}

// Média das escolas com peso igual. Existe só para ser exibida SEPARADA e
// rotulada; a média CAIXA oficial é a ponderada (combinar + estatisticas).
function mediaIgualitaria(listaDeMedias) {
  const vals = (listaDeMedias || []).filter((v) => typeof v === "number" && Number.isFinite(v));
  if (vals.length === 0) return null;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

module.exports = {
  blocoVazio,
  normalizarBloco,
  agregar,
  estatisticas,
  combinar,
  mediaIgualitaria,
};
