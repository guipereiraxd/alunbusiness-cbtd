"use strict";

/**
 * Ponto de entrada para `node --test test/`.
 *
 * Desde o Node 21 os argumentos do `--test` são padrões glob, e um diretório
 * passado assim é tratado como módulo: o Node procura `test/index.js`. Sem
 * este arquivo o comando falha com MODULE_NOT_FOUND antes de rodar qualquer
 * teste. Aqui carregamos todas as suítes `*.test.js` da pasta, para que
 * `node --test test/` e `npm test` (`node --test test/*.test.js`) rodem o
 * mesmo conjunto. O teste de integração (`integracao.mjs`) fica de fora de
 * propósito: ele só roda dentro do emulador (`npm run test:integracao`).
 */

const fs = require("node:fs");
const path = require("node:path");

for (const arquivo of fs.readdirSync(__dirname).sort()) {
  if (arquivo.endsWith(".test.js")) require(path.join(__dirname, arquivo));
}
