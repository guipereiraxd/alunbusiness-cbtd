"use strict";

// Pontuação (PRD §7.1), com despacho por versão.
//
// Cada sessão congela o id de uma REGRA de pontuação ao abrir e é lida por
// essa regra para sempre: conclusão, agregação, painel, histórico, CSV e
// relatório recebem a regra da sessão, nunca "a atual". PONTUACAO_ATUAL só
// diz qual regra as sessões NOVAS congelam. Mudar peso ou corte exige um id
// novo neste registro, nunca editar uma regra publicada (a sessão de
// 11/12/2026 e a que está aberta rodam em pont-v1).
//
// As funções são puras: o servidor chama no envio final e nas leituras; o
// navegador de quem responde nunca vê pontos.

const { obter, CODIGOS } = require("../conteudo/questionario");

const PONTUACAO_ATUAL = "pont-v2";

function congelar(obj) {
  if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) congelar(v);
  }
  return obj;
}

// pesosProprios: só as dimensões com peso diferente de 1.
function montarRegra(id, cortes, pesosProprios = {}) {
  const pesos = Object.fromEntries(
    CODIGOS.map((c) => [c, Object.prototype.hasOwnProperty.call(pesosProprios, c) ? pesosProprios[c] : 1])
  );
  const somaPesos = CODIGOS.reduce((s, c) => s + pesos[c], 0);
  return {
    id,
    // Menor e maior ponto de uma alternativa (e, por isso, da média).
    minimo: 1,
    maximo: 4,
    // cortes[i] é a menor média que já é nível i + 2.
    cortes,
    pesos,
    somaPesos,
    comPesos: CODIGOS.some((c) => pesos[c] !== 1),
  };
}

// - pont-v1: as dez dimensões com peso igual (soma dos pesos 10) e cortes nos
//   pontos médios entre níveis.
// - pont-v2 (decisão de 14/12/2026): média com pesos. Mensuração de impacto
//   (Q10) tem peso 3; os cinco fundamentos (Q01, Q02, Q03, Q06 e Q07), peso
//   2; as demais, peso 1; soma dos pesos 17. Régua de três quartos: nível 2
//   a partir de 1,75, nível 3 a partir de 2,75, nível 4 a partir de 3,75.
//   Vale para o nível geral (pessoa, escola, Caixa) e para o de cada dimensão.
const REGRAS = congelar({
  "pont-v1": montarRegra("pont-v1", [1.5, 2.5, 3.5]),
  "pont-v2": montarRegra("pont-v2", [1.75, 2.75, 3.75], { Q10: 3, Q01: 2, Q02: 2, Q03: 2, Q06: 2, Q07: 2 }),
});

// Regra de quem chama SEM dizer a regra: a pont-v1, a única que existia
// quando nivelDaMedia(m), mediaExibicao(m), pontuar(q, s), agregar(lista),
// estatisticas(bloco) e recomendar({...}) foram escritas. O padrão existe
// para que essas chamadas (e os testes de referência do q-caixa-v2 com
// pont-v1) continuem dando os números de sempre. Nenhum módulo de
// functions/src pode depender dele: quem classifica ou arredonda passa a
// regra da sessão, e test/regra-guarda.test.js falha se alguém esquecer.
const REGRA_LEGADA = REGRAS["pont-v1"];

/** Regra registrada com esse id, ou null. */
function obterRegra(id) {
  return typeof id === "string" && Object.prototype.hasOwnProperty.call(REGRAS, id) ? REGRAS[id] : null;
}

function exigirRegra(regra) {
  if (!regra || typeof regra !== "object" || obterRegra(regra.id) !== regra) {
    throw new TypeError("regra de pontuação inválida: use obterRegra(id) ou regraDaSessao(sessao)");
  }
  return regra;
}

// Um aviso por sessão e id, não um por leitura: o painel é consultado a cada
// poucos segundos.
const avisados = new Set();
function avisarQueda(sessao, id) {
  const chave = `${(sessao && sessao.id) || ""}|${id === undefined || id === null ? "" : String(id)}`;
  if (avisados.has(chave)) return;
  if (avisados.size >= 200) avisados.clear();
  avisados.add(chave);
  require("firebase-functions/logger").warn("Sessão sem versão de pontuação registrada: lida pela pont-v1", {
    sessaoId: (sessao && sessao.id) || null,
    pontuacao: id === undefined ? null : id,
  });
}

/**
 * Regra que vale para LER uma sessão (agregar, mostrar, exportar). Nunca
 * devolve null:
 * - rascunho ainda não congelou nada: vale a regra atual, a mesma que a
 *   abertura congela (painel.versoesPrevistas);
 * - fora do rascunho, a congelada em `versoes.pontuacao`;
 * - id ausente ou não registrado: pont-v1, com aviso no log. É o que
 *   classificou toda sessão anterior ao registro; os resultados não somem.
 * A CONCLUSÃO de um diagnóstico não usa esta função: ali um id não
 * registrado recusa o envio (publico.js), para nunca gravar um nível com
 * regra diferente da congelada.
 */
function regraDaSessao(sessao) {
  if (sessao && sessao.status === "rascunho") return REGRAS[PONTUACAO_ATUAL];
  const id = sessao && sessao.versoes ? sessao.versoes.pontuacao : undefined;
  const regra = obterRegra(id);
  if (regra) return regra;
  avisarQueda(sessao, id);
  return REGRA_LEGADA;
}

/** Peso da dimensão na regra (1 para código que a regra não conhece). */
function pesoDe(regra, codigo) {
  const pesos = exigirRegra(regra).pesos;
  return Object.prototype.hasOwnProperty.call(pesos, codigo) ? pesos[codigo] : 1;
}

function somaDosPesos(regra, codigos = CODIGOS) {
  let s = 0;
  for (const c of codigos) s += pesoDe(regra, c);
  return s;
}

/**
 * Σ peso × valor sobre as dimensões. Com pontos (ou somas de pontos)
 * inteiros o resultado é inteiro e exato; é ele que entra na divisão única
 * da média.
 */
function somaComPesos(valores, regra, codigos = CODIGOS) {
  let s = 0;
  for (const c of codigos) s += pesoDe(regra, c) * valores[c];
  return s;
}

// Cortes aplicados à média SEM arredondar. A média sai SEMPRE de uma única
// divisão de inteiros, nunca de média de médias:
//   pessoa: (Σ peso × pontos) ÷ (soma dos pesos)
//   grupo:  (Σ peso × soma dos pontos da pergunta) ÷ (soma dos pesos × n)
//   dimensão de um grupo: (soma dos pontos da pergunta) ÷ n
// Os cortes das duas regras (1,5 / 2,5 / 3,5 e 1,75 / 2,75 / 3,75) são
// exatos em binário. A divisão em ponto flutuante devolve o número
// representável mais próximo do quociente verdadeiro; então, quando o
// quociente é exatamente um corte, ela devolve o corte, e quando fica abaixo
// (no pior caso a 1/(68 × n) dele, muito mais que a precisão do double)
// devolve um número abaixo. A comparação direta classifica certo nas
// fronteiras, sem epsilon:
// - pont-v1: soma 15, 25 e 35 de 40 já são os níveis 2, 3 e 4;
// - pont-v2: para uma pessoa (soma com pesos de 17 a 68) nenhuma soma cai
//   exatamente num corte (1,75 × 17 = 29,75), então 30, 47 e 64 já são os
//   níveis 2, 3 e 4; num grupo cai (n = 4 e soma com pesos 119 → 1,75), e a
//   média exatamente no corte já é o nível de cima.
function nivelDaMedia(m, regra = REGRA_LEGADA) {
  const { cortes } = exigirRegra(regra);
  if (typeof m !== "number" || !Number.isFinite(m)) return null;
  if (m < cortes[0]) return 1;
  if (m < cortes[1]) return 2;
  if (m < cortes[2]) return 3;
  return 4;
}

function ehObjetoSimples(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// selecoes: { Q01: "optId", … } — exatamente as perguntas da versão, cada
// opção pertencente à SUA pergunta. Usa só chaves próprias (Object.keys e
// Map) para que "__proto__" ou "constructor" vindos do cliente não
// atravessem a validação.
//
// regra: a regra de pontuação congelada na sessão (obterRegra). Devolve o
// total simples (soma dos pontos, 10 a 40), o total com pesos (igual ao
// simples na pont-v1; 17 a 68 na pont-v2), a média da regra e o nível.
function pontuar(questionarioVersao, selecoes, regra = REGRA_LEGADA) {
  exigirRegra(regra);
  const q = obter(questionarioVersao);
  if (!q) return { ok: false, erro: "versao_desconhecida" };
  if (!ehObjetoSimples(selecoes)) return { ok: false, erro: "incompleto" };

  const porPergunta = new Map(
    q.perguntas.map((p) => [p.codigo, new Map(p.opcoes.map((o) => [o.id, o.pontos]))])
  );

  // Chave que não é pergunta desta versão = entrada adulterada.
  for (const chave of Object.keys(selecoes)) {
    if (!porPergunta.has(chave)) return { ok: false, erro: "opcao_invalida" };
  }

  const respostas = {};
  let total = 0;
  let totalPesos = 0;
  let somaPesos = 0;
  for (const p of q.perguntas) {
    const tem = Object.prototype.hasOwnProperty.call(selecoes, p.codigo);
    const opcao = tem ? selecoes[p.codigo] : undefined;
    if (opcao === undefined || opcao === null || opcao === "") {
      return { ok: false, erro: "incompleto" };
    }
    const mapa = porPergunta.get(p.codigo);
    if (typeof opcao !== "string" || !mapa.has(opcao)) {
      return { ok: false, erro: "opcao_invalida" };
    }
    const pontos = mapa.get(opcao);
    const peso = pesoDe(regra, p.codigo);
    respostas[p.codigo] = { opcao, pontos };
    total += pontos;
    totalPesos += peso * pontos;
    somaPesos += peso;
  }

  // Uma divisão só, de inteiros (ver nivelDaMedia). Na pont-v1 é total / 10.
  const media = totalPesos / somaPesos;
  return { ok: true, respostas, total, totalPesos, media, nivel: nivelDaMedia(media, regra) };
}

// Média 1–4 para EXIBIÇÃO com duas casas, sem contradizer o nível: arredonda
// normalmente e, só quando o arredondado cairia em outro nível (2,497 → 2,50
// com nível 2 na pont-v1; 2,746 → 2,75 com nível 2 na pont-v2), mostra o
// corte − 0,01 (2,49; 2,74). É a mesma regra de G.media em
// caixa/assets/graficos.js e de fmtMedia em caixa/assets/admin.js: o cartão
// de "Próximos passos" mostra lado a lado o número do telão e o texto daqui.
function mediaExibicao(m, regra = REGRA_LEGADA) {
  const { cortes } = exigirRegra(regra);
  if (typeof m !== "number" || !Number.isFinite(m)) return null;
  let r = Math.round(m * 100) / 100;
  const nivel = nivelDaMedia(m, regra);
  if (nivelDaMedia(r, regra) !== nivel) r = cortes[nivel - 1] - 0.01;
  return Math.round(r * 100) / 100;
}

// "1,5" e "1,75": as casas que o corte tem, no mínimo uma.
function corteTexto(v) {
  const duas = v.toFixed(2);
  return (duas.endsWith("0") ? v.toFixed(1) : duas).replace(".", ",");
}

function duasCasas(v) {
  return v.toFixed(2).replace(".", ",");
}

// "Q10 peso 3; Q01, Q02, Q03, Q06 e Q07 peso 2; Q04, Q05, Q08 e Q09 peso 1"
// (do maior peso para o menor; dentro do peso, na ordem dos códigos).
function pesosTexto(regra, codigos) {
  const grupos = new Map();
  for (const c of codigos) {
    const p = pesoDe(regra, c);
    if (!grupos.has(p)) grupos.set(p, []);
    grupos.get(p).push(c);
  }
  const lista = (cs) => (cs.length === 1 ? cs[0] : `${cs.slice(0, -1).join(", ")} e ${cs[cs.length - 1]}`);
  return [...grupos.keys()]
    .sort((a, b) => b - a)
    .map((p) => `${lista(grupos.get(p))} peso ${p}`)
    .join("; ");
}

/**
 * A escala da regra pronta para exibir (VISAO.escala): o site, o CSV e o
 * relatório leem daqui em vez de repetir cortes, pesos e faixas.
 */
function escalaDaRegra(regra, codigos = CODIGOS) {
  const { cortes } = exigirRegra(regra);
  const inicio = [regra.minimo, ...cortes];
  const fim = [...cortes.map((c) => Math.round((c - 0.01) * 100) / 100), regra.maximo];
  return {
    pontuacao: regra.id,
    minimo: regra.minimo,
    maximo: regra.maximo,
    cortes: cortes.slice(),
    comPesos: regra.comPesos,
    somaPesos: somaDosPesos(regra, codigos),
    pesos: Object.fromEntries(codigos.map((c) => [c, pesoDe(regra, c)])),
    // Texto pronto dos pesos; null quando todas as dimensões pesam igual.
    pesosTexto: regra.comPesos ? pesosTexto(regra, codigos) : null,
    faixas: [1, 2, 3, 4].map((nivel, i) => ({ nivel, texto: `${duasCasas(inicio[i])} a ${duasCasas(fim[i])}` })),
    cortesTexto: cortes.map(corteTexto).join(" · "),
    // Abaixo deste valor a dimensão ainda não chegou ao nível 4 e é
    // candidata a prioridade nas recomendações (rec-v1).
    corteRecomendacao: cortes[2],
  };
}

module.exports = {
  PONTUACAO_ATUAL,
  REGRAS,
  REGRA_LEGADA,
  obterRegra,
  exigirRegra,
  regraDaSessao,
  pesoDe,
  somaDosPesos,
  somaComPesos,
  nivelDaMedia,
  mediaExibicao,
  pontuar,
  escalaDaRegra,
};
