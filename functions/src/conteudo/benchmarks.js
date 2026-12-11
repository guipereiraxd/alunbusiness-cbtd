"use strict";

// Benchmarks iniciais (PRD §3.2). Ficam como SEMENTES porque a fonte de
// verdade em produção é a coleção caixa_benchmarks: a ação
// `sementes.garantir` grava estes documentos. Os campos descritivos de uma
// semente (rótulo, origem, universo, ano, verificação, nota e modelo de
// origem) podem ser corrigidos no mesmo documento; os percentuais nunca —
// corrigir um número vira documento NOVO com versão nova, para não alterar
// em silêncio um histórico já congelado numa sessão.
//
// Fontes (decisão de 11/12/2026, mesmos percentuais de antes): Brasil é a
// amostra da pesquisa Alun Business de 2026, com cerca de 150 empresas; EUA
// são os dados da pesquisa da The Josh Bersin Company de 2026. As duas
// usam os quatro níveis do modelo atual. A v1 de cada grupo guarda a
// descrição corrigida para as sessões que já a congelaram; a v2 traz os
// mesmos números com um id que não carrega o nome da fonte antiga, e é a
// que as sessões novas congelam ao abrir (maior versão publicada).

function congelar(obj) {
  if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) congelar(v);
  }
  return obj;
}

// Uma frase por fonte, usada nas notas da página Benchmark e nas notas
// metodológicas (texto do usuário, 11/12/2026).
const NOTA_BR = "Brasil: participantes da amostra da pesquisa Alun Business realizada em 2026 com cerca de 150 empresas.";
const NOTA_EUA = "The Josh Bersin Company, 2026 – Dados da pesquisa nos EUA.";

const MODELO_ATUAL = "Modelo atual (níveis de 2026)";

const DESCRICAO = {
  br: {
    rotulo: "Brasil — pesquisa Alun Business, 2026",
    percentuais: [46, 32, 14, 8],
    origem: "Pesquisa Alun Business realizada em 2026 (participantes da amostra)",
    universo: "Cerca de 150 empresas",
    ano: 2026,
    verificacao: "verificado",
    nota: null,
    modeloOrigem: MODELO_ATUAL,
    publicacao: "publicado",
  },
  eua: {
    rotulo: "EUA — The Josh Bersin Company, 2026",
    percentuais: [15, 38, 35, 12],
    origem: "The Josh Bersin Company, 2026 – dados da pesquisa nos EUA",
    universo: null,
    ano: 2026,
    verificacao: "verificado",
    nota: null,
    modeloOrigem: MODELO_ATUAL,
    publicacao: "publicado",
  },
};

const SEMENTES = congelar([
  { id: "br-educorp-v1", grupo: "br", versao: 1, ...DESCRICAO.br },
  { id: "eua-bersin-v1", grupo: "eua", versao: 1, ...DESCRICAO.eua },
  { id: "br-alun-2026-v2", grupo: "br", versao: 2, ...DESCRICAO.br },
  { id: "eua-bersin-2026-v2", grupo: "eua", versao: 2, ...DESCRICAO.eua },
]);

const NOTA_MODELO =
  "Benchmarks de pesquisas de 2026 (Alun Business no Brasil, The Josh Bersin Company nos EUA), com instrumentos próprios; a comparação por nível é contextual.";

// Quatro valores numéricos finitos, não negativos, somando 100. A soma é
// conferida com tolerância mínima porque o admin pode cadastrar decimais
// (ex.: 33,3 + 33,3 + 33,4) e a aritmética binária não fecha em 100 exato.
function validarPercentuais(arr) {
  if (!Array.isArray(arr) || arr.length !== 4) {
    return { ok: false, erro: "Informe exatamente quatro percentuais (níveis 1 a 4)." };
  }
  for (const v of arr) {
    if (typeof v !== "number" || !Number.isFinite(v)) {
      return { ok: false, erro: "Todos os percentuais devem ser números." };
    }
    if (v < 0) {
      return { ok: false, erro: "Percentuais não podem ser negativos." };
    }
  }
  const soma = arr.reduce((a, b) => a + b, 0);
  if (Math.abs(soma - 100) > 1e-9) {
    return { ok: false, erro: "Os quatro percentuais precisam somar 100." };
  }
  return { ok: true };
}

// Semente mais recente do grupo (a de maior versão): referência para os
// campos que um documento não-semente deixar sem valor.
function sementeDoGrupo(grupo) {
  let melhor = null;
  for (const s of SEMENTES) if (s.grupo === grupo && (!melhor || s.versao > melhor.versao)) melhor = s;
  return melhor;
}

function sementePorId(id) {
  return SEMENTES.find((s) => s.id === id) || null;
}

module.exports = { SEMENTES, NOTA_MODELO, NOTA_BR, NOTA_EUA, validarPercentuais, sementeDoGrupo, sementePorId };
