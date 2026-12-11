"use strict";

// Contrato entre as telas e o servidor: toda ação que caixa/assets/admin.js
// chama como admin("x.y", …), e toda que caixa/assets/telao.js chama como
// chamar("caixaAdmin", { acao: "x.y", … }), precisa existir na tabela
// PERMISSOES do servidor. Sem isto, uma ação nova na tela (ou renomeada no
// servidor) só aparece em produção, como "Ação desconhecida" na hora em que
// alguém clica. O front não tem testes de DOM; este teste é estático, como o
// de admin-bloqueadores.test.js.
//
// Rodar: cd functions && node --test test/admin-contrato.test.js

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

// Mesmas chaves de teste de servidor.test.js (geradas na hora, nunca reais):
// precisam existir antes do require dos módulos que as leem.
process.env.CAIXA_CHAVE_DADOS = process.env.CAIXA_CHAVE_DADOS || crypto.randomBytes(32).toString("base64");
process.env.CAIXA_CHAVE_HMAC = process.env.CAIXA_CHAVE_HMAC || crypto.randomBytes(32).toString("base64");
process.env.CAIXA_ADMIN_UIDS = process.env.CAIXA_ADMIN_UIDS || "uid-admin-1, uid-admin-2";

const { PERMISSOES } = require("../src/seguranca");

const ASSETS = path.join(__dirname, "..", "..", "caixa", "assets");
const ADMIN_JS = path.join(ASSETS, "admin.js");
const TELAO_JS = path.join(ASSETS, "telao.js");

// Tira comentários para que uma explicação que cite admin("x.y") não conte
// como chamada. "//" só vale como comentário no começo da linha ou depois de
// espaço, para não cortar URLs (mesma regra de admin-bloqueadores.test.js).
// O bloco vira espaços com as mesmas quebras de linha, para os números de
// linha das mensagens baterem com o arquivo.
function semComentarios(arquivo) {
  return fs.readFileSync(arquivo, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "))
    .replace(/(^|\s)\/\/[^\n]*/g, "$1");
}

// Qualquer literal, não só "x.y": um nome sem ponto ("eu") ou com erro de
// digitação ("sessoesexcluir") também precisa bater com PERMISSOES.
function acoesDoAdmin(codigo) {
  const achadas = new Set();
  for (const m of codigo.matchAll(/(?<![\w.])admin\(\s*["']([^"']+)["']/g)) achadas.add(m[1]);
  return [...achadas].sort();
}

// O telão chama a função direto: chamar("caixaAdmin", { acao: "x.y", … }).
// Todo literal "caixaAdmin" fora de comentário conta como chamada; a ação tem
// de vir no objeto do segundo argumento, antes de qualquer objeto aninhado.
const RE_TELAO_CHAMADA = /["']caixaAdmin["']/g;
const RE_TELAO_ACAO = /^["']caixaAdmin["']\s*,\s*\{[^{}]*?\bacao:\s*["']([^"']+)["']/;

function acoesDoTelao(codigo) {
  const achadas = new Set();
  for (const m of codigo.matchAll(RE_TELAO_CHAMADA)) {
    const a = RE_TELAO_ACAO.exec(codigo.slice(m.index));
    if (a) achadas.add(a[1]);
  }
  return [...achadas].sort();
}

function semPermissao(acoes) {
  return acoes.filter((a) => !Object.prototype.hasOwnProperty.call(PERMISSOES, a));
}

const MSG_FALTAM =
  "A tela chama ações que o servidor não conhece (cairiam em “Ação desconhecida”). " +
  "Acrescente-as em PERMISSOES (functions/src/seguranca.js) e em ACOES (functions/src/admin.js):\n";

test("admin.js: toda ação chamada com admin(\"…\") existe em PERMISSOES do servidor", () => {
  const acoes = acoesDoAdmin(semComentarios(ADMIN_JS));
  // Sanidade da extração: se a regex parar de achar as chamadas, o teste
  // passaria vazio sem conferir nada.
  assert.ok(acoes.length >= 40, `só ${acoes.length} ações encontradas em admin.js: a extração quebrou?`);
  assert.ok(acoes.includes("sessoes.obter"), "a extração deveria achar sessoes.obter");
  assert.ok(acoes.includes("eu"), "a extração deveria achar eu (nome sem ponto)");
  assert.deepEqual(semPermissao(acoes), [], MSG_FALTAM + semPermissao(acoes).join("\n"));
});

test("admin.js: toda chamada a admin() usa o nome da ação literal (senão o teste acima não a veria)", () => {
  const codigo = semComentarios(ADMIN_JS);
  const dinamicas = [];
  codigo.split("\n").forEach((l, i) => {
    // Chamadas a admin( que não começam com uma string; a própria definição
    // da função (function admin(acao, …)) não conta.
    for (const m of l.matchAll(/(?<![\w.])admin\(\s*(?!["'])/g)) {
      if (/function\s+$/.test(l.slice(0, m.index))) continue;
      dinamicas.push(`admin.js:${i + 1}: ${l.trim().slice(0, 120)}`);
    }
  });
  assert.deepEqual(dinamicas, [], "Use o nome literal da ação em admin(\"x.y\", …):\n" + dinamicas.join("\n"));
});

test("telao.js: toda ação chamada com chamar(\"caixaAdmin\", { acao: \"…\" }) existe em PERMISSOES do servidor", () => {
  const acoes = acoesDoTelao(semComentarios(TELAO_JS));
  // Hoje: eu, sessoes.listar e painel.modo. A troca de modo do telão é a que
  // quebraria calada se painel.modo fosse renomeado no servidor.
  assert.ok(acoes.length >= 3, `só ${acoes.length} ações encontradas em telao.js: a extração quebrou?`);
  assert.ok(acoes.includes("painel.modo"), "a extração deveria achar painel.modo");
  assert.deepEqual(semPermissao(acoes), [], MSG_FALTAM + semPermissao(acoes).join("\n"));
});

test("telao.js: toda chamada a caixaAdmin passa { acao: \"…\" } literal (senão o teste acima não a veria)", () => {
  const codigo = semComentarios(TELAO_JS);
  const dinamicas = [];
  for (const m of codigo.matchAll(RE_TELAO_CHAMADA)) {
    if (RE_TELAO_ACAO.test(codigo.slice(m.index))) continue;
    const linha = codigo.slice(0, m.index).split("\n").length;
    dinamicas.push(`telao.js:${linha}: ${codigo.split("\n")[linha - 1].trim().slice(0, 120)}`);
  }
  assert.deepEqual(dinamicas, [], "Passe a ação como literal, antes de dados: chamar(\"caixaAdmin\", { acao: \"x.y\", dados: … }):\n" + dinamicas.join("\n"));
});

// Relatório em PDF: o admin.js chama a função caixaRelatorio direto,
// API.chamar("caixaRelatorio", { acao: "exportar.pdf", … }). Ela só atende
// as ações de ACOES_RELATORIO, e o caixaAdmin as recusa.
const RE_REL_CHAMADA = /["']caixaRelatorio["']/g;
const RE_REL_ACAO = /^["']caixaRelatorio["']\s*,\s*\{[^{}]*?\bacao:\s*["']([^"']+)["']/;

test("admin.js: a caixaRelatorio recebe só ações literais dela, e nenhuma delas vai por admin(\"…\")", () => {
  const { ACOES_RELATORIO } = require("../src/admin");
  const codigo = semComentarios(ADMIN_JS);
  const chamadas = [...codigo.matchAll(RE_REL_CHAMADA)];
  assert.ok(chamadas.length >= 1, "a extração deveria achar a chamada à caixaRelatorio");
  for (const m of chamadas) {
    const linha = codigo.slice(0, m.index).split("\n").length;
    const a = RE_REL_ACAO.exec(codigo.slice(m.index));
    assert.ok(a, `admin.js:${linha}: passe a ação como literal, antes de dados: API.chamar("caixaRelatorio", { acao: "x.y", dados: … })`);
    assert.ok(Object.prototype.hasOwnProperty.call(PERMISSOES, a[1]), `admin.js:${linha}: ${a[1]} não está em PERMISSOES`);
    assert.ok(ACOES_RELATORIO.has(a[1]), `admin.js:${linha}: a caixaRelatorio não atende ${a[1]}`);
  }
  const viaAdmin = acoesDoAdmin(codigo).filter((a) => ACOES_RELATORIO.has(a));
  assert.deepEqual(viaAdmin, [], "Ações do relatório vão pela caixaRelatorio, não por admin(\"…\") (o caixaAdmin as recusa)");
});

test("atraso do certificado: a tela usa os limites e o padrão do servidor e só manda o atraso em rascunho", () => {
  const { POLITICA } = require("../src/config");
  const js = semComentarios(ADMIN_JS);
  const m = js.match(/var ATRASO_PADRAO = (\d+), ATRASO_MIN = (\d+), ATRASO_MAX = (\d+);/);
  assert.ok(m, "constantes do atraso na tela");
  assert.deepEqual(m.slice(1).map(Number),
    [POLITICA.atrasoCertificadoPadraoMin, POLITICA.atrasoCertificadoMin, POLITICA.atrasoCertificadoMax]);

  // Fora do rascunho o servidor recusa o atraso (congela na abertura): no
  // payload de sessoes.salvar, ele só pode entrar no bloco "if (rasc) {…}".
  const ini = js.indexOf("function payloadSalvarSessao(");
  const corpo = js.slice(ini, js.indexOf("FORMS.config = function", ini));
  const usos = [...corpo.matchAll(/atrasoMinutos/g)].map((x) => x.index);
  assert.equal(usos.length, 1, "um ponto só monta o atraso");
  const inicioRasc = corpo.indexOf("if (rasc) {");
  assert.ok(inicioRasc > 0, "bloco de rascunho no payload");
  let prof = 0, fimRasc = -1;
  for (let i = corpo.indexOf("{", inicioRasc); i < corpo.length; i++) {
    if (corpo[i] === "{") prof++;
    else if (corpo[i] === "}" && --prof === 0) { fimRasc = i; break; }
  }
  assert.ok(usos[0] > inicioRasc && usos[0] < fimRasc, "atrasoMinutos fora do bloco de rascunho");

  // Nenhum texto da tela nem do README promete "30 minutos" fixos.
  assert.doesNotMatch(js, /30 minutos depois|\|\| 30\) \+ " minutos|até 25 por minuto/);
  const readme = fs.readFileSync(path.join(__dirname, "..", "..", "caixa", "caixa-repositorio", "README.md"), "utf8");
  assert.doesNotMatch(readme, /vencimento\s+30\s+minutos/);
});
