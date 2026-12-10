"use strict";

// Benchmarks iniciais (PRD §3.2). Ficam como SEMENTES porque a fonte de
// verdade em produção é a coleção caixa_benchmarks: a ação
// `sementes.garantir` grava estes documentos. Rótulo, nota e modelo de
// origem de uma semente podem ser atualizados no mesmo documento; os
// percentuais nunca — corrigir um número vira documento NOVO com versão
// nova, para não alterar em silêncio um histórico já congelado numa sessão.
//
// As notas deixam explícito o que não está confirmado: Brasil não é amostra
// nacional representativa e a referência EUA foi fornecida pelo contratante
// sem verificação independente da fonte primária. As duas distribuições
// foram levantadas com a nomenclatura de níveis de 2025, daí o rótulo
// "(modelo anterior)" e o `modeloOrigem`: a comparação com os níveis de 2026
// é feita pelo número do nível e é só contextual.

function congelar(obj) {
  if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) congelar(v);
  }
  return obj;
}

const SEMENTES = congelar([
  {
    id: "br-educorp-v1",
    grupo: "br",
    versao: 1,
    rotulo: "Brasil — amostra EduCorp (modelo anterior)",
    percentuais: [46, 32, 14, 8],
    origem: "Participantes do curso EduCorp Alura + FIAP, conforme rodapé do slide",
    universo: "Participantes do curso EduCorp",
    ano: null,
    verificacao: "nao_verificado",
    nota: "Não é amostra nacional representativa de empresas.",
    modeloOrigem: "Nomenclatura anterior (2025)",
    publicacao: "publicado",
  },
  {
    id: "eua-bersin-v1",
    grupo: "eua",
    versao: 1,
    rotulo: "Referência EUA* (modelo anterior)",
    percentuais: [15, 38, 35, 12],
    origem: "Josh Bersin Company, 2025 — conforme material fornecido pelo contratante",
    universo: null,
    ano: 2025,
    verificacao: "nao_verificado",
    nota: "Fonte primária, ano, universo e geografia não confirmados independentemente.",
    modeloOrigem: "Nomenclatura anterior (The Josh Bersin Company, 2025)",
    publicacao: "publicado",
  },
]);

const NOTA_MODELO =
  "Benchmarks levantados com a nomenclatura anterior do modelo (2025). Não há equivalência estatística comprovada entre os modelos; a comparação por nível é contextual.";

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

function sementeDoGrupo(grupo) {
  return SEMENTES.find((s) => s.grupo === grupo) || null;
}

module.exports = { SEMENTES, NOTA_MODELO, validarPercentuais, sementeDoGrupo };
