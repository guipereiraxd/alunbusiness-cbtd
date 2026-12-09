"use strict";

// Coerência do aviso de privacidade entre o servidor e as páginas, e o fim
// do número mínimo de respostas por escola (decisão de 09/12/2026) também no
// front. Estático, como admin-contrato.test.js: o front não tem testes de DOM.
//
// - A versão do aviso (src/conteudo/aviso.js) é gravada na ciência de cada
//   participante e vale para o aviso curto e o completo. Ela precisa ser a
//   mesma no subtítulo e no rodapé de /caixa/privacidade/ e no AVISO_PADRAO
//   de /caixa/diagnostico/ (o fallback do cadastro), com o mesmo texto curto.
// - O script inline de /caixa/ e /caixa/diagnostico/ só roda porque o hash
//   dele está na CSP do <head>. Hash velho = página parada em "Carregando",
//   e isso só aparece no navegador. Aqui refazemos o cálculo do README.
// - O telão e o admin não podem voltar a mostrar nem mandar o k.
// - O selo "amostra limitada" é regra fixa do servidor (também 09/12/2026):
//   o admin não tem mais o campo, não manda o limite, e nenhuma tela repete
//   o número (ele chega na VISAO).
//
// Rodar: cd functions && node --test test/privacidade-paginas.test.js

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const { AVISO_PRIVACIDADE } = require("../src/conteudo/aviso");

const CAIXA = path.join(__dirname, "..", "..", "caixa");
const ler = (...p) => fs.readFileSync(path.join(CAIXA, ...p), "utf8");

const PRIVACIDADE = ler("privacidade", "index.html");
const DIAGNOSTICO = ler("diagnostico", "index.html");
const ENTRADA = ler("index.html");

// Texto visível de um trecho de HTML (sem tags, espaços normalizados).
const textoDe = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

// Mesmo cálculo do README (perl): tira só as marcas {% raw %} e
// {% endraw %} do Liquid e pega o primeiro <script> sem atributos.
function hashDoScriptInline(html) {
  const semRaw = html.replace(/\{% (end)?raw %\}/g, "");
  const m = semRaw.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, "página sem script inline");
  return crypto.createHash("sha256").update(m[1], "utf8").digest("base64");
}

function hashesDaCsp(html) {
  const meta = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  assert.ok(meta, "página sem CSP em meta");
  return [...meta[1].matchAll(/'sha256-([A-Za-z0-9+/=]+)'/g)].map((x) => x[1]);
}

test("aviso: versão v4 igual no servidor, na página de privacidade e no fallback do cadastro", () => {
  const v = AVISO_PRIVACIDADE.versao;
  assert.equal(v, "aviso-v4");
  assert.ok(PRIVACIDADE.includes(`Versão ${v}, dezembro de 2026.`), "subtítulo");
  assert.ok(PRIVACIDADE.includes(`Aviso de privacidade · versão ${v}`), "rodapé");
  const padrao = DIAGNOSTICO.match(/var AVISO_PADRAO = \{ versao: "([^"]+)", curto: "([^"]+)" \};/);
  assert.ok(padrao, "AVISO_PADRAO no formato esperado");
  assert.equal(padrao[1], v);
  assert.equal(padrao[2], AVISO_PRIVACIDADE.curto);
  for (const [nome, html] of [["privacidade", PRIVACIDADE], ["diagnostico", DIAGNOSTICO]]) {
    assert.doesNotMatch(html, /aviso-v[123]\b/, nome);
  }
});

test("aviso: o 'Em resumo' da página repete o aviso curto (sem o convite final)", () => {
  const resumo = PRIVACIDADE.match(/<b>Em resumo<\/b>\s*<p>([\s\S]*?)<\/p>/);
  assert.ok(resumo);
  assert.equal(textoDe(resumo[1]), AVISO_PRIVACIDADE.curto.replace(/ Consulte o aviso de privacidade\.$/, ""));
});

test("aviso: sem promessa de número mínimo por escola; diz que uma escola pode refletir uma única pessoa", () => {
  const texto = textoDe(PRIVACIDADE);
  assert.doesNotMatch(texto, /número mínimo de respostas|aguardando respostas suficientes|proposta inicial: 5/i);
  assert.doesNotMatch(texto, /agregados e anonimizados/i);
  assert.match(texto, /Os resultados de cada escola aparecem a partir da primeira resposta válida\./);
  assert.match(texto, /podem refletir as percepções de uma única pessoa/);
  assert.match(AVISO_PRIVACIDADE.curto, /podem refletir as percepções de uma única pessoa/);
  // O que a decisão aceita (reconhecer quem respondeu, inclusive pela
  // diferença entre duas atualizações ao vivo) precisa estar dito.
  assert.match(texto, /quando a escola é exibida pelo nome, quem conhece o grupo pode reconhecer quem respondeu/);
  assert.match(texto, /atualizados ao vivo/);
  assert.match(texto, /diferença entre duas atualizações seguidas pode mostrar as percepções de quem acabou de responder/);
  assert.doesNotMatch(textoDe(ENTRADA), /nunca individualmente|de forma consolidada/);
  assert.match(textoDe(ENTRADA), /podem refletir as percepções de uma única pessoa/);
});

test("CSP: o hash do script inline de /caixa/ e /caixa/diagnostico/ confere", () => {
  for (const [nome, html] of [["caixa/index.html", ENTRADA], ["caixa/diagnostico/index.html", DIAGNOSTICO]]) {
    assert.deepEqual(hashesDaCsp(html), [hashDoScriptInline(html)], nome);
  }
});

test("front: admin e telão não mostram nem mandam o k", () => {
  // Sem comentários, para que uma explicação que cite o k não conte.
  const semComentarios = (arq) =>
    fs.readFileSync(arq, "utf8").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|\s)\/\/[^\n]*/g, "$1");
  const PROIBIDOS = /privacidade\.k\b|\bpv\.k\b|cf-k\b|\bsessao\.k\b|\bses\.k\b|com ao menos k|Proteção de grupos|limiar k|abaixo de k|respostas suficientes|aguardando:/;
  for (const arq of ["admin.js", "telao.js", "graficos.js"]) {
    const m = semComentarios(path.join(CAIXA, "assets", arq)).match(PROIBIDOS);
    assert.equal(m, null, `${arq}: ${m && m[0]}`);
    // Sem número mínimo, a escola com uma resposta mostra a dessa pessoa:
    // nenhuma tela pode prometer o contrário.
    assert.doesNotMatch(semComentarios(path.join(CAIXA, "assets", arq)), /Respostas individuais nunca aparecem|Análise agregada|Percepções agregadas/i, arq);
  }
  const apresentacao = ler("apresentacao", "index.html");
  assert.doesNotMatch(apresentacao, /Escolas elegíveis|só resultados agregados|Análise agregada/);
  assert.doesNotMatch(ler("admin", "index.html"), /sempre agregados/);
  assert.doesNotMatch(ler("privacidade", "index.html"), /Somente de forma agregada/);
});

test("front: o selo de amostra limitada não é configurável no admin, e nenhuma tela fixa o limite", () => {
  const semComentarios = (arq) =>
    fs.readFileSync(path.join(CAIXA, "assets", arq), "utf8").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|\s)\/\/[^\n]*/g, "$1");
  const admin = semComentarios("admin.js");
  // Nem o campo, nem a validação, nem o envio no Salvar, nem os textos de ajuda.
  const PROIBIDOS_ADMIN = /cf-amostra|Ressalva de amostra|ressalva de amostra|privacidade\.amostraLimitadaAbaixoDe|\bpv\.amostraLimitadaAbaixoDe|amostraLimitadaAbaixoDe\s*:|usa o padrão, 10/;
  const m = admin.match(PROIBIDOS_ADMIN);
  assert.equal(m, null, `admin.js: ${m && m[0]}`);
  // O Salvar só manda a permissão do modo nominal.
  assert.match(admin, /alt\.privacidade = \{ nominalPermitido: marcado\("cf-nominal"\) \};/);
  // O texto de abertura não fala mais em "opções de privacidade" com a ressalva.
  assert.doesNotMatch(admin, /opções de privacidade \(/);
  // A legenda do painel usa o limite que vem da VISAO.
  assert.match(admin, /v\.sessao\.amostraLimitadaAbaixoDe/);
  for (const arq of ["admin.js", "telao.js", "graficos.js"]) {
    const t = semComentarios(arq);
    // Nenhum número fixo para o limite: "menos de 10 respostas", "abaixo de
    // 3 respostas"… ("abaixo de 3,5" das recomendações não é o selo.)
    assert.doesNotMatch(t, /menos de \d+ respostas|abaixo de \d+ respostas|limitada abaixo de|[12] ou [23] respostas/i, arq);
  }
  assert.match(semComentarios("telao.js"), /sessao\.amostraLimitadaAbaixoDe/, "telão explica o selo com o limite da VISAO");
});
