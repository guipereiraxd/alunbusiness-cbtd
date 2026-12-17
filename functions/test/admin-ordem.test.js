"use strict";

// Ordem das escolas nas telas do admin (caixa/assets/admin.js). O front não
// tem testes de DOM; este teste é estático, como admin-contrato.test.js:
// extrai do arquivo os dois comparadores nomeados, roda-os sobre uma amostra
// e confere que as listas do admin os usam.
//
// - compararCatalogo: aba Escolas e seletor de escolas da sessão. Reais antes
//   das fictícias (as antigas "Escola 1".."Escola 10", ordem 1..10, se
//   misturariam com a lista oficial), depois ordem e nome. Igual a
//   ordenarEscolas no servidor.
// - compararPorRotulo: "Invalidar respostas por período". Ordem alfabética
//   com "Outras" por último, como no cadastro do participante.
//
// Rodar: cd functions && node --test test/admin-ordem.test.js

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ESCOLAS_OFICIAIS } = require("../src/conteudo/escolas");

const ADMIN_JS = path.join(__dirname, "..", "..", "caixa", "assets", "admin.js");
const fonte = fs.readFileSync(ADMIN_JS, "utf8");

/** Extrai `function nome(a, b) { … }` (declaração no topo do IIFE, recuo de 2 espaços). */
function comparador(nome) {
  const m = fonte.match(new RegExp(`\\n  function ${nome}\\(a, b\\) \\{\\n([\\s\\S]*?)\\n  \\}\\n`));
  assert.ok(m, `function ${nome}(a, b) não encontrada em admin.js`);
  // eslint-disable-next-line no-new-func
  return new Function("a", "b", m[1]);
}

const OFICIAIS = ESCOLAS_OFICIAIS.map((e) => ({ id: e.id, nome: e.nome, ordem: e.ordem, ficticia: false }));
const FICTICIAS = Array.from({ length: 10 }, (_, i) => ({ id: `esc_ficticia${String(i + 1).padStart(2, "0")}`, nome: `Escola ${i + 1}`, ordem: i + 1, ficticia: true }));

test("admin.js: catálogo põe as fictícias antigas depois da lista oficial, sem intercalar", () => {
  const compararCatalogo = comparador("compararCatalogo");
  const embaralhada = [...FICTICIAS, ...OFICIAIS].reverse();
  const ordenada = embaralhada.slice().sort(compararCatalogo);
  assert.deepEqual(
    ordenada.map((e) => e.nome),
    [...ESCOLAS_OFICIAIS.map((e) => e.nome), ...FICTICIAS.map((e) => e.nome)]
  );
  // Escola nova sem nome nem ordem não quebra a ordenação.
  assert.doesNotThrow(() => [{ id: "esc_xxxx" }, ...OFICIAIS].sort(compararCatalogo));
});

test("admin.js: invalidar por período lista em ordem alfabética com Outras por último", () => {
  const compararPorRotulo = comparador("compararPorRotulo");
  const escolas = ESCOLAS_OFICIAIS.map((e) => ({ id: e.id, rotulo: e.nome })).reverse();
  const ordenada = escolas.slice().sort(compararPorRotulo).map((e) => e.rotulo);
  assert.equal(ordenada[ordenada.length - 1], "Outras");
  assert.deepEqual(ordenada.slice(0, -1), ESCOLAS_OFICIAIS.filter((e) => e.nome !== "Outras").map((e) => e.nome).sort((a, b) => a.localeCompare(b, "pt-BR")));
});

test("admin.js: as listas de escolas usam os comparadores", () => {
  assert.equal((fonte.match(/\.sort\(compararCatalogo\)/g) || []).length, 2, "aba Escolas e seletor da sessão");
  assert.equal((fonte.match(/\.sort\(compararPorRotulo\)/g) || []).length, 2, "invalidar por período e escolas do relatório em PDF");
});
