"use strict";

// Configuração do Puppeteer (relatório consolidado em PDF, src/relatorio).
//
// O Chrome baixado na instalação fica DENTRO de node_modules, como a
// documentação do Puppeteer recomenda para o Google Cloud Functions: o build
// do Cloud Functions guarda node_modules em cache entre deploys, e com o
// navegador lá dentro o cache nunca traz node_modules sem o Chrome. Fora de
// node_modules o deploy pode sair sem navegador ("Could not find Chrome").
//
// Nome sem ponto inicial de propósito: o pacote do deploy leva este arquivo
// junto com o package.json.
//
// Só o Chrome completo (o mesmo modo headless que imprimiu o mock-up
// aprovado); o chrome-headless-shell não é baixado.

const { join } = require("path");

module.exports = {
  cacheDirectory: join(__dirname, "node_modules", ".puppeteer_cache"),
  "chrome-headless-shell": { skipDownload: true },
};
