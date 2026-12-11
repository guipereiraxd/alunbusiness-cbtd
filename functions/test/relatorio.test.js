"use strict";

// Relatório consolidado em PDF (src/relatorio): o gerador de HTML é puro e
// roda sempre; a impressão de verdade (Chrome do Puppeteer) roda quando o
// Chrome está instalado em node_modules/.puppeteer_cache e é pulada se não.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const AG = require("../src/motor/agregacao");
const { montarVisao } = require("../src/motor/visao");
const { pontuar, PONTUACAO_ATUAL } = require("../src/motor/pontuacao");
const REC = require("../src/motor/recomendacoes");
const Q = require("../src/conteudo/questionario");
const { PRATICAS_ATUAL } = require("../src/conteudo/praticas");
const { SEMENTES, NOTA_BR, NOTA_EUA, NOTA_MODELO } = require("../src/conteudo/benchmarks");
const ROI = require("../src/conteudo/roi");
const { ESCOLAS_OFICIAIS, ESCOLA_OUTRAS_ID } = require("../src/conteudo/escolas");
const { gerarHtml, pessoasAbaixoDe, VERSAO_RELATORIO } = require("../src/relatorio/gerador");
const { proximosAjustes, descreverProblemas } = require("../src/relatorio/medicao");
const { recursosDoDocumento } = require("../src/relatorio/pdf");

// ---------------------------------------------------------------- dados

const QV = Q.QUESTIONARIOS[Q.QUESTIONARIO_ATUAL];

function prng(semente) {
  let a = semente >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function submissao(escolaId, pts) {
  const sel = {};
  QV.perguntas.forEach((p, i) => {
    sel[p.codigo] = p.opcoes.find((o) => o.pontos === pts[i]).id;
  });
  const r = pontuar(Q.QUESTIONARIO_ATUAL, sel);
  assert.equal(r.ok, true);
  return { escolaId, respostas: r.respostas, total: r.total, nivel: r.nivel, valida: true };
}

// As 15 escolas oficiais (com "Outras"): de 1 a 9 respostas cada, uma escola
// sem resposta e "Outras" com 2.
function submissoesOficiais(semente = 7) {
  const rnd = prng(semente);
  const subs = [];
  ESCOLAS_OFICIAIS.forEach((e, i) => {
    if (i === 3) return; // sem respostas
    const n = e.id === ESCOLA_OUTRAS_ID ? 2 : 1 + (i % 9);
    const base = 1.4 + (i % 5) * 0.5;
    for (let k = 0; k < n; k += 1) {
      subs.push(submissao(e.id, Array.from({ length: 10 }, () => Math.min(4, Math.max(1, Math.round(base + (rnd() - 0.5) * 2))))));
    }
  });
  return subs;
}

function roiPublicado(extra = {}) {
  return { ...structuredClone(ROI.SEMENTE_CALCULADORA), status: "publicado", responsavel: "uid-teste", aprovadoEm: "2026-12-08T12:00:00Z", ...extra };
}

function visao({ status = "encerrada", modo = "anonimo", titulo = "Qual é o próximo nível da educação corporativa da Caixa?", rotulos = {}, roiModelo = roiPublicado(), subs = submissoesOficiais(), bm = [SEMENTES[0], SEMENTES[1]] } = {}) {
  const escolas = ESCOLAS_OFICIAIS.map((e, i) => ({ id: e.id, rotulo: rotulos[e.id] || e.nome, codigo: String.fromCharCode(65 + ((i * 7) % 15)), ordem: e.ordem }));
  return montarVisao({
    sessao: {
      id: "ses_relatorio1",
      titulo,
      data: "2026-12-01",
      status,
      demo: false,
      escolas,
      versoes: {
        questionario: Q.QUESTIONARIO_ATUAL,
        pontuacao: PONTUACAO_ATUAL,
        praticas: PRATICAS_ATUAL,
        recomendacao: REC.RECOMENDACAO_ATUAL,
        benchmarks: { br: bm[0].id, eua: bm[1].id },
        roi: roiModelo.id,
      },
      privacidade: { modo, nominalPermitido: modo === "nominal" },
      metaPublico: null,
    },
    agregado: { revisao: 4, ...AG.agregar(subs) },
    benchmarks: { br: bm[0], eua: bm[1] },
    roiModelo,
    papel: "admin",
    agora: new Date("2026-12-01T21:30:00Z"),
  });
}

const fichas = (html) => [...html.matchAll(/data-ajuste="ficha:([^"]+)"/g)].map((m) => m[1]);
// Texto visível: sem o <head> (CSS e título) e sem as tags.
const semTags = (html) => html.replace(/<head>[\s\S]*?<\/head>/, " ").replace(/<[^>]+>/g, " ");

// ---------------------------------------------------------------- gerador

test("relatório: HTML sem script e sem rede (CSP, fontes e logos só como data:)", () => {
  const V = visao();
  const r = gerarHtml(V, { recursos: { fontes: { 400: "data:font/ttf;base64,AAAA", 500: "data:font/ttf;base64,AAAA", 600: "data:font/ttf;base64,AAAA", 700: "data:font/ttf;base64,AAAA" }, logoAlun: "data:image/png;base64,AAAA", logoCaixa: "data:image/svg+xml;base64,AAAA" } });
  assert.match(r.html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:">/);
  assert.equal((r.html.match(/@font-face/g) || []).length, 4);
  assert.ok(!/<script/i.test(r.html));
  assert.ok(!/\son[a-z]+\s*=/i.test(r.html), "sem atributos de evento");
  for (const m of r.html.matchAll(/\b(?:src|href)\s*=\s*"([^"]*)"/gi)) assert.ok(m[1].startsWith("data:"), m[0].slice(0, 60));
  for (const m of r.html.matchAll(/url\(\s*["']?([^"')]*)/gi)) assert.ok(m[1].startsWith("data:"), m[0].slice(0, 60));
  assert.ok(!/@import|fonts\.googleapis|file:\/\//i.test(r.html));
  assert.equal(r.versao, VERSAO_RELATORIO);
  assert.equal(r.paginas, (r.html.match(/<section class="pag/g) || []).length);
  // Nada do mock-up.
  assert.ok(!/mock-?up|dados sintéticos|selo-mock|capa-aviso/i.test(r.html));
});

test("relatório: texto digitado no admin (título, escola, modelo de valor) sai escapado", () => {
  const X = `"><img src=x onerror=alert(1)><script>alert(2)</script>`;
  const roi = roiPublicado({
    rotulo: `Modelo ${X}`,
    fonte: `Fonte ${X}`,
    modeloOrigem: `Origem ${X}`,
    aviso: `Aviso ${X}`,
    premissas: [`Premissa ${X}`],
    referencias: [{ programa: `P ${X}`, contexto: `C ${X}`, retorno: `R ${X}`, fonte: `F ${X}` }],
  });
  roi.niveis = roi.niveis.map((n) => ({ ...n, unidade: `x${X}`, periodo: `em 1 ano ${X}`, premissas: `Premissa ${X}` }));
  const rotulos = Object.fromEntries(ESCOLAS_OFICIAIS.map((e) => [e.id, `${e.nome} ${X}`]));
  for (const modo of ["anonimo", "nominal"]) {
    const V = visao({ modo, titulo: `Sessão ${X}`, rotulos, roiModelo: roi });
    assert.equal(V.roi.modelo.numerico, true, "modelo publicado: faixas numéricas no relatório");
    const { html } = gerarHtml(V, {});
    assert.ok(!html.includes("<img src=x"), modo);
    assert.ok(!html.includes("<script>"), modo);
    assert.ok(!/<[a-z]+[^>]*\sonerror=/i.test(html), `${modo}: nenhum atributo de evento`);
    assert.ok(html.includes("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;&lt;script&gt;"), `${modo}: o texto aparece, escapado`);
  }
});

test("relatório: 'Resultados parciais' só com a sessão aberta", () => {
  for (const [status, parcial] of [["aberta", true], ["encerrada", false], ["arquivada", false]]) {
    const { html } = gerarHtml(visao({ status }), {});
    assert.equal(/Resultados parciais/.test(html), parcial, status);
    assert.equal(/resultados parciais/.test(semTags(html).replace(/Resultados parciais/g, "")), parcial, `${status}: rodapé`);
  }
});

test("relatório: 'dados até' segue o retrato pedido e 'gerado em' a hora da geração", () => {
  const V = visao();
  const { html } = gerarHtml(V, { retratoEm: "2026-12-01T21:05:00Z" });
  const txt = semTags(html);
  assert.match(txt, /dados até 18h05/);
  const notas = txt.replace(/\s+/g, " ");
  assert.match(notas, /Dados até 01\/12\/2026, 18h05\./);
  // Revisão do agregado e modelo do relatório são do momento da geração, não
  // "congelados na sessão".
  assert.match(notas, /Relatório gerado em 01\/12\/2026, 18h30, com o agregado na revisão 4 \(modelo do relatório\s*rel-v2\s*\)\./);
  const congeladas = notas.slice(notas.indexOf("Versões congeladas na sessão:"), notas.indexOf("Dados até 01/12"));
  assert.ok(congeladas.length > 20 && !congeladas.includes("rel-v2"), congeladas);
  assert.ok(!/Retrato do agregado/.test(notas));
  const sem = semTags(gerarHtml(V, {}).html);
  assert.match(sem, /dados até 18h30/, "sem retrato (sessão aberta): a própria geração");
});

test("relatório: 'Outras' fica na tabela e no mapa; no nominal não ganha ficha", () => {
  const nominal = gerarHtml(visao({ modo: "nominal" }), {}).html;
  const fN = fichas(nominal);
  assert.ok(!fN.includes(ESCOLA_OUTRAS_ID), "sem ficha de Outras");
  assert.ok(fN.length >= 13);
  const paginasDo = (html, tipo) => html.split("<section").filter((p) => p.includes(`data-tipo="${tipo}"`)).join("");
  assert.match(paginasDo(nominal, "escolas"), /class="esc-nome">Outras/, "Outras na tabela");
  assert.match(paginasDo(nominal, "mapa"), /class="hm-esc">Outras/, "Outras no mapa de calor");
  // O motor põe "Outras" por último: a nota da tabela diz isso no nominal.
  assert.match(semTags(nominal).replace(/\s+/g, " "), /Escolas em ordem de nome, com “Outras” por último\./);

  // Anônimo: tirar a ficha entregaria qual letra é "Outras"; todas ficam.
  const V = visao({ modo: "anonimo" });
  const anon = gerarHtml(V, {}).html;
  const elegiveis = V.escolas.filter((e) => e.status === "elegivel").map((e) => e.chave);
  assert.deepEqual([...new Set(fichas(anon))].sort(), [...elegiveis].sort());
  for (const e of ESCOLAS_OFICIAIS) {
    assert.ok(!anon.includes(e.id), `anônimo sem id ${e.id}`);
    assert.ok(!semTags(anon).includes(e.nome), `anônimo sem o nome ${e.nome}`);
  }
});

test("relatório: textos do algoritmo e do selo saem das constantes do motor", () => {
  assert.equal(pessoasAbaixoDe(2), "uma única pessoa");
  assert.equal(pessoasAbaixoDe(3), "uma ou duas pessoas");
  assert.equal(pessoasAbaixoDe(6), "até cinco pessoas");
  assert.equal(pessoasAbaixoDe(30), "até 29 pessoas");
  const V = visao();
  const txt = semTags(gerarHtml(V, {}).html).replace(/\s+/g, " ");
  const corte = REC.CORTE_N4.toFixed(1).replace(".", ",");
  assert.ok(txt.includes(corte), `corte ${corte} no texto`);
  assert.ok(txt.includes(pessoasAbaixoDe(V.sessao.amostraLimitadaAbaixoDe)));
  assert.ok(txt.includes(`modelo do relatório ${VERSAO_RELATORIO}`));
  // Nenhum "10" fixo sobre o número de dimensões que não venha do questionário.
  assert.equal(V.dimensoes.colunas.length, Q.CODIGOS.length);
});

test("relatório: logo da Caixa só quando passado (marca aprovada); sem logo da Alun, o nome em texto", () => {
  const V = visao();
  const com = gerarHtml(V, { recursos: { logoCaixa: "data:image/svg+xml;base64,AAAA", logoAlun: "data:image/png;base64,AAAA" } }).html;
  assert.ok(com.includes('alt="Caixa"'));
  const sem = gerarHtml(V, { recursos: { logoAlun: "data:image/png;base64,AAAA" } }).html;
  assert.ok(!sem.includes('alt="Caixa"'));
  assert.ok(sem.includes('alt="Alun Business"'));
  const nada = gerarHtml(V, {}).html;
  assert.ok(nada.includes('class="logo-alun-txt"'));
});

test("relatório: modelo de valor qualitativo não promete faixas que o arquivo nunca terá", () => {
  const { html } = gerarHtml(visao({ status: "arquivada", roiModelo: structuredClone(ROI.SEMENTE_ROI) }), {});
  const txt = semTags(html).replace(/\s+/g, " ");
  assert.ok(!/aparecem depois/.test(txt));
  assert.match(txt, /O modelo de valor desta sessão não tem faixas numéricas publicadas; por isso este relatório mostra só a natureza do valor de cada nível\./);
});

test("relatório: o logo da Caixa só entra no documento com a marca aprovada (true, não só verdadeiro)", () => {
  assert.equal(recursosDoDocumento(false).logoCaixa, null);
  assert.equal(recursosDoDocumento(undefined).logoCaixa, null);
  assert.equal(recursosDoDocumento("true").logoCaixa, null);
  assert.match(recursosDoDocumento(true).logoCaixa, /^data:image\/svg\+xml;base64,/);
  const r = recursosDoDocumento(false);
  assert.match(r.logoAlun, /^data:image\/png;base64,/);
  assert.deepEqual(Object.keys(r.fontes).sort(), ["400", "500", "600", "700"]);
});

test("relatório: sessão sem respostas sai com a página de espera, sem fichas", () => {
  const { html, paginas } = gerarHtml(visao({ status: "aberta", subs: [] }), {});
  assert.ok(paginas >= 2);
  assert.match(html, /Sessão sem respostas válidas/);
  assert.equal(fichas(html).length, 0);
});

// ---------------------------------------------------------------- medição

test("relatório: laço de ajuste reduz escolas por página e adensa a ficha até o limite", () => {
  const r = { porPagina: { escolas: 7.6, mapa: 11 } };
  const a1 = proximosAjustes([{ p: 5, aj: "escolas", t: "baixo" }, { p: 9, aj: "ficha:B", t: "baixo" }], r, { porPagina: {}, fichas: {} });
  assert.deepEqual(a1, { porPagina: { escolas: 7 }, fichas: { B: 1 } });
  assert.equal(proximosAjustes([{ p: 3, aj: null, t: "baixo" }, { p: 4, aj: "escolas", t: "corte" }], r, a1), null, "sem ajuste possível");
  let aj = { porPagina: {}, fichas: { B: 4 } };
  assert.equal(proximosAjustes([{ p: 9, aj: "ficha:B", t: "baixo" }], r, aj), null, "ficha no nível máximo");
  aj = proximosAjustes([{ p: 6, aj: "mapa", t: "baixo" }], { porPagina: { mapa: 1 } }, { porPagina: {}, fichas: {} });
  assert.equal(aj, null, "uma escola por página é o mínimo");
  assert.deepEqual(descreverProblemas([{ p: 2, t: "corte" }, { p: 2, t: "baixo" }, { p: 7, t: "corte" }]), ["página 2: corte, baixo", "página 7: corte"]);
});

// ---------------------------------------------------------------- Chrome

function chromeInstalado() {
  const cache = path.join(__dirname, "..", "node_modules", ".puppeteer_cache", "chrome");
  try {
    return fs.readdirSync(cache).length > 0;
  } catch (_) {
    return false;
  }
}

test("relatório: PDF de verdade (Chrome), só Fira Sans, sem página estourada", { skip: !chromeInstalado() && "Chrome do Puppeteer não instalado", timeout: 180000 }, async () => {
  const { gerarPdf, fecharNavegador } = require("../src/relatorio/pdf");
  try {
    for (const modo of ["anonimo", "nominal"]) {
      const r = await gerarPdf(visao({ modo }), { logoCaixa: true, retratoEm: "2026-12-01T21:05:00Z" });
      assert.equal(r.pdf.subarray(0, 5).toString(), "%PDF-", modo);
      assert.deepEqual(r.avisos, [], `${modo}: medição sem problemas`);
      assert.ok(r.paginas >= 20 && r.paginas <= 30, `${modo}: ${r.paginas} páginas`);
      const bruto = r.pdf.toString("latin1");
      const fontes = new Set([...bruto.matchAll(/\/BaseFont\s*\/[A-Z]{6}\+([A-Za-z0-9-]+)/g)].map((m) => m[1]));
      assert.ok(fontes.size > 0, `${modo}: fontes embutidas`);
      for (const f of fontes) assert.match(f, /^FiraSans-/, `${modo}: fonte ${f}`);
    }
  } finally {
    await fecharNavegador();
  }
});

test("relatório: fontes dos benchmarks nomeadas (pesquisas de 2026), sem asterisco nem modelo anterior", () => {
  const v2 = [SEMENTES.find((x) => x.id === "br-alun-2026-v2"), SEMENTES.find((x) => x.id === "eua-bersin-2026-v2")];
  for (const bm of [[SEMENTES[0], SEMENTES[1]], v2]) {
    const txt = semTags(gerarHtml(visao({ bm })).html).replace(/\s+/g, " ");
    // Sem "i": o id antigo `br-educorp-v1` segue nas versões congeladas das
    // sessões que congelaram a v1, e a calculadora de ROI (outro assunto)
    // tem a própria "nomenclatura anterior".
    assert.doesNotMatch(txt, /EUA\*|\* Refer|material de 2025|modelo anterior|usam a nomenclatura anterior|EduCorp|FIAP|[Nn]ão verificad/);
    // Resumo: nota de rodapé com as duas fontes, na ordem das séries.
    assert.match(txt, /Benchmarks: Brasil — pesquisa Alun Business, 2026; EUA — The Josh Bersin Company, 2026\. A comparação é contextual \(página 4\)\./);
    assert.match(txt, /na referência EUA, \d+%/);
    assert.match(txt, /\(comparação contextual; fontes na página 4\)\./);
    // Página Benchmark: subtítulo, leitura e notas "Como ler" (só o trecho
    // da página: as duas frases também estão nas notas metodológicas).
    assert.match(txt, /comparada com as referências do Brasil e dos EUA\./);
    assert.match(txt, /da referência EUA \(\d+%\)/);
    const ini = txt.indexOf("Como ler ");
    const comoLer = txt.slice(ini, txt.indexOf("Diagnóstico de Maturidade em Educação Corporativa · Relatório consolidado", ini));
    assert.ok(ini > 0 && comoLer.length < 1200, comoLer.slice(0, 200));
    assert.ok(comoLer.startsWith(`Como ler ${NOTA_BR} ${NOTA_EUA} ${NOTA_MODELO} `), comoLer);
    // Notas metodológicas: o texto do usuário no lugar das notas antigas.
    assert.ok(txt.includes(`${NOTA_EUA} ${NOTA_BR}`), "EUA e depois Brasil, como antes");
  }
  // Versões congeladas: a v2 aparece com o id novo.
  const notas = semTags(gerarHtml(visao({ bm: v2 })).html).replace(/\s+/g, " ");
  assert.match(notas, /benchmark Brasil\s*br-alun-2026-v2/);
  assert.match(notas, /referência EUA\s*eua-bersin-2026-v2/);
  // Só uma referência: subtítulo no singular, com o país.
  const soBr = visao();
  soBr.benchmark.series = soBr.benchmark.series.map((x) => (x.id === "eua" ? { ...x, percentuais: null } : x));
  soBr.benchmark.agrupado = { baixo: { ...soBr.benchmark.agrupado.baixo, eua: null }, alto: { ...soBr.benchmark.agrupado.alto, eua: null } };
  const tBr = semTags(gerarHtml(soBr).html).replace(/\s+/g, " ");
  assert.match(tBr, /comparada com a referência do Brasil\./);
  assert.match(tBr, /Benchmarks: Brasil — pesquisa Alun Business, 2026\. A comparação/);
});
