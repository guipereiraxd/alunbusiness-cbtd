"use strict";

// Pontuação pont-v2 (média com pesos e régua de três quartos), instrumento
// q-caixa-v3 e o despacho por versão no motor.
// Rodar: cd functions && node --test test/pontuacao-v2.test.js
//
// test/motor.test.js continua sendo a referência do q-caixa-v2 com a pont-v1
// e não foi reescrito. Aqui ficam os casos da regra nova e as provas de que
// a antiga não mudou: a paridade com a função de antes em todos os jeitos de
// responder e o CSV de uma sessão pont-v1, conferido byte a byte por hash.
//
// Os números de referência da pont-v2 (contagens e perfis) foram calculados
// à parte, fora deste código, e estão repetidos aqui de propósito.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const Q = require("../src/conteudo/questionario");
const P = require("../src/motor/pontuacao");
const AG = require("../src/motor/agregacao");
const { recomendar } = require("../src/motor/recomendacoes");
const { montarVisao } = require("../src/motor/visao");
const { protegerAgregado } = require("../src/motor/protecao");
const { resumirSessao, compararSessoes } = require("../src/motor/historico");
const { exportarAgregado } = require("../src/motor/csv");
const { SEMENTES } = require("../src/conteudo/benchmarks");
const ROI = require("../src/conteudo/roi");

const V1 = P.obterRegra("pont-v1");
const V2 = P.obterRegra("pont-v2");
const PESOS_V2 = { Q01: 2, Q02: 2, Q03: 2, Q04: 1, Q05: 1, Q06: 2, Q07: 2, Q08: 1, Q09: 1, Q10: 3 };
const VETOR_PESOS = Q.CODIGOS.map((c) => PESOS_V2[c]);

// ---------------------------------------------------------------- ajudantes

const uniforme = (v) => Array(10).fill(v);
const doPerfil = (texto) => [...texto].map(Number);
const somaPesosDe = (pts) => pts.reduce((s, p, i) => s + VETOR_PESOS[i] * p, 0);
const somaDe = (pts) => pts.reduce((s, p) => s + p, 0);

// ids[versão][i][pontos] → id da alternativa, para montar seleções sem busca.
const IDS = Object.fromEntries(
  Object.keys(Q.QUESTIONARIOS).map((v) => [v, Q.QUESTIONARIOS[v].perguntas.map((p) => Object.fromEntries(p.opcoes.map((o) => [o.pontos, o.id])))])
);
function selecoes(pts, versao = "q-caixa-v3") {
  const s = {};
  for (let i = 0; i < 10; i++) s[Q.CODIGOS[i]] = IDS[versao][i][pts[i]];
  return s;
}

// A regra de antes do registro de versões, escrita de novo aqui: soma
// simples ÷ 10 e cortes nos pontos médios. É a "função antiga" da paridade.
function nivelAntigo(soma) {
  const m = soma / 10;
  if (m < 1.5) return 1;
  if (m < 2.5) return 2;
  if (m < 3.5) return 3;
  return 4;
}

// Nível pela pont-v2 só com inteiros (sem divisão): 4 × soma com pesos
// comparado com 7, 11 e 15 vezes (17 × n). Serve de gabarito das fronteiras.
function nivelInteiroV2(somaPesos, n = 1) {
  const base = 17 * n;
  return 1 + (4 * somaPesos >= 7 * base) + (4 * somaPesos >= 11 * base) + (4 * somaPesos >= 15 * base);
}

// Percorre os 4^10 = 1.048.576 jeitos de responder.
function cadaPadrao(fn) {
  const pts = uniforme(1);
  (function rec(i) {
    if (i === 10) return fn(pts);
    for (let v = 1; v <= 4; v++) {
      pts[i] = v;
      rec(i + 1);
    }
    return undefined;
  })(0);
}

// Um vetor de pontos para cada soma com pesos possível (17 a 68).
const VETOR_POR_SOMA_PESOS = new Map();
cadaPadrao((pts) => {
  const s = somaPesosDe(pts);
  if (!VETOR_POR_SOMA_PESOS.has(s)) VETOR_POR_SOMA_PESOS.set(s, pts.slice());
});

function submissao(escolaId, pts, regra, extra = {}) {
  const r = P.pontuar("q-caixa-v3", selecoes(pts), regra);
  assert.equal(r.ok, true);
  return { escolaId, respostas: r.respostas, total: r.total, ...(regra.comPesos ? { totalPesos: r.totalPesos } : {}), nivel: r.nivel, valida: true, ...extra };
}
const repetir = (n, escolaId, pts, regra) => Array.from({ length: n }, () => submissao(escolaId, pts, regra));

const ESCOLAS = [
  { id: "esc_q8w3m", rotulo: "Escola Temática de Varejo", codigo: "C", ordem: 1 },
  { id: "esc_z2k9p", rotulo: "Escola de Habitação e Infraestrutura", codigo: "A", ordem: 2 },
  { id: "esc_m5r7t", rotulo: "Escola de Tecnologia Bancária", codigo: "D", ordem: 3 },
  { id: "esc_b4n6x", rotulo: "Escola de Governança Pública", codigo: "B", ordem: 4 },
];
const [VAREJO, HABITACAO, TECNOLOGIA, GOVERNANCA] = ESCOLAS.map((e) => e.id);
const AGORA = new Date("2026-12-14T13:00:00Z");

function sessaoDe(pontuacao, over = {}) {
  const { privacidade, versoes, ...resto } = over;
  return {
    id: "ses_regua00001",
    titulo: "Sessão da régua",
    data: "2026-12-14",
    status: "aberta",
    demo: true,
    escolas: ESCOLAS.map((e) => ({ ...e })),
    versoes: {
      questionario: pontuacao === "pont-v1" ? "q-caixa-v2" : "q-caixa-v3",
      pontuacao,
      praticas: "prat-v3",
      recomendacao: "rec-v1",
      benchmarks: { br: SEMENTES[0].id, eua: SEMENTES[1].id },
      roi: "roi-v1",
      ...(versoes || {}),
    },
    privacidade: { modo: "anonimo", nominalPermitido: false, ...(privacidade || {}) },
    metaPublico: null,
    ...resto,
  };
}

function visaoDe(sessao, subs, extra = {}) {
  return montarVisao({
    sessao,
    agregado: { revisao: 1, ...AG.agregar(subs, P.regraDaSessao(sessao)) },
    benchmarks: { br: SEMENTES[0], eua: SEMENTES[1] },
    roiModelo: ROI.SEMENTE_ROI,
    papel: "admin",
    agora: AGORA,
    ...extra,
  });
}

const escolaPorChave = (v, chave) => v.escolas.find((e) => e.chave === chave);

// ---------------------------------------------------------------- registro

describe("registro de regras de pontuação", () => {
  test("pont-v1 e pont-v2 registradas e congeladas; a atual é a pont-v2", () => {
    assert.equal(P.PONTUACAO_ATUAL, "pont-v2");
    assert.deepEqual(Object.keys(P.REGRAS), ["pont-v1", "pont-v2"]);
    assert.equal(P.obterRegra("pont-v1"), P.REGRAS["pont-v1"]);
    assert.equal(P.obterRegra("pont-v2"), P.REGRAS["pont-v2"]);
    for (const id of ["pont-v3", "pont-v0", "", null, undefined, 2, "__proto__", "constructor", "toString"]) {
      assert.equal(P.obterRegra(id), null, String(id));
    }
    assert.ok(Object.isFrozen(P.REGRAS) && Object.isFrozen(V2) && Object.isFrozen(V2.pesos) && Object.isFrozen(V2.cortes) && Object.isFrozen(V1.cortes));
  });

  test("pont-v1: peso 1 em tudo, soma 10, cortes 1,5 / 2,5 / 3,5", () => {
    assert.deepEqual(V1, {
      id: "pont-v1",
      minimo: 1,
      maximo: 4,
      cortes: [1.5, 2.5, 3.5],
      pesos: Object.fromEntries(Q.CODIGOS.map((c) => [c, 1])),
      somaPesos: 10,
      comPesos: false,
    });
  });

  test("pont-v2: Q10 peso 3, os cinco fundamentos peso 2, demais peso 1; soma 17; cortes 1,75 / 2,75 / 3,75", () => {
    assert.deepEqual(V2, { id: "pont-v2", minimo: 1, maximo: 4, cortes: [1.75, 2.75, 3.75], pesos: PESOS_V2, somaPesos: 17, comPesos: true });
    assert.deepEqual(Q.CODIGOS.filter((c) => V2.pesos[c] === 3), ["Q10"]);
    assert.deepEqual(Q.CODIGOS.filter((c) => V2.pesos[c] === 2), ["Q01", "Q02", "Q03", "Q06", "Q07"]);
    assert.deepEqual(Q.CODIGOS.filter((c) => V2.pesos[c] === 1), ["Q04", "Q05", "Q08", "Q09"]);
    assert.equal(Q.DIMENSOES.Q10, "Mensuração de impacto");
    assert.equal(P.pesoDe(V2, "Q10"), 3);
    assert.equal(P.pesoDe(V2, "Q99"), 1, "código que a regra não conhece pesa 1");
    assert.equal(P.somaDosPesos(V2), 17);
    assert.equal(P.somaDosPesos(V1), 10);
    assert.equal(P.somaComPesos(Object.fromEntries(Q.CODIGOS.map((c) => [c, 3])), V2), 51);
  });

  test("regra inválida falha alto, em vez de classificar pela regra errada", () => {
    const copia = structuredClone(V2);
    for (const ruim of [null, {}, "pont-v2", Q.CODIGOS, copia, { id: "pont-v2", cortes: [1, 2, 3] }]) {
      assert.throws(() => P.nivelDaMedia(2, ruim), TypeError);
      assert.throws(() => P.mediaExibicao(2, ruim), TypeError);
      assert.throws(() => P.pontuar("q-caixa-v3", selecoes(uniforme(2)), ruim), TypeError);
      assert.throws(() => AG.agregar([], ruim), TypeError);
      assert.throws(() => AG.estatisticas({ n: 1 }, ruim), TypeError);
      assert.throws(() => AG.combinar([], ruim), TypeError);
      assert.throws(() => AG.normalizarBloco({ n: 1 }, ruim), TypeError);
      assert.throws(() => AG.blocoVazio(ruim), TypeError);
      assert.throws(() => recomendar({ mediasQ: {}, n: 1, regra: ruim }), TypeError);
      assert.throws(() => P.escalaDaRegra(ruim), TypeError);
    }
  });

  test("regraDaSessao: congelada fora do rascunho; atual no rascunho; ausente ou desconhecida cai na pont-v1", () => {
    assert.equal(P.regraDaSessao(sessaoDe("pont-v1")), V1);
    assert.equal(P.regraDaSessao(sessaoDe("pont-v2")), V2);
    for (const status of ["aberta", "encerrada", "arquivada"]) {
      assert.equal(P.regraDaSessao(sessaoDe("pont-v1", { status })), V1, status);
      assert.equal(P.regraDaSessao(sessaoDe("pont-v2", { status })), V2, status);
    }
    // Rascunho gravado com a versão de quando foi criado: vale a atual.
    assert.equal(P.regraDaSessao(sessaoDe("pont-v1", { status: "rascunho" })), V2);
    assert.equal(P.regraDaSessao({ status: "rascunho" }), V2);
    // Sem id, com id desconhecido ou sem sessão: pont-v1 (com aviso no log).
    assert.equal(P.regraDaSessao({ id: "ses_semversao1", status: "aberta" }), V1);
    assert.equal(P.regraDaSessao({ id: "ses_semversao2", status: "encerrada", versoes: {} }), V1);
    assert.equal(P.regraDaSessao(sessaoDe("pont-v9", { id: "ses_versaonova" })), V1);
    assert.equal(P.regraDaSessao(null), V1);
  });
});

// ---------------------------------------------------------------- nível e pontuação individual

describe("pont-v2: nível e pontuação individual", () => {
  test("nivelDaMedia pela régua de três quartos, sem arredondar", () => {
    const casos = [
      [1, 1],
      [1.7499999, 1],
      [1.75, 2],
      [2.7499999, 2],
      [2.75, 3],
      [3.7499999, 3],
      [3.75, 4],
      [4, 4],
    ];
    for (const [m, nivel] of casos) assert.equal(P.nivelDaMedia(m, V2), nivel, String(m));
    assert.equal(P.nivelDaMedia(NaN, V2), null);
    assert.equal(P.nivelDaMedia(null, V2), null);
    // As médias que mudam de nível entre as duas réguas.
    for (const [m, n1, n2] of [[1.5, 2, 1], [1.74, 2, 1], [2.5, 3, 2], [2.74, 3, 2], [3.5, 4, 3], [3.74, 4, 3]]) {
      assert.equal(P.nivelDaMedia(m, V1), n1, `v1 ${m}`);
      assert.equal(P.nivelDaMedia(m, V2), n2, `v2 ${m}`);
    }
  });

  test("fronteiras da soma com pesos: 29/30, 46/47 e 63/64", () => {
    const casos = [
      [17, 1],
      [29, 1],
      [30, 2],
      [46, 2],
      [47, 3],
      [63, 3],
      [64, 4],
      [68, 4],
    ];
    for (const [somaPesos, nivel] of casos) {
      const pts = VETOR_POR_SOMA_PESOS.get(somaPesos);
      assert.ok(pts, `existe padrão com soma ${somaPesos}`);
      const r = P.pontuar("q-caixa-v3", selecoes(pts), V2);
      assert.equal(r.ok, true);
      assert.equal(r.totalPesos, somaPesos, `soma com pesos ${somaPesos}`);
      assert.equal(r.total, somaDe(pts), "o total simples continua existindo");
      assert.equal(r.media, somaPesos / 17);
      assert.equal(r.nivel, nivel, `soma com pesos ${somaPesos} → N${nivel}`);
    }
    // Toda soma com pesos de 17 a 68 existe e classifica como a conta inteira.
    for (let s = 17; s <= 68; s++) {
      const r = P.pontuar("q-caixa-v3", selecoes(VETOR_POR_SOMA_PESOS.get(s)), V2);
      assert.equal(r.nivel, nivelInteiroV2(s), `soma ${s}`);
    }
  });

  // [respostas de Q01 a Q10, soma com pesos, nível pont-v1, nível pont-v2]
  const PERFIS = [
    ["2121212121", 25, 2, 1],
    ["2222222221", 31, 2, 2],
    ["2222222222", 34, 2, 2],
    ["2224222341", 36, 2, 2],
    ["3232323232", 42, 3, 2],
    ["2323232323", 43, 3, 2],
    ["4332122224", 47, 3, 3],
    ["3332333223", 48, 3, 3],
    ["3333333331", 45, 3, 2],
    ["3333333233", 50, 3, 3],
    ["3333333333", 51, 3, 3],
    ["4343434343", 59, 4, 3],
    ["4444444442", 62, 4, 3],
    ["4444344434", 66, 4, 4],
    ["4444444441", 59, 4, 3],
    ["4441111144", 47, 3, 3],
    ["1111111111", 17, 1, 1],
    ["4444444444", 68, 4, 4],
    ["1112211121", 20, 1, 1],
  ];

  test("perfis de referência: soma com pesos, nível pont-v1 e nível pont-v2", () => {
    for (const [perfil, somaPesos, n1, n2] of PERFIS) {
      const pts = doPerfil(perfil);
      for (const versao of ["q-caixa-v2", "q-caixa-v3"]) {
        const a = P.pontuar(versao, selecoes(pts, versao), V1);
        const b = P.pontuar(versao, selecoes(pts, versao), V2);
        assert.equal(b.totalPesos, somaPesos, `${perfil} soma com pesos`);
        assert.equal(a.nivel, n1, `${perfil} pont-v1`);
        assert.equal(b.nivel, n2, `${perfil} pont-v2`);
        assert.equal(a.total, b.total, `${perfil} total simples igual nas duas regras`);
        assert.equal(a.totalPesos, a.total, `${perfil}: na pont-v1 a soma com pesos é o total`);
        assert.equal(a.media, a.total / 10);
        assert.equal(b.media, somaPesos / 17);
        assert.deepEqual(a.respostas, b.respostas, "as respostas gravadas não dependem da regra");
      }
    }
  });

  test("os 1.048.576 jeitos de responder: contagem da pont-v2, paridade da pont-v1 com a função antiga", () => {
    const v2 = [0, 0, 0, 0];
    const v1 = [0, 0, 0, 0];
    let total = 0;
    let sobem = 0;
    let descemUm = 0;
    let descemDois = 0;
    let divergentesV1 = 0;
    let divergentesV2 = 0;
    cadaPadrao((pts) => {
      total++;
      const s = selecoes(pts, "q-caixa-v2");
      const soma = somaDe(pts);
      const antigo = nivelAntigo(soma);
      // Sem regra (como o código de antes chamava) e com a pont-v1 explícita.
      const semRegra = P.pontuar("q-caixa-v2", s);
      const a = P.pontuar("q-caixa-v2", s, V1);
      if (a.nivel !== antigo || semRegra.nivel !== antigo || a.total !== soma || a.media !== soma / 10 || semRegra.media !== soma / 10 || a.totalPesos !== soma) divergentesV1++;
      const b = P.pontuar("q-caixa-v2", s, V2);
      const sp = somaPesosDe(pts);
      if (b.totalPesos !== sp || b.total !== soma || b.nivel !== nivelInteiroV2(sp) || b.media !== sp / 17) divergentesV2++;
      v1[a.nivel - 1]++;
      v2[b.nivel - 1]++;
      if (b.nivel > a.nivel) sobem++;
      else if (b.nivel === a.nivel - 1) descemUm++;
      else if (b.nivel < a.nivel - 1) descemDois++;
    });
    assert.equal(total, 1048576);
    assert.equal(divergentesV1, 0, "pont-v1 idêntica à função antiga em todos os padrões");
    assert.equal(divergentesV2, 0, "pont-v2 igual à conta com inteiros em todos os padrões");
    assert.deepEqual(v2, [21147, 742773, 284495, 161]);
    // Distribuição da régua antiga (0,09% / 44,36% / 55,27% / 0,28%).
    assert.deepEqual(v1, [991, 465145, 579547, 2893]);
    assert.deepEqual([sobem, descemUm, descemDois], [504, 321176, 0]);
  });

  test("erros de entrada iguais nas duas regras; o q-caixa-v3 não aceita os ids trocados", () => {
    const s = selecoes(uniforme(2));
    for (const regra of [V1, V2]) {
      const semQ05 = { ...s };
      delete semQ05.Q05;
      assert.deepEqual(P.pontuar("q-caixa-v3", semQ05, regra), { ok: false, erro: "incompleto" });
      assert.deepEqual(P.pontuar("q-caixa-v3", { ...s, Q01: s.Q02 }, regra), { ok: false, erro: "opcao_invalida" });
      assert.deepEqual(P.pontuar("q-caixa-v3", { ...s, Q11: s.Q01 }, regra), { ok: false, erro: "opcao_invalida" });
      assert.deepEqual(P.pontuar("q-caixa-v9", s, regra), { ok: false, erro: "versao_desconhecida" });
      // Alternativa de 1 ponto do v2 que o v3 reescreveu: não vale no v3, e a nova não vale no v2.
      assert.deepEqual(P.pontuar("q-caixa-v3", { ...s, Q10: "fzu5t" }, regra), { ok: false, erro: "opcao_invalida" });
      assert.deepEqual(P.pontuar("q-caixa-v2", { ...selecoes(uniforme(2), "q-caixa-v2"), Q10: "zp5m4" }, regra), { ok: false, erro: "opcao_invalida" });
    }
  });

  test("média de exibição pela regra: nunca contradiz o nível, nas duas réguas", () => {
    assert.equal(P.mediaExibicao(2.746, V2), 2.74, "2,746 arredondaria para 2,75 com nível 2");
    assert.equal(P.mediaExibicao(2.746, V1), 2.75, "na pont-v1 não há corte ali");
    assert.equal(P.mediaExibicao(1.7461, V2), 1.74);
    assert.equal(P.mediaExibicao(3.7499, V2), 3.74);
    assert.equal(P.mediaExibicao(2.497, V2), 2.5, "na pont-v2 não há corte em 2,5");
    assert.equal(P.mediaExibicao(2.497, V1), 2.49);
    assert.equal(P.mediaExibicao(2.75, V2), 2.75);
    assert.equal(P.mediaExibicao(119 / 68, V2), 1.75);
    assert.equal(P.mediaExibicao(null, V2), null);
    // Médias de grupo com pesos: soma com pesos ÷ (17 × n).
    for (let n = 1; n <= 40; n++) {
      for (let s = 17 * n; s <= 68 * n; s++) {
        const m = s / (17 * n);
        assert.equal(P.nivelDaMedia(P.mediaExibicao(m, V2), V2), P.nivelDaMedia(m, V2), `${s}/${17 * n}`);
        assert.ok(Math.abs(P.mediaExibicao(m, V2) - m) <= 0.0100001, `${s}/${17 * n}`);
      }
    }
    // Médias de dimensão: soma dos pontos ÷ n.
    for (let n = 1; n <= 300; n++) {
      for (let s = n; s <= 4 * n; s++) {
        const m = s / n;
        assert.equal(P.nivelDaMedia(P.mediaExibicao(m, V2), V2), P.nivelDaMedia(m, V2), `${s}/${n}`);
        assert.ok(Math.abs(P.mediaExibicao(m, V2) - m) <= 0.0100001, `${s}/${n}`);
      }
    }
  });
});

// ---------------------------------------------------------------- agregação

describe("pont-v2: agregação", () => {
  test("formato do bloco: pont-v1 como sempre; pont-v2 ganha somaQuadTotaisPesos", () => {
    const CHAVES_V1 = ["n", "soma", "somaQuadTotais", "somaQ", "niveis", "niveisQ"];
    assert.deepEqual(Object.keys(AG.blocoVazio()), CHAVES_V1);
    assert.deepEqual(Object.keys(AG.blocoVazio(V1)), CHAVES_V1);
    assert.deepEqual(Object.keys(AG.blocoVazio(V2)), [...CHAVES_V1, "somaQuadTotaisPesos"]);
    const pts = doPerfil("3333333331");
    const b1 = AG.agregar([submissao("A", pts, V1)], V1).porEscola.A;
    const b2 = AG.agregar([submissao("A", pts, V2)], V2).porEscola.A;
    assert.deepEqual(Object.keys(b1), CHAVES_V1);
    assert.deepEqual(b1, AG.agregar([submissao("A", pts, V1)]).porEscola.A, "sem regra = pont-v1");
    assert.equal(b1.soma, 28);
    assert.equal(b1.somaQuadTotais, 784);
    assert.deepEqual(b1.niveis, [0, 0, 1, 0]);
    assert.equal(b2.soma, 28, "a soma simples continua no bloco");
    assert.equal(b2.somaQuadTotais, 784);
    assert.equal(b2.somaQuadTotaisPesos, 45 * 45);
    assert.deepEqual(b2.niveis, [0, 1, 0, 0], "o nível gravado pela pont-v2 é o 2");
    assert.deepEqual(b2.somaQ, b1.somaQ);
    assert.deepEqual(b2.niveisQ, b1.niveisQ);
  });

  test("grupo com n = 4 exatamente no corte: soma com pesos 119 → média 1,75 → nível 2; 118 → nível 1", () => {
    const v = (s) => VETOR_POR_SOMA_PESOS.get(s);
    const no = AG.estatisticas(AG.agregar([30, 30, 30, 29].map((s) => submissao("A", v(s), V2)), V2).porEscola.A, V2);
    assert.equal(no.n, 4);
    assert.equal(no.media, 1.75);
    assert.equal(no.nivel, 2);
    assert.deepEqual(no.distribuicao.contagens, [1, 3, 0, 0], "três pessoas no nível 2 e uma (29) no nível 1");
    const abaixo = AG.estatisticas(AG.agregar([30, 30, 29, 29].map((s) => submissao("A", v(s), V2)), V2).porEscola.A, V2);
    assert.equal(abaixo.media, 118 / 68);
    assert.ok(abaixo.media < 1.75);
    assert.equal(abaixo.nivel, 1);
    // Os outros dois cortes: 4 × 17 × 2,75 = 187 e 4 × 17 × 3,75 = 255.
    const n3 = AG.estatisticas(AG.agregar([47, 47, 47, 46].map((s) => submissao("A", v(s), V2)), V2).porEscola.A, V2);
    assert.deepEqual([n3.media, n3.nivel], [2.75, 3]);
    const n3abaixo = AG.estatisticas(AG.agregar([47, 47, 46, 46].map((s) => submissao("A", v(s), V2)), V2).porEscola.A, V2);
    assert.equal(n3abaixo.nivel, 2);
    const n4 = AG.estatisticas(AG.agregar([64, 64, 64, 63].map((s) => submissao("A", v(s), V2)), V2).porEscola.A, V2);
    assert.deepEqual([n4.media, n4.nivel], [3.75, 4]);
    const n4abaixo = AG.estatisticas(AG.agregar([64, 64, 63, 63].map((s) => submissao("A", v(s), V2)), V2).porEscola.A, V2);
    assert.equal(n4abaixo.nivel, 3);
  });

  test("fronteira do grupo em qualquer n: a divisão única classifica como a conta com inteiros", () => {
    // Bloco montado à mão: as somas por pergunta dão a soma com pesos pedida.
    const bloco = (n, somaPesos) => {
      const somaQ = Object.fromEntries(Q.CODIGOS.map((c) => [c, n]));
      somaQ.Q04 += somaPesos - 17 * n; // Q04 tem peso 1
      return { n, soma: Object.values(somaQ).reduce((a, b) => a + b, 0), somaQ, niveis: [n, 0, 0, 0] };
    };
    let noCorte = 0;
    for (let n = 1; n <= 240; n++) {
      // Em volta de cada corte (± 3) e nas pontas.
      const alvos = new Set([17 * n, 68 * n]);
      for (const corte of [7, 11, 15]) {
        const centro = Math.floor((corte * 17 * n) / 4);
        for (let d = -3; d <= 3; d++) alvos.add(centro + d);
      }
      for (const s of alvos) {
        if (s < 17 * n || s > 68 * n) continue;
        const est = AG.estatisticas(bloco(n, s), V2);
        assert.equal(est.media, s / (17 * n), `${s}/${17 * n}`);
        assert.equal(est.nivel, nivelInteiroV2(s, n), `n=${n} soma com pesos ${s}`);
        if ([7, 11, 15].some((c) => 4 * s === c * 17 * n)) {
          noCorte++;
          assert.ok([1.75, 2.75, 3.75].includes(est.media), `exato no corte: ${s}/${17 * n}`);
        }
      }
    }
    assert.equal(noCorte, 3 * 60, "n múltiplo de 4 cai exatamente nos três cortes");
  });

  test("média com pesos sai de somaQ: bloco antigo, sem o campo novo, dá a média certa e desvio null", () => {
    const subs = [submissao("A", doPerfil("3333333331"), V2), submissao("A", doPerfil("4444444442"), V2), submissao("A", doPerfil("2121212121"), V2)];
    const novo = AG.agregar(subs, V2).porEscola.A;
    const est = AG.estatisticas(novo, V2);
    assert.equal(est.media, (45 + 62 + 25) / 51);
    assert.equal(est.nivel, 2);
    assert.deepEqual(est.distribuicao.contagens, [1, 1, 1, 0]);
    // Desvio padrão populacional das médias individuais com pesos.
    const medias = [45, 62, 25].map((s) => s / 17);
    const mm = medias.reduce((a, b) => a + b, 0) / 3;
    const dp = Math.sqrt(medias.reduce((a, m) => a + (m - mm) ** 2, 0) / 3);
    assert.ok(Math.abs(est.desvioPadrao - dp) < 1e-12, String(est.desvioPadrao));

    // Bloco gravado por código anterior: mesmo conteúdo, sem o campo novo.
    const { somaQuadTotaisPesos: _fora, ...antigo } = novo;
    assert.equal(AG.normalizarBloco(antigo, V2).somaQuadTotaisPesos, null);
    const estAntigo = AG.estatisticas(antigo, V2);
    assert.equal(estAntigo.media, est.media);
    assert.equal(estAntigo.nivel, est.nivel);
    assert.deepEqual(estAntigo.mediasQ, est.mediasQ);
    assert.deepEqual(estAntigo.distribuicao, est.distribuicao);
    assert.equal(estAntigo.desvioPadrao, null, "sem o campo não há desvio: nem zero, nem o da soma simples");
    // Valor inválido no campo também vira null.
    for (const ruim of [-1, 1.5, "2025", null, NaN]) {
      assert.equal(AG.estatisticas({ ...novo, somaQuadTotaisPesos: ruim }, V2).desvioPadrao, null, String(ruim));
    }
    // Combinar um bloco sem o campo com um completo: média certa, desvio null.
    const outro = AG.agregar([submissao("B", uniforme(4), V2)], V2).porEscola.B;
    const juntos = AG.estatisticas(AG.combinar([antigo, outro], V2), V2);
    assert.equal(juntos.n, 4);
    assert.equal(juntos.media, (45 + 62 + 25 + 68) / 68);
    assert.equal(juntos.desvioPadrao, null);
    const completos = AG.estatisticas(AG.combinar([novo, outro], V2), V2);
    assert.equal(completos.media, juntos.media);
    assert.ok(completos.desvioPadrao > 0);
    // Bloco vazio: desvio 0 no acumulador, estatística null.
    assert.equal(AG.normalizarBloco(null, V2).somaQuadTotaisPesos, 0);
    assert.equal(AG.estatisticas(AG.blocoVazio(V2), V2), null);
  });

  test("o mesmo bloco lido pelas duas regras: pont-v1 inalterada, pont-v2 com pesos e régua nova", () => {
    // 3333333331: média simples 2,8 (N3 na pont-v1); com pesos 45/17 = 2,647 (N2 na pont-v2).
    const pts = doPerfil("3333333331");
    const b1 = AG.agregar(repetir(5, "A", pts, V1), V1).porEscola.A;
    const e1 = AG.estatisticas(b1, V1);
    assert.deepEqual([e1.media, e1.nivel, e1.desvioPadrao], [2.8, 3, 0]);
    assert.equal(e1.niveisQ.Q01, 3);
    assert.equal(e1.niveisQ.Q10, 1);
    assert.deepEqual(AG.estatisticas(b1), e1, "sem regra = pont-v1");
    const b2 = AG.agregar(repetir(5, "A", pts, V2), V2).porEscola.A;
    const e2 = AG.estatisticas(b2, V2);
    assert.equal(e2.media, 225 / 85);
    assert.equal(e2.nivel, 2);
    assert.equal(e2.desvioPadrao, 0);
    assert.deepEqual(e2.mediasQ, e1.mediasQ, "as médias por dimensão não têm peso");
    // A mesma régua vale para o nível de cada dimensão.
    const d1 = AG.estatisticas(AG.agregar([...repetir(1, "A", uniforme(1), V1), ...repetir(1, "A", uniforme(2), V1)], V1).porEscola.A, V1);
    const d2 = AG.estatisticas(AG.agregar([...repetir(1, "A", uniforme(1), V2), ...repetir(1, "A", uniforme(2), V2)], V2).porEscola.A, V2);
    assert.equal(d1.mediasQ.Q01, 1.5);
    assert.equal(d1.niveisQ.Q01, 2, "1,5 é nível 2 na pont-v1");
    assert.equal(d2.niveisQ.Q01, 1, "1,5 é nível 1 na pont-v2");
  });

  test("nível individual gravado é respeitado; sem nível válido, deriva pela regra da sessão", () => {
    const pts = doPerfil("3333333331"); // N3 na pont-v1, N2 na pont-v2
    const gravadoN3 = { ...submissao("A", pts, V1) }; // nível 3 gravado
    // Lida numa sessão pont-v2, a submissão mantém o nível que foi gravado.
    assert.deepEqual(AG.agregar([gravadoN3], V2).porEscola.A.niveis, [0, 0, 1, 0]);
    const semNivel = { ...gravadoN3 };
    delete semNivel.nivel;
    assert.deepEqual(AG.agregar([semNivel], V2).porEscola.A.niveis, [0, 1, 0, 0], "derivado pela pont-v2");
    assert.deepEqual(AG.agregar([semNivel], V1).porEscola.A.niveis, [0, 0, 1, 0], "derivado pela pont-v1");
    assert.deepEqual(AG.agregar([semNivel]).porEscola.A.niveis, [0, 0, 1, 0]);
    assert.deepEqual(AG.agregar([{ ...semNivel, nivel: 7 }], V2).porEscola.A.niveis, [0, 1, 0, 0]);
    // O total com pesos é refeito das respostas: um campo adulterado não entra.
    const adulterada = { ...submissao("A", pts, V2), totalPesos: 68, total: 40 };
    const b = AG.agregar([adulterada], V2).porEscola.A;
    assert.equal(b.somaQuadTotaisPesos, 45 * 45);
    assert.equal(b.soma, 28);
  });

  test("protegerAgregado lê cada sessão pela regra congelada nela", () => {
    const pts = doPerfil("3333333331");
    const agregado = (regra) => AG.agregar([...repetir(3, GOVERNANCA, pts, regra), ...repetir(2, VAREJO, uniforme(4), regra)], regra);
    const p1 = protegerAgregado({ sessao: sessaoDe("pont-v1"), agregado: agregado(V1) });
    const p2 = protegerAgregado({ sessao: sessaoDe("pont-v2"), agregado: agregado(V2) });
    assert.equal(p1.regra, V1);
    assert.equal(p2.regra, V2);
    const gov = (p) => p.escolas.find((x) => x.escola.id === GOVERNANCA).est;
    assert.deepEqual([gov(p1).media, gov(p1).nivel], [2.8, 3]);
    assert.deepEqual([gov(p2).media, gov(p2).nivel], [45 / 17, 2]);
    // Caixa: (3 × 28 + 2 × 40) ÷ 50 na pont-v1; (3 × 45 + 2 × 68) ÷ 85 na pont-v2.
    assert.equal(p1.caixa.media, 164 / 50);
    assert.equal(p1.caixa.nivel, 3);
    assert.equal(p2.caixa.media, 271 / 85);
    assert.equal(p2.caixa.nivel, 3);
    assert.ok(p2.caixa.desvioPadrao > 0);
    assert.ok("somaQuadTotaisPesos" in p2.escolas[0].bloco);
    assert.ok(!("somaQuadTotaisPesos" in p1.escolas[0].bloco));
    // Sessão sem versão de pontuação gravada: pont-v1.
    const { pontuacao: _p, ...semPontuacao } = sessaoDe("pont-v1").versoes;
    const p0 = protegerAgregado({ sessao: { ...sessaoDe("pont-v1"), id: "ses_semversao3", versoes: semPontuacao }, agregado: agregado(V1) });
    assert.equal(p0.regra, V1);
    assert.deepEqual([gov(p0).media, gov(p0).nivel], [2.8, 3]);
  });
});

// ---------------------------------------------------------------- instrumento q-caixa-v3

describe("instrumento q-caixa-v3", () => {
  const QV2 = Q.QUESTIONARIOS["q-caixa-v2"];
  const QV3 = Q.QUESTIONARIOS["q-caixa-v3"];
  const INSTRUCAO_V2 =
    "Considere as práticas que efetivamente acontecem hoje na sua escola temática, e não apenas as que estão previstas. Escolha a alternativa que melhor representa a realidade predominante.";
  const INSTRUCAO_V3 =
    "Responda pelo que já é rotina na maior parte da sua escola temática. O que existe só em piloto ou em casos isolados conta como pontual; o que está só planejado não conta. Na dúvida entre duas alternativas, escolha a que afirma menos.";
  // [código, id antigo (v2), id novo (v3), texto novo]
  const REESCRITAS = [
    ["Q03", "ppntb", "2ijld", "A maior parte do aprendizado ocorre em treinamentos separados do dia a dia; fora deles, aprende-se de modo informal, sem apoio da escola."],
    ["Q05", "axveh", "u3uan", "Em geral, as pessoas participam quando convocadas ou para cumprir requisitos; buscar aprendizado por iniciativa própria é exceção."],
    ["Q06", "ieq3m", "fslak", "A participação das lideranças é rara ou se limita a aprovar treinamentos e liberar pessoas quando necessário."],
    ["Q10", "fzu5t", "zp5m4", "Não acompanhamos as iniciativas de forma regular, ou acompanhamos só oferta, presença, horas, conclusão ou satisfação."],
  ];
  // Ids que já existiram no q-caixa-v1 (reescritos no v2): não voltam.
  const IDS_V1 = [
    "polcb", "5w0bf", "4b9uo", "no87p", "xnzee", "zpagw", "2y6uk", "b0pvk", "k6ntb", "jon3c", "krhs1", "xv27d",
    "m47fu", "r7dzy", "vzzu5", "7pnlp", "8wyfh", "m4551", "mm026", "mr4zy", "ye89o", "186m7", "3shgw", "4z3dq", "4pphu",
  ];

  test("é o atual; 10 perguntas, 4 alternativas, pontos 1 a 4, 40 ids únicos de 5 caracteres", () => {
    assert.equal(Q.QUESTIONARIO_ATUAL, "q-caixa-v3");
    assert.equal(QV3.id, "q-caixa-v3");
    assert.equal(QV3.perguntas.length, 10);
    assert.deepEqual(QV3.perguntas.map((p) => p.codigo), Q.CODIGOS);
    const todas = QV3.perguntas.flatMap((p) => p.opcoes);
    for (const p of QV3.perguntas) {
      assert.equal(p.opcoes.length, 4, p.codigo);
      assert.deepEqual(p.opcoes.map((o) => o.pontos), [1, 2, 3, 4], p.codigo);
      for (const o of p.opcoes) assert.deepEqual(Object.keys(o).sort(), ["id", "pontos", "texto"]);
    }
    const ids = todas.map((o) => o.id);
    assert.equal(ids.length, 40);
    assert.equal(new Set(ids).size, 40);
    for (const id of ids) assert.match(id, /^[a-z0-9]{5}$/);
    // Como no v2: nada no id denuncia o nível.
    for (const nivel of [1, 2, 3, 4]) {
      const doNivel = todas.filter((o) => o.pontos === nivel).map((o) => o.id);
      for (let pos = 0; pos < 5; pos++) assert.ok(new Set(doNivel.map((id) => id[pos])).size > 1, `nível ${nivel} posição ${pos}`);
      assert.ok(!doNivel.every((id) => id.includes(String(nivel))), `nível ${nivel} como dígito`);
    }
    assert.ok(Object.isFrozen(QV3) && Object.isFrozen(QV3.perguntas[2].opcoes[0]));
  });

  test("mesmos códigos, títulos e enunciados do v2; 36 alternativas idênticas (id, pontos e texto)", () => {
    assert.deepEqual(
      QV3.perguntas.map((p) => [p.codigo, p.titulo, p.enunciado]),
      QV2.perguntas.map((p) => [p.codigo, p.titulo, p.enunciado])
    );
    assert.deepEqual(Q.DIMENSOES, Object.fromEntries(QV3.perguntas.map((p) => [p.codigo, p.titulo])));
    const trocadas = new Set(REESCRITAS.map((r) => r[0]));
    let iguais = 0;
    QV3.perguntas.forEach((p, i) => {
      p.opcoes.forEach((o, j) => {
        const antes = QV2.perguntas[i].opcoes[j];
        if (trocadas.has(p.codigo) && o.pontos === 1) return;
        assert.deepEqual(o, antes, `${p.codigo} ${o.pontos}`);
        iguais++;
      });
    });
    assert.equal(iguais, 36);
  });

  test("as quatro alternativas de 1 ponto reescritas: texto exato, id novo e nunca usado", () => {
    const idsV2 = new Set(QV2.perguntas.flatMap((p) => p.opcoes.map((o) => o.id)));
    const idsV3 = new Set(QV3.perguntas.flatMap((p) => p.opcoes.map((o) => o.id)));
    for (const [codigo, idAntigo, idNovo, texto] of REESCRITAS) {
      const p3 = QV3.perguntas.find((p) => p.codigo === codigo);
      const p2 = QV2.perguntas.find((p) => p.codigo === codigo);
      const o3 = p3.opcoes.find((o) => o.pontos === 1);
      const o2 = p2.opcoes.find((o) => o.pontos === 1);
      assert.deepEqual(o3, { id: idNovo, pontos: 1, texto }, codigo);
      assert.equal(o2.id, idAntigo, `${codigo}: o v2 continua com o id dele`);
      assert.notEqual(o2.texto, texto, codigo);
      assert.ok(!idsV2.has(idNovo), `${idNovo} não existe no v2`);
      assert.ok(!idsV3.has(idAntigo), `${idAntigo} saiu do v3`);
      assert.ok(!IDS_V1.includes(idNovo), `${idNovo} nunca foi usado`);
    }
    assert.equal(new Set(REESCRITAS.map((r) => r[2])).size, 4);
    // União das duas versões: 44 ids distintos.
    assert.equal(new Set([...idsV2, ...idsV3]).size, 44);
  });

  test("a instrução mora em cada versão: a do v2 intacta, a do v3 exatamente a decidida", () => {
    assert.equal(QV2.instrucao, INSTRUCAO_V2);
    assert.equal(QV3.instrucao, INSTRUCAO_V3);
    assert.equal(Q.paraPublico("q-caixa-v2").instrucao, INSTRUCAO_V2);
    assert.equal(Q.paraPublico("q-caixa-v3").instrucao, INSTRUCAO_V3);
    assert.equal("INSTRUCAO" in Q, false, "não há mais instrução global, fora da versão");
  });

  test("paraPublico e opcoesPorPergunta do v3: sem pontos, por id, com os ids novos", () => {
    const pub = Q.paraPublico("q-caixa-v3");
    assert.deepEqual(Object.keys(pub), ["id", "instrucao", "perguntas"]);
    assert.equal(pub.id, "q-caixa-v3");
    assert.equal(pub.perguntas.length, 10);
    for (const p of pub.perguntas) {
      assert.deepEqual(Object.keys(p), ["codigo", "titulo", "enunciado", "opcoes"]);
      assert.equal(p.opcoes.length, 4);
      for (const o of p.opcoes) assert.deepEqual(Object.keys(o).sort(), ["id", "texto"]);
      const ids = p.opcoes.map((o) => o.id);
      assert.deepEqual(ids, ids.slice().sort());
    }
    const json = JSON.stringify(pub);
    assert.doesNotMatch(json, /"pontos"|pontua[çc]|n[íi]vel|certific|benchmark|peso/i);
    const base = Q.opcoesPorPergunta("q-caixa-v3");
    assert.deepEqual(Object.keys(base), Q.CODIGOS);
    assert.ok(base.Q10.includes("zp5m4") && !base.Q10.includes("fzu5t"));
    assert.ok(Q.opcoesPorPergunta("q-caixa-v2").Q10.includes("fzu5t"));
  });

  test("o q-caixa-v2 continua no código, com os ids e textos de 1 ponto de antes", () => {
    const um = (codigo) => QV2.perguntas.find((p) => p.codigo === codigo).opcoes.find((o) => o.pontos === 1);
    assert.deepEqual(um("Q03"), { id: "ppntb", pontos: 1, texto: "A maior parte do aprendizado ocorre em treinamentos separados das atividades do dia a dia." });
    assert.deepEqual(um("Q05"), { id: "axveh", pontos: 1, texto: "Em geral, as pessoas participam quando convocadas ou para cumprir requisitos, e predomina a preocupação em evitar falhas." });
    assert.deepEqual(um("Q06"), { id: "ieq3m", pontos: 1, texto: "A participação ocorre principalmente na aprovação de treinamentos ou liberação de pessoas quando necessário." });
    assert.deepEqual(um("Q10"), { id: "fzu5t", pontos: 1, texto: "Acompanhamos principalmente oferta, presença, horas de treinamento, conclusão ou satisfação." });
    assert.deepEqual(Object.keys(QV2), ["id", "instrucao", "perguntas"]);
  });
});

// ---------------------------------------------------------------- VISAO

describe("VISAO: escala e pesos da sessão", () => {
  const subsDe = (regra) => [
    ...repetir(6, GOVERNANCA, doPerfil("3333333331"), regra),
    ...repetir(4, HABITACAO, doPerfil("2121212121"), regra),
    ...repetir(3, TECNOLOGIA, doPerfil("4444444442"), regra),
  ];
  const ESCALA_V2 = {
    pontuacao: "pont-v2",
    minimo: 1,
    maximo: 4,
    cortes: [1.75, 2.75, 3.75],
    comPesos: true,
    somaPesos: 17,
    pesos: PESOS_V2,
    pesosTexto: "Q10 peso 3; Q01, Q02, Q03, Q06 e Q07 peso 2; Q04, Q05, Q08 e Q09 peso 1",
    faixas: [
      { nivel: 1, texto: "1,00 a 1,74" },
      { nivel: 2, texto: "1,75 a 2,74" },
      { nivel: 3, texto: "2,75 a 3,74" },
      { nivel: 4, texto: "3,75 a 4,00" },
    ],
    cortesTexto: "1,75 · 2,75 · 3,75",
    corteRecomendacao: 3.75,
  };
  const ESCALA_V1 = {
    pontuacao: "pont-v1",
    minimo: 1,
    maximo: 4,
    cortes: [1.5, 2.5, 3.5],
    comPesos: false,
    somaPesos: 10,
    pesos: Object.fromEntries(Q.CODIGOS.map((c) => [c, 1])),
    pesosTexto: null,
    faixas: [
      { nivel: 1, texto: "1,00 a 1,49" },
      { nivel: 2, texto: "1,50 a 2,49" },
      { nivel: 3, texto: "2,50 a 3,49" },
      { nivel: 4, texto: "3,50 a 4,00" },
    ],
    cortesTexto: "1,5 · 2,5 · 3,5",
    corteRecomendacao: 3.5,
  };

  test("sessão pont-v2: escala da régua nova e peso em cada coluna", () => {
    const v = visaoDe(sessaoDe("pont-v2"), subsDe(V2));
    assert.deepEqual(v.escala, ESCALA_V2);
    assert.deepEqual(v.dimensoes.colunas.map((c) => [c.codigo, c.peso]), Q.CODIGOS.map((c) => [c, PESOS_V2[c]]));
    for (const c of v.dimensoes.colunas) assert.deepEqual(Object.keys(c), ["codigo", "titulo", "peso"]);
    assert.equal(v.versoes.pontuacao, "pont-v2");
    assert.equal(v.versoes.questionario, "q-caixa-v3");
    // A escala é cópia: mexer nela não altera a regra.
    v.escala.cortes[0] = 9;
    v.escala.pesos.Q10 = 9;
    assert.deepEqual(V2.cortes, [1.75, 2.75, 3.75]);
    assert.equal(V2.pesos.Q10, 3);
  });

  test("sessão pont-v1: escala com os valores de sempre, comPesos false, peso 1 nas colunas", () => {
    const v = visaoDe(sessaoDe("pont-v1"), subsDe(V1));
    assert.deepEqual(v.escala, ESCALA_V1);
    assert.ok(v.dimensoes.colunas.every((c) => c.peso === 1));
    assert.equal(v.versoes.pontuacao, "pont-v1");
  });

  test("os mesmos participantes nas duas réguas: médias, níveis, distribuição e valor por nível", () => {
    const v1 = visaoDe(sessaoDe("pont-v1"), subsDe(V1));
    const v2 = visaoDe(sessaoDe("pont-v2"), subsDe(V2));
    const linha = (v, chave) => {
      const e = escolaPorChave(v, chave);
      return [e.n, e.media, e.nivel, e.distribuicao.contagens];
    };
    // B = Governança (3333333331), A = Habitação (2121212121), D = Tecnologia (4444444442).
    assert.deepEqual(linha(v1, "B"), [6, 2.8, 3, [0, 0, 6, 0]]);
    assert.deepEqual(linha(v2, "B"), [6, 45 / 17, 2, [0, 6, 0, 0]]);
    assert.deepEqual(linha(v1, "A"), [4, 1.5, 2, [0, 4, 0, 0]]);
    assert.deepEqual(linha(v2, "A"), [4, 25 / 17, 1, [4, 0, 0, 0]]);
    assert.deepEqual(linha(v1, "D"), [3, 3.8, 4, [0, 0, 0, 3]]);
    assert.deepEqual(linha(v2, "D"), [3, 62 / 17, 3, [0, 0, 3, 0]]);
    assert.equal(escolaPorChave(v2, "C").status, "sem_respostas");
    // Caixa: soma simples 6×28 + 4×15 + 3×38 = 342 de 13 pessoas; com pesos 6×45 + 4×25 + 3×62 = 556.
    assert.equal(v1.pulso.media, 342 / 130);
    assert.equal(v1.pulso.nivel, 3);
    assert.equal(v2.pulso.media, 556 / (17 * 13));
    assert.equal(v2.pulso.nivel, 2);
    assert.deepEqual(v2.benchmark.series[2].contagens, [4, 6, 3, 0]);
    assert.deepEqual(v1.benchmark.series[2].contagens, [0, 4, 6, 3]);
    assert.ok(v2.pulso.desvioPadrao > 0);
    // As médias por dimensão não mudam com a regra.
    assert.deepEqual(v2.dimensoes.caixa, v1.dimensoes.caixa);
    assert.deepEqual(escolaPorChave(v2, "B").dimensoes, escolaPorChave(v1, "B").dimensoes);
    // Escada de valor e ROI seguem o nível da regra.
    assert.equal(v2.roi.caixa.nivel, 2);
    assert.equal(v1.roi.caixa.nivel, 3);
    assert.deepEqual(v2.roi.estagios.map((e) => e.escolas), [["A"], ["B"], ["D"], []]);
    assert.deepEqual(v1.roi.estagios.map((e) => e.escolas), [[], ["A"], ["B"], ["D"]]);
    assert.equal(v2.roi.porEscola.D.nivel, 3);
    // Recomendações recebem o nível da estatística, não um recalculado.
    assert.equal(v2.recomendacoes.caixa.nivel, v2.pulso.nivel);
    assert.equal(v2.recomendacoes.porEscola.D.nivel, 3);
    assert.equal(v1.recomendacoes.porEscola.D.nivel, 4);
    // Chaves da VISAO iguais nas duas regras.
    assert.deepEqual(Object.keys(v2), Object.keys(v1));
    assert.ok(Object.keys(v2).includes("escala"));
  });

  test("rascunho mostra a escala atual; sessão sem versão gravada, a da pont-v1", () => {
    const rasc = montarVisao({ sessao: sessaoDe("pont-v1", { status: "rascunho" }), agregado: null, agora: AGORA });
    assert.equal(rasc.escala.pontuacao, "pont-v2");
    assert.deepEqual(rasc.escala, ESCALA_V2);
    const { pontuacao: _p, ...resto } = sessaoDe("pont-v1").versoes;
    const sem = montarVisao({ sessao: { ...sessaoDe("pont-v1"), id: "ses_semversao4", versoes: resto }, agregado: AG.agregar(subsDe(V1), V1), agora: AGORA });
    assert.deepEqual(sem.escala, ESCALA_V1);
    assert.equal(sem.versoes.pontuacao, null, "o que está gravado na sessão sai como está");
    assert.equal(sem.pulso.media, 342 / 130);
  });

  test("escalaDaRegra é cópia pura da regra", () => {
    assert.deepEqual(P.escalaDaRegra(V2), ESCALA_V2);
    assert.deepEqual(P.escalaDaRegra(V1), ESCALA_V1);
    assert.notEqual(P.escalaDaRegra(V2).cortes, V2.cortes);
  });
});

// ---------------------------------------------------------------- recomendações

describe("recomendações com a régua da sessão", () => {
  const todas = (v, over = {}) => ({ ...Object.fromEntries(Q.CODIGOS.map((c) => [c, v])), ...over });

  test("limite do nível 4: 3,5 na pont-v1, 3,75 na pont-v2", () => {
    // Tudo em 3,6: na pont-v1 já é nível 4 (consolidação); na pont-v2 ainda é nível 3.
    const base = { mediasQ: todas(3.6), n: 10, praticasVersao: "prat-v3" };
    const r1 = recomendar({ ...base, regra: V1 });
    const r2 = recomendar({ ...base, regra: V2 });
    assert.deepEqual(recomendar(base), r1, "sem regra = pont-v1");
    assert.equal(r1.prioridades.length, 2);
    assert.ok(r1.prioridades.every((p) => p.consolidacao === true && p.nivelDimensao === 4 && p.alvo === 4));
    assert.match(r1.prioridades[0].porQueAgora, /já está no nível 4/);
    assert.equal(r2.prioridades.length, 3);
    assert.deepEqual(r2.prioridades.map((p) => p.dimensao), ["Q01", "Q02", "Q03"]);
    assert.ok(r2.prioridades.every((p) => p.nivelDimensao === 3 && p.alvo === 4));
    assert.equal(r2.prioridades[0].porQueAgora, "Média 3,60 em 10 respostas: a dimensão está no nível 3 e o passo seguinte é o nível 4.");
    assert.deepEqual(r2.versoes, { praticas: "prat-v3", recomendacao: "rec-v1" });
    // Exatamente no corte novo: 3,75 já é nível 4.
    const r3 = recomendar({ mediasQ: todas(3.75), n: 4, praticasVersao: "prat-v3", regra: V2 });
    assert.equal(r3.prioridades.length, 2);
    assert.ok(r3.prioridades.every((p) => p.consolidacao === true && p.nivelDimensao === 4));
    const r4 = recomendar({ mediasQ: todas(3.9, { Q07: 3.74 }), n: 4, praticasVersao: "prat-v3", regra: V2 });
    assert.deepEqual(r4.prioridades.map((p) => [p.dimensao, p.nivelDimensao]), [["Q07", 3]]);
  });

  test("nível de cada dimensão pela régua nova: 1,6 e 2,6 descem um nível", () => {
    const mediasQ = todas(3.9, { Q03: 1.6, Q08: 2.6 });
    const r1 = recomendar({ mediasQ, n: 12, praticasVersao: "prat-v3", regra: V1 });
    const r2 = recomendar({ mediasQ, n: 12, praticasVersao: "prat-v3", regra: V2 });
    assert.deepEqual(r1.prioridades.map((p) => [p.dimensao, p.nivelDimensao, p.alvo]), [["Q03", 2, 3], ["Q08", 3, 4]]);
    assert.deepEqual(r2.prioridades.map((p) => [p.dimensao, p.nivelDimensao, p.alvo]), [["Q03", 1, 2], ["Q08", 2, 3]]);
    assert.equal(r2.prioridades[0].horizonteDias, 30);
    assert.equal(r1.prioridades[0].horizonteDias, 60);
    for (const p of r2.prioridades) for (const x of p.praticas) assert.ok(x.nivelAlvo <= p.alvo, x.id);
  });

  test("texto 'por que agora' arredonda pela régua da sessão", () => {
    const mediasQ = todas(3.9, { Q04: 2.746 });
    const q04 = (regra) => recomendar({ mediasQ, n: 500, praticasVersao: "prat-v3", regra }).prioridades.find((p) => p.dimensao === "Q04");
    assert.equal(q04(V2).nivelDimensao, 2);
    assert.match(q04(V2).porQueAgora, /^Média 2,74 em 500 respostas: a dimensão está no nível 2 e o passo seguinte é o nível 3/);
    assert.equal(q04(V1).nivelDimensao, 3);
    assert.match(q04(V1).porQueAgora, /^Média 2,75 em 500 respostas: a dimensão está no nível 3 e o passo seguinte é o nível 4/);
  });

  test("nível do escopo: o da estatística, sem recálculo; na falta, pela média e pela regra", () => {
    const mediasQ = todas(2.6);
    assert.equal(recomendar({ mediasQ, n: 5, media: 2.6, nivel: 3, regra: V2 }).nivel, 3, "veio da estatística: devolvido como veio");
    assert.equal(recomendar({ mediasQ, n: 5, media: 2.6, regra: V2 }).nivel, 2);
    assert.equal(recomendar({ mediasQ, n: 5, media: 2.6, regra: V1 }).nivel, 3);
    assert.equal(recomendar({ mediasQ, n: 5, media: 2.6, nivel: 9, regra: V2 }).nivel, 2, "nível inválido não é aceito");
    assert.equal(recomendar({ mediasQ, n: 5, media: 2.6, nivel: null, regra: V2 }).nivel, 2);
  });

  test("média de reserva usa os pesos da regra", () => {
    // Q10 em 1 e o resto em 3: média simples 2,8; com pesos 45/17.
    const mediasQ = todas(3, { Q10: 1 });
    const r1 = recomendar({ mediasQ, n: 5, regra: V1 });
    const r2 = recomendar({ mediasQ, n: 5, regra: V2 });
    assert.ok(Math.abs(r1.media - 2.8) < 1e-12);
    assert.equal(r1.nivel, 3);
    assert.ok(Math.abs(r2.media - 45 / 17) < 1e-12);
    assert.equal(r2.nivel, 2);
    // Só as dimensões avaliadas entram, com os pesos delas.
    const parcial = recomendar({ mediasQ: { Q10: 2, Q04: 4 }, n: 5, regra: V2 });
    assert.ok(Math.abs(parcial.media - (3 * 2 + 1 * 4) / 4) < 1e-12);
    assert.equal(recomendar({ mediasQ: {}, n: 5, regra: V2 }).media, null);
    assert.equal(recomendar({ mediasQ: {}, n: 5, regra: V2 }).nivel, null);
  });

  test("na visão: as prioridades de cada escola seguem a régua da sessão", () => {
    // Tudo em 3 ou 4, média 3,6 por dimensão: 3 pessoas em 4 e 2 em 3.
    const subs = (regra) => [...repetir(3, GOVERNANCA, uniforme(4), regra), ...repetir(2, GOVERNANCA, uniforme(3), regra)];
    const v1 = visaoDe(sessaoDe("pont-v1"), subs(V1));
    const v2 = visaoDe(sessaoDe("pont-v2"), subs(V2));
    assert.equal(v1.recomendacoes.porEscola.B.prioridades.length, 2);
    assert.ok(v1.recomendacoes.porEscola.B.prioridades.every((p) => p.consolidacao));
    assert.equal(v2.recomendacoes.porEscola.B.prioridades.length, 3);
    assert.ok(v2.recomendacoes.porEscola.B.prioridades.every((p) => p.nivelDimensao === 3 && !p.consolidacao));
    assert.equal(v1.recomendacoes.porEscola.B.nivel, 4);
    assert.equal(v2.recomendacoes.porEscola.B.nivel, 3);
    assert.deepEqual(v2.roi.porEscola.B.dimensoesAEvoluir, ["Q01", "Q02", "Q03"]);
  });
});

// ---------------------------------------------------------------- CSV

describe("CSV pela regra da sessão", () => {
  // Cenário fixo: o hash abaixo foi tirado do CSV gerado pelo código ANTERIOR
  // ao registro de versões (commit ea0b0fc), com estes mesmos dados. Se um
  // texto do arquivo mudar de propósito (nota metodológica, rótulo), o hash
  // precisa ser refeito com o código anterior à mudança, nunca "acertado"
  // com a saída nova de uma mudança na pontuação.
  const subsFixas = (regra) => [
    ...repetir(5, GOVERNANCA, doPerfil("3333333331"), regra),
    ...repetir(2, GOVERNANCA, doPerfil("4343434343"), regra),
    ...repetir(4, HABITACAO, doPerfil("2121212121"), regra),
    ...repetir(1, HABITACAO, doPerfil("2224222341"), regra),
    ...repetir(3, TECNOLOGIA, doPerfil("4444444442"), regra),
    ...repetir(1, VAREJO, doPerfil("2323232323"), regra),
  ];
  const calculadora = { ...structuredClone(ROI.SEMENTE_CALCULADORA), status: "publicado" };
  const sha = (texto) => crypto.createHash("sha256").update(texto, "utf8").digest("hex");

  function csvDe(pontuacao, { modo = "anonimo", roiModelo = ROI.SEMENTE_ROI } = {}) {
    const regra = P.obterRegra(pontuacao);
    const sessao = sessaoDe(pontuacao, {
      slug: "regua-fixa",
      privacidade: { modo, nominalPermitido: modo === "nominal" },
      // Mesmo questionário nas duas, para a diferença ser só a pontuação.
      versoes: { questionario: "q-caixa-v2", praticas: "prat-v2" },
    });
    const visao = visaoDe(sessao, subsFixas(regra).map((s) => ({ ...s })), { roiModelo });
    return exportarAgregado(visao, sessao);
  }

  test("sessão pont-v1: arquivo idêntico, byte a byte, ao do código anterior", () => {
    const anonimo = csvDe("pont-v1");
    const nominal = csvDe("pont-v1", { modo: "nominal", roiModelo: calculadora });
    assert.equal(sha(anonimo), "599ccf044272e5d18e13e7a48ac751f6a5934303966ec578f44bcba39f78205a");
    assert.equal(sha(nominal), "d7072da74d17aa8a70607628cbc7e961c6964e0fdc0ca3989b3762c08cd6ef26");
    for (const csv of [anonimo, nominal]) {
      assert.ok(csv.includes("\r\nPontuação;pont-v1\r\nPráticas;prat-v2\r\n"), "nenhuma linha entre Pontuação e Práticas");
      assert.ok(!csv.includes("Pesos na média geral"));
      assert.ok(!csv.includes("Cortes dos níveis"));
      assert.ok(!/peso \d/.test(csv));
    }
    // Referência legível do mesmo arquivo: médias simples e níveis da pont-v1.
    // Soma simples: 5×28 + 2×35 + 4×15 + 24 + 3×38 + 25 = 433, de 16 pessoas → 2,71 → N3.
    assert.ok(anonimo.includes("\r\nMédia 1–4 (ponderada por respondentes);2,71\r\nNível;3 — Desenvolvimento Integrado\r\n"));
    assert.ok(anonimo.includes("\r\nEscola B;B;Com respostas;7;3;3 — Desenvolvimento Integrado;não;0;0;5;2;0;0;71;29;"));
  });

  test("sessão pont-v2: três linhas a mais (pesos, cortes e a nota dos pesos) e números pela regra nova", () => {
    const v1 = csvDe("pont-v1").split("\r\n");
    const v2 = csvDe("pont-v2").split("\r\n");
    assert.equal(v2.length, v1.length + 3, "exatamente três linhas a mais");
    const i = v2.indexOf("Pontuação;pont-v2");
    assert.ok(i > 0);
    assert.equal(v2[i + 1], 'Pesos na média geral;"Q10 peso 3; Q01, Q02, Q03, Q06 e Q07 peso 2; Q04, Q05, Q08 e Q09 peso 1 (média com pesos; soma dos pesos: 17)"');
    assert.equal(v2[i + 2], 'Cortes dos níveis;"nível 2 a partir de 1,75; nível 3 a partir de 2,75; nível 4 a partir de 3,75"');
    assert.equal(v2[i + 3], "Práticas;prat-v2");
    // A terceira é a nota metodológica dos pesos, logo depois da nota da média Caixa.
    const j = v2.findIndex((l) => l.includes("A média de cada resposta é a média com pesos das dez dimensões"));
    assert.ok(j > i + 3);
    assert.equal(
      v2[j],
      '"A média de cada resposta é a média com pesos das dez dimensões (Q10 peso 3; Q01, Q02, Q03, Q06 e Q07 peso 2; Q04, Q05, Q08 e Q09 peso 1); a média de uma escola ou da Caixa é a média dessas médias. A média de cada dimensão não tem peso."'
    );
    assert.ok(v2[j - 1].startsWith('"Média Caixa ponderada pelo número de respondentes'), v2[j - 1]);
    assert.ok(!v1.some((l) => l.includes("média com pesos")), "a sessão pont-v1 não ganha a nota");
    // "Ponderada" continua querendo dizer só "pelo número de respondentes".
    const csv = v2.join("\r\n");
    assert.equal((csv.match(/ponderada/gi) || []).length, (v1.join("\r\n").match(/ponderada/gi) || []).length);
    // Soma com pesos: 5×45 + 2×59 + 4×25 + 36 + 3×62 + 43 = 708, de 16 pessoas → 708/272 = 2,60 → N2.
    assert.ok(csv.includes("\r\nMédia 1–4 (ponderada por respondentes);2,6\r\nNível;2 — Aprendizagem em Escala\r\n"));
    // Governança: (5×45 + 2×59)/119 = 2,88 → N3; pessoas: 5 em N2 (45) e 2 em N3 (59).
    assert.ok(csv.includes("\r\nEscola B;B;Com respostas;7;2,88;3 — Desenvolvimento Integrado;não;0;5;2;0;0;71;29;0;"));
    // Habitação: (4×25 + 36)/85 = 1,6 → N1.
    assert.ok(csv.includes("\r\nEscola A;A;Com respostas;5;1,6;1 — Treinamento Transacional;não;4;1;0;0;80;20;0;0;"));
    // Fora as três linhas novas, o esqueleto é o mesmo: mesmas primeiras células.
    const rotulos = (linhas) => linhas.map((l) => l.split(";")[0]);
    const semNovas = v2.filter((_, k) => k !== i + 1 && k !== i + 2 && k !== j);
    assert.equal(semNovas.length, v1.length);
    assert.equal(rotulos(semNovas).filter((r, k) => r !== rotulos(v1)[k]).length, 0);
  });

  test("sessão fora do rascunho sem versão de questionário: o rótulo não acompanha a versão atual", () => {
    const linha = (sessao) => {
      const visao = visaoDe(sessao, subsFixas(P.regraDaSessao(sessao)).map((s) => ({ ...s })));
      return exportarAgregado(visao, sessao).split("\r\n").find((l) => l.startsWith("Questionário;"));
    };
    // Encerrada, pont-v1, sem o id (documento anterior ao registro): era q-caixa-v2 antes da troca da atual.
    assert.equal(linha(sessaoDe("pont-v1", { status: "encerrada", versoes: { questionario: undefined } })), "Questionário;q-caixa-v2");
    assert.equal(linha(sessaoDe("pont-v1", { status: "aberta", versoes: { questionario: undefined } })), "Questionário;q-caixa-v2");
    // Rascunho ainda não congelou nada: mostra a versão em que vai abrir.
    assert.equal(linha(sessaoDe("pont-v2", { status: "rascunho", versoes: { questionario: undefined } })), "Questionário;q-caixa-v3");
    // Com o id gravado, vale o gravado.
    assert.equal(linha(sessaoDe("pont-v1", { status: "encerrada" })), "Questionário;q-caixa-v2");
    assert.equal(linha(sessaoDe("pont-v2", { status: "encerrada" })), "Questionário;q-caixa-v3");
  });

  test("arredondamento do CSV segue os cortes da sessão", () => {
    // 4 pessoas com soma com pesos 30, 30, 29, 29: média 118/68 = 1,7353 → 1,74, nível 1.
    const v = (s) => VETOR_POR_SOMA_PESOS.get(s);
    const sessao = sessaoDe("pont-v2");
    const subs = [30, 30, 29, 29].map((s) => submissao(GOVERNANCA, v(s), V2));
    const csv = exportarAgregado(visaoDe(sessao, subs), sessao);
    assert.ok(csv.includes("\r\nEscola B;B;Com respostas;4;1,74;1 — Treinamento Transacional;"), csv.split("\r\n").find((l) => l.startsWith("Escola B;")));
    // Com 119 (30, 30, 30, 29) cai exatamente no corte: 1,75 e nível 2.
    const noCorte = [30, 30, 30, 29].map((s) => submissao(GOVERNANCA, v(s), V2));
    const csv2 = exportarAgregado(visaoDe(sessao, noCorte), sessao);
    assert.ok(csv2.includes("\r\nEscola B;B;Com respostas;4;1,75;2 — Aprendizagem em Escala;"));
  });

  test("visão sem escala (montada por código anterior) cai na regra das versões dela", () => {
    const sessao = sessaoDe("pont-v1");
    const visao = visaoDe(sessao, subsFixas(V1));
    const { escala: _e, ...antiga } = visao;
    assert.equal(exportarAgregado(antiga, sessao), exportarAgregado(visao, sessao));
  });
});

// ---------------------------------------------------------------- histórico

describe("histórico entre réguas", () => {
  const subs = (regra) => repetir(6, GOVERNANCA, doPerfil("3333333331"), regra);

  test("cada edição é resumida pela regra dela; réguas diferentes não geram variação", () => {
    const a = resumirSessao({ sessao: sessaoDe("pont-v1", { id: "ses_a", data: "2026-12-11" }), agregado: AG.agregar(subs(V1), V1) });
    const b = resumirSessao({ sessao: sessaoDe("pont-v2", { id: "ses_b", data: "2027-03-15" }), agregado: AG.agregar(subs(V2), V2) });
    assert.deepEqual([a.escolas[GOVERNANCA].media, a.escolas[GOVERNANCA].nivel], [2.8, 3]);
    assert.deepEqual([b.escolas[GOVERNANCA].media, b.escolas[GOVERNANCA].nivel], [45 / 17, 2]);
    assert.deepEqual(a.versoes, { questionario: "q-caixa-v2", pontuacao: "pont-v1" });
    assert.deepEqual(b.versoes, { questionario: "q-caixa-v3", pontuacao: "pont-v2" });
    const c = compararSessoes([a, b], GOVERNANCA);
    assert.equal(c.compativel, false);
    assert.equal(c.motivo, "versoes_diferentes");
    assert.equal(c.variacoes, undefined);
    assert.equal(c.lado.length, 2);
    // Duas edições na regra nova são comparáveis entre si.
    const b2 = resumirSessao({ sessao: sessaoDe("pont-v2", { id: "ses_c", data: "2027-06-15" }), agregado: AG.agregar(repetir(4, GOVERNANCA, uniforme(4), V2), V2) });
    const d = compararSessoes([b, b2], GOVERNANCA);
    assert.equal(d.compativel, true);
    assert.equal(d.variacoes[0].deltaMedia, 4 - 45 / 17);
  });

  test("resumo e ponto levam a régua da sessão, para o admin arredondar a média sem contradizer o nível", () => {
    // 12 pessoas, soma com pesos 8×47 + 4×46 = 560: média 560/204 = 2,7451, nível 2.
    // Com duas casas e sem a régua, o admin mostraria "2,75" ao lado de "N2".
    const v = (s) => VETOR_POR_SOMA_PESOS.get(s);
    const lista = [...repetir(8, GOVERNANCA, v(47), V2), ...repetir(4, GOVERNANCA, v(46), V2)];
    const nova = resumirSessao({ sessao: sessaoDe("pont-v2", { id: "ses_n", data: "2027-03-15" }), agregado: AG.agregar(lista, V2) });
    assert.equal(nova.caixa.media, 560 / 204);
    assert.equal(nova.caixa.nivel, 2);
    assert.equal(Math.round(nova.caixa.media * 100) / 100, 2.75, "o arredondamento simples cai no nível de cima");
    assert.deepEqual(nova.escala, { pontuacao: "pont-v2", cortes: [1.75, 2.75, 3.75] });
    assert.equal(P.mediaExibicao(nova.caixa.media, P.obterRegra(nova.escala.pontuacao)), 2.74);
    // A cópia não é a lista da regra: quem recebe pode alterar sem efeito no registro.
    nova.escala.cortes.push(9);
    assert.deepEqual(V2.cortes, [1.75, 2.75, 3.75]);
    nova.escala.cortes.pop();

    const antiga = resumirSessao({ sessao: sessaoDe("pont-v1", { id: "ses_a", data: "2026-12-11" }), agregado: AG.agregar(repetir(2, GOVERNANCA, uniforme(3), V1), V1) });
    assert.deepEqual(antiga.escala, { pontuacao: "pont-v1", cortes: [1.5, 2.5, 3.5] });
    // Sessão fora do rascunho sem versão gravada é lida pela pont-v1, e a régua diz isso.
    const semVersao = resumirSessao({ sessao: sessaoDe("pont-v1", { id: "ses_s", versoes: { pontuacao: undefined } }), agregado: null });
    assert.deepEqual([semVersao.versoes.pontuacao, semVersao.escala.pontuacao], [null, "pont-v1"]);

    // Lado a lado (réguas diferentes) e comparável (mesma régua): cada ponto com a régua da própria sessão.
    const lado = compararSessoes([nova, antiga], null);
    assert.equal(lado.compativel, false);
    assert.deepEqual(lado.lado.map((p) => p.escala), [antiga.escala, nova.escala]);
    const nova2 = resumirSessao({ sessao: sessaoDe("pont-v2", { id: "ses_o", data: "2027-06-15" }), agregado: AG.agregar(lista, V2) });
    const comp = compararSessoes([nova, nova2], GOVERNANCA);
    assert.equal(comp.compativel, true);
    assert.deepEqual(comp.pontos.map((p) => [p.media, p.nivel, p.escala]), [[560 / 204, 2, nova.escala], [560 / 204, 2, nova.escala]]);
    // Resumo vindo de fonte sem régua: o ponto diz null, não inventa.
    const { escala: _e, ...semRegua } = nova;
    assert.equal(compararSessoes([semRegua], null).pontos[0].escala, null);
  });
});
