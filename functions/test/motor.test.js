"use strict";

// Testes do motor (conteúdo versionado + funções puras).
// Rodar: cd functions && node --test test/motor.test.js
//
// Cobrem os casos do DESIGN §10 que são do motor: fronteiras de pontuação,
// maiores restos, ponderada × igualitária, escolas com poucas respostas (sem
// número mínimo desde 09/12/2026: escola com 1 resposta aparece, total Caixa
// com todas as escolas com respostas, k legado ignorado), selo fixo de
// amostra limitada (1 ou 2 respostas; limite legado da sessão ignorado), modo anônimo,
// recomendações, ROI não numérico sem publicação e CSV contra injeção.
//
// Os textos esperados do instrumento q-caixa-v2 e das práticas C19–C28 estão
// repetidos aqui de propósito: o teste compara o código com a especificação
// aprovada, e não o código com ele mesmo.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const Q = require("../src/conteudo/questionario");
const NV = require("../src/conteudo/niveis");
const { NIVEIS, FUNDAMENTOS } = NV;
const PR = require("../src/conteudo/praticas");
const { SEMENTES, NOTA_MODELO, NOTA_BR, NOTA_EUA, validarPercentuais, sementeDoGrupo, sementePorId } = require("../src/conteudo/benchmarks");
const ROI = require("../src/conteudo/roi");
const { AVISO_PRIVACIDADE } = require("../src/conteudo/aviso");
const { PONTUACAO_ATUAL, nivelDaMedia, mediaExibicao, pontuar } = require("../src/motor/pontuacao");
const { maioresRestos, percentuaisExatos } = require("../src/motor/percentuais");
const AG = require("../src/motor/agregacao");
const { recomendar, RECOMENDACAO_ATUAL } = require("../src/motor/recomendacoes");
const { montarVisao } = require("../src/motor/visao");
const { AMOSTRA_LIMITADA_ABAIXO_DE, protegerAgregado } = require("../src/motor/protecao");
const { resumirSessao, compararSessoes } = require("../src/motor/historico");
const { celula, exportarAgregado, nomeArquivoCsv } = require("../src/motor/csv");

// ---------------------------------------------------------------- ajudantes

// Os testes deste arquivo até a seção "pont-v2 e q-caixa-v3" são a referência
// do q-caixa-v2 com a pont-v1 (a sessão de 11/12/2026 e a que está aberta):
// as versões vão por extenso, e não pelas constantes "atuais", para que uma
// versão nova no código não mude o que eles conferem.
const V2 = Q.QUESTIONARIOS["q-caixa-v2"];
const NOMES_ANTIGOS = ["Transacional & Essencial", "Estabelecida & Florescendo", "Compreensiva & Escalando", "Ágil & Indispensável"];
const uniforme = (v) => Array(10).fill(v);

function selecoes(pts) {
  const s = {};
  V2.perguntas.forEach((p, i) => {
    s[p.codigo] = p.opcoes.find((o) => o.pontos === pts[i]).id;
  });
  return s;
}

function submissao(escolaId, pts, extra = {}) {
  const r = pontuar("q-caixa-v2", selecoes(pts));
  assert.equal(r.ok, true);
  return { escolaId, respostas: r.respostas, total: r.total, nivel: r.nivel, valida: true, ...extra };
}

function repetir(n, escolaId, pts) {
  return Array.from({ length: n }, () => submissao(escolaId, pts));
}

// Vetor de 10 pontos (1–4) com a soma pedida.
function vetorComSoma(soma) {
  const v = uniforme(1);
  let resto = soma - 10;
  for (let i = 0; i < 10 && resto > 0; i++) {
    const add = Math.min(3, resto);
    v[i] += add;
    resto -= add;
  }
  return v;
}

// Nomes e ids reais propositalmente distintos de qualquer texto fixo do
// motor, para que a busca no JSON do modo anônimo seja conclusiva.
const ESCOLAS = [
  { id: "esc_q8w3m", rotulo: "Escola Temática de Varejo", codigo: "C", ordem: 1 },
  { id: "esc_z2k9p", rotulo: "Escola de Habitação e Infraestrutura", codigo: "A", ordem: 2 },
  { id: "esc_m5r7t", rotulo: "Escola de Tecnologia Bancária", codigo: "D", ordem: 3 },
  { id: "esc_b4n6x", rotulo: "Escola de Governança Pública", codigo: "B", ordem: 4 },
];
const [VAREJO, HABITACAO, TECNOLOGIA, GOVERNANCA] = ESCOLAS.map((e) => e.id);
const FRAGMENTOS_REAIS = ESCOLAS.flatMap((e) => [e.id, e.rotulo]).concat([
  "Varejo",
  "Habitação",
  "Bancária",
  "Governança Pública",
  "esc_",
]);

function sessaoBase(over = {}) {
  const { privacidade, ...resto } = over;
  return {
    id: "ses_teste00001",
    titulo: "Sessão de teste",
    data: "2026-12-10",
    status: "aberta",
    demo: true,
    escolas: ESCOLAS.map((e) => ({ ...e })),
    versoes: {
      questionario: "q-caixa-v2",
      pontuacao: "pont-v1",
      praticas: "prat-v2",
      recomendacao: "rec-v1",
      benchmarks: { br: "br-educorp-v1", eua: "eua-bersin-v1" },
      roi: "roi-v1",
    },
    // Sessão criada depois de 09/12/2026: sem k e sem limite do selo.
    privacidade: { modo: "anonimo", nominalPermitido: false, ...(privacidade || {}) },
    metaPublico: null,
    ...resto,
  };
}

const AGORA = new Date("2026-12-10T13:00:00Z");

function visaoDe(subs, over = {}, extra = {}) {
  return montarVisao({
    sessao: sessaoBase(over),
    agregado: { revisao: 3, ...AG.agregar(subs) },
    benchmarks: { br: SEMENTES[0], eua: SEMENTES[1] },
    roiModelo: ROI.SEMENTE_ROI,
    papel: "palestrante",
    emAndamento: 7,
    agora: AGORA,
    ...extra,
  });
}

function escolaPorChave(visao, chave) {
  return visao.escolas.find((e) => e.chave === chave);
}

// ---------------------------------------------------------------- conteúdo

describe("conteúdo versionado", () => {
  test("questionário v2: 10 perguntas × 4 alternativas, pontos 1–4", () => {
    assert.equal(Q.QUESTIONARIO_ATUAL, "q-caixa-v3");
    assert.deepEqual(Object.keys(Q.QUESTIONARIOS), ["q-caixa-v2", "q-caixa-v3"]);
    assert.equal(V2.perguntas.length, 10);
    assert.deepEqual(Q.CODIGOS, ["Q01", "Q02", "Q03", "Q04", "Q05", "Q06", "Q07", "Q08", "Q09", "Q10"]);
    for (const p of V2.perguntas) {
      assert.equal(p.opcoes.length, 4);
      assert.deepEqual(p.opcoes.map((o) => o.pontos).sort(), [1, 2, 3, 4]);
      assert.ok(p.titulo && p.enunciado);
    }
    assert.equal(Q.DIMENSOES.Q01, "Papel estratégico e performance");
    assert.equal(Q.DIMENSOES.Q09, "IA aplicada à aprendizagem");
    assert.equal(Q.DIMENSOES.Q10, "Mensuração de impacto");
  });

  test("ids de opção: 5 chars [a-z0-9], únicos e sem padrão que denuncie o nível", () => {
    const todas = V2.perguntas.flatMap((p) => p.opcoes);
    const ids = todas.map((o) => o.id);
    assert.equal(new Set(ids).size, 40);
    for (const id of ids) assert.match(id, /^[a-z0-9]{5}$/);
    // Nenhuma posição tem o mesmo caractere em todos os ids de um nível.
    for (const nivel of [1, 2, 3, 4]) {
      const doNivel = todas.filter((o) => o.pontos === nivel).map((o) => o.id);
      for (let pos = 0; pos < 5; pos++) {
        assert.ok(new Set(doNivel.map((id) => id[pos])).size > 1, `nível ${nivel} posição ${pos}`);
      }
      // E nenhum id carrega o próprio nível como dígito em todas as perguntas.
      assert.ok(!doNivel.every((id) => id.includes(String(nivel))), `nível ${nivel} como dígito`);
    }
  });

  test("paraPublico: sem pontos, opções fora da ordem N1→N4, versão desconhecida → null", () => {
    const pub = Q.paraPublico("q-caixa-v2");
    assert.equal(pub.id, "q-caixa-v2");
    assert.equal(pub.perguntas.length, 10);
    assert.ok(!JSON.stringify(pub).includes("pontos"));
    for (const p of pub.perguntas) {
      for (const o of p.opcoes) assert.deepEqual(Object.keys(o).sort(), ["id", "texto"]);
      const ids = p.opcoes.map((o) => o.id);
      assert.deepEqual(ids, ids.slice().sort());
    }
    // A ordem pública não coincide com N1..N4 em todas as perguntas.
    const igualAoNivel = pub.perguntas.filter((p, i) =>
      p.opcoes.every((o, j) => o.id === V2.perguntas[i].opcoes[j].id)
    );
    assert.ok(igualAoNivel.length < 10);
    assert.equal(Q.paraPublico("q-inexistente"), null);
    assert.deepEqual(Object.keys(Q.opcoesPorPergunta("q-caixa-v2")), Q.CODIGOS);
    assert.equal(Q.paraPublico("q-caixa-v1"), null);
  });

  test("conteúdo público não menciona o envio surpresa", () => {
    // A instrução mora em cada versão e sai em paraPublico; valem todas.
    const publico = JSON.stringify([Object.keys(Q.QUESTIONARIOS).map((id) => Q.paraPublico(id)), Q.TEXTO_CADASTRO, AVISO_PRIVACIDADE]);
    assert.ok(Object.keys(Q.QUESTIONARIOS).every((id) => Q.paraPublico(id).instrucao.length > 40));
    assert.doesNotMatch(publico, /certificad|certificate|envio agendado/i);
    for (const arq of ["questionario.js", "aviso.js"]) {
      const fonte = fs.readFileSync(path.join(__dirname, "..", "src", "conteudo", arq), "utf8");
      assert.doesNotMatch(fonte, /certificad|certificate|envio agendado/i, arq);
    }
  });

  test("níveis, fundamentos e aviso", () => {
    assert.deepEqual(NIVEIS.map((n) => n.nome), [
      "Treinamento Transacional",
      "Aprendizagem em Escala",
      "Desenvolvimento Integrado",
      "Aprendizado Ágil",
    ]);
    assert.equal(FUNDAMENTOS.length, 5);
    assert.equal(AVISO_PRIVACIDADE.versao, "aviso-v6");
    assert.match(AVISO_PRIVACIDADE.curto, /única pessoa/);
    assert.ok(Object.isFrozen(V2.perguntas[0].opcoes[0]));
  });

  test("práticas v3 (atual): P01–P38 + C01–C28 com dimensão e nível-alvo válidos", () => {
    assert.equal(PR.PRATICAS_ATUAL, "prat-v3");
    assert.deepEqual(Object.keys(PR.PRATICAS), ["prat-v2", "prat-v3"]);
    const lista = PR.PRATICAS[PR.PRATICAS_ATUAL];
    assert.equal(lista.filter((p) => p.origem === "lista38").length, 38);
    assert.equal(lista.filter((p) => p.origem === "complementar").length, 18);
    assert.equal(lista.filter((p) => p.origem === "complementar-2026").length, 10);
    assert.equal(new Set(lista.map((p) => p.id)).size, 66);
    for (const p of lista) {
      assert.ok(PR.CATEGORIAS.includes(p.categoria), p.id);
      assert.ok(Q.CODIGOS.includes(p.dimensao), p.id);
      assert.ok([2, 3, 4].includes(p.nivelAlvo), p.id);
      assert.match(p.texto, /^[A-ZÁÉÍÓÚÂÊÔÃÕÇ]/, p.id);
      // Nas P o PRD traz "Categoria: texto"; o prefixo não pode sobrar.
      if (p.id.startsWith("P")) assert.ok(!p.texto.includes(":"), `${p.id} sem prefixo de categoria`);
    }
    const p01 = lista.find((p) => p.id === "P01");
    assert.deepEqual(
      { categoria: p01.categoria, texto: p01.texto, dimensao: p01.dimensao, nivelAlvo: p01.nivelAlvo },
      { categoria: "Empoderamento", texto: "Líderes acolhem notícias desfavoráveis e alertas.", dimensao: "Q06", nivelAlvo: 2 }
    );
    assert.deepEqual(Object.keys(PR.ACOES), Q.CODIGOS);
    assert.deepEqual(PR.HORIZONTE, { 2: 30, 3: 60, 4: 90 });
    assert.ok(PR.SALVAGUARDA.includes("limites regulatórios da Caixa"));
  });

  test("benchmarks semente e validarPercentuais", () => {
    // Fontes de 11/12/2026: mesmos números; v1 (já congelada em sessões) e
    // v2 (id novo, a que as sessões novas congelam) com a mesma descrição.
    assert.deepEqual(SEMENTES.map((s) => [s.id, s.grupo, s.versao]), [
      ["br-educorp-v1", "br", 1],
      ["eua-bersin-v1", "eua", 1],
      ["br-alun-2026-v2", "br", 2],
      ["eua-bersin-2026-v2", "eua", 2],
    ]);
    const br = sementeDoGrupo("br");
    const eua = sementeDoGrupo("eua");
    assert.equal(br.id, "br-alun-2026-v2", "a semente mais recente do grupo");
    assert.equal(eua.id, "eua-bersin-2026-v2");
    assert.equal(sementePorId("br-educorp-v1").versao, 1);
    assert.equal(sementePorId("nao-existe"), null);
    assert.deepEqual(br.percentuais, [46, 32, 14, 8]);
    assert.deepEqual(eua.percentuais, [15, 38, 35, 12]);
    assert.equal(br.rotulo, "Brasil — pesquisa Alun Business, 2026");
    assert.equal(eua.rotulo, "EUA — The Josh Bersin Company, 2026");
    for (const s of SEMENTES) {
      const { id: _i, versao: _v, ...desc } = s;
      const { id: _j, versao: _w, ...ref } = sementeDoGrupo(s.grupo);
      assert.deepEqual(desc, ref, `${s.id}: mesma descrição e números da v2`);
      assert.equal(s.modeloOrigem, "Modelo atual (níveis de 2026)");
      assert.equal(s.ano, 2026);
      assert.equal(s.verificacao, "verificado");
      assert.equal(s.nota, null);
      assert.equal(s.publicacao, "publicado");
      // O id da v1 continua o antigo (sessões já o congelaram); a descrição, não.
      assert.doesNotMatch(JSON.stringify(desc), /EduCorp|FIAP|\*|n[ãa]o verificad|anterior|2025/i, s.id);
    }
    assert.equal(br.universo, "Cerca de 150 empresas");
    assert.equal(eua.origem, "The Josh Bersin Company, 2026 – dados da pesquisa nos EUA");
    // Textos do usuário (11/12/2026).
    assert.equal(NOTA_BR, "Brasil: participantes da amostra da pesquisa Alun Business realizada em 2026 com cerca de 150 empresas.");
    assert.equal(NOTA_EUA, "The Josh Bersin Company, 2026 – Dados da pesquisa nos EUA.");
    assert.equal(
      NOTA_MODELO,
      "Benchmarks de pesquisas de 2026 (Alun Business no Brasil, The Josh Bersin Company nos EUA), com instrumentos próprios; a comparação por nível é contextual."
    );
    for (const s of SEMENTES) assert.equal(validarPercentuais(s.percentuais).ok, true);
    assert.equal(validarPercentuais([33.3, 33.3, 33.4, 0]).ok, true);
    assert.equal(validarPercentuais([50, 50]).ok, false);
    assert.equal(validarPercentuais([50, 50, 1, -1]).ok, false);
    assert.equal(validarPercentuais([25, 25, 25, 24]).ok, false);
    assert.equal(validarPercentuais([25, 25, 25, NaN]).ok, false);
    assert.equal(validarPercentuais([25, 25, 25, "25"]).ok, false);
    assert.equal(validarPercentuais(null).ok, false);
  });
});

// ---------------------------------------------------------------- pontuação

describe("pontuação individual", () => {
  test("nivelDaMedia sem arredondar", () => {
    assert.equal(PONTUACAO_ATUAL, "pont-v2");
    // Sem regra, vale a pont-v1 (referência): os cortes de sempre.
    assert.equal(nivelDaMedia(1), 1);
    assert.equal(nivelDaMedia(1.4999999), 1);
    assert.equal(nivelDaMedia(1.5), 2);
    assert.equal(nivelDaMedia(2.4999999), 2);
    assert.equal(nivelDaMedia(2.5), 3);
    assert.equal(nivelDaMedia(3.4999999), 3);
    assert.equal(nivelDaMedia(3.5), 4);
    assert.equal(nivelDaMedia(4), 4);
    assert.equal(nivelDaMedia(NaN), null);
    assert.equal(nivelDaMedia(null), null);
  });

  test("fronteiras 10/14/15/24/25/34/35/40", () => {
    const casos = [
      [10, 1],
      [14, 1],
      [15, 2],
      [24, 2],
      [25, 3],
      [34, 3],
      [35, 4],
      [40, 4],
    ];
    for (const [soma, nivel] of casos) {
      const pts = vetorComSoma(soma);
      const r = pontuar("q-caixa-v2", selecoes(pts));
      assert.equal(r.ok, true);
      assert.equal(r.total, soma, `soma ${soma}`);
      assert.equal(r.media, soma / 10);
      assert.equal(r.nivel, nivel, `soma ${soma} → N${nivel}`);
    }
  });

  test("exemplo do PRD [2,2,3,2,3,2,1,3,2,2] → 22, M 2,2, N2", () => {
    const r = pontuar("q-caixa-v2", selecoes([2, 2, 3, 2, 3, 2, 1, 3, 2, 2]));
    assert.equal(r.ok, true);
    assert.equal(r.total, 22);
    assert.equal(r.media, 2.2);
    assert.equal(r.nivel, 2);
    assert.equal(r.respostas.Q07.pontos, 1);
    assert.equal(r.respostas.Q07.opcao, selecoes([2, 2, 3, 2, 3, 2, 1, 3, 2, 2]).Q07);
  });

  test("a ordem das chaves (ordem visual) não altera a pontuação", () => {
    const pts = [4, 1, 3, 2, 4, 1, 3, 2, 4, 1];
    const s = selecoes(pts);
    const invertido = Object.fromEntries(Object.entries(s).reverse());
    assert.deepEqual(pontuar("q-caixa-v2", invertido), pontuar("q-caixa-v2", s));
  });

  test("erros: incompleto, opção de outra pergunta, versão desconhecida, chave estranha", () => {
    const s = selecoes(uniforme(2));
    const semQ05 = { ...s };
    delete semQ05.Q05;
    assert.deepEqual(pontuar("q-caixa-v2", semQ05), { ok: false, erro: "incompleto" });
    assert.deepEqual(pontuar("q-caixa-v2", { ...s, Q05: "" }), { ok: false, erro: "incompleto" });
    assert.deepEqual(pontuar("q-caixa-v2", { ...s, Q01: s.Q02 }), { ok: false, erro: "opcao_invalida" });
    assert.deepEqual(pontuar("q-caixa-v2", { ...s, Q01: 3 }), { ok: false, erro: "opcao_invalida" });
    assert.deepEqual(pontuar("q-caixa-v2", { ...s, Q11: s.Q01 }), { ok: false, erro: "opcao_invalida" });
    assert.deepEqual(pontuar("q-x", s), { ok: false, erro: "versao_desconhecida" });
    assert.deepEqual(pontuar("q-caixa-v2", null), { ok: false, erro: "incompleto" });
    assert.deepEqual(pontuar("q-caixa-v2", [s.Q01]), { ok: false, erro: "incompleto" });
    const proto = JSON.parse(`{"__proto__": "x", ${JSON.stringify(s).slice(1)}`);
    assert.deepEqual(pontuar("q-caixa-v2", proto), { ok: false, erro: "opcao_invalida" });
  });
});

// ---------------------------------------------------------------- percentuais

describe("percentuais", () => {
  test("maiores restos: casos conhecidos e desempate pelo índice menor", () => {
    assert.deepEqual(maioresRestos([1, 1, 1, 0]), [34, 33, 33, 0]);
    assert.deepEqual(maioresRestos([2, 1, 0, 0]), [67, 33, 0, 0]);
    assert.deepEqual(maioresRestos([1, 0, 0, 0]), [100, 0, 0, 0]);
    assert.deepEqual(maioresRestos([1, 1, 1, 1, 1, 1]), [17, 17, 17, 17, 16, 16]);
    assert.deepEqual(maioresRestos([46, 32, 14, 8]), [46, 32, 14, 8]);
    assert.equal(maioresRestos([0, 0, 0, 0]), null);
    assert.equal(percentuaisExatos([0, 0, 0, 0]), null);
    assert.throws(() => maioresRestos([1, -1]), TypeError);
    assert.throws(() => maioresRestos([1.5, 1]), TypeError);
    assert.throws(() => maioresRestos([]), TypeError);
  });

  test("maiores restos sempre somam 100 e ficam a menos de 1 p.p. do exato", () => {
    let semente = 12345;
    const aleatorio = (max) => {
      semente = (semente * 1103515245 + 12345) % 2147483648;
      return semente % max;
    };
    for (let i = 0; i < 2000; i++) {
      const c = [aleatorio(50), aleatorio(50), aleatorio(50), aleatorio(50)];
      if (c.every((x) => x === 0)) c[aleatorio(4)] = 1;
      const p = maioresRestos(c);
      const ex = percentuaisExatos(c);
      assert.equal(p.reduce((a, b) => a + b, 0), 100, JSON.stringify(c));
      p.forEach((v, j) => assert.ok(Math.abs(v - ex[j]) < 1, JSON.stringify(c)));
      assert.ok(Math.abs(ex.reduce((a, b) => a + b, 0) - 100) < 1e-9);
    }
  });
});

// ---------------------------------------------------------------- agregação

describe("agregação", () => {
  test("ponderada × igualitária (A n=20 m=2,0; B n=10 m=3,0 → 2,333… e 2,5)", () => {
    const { porEscola } = AG.agregar([...repetir(20, "A", uniforme(2)), ...repetir(10, "B", uniforme(3))]);
    const a = AG.estatisticas(porEscola.A);
    const b = AG.estatisticas(porEscola.B);
    assert.equal(a.n, 20);
    assert.equal(a.media, 2);
    assert.equal(b.n, 10);
    assert.equal(b.media, 3);
    const caixa = AG.estatisticas(AG.combinar([porEscola.A, porEscola.B]));
    assert.equal(caixa.n, 30);
    assert.ok(Math.abs(caixa.media - 7 / 3) < 1e-12, String(caixa.media));
    assert.equal(caixa.nivel, 2);
    assert.equal(AG.mediaIgualitaria([a.media, b.media]), 2.5);
    assert.equal(AG.mediaIgualitaria([]), null);
  });

  test("ignora inválidas, incompletas e pontos fora de 1–4", () => {
    const boa = submissao("A", uniforme(3));
    const invalidada = { ...submissao("A", uniforme(1)), valida: false };
    const semFlag = { ...submissao("A", uniforme(1)) };
    delete semFlag.valida;
    const incompleta = submissao("A", uniforme(1));
    incompleta.respostas = { ...incompleta.respostas };
    delete incompleta.respostas.Q10;
    const foraDaEscala = submissao("A", uniforme(1));
    foraDaEscala.respostas = { ...foraDaEscala.respostas, Q01: { opcao: "x", pontos: 5 } };
    const semEscola = { ...submissao("A", uniforme(1)), escolaId: "" };
    const { porEscola } = AG.agregar([boa, invalidada, semFlag, incompleta, foraDaEscala, semEscola, null]);
    assert.deepEqual(Object.keys(porEscola), ["A"]);
    assert.equal(porEscola.A.n, 1);
    assert.equal(AG.estatisticas(porEscola.A).media, 3);
  });

  test("estatísticas: n=0 → null; distribuição, dimensões, amplitude, desvio", () => {
    assert.equal(AG.estatisticas(AG.blocoVazio()), null);
    assert.equal(AG.estatisticas(null), null);
    const subs = [
      submissao("A", uniforme(2)), // total 20, N2
      submissao("A", uniforme(3)), // total 30, N3
      submissao("A", [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]), // total 10, N1
    ];
    const est = AG.estatisticas(AG.agregar(subs).porEscola.A);
    assert.equal(est.n, 3);
    assert.equal(est.media, 2);
    assert.deepEqual(est.distribuicao.contagens, [1, 1, 1, 0]);
    assert.deepEqual(est.distribuicao.percentuais, [34, 33, 33, 0]);
    assert.equal(est.mediasQ.Q01, 2);
    assert.equal(est.niveisQ.Q01, 2);
    assert.equal(est.amplitudeQ, 0);
    // médias individuais 2, 3, 1 → desvio populacional sqrt(2/3)
    assert.ok(Math.abs(est.desvioPadrao - Math.sqrt(2 / 3)) < 1e-12);
  });

  test("fronteira agregada exata: 3 pessoas somando 45 → 1,5 → N2", () => {
    const subs = [submissao("A", vetorComSoma(14)), submissao("A", vetorComSoma(15)), submissao("A", vetorComSoma(16))];
    const est = AG.estatisticas(AG.agregar(subs).porEscola.A);
    assert.equal(est.media, 1.5);
    assert.equal(est.nivel, 2);
  });

  test("normalizarBloco tolera snapshot incompleto; combinar sem somaQuad → desvio null", () => {
    const parcial = { n: 5, soma: 100, niveis: [0, 5, 0, 0] };
    const b = AG.normalizarBloco(parcial);
    assert.equal(b.somaQ.Q01, 0);
    assert.equal(b.somaQuadTotais, null);
    const est = AG.estatisticas(AG.combinar([parcial, AG.blocoVazio()]));
    assert.equal(est.n, 5);
    assert.equal(est.media, 2);
    assert.equal(est.desvioPadrao, null);
  });
});

// ---------------------------------------------------------------- visão: escolas com poucas respostas

// Sem número mínimo por escola (decisão de 09/12/2026, protecao.js).
describe("visão — escolas com poucas respostas", () => {
  const somaContagens = (...listas) => listas.reduce((acc, l) => acc.map((x, i) => x + l[i]), [0, 0, 0, 0]);
  const serieCaixa = (v) => v.benchmark.series.find((s) => s.id === "caixa");

  test("escola com 1 resposta aparece inteira, e a Caixa também", () => {
    const v = visaoDe(repetir(1, HABITACAO, uniforme(1)));
    const a = escolaPorChave(v, "A");
    assert.equal(a.status, "elegivel");
    assert.equal(a.n, 1);
    assert.equal(a.media, 1);
    assert.equal(a.nivel, 1);
    assert.deepEqual(a.distribuicao, { contagens: [1, 0, 0, 0], percentuais: [100, 0, 0, 0] });
    assert.equal(Object.keys(a.dimensoes).length, 10);
    assert.equal(a.destaques.frageis.length, 3);
    assert.equal(a.amostraLimitada, true);
    for (const chave of ["B", "C", "D"]) assert.equal(escolaPorChave(v, chave).status, "sem_respostas");

    assert.equal(v.pulso.respostas, 1);
    assert.equal(v.pulso.rotuloRespostas, "respostas válidas");
    assert.equal(v.pulso.media, a.media);
    assert.equal(v.pulso.nivel, 1);
    assert.equal(v.pulso.status, "disponivel");
    assert.equal(v.pulso.mensagem, null);
    assert.deepEqual(v.pulso.cobertura, { n: 1, escolas: 1 });
    assert.equal(v.pulso.escolasComRespostas, 1);
    assert.equal(v.pulso.escolasElegiveis, 1);
    assert.equal(serieCaixa(v).n, 1);
    assert.deepEqual(serieCaixa(v).contagens, [1, 0, 0, 0]);
    assert.deepEqual(Object.keys(v.benchmark.porEscola), ["A"]);
    assert.deepEqual(Object.keys(v.roi.porEscola), ["A"]);
    assert.deepEqual(Object.keys(v.recomendacoes.porEscola), ["A"]);
    assert.deepEqual(v.recomendacoes.caixa, v.recomendacoes.porEscola.A);
    assert.deepEqual(v.dimensoes.caixa, a.dimensoes);
    assert.deepEqual(v.roi.estagios.find((e) => e.nivel === 1).escolas, ["A"]);
  });

  test("as respostas de uma escola pequena entram na Caixa e mudam a visão", () => {
    const eleg = repetir(10, GOVERNANCA, [3, 2, 3, 2, 3, 2, 3, 2, 3, 2]);
    const com4Baixas = visaoDe([...eleg, ...repetir(4, HABITACAO, uniforme(1))]);
    const com4Altas = visaoDe([...eleg, ...repetir(4, HABITACAO, uniforme(4))]);
    assert.notEqual(com4Baixas.pulso.media, com4Altas.pulso.media);
    assert.notEqual(escolaPorChave(com4Baixas, "A").media, escolaPorChave(com4Altas, "A").media);

    const v = com4Baixas;
    const a = escolaPorChave(v, "A");
    const b = escolaPorChave(v, "B");
    assert.equal(a.n, 4);
    assert.equal(v.pulso.respostas, 14);
    assert.equal(v.pulso.rotuloRespostas, "respostas válidas");
    assert.deepEqual(v.pulso.cobertura, { n: 14, escolas: 2 });
    assert.equal(v.escolas.reduce((s, e) => s + (e.n || 0), 0), 14);
    assert.deepEqual(serieCaixa(v).contagens, somaContagens(a.distribuicao.contagens, b.distribuicao.contagens));
    assert.equal(v.pulso.media, (10 * b.media + 4 * a.media) / 14);
  });

  test("total Caixa inclui todas as escolas com respostas (n 1, 2 e 3; a de 0 fica sem respostas)", () => {
    const v = visaoDe([
      ...repetir(1, HABITACAO, uniforme(1)), // A
      ...repetir(2, VAREJO, uniforme(2)), // C
      ...repetir(3, TECNOLOGIA, uniforme(4)), // D
    ]);
    assert.deepEqual(v.escolas.map((e) => [e.chave, e.status, e.n]), [
      ["A", "elegivel", 1],
      ["B", "sem_respostas", null],
      ["C", "elegivel", 2],
      ["D", "elegivel", 3],
    ]);
    const b = escolaPorChave(v, "B");
    for (const campo of ["media", "nivel", "distribuicao", "dimensoes", "destaques"]) assert.equal(b[campo], null, campo);
    assert.equal(b.amostraLimitada, false);
    assert.equal(v.pulso.respostas, 6);
    assert.deepEqual(v.pulso.cobertura, { n: 6, escolas: 3 });
    assert.equal(v.pulso.escolasComRespostas, 3);
    assert.equal(v.pulso.escolasConfiguradas, 4);
    assert.equal(v.pulso.media, (1 * 1 + 2 * 2 + 3 * 4) / 6);
    assert.deepEqual(serieCaixa(v).contagens, [1, 2, 0, 3]);
    assert.deepEqual(v.pulso.mediaIgualitaria, {
      valor: (1 + 2 + 4) / 3,
      escolas: 3,
      rotulo: "Média das escolas com respostas (peso igual por escola)",
    });
    assert.deepEqual(Object.keys(v.roi.porEscola), ["A", "C", "D"]);
  });

  test("residual que antes ficava fora agora soma na Caixa (4 + 3 + 10)", () => {
    const v = visaoDe([
      ...repetir(10, GOVERNANCA, uniforme(3)),
      ...repetir(4, HABITACAO, uniforme(1)),
      ...repetir(3, VAREJO, uniforme(2)),
    ]);
    assert.equal(escolaPorChave(v, "A").n, 4);
    assert.equal(escolaPorChave(v, "C").n, 3);
    assert.equal(escolaPorChave(v, "B").n, 10);
    assert.equal(v.pulso.respostas, 17);
    assert.deepEqual(v.pulso.cobertura, { n: 17, escolas: 3 });
    assert.deepEqual(serieCaixa(v).contagens, [4, 3, 10, 0]);
    assert.notDeepEqual(v.dimensoes.caixa, escolaPorChave(v, "B").dimensoes);
  });

  test("cada chegada soma 1 nos números da Caixa, inclusive a 1ª de uma escola (sem supressão complementar)", () => {
    let subs = repetir(6, GOVERNANCA, [3, 2, 3, 2, 3, 2, 3, 2, 3, 2]);
    let anterior = visaoDe(subs);
    assert.equal(escolaPorChave(anterior, "D").status, "sem_respostas");
    const chegadas = [
      submissao(TECNOLOGIA, [4, 1, 3, 2, 4, 1, 3, 2, 4, 1]),
      submissao(TECNOLOGIA, uniforme(4)),
      submissao(VAREJO, uniforme(3)),
    ];
    for (const s of chegadas) {
      subs = [...subs, s];
      const atual = visaoDe(subs);
      assert.equal(atual.pulso.respostas, anterior.pulso.respostas + 1);
      assert.equal(atual.pulso.cobertura.n, anterior.pulso.cobertura.n + 1);
      assert.equal(serieCaixa(atual).n, serieCaixa(anterior).n + 1);
      anterior = atual;
    }
    const d = escolaPorChave(visaoDe([...repetir(6, GOVERNANCA, uniforme(2)), chegadas[0]]), "D");
    assert.equal(d.status, "elegivel");
    assert.equal(d.n, 1);
    assert.equal(d.media, 2.5);
  });

  test("dois grupos pequenos: a Caixa aparece com a soma deles", () => {
    const v = visaoDe([...repetir(2, HABITACAO, uniforme(1)), ...repetir(2, VAREJO, uniforme(4))]);
    assert.equal(v.pulso.respostas, 4);
    assert.equal(v.pulso.media, 2.5);
    assert.equal(v.pulso.nivel, nivelDaMedia(2.5));
    assert.equal(v.pulso.status, "disponivel");
    assert.equal(v.pulso.mensagem, null);
    assert.equal(v.pulso.escolasComRespostas, 2);
    assert.equal(v.pulso.escolasElegiveis, 2);
  });

  test("sem respostas: 'Aguardando participantes', sem zeros fictícios", () => {
    const v = visaoDe([]);
    assert.equal(v.pulso.respostas, 0);
    assert.equal(v.pulso.status, "aguardando_participantes");
    assert.equal(v.pulso.mensagem, "Aguardando participantes");
    assert.equal(v.pulso.media, null);
    assert.equal(v.pulso.cobertura, null);
    assert.ok(v.escolas.every((e) => e.status === "sem_respostas" && e.n === null && e.media === null));
    assert.equal(v.benchmark.agrupado.baixo.caixa, null);
  });

  // Selo "amostra limitada": regra fixa (decisão de 09/12/2026), só para
  // escola com 1 ou 2 respostas. O limite fica em protecao.js e a visão só o
  // repassa como informação.
  test("amostra limitada: limite fixo 3, num lugar só, repassado pela visão", () => {
    assert.equal(AMOSTRA_LIMITADA_ABAIXO_DE, 3);
    const v = visaoDe(repetir(1, HABITACAO, uniforme(1)));
    assert.equal(v.sessao.amostraLimitadaAbaixoDe, AMOSTRA_LIMITADA_ABAIXO_DE);
    assert.equal(protegerAgregado({ sessao: sessaoBase(), agregado: AG.agregar([]) }).limiteAmostra, 3);
  });

  test("amostra limitada: selo em n = 1 e n = 2; sem selo em n = 0 e em n ≥ 3; nada é escondido", () => {
    for (const n of [0, 1, 2, 3, 4, 9, 10, 11, 50]) {
      const v = visaoDe(repetir(n, HABITACAO, uniforme(2)));
      const a = escolaPorChave(v, "A");
      assert.equal(a.amostraLimitada, n === 1 || n === 2, `n = ${n}`);
      if (n === 0) {
        assert.equal(a.status, "sem_respostas", `n = ${n}`);
        assert.equal(a.n, null, `n = ${n}`);
      } else {
        // Com ou sem selo, a escola sai inteira.
        assert.equal(a.status, "elegivel", `n = ${n}`);
        assert.equal(a.n, n, `n = ${n}`);
        assert.equal(a.media, 2, `n = ${n}`);
        assert.equal(Object.keys(a.dimensoes).length, 10, `n = ${n}`);
      }
      // Escolas sem respostas nunca levam o selo.
      for (const chave of ["B", "C", "D"]) assert.equal(escolaPorChave(v, chave).amostraLimitada, false, `${chave}, n = ${n}`);
    }
    // As quatro escolas juntas: 1, 2, 3 e 12 respostas.
    const subs = [
      ...repetir(1, HABITACAO, uniforme(1)), // A
      ...repetir(2, GOVERNANCA, uniforme(2)), // B
      ...repetir(3, VAREJO, uniforme(3)), // C
      ...repetir(12, TECNOLOGIA, uniforme(4)), // D
    ];
    const v = visaoDe(subs);
    assert.deepEqual(v.escolas.map((e) => [e.chave, e.n, e.amostraLimitada]), [
      ["A", 1, true],
      ["B", 2, true],
      ["C", 3, false],
      ["D", 12, false],
    ]);
    assert.ok(v.escolas.every((e) => e.status === "elegivel" && e.media !== null && e.distribuicao !== null));
    assert.equal(v.pulso.respostas, 18);
    // O CSV segue a visão: sim em 1 e 2, não em 3 e 12, vazio sem respostas.
    const csv = exportarAgregado(v, sessaoBase());
    const coluna = (chave) => csv.split("\r\n").find((l) => l.startsWith(`Escola ${chave};${chave};`)).split(";")[6];
    assert.deepEqual(["A", "B", "C", "D"].map(coluna), ["sim", "sim", "não", "não"]);
    const soUma = exportarAgregado(visaoDe(repetir(1, HABITACAO, uniforme(1))), sessaoBase());
    assert.ok(soUma.split("\r\n").some((l) => l.startsWith("Escola B;B;Sem respostas;;;;;")));
  });

  test("amostra limitada: limite gravado em sessão antiga é ignorado na visão e no CSV", () => {
    const subs = [
      ...repetir(1, HABITACAO, uniforme(1)),
      ...repetir(2, GOVERNANCA, uniforme(2)),
      ...repetir(3, VAREJO, uniforme(3)),
      ...repetir(12, TECNOLOGIA, uniforme(4)),
    ];
    const agregado = AG.agregar(subs);
    const base = visaoDe(subs);
    const resumoBase = resumirSessao({ sessao: sessaoBase(), agregado });
    const csvBase = exportarAgregado(base, sessaoBase());
    // 10 era o padrão gravado em toda sessão; 0 e vazio também viravam 10.
    for (const a of [10, 50, 0, "7", null, 1, 2, 3, 4, 1000, -5, "abc", undefined, true]) {
      const over = { privacidade: { amostraLimitadaAbaixoDe: a } };
      const v = visaoDe(subs, over);
      assert.deepEqual(v, base, `limite gravado = ${a}`);
      assert.equal(v.sessao.amostraLimitadaAbaixoDe, 3, `limite gravado = ${a}`);
      // O resumo do histórico não carrega o selo nem o limite: esta linha só
      // confere que valores estranhos gravados ("abc", true, -5) não quebram
      // nada. Quem garante a regra fixa são as asserções da visão e do CSV.
      assert.deepEqual(resumirSessao({ sessao: sessaoBase(over), agregado }), resumoBase, `limite gravado = ${a}`);
      assert.equal(exportarAgregado(v, sessaoBase(over)), csvBase, `limite gravado = ${a}`);
      assert.equal(protegerAgregado({ sessao: sessaoBase(over), agregado }).limiteAmostra, 3, `limite gravado = ${a}`);
    }
    // Sessão antiga com k e limite gravados juntos.
    assert.deepEqual(visaoDe(subs, { privacidade: { k: 5, amostraLimitadaAbaixoDe: 10 } }), base);
  });

  test("k legado gravado na sessão é ignorado na visão, no resumo e no CSV", () => {
    const subs = [...repetir(1, HABITACAO, uniforme(1)), ...repetir(4, GOVERNANCA, uniforme(2)), ...repetir(12, TECNOLOGIA, uniforme(3))];
    const agregado = AG.agregar(subs);
    const semK = visaoDe(subs);
    const resumoSemK = resumirSessao({ sessao: sessaoBase(), agregado });
    const csvSemK = exportarAgregado(semK, sessaoBase());
    assert.ok(!("k" in semK.sessao));
    assert.ok(!("k" in resumoSemK));
    for (const k of [3, 5, 7, 50, "7", null, 0]) {
      const over = { privacidade: { k } };
      const v = visaoDe(subs, over);
      assert.deepEqual(v, semK, `k = ${k}`);
      assert.deepEqual(resumirSessao({ sessao: sessaoBase(over), agregado }), resumoSemK, `k = ${k}`);
      assert.equal(exportarAgregado(v, sessaoBase(over)), csvSemK, `k = ${k}`);
    }
    assert.equal(escolaPorChave(semK, "A").n, 1);
    assert.equal(escolaPorChave(semK, "B").n, 4);
  });

  test("nenhuma saída tem estado de espera por respostas suficientes nem limiar de proteção", () => {
    const subs = [...repetir(1, HABITACAO, uniforme(1)), ...repetir(2, VAREJO, uniforme(4))];
    const v = visaoDe(subs, { privacidade: { k: 50 } });
    const resumo = resumirSessao({ sessao: sessaoBase({ privacidade: { k: 50 } }), agregado: AG.agregar(subs) });
    const csv = exportarAgregado(v, sessaoBase());
    for (const [nome, texto] of [["visão", JSON.stringify(v)], ["resumo", JSON.stringify(resumo)], ["csv", csv]]) {
      assert.doesNotMatch(texto, /aguardando/i, nome);
      assert.doesNotMatch(texto, /respostas suficientes|limiar de prote|elegíve/i, nome);
    }
    assert.match(v.notas.metodologia.join(" "), /única pessoa/);
  });

  test("em andamento só para admin; meta opcional", () => {
    const subs = repetir(10, GOVERNANCA, uniforme(2));
    assert.equal(visaoDe(subs).pulso.emAndamento, null);
    assert.equal(visaoDe(subs, {}, { papel: "admin" }).pulso.emAndamento, 7);
    assert.equal(visaoDe(subs).pulso.meta, null);
    assert.deepEqual(visaoDe(subs, { metaPublico: 40 }).pulso.meta, { valor: 40, progresso: 0.25 });
  });

  test("ritmo anômalo só para admin (nunca palestrante nem telão)", () => {
    const subs = repetir(10, GOVERNANCA, uniforme(2));
    const ritmo = { ultimoMinuto: 40, limite: 30, anomalo: true };
    assert.deepEqual(visaoDe(subs, {}, { papel: "admin", ritmo }).pulso.ritmo, ritmo);
    assert.equal(visaoDe(subs, {}, { papel: "admin" }).pulso.ritmo, null, "sem contagem, sem alerta");
    assert.equal(visaoDe(subs, {}, { papel: "admin", ritmo: { limite: 30 } }).pulso.ritmo, null, "contagem inválida");
    for (const papel of ["palestrante", "telao", undefined]) {
      assert.equal(visaoDe(subs, {}, { papel, ritmo }).pulso.ritmo, null, String(papel));
    }
  });
});

// ---------------------------------------------------------------- visão: modos

describe("visão — modo anônimo e nominal", () => {
  const subs = [
    ...repetir(10, GOVERNANCA, uniforme(3)),
    ...repetir(6, HABITACAO, [1, 2, 1, 2, 1, 2, 1, 2, 1, 2]),
    ...repetir(12, TECNOLOGIA, uniforme(4)),
    ...repetir(2, VAREJO, uniforme(2)),
  ];

  test("JSON da visão anônima não contém nenhum nome nem escolaId real", () => {
    const v = visaoDe(subs);
    const json = JSON.stringify(v);
    for (const frag of FRAGMENTOS_REAIS) assert.ok(!json.includes(frag), `vazou: ${frag}`);
    assert.equal(v.sessao.modo, "anonimo");
    assert.deepEqual(
      v.escolas.map((e) => [e.chave, e.rotulo]),
      [
        ["A", "Escola A"],
        ["B", "Escola B"],
        ["C", "Escola C"],
        ["D", "Escola D"],
      ]
    );
    // Toda estrutura por escola segue a ordem dos códigos, não a da configuração.
    // C (VAREJO) tem só 2 respostas e aparece como as demais.
    assert.deepEqual(Object.keys(v.benchmark.porEscola), ["A", "B", "C", "D"]);
    assert.deepEqual(Object.keys(v.roi.porEscola), ["A", "B", "C", "D"]);
    assert.deepEqual(Object.keys(v.recomendacoes.porEscola), ["A", "B", "C", "D"]);
  });

  test("nominal sem autorização cai para anônimo", () => {
    const v = visaoDe(subs, { privacidade: { modo: "nominal", nominalPermitido: false } });
    assert.equal(v.sessao.modo, "anonimo");
    const json = JSON.stringify(v);
    for (const frag of FRAGMENTOS_REAIS) assert.ok(!json.includes(frag), `vazou: ${frag}`);
    const forcado = visaoDe(subs, { privacidade: { modo: "nominal", nominalPermitido: true } }, { modo: "anonimo" });
    assert.equal(forcado.sessao.modo, "anonimo");
  });

  test("nominal autorizado: id + nome, ordem alfabética pt-BR; classificação idêntica à anônima", () => {
    const anon = visaoDe(subs);
    const nom = visaoDe(subs, { privacidade: { modo: "nominal", nominalPermitido: true } });
    assert.equal(nom.sessao.modo, "nominal");
    assert.deepEqual(
      nom.escolas.map((e) => e.rotulo),
      [
        "Escola de Governança Pública",
        "Escola de Habitação e Infraestrutura",
        "Escola de Tecnologia Bancária",
        "Escola Temática de Varejo",
      ]
    );
    assert.equal(nom.escolas[0].chave, GOVERNANCA);
    const assinatura = (v) =>
      v.escolas.map((e) => JSON.stringify([e.status, e.n, e.media, e.nivel, e.distribuicao])).sort();
    assert.deepEqual(assinatura(nom), assinatura(anon));
    assert.deepEqual(nom.pulso, anon.pulso);
  });

  test("ordem nominal numérica: Escola 2 antes de Escola 10", () => {
    const escolas = [10, 2, 1].map((i) => ({ id: `e${i}`, rotulo: `Escola ${i}`, codigo: String.fromCharCode(64 + i % 26 || 26), ordem: i }));
    const v = montarVisao({
      sessao: sessaoBase({ escolas, privacidade: { modo: "nominal", nominalPermitido: true } }),
      agregado: null,
      agora: AGORA,
    });
    assert.deepEqual(v.escolas.map((e) => e.rotulo), ["Escola 1", "Escola 2", "Escola 10"]);
  });

  test("ordem nominal: Outras por último; no anônimo Outras é só mais um código", () => {
    const escolas = [
      { id: "esc_outras", rotulo: "Outras", codigo: "A", ordem: 99 },
      { id: "esc_viart", rotulo: "VIART", codigo: "B", ordem: 4 },
      { id: "esc_cored", rotulo: "CORED", codigo: "C", ordem: 1 },
    ];
    const nom = montarVisao({
      sessao: sessaoBase({ escolas, privacidade: { modo: "nominal", nominalPermitido: true } }),
      agregado: null,
      agora: AGORA,
    });
    assert.deepEqual(nom.escolas.map((e) => e.rotulo), ["CORED", "VIART", "Outras"]);
    const anon = montarVisao({ sessao: sessaoBase({ escolas }), agregado: null, agora: AGORA });
    assert.deepEqual(anon.escolas.map((e) => e.rotulo), ["Escola A", "Escola B", "Escola C"]);
  });

  test("sessão aberta sem códigos não monta o anônimo; rascunho usa códigos provisórios", () => {
    const semCodigo = ESCOLAS.map(({ codigo, ...e }) => e);
    assert.throws(() => montarVisao({ sessao: sessaoBase({ escolas: semCodigo }), agregado: null, agora: AGORA }));
    const duplicado = ESCOLAS.map((e) => ({ ...e, codigo: "A" }));
    assert.throws(() => montarVisao({ sessao: sessaoBase({ escolas: duplicado }), agregado: null, agora: AGORA }));
    const v = montarVisao({ sessao: sessaoBase({ escolas: semCodigo, status: "rascunho" }), agregado: null, agora: AGORA });
    assert.equal(v.sessao.codigosProvisorios, true);
    assert.deepEqual(v.escolas.map((e) => e.chave), ["A", "B", "C", "D"]);
    const json = JSON.stringify(v);
    for (const frag of FRAGMENTOS_REAIS) assert.ok(!json.includes(frag), `vazou: ${frag}`);
  });

  test("estrutura do contrato VISAO", () => {
    const v = visaoDe(subs);
    assert.deepEqual(Object.keys(v).sort(), [
      "benchmark",
      "catalogo",
      "dimensoes",
      "escala",
      "escolas",
      "modeloMaturidade",
      "niveis",
      "notas",
      "pulso",
      "recomendacoes",
      "revisao",
      "roi",
      "sessao",
      "versoes",
    ].concat(["atualizadoEm"]).sort());
    assert.equal(v.atualizadoEm, "2026-12-10T13:00:00.000Z");
    assert.equal(v.revisao, 3);
    assert.equal(v.niveis.length, 4);
    assert.equal(v.dimensoes.colunas.length, 10);
    assert.equal(v.catalogo.length, 66);
    assert.deepEqual(v.benchmark.series.map((s) => s.id), ["br", "eua", "caixa"]);
    assert.equal(v.benchmark.series[0].rotulo, "Brasil — pesquisa Alun Business, 2026");
    assert.equal(v.benchmark.series[1].rotulo, "EUA — The Josh Bersin Company, 2026");
    assert.equal(v.benchmark.series[2].rotulo, "Caixa — percepções de participantes");
    assert.deepEqual(v.benchmark.agrupado.baixo, { br: 78, eua: 53, caixa: v.benchmark.agrupado.baixo.caixa });
    assert.deepEqual(v.benchmark.agrupado.alto.br, 22);
    assert.equal(v.benchmark.agrupado.baixo.caixa + v.benchmark.agrupado.alto.caixa, 100);
    const notas = v.notas.metodologia.join(" ");
    assert.match(notas, /percepções/);
    assert.match(notas, /amostragem representativa/);
    assert.ok(v.notas.metodologia.includes(NOTA_EUA));
    assert.ok(v.notas.metodologia.includes(NOTA_BR));
    assert.ok(v.notas.metodologia.indexOf(NOTA_EUA) + 1 === v.notas.metodologia.indexOf(NOTA_BR), "EUA e Brasil no lugar das notas antigas");
    assert.doesNotMatch(notas, /EduCorp|FIAP|EUA\*|fonte não verificada|não amostra nacional/);
    assert.match(notas, /contextual e exploratória/);
    assert.match(notas, /ao menos uma resposta completa tem seus resultados exibidos/);
    assert.match(notas, /única pessoa/);
    assert.match(notas, /menos de 3 respostas levam o selo “amostra limitada”, que só pede cautela/);
    assert.doesNotMatch(notas, /menos de 10 respostas/);
    assert.doesNotMatch(notas, /Aguardando respostas suficientes|elegíve/);
    assert.ok(!("k" in v.sessao));
    assert.equal(v.sessao.amostraLimitadaAbaixoDe, 3);
    const b = escolaPorChave(v, "B");
    assert.equal(b.destaques.frageis.length, 3);
    assert.equal(b.destaques.fortes.length, 2);
    assert.ok(b.destaques.fortes.every((c) => !b.destaques.frageis.includes(c)));
    assert.equal(v.pulso.mediaIgualitaria.escolas, 4);
    assert.equal(v.versoes.praticas, "prat-v2", "a sessão congelou prat-v2; a visão não troca de versão");
  });
});

// ---------------------------------------------------------------- recomendações

describe("recomendações", () => {
  const alto = (over) => ({ ...Object.fromEntries(Q.CODIGOS.map((c) => [c, 3.6])), ...over });

  test("Q03 1,4 → P20, 30 dias; Q10 2,2 → C08, 60 dias", () => {
    const r = recomendar({ mediasQ: alto({ Q03: 1.4, Q10: 2.2 }), n: 12, praticasVersao: "prat-v2" });
    assert.equal(RECOMENDACAO_ATUAL, "rec-v1");
    assert.equal(r.prioridades.length, 2);
    const [q03, q10] = r.prioridades;
    assert.equal(q03.dimensao, "Q03");
    assert.equal(q03.nivelDimensao, 1);
    assert.equal(q03.alvo, 2);
    assert.deepEqual(q03.praticas.map((p) => p.id), ["P20"]);
    assert.equal(q03.horizonteDias, 30);
    assert.equal(q03.consolidacao, false);
    assert.equal(q03.acao, "Proteger bloco recorrente de aprendizagem e aplicar um conteúdo em tarefa real.");
    assert.equal(q03.indicador, "% de equipes com tempo protegido e exemplos de aplicação");
    assert.equal(q03.porQueAgora, "Média 1,40 em 12 respostas: a dimensão está no nível 1 e o passo seguinte é o nível 2.");
    assert.equal(q10.dimensao, "Q10");
    assert.equal(q10.alvo, 3);
    assert.deepEqual(q10.praticas.map((p) => p.id), ["C08"]);
    assert.equal(q10.horizonteDias, 60);
    assert.equal(q10.indicador, "% de programas prioritários com indicadores definidos");
    assert.equal(r.salvaguarda, PR.SALVAGUARDA);
  });

  test("até 3 dimensões < 3,5, menor média primeiro, empate por código", () => {
    const r = recomendar({
      mediasQ: alto({ Q07: 2.0, Q02: 2.0, Q05: 2.0, Q01: 2.0, Q09: 1.9 }),
      n: 8,
      praticasVersao: "prat-v2",
    });
    assert.deepEqual(r.prioridades.map((p) => p.dimensao), ["Q09", "Q01", "Q02"]);
  });

  test("sem duplicatas, no máximo 2 práticas, nunca acima do próximo nível", () => {
    const r = recomendar({ mediasQ: alto({ Q08: 1.2, Q09: 1.3, Q06: 2.4 }), n: 20, praticasVersao: "prat-v2" });
    const ids = r.prioridades.flatMap((p) => p.praticas.map((x) => x.id));
    assert.equal(new Set(ids).size, ids.length);
    for (const p of r.prioridades) {
      assert.ok(p.praticas.length <= 2);
      for (const x of p.praticas) assert.ok(x.nivelAlvo <= p.alvo, `${x.id} acima do alvo`);
    }
    // Q08 alvo 2 → P25, P28; Q09 alvo 2 → C19, C20 (só complementares de IA
    // na Q09); Q06 alvo 3 → P17, P36 (P antes de C, id crescente; P38 fica de fora)
    assert.deepEqual(r.prioridades[0].praticas.map((x) => x.id), ["P25", "P28"]);
    assert.deepEqual(r.prioridades[1].praticas.map((x) => x.id), ["C19", "C20"]);
    assert.deepEqual(r.prioridades[2].praticas.map((x) => x.id), ["P17", "P36"]);

    // Catálogo com a mesma prática em duas dimensões: a segunda não a repete.
    const catalogo = [
      { id: "P90", categoria: "Suporte", texto: "x", dimensao: "Q01", nivelAlvo: 2, origem: "lista38" },
      { id: "P90", categoria: "Suporte", texto: "x", dimensao: "Q02", nivelAlvo: 2, origem: "lista38" },
      { id: "P91", categoria: "Suporte", texto: "y", dimensao: "Q02", nivelAlvo: 2, origem: "lista38" },
    ];
    const d = recomendar({ mediasQ: alto({ Q01: 1.1, Q02: 1.2 }), n: 9, catalogo });
    assert.deepEqual(d.prioridades.map((p) => p.praticas.map((x) => x.id)), [["P90"], ["P91"]]);
  });

  test("N4 em tudo → até 2 dimensões de consolidação com a menor média", () => {
    const r = recomendar({
      mediasQ: { Q01: 3.9, Q02: 3.7, Q03: 3.8, Q04: 3.6, Q05: 4, Q06: 3.6, Q07: 3.95, Q08: 3.85, Q09: 3.75, Q10: 3.99 },
      n: 15,
      media: 3.8,
      praticasVersao: "prat-v2",
    });
    assert.equal(r.nivel, 4);
    assert.deepEqual(r.prioridades.map((p) => p.dimensao), ["Q04", "Q06"]);
    for (const p of r.prioridades) {
      assert.equal(p.consolidacao, true);
      assert.equal(p.alvo, 4);
      assert.equal(p.horizonteDias, 90);
      assert.ok(p.praticas.length > 0);
      assert.ok(p.praticas.every((x) => x.nivelAlvo === 4));
      assert.match(p.porQueAgora, /consolidar e renovar capacidades/);
    }
    assert.deepEqual(r.prioridades[0].praticas.map((x) => x.id), ["C07", "C25"]);
    assert.deepEqual(r.prioridades[1].praticas.map((x) => x.id), ["P06", "C16"]);
  });

  test("sem prática no nível-alvo: recua um nível (consolidação) ou usa a complementar", () => {
    const catalogo = [
      { id: "P50", categoria: "Suporte", texto: "a", dimensao: "Q01", nivelAlvo: 2, origem: "lista38" },
      { id: "P51", categoria: "Suporte", texto: "b", dimensao: "Q01", nivelAlvo: 4, origem: "lista38" },
      { id: "C50", categoria: "Complementar", texto: "c", dimensao: "Q02", nivelAlvo: 2, origem: "complementar" },
      // Única prática de Q03 está ACIMA do próximo nível: não pode ser indicada.
      { id: "C60", categoria: "Complementar", texto: "d", dimensao: "Q03", nivelAlvo: 4, origem: "complementar" },
    ];
    const r = recomendar({ mediasQ: alto({ Q01: 2.1, Q02: 3.2, Q03: 1.2 }), n: 6, catalogo });
    const [q03, q01, q02] = r.prioridades;
    assert.equal(q03.alvo, 2);
    assert.deepEqual(q03.praticas, []);
    assert.equal(q03.consolidacao, false);
    assert.equal(q01.alvo, 3);
    assert.deepEqual(q01.praticas.map((x) => x.id), ["P50"]);
    assert.equal(q01.consolidacao, true);
    assert.match(q01.porQueAgora, /consolidam/);
    assert.equal(q02.alvo, 4);
    assert.deepEqual(q02.praticas.map((x) => x.id), ["C50"]);
    assert.equal(q02.consolidacao, true);
  });

  test("determinístico e com versão; versão desconhecida falha alto", () => {
    const entrada = { mediasQ: alto({ Q04: 2.4, Q05: 1.7 }), n: 11, praticasVersao: "prat-v2" };
    assert.deepEqual(recomendar(entrada), recomendar(entrada));
    assert.deepEqual(recomendar(entrada).versoes, { praticas: "prat-v2", recomendacao: "rec-v1" });
    assert.throws(() => recomendar({ ...entrada, praticasVersao: "prat-v1" }));
    assert.throws(() => recomendar({ ...entrada, praticasVersao: "prat-v9" }));
    assert.equal(recomendar({ ...entrada, n: 1 }).prioridades[0].porQueAgora.includes("1 resposta:"), true);
  });

  test("visão aplica as recomendações a cada escola com respostas e à Caixa inteira", () => {
    const v = visaoDe([
      ...repetir(10, GOVERNANCA, [3, 3, 1, 3, 3, 3, 3, 3, 3, 2]),
      ...repetir(4, HABITACAO, uniforme(1)),
    ]);
    const recB = v.recomendacoes.porEscola.B;
    assert.equal(recB.n, 10);
    assert.equal(recB.prioridades[0].dimensao, "Q03");
    assert.deepEqual(recB.prioridades[0].praticas.map((p) => p.id), ["P20"]);
    const recA = v.recomendacoes.porEscola.A;
    assert.equal(recA.n, 4);
    assert.ok(recA.prioridades.some((p) => p.dimensao === "Q03"));
    assert.equal(v.recomendacoes.caixa.n, 14);
    assert.notDeepEqual(v.recomendacoes.caixa, recB);
  });
});

// ---------------------------------------------------------------- ROI

describe("ROI", () => {
  const publicado = {
    id: "roi-v2",
    versao: 2,
    rotulo: "Modelo aprovado",
    status: "publicado",
    fonte: "Metodologia oficial",
    niveis: [1, 2, 3, 4].map((nivel) => ({
      nivel,
      rotuloCalculadora: `Faixa ${nivel}`,
      unidade: "%",
      min: nivel * 10,
      max: nivel * 20,
      central: null,
      periodo: "12 meses",
      premissas: "premissas documentadas",
    })),
  };

  test("roiNumericoDisponivel só com modelo publicado e completo", () => {
    assert.equal(ROI.roiNumericoDisponivel(ROI.SEMENTE_ROI), false);
    assert.equal(ROI.roiNumericoDisponivel(null), false);
    assert.equal(ROI.roiNumericoDisponivel({ ...publicado, status: "validado" }), false);
    assert.equal(ROI.roiNumericoDisponivel({ ...publicado, status: "rascunho" }), false);
    assert.equal(ROI.roiNumericoDisponivel(publicado), true);
    assert.equal(ROI.roiNumericoDisponivel({ ...publicado, niveis: publicado.niveis.slice(0, 3) }), false);
    const semUnidade = { ...publicado, niveis: publicado.niveis.map((l) => ({ ...l, unidade: null })) };
    assert.equal(ROI.roiNumericoDisponivel(semUnidade), false);
    const semNumero = { ...publicado, niveis: publicado.niveis.map((l) => ({ ...l, min: null, max: null })) };
    assert.equal(ROI.roiNumericoDisponivel(semNumero), false);
    const soCentral = { ...publicado, niveis: publicado.niveis.map((l) => ({ ...l, min: null, max: null, central: 5 })) };
    assert.equal(ROI.roiNumericoDisponivel(soCentral), true);
    assert.ok(ROI.SEMENTE_ROI.niveis.every((l) => l.min === null && l.max === null && l.central === null));
  });

  test("sem publicação a visão é só qualitativa; N4 não tem próximo nível", () => {
    const subs = [...repetir(10, GOVERNANCA, uniforme(4)), ...repetir(8, TECNOLOGIA, uniforme(2))];
    for (const roiModelo of [ROI.SEMENTE_ROI, { ...publicado, status: "validado" }, null]) {
      const v = visaoDe(subs, {}, { roiModelo });
      assert.equal(v.roi.modelo.numerico, false);
      assert.equal(v.roi.modelo.aviso, "Potencial qualitativo — estimativa financeira ainda não publicada");
      assert.ok(v.roi.estagios.every((e) => e.faixa === null));
      for (const r of Object.values(v.roi.porEscola)) {
        assert.equal(r.faixaAtual, null);
        assert.equal(r.faixaProxima, null);
      }
      assert.ok(!JSON.stringify(v.roi).includes("%"));
    }
    const v = visaoDe(subs);
    assert.equal(v.roi.porEscola.B.nivel, 4);
    assert.equal(v.roi.porEscola.B.proximo, "Consolidar e renovar capacidades");
    assert.deepEqual(v.roi.porEscola.D.proximo, { nivel: 3, potencial: ROI.MATRIZ[2].potencial });
    assert.deepEqual(v.roi.estagios.find((e) => e.nivel === 4).escolas, ["B"]);
    assert.deepEqual(v.roi.estagios.find((e) => e.nivel === 2).escolas, ["D"]);
  });

  test("modelo publicado completo libera as faixas", () => {
    const v = visaoDe(repetir(10, GOVERNANCA, uniforme(2)), {}, { roiModelo: publicado });
    assert.equal(v.roi.modelo.numerico, true);
    assert.equal(v.roi.estagios[0].faixa.unidade, "%");
    assert.equal(v.roi.porEscola.B.faixaAtual.min, 20);
    assert.equal(v.roi.porEscola.B.faixaProxima.min, 30);
  });
});

// ---------------------------------------------------------------- CSV

describe("CSV", () => {
  test("celula: injeção de fórmula, aspas, separador e números", () => {
    assert.equal(celula("=SUM(A1)"), "'=SUM(A1)");
    assert.equal(celula("+55 61"), "'+55 61");
    assert.equal(celula("-2+3"), "'-2+3");
    assert.equal(celula("@cmd"), "'@cmd");
    assert.equal(celula("\tx"), "'\tx");
    assert.equal(celula("\r=1"), "\"'\r=1\"");
    assert.equal(celula("=1;2"), "\"'=1;2\"");
    assert.equal(celula('diz "oi"'), '"diz ""oi"""');
    assert.equal(celula("a;b"), '"a;b"');
    assert.equal(celula("linha\nnova"), '"linha\nnova"');
    assert.equal(celula("texto normal"), "texto normal");
    assert.equal(celula(2.5), "2,5");
    assert.equal(celula(-1), "-1");
    assert.equal(celula(null), "");
    assert.equal(celula(undefined), "");
    assert.equal(celula(NaN), "");
    assert.equal(celula(true), "sim");
  });

  const subs = [
    ...repetir(10, GOVERNANCA, uniforme(3)),
    ...repetir(4, HABITACAO, uniforme(1)),
    ...repetir(7, TECNOLOGIA, [2, 2, 3, 2, 3, 2, 1, 3, 2, 2]),
  ];

  test("exportação: BOM, ; e CRLF; nome malicioso neutralizado no nominal", () => {
    const escolas = ESCOLAS.map((e) =>
      e.id === GOVERNANCA ? { ...e, rotulo: '=HYPERLINK("http://exemplo.invalido","x")' } : e
    );
    const sessao = sessaoBase({ escolas, privacidade: { modo: "nominal", nominalPermitido: true }, titulo: "+Sessão" });
    const v = montarVisao({ sessao, agregado: AG.agregar(subs), benchmarks: { br: SEMENTES[0], eua: SEMENTES[1] }, agora: AGORA });
    const csv = exportarAgregado(v, sessao);
    assert.ok(csv.startsWith("﻿"));
    assert.ok(csv.includes("\r\n"));
    assert.ok(!/[^\r]\n/.test(csv), "toda quebra deve ser CRLF");
    assert.ok(csv.includes("'=HYPERLINK"));
    assert.ok(csv.includes("'+Sessão"));
    // Nenhuma célula (início de linha, após ; ou após aspas de abertura) começa com fórmula.
    assert.ok(!/(^|;|\r\n|﻿)"?[=+@-]/.test(csv));
  });

  test("exportação anônima: só códigos, mesmas escolas da visão, sem supressão", () => {
    const v = visaoDe(subs);
    const csv = exportarAgregado(v, sessaoBase());
    for (const frag of FRAGMENTOS_REAIS) assert.ok(!csv.includes(frag), `vazou: ${frag}`);
    const linhas = csv.split("\r\n");
    const linhaA = linhas.find((l) => l.startsWith("Escola A;"));
    // A (4 respostas) sai inteira: n, média, nível, amostra limitada (não:
    // o selo é só para 1 ou 2 respostas), distribuição e dimensões.
    assert.ok(linhaA.startsWith("Escola A;A;Com respostas;4;1;1 — Treinamento Transacional;não;4;0;0;0;100;0;0;0;1;"), linhaA);
    assert.ok(linhaA.split(";").slice(3, 25).every((c) => c !== ""), linhaA);
    assert.ok(csv.includes("Escola B;B;Com respostas;10;3;"));
    assert.ok(linhas.some((l) => l.startsWith("Escola C;C;Sem respostas;;")));
    assert.ok(!csv.includes("Aguardando respostas suficientes"));
    assert.ok(!csv.includes("Limiar de proteção"));
    assert.ok(!csv.includes("agregados e protegidos"));
    assert.ok(!csv.includes("cobertura protegida"));
    assert.ok(csv.includes("Selo de amostra limitada;escolas com menos de 3 respostas (só alerta, nada é omitido)\r\n"));
    assert.ok(!csv.includes("abaixo de (respostas)"));
    assert.ok(csv.includes("Caixa (todas as escolas com respostas)\r\nrespostas válidas;21\r\n"));
    assert.ok(csv.includes("única pessoa"));
    // Sem número mínimo, a linha de uma escola com uma resposta é a dessa
    // pessoa: o cabeçalho não pode prometer "sem dados pessoais".
    assert.ok(!csv.includes("sem dados pessoais"));
    assert.ok(csv.includes("Somente dados agregados por escola e da Caixa, sem nome nem e-mail de quem respondeu;"));
    assert.ok(csv.includes("Notas metodológicas"));
    assert.ok(csv.includes("q-caixa-v2"));
    assert.equal(nomeArquivoCsv({ slug: "Edição Março!" }, AGORA), "caixa-agregado-edicao-marco-2026-12-10.csv");
  });
});

// ---------------------------------------------------------------- histórico

describe("histórico", () => {
  const sessao1 = sessaoBase({ id: "ses_a", data: "2026-12-10" });
  const sessao2 = sessaoBase({ id: "ses_b", data: "2027-03-15" });
  const r1 = resumirSessao({ sessao: sessao1, agregado: AG.agregar([...repetir(10, GOVERNANCA, uniforme(2)), ...repetir(3, VAREJO, uniforme(4))]) });
  const r2 = resumirSessao({ sessao: sessao2, agregado: AG.agregar([...repetir(20, GOVERNANCA, uniforme(3)), ...repetir(6, VAREJO, uniforme(4))]) });

  test("resumo inclui escola com poucas respostas, sem k", () => {
    assert.equal(r1.escolas[VAREJO].status, "elegivel");
    assert.equal(r1.escolas[VAREJO].media, 4);
    assert.equal(r1.escolas[VAREJO].n, 3);
    assert.equal(r1.escolas[GOVERNANCA].n, 10);
    assert.equal(r1.escolas[HABITACAO].status, "sem_respostas");
    assert.equal(r1.escolas[HABITACAO].n, null);
    assert.equal(r1.respostas, 13);
    assert.equal(r1.rotuloRespostas, "respostas válidas");
    assert.equal(r1.caixa.n, 13);
    assert.equal(r1.escolasComRespostas, 2);
    assert.equal(r1.escolasElegiveis, 2);
    assert.ok(!("k" in r1));
  });

  test("compatível: variação de média e distribuição com n", () => {
    const c = compararSessoes([r2, r1], GOVERNANCA);
    assert.equal(c.compativel, true);
    assert.deepEqual(c.pontos.map((p) => p.sessaoId), ["ses_a", "ses_b"]);
    assert.equal(c.variacoes.length, 1);
    assert.equal(c.variacoes[0].deltaMedia, 1);
    assert.equal(c.variacoes[0].nDe, 10);
    assert.equal(c.variacoes[0].nPara, 20);
    assert.deepEqual(c.variacoes[0].deltaPercentuais, [0, -100, 100, 0]);
    assert.ok(c.aviso.includes("composição"));
    // VAREJO tem 3 e depois 6 respostas: a variação sai normalmente.
    const v = compararSessoes([r1, r2], VAREJO);
    assert.equal(v.variacoes[0].disponivel, true);
    assert.equal(v.variacoes[0].deltaMedia, 0);
    assert.equal(v.variacoes[0].nDe, 3);
    assert.equal(v.variacoes[0].nPara, 6);
    assert.equal(v.pontos[0].media, 4);
    assert.equal(v.pontos[0].escolaStatus, "elegivel");
    const caixa = compararSessoes([r1, r2], null);
    assert.equal(caixa.pontos[0].n, 13);
    assert.equal(caixa.pontos[1].n, 26);
  });

  test("ponto() não filtra mais por k: escola com 1 resposta aparece, mesmo com k num resumo antigo", () => {
    const s1 = resumirSessao({ sessao: sessao1, agregado: AG.agregar([...repetir(10, GOVERNANCA, uniforme(2)), submissao(VAREJO, uniforme(3))]) });
    const s2 = resumirSessao({ sessao: sessao2, agregado: AG.agregar([...repetir(10, GOVERNANCA, uniforme(2)), ...repetir(2, VAREJO, uniforme(4))]) });
    // Resumo vindo de fora com o campo k de antes (até 50) não esconde nada.
    for (const legado of [s1, { ...s1, k: 5 }, { ...s1, k: 50 }]) {
      const c = compararSessoes([legado, s2], VAREJO);
      assert.equal(c.pontos[0].n, 1);
      assert.equal(c.pontos[0].media, 3);
      assert.equal(c.pontos[0].escolaStatus, "elegivel");
      assert.equal(c.variacoes[0].disponivel, true);
      assert.equal(c.variacoes[0].deltaMedia, 1);
    }
    // Escola ausente da edição continua "ausente"; sessão sem respostas, "sem_respostas".
    const vazia = resumirSessao({ sessao: sessaoBase({ id: "ses_c", data: "2027-06-01" }), agregado: null });
    const c = compararSessoes([s1, vazia], null);
    assert.equal(c.pontos[1].escolaStatus, "sem_respostas");
    assert.equal(c.pontos[1].n, null);
    assert.equal(c.variacoes[0].disponivel, false);
    const fora = compararSessoes([s1, { ...s2, escolas: {} }], VAREJO);
    assert.equal(fora.pontos[1].escolaStatus, "ausente");
  });

  test("versões diferentes: sem variação, só lado a lado", () => {
    const r3 = { ...r2, versoes: { questionario: "q-caixa-v3", pontuacao: "pont-v1" } };
    const c = compararSessoes([r1, r3], GOVERNANCA);
    assert.equal(c.compativel, false);
    assert.equal(c.motivo, "versoes_diferentes");
    assert.equal(c.lado.length, 2);
    assert.equal(c.variacoes, undefined);
  });
});

// ---------------------------------------------------------------- instrumento q-caixa-v2

describe("instrumento q-caixa-v2", () => {
  // [código, título, enunciado, [[id, pontos, texto] × 4]]
  const ESPERADO = [
    ["Q01", "Papel estratégico e performance", "Qual é o papel da sua escola na definição das prioridades de desenvolvimento?", [
      ["h5upd", 1, "Atendemos principalmente a pedidos de treinamento, obrigações e necessidades imediatas."],
      ["7nsd8", 2, "Planejamos um portfólio de programas a partir de levantamentos de necessidades, com integração limitada às prioridades das áreas de negócio."],
      ["um5xu", 3, "Construímos as prioridades com as áreas de negócio, ligadas a competências, objetivos e indicadores das operações."],
      ["061ge", 4, "Atuamos como parceiros de performance: participamos das decisões e do redesenho do trabalho, antecipamos necessidades e ajustamos as prioridades continuamente."],
    ]],
    ["Q02", "Competências críticas e velocidade", "Como a sua escola identifica e desenvolve as competências de que o negócio precisa?", [
      ["hqga6", 1, "Identificamos necessidades principalmente quando surgem problemas, solicitações ou exigências de capacitação."],
      ["sbqiv", 2, "Mapeamos competências e lacunas periodicamente, com foco nas necessidades atuais e no calendário de programas."],
      ["omhmo", 3, "Mantemos um mapa de competências críticas conectado aos processos e às áreas de negócio, com evidências de lacunas e de evolução."],
      ["9plde", 4, "Detectamos cedo competências emergentes e respondemos em semanas, acompanhando o tempo até a proficiência e ajustando prioridades com evidências."],
    ]],
    ["Q03", "Aprendizagem no fluxo de trabalho", "Como o aprendizado se conecta ao trabalho real das pessoas atendidas pela sua escola?", [
      ["ppntb", 1, "A maior parte do aprendizado ocorre em treinamentos separados das atividades do dia a dia."],
      ["3m4g0", 2, "Incentivamos a aplicação dos conteúdos no trabalho, mas ela depende principalmente da iniciativa de cada pessoa ou gestor."],
      ["yimyx", 3, "Projetamos experiências com desafios reais, apoio à aplicação e recursos acessíveis durante a execução do trabalho."],
      ["u9z3u", 4, "Aprender faz parte da rotina: as pessoas encontram orientação no momento da necessidade, experimentam melhorias e retroalimentam processos e conteúdos continuamente."],
    ]],
    ["Q04", "Governança e escala do ecossistema", "Como a sua escola organiza, amplia e aprimora as soluções de aprendizagem?", [
      ["kdzkh", 1, "Criamos ou contratamos soluções para necessidades específicas, com pouca reutilização ou padronização."],
      ["kktbg", 2, "Ampliamos o acesso com catálogo, plataformas e conteúdos reutilizáveis, geridos de forma centralizada pela escola."],
      ["72pgw", 3, "Combinamos padrões comuns com adaptação local: replicamos soluções entre públicos e áreas e revisamos sua efetividade com dados."],
      ["qlr96", 4, "Operamos uma governança federada: escolas, áreas de negócio e especialistas criam e publicam soluções rapidamente, com padrões, papéis e controles comuns."],
    ]],
    ["Q05", "Protagonismo e cultura de aprendizagem", "Como é a cultura de aprendizagem entre as pessoas atendidas pela sua escola?", [
      ["axveh", 1, "Em geral, as pessoas participam quando convocadas ou para cumprir requisitos, e predomina a preocupação em evitar falhas."],
      ["f7365", 2, "Existem oportunidades de escolha e abertura para novas ideias, mas o engajamento depende de campanhas e da liderança de cada área."],
      ["aau7u", 3, "As pessoas assumem o próprio desenvolvimento, com tempo e apoio para aplicar o que aprendem e momentos estruturados para refletir sobre resultados e erros."],
      ["chytz", 4, "As pessoas propõem soluções, experimentam com limites claros e compartilham aprendizados, inclusive erros e riscos, em ambiente de confiança."],
    ]],
    ["Q06", "Liderança comprometida", "Como as lideranças participam da agenda de aprendizagem da sua escola?", [
      ["ieq3m", 1, "A participação ocorre principalmente na aprovação de treinamentos ou liberação de pessoas quando necessário."],
      ["mjfpv", 2, "Algumas lideranças apoiam programas e acompanham a participação, mas a responsabilidade permanece concentrada em T&D."],
      ["mzadt", 3, "As lideranças ajudam a definir prioridades, participam do desenvolvimento, dão feedback e acompanham a aplicação no trabalho."],
      ["fey47", 4, "A liderança incorpora aprendizagem às decisões de negócio, protege espaço para desenvolvimento e experimentação responsável e responde pela evolução das capacidades das equipes."],
    ]],
    ["Q07", "Carreira, reconhecimento e mobilidade", "Como a aprendizagem se conecta à carreira e ao reconhecimento das pessoas atendidas pela sua escola?", [
      ["suc24", 1, "Treinamentos e decisões de carreira funcionam, em geral, de forma independente."],
      ["s99yw", 2, "Existem planos de desenvolvimento e trilhas relacionados à carreira, mas a conexão com oportunidades e reconhecimento é irregular."],
      ["pvkrz", 3, "Competências desenvolvidas orientam planos de carreira, oportunidades internas, feedback e reconhecimento, com critérios claros."],
      ["9g6vi", 4, "Desenvolvimento, mobilidade e reconhecimento são coordenados pelas capacidades de hoje e do futuro, incluindo funções novas ou transformadas pela IA, com evidências de aplicação."],
    ]],
    ["Q08", "Conhecimento e aprendizagem integrados", "Como o conhecimento da organização se conecta às soluções de aprendizagem da sua escola?", [
      ["jwp7c", 1, "O conhecimento fica concentrado em pessoas, cursos ou equipes específicas, com compartilhamento informal."],
      ["nyng4", 2, "Temos repositórios e canais de compartilhamento, mas funcionam separados dos cursos e são atualizados por esforços pontuais."],
      ["qjo1h", 3, "Gestão do conhecimento e educação trabalham juntas: especialistas cocriam e atualizam conteúdos, e comunidades trocam soluções entre equipes e áreas."],
      ["hylhc", 4, "Trabalho, conhecimento e aprendizagem convergem: o que se aprende nas operações, com clientes e entre escolas é capturado e chega a quem precisa no momento do uso."],
    ]],
    ["Q09", "IA aplicada à aprendizagem", "Como a inteligência artificial é usada no desenvolvimento das pessoas atendidas pela sua escola?", [
      ["x23il", 1, "O uso é inexistente ou individual e informal, sem orientação da escola."],
      ["60egc", 2, "Há iniciativas pontuais, como apoio à produção de conteúdos, e orientações iniciais de uso responsável."],
      ["ycgby", 3, "A IA apoia de forma planejada a criação, a curadoria e a personalização das soluções, com diretrizes de segurança, privacidade e revisão humana."],
      ["ubkmu", 4, "A IA faz parte da experiência de aprendizagem no trabalho: orienta no momento da necessidade, adapta trilhas e gera dados para decisões, com governança e supervisão humana."],
    ]],
    ["Q10", "Mensuração de impacto", "Como a sua escola acompanha os resultados das iniciativas de aprendizagem?", [
      ["fzu5t", 1, "Acompanhamos principalmente oferta, presença, horas de treinamento, conclusão ou satisfação."],
      ["sifbh", 2, "Além da participação, avaliamos aprendizagem e evolução de competências em algumas iniciativas."],
      ["ontqz", 3, "Medimos aplicação no trabalho e indicadores de negócio definidos com as áreas, com linha de base quando possível."],
      ["svh2n", 4, "Usamos evidências de aplicação, resultados e custos para decidir investimentos, estimar contribuição e ROI quando viável, ajustar programas e testar continuamente novas hipóteses de valor."],
    ]],
  ];

  test("40 ids únicos, 10 perguntas, 4 opções cada, pontos {1,2,3,4} por pergunta", () => {
    assert.equal(V2.id, "q-caixa-v2");
    assert.equal(V2.perguntas.length, 10);
    const ids = V2.perguntas.flatMap((p) => p.opcoes.map((o) => o.id));
    assert.equal(ids.length, 40);
    assert.equal(new Set(ids).size, 40);
    for (const p of V2.perguntas) {
      assert.equal(p.opcoes.length, 4, p.codigo);
      assert.deepEqual(new Set(p.opcoes.map((o) => o.pontos)), new Set([1, 2, 3, 4]), p.codigo);
    }
  });

  test("títulos, enunciados, textos e ids idênticos à especificação", () => {
    assert.deepEqual(
      V2.perguntas.map((p) => [p.codigo, p.titulo, p.enunciado, p.opcoes.map((o) => [o.id, o.pontos, o.texto])]),
      ESPERADO
    );
  });

  test("ids das opções reescritas da v1 não existem mais", () => {
    const antigos = [
      "polcb", "5w0bf", "4b9uo", "no87p", "xnzee", "zpagw", "2y6uk", "b0pvk", "k6ntb", "jon3c", "krhs1", "xv27d",
      "m47fu", "r7dzy", "vzzu5", "7pnlp", "8wyfh", "m4551", "mm026", "mr4zy", "ye89o", "186m7", "3shgw", "4z3dq", "4pphu",
    ];
    const ids = new Set(V2.perguntas.flatMap((p) => p.opcoes.map((o) => o.id)));
    for (const id of antigos) assert.ok(!ids.has(id), id);
    assert.deepEqual(pontuar("q-caixa-v1", selecoes(uniforme(2))), { ok: false, erro: "versao_desconhecida" });
  });

  test("JSON público do questionário: sem nível, pontos, pontuação nem certificado", () => {
    const json = JSON.stringify(Q.paraPublico(Q.QUESTIONARIO_ATUAL));
    assert.doesNotMatch(json, /n[íi]vel/i);
    assert.doesNotMatch(json, /"pontos"|pontua[çc]/i);
    assert.doesNotMatch(json, /certific/i);
    assert.doesNotMatch(json, /benchmark/i);
  });
});

// ---------------------------------------------------------------- modelo 2026 e práticas prat-v2

describe("modelo de maturidade 2026", () => {
  test("níveis com nome, original, foco e característica", () => {
    assert.deepEqual(
      NIVEIS.map((n) => [n.nivel, n.nome, n.original, n.foco]),
      [
        [1, "Treinamento Transacional", "Static Training", "Responder às demandas imediatas de capacitação"],
        [2, "Aprendizagem em Escala", "Scaled Learning", "Democratizar o acesso e ampliar o alcance da aprendizagem"],
        [3, "Desenvolvimento Integrado", "Integrated Development", "Conectar competências, aprendizagem, carreira e estratégia de negócio"],
        [
          4,
          "Aprendizado Ágil",
          "Dynamic Enablement",
          "Antecipar necessidades e desenvolver continuamente as capacidades necessárias à evolução do negócio",
        ],
      ]
    );
    // O foco é frase sem ponto final: o telão o põe depois do rótulo "Foco"
    // e na lista do paradigma, onde o ponto sobraria.
    assert.ok(NIVEIS.every((n) => n.foco && !/[.;:]\s*$/.test(n.foco)));
    assert.equal(
      NIVEIS[3].caracteristica,
      "Convergência entre conhecimento, trabalho e aprendizagem, potencializada por IA e recursos adaptáveis às necessidades do momento."
    );
    assert.equal(NV.nomeDoNivel(2), "Aprendizagem em Escala");
    assert.equal(NV.nomeDoNivel(5), null);
    assert.equal(NV.FONTE_MODELO, "Adaptado do Corporate Learning Maturity Model — The Josh Bersin Company, 2026");
    assert.deepEqual(Object.values(NV.NOMENCLATURA_ANTERIOR), NOMES_ANTIGOS);
    assert.ok(NIVEIS.every((n) => !NOMES_ANTIGOS.includes(n.nome)));
  });

  test("evidências do nível 4 sempre com contexto, ressalva e fonte; paradigma", () => {
    const e = NV.EVIDENCIAS_NIVEL4;
    assert.equal(e.titulo, "Resultados das organizações no nível 4");
    assert.deepEqual(e.itens.map((x) => x.mult), ["10×", "6×", "16×"]);
    assert.equal(e.itens[1].texto, "mais chances de atingir ou superar metas financeiras");
    assert.equal(e.contexto, "Só 5% das organizações pesquisadas chegaram ao nível 4.");
    assert.equal(e.ressalva, "São associações identificadas na pesquisa, e não garantias de retorno financeiro nem relação causal.");
    assert.match(e.fonte, /^The Josh Bersin Company, The Definitive Guide to Corporate Learning \(2026\)/);
    assert.ok(Object.isFrozen(e.itens[0]));
    assert.match(NV.PARADIGMA, /^A maturidade da educação corporativa deixa de ser definida/);
    assert.match(NV.PARADIGMA, /no momento em que precisam\.$/);
  });
});

describe("práticas prat-v2", () => {
  const lista = PR.PRATICAS["prat-v2"];
  const porId = (id) => lista.find((p) => p.id === id);

  test("Q09 só tem as práticas de IA C19–C24", () => {
    assert.deepEqual(lista.filter((p) => p.dimensao === "Q09").map((p) => p.id), ["C19", "C20", "C21", "C22", "C23", "C24"]);
  });

  test("práticas da antiga Q09 remapeadas para Q05 e Q06, com o nível-alvo de antes", () => {
    const esperado = { P02: ["Q05", 2], P05: ["Q05", 3], P32: ["Q05", 3], P33: ["Q05", 2], P34: ["Q05", 3], P37: ["Q05", 2], C12: ["Q05", 4], P01: ["Q06", 2], P38: ["Q06", 3] };
    for (const [id, [dimensao, alvo]] of Object.entries(esperado)) {
      assert.equal(porId(id).dimensao, dimensao, id);
      assert.equal(porId(id).nivelAlvo, alvo, id);
    }
  });

  test("C19–C28: texto, dimensão, nível-alvo e origem", () => {
    const esperado = [
      ["C19", "Q09", 2, "Publicar diretrizes de uso responsável de IA na aprendizagem, alinhadas às políticas de segurança e dados."],
      ["C20", "Q09", 2, "Capacitar a equipe da escola para criar e revisar conteúdos com apoio de IA."],
      ["C21", "Q09", 3, "Pilotar IA na produção ou atualização de uma solução, com revisão humana e métricas de tempo e qualidade."],
      ["C22", "Q09", 3, "Testar personalização de trilhas ou recomendações com IA em um público definido."],
      ["C23", "Q09", 4, "Oferecer assistente de IA com base de conhecimento curada no fluxo de trabalho, com supervisão humana."],
      ["C24", "Q09", 4, "Usar dados de uso e desempenho para ajustar as soluções continuamente."],
      ["C25", "Q04", 4, "Instituir governança federada: padrões, papéis e controles comuns para que áreas e especialistas publiquem soluções."],
      ["C26", "Q08", 3, "Integrar gestão do conhecimento e educação: especialistas cocriam e atualizam conteúdos em base curada."],
      ["C27", "Q02", 3, "Medir o tempo até a proficiência nas competências críticas."],
      ["C28", "Q07", 4, "Mapear funções novas ou transformadas pela IA e abrir trilhas de desenvolvimento para elas."],
    ];
    assert.deepEqual(
      lista.filter((p) => p.origem === "complementar-2026").map((p) => [p.id, p.dimensao, p.nivelAlvo, p.texto]),
      esperado
    );
    for (const [id] of esperado) assert.equal(porId(id).categoria, "Complementar", id);
  });

  test("salvaguardas: COM_SALVAGUARDA (somente leitura) e SALVAGUARDA_IA", () => {
    const ids = ["P02", "P06", "P09", "P38", "C19", "C20", "C21", "C22", "C23", "C24"];
    assert.ok(PR.COM_SALVAGUARDA instanceof Set);
    assert.deepEqual([...PR.COM_SALVAGUARDA].sort(), ids.slice().sort());
    assert.deepEqual(lista.filter((p) => p.salvaguarda).map((p) => p.id), ids);
    assert.throws(() => PR.COM_SALVAGUARDA.add("P01"), TypeError);
    assert.throws(() => PR.COM_SALVAGUARDA.delete("P02"), TypeError);
    assert.throws(() => PR.COM_SALVAGUARDA.clear(), TypeError);
    assert.equal(PR.COM_SALVAGUARDA.size, 10);
    assert.equal(
      PR.SALVAGUARDA_IA,
      "Não insira dados de clientes, dados pessoais ou informações sigilosas em ferramentas de IA não homologadas pela Caixa."
    );
  });

  test("ações e indicadores revisados; exemplos por alvo inalterados", () => {
    const esperado = {
      Q02: ["Mapear competências críticas e medir o tempo até a proficiência.", "tempo até a proficiência nas competências críticas"],
      Q04: ["Definir padrões comuns e reutilizar soluções entre escolas e áreas.", "taxa de reutilização e tempo para publicar ou escalar solução"],
      Q05: ["Tornar oportunidades visíveis e criar rotina de reflexão sem retaliação.", "adesão voluntária e melhorias propostas pelas equipes"],
      Q08: ["Conectar especialistas e base de conhecimento às soluções da escola.", "conteúdos atualizados por especialistas e soluções reutilizadas"],
      Q09: ["Publicar diretrizes e pilotar IA em uma solução, com revisão humana.", "% de soluções produzidas ou atualizadas com IA e revisão humana; tempo de produção"],
    };
    for (const [q, [acao, indicador]] of Object.entries(esperado)) {
      assert.deepEqual(PR.ACOES[q], { acao, indicador }, q);
    }
    assert.deepEqual(Object.keys(PR.ACOES_POR_ALVO), ["Q03:2", "Q10:3"]);
  });
});

// ---------------------------------------------------------------- prat-v3 (revisão de texto)

describe("práticas prat-v3 — revisão de texto, prat-v2 intacta", () => {
  const v2 = PR.PRATICAS["prat-v2"];
  const v3 = PR.PRATICAS["prat-v3"];
  const alto = (over) => ({ ...Object.fromEntries(Q.CODIGOS.map((c) => [c, 3.6])), ...over });
  // Indicadores que a prat-v3 reescreveu, com o texto da prat-v2 e o novo.
  const REVISADOS = {
    Q01: ["% prioridades educacionais ligadas a objetivo de negócio", "% de prioridades educacionais ligadas a objetivo de negócio"],
    Q03: ["% participantes com evidência de aplicação", "% de participantes com evidência de aplicação"],
    Q06: ["% líderes com acompanhamento de aplicação", "% de líderes com acompanhamento de aplicação"],
    Q07: ["% pessoas com plano de desenvolvimento vinculado a competências", "% de pessoas com plano de desenvolvimento vinculado a competências"],
    Q10: ["% programas prioritários com indicadores e linha de base", "% de programas prioritários com indicadores e linha de base"],
  };

  test("mesma estrutura da prat-v2 (ids, ordem, dimensão, nível-alvo, origem, salvaguarda); só C02 muda de texto", () => {
    const semTexto = (lista) => lista.map(({ texto, ...resto }) => resto);
    assert.deepEqual(semTexto(v3), semTexto(v2));
    assert.deepEqual(v3.filter((p, i) => p.texto !== v2[i].texto).map((p) => p.id), ["C02"]);
    assert.equal(v3.find((p) => p.id === "C02").texto, "Mapear competências do negócio principal e lacunas por processo.");
    assert.equal(v2.find((p) => p.id === "C02").texto, "Mapear competências do core-business e lacunas por processo.");
    assert.ok(Object.isFrozen(v3) && Object.isFrozen(v3[0]));
    assert.ok(!v3.some((p) => /core-business/.test(p.texto)));
  });

  test("ações por versão: prat-v2 como estava; prat-v3 com todo indicador percentual em \"% de …\"", () => {
    assert.deepEqual(Object.keys(PR.ACOES_POR_VERSAO), ["prat-v2", "prat-v3"]);
    const a2 = PR.obterAcoes("prat-v2");
    const a3 = PR.obterAcoes("prat-v3");
    assert.equal(PR.obterAcoes("prat-v1"), null);
    assert.equal(PR.obterAcoes("toString"), null);
    // Os atalhos ACOES/ACOES_POR_ALVO são os da versão atual.
    assert.equal(PR.ACOES, a3.geral);
    assert.equal(PR.ACOES_POR_ALVO, a3.porAlvo);
    assert.deepEqual(Object.keys(a3.geral), Q.CODIGOS);
    for (const q of Q.CODIGOS) {
      assert.equal(a3.geral[q].acao, a2.geral[q].acao, q);
      if (REVISADOS[q]) {
        assert.equal(a2.geral[q].indicador, REVISADOS[q][0], q);
        assert.equal(a3.geral[q].indicador, REVISADOS[q][1], q);
      } else {
        assert.deepEqual(a3.geral[q], a2.geral[q], q);
      }
    }
    assert.deepEqual(a3.porAlvo, a2.porAlvo);
    const percentuais = [...Object.values(a3.geral), ...Object.values(a3.porAlvo)].map((a) => a.indicador).filter((t) => t.startsWith("%"));
    assert.ok(percentuais.length >= 8);
    for (const t of percentuais) assert.match(t, /^% de /, t);
    assert.ok(Object.isFrozen(a3.geral) && Object.isFrozen(a3.geral.Q03) && Object.isFrozen(PR.ACOES_POR_VERSAO["prat-v3"]));
  });

  test("recomendar usa os indicadores da versão de práticas congelada", () => {
    for (const mediasQ of [alto({ Q01: 2.6, Q03: 2.7, Q06: 2.8 }), alto({ Q07: 2.6, Q10: 2.7 })]) {
      const r2 = recomendar({ mediasQ, n: 10, praticasVersao: "prat-v2" });
      const r3 = recomendar({ mediasQ, n: 10, praticasVersao: "prat-v3" });
      assert.deepEqual(r3.versoes, { praticas: "prat-v3", recomendacao: "rec-v1" });
      assert.deepEqual(r2.prioridades.map((p) => p.dimensao), r3.prioridades.map((p) => p.dimensao));
      for (const [p2, p3] of r2.prioridades.map((p, i) => [p, r3.prioridades[i]])) {
        assert.equal(p2.alvo, 4, p2.dimensao);
        assert.equal(p2.indicador, REVISADOS[p2.dimensao][0], p2.dimensao);
        assert.equal(p3.indicador, REVISADOS[p3.dimensao][1], p3.dimensao);
        assert.equal(p3.acao, p2.acao, p2.dimensao);
      }
    }
    // Sem versão explícita vale a atual.
    const mediasQ = alto({ Q03: 2.7 });
    assert.deepEqual(recomendar({ mediasQ, n: 10 }), recomendar({ mediasQ, n: 10, praticasVersao: "prat-v3" }));
  });

  test("a visão segue a versão da sessão: prat-v2 mantém os textos antigos, prat-v3 traz os revisados", () => {
    const subs = repetir(6, GOVERNANCA, [4, 4, 3, 4, 4, 4, 4, 4, 4, 4]);
    const versoes = { questionario: "q-caixa-v2", pontuacao: "pont-v1", recomendacao: "rec-v1", benchmarks: { br: "br-educorp-v1", eua: "eua-bersin-v1" }, roi: "roi-v1" };
    const c02 = (v) => v.catalogo.find((p) => p.id === "C02").texto;
    const ind = (v) => v.recomendacoes.caixa.prioridades.find((p) => p.dimensao === "Q03").indicador;
    const antiga = visaoDe(subs, { versoes: { ...versoes, praticas: "prat-v2" } });
    const nova = visaoDe(subs, { versoes: { ...versoes, praticas: "prat-v3" } });
    assert.equal(antiga.versoes.praticas, "prat-v2");
    assert.equal(nova.versoes.praticas, "prat-v3");
    assert.equal(c02(antiga), "Mapear competências do core-business e lacunas por processo.");
    assert.equal(c02(nova), "Mapear competências do negócio principal e lacunas por processo.");
    assert.equal(ind(antiga), REVISADOS.Q03[0]);
    assert.equal(ind(nova), REVISADOS.Q03[1]);
  });
});

// ---------------------------------------------------------------- recomendações com prat-v2

describe("recomendações — prat-v2", () => {
  const alto = (over) => ({ ...Object.fromEntries(Q.CODIGOS.map((c) => [c, 3.6])), ...over });

  test("Q09 traz SALVAGUARDA_IA além da geral; as demais dimensões só a geral", () => {
    const entrada = { mediasQ: alto({ Q09: 1.2, Q05: 2.6, Q04: 3.0 }), n: 14, praticasVersao: "prat-v2" };
    const r = recomendar(entrada);
    assert.deepEqual(r.prioridades.map((p) => p.dimensao), ["Q09", "Q05", "Q04"]);
    const [q09, q05, q04] = r.prioridades;
    assert.deepEqual(q09.salvaguardas, [PR.SALVAGUARDA, PR.SALVAGUARDA_IA]);
    assert.deepEqual(q05.salvaguardas, [PR.SALVAGUARDA]);
    assert.deepEqual(q04.salvaguardas, [PR.SALVAGUARDA]);
    assert.equal(r.salvaguarda, PR.SALVAGUARDA);
    assert.deepEqual(q09.praticas.map((p) => p.id), ["C19", "C20"]);
    assert.equal(q09.acao, PR.ACOES.Q09.acao);
    assert.equal(q09.indicador, PR.ACOES.Q09.indicador);
    // Q05 alvo 4: práticas remapeadas da antiga Q09 entram aqui.
    assert.deepEqual(q05.praticas.map((p) => p.id), ["P09", "P14"]);
    assert.deepEqual(recomendar(entrada), r);
  });

  test("Q09 nos níveis-alvo 3 e 4 indica as práticas de IA correspondentes", () => {
    assert.deepEqual(
      recomendar({ mediasQ: alto({ Q09: 2.0 }), n: 9 }).prioridades[0].praticas.map((p) => p.id),
      ["C21", "C22"]
    );
    assert.deepEqual(
      recomendar({ mediasQ: alto({ Q09: 3.0 }), n: 9 }).prioridades[0].praticas.map((p) => p.id),
      ["C23", "C24"]
    );
  });

  test("Q05 alvo 2 e alvo 3 combinam práticas originais e remapeadas", () => {
    assert.deepEqual(
      recomendar({ mediasQ: alto({ Q05: 1.2 }), n: 9 }).prioridades[0].praticas.map((p) => p.id),
      ["P02", "P23"]
    );
    assert.deepEqual(
      recomendar({ mediasQ: alto({ Q05: 2.0 }), n: 9 }).prioridades[0].praticas.map((p) => p.id),
      ["P04", "P05"]
    );
  });
});

// ---------------------------------------------------------------- ROI: calculadora

describe("ROI — calculadora (roi-calculadora-v1)", () => {
  const C = ROI.SEMENTE_CALCULADORA;
  const publicada = { ...C, status: "publicado", responsavel: "uid-teste", aprovadoEm: "2026-12-08T12:00:00Z" };

  test("semente: faixas, ROI% coerente com a razão, rótulo de origem e referências", () => {
    assert.deepEqual(ROI.SEMENTES_ROI.map((m) => m.id), ["roi-v1", "roi-calculadora-v1"]);
    assert.equal(ROI.SEMENTES_ROI[0], ROI.SEMENTE_ROI);
    assert.equal(C.status, "validado");
    assert.equal(C.responsavel, null);
    assert.equal(C.aprovadoEm, null);
    assert.equal(C.unidade, "R$ por R$ 1 investido (benefício ÷ custo)");
    assert.deepEqual(
      C.niveis.map((l) => [l.nivel, l.rotuloCalculadora, l.min, l.max, l.roiPctMin, l.roiPctMax]),
      [
        [1, "Transacional & Essencial", 0.8, 1.2, -20, 20],
        [2, "Estabelecida & Florescendo", 1.2, 2.0, 20, 100],
        [3, "Compreensiva & Escalando", 2.0, 4.0, 100, 300],
        [4, "Ágil & Indispensável", 4.0, 8.0, 300, 700],
      ]
    );
    for (const l of C.niveis) {
      assert.equal(l.unidade, C.unidade);
      assert.equal(l.central, null);
      assert.equal(typeof l.premissas, "string");
      assert.ok(Math.abs((l.min - 1) * 100 - l.roiPctMin) < 1e-9, `nível ${l.nivel} mín.`);
      assert.ok(Math.abs((l.max - 1) * 100 - l.roiPctMax) < 1e-9, `nível ${l.nivel} máx.`);
    }
    assert.equal(C.premissas.length, 3);
    assert.equal(C.referencias.length, 8);
    for (const r of C.referencias) assert.deepEqual(Object.keys(r), ["programa", "contexto", "retorno", "fonte"]);
    assert.ok(Object.isFrozen(C.niveis[0]));
  });

  test("MATRIZ: faixa com a nomenclatura anterior; potencial do nível 4 revisado", () => {
    assert.deepEqual(ROI.MATRIZ.map((m) => m.faixa), NOMES_ANTIGOS);
    assert.equal(ROI.MATRIZ[3].potencial, "Capacidade adaptativa, inovação e performance");
    assert.ok(ROI.MATRIZ.every((m) => !/a confirmar/.test(m.faixa)));
  });

  test("roiNumericoDisponivel: validado → false; publicado → true; nível incompleto → false", () => {
    assert.equal(ROI.roiNumericoDisponivel(C), false);
    assert.equal(ROI.roiNumericoDisponivel(publicada), true);
    const semMin = { ...publicada, niveis: publicada.niveis.map((l) => (l.nivel === 3 ? { ...l, min: null } : l)) };
    assert.equal(ROI.roiNumericoDisponivel(semMin), false);
    const semMax = { ...publicada, niveis: publicada.niveis.map((l) => (l.nivel === 1 ? { ...l, max: undefined } : l)) };
    assert.equal(ROI.roiNumericoDisponivel(semMax), false);
    const semNivel4 = { ...publicada, niveis: publicada.niveis.filter((l) => l.nivel !== 4) };
    assert.equal(ROI.roiNumericoDisponivel(semNivel4), false);
  });

  const subs = [
    ...repetir(10, GOVERNANCA, uniforme(2)), // B: N2
    ...repetir(8, TECNOLOGIA, uniforme(4)), // D: N4
    ...repetir(4, HABITACAO, uniforme(3)), // A: N3, só 4 respostas
  ];

  test("visão com o modelo publicado: faixas, unidade, origem, premissas e referências", () => {
    const v = visaoDe(subs, {}, { roiModelo: publicada });
    const m = v.roi.modelo;
    assert.equal(m.id, "roi-calculadora-v1");
    assert.equal(m.numerico, true);
    assert.equal(m.unidade, C.unidade);
    assert.equal(m.modeloOrigem, C.modeloOrigem);
    assert.deepEqual(m.premissas, C.premissas.slice());
    assert.deepEqual(m.referencias, C.referencias.map((r) => ({ ...r })));
    assert.deepEqual(
      v.roi.estagios.map((e) => [e.nivel, e.faixa.min, e.faixa.max, e.faixa.roiPctMin, e.faixa.roiPctMax, e.faixa.rotuloCalculadora]),
      C.niveis.map((l) => [l.nivel, l.min, l.max, l.roiPctMin, l.roiPctMax, l.rotuloCalculadora])
    );
    assert.deepEqual(
      v.roi.estagios.map((e) => [e.nome, e.original, e.foco]),
      NIVEIS.map((n) => [n.nome, n.original, n.foco])
    );
    assert.equal(v.roi.porEscola.B.faixaAtual.min, 1.2);
    assert.equal(v.roi.porEscola.B.faixaProxima.max, 4.0);
    assert.equal(v.roi.porEscola.D.faixaAtual.roiPctMax, 700);
    assert.equal(v.roi.porEscola.D.faixaProxima, null);
    // Caixa = 10×N2 + 8×N4 + 4×N3 → média (20 + 32 + 12) / 22 ≈ 2,91 → N3
    assert.equal(v.roi.porEscola.A.faixaAtual.min, 2.0);
    assert.deepEqual(Object.keys(v.roi.caixa), ["nivel", "valorAtual", "proximo", "faixaAtual", "faixaProxima"]);
    assert.equal(v.roi.caixa.nivel, v.pulso.nivel);
    assert.equal(v.roi.caixa.nivel, 3);
    assert.equal(v.roi.caixa.faixaAtual.min, 2.0);
    assert.equal(v.roi.caixa.faixaProxima.min, 4.0);
    assert.deepEqual(v.roi.caixa.proximo, { nivel: 4, potencial: ROI.MATRIZ[3].potencial });
  });

  test("escola com poucas respostas ganha faixa e aparece na escada", () => {
    const v = visaoDe(subs, {}, { roiModelo: publicada });
    assert.equal(escolaPorChave(v, "A").status, "elegivel");
    assert.equal(escolaPorChave(v, "A").n, 4);
    assert.deepEqual(Object.keys(v.roi.porEscola), ["A", "B", "D"]);
    assert.equal(v.roi.porEscola.A.nivel, 3);
    assert.ok(v.roi.estagios.find((e) => e.nivel === 3).escolas.includes("A"));
  });

  test("com modelo publicado, as respostas de uma escola pequena mudam a Caixa e a escola", () => {
    const eleg = repetir(10, GOVERNANCA, [3, 2, 3, 2, 3, 2, 3, 2, 3, 2]);
    const extra = { roiModelo: publicada };
    const a = visaoDe([...eleg, ...repetir(4, HABITACAO, uniforme(1))], {}, extra);
    const b = visaoDe([...eleg, ...repetir(4, HABITACAO, uniforme(4))], {}, extra);
    assert.notDeepEqual(a.roi.porEscola.A, b.roi.porEscola.A);
    assert.notDeepEqual(a.roi.caixa, b.roi.caixa);
  });

  test("roi.caixa só é null sem nenhuma resposta; dois grupos pequenos já têm Caixa", () => {
    for (const roiModelo of [publicada, ROI.SEMENTE_ROI]) {
      const v = visaoDe([...repetir(2, HABITACAO, uniforme(1)), ...repetir(2, VAREJO, uniforme(4))], {}, { roiModelo });
      assert.equal(v.pulso.media, 2.5);
      assert.equal(v.roi.caixa.nivel, v.pulso.nivel);
      assert.deepEqual(Object.keys(v.roi.porEscola), ["A", "C"]);
      assert.equal(visaoDe([], {}, { roiModelo }).roi.caixa, null);
    }
  });

  test("sem publicação: detalhes numéricos nulos e roi.caixa só qualitativo", () => {
    for (const roiModelo of [C, ROI.SEMENTE_ROI, null]) {
      const v = visaoDe(subs, {}, { roiModelo });
      const m = v.roi.modelo;
      assert.equal(m.numerico, false);
      for (const campo of ["unidade", "modeloOrigem", "premissas", "referencias"]) assert.equal(m[campo], null, campo);
      assert.equal(v.roi.caixa.nivel, 3);
      assert.equal(v.roi.caixa.faixaAtual, null);
      assert.equal(v.roi.caixa.faixaProxima, null);
      assert.ok(v.roi.estagios.every((e) => e.faixa === null));
      assert.ok(!/R\$|0,8|1\.2/.test(JSON.stringify(v.roi)));
    }
  });

  test("modelo cadastrado no admin (unidade só por nível) também expõe a unidade", () => {
    const admin = {
      id: "roi-v3-abcd",
      versao: 3,
      rotulo: "Outro modelo",
      status: "publicado",
      fonte: "Fonte",
      niveis: [1, 2, 3, 4].map((nivel) => ({ nivel, unidade: "x", min: nivel, max: nivel + 1, premissas: "texto" })),
    };
    const v = visaoDe(subs, {}, { roiModelo: admin });
    assert.equal(v.roi.modelo.unidade, "x");
    assert.deepEqual(v.roi.modelo.premissas, []);
    assert.deepEqual(v.roi.modelo.referencias, []);
    assert.equal(v.roi.modelo.modeloOrigem, null);
    assert.equal(v.roi.estagios[0].faixa.roiPctMin, null);
  });
});

// ---------------------------------------------------------------- VISAO: campos do modelo 2026

describe("visão — modelo 2026 e benchmarks das pesquisas de 2026", () => {
  const subs = [...repetir(10, GOVERNANCA, uniforme(3)), ...repetir(6, TECNOLOGIA, uniforme(2))];

  test("níveis 2026 com original e foco; nenhum nome antigo em VISAO.niveis", () => {
    const v = visaoDe(subs);
    assert.deepEqual(
      v.niveis,
      NIVEIS.map((n) => ({ nivel: n.nivel, nome: n.nome, original: n.original, foco: n.foco, caracteristica: n.caracteristica }))
    );
    const json = JSON.stringify(v.niveis);
    for (const nome of NOMES_ANTIGOS) assert.ok(!json.includes(nome), nome);
    assert.ok(!JSON.stringify(v.roi.estagios).includes("&"));
  });

  test("modeloMaturidade constante, sem depender de dados", () => {
    const v = visaoDe(subs);
    const esperado = { fonte: NV.FONTE_MODELO, evidenciasNivel4: NV.EVIDENCIAS_NIVEL4, paradigma: NV.PARADIGMA };
    assert.deepEqual(v.modeloMaturidade, esperado);
    assert.deepEqual(visaoDe([]).modeloMaturidade, esperado);
    // Cópia: quem recebe a visão não mexe no conteúdo compartilhado.
    assert.ok(!Object.isFrozen(v.modeloMaturidade.evidenciasNivel4));
  });

  test("séries com modeloOrigem; notaModelo também nas notas", () => {
    const v = visaoDe(subs);
    assert.deepEqual(
      v.benchmark.series.map((s) => [s.id, s.modeloOrigem]),
      [
        ["br", "Modelo atual (níveis de 2026)"],
        ["eua", "Modelo atual (níveis de 2026)"],
        ["caixa", null],
      ]
    );
    assert.equal(v.benchmark.notaModelo, NOTA_MODELO);
    assert.deepEqual(v.benchmark.notas.slice(0, 3), [NOTA_BR, NOTA_EUA, NOTA_MODELO]);
    assert.ok(!v.benchmark.notas.some((n) => /a Josh Bersin Company|EduCorp|EUA\*|não verificad|anterior/.test(n)));
    assert.deepEqual(v.benchmark.series.slice(0, 2).map((s) => [s.verificacao, s.origem]), [
      ["verificado", "Pesquisa Alun Business realizada em 2026 (participantes da amostra)"],
      ["verificado", "The Josh Bersin Company, 2026 – dados da pesquisa nos EUA"],
    ]);
  });

  test("documento-semente antigo ganha a descrição do código; percentuais do documento", () => {
    // Como os documentos v1 estão gravados em produção antes da troca das fontes.
    const antigoEua = {
      id: "eua-bersin-v1", grupo: "eua", versao: 1, rotulo: "Referência EUA* (modelo anterior)", percentuais: [15, 38, 35, 12],
      origem: "Josh Bersin Company, 2025 — conforme material fornecido pelo contratante", verificacao: "nao_verificado",
      nota: "Fonte primária, ano, universo e geografia não confirmados independentemente.", modeloOrigem: "Nomenclatura anterior (The Josh Bersin Company, 2025)",
    };
    const antigoBr = {
      id: "br-educorp-v1", grupo: "br", versao: 1, rotulo: "Brasil — amostra EduCorp (modelo anterior)", percentuais: [46, 32, 14, 8],
      origem: "Participantes do curso EduCorp Alura + FIAP, conforme rodapé do slide", verificacao: "nao_verificado",
      nota: "Não é amostra nacional representativa de empresas.", modeloOrigem: "Nomenclatura anterior (2025)",
    };
    const v = visaoDe(subs, {}, { benchmarks: { br: antigoBr, eua: antigoEua } });
    const [br, eua] = v.benchmark.series;
    assert.equal(br.rotulo, "Brasil — pesquisa Alun Business, 2026");
    assert.equal(eua.rotulo, "EUA — The Josh Bersin Company, 2026");
    for (const s of [br, eua]) {
      assert.equal(s.modeloOrigem, "Modelo atual (níveis de 2026)");
      assert.equal(s.verificacao, "verificado");
      assert.equal(s.nota, null);
      assert.equal(s.versao, 1);
      assert.doesNotMatch(s.origem, /EduCorp|2025/);
    }
    assert.deepEqual(eua.percentuais, [15, 38, 35, 12]);
    // Os percentuais vêm sempre do documento, mesmo de uma semente.
    const v2 = visaoDe(subs, {}, { benchmarks: { br: { ...antigoBr, percentuais: [40, 30, 20, 10] }, eua: antigoEua } });
    assert.deepEqual(v2.benchmark.series[0].percentuais, [40, 30, 20, 10]);
  });

  test("benchmark cadastrado no admin: usa rótulo, origem e verificação próprios; sem regra de asterisco", () => {
    const novo = { id: "eua-v3-abcd", grupo: "eua", versao: 3, rotulo: "EUA — outra pesquisa", modeloOrigem: "Modelo 2027", percentuais: [10, 40, 40, 10],
      origem: "Outra fonte", verificacao: "nao_verificado", nota: "Nota própria." };
    const v1 = visaoDe(subs, {}, { benchmarks: { br: SEMENTES[0], eua: novo } });
    const s1 = v1.benchmark.series[1];
    assert.deepEqual([s1.rotulo, s1.modeloOrigem, s1.origem, s1.verificacao, s1.nota], ["EUA — outra pesquisa", "Modelo 2027", "Outra fonte", "nao_verificado", "Nota própria."]);
    // Sem rótulo: vem da semente mais recente do grupo. Modelo de origem e
    // verificação nunca são herdados: ninguém afirmou que esta versão usa o
    // modelo atual (o admin a trata como de modelo anterior).
    const semRotulo = { ...novo, id: "eua-v4-abcd", rotulo: "  ", modeloOrigem: null, verificacao: undefined };
    const s2 = visaoDe(subs, {}, { benchmarks: { br: SEMENTES[0], eua: semRotulo } }).benchmark.series[1];
    assert.equal(s2.rotulo, "EUA — The Josh Bersin Company, 2026");
    assert.equal(s2.modeloOrigem, null);
    assert.equal(s2.verificacao, "nao_verificado");
  });

  test("A23: catálogo com salvaguarda (texto ou null); SALVAGUARDA_IA só em C19–C24, a mesma dos cartões da Q09", () => {
    const v = visaoDe(subs);
    assert.equal(v.catalogo.length, 66);
    for (const p of v.catalogo) {
      assert.deepEqual(Object.keys(p).sort(), ["categoria", "dimensao", "id", "nivelAlvo", "origem", "salvaguarda", "texto"], p.id);
      assert.ok(p.salvaguarda === null || typeof p.salvaguarda === "string", p.id);
    }
    const comAviso = v.catalogo.filter((p) => p.salvaguarda !== null);
    assert.deepEqual(comAviso.map((p) => p.id), ["C19", "C20", "C21", "C22", "C23", "C24"]);
    for (const p of comAviso) assert.equal(p.salvaguarda, PR.SALVAGUARDA_IA, p.id);
    const porId = Object.fromEntries(v.catalogo.map((p) => [p.id, p]));
    // Estão em COM_SALVAGUARDA, mas a salvaguarda de contexto regulado já
    // está no próprio texto: sem aviso repetido.
    for (const id of ["P02", "P06", "P09", "P38"]) {
      assert.ok(PR.COM_SALVAGUARDA.has(id), id);
      assert.equal(porId[id].salvaguarda, null, id);
    }
    // A salvaguarda geral não se repete item a item (vai em recomendacoes.*.salvaguarda).
    assert.ok(!v.catalogo.some((p) => p.salvaguarda === PR.SALVAGUARDA));
    // Mesmo texto do cartão de prioridade: a Q09 recomendada traz, entre as
    // salvaguardas, a de cada prática que o catálogo marca.
    const mediasQ = Object.fromEntries(Q.CODIGOS.map((c) => [c, c === "Q09" ? 1.2 : 3.6]));
    const q09 = recomendar({ mediasQ, n: 14, praticasVersao: "prat-v2" }).prioridades.find((p) => p.dimensao === "Q09");
    assert.ok(q09 && q09.praticas.length > 0);
    for (const pr of q09.praticas) {
      assert.ok(porId[pr.id].salvaguarda, pr.id);
      assert.ok(q09.salvaguardas.includes(porId[pr.id].salvaguarda), pr.id);
    }
  });
});

// ---------------------------------------------------------------- CSV com o modelo 2026

describe("CSV — modelo 2026", () => {
  const subs = [
    ...repetir(10, GOVERNANCA, [3, 3, 3, 3, 3, 3, 3, 3, 1, 3]),
    ...repetir(7, TECNOLOGIA, uniforme(2)),
  ];

  test("nomes de nível 2026, versões v2 e nota de modelo dos benchmarks", () => {
    const v = visaoDe(subs);
    const csv = exportarAgregado(v, sessaoBase());
    assert.ok(csv.includes("Questionário;q-caixa-v2"));
    assert.ok(csv.includes("Práticas;prat-v2"));
    assert.ok(csv.includes(NOTA_MODELO));
    assert.ok(csv.includes(NV.FONTE_MODELO));
    assert.ok(csv.includes("3 — Desenvolvimento Integrado"));
    assert.ok(csv.includes("2 — Aprendizagem em Escala"));
    assert.ok(csv.includes("Brasil — pesquisa Alun Business, 2026"));
    assert.ok(csv.includes("EUA — The Josh Bersin Company, 2026"));
    assert.ok(csv.includes("Modelo atual (níveis de 2026)"));
    assert.ok(csv.includes(`Nota;${NOTA_BR}`) && csv.includes(`Nota;${NOTA_EUA}`));
    assert.doesNotMatch(csv, /EduCorp|EUA\*|Nomenclatura anterior/);
    // Verificação dos benchmarks com rótulo legível, não o código interno.
    assert.ok(csv.includes(";Verificado;"), "coluna Verificação legível");
    assert.ok(!csv.includes("nao_verificado") && !csv.includes(";verificado;"));
    for (const nome of NOMES_ANTIGOS) assert.ok(!csv.includes(nome), nome);
    // Q09 recomendada → salvaguarda de IA na exportação.
    assert.ok(csv.includes(`Salvaguarda (IA);${PR.SALVAGUARDA_IA}`));
  });

  test("com a calculadora publicada, nomes antigos só como origem da faixa", () => {
    const publicada = { ...ROI.SEMENTE_CALCULADORA, status: "publicado" };
    const v = visaoDe(subs, {}, { roiModelo: publicada });
    const linhas = exportarAgregado(v, sessaoBase()).split("\r\n");
    const comNomeAntigo = linhas.filter((l) => NOMES_ANTIGOS.some((n) => l.includes(n)));
    assert.equal(comNomeAntigo.length, 4);
    comNomeAntigo.forEach((l, i) => {
      const cols = l.split(";");
      assert.equal(cols[0], `${i + 1} — ${NIVEIS[i].nome}`);
      assert.equal(cols[1], NOMES_ANTIGOS[i]);
    });
    assert.ok(linhas.includes("Unidade;R$ por R$ 1 investido (benefício ÷ custo)"));
    assert.ok(linhas.some((l) => l.startsWith("Premissa;")));
    assert.ok(linhas.some((l) => l.startsWith("Apoio educacional;Cigna (EUA), 2012–2014;2,29;")));
  });

  test("sessão sem versões congeladas cita as versões que a visão usou", () => {
    const sessao = sessaoBase({ status: "rascunho", versoes: {} });
    const v = montarVisao({ sessao, agregado: null, agora: AGORA });
    const csv = exportarAgregado(v, sessao);
    assert.ok(csv.includes(`Questionário;${Q.QUESTIONARIO_ATUAL}`));
    assert.ok(csv.includes(`Práticas;${PR.PRATICAS_ATUAL}`));
  });
});

// A29 (servidor): a média exibida com duas casas nunca contradiz o nível —
// mesma regra de G.media (telão) e fmtMedia (admin). O cartão de "Próximos
// passos" mostra lado a lado o número do telão e o texto daqui.
describe("A29: média de exibição no servidor (texto e CSV)", () => {
  test("arredonda normal e só na beira do corte mostra corte − 0,01", () => {
    assert.equal(mediaExibicao(524 / 210), 2.49);
    assert.equal(mediaExibicao(3499 / 1000), 3.49);
    assert.equal(mediaExibicao(502 / 201), 2.49);
    assert.equal(mediaExibicao(2.3), 2.3);
    assert.equal(mediaExibicao(2.5), 2.5);
    assert.equal(mediaExibicao(2.81), 2.81);
    assert.equal(mediaExibicao(null), null);
    for (let n = 1; n <= 300; n++) {
      for (let soma = n; soma <= 4 * n; soma++) {
        const m = soma / n;
        assert.equal(nivelDaMedia(mediaExibicao(m)), nivelDaMedia(m), `${soma}/${n}`);
        assert.ok(Math.abs(mediaExibicao(m) - m) <= 0.0100001, `${soma}/${n}`);
      }
    }
  });

  test("'por que agora' não diz 'Média 2,50' para dimensão no nível 2", () => {
    const mediasQ = Object.fromEntries(V2.perguntas.map((p) => [p.codigo, 3.2]));
    mediasQ.Q04 = 502 / 201;
    const r = recomendar({ mediasQ, n: 201 });
    const q04 = r.prioridades.find((p) => p.dimensao === "Q04");
    assert.ok(q04, "Q04 prioritária");
    assert.equal(q04.nivelDimensao, 2);
    assert.match(q04.porQueAgora, /^Média 2,49 em 201 respostas: a dimensão está no nível 2/);
  });
});
