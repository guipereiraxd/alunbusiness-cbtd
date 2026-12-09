"use strict";

// Percentuais de distribuição (PRD §7.2): guardamos o exato e, quando o
// painel exibe inteiros, usamos o método dos maiores restos para que a
// soma feche em 100 — arredondar cada barra isoladamente pode dar 99 ou 101
// e o público nota.

function validarContagens(contagens) {
  if (!Array.isArray(contagens) || contagens.length === 0) {
    throw new TypeError("contagens deve ser uma lista não vazia");
  }
  for (const c of contagens) {
    if (!Number.isInteger(c) || c < 0) {
      throw new TypeError("contagens deve conter apenas inteiros não negativos");
    }
  }
}

// Inteiros que somam 100. Trabalha com aritmética inteira (c·100 = q·total
// + r) para comparar restos sem erro de ponto flutuante; empate de resto
// vai para o índice menor. Total 0 → null (sem respostas não é "0%").
function maioresRestos(contagens) {
  validarContagens(contagens);
  const total = contagens.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  const base = contagens.map((c) => Math.floor((c * 100) / total));
  const restos = contagens.map((c, i) => ({ i, r: c * 100 - base[i] * total }));
  let faltam = 100 - base.reduce((a, b) => a + b, 0);
  restos.sort((a, b) => b.r - a.r || a.i - b.i);
  for (let j = 0; j < restos.length && faltam > 0; j++, faltam--) {
    base[restos[j].i] += 1;
  }
  return base;
}

function percentuaisExatos(contagens) {
  validarContagens(contagens);
  const total = contagens.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  return contagens.map((c) => (c * 100) / total);
}

module.exports = { maioresRestos, percentuaisExatos };
