"use strict";

// Proteção de grupos pequenos (PRD §7.2, DESIGN §5.5) num lugar só.
//
// Visão do painel, histórico e exportação CSV passam todos por aqui, para
// que não exista um caminho de saída que aplique a regra de outro jeito.
//
// Regras:
// - k = max(5, sessao.privacidade.k) — o limiar só pode subir.
// - n = 0 → "sem_respostas"; 0 < n < k → "aguardando" (nada da escola é
//   revelado, nem o n); n ≥ k → "elegivel".
// - As escolas "aguardando" ficam FORA de toda estatística Caixa (total,
//   distribuição, médias, ROI, recomendações), mesmo quando somam ≥ k: a
//   cobertura Caixa é só a das elegíveis, com o rótulo de cobertura. Assim
//   nem "total Caixa − soma das elegíveis" nem a DIFERENÇA ENTRE DOIS
//   RETRATOS SEGUIDOS (o telão atualiza a cada poucos segundos) isola um
//   grupo < k: uma resposta numa escola protegida só muda o status dela e a
//   contagem de escolas com respostas; os números da Caixa só andam quando
//   uma escola elegível recebe resposta ou quando uma escola cruza k (salto
//   de ≥ k de uma vez). PRD §7.2 (supressão complementar) e A13.
//   Incluir o residual "quando somasse ≥ k" vazava as respostas e o nível do
//   único respondente de uma escola na passagem sem_respostas → aguardando.

const { normalizarBloco, combinar, estatisticas } = require("./agregacao");

const K_MINIMO = 5;
const AMOSTRA_LIMITADA_PADRAO = 10;

function limiarK(sessao) {
  const bruto = Number(sessao && sessao.privacidade && sessao.privacidade.k);
  return Number.isFinite(bruto) ? Math.max(K_MINIMO, Math.floor(bruto)) : K_MINIMO;
}

function limiteAmostra(sessao) {
  const v = Number(sessao && sessao.privacidade && sessao.privacidade.amostraLimitadaAbaixoDe);
  return Number.isFinite(v) && v > 0 ? v : AMOSTRA_LIMITADA_PADRAO;
}

function protegerAgregado({ sessao, agregado }) {
  if (!sessao || typeof sessao !== "object") throw new TypeError("sessao é obrigatória");
  const k = limiarK(sessao);
  const limite = limiteAmostra(sessao);
  const porEscola = (agregado && agregado.porEscola) || {};

  // Só escolas CONFIGURADAS na sessão entram; chaves estranhas no snapshot
  // são ignoradas (nunca iteramos o snapshot para produzir saída).
  // Id repetido na configuração contaria o mesmo grupo duas vezes; fica o
  // primeiro.
  const vistos = new Set();
  const configuradas = (Array.isArray(sessao.escolas) ? sessao.escolas : []).filter((e) => {
    if (!e || typeof e.id !== "string" || vistos.has(e.id)) return false;
    vistos.add(e.id);
    return true;
  });
  const escolas = configuradas.map((escola) => {
    const bruto = Object.prototype.hasOwnProperty.call(porEscola, escola.id) ? porEscola[escola.id] : null;
    const bloco = normalizarBloco(bruto);
    const n = bloco.n;
    const status = n === 0 ? "sem_respostas" : n < k ? "aguardando" : "elegivel";
    return {
      escola,
      bloco,
      status,
      est: status === "elegivel" ? estatisticas(bloco) : null,
      amostraLimitada: status === "elegivel" && n < limite,
    };
  });

  const elegiveis = escolas.filter((x) => x.status === "elegivel");
  const aguardando = escolas.filter((x) => x.status === "aguardando");
  const nElegiveis = elegiveis.reduce((s, x) => s + x.bloco.n, 0);
  const nP = aguardando.reduce((s, x) => s + x.bloco.n, 0);
  const nTotal = nElegiveis + nP;
  // Nunca inclui o residual (ver cabeçalho). O campo segue na saída, sempre
  // false, para quem o lê (cobertura.residual, CSV, histórico).
  const residualIncluido = false;

  const blocosCobertura = elegiveis.map((x) => x.bloco).concat(residualIncluido ? aguardando.map((x) => x.bloco) : []);
  const blocoCobertura = combinar(blocosCobertura);
  // Por construção a cobertura tem n = 0 ou n ≥ k (só elegíveis, cada uma
  // com ≥ k); o teste abaixo é a garantia explícita.
  const caixa = blocoCobertura.n >= k ? estatisticas(blocoCobertura) : null;

  let respostas;
  let rotuloRespostas;
  if (nTotal === 0) {
    respostas = 0;
    rotuloRespostas = "respostas válidas";
  } else if (nP === 0) {
    respostas = nTotal;
    rotuloRespostas = "respostas válidas";
  } else if (nElegiveis > 0) {
    respostas = nElegiveis;
    rotuloRespostas = "respostas em escolas elegíveis";
  } else {
    // Há respostas, mas todas em grupos protegidos que somam menos de k:
    // qualquer número aqui revelaria o tamanho de um grupo pequeno.
    respostas = null;
    rotuloRespostas = "Aguardando respostas suficientes";
  }

  let statusCaixa;
  let mensagemCaixa;
  if (nTotal === 0) {
    statusCaixa = "aguardando_participantes";
    mensagemCaixa = "Aguardando participantes";
  } else if (!caixa) {
    statusCaixa = "aguardando_respostas";
    mensagemCaixa = "Aguardando respostas suficientes";
  } else {
    statusCaixa = "disponivel";
    mensagemCaixa = null;
  }

  return {
    k,
    limiteAmostra: limite,
    escolas,
    elegiveis,
    aguardando,
    residualIncluido,
    caixa,
    cobertura: caixa
      ? {
          n: blocoCobertura.n,
          escolas: elegiveis.length + (residualIncluido ? aguardando.length : 0),
          residual: residualIncluido,
        }
      : null,
    respostas,
    rotuloRespostas,
    statusCaixa,
    mensagemCaixa,
    escolasComRespostas: escolas.filter((x) => x.bloco.n > 0).length,
  };
}

module.exports = { K_MINIMO, limiarK, protegerAgregado };
