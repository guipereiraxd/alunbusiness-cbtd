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
const { pontuar, obterRegra } = require("../src/motor/pontuacao");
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

// As versões vão por extenso, nunca pelas constantes "atuais" do código: o
// mesmo modelo de relatório (rel-v2) descreve a regra congelada na sessão.
// - REF_V1: a referência de sempre (q-caixa-v2 com pont-v1), a das sessões
//   de 11/12/2026 e da que estava aberta em 14/12/2026. É o padrão de todos
//   os casos abaixo; o relatório dela não pode mudar.
// - REF_V2: q-caixa-v3 com pont-v2 (média com pesos, régua de três quartos).
const REF_V1 = Object.freeze({ questionario: "q-caixa-v2", pontuacao: "pont-v1" });
const REF_V2 = Object.freeze({ questionario: "q-caixa-v3", pontuacao: "pont-v2" });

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

// A submissão como publico.js grava: `totalPesos` só em sessão com pesos.
function submissao(escolaId, pts, ref = REF_V1) {
  const regra = obterRegra(ref.pontuacao);
  const sel = {};
  Q.QUESTIONARIOS[ref.questionario].perguntas.forEach((p, i) => {
    sel[p.codigo] = p.opcoes.find((o) => o.pontos === pts[i]).id;
  });
  const r = pontuar(ref.questionario, sel, regra);
  assert.equal(r.ok, true);
  const s = { escolaId, respostas: r.respostas, total: r.total, nivel: r.nivel, valida: true };
  if (regra.comPesos) s.totalPesos = r.totalPesos;
  return s;
}

// As 15 escolas oficiais (com "Outras"): de 1 a 9 respostas cada, uma escola
// sem resposta e "Outras" com 2.
function submissoesOficiais(semente = 7, ref = REF_V1) {
  const rnd = prng(semente);
  const subs = [];
  ESCOLAS_OFICIAIS.forEach((e, i) => {
    if (i === 3) return; // sem respostas
    const n = e.id === ESCOLA_OUTRAS_ID ? 2 : 1 + (i % 9);
    const base = 1.4 + (i % 5) * 0.5;
    for (let k = 0; k < n; k += 1) {
      subs.push(submissao(e.id, Array.from({ length: 10 }, () => Math.min(4, Math.max(1, Math.round(base + (rnd() - 0.5) * 2)))), ref));
    }
  });
  return subs;
}

function roiPublicado(extra = {}) {
  return { ...structuredClone(ROI.SEMENTE_CALCULADORA), status: "publicado", responsavel: "uid-teste", aprovadoEm: "2026-12-08T12:00:00Z", ...extra };
}

function visao({ ref = REF_V1, status = "encerrada", modo = "anonimo", titulo = "Qual é o próximo nível da educação corporativa da Caixa?", rotulos = {}, roiModelo = roiPublicado(), subs = submissoesOficiais(7, ref), bm = [SEMENTES[0], SEMENTES[1]] } = {}) {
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
        questionario: ref.questionario,
        pontuacao: ref.pontuacao,
        praticas: PRATICAS_ATUAL,
        recomendacao: REC.RECOMENDACAO_ATUAL,
        benchmarks: { br: bm[0].id, eua: bm[1].id },
        roi: roiModelo.id,
      },
      privacidade: { modo, nominalPermitido: modo === "nominal" },
      metaPublico: null,
    },
    agregado: { revisao: 4, ...AG.agregar(subs, obterRegra(ref.pontuacao)) },
    benchmarks: { br: bm[0], eua: bm[1] },
    roiModelo,
    papel: "admin",
    agora: new Date("2026-12-01T21:30:00Z"),
  });
}

const fichas = (html) => [...html.matchAll(/data-ajuste="ficha:([^"]+)"/g)].map((m) => m[1]);
// Texto visível: sem o <head> (CSS e título) e sem as tags.
const semTags = (html) => html.replace(/<head>[\s\S]*?<\/head>/, " ").replace(/<[^>]+>/g, " ");
// As páginas de um tipo ("modelo", "mapa", "ficha"…), ainda em HTML.
const paginasDo = (html, tipo) => html.split("<section").filter((p) => p.includes(`data-tipo="${tipo}"`)).join("");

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
  // O limite "abaixo do nível 4" vem da escala da sessão (3,5 na pont-v1).
  assert.equal(V.escala.corteRecomendacao, 3.5);
  assert.ok(txt.includes(`até ${["zero", "uma", "duas", "três"][REC.MAX_PRIORIDADES]} dimensões com média abaixo de 3,5, da menor para a maior`), "regra das prioridades com o corte da sessão");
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

// ---------------------------------------------------------------- régua da sessão

const texto = (V, op = {}) => semTags(gerarHtml(V, op).html).replace(/\s+/g, " ");
// Falha mostrando só o trecho encontrado (o relatório inteiro tem dezenas de páginas).
function ausente(txt, re, rotulo) {
  const m = re.exec(txt);
  assert.ok(m === null, m ? `${rotulo}: achou "${txt.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60)}"` : rotulo);
}
// A cor do nível na rampa do relatório (gerador.js, RAMPA).
const COR_NIVEL = { 1: "#8099FF", 2: "#4166FF", 3: "#012AD3", 4: "#001364" };
const ESCOLA_1 = ESCOLAS_OFICIAIS[0].id;
// Uma escola só, com as respostas dadas (uma lista de 10 pontos por pessoa).
const visaoDe = (ref, respostas) => visao({ ref, subs: respostas.map((pts) => submissao(ESCOLA_1, pts, ref)) });

test("relatório pont-v1: régua, faixas, cálculo e recomendações com os textos de sempre", () => {
  const V = visao();
  assert.equal(V.escala.pontuacao, "pont-v1");
  const { html } = gerarHtml(V, {});
  const txt = semTags(html).replace(/\s+/g, " ");
  assert.ok(txt.includes("Cada participante responde a 10 perguntas, uma por dimensão, escolhendo a alternativa que descreve a prática real da sua escola. Cada alternativa vale de 1 a 4 e todas as dimensões têm o mesmo peso. A média de 1 a 4 define o nível, com cortes em 1,5, 2,5 e 3,5. A média de uma escola considera todas as respostas dela; a da Caixa, todas as respostas da sessão."));
  for (const faixa of ["Média de 1,00 a 1,49", "Média de 1,50 a 2,49", "Média de 2,50 a 3,49", "Média de 3,50 a 4,00"]) assert.ok(txt.includes(faixa), faixa);
  // Régua e marcas de corte, caractere por caractere como no rel-v2 de 11/12.
  assert.ok(html.includes('<div class="regua"><span style="left:0">1</span><span style="left:16.67%">1,5</span><span style="left:50%">2,5</span><span style="left:83.33%">3,5</span><span style="left:100%">4</span></div>'));
  assert.ok(html.includes('<i class="corte" style="left:16.666666666666664%"></i><i class="corte" style="left:50%"></i><i class="corte" style="left:83.33333333333334%"></i>'));
  assert.match(txt, /: média \d,\d\d de 4, com 58 respostas de 14 escolas\./);
  assert.ok(txt.includes("Média de todas as respostas (cada pessoa conta uma vez)."));
  assert.ok(txt.includes("Desvio padrão das médias individuais, na escala de 1 a 4."));
  assert.ok(txt.includes("Nomes das dimensões na página 3."));
  assert.ok(txt.includes("Média de 1 a 4, nível e distribuição das pessoas por nível."));
  // Nada da régua nova nem dos pesos.
  ausente(txt, /com pesos|peso[ \u00a0]\d|A nota geral|começa em|Média de 1,75|Média de 2,75|Média de 3,75|média abaixo de 3,75/, "pont-v1 sem a régua nova");
  ausente(html, /<span style="left:[^"]*">(1,75|2,75|3,75)<\/span>|transform:translateX\(-100%\)"/, "pont-v1 sem as marcas novas na régua");
  ausente(html.slice(html.indexOf("</head>")), /hm-peso|perfil--pesos|perfil-peso/, "pont-v1 sem as classes do peso");
});

test("relatório pont-v2: 'Como a nota é calculada', faixas e régua saem da escala da sessão", () => {
  const V = visao({ ref: REF_V2 });
  assert.equal(V.escala.pontuacao, "pont-v2");
  assert.deepEqual(V.versoes.questionario, "q-caixa-v3");
  const { html, versao } = gerarHtml(V, {});
  assert.equal(versao, "rel-v2", "o modelo do relatório não muda: muda a regra da sessão");
  const txt = semTags(html).replace(/\s+/g, " ");
  const modelo = semTags(paginasDo(html, "modelo")).replace(/\s+/g, " ");
  const como = modelo.slice(modelo.indexOf("Como a nota é calculada"), modelo.indexOf("As 10 dimensões"));
  assert.equal(
    como.trim(),
    "Como a nota é calculada Cada participante responde a 10 perguntas, uma por dimensão, escolhendo a alternativa que descreve a prática real da sua escola. " +
      "Cada alternativa vale de 1 a 4. A nota geral é a média das dez dimensões com pesos. Mensuração de impacto (Q10) tem peso 3. " +
      "Papel estratégico e performance (Q01), Competências críticas e velocidade (Q02), Aprendizagem no fluxo de trabalho (Q03), Liderança comprometida (Q06) e Carreira, reconhecimento e mobilidade (Q07) têm peso 2. " +
      "As outras quatro têm peso 1. O nível 2 começa em 1,75, o nível 3 em 2,75 e o nível 4 em 3,75. " +
      "A média de uma escola considera todas as respostas dela; a da Caixa, todas as respostas da sessão."
  );
  ausente(como, /[—–]/, "sem travessão");
  ausente(como, /ponderad/i, "'ponderada' já quer dizer 'pelo número de respondentes'");
  for (const faixa of ["Média de 1,00 a 1,74", "Média de 1,75 a 2,74", "Média de 2,75 a 3,74", "Média de 3,75 a 4,00"]) assert.ok(modelo.includes(faixa), faixa);
  // Régua: marcas em 25%, 58,33% e 91,67% (a última ancorada por dentro, para não encostar no 4).
  assert.ok(html.includes('<div class="regua"><span style="left:0">1</span><span style="left:25%">1,75</span><span style="left:58.33%">2,75</span><span style="left:91.67%;transform:translateX(-100%)">3,75</span><span style="left:100%">4</span></div>'));
  assert.ok(html.includes('<i class="corte" style="left:25%"></i><i class="corte" style="left:58.333333333333336%"></i><i class="corte" style="left:91.66666666666666%"></i>'));
  // Regra das recomendações com o limite da sessão.
  assert.equal(V.escala.corteRecomendacao, 3.75);
  assert.ok(txt.includes("até três dimensões com média abaixo de 3,75, da menor para a maior"));
  // A média geral é dita "com pesos" onde aparece sozinha.
  assert.match(txt, /: média com pesos \d,\d\d de 4, com 58 respostas de 14 escolas\./);
  assert.ok(txt.includes("Média com pesos de todas as respostas (cada pessoa conta uma vez). Pesos das dimensões na página 3."));
  assert.ok(txt.includes("Nomes e pesos das dimensões na página 3."));
  // Nenhum texto da régua antiga sobra em nenhuma página.
  ausente(txt, /1,5, 2,5 e 3,5|todas as dimensões têm o mesmo peso|1,00 a 1,49|1,50 a 2,49|2,50 a 3,49|3,50 a 4,00|média abaixo de 3,5,/, "pont-v2 sem os textos da régua antiga");
  ausente(html, /<span style="left:[^"]*">(1,5|2,5|3,5)<\/span>|left:16\.6|left:83\.3/, "pont-v2 sem as marcas antigas");
  // "Ponderada" só no sentido que já tinha (pelo número de respondentes, nas
  // notas da VISAO), nunca para os pesos entre dimensões: nas páginas em que
  // o relatório fala da média e dos pesos a palavra não aparece.
  for (const tipo of ["resumo", "modelo", "escolas", "mapa", "prioridades", "ficha"]) ausente(semTags(paginasDo(html, tipo)), /ponderad/i, `pont-v2, página "${tipo}" sem 'ponderada'`);
  // As versões congeladas na página de notas são as da sessão.
  assert.match(txt, /questionário\s*q-caixa-v3 · pontuação\s*pont-v2/);
});

test("relatório pont-v2: o peso aparece junto do nome da dimensão no mapa de calor e na ficha", () => {
  const V = visao({ ref: REF_V2 });
  const { html } = gerarHtml(V, {});
  const pesos = { Q01: 2, Q02: 2, Q03: 2, Q04: 1, Q05: 1, Q06: 2, Q07: 2, Q08: 1, Q09: 1, Q10: 3 };
  assert.deepEqual(Object.fromEntries(V.dimensoes.colunas.map((c) => [c.codigo, c.peso])), pesos);
  const mapa = paginasDo(html, "mapa");
  const ficha = html.split("<section").find((p) => p.includes('data-tipo="ficha"'));
  for (const c of V.dimensoes.colunas) {
    assert.ok(mapa.includes(`<th class="hm-q"><b>${c.codigo} <i class="hm-peso">peso\u00a0${c.peso}</i></b><span>${c.titulo}</span></th>`), `mapa: ${c.codigo}`);
    assert.match(ficha, new RegExp(`<span class="perfil-q"><b>${c.codigo}</b> ${c.titulo}[^]*?</span><span class="perfil-peso">peso\u00a0${c.peso}</span>`), `ficha: ${c.codigo}`);
  }
  assert.ok(mapa.includes('<th class="hm-q hm-q--media"><b>Média</b><span>geral, com pesos</span></th>'));
  assert.ok(semTags(mapa).replace(/\s+/g, " ").includes("A média geral usa o peso indicado em cada dimensão; por isso não é a média simples das dez células."));
  assert.ok(ficha.includes('<div class="perfil perfil--pesos">'));
  assert.ok(ficha.includes("<span>Média por dimensão e peso na média geral</span>"));
  // A linha da régua da ficha tem a mesma coluna do peso, para alinhar.
  assert.ok(ficha.includes('<div class="perfil-linha perfil-linha--regua"><span class="perfil-q"></span><span class="perfil-peso"></span><div class="regua">'));
});

test("relatório pont-v2: nomes, pesos e cortes do texto vêm da VISAO, não de texto fixo", () => {
  const V = structuredClone(visao({ ref: REF_V2 }));
  // Outra distribuição de pesos e outros títulos, só na VISAO: o texto acompanha.
  V.dimensoes.colunas.forEach((c, i) => {
    c.titulo = `Dimensão ${i + 1}`;
    c.peso = i === 0 ? 5 : i < 3 ? 4 : 1;
  });
  const modelo = semTags(paginasDo(gerarHtml(V, {}).html, "modelo")).replace(/\s+/g, " ");
  assert.ok(modelo.includes("Dimensão 1 (Q01) tem peso 5. Dimensão 2 (Q02) e Dimensão 3 (Q03) têm peso 4. As outras sete têm peso 1."), modelo.slice(modelo.indexOf("Como a nota"), modelo.indexOf("As 10 dimensões")));
  ausente(modelo, /Mensuração de impacto \(Q10\) tem peso 3/, "texto fixo");
});

test("relatório: sem a escala da sessão o gerador recusa, em vez de adivinhar a régua", () => {
  const V = structuredClone(visao());
  delete V.escala;
  assert.throws(() => gerarHtml(V, {}), /escala de pontuação/);
  const W = structuredClone(visao());
  W.escala.pontuacao = "pont-v9";
  assert.throws(() => gerarHtml(W, {}), /escala de pontuação/);
});

test("relatório: nível e arredondamento da dimensão seguem a régua da sessão (2,60 e 2,746)", () => {
  // Cinco pessoas, Q01 com 3, 3, 3, 2 e 2: média 2,60 na dimensão. É nível 3
  // na pont-v1 (corte 2,5) e nível 2 na pont-v2 (corte 2,75).
  const cinco = [3, 3, 3, 2, 2].map((q1) => [q1, 3, 3, 3, 3, 3, 3, 3, 3, 3]);
  for (const [ref, nivel] of [[REF_V1, 3], [REF_V2, 2]]) {
    const V = visaoDe(ref, cinco);
    assert.equal(V.dimensoes.caixa.Q01, 2.6);
    const mapa = paginasDo(gerarHtml(V, {}).html, "mapa");
    assert.ok(mapa.includes(`<td class="hm-cel" style="background:${COR_NIVEL[nivel]};color:#FFFFFF">2,60</td>`), `${ref.pontuacao}: 2,60 com a cor do nível ${nivel}`);
  }
  // 71 pessoas, Q01 somando 195: média 2,7464… Na pont-v2 é nível 2 e não
  // pode aparecer como 2,75 (que já seria nível 3): sai 2,74. Na pont-v1 o
  // arredondamento comum não contradiz o nível 3.
  const muitas = Array.from({ length: 71 }, (_, i) => [i < 53 ? 3 : 2, 3, 3, 3, 3, 3, 3, 3, 3, 3]);
  for (const [ref, exibida, nivel] of [[REF_V1, "2,75", 3], [REF_V2, "2,74", 2]]) {
    const V = visaoDe(ref, muitas);
    assert.ok(Math.abs(V.dimensoes.caixa.Q01 - 195 / 71) < 1e-12);
    const mapa = paginasDo(gerarHtml(V, {}).html, "mapa");
    assert.ok(mapa.includes(`<td class="hm-cel" style="background:${COR_NIVEL[nivel]};color:#FFFFFF">${exibida}</td>`), `${ref.pontuacao}: ${exibida} no nível ${nivel}`);
  }
});

test("relatório pont-v2: o nível geral e a média são os da média com pesos", () => {
  // Perfil 3333333331 (referência da decisão de 14/12/2026): soma com pesos
  // 45, média 2,647…, nível 2 na pont-v2; na pont-v1, média 2,80, nível 3.
  const perfil = [[3, 3, 3, 3, 3, 3, 3, 3, 3, 1]];
  const v2 = visaoDe(REF_V2, perfil);
  assert.equal(v2.pulso.nivel, 2);
  assert.ok(Math.abs(v2.pulso.media - 45 / 17) < 1e-12);
  const t2 = texto(v2);
  assert.match(t2, /a Caixa está no nível 2, [^:]+: média com pesos 2,65 de 4, com 1 resposta de 1 escola\./);
  const v1 = visaoDe(REF_V1, perfil);
  assert.equal(v1.pulso.nivel, 3);
  assert.match(texto(v1), /a Caixa está no nível 3, [^:]+: média 2,80 de 4, com 1 resposta de 1 escola\./);
  // Q10 com média 1,00 é a dimensão mais frágil e a primeira prioridade nas duas regras.
  assert.equal(v2.recomendacoes.caixa.prioridades[0].dimensao, "Q10");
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

// Nas duas regras: a pont-v2 tem texto mais longo na página do modelo, uma
// coluna a mais na ficha e o peso no cabeçalho do mapa de calor.
for (const ref of [REF_V1, REF_V2]) {
  test(`relatório ${ref.pontuacao}: PDF de verdade (Chrome), só Fira Sans, sem página estourada`, { skip: !chromeInstalado() && "Chrome do Puppeteer não instalado", timeout: 180000 }, async () => {
    const { gerarPdf, fecharNavegador } = require("../src/relatorio/pdf");
    try {
      for (const modo of ["anonimo", "nominal"]) {
        const r = await gerarPdf(visao({ ref, modo }), { logoCaixa: true, retratoEm: "2026-12-01T21:05:00Z" });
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
}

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
