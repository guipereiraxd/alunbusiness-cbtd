"use strict";

// Regressão do admin em produção (09/12/2026): toda chamada com login ao
// caixaAdmin falhava com "The default Firebase app does not exist".
//
// Causa: para validar o token de login, o firebase-functions usa o app
// padrão do firebase-admin; se ele ainda não existe, cria um app NOMEADO
// ("__FIREBASE_FUNCTIONS_SDK__"). O db() só conferia se havia *algum* app
// e, vendo esse, deixava de criar o padrão — e getFirestore() quebrava.
// No emulador a validação do login é outra e o app nomeado nunca aparece,
// por isso a integração passava. Este arquivo roda em processo próprio
// (node --test isola arquivos), então os apps criados aqui não vazam.

const test = require("node:test");
const assert = require("node:assert/strict");
const { initializeApp, getApps, deleteApp } = require("firebase-admin/app");

const util = require("../src/util");

test("db(): cria o app padrão mesmo com o app nomeado do firebase-functions já criado (login em produção)", async () => {
  const nomeado = initializeApp({ projectId: "demo-caixa" }, "__FIREBASE_FUNCTIONS_SDK__");
  util.definirDb(null);
  try {
    const banco = util.db();
    assert.ok(banco, "db() devolve o Firestore");
    assert.ok(getApps().some((a) => a.name === "[DEFAULT]"), "o app padrão foi criado");
    assert.equal(util.db(), banco, "a instância fica em cache");
  } finally {
    util.definirDb(null);
    await Promise.all(getApps().map((a) => deleteApp(a)));
  }
});

test("db(): reaproveita o app padrão que já existe, sem criar outro", async () => {
  initializeApp({ projectId: "demo-caixa" });
  util.definirDb(null);
  try {
    util.db();
    assert.equal(getApps().filter((a) => a.name === "[DEFAULT]").length, 1);
    assert.equal(getApps().length, 1);
  } finally {
    util.definirDb(null);
    await Promise.all(getApps().map((a) => deleteApp(a)));
  }
});
