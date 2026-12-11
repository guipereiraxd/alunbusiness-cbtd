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

test("aviso: versão v6 igual no servidor, na página de privacidade e no fallback do cadastro", () => {
  const v = AVISO_PRIVACIDADE.versao;
  assert.equal(v, "aviso-v6");
  assert.ok(PRIVACIDADE.includes(`Versão ${v}, dezembro de 2026.`), "subtítulo");
  assert.ok(PRIVACIDADE.includes(`Aviso de privacidade · versão ${v}`), "rodapé");
  const padrao = DIAGNOSTICO.match(/var AVISO_PADRAO = \{ versao: "([^"]+)", curto: "([^"]+)" \};/);
  assert.ok(padrao, "AVISO_PADRAO no formato esperado");
  assert.equal(padrao[1], v);
  assert.equal(padrao[2], AVISO_PRIVACIDADE.curto);
  for (const [nome, html] of [["privacidade", PRIVACIDADE], ["diagnostico", DIAGNOSTICO]]) {
    assert.doesNotMatch(html, /aviso-v[12345]\b/, nome);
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
  // A entrada só resume (pedido do responsável em 10/12/2026): o aviso de
  // que uma escola pode refletir uma única pessoa fica no aviso curto, que o
  // formulário mostra antes da identificação (AVISO_PADRAO, conferido acima
  // contra AVISO_PRIVACIDADE.curto), e na página do aviso. Por isso a
  // entrada também não pode prometer anonimato.
  assert.doesNotMatch(textoDe(ENTRADA), /nunca individualmente|de forma consolidada|anônim|sem nome nem e-mail/i);
});

test("aviso: sem pendência institucional e com os dados oficiais do Grupo Alun", () => {
  // A v5 tirou os seis "[a confirmar…]" e a faixa "em validação". Os dados
  // do controlador e o canal vêm da Política de Privacidade do Grupo Alun
  // (v1.0, 24/03/2026); a base legal é decisão deste projeto.
  const texto = textoDe(PRIVACIDADE);
  assert.doesNotMatch(PRIVACIDADE, /a confirmar|class="pend"|\.pend\b|doc-pend|em validação|aprovação institucional|Prazos propostos/i);
  assert.match(texto, /AOVS Sistemas de Informática S\.A\./);
  assert.match(texto, /CNPJ 05\.555\.382\/0001-33/);
  assert.match(texto, /Rua Vergueiro, 3\.195, conjunto 133, Vila Mariana, São Paulo\/SP, CEP 04101-300/);
  // O canal aparece como link nas seções 01 (encarregado) e 10 (contato).
  assert.equal((PRIVACIDADE.match(/<a href="mailto:privacidade@alura\.com\.br">privacidade@alura\.com\.br<\/a>/g) || []).length, 2);
  assert.match(texto, /Legítimo interesse \(art\. 7º, IX, da LGPD\)/);
  assert.match(texto, /região de São Paulo, no Brasil/);
  assert.match(texto, /oposição ao tratamento/);
  assert.match(texto, /Autoridade Nacional de Proteção de Dados \(ANPD\)/);
  // A política geral do grupo é complementar e não amplia este aviso.
  assert.match(texto, /se houver diferença entre os dois, prevalece este aviso/);
  assert.ok(PRIVACIDADE.includes('href="https://www.fiap.com.br/politica-de-privacidade/"'));
});

test("aviso v6: não promete mais do que o sistema faz", () => {
  // Correções da revisão da v5. Cada uma amarra o texto a um fato do código
  // ou da infraestrutura; se o fato mudar, mude o texto e suba a versão.
  const texto = textoDe(PRIVACIDADE);
  // retencao.js só tira o vínculo das submissões: elas ficam, sem prazo.
  assert.match(texto, /Respostas individuais, já sem nome, e-mail nem vínculo com você \(escola, respostas e data de envio\)/);
  assert.match(texto, /sem prazo definido, para comparação entre edições/);
  // A rotina só apaga o Firestore: provedor de e-mail e logs ficam de fora,
  // e "no Brasil" vale só para o banco.
  assert.doesNotMatch(texto, /os dados guardados ficam no Brasil/);
  assert.match(texto, /o banco de dados desta atividade fica no Brasil/);
  assert.match(texto, /Os prazos abaixo valem para o banco de dados desta atividade/);
  assert.match(texto, /Cópias guardadas pelo provedor de e-mail e registros técnicos de acesso seguem a política desses fornecedores e não são apagados por esta rotina/);
  // As páginas são servidas pelo GitHub Pages.
  assert.match(texto, /Hospedagem das páginas: GitHub Pages/);
  // As cópias em `mail` (envios.js) levam nome, e-mail e anexo em claro.
  assert.doesNotMatch(texto, /(^|\. )Nome e e-mail são guardados cifrados/);
  assert.match(texto, /A exceção são as cópias das comunicações enviadas por e-mail \(seção 08\)/);
  // A política geral do grupo não amplia finalidades nem compartilhamento.
  assert.match(texto, /que não amplia as finalidades da seção 03 nem o uso compartilhado descrito na seção 06/);
});

test("CSP: o hash do script inline de /caixa/ e /caixa/diagnostico/ confere", () => {
  for (const [nome, html] of [["caixa/index.html", ENTRADA], ["caixa/diagnostico/index.html", DIAGNOSTICO]]) {
    assert.deepEqual(hashesDaCsp(html), [hashDoScriptInline(html)], nome);
  }
});

test("front: a referência EUA não leva mais asterisco nem 'fonte não verificada' (11/12/2026)", () => {
  const semComentarios = (arq) =>
    fs.readFileSync(arq, "utf8").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|\s)\/\/[^\n]*/g, "$1");
  for (const arq of ["admin.js", "telao.js", "graficos.js"]) {
    const t = semComentarios(path.join(CAIXA, "assets", arq));
    assert.doesNotMatch(t, /EUA\*|fonte não verificada|EduCorp|material de 2025/, arq);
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
