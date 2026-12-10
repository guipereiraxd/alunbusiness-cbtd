"use strict";

// Lista oficial das Escolas de Negócios da Caixa, recebida em 10/12/2026,
// na ordem em que veio, mais a opção "Outras" para quem não se vê nela.
//
// - Os ids são fixos (esc_ + sigla em minúsculas): a semente é idempotente e
//   duas chamadas simultâneas não duplicam a lista. Corrigir um nome depois
//   é no admin (aba Escolas, com motivo); o id não muda, então as
//   submissões continuam ligadas à mesma escola.
// - "Outras" fica sempre por último: no cadastro do participante e na visão
//   nominal (as listas por nome) e no catálogo do admin (ordem 99). No modo
//   anônimo ela recebe um código sorteado como qualquer escola.

// Identifica a lista no marcador que a semente automática grava (ver
// garantirEscolasOficiais em admin.js).
const VERSAO_LISTA = "escolas-2026-12-10";
const ESCOLA_OUTRAS_ID = "esc_outras";
const ORDEM_OUTRAS = 99;

const SIGLAS = Object.freeze([
  "CORED",
  "DIAUD",
  "DIJUR",
  "VIART",
  "VICOR",
  "VIFIC",
  "VIGOV",
  "VIHAB",
  "VISOL",
  "VIMAR",
  "VINAT",
  "VIPES",
  "VISUC",
  "VIVAR",
]);

const ESCOLAS_OFICIAIS = Object.freeze([
  ...SIGLAS.map((nome, i) => Object.freeze({ id: `esc_${nome.toLowerCase()}`, nome, ordem: i + 1 })),
  Object.freeze({ id: ESCOLA_OUTRAS_ID, nome: "Outras", ordem: ORDEM_OUTRAS }),
]);

function ehOutras(escola) {
  return !!escola && escola.id === ESCOLA_OUTRAS_ID;
}

/** Desempate para listas por nome: 0 se nenhuma ou ambas são "Outras". */
function outrasPorUltimo(a, b) {
  return Number(ehOutras(a)) - Number(ehOutras(b));
}

/**
 * Próxima ordem para uma escola nova no catálogo. Ignora "Outras", para que
 * escolas criadas ou importadas depois continuem antes dela.
 */
function proximaOrdem(existentes) {
  const ordens = (existentes || []).filter((e) => !ehOutras(e)).map((e) => Number(e.ordem) || 0);
  return Math.max(0, ...ordens) + 1;
}

module.exports = { VERSAO_LISTA, ESCOLA_OUTRAS_ID, ORDEM_OUTRAS, SIGLAS, ESCOLAS_OFICIAIS, ehOutras, outrasPorUltimo, proximaOrdem };
