"use strict";

// Agregação por escola e Caixa (PRD §7.2).
//
// O "bloco" é a menor unidade somável: guarda só somas e contagens (nunca
// respostas individuais), então pode ser gravado no snapshot
// caixa_agregados, combinado entre escolas sem reler submissões e
// reprocessado do zero a partir das válidas. Médias sempre saem de
// soma/contagem inteiras — nunca de média de médias — para que a
// classificação nas fronteiras (os cortes da regra) seja exata.
//
// Toda função recebe a REGRA de pontuação da sessão dona do agregado
// (pontuacao.regraDaSessao), logo depois do dado e antes da lista de
// códigos. Sem regra vale a pont-v1 (REGRA_LEGADA em pontuacao.js), só para
// os testes de referência: nenhum módulo de functions/src chama sem ela.
// - pont-v1: bloco, médias e desvio exatamente como sempre foram.
// - regra com pesos (pont-v2): a média do grupo é a média COM PESOS, tirada
//   das somas por pergunta (somaQ) numa divisão só, e o bloco ganha
//   somaQuadTotaisPesos para o desvio padrão.

const { CODIGOS } = require("../conteudo/questionario");
const { REGRA_LEGADA, exigirRegra, nivelDaMedia, somaDosPesos, somaComPesos } = require("./pontuacao");
const { maioresRestos, percentuaisExatos } = require("./percentuais");

function blocoVazio(regra = REGRA_LEGADA, codigos = CODIGOS) {
  exigirRegra(regra);
  const bloco = {
    n: 0,
    // Soma simples dos pontos de todas as respostas (sem pesos).
    soma: 0,
    // Soma dos quadrados dos totais individuais (inteiros): permite o desvio
    // padrão das médias individuais sem guardar cada pessoa.
    somaQuadTotais: 0,
    somaQ: Object.fromEntries(codigos.map((c) => [c, 0])),
    niveis: [0, 0, 0, 0],
    niveisQ: Object.fromEntries(codigos.map((c) => [c, [0, 0, 0, 0]])),
  };
  // Só em regra com pesos: soma dos quadrados dos totais individuais COM
  // PESOS (inteiros), para o desvio padrão das médias individuais com pesos.
  // O bloco de uma sessão pont-v1 fica com o formato de sempre.
  if (regra.comPesos) bloco.somaQuadTotaisPesos = 0;
  return bloco;
}

function inteiroNaoNegativo(v) {
  return Number.isInteger(v) && v >= 0 ? v : 0;
}

// Dados lidos do Firestore podem vir incompletos (snapshot antigo, campo
// novo). Normalizar evita NaN no painel; o que falta vira zero e
// somaQuadTotais ausente vira null (sem desvio padrão, em vez de errado). O
// mesmo vale para somaQuadTotaisPesos numa sessão com pesos: um bloco
// gravado sem o campo dá a média certa (ela sai de somaQ) e desvio null,
// nunca zero nem um número calculado com o quadrado errado.
function normalizarBloco(b, regra = REGRA_LEGADA, codigos = CODIGOS) {
  const out = blocoVazio(regra, codigos);
  if (!b || typeof b !== "object") return out;
  out.n = inteiroNaoNegativo(b.n);
  out.soma = inteiroNaoNegativo(b.soma);
  out.somaQuadTotais = Number.isInteger(b.somaQuadTotais) && b.somaQuadTotais >= 0 ? b.somaQuadTotais : null;
  if (out.n === 0) out.somaQuadTotais = 0;
  if (regra.comPesos) {
    out.somaQuadTotaisPesos = Number.isInteger(b.somaQuadTotaisPesos) && b.somaQuadTotaisPesos >= 0 ? b.somaQuadTotaisPesos : null;
    if (out.n === 0) out.somaQuadTotaisPesos = 0;
  }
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
function lerSubmissao(s, regra, codigos) {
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
  // Total com pesos sempre refeito das respostas (como o total simples),
  // nunca lido do campo gravado. Na pont-v1 é o próprio total.
  const totalPesos = somaComPesos(pontos, regra, codigos);
  // O nível individual foi gravado no envio com a regra congelada na
  // sessão; respeitá-lo evita "recálculo silencioso". Só derivamos quando o
  // campo não é um nível válido, e então pela regra da sessão.
  const nivel =
    Number.isInteger(s.nivel) && s.nivel >= 1 && s.nivel <= 4
      ? s.nivel
      : nivelDaMedia(totalPesos / somaDosPesos(regra, codigos), regra);
  return { escolaId: s.escolaId, pontos, total, totalPesos, nivel };
}

function somarNoBloco(bloco, sub, codigos) {
  bloco.n += 1;
  bloco.soma += sub.total;
  if (bloco.somaQuadTotais !== null) bloco.somaQuadTotais += sub.total * sub.total;
  // Só existe em bloco de regra com pesos (blocoVazio).
  if (Number.isInteger(bloco.somaQuadTotaisPesos)) bloco.somaQuadTotaisPesos += sub.totalPesos * sub.totalPesos;
  bloco.niveis[sub.nivel - 1] += 1;
  for (const c of codigos) {
    bloco.somaQ[c] += sub.pontos[c];
    bloco.niveisQ[c][sub.pontos[c] - 1] += 1;
  }
}

// submissoes: [{ escolaId, respostas:{Qxx:{pontos}}, nivel, valida }]
// regra: a da sessão dona das submissões (pontuacao.regraDaSessao).
function agregar(submissoes, regra = REGRA_LEGADA, codigos = CODIGOS) {
  exigirRegra(regra);
  const porEscola = {};
  for (const s of submissoes || []) {
    const sub = lerSubmissao(s, regra, codigos);
    if (!sub) continue;
    if (!Object.prototype.hasOwnProperty.call(porEscola, sub.escolaId)) {
      porEscola[sub.escolaId] = blocoVazio(regra, codigos);
    }
    somarNoBloco(porEscola[sub.escolaId], sub, codigos);
  }
  return { porEscola };
}

function combinar(blocos, regra = REGRA_LEGADA, codigos = CODIGOS) {
  const out = blocoVazio(regra, codigos);
  for (const bruto of blocos || []) {
    const b = normalizarBloco(bruto, regra, codigos);
    out.n += b.n;
    out.soma += b.soma;
    out.somaQuadTotais =
      out.somaQuadTotais === null || b.somaQuadTotais === null ? null : out.somaQuadTotais + b.somaQuadTotais;
    if (regra.comPesos) {
      out.somaQuadTotaisPesos =
        out.somaQuadTotaisPesos === null || b.somaQuadTotaisPesos === null ? null : out.somaQuadTotaisPesos + b.somaQuadTotaisPesos;
    }
    for (let i = 0; i < 4; i++) out.niveis[i] += b.niveis[i];
    for (const c of codigos) {
      out.somaQ[c] += b.somaQ[c];
      for (let i = 0; i < 4; i++) out.niveisQ[c][i] += b.niveisQ[c][i];
    }
  }
  return out;
}

// Estatísticas de um bloco pela regra da sessão. n=0 → null: "sem
// respostas" nunca vira zero.
function estatisticas(blocoBruto, regra = REGRA_LEGADA, codigos = CODIGOS) {
  const b = normalizarBloco(blocoBruto, regra, codigos);
  if (b.n === 0) return null;
  const n = b.n;
  const comPesos = regra.comPesos;
  // Com pesos: Σ peso × soma da pergunta, inteiro, dividido uma vez só por
  // (soma dos pesos × n). Sai de somaQ, que todo bloco tem, e não de um
  // campo novo: um bloco gravado por código anterior dá a média certa.
  // Sem pesos (pont-v1): a conta de sempre, soma ÷ (perguntas × n).
  const somaPesos = somaDosPesos(regra, codigos);
  const somaDoGrupo = comPesos ? somaComPesos(b.somaQ, regra, codigos) : b.soma;
  const media = comPesos ? somaDoGrupo / (somaPesos * n) : b.soma / (codigos.length * n);
  const mediasQ = {};
  const niveisQ = {};
  for (const c of codigos) {
    mediasQ[c] = b.somaQ[c] / n;
    // A mesma régua do nível geral vale para o nível de cada dimensão.
    niveisQ[c] = nivelDaMedia(mediasQ[c], regra);
  }
  const valores = codigos.map((c) => mediasQ[c]);
  const amplitudeQ = Math.max(...valores) - Math.min(...valores);

  // Desvio padrão POPULACIONAL das médias individuais: descreve a dispersão
  // de quem respondeu, sem pretensão de inferir para uma população (não há
  // amostragem representativa). Var(m) = Var(total)/k², k = nº de perguntas.
  // Com pesos, a média individual é (total com pesos) ÷ (soma dos pesos):
  // Var(m) = Var(total com pesos)/(soma dos pesos)², e a conta precisa da
  // soma dos quadrados dos totais COM PESOS. Sem ela (bloco gravado sem o
  // campo) o desvio fica null.
  let desvioPadrao = null;
  if (comPesos) {
    if (b.somaQuadTotaisPesos !== null) {
      const mediaTotal = somaDoGrupo / n;
      const varTotal = Math.max(0, b.somaQuadTotaisPesos / n - mediaTotal * mediaTotal);
      desvioPadrao = Math.sqrt(varTotal) / somaPesos;
    }
  } else if (b.somaQuadTotais !== null) {
    const mediaTotal = b.soma / n;
    const varTotal = Math.max(0, b.somaQuadTotais / n - mediaTotal * mediaTotal);
    desvioPadrao = Math.sqrt(varTotal) / codigos.length;
  }

  return {
    n,
    media,
    nivel: nivelDaMedia(media, regra),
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

// Média das escolas com peso igual por escola. Existe só para ser exibida
// SEPARADA e rotulada; a média Caixa oficial é a ponderada pelo número de
// respondentes (combinar + estatisticas). "Ponderada", no produto, quer
// dizer só isso; os pesos entre perguntas da pont-v2 são "média com pesos".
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
