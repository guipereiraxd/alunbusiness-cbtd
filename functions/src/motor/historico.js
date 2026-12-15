"use strict";

// Histórico entre sessões (PRD §12 RF-12, DESIGN §5.6).
//
// Comparar a mesma escola em edições diferentes só faz sentido se o
// instrumento e o algoritmo forem os mesmos; caso contrário mostramos lado a
// lado, sem calcular variação. E mesmo compatível, a variação reflete também
// a composição de quem respondeu — por isso o aviso acompanha o resultado.
//
// Os resumos passam pela MESMA regra do painel (protecao.js): toda escola
// com ao menos uma resposta numa edição tem número no histórico, sem número
// mínimo (decisão de 09/12/2026).
//
// Cada resumo leva a régua da regra de pontuação que leu a sessão (`escala`,
// só o id e os cortes): o admin arredonda a média de cada linha pela régua
// da própria sessão, sem ter uma tabela de cortes no navegador. Sem isso,
// uma média 2,746 de nível 2 numa sessão pont-v2 apareceria como "2,75".

const { protegerAgregado } = require("./protecao");

const AVISO_COMPATIVEL =
  "Variações refletem também mudanças na composição de participantes; não indicam evolução causal.";
const AVISO_INCOMPATIVEL =
  "Versões de questionário ou de pontuação diferentes: variação não calculada; visualização apenas lado a lado.";

function resumoEstatistica(est) {
  return {
    n: est.n,
    media: est.media,
    nivel: est.nivel,
    distribuicao: {
      contagens: est.distribuicao.contagens.slice(),
      percentuais: est.distribuicao.percentuais ? est.distribuicao.percentuais.slice() : null,
      exatos: est.distribuicao.exatos ? est.distribuicao.exatos.slice() : null,
    },
  };
}

// Resumo agregado de uma sessão, pronto para comparar. Chaveado por
// escolaId porque o histórico é exclusivo do admin (que já vê a lista de
// escolas). É calculado na hora a partir de caixa_agregados, nunca gravado.
function resumirSessao({ sessao, agregado }) {
  const prot = protegerAgregado({ sessao, agregado });
  const v = sessao.versoes || {};
  const escolas = {};
  for (const x of prot.escolas) {
    escolas[x.escola.id] =
      x.status === "elegivel"
        ? { rotulo: x.escola.rotulo ?? null, status: x.status, ...resumoEstatistica(x.est) }
        : { rotulo: x.escola.rotulo ?? null, status: x.status, n: null, media: null, nivel: null, distribuicao: null };
  }
  return {
    sessaoId: sessao.id ?? null,
    titulo: sessao.titulo ?? null,
    data: sessao.data ?? null,
    status: sessao.status ?? null,
    versoes: { questionario: v.questionario ?? null, pontuacao: v.pontuacao ?? null },
    // Régua da regra que calculou as médias e os níveis deste resumo. Na
    // sessão sem versão registrada é a pont-v1 (pontuacao.regraDaSessao),
    // mesmo com versoes.pontuacao nulo aí em cima.
    escala: { pontuacao: prot.regra.id, cortes: prot.regra.cortes.slice() },
    respostas: prot.respostas,
    rotuloRespostas: prot.rotuloRespostas,
    escolasComRespostas: prot.escolasComRespostas,
    // Igual a escolasComRespostas; mantido só para a tabela do histórico do
    // admin anterior ao fim do número mínimo não quebrar. Não corrige os
    // textos dela (que ainda dizem "elegíveis"): o site sai antes das
    // funções (README, Operação → Privacidade).
    escolasElegiveis: prot.escolasComRespostas,
    caixa: prot.caixa ? { status: "elegivel", ...resumoEstatistica(prot.caixa) } : null,
    escolas,
  };
}

function ponto(resumo, escolaId) {
  const base = {
    sessaoId: resumo.sessaoId,
    titulo: resumo.titulo,
    data: resumo.data,
    status: resumo.status,
    versoes: resumo.versoes,
    // null em resumo vindo de fonte sem régua; o admin então não ajusta.
    escala: resumo.escala ?? null,
  };
  let alvo;
  if (escolaId) {
    const e = resumo.escolas && Object.prototype.hasOwnProperty.call(resumo.escolas, escolaId)
      ? resumo.escolas[escolaId]
      : null;
    alvo = e || { status: "ausente" };
  } else {
    // Sem caixa só quando a sessão não tem nenhuma resposta.
    alvo = resumo.caixa || { status: "sem_respostas" };
  }
  // Número só para grupo com respostas e n coerente, mesmo que o resumo
  // tenha vindo de outra fonte. Não há limiar: um "k" num resumo antigo é
  // ignorado, e n = 1 aparece.
  const elegivel = alvo.status === "elegivel" && Number.isInteger(alvo.n) && alvo.n >= 1;
  return {
    ...base,
    escolaStatus: elegivel ? "elegivel" : alvo.status === "elegivel" ? "sem_respostas" : alvo.status,
    n: elegivel ? alvo.n : null,
    media: elegivel ? alvo.media : null,
    nivel: elegivel ? alvo.nivel : null,
    distribuicao: elegivel ? alvo.distribuicao : null,
  };
}

function compararData(a, b) {
  const da = String(a.data || "");
  const db = String(b.data || "");
  if (da !== db) return da < db ? -1 : 1;
  const ia = String(a.sessaoId || "");
  const ib = String(b.sessaoId || "");
  return ia < ib ? -1 : ia > ib ? 1 : 0;
}

/**
 * compararSessoes(resumos, escolaId)
 *  - resumos: saídas de resumirSessao (qualquer ordem; ordena por data)
 *  - escolaId: escola a comparar; null/undefined → visão Caixa
 */
function compararSessoes(resumos, escolaId) {
  const lista = (Array.isArray(resumos) ? resumos : []).filter(Boolean).slice().sort(compararData);
  const pontos = lista.map((r) => ponto(r, escolaId || null));
  if (lista.length === 0) {
    return { compativel: false, motivo: "sem_sessoes", escolaId: escolaId || null, lado: [], aviso: null };
  }

  const q = lista[0].versoes && lista[0].versoes.questionario;
  const p = lista[0].versoes && lista[0].versoes.pontuacao;
  const compativel =
    q != null &&
    p != null &&
    lista.every((r) => r.versoes && r.versoes.questionario === q && r.versoes.pontuacao === p);

  if (!compativel) {
    return {
      compativel: false,
      motivo: "versoes_diferentes",
      escolaId: escolaId || null,
      lado: pontos,
      aviso: AVISO_INCOMPATIVEL,
    };
  }

  const variacoes = [];
  for (let i = 1; i < pontos.length; i++) {
    const de = pontos[i - 1];
    const para = pontos[i];
    const base = { de: de.sessaoId, para: para.sessaoId, nDe: de.n, nPara: para.n };
    if (de.media === null || para.media === null) {
      variacoes.push({ ...base, disponivel: false, deltaMedia: null, deltaPercentuais: null });
      continue;
    }
    const exDe = de.distribuicao && de.distribuicao.exatos;
    const exPara = para.distribuicao && para.distribuicao.exatos;
    variacoes.push({
      ...base,
      disponivel: true,
      deltaMedia: para.media - de.media,
      // Em pontos percentuais, a partir dos percentuais exatos (o painel
      // arredonda na exibição).
      deltaPercentuais: exDe && exPara ? exPara.map((v, j) => v - exDe[j]) : null,
    });
  }

  return {
    compativel: true,
    escolaId: escolaId || null,
    versoes: { questionario: q, pontuacao: p },
    pontos,
    variacoes,
    aviso: AVISO_COMPATIVEL,
  };
}

module.exports = { resumirSessao, compararSessoes };
