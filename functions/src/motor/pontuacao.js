"use strict";

// Pontuação individual (PRD §7.1). Função pura: recebe a versão congelada
// do questionário e as seleções (ids opacos) e devolve pontos, soma, média e
// nível. O servidor chama no envio final; o navegador nunca vê pontos.

const { obter } = require("../conteudo/questionario");

const PONTUACAO_ATUAL = "pont-v1";

// Cortes nos pontos médios entre níveis, aplicados à média SEM arredondar.
// Em ponto flutuante, soma/10 com soma inteira cai exatamente em 1,5 / 2,5 /
// 3,5 quando a razão é exata (são representáveis em binário), então as
// fronteiras 15, 25 e 35 classificam certo sem epsilon.
function nivelDaMedia(m) {
  if (typeof m !== "number" || !Number.isFinite(m)) return null;
  if (m < 1.5) return 1;
  if (m < 2.5) return 2;
  if (m < 3.5) return 3;
  return 4;
}

function ehObjetoSimples(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// selecoes: { Q01: "optId", … } — exatamente as perguntas da versão, cada
// opção pertencente à SUA pergunta. Usa só chaves próprias (Object.keys e
// Map) para que "__proto__" ou "constructor" vindos do cliente não
// atravessem a validação.
function pontuar(questionarioVersao, selecoes) {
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
    respostas[p.codigo] = { opcao, pontos };
    total += pontos;
  }

  const media = total / q.perguntas.length;
  return { ok: true, respostas, total, media, nivel: nivelDaMedia(media) };
}

// Média 1–4 para EXIBIÇÃO com duas casas, sem contradizer o nível: arredonda
// normalmente e, só quando o arredondado cairia em outro nível (2,497 → 2,50
// com nível 2), mostra o corte − 0,01 (2,49). É a mesma regra de G.media em
// caixa/assets/graficos.js e de fmtMedia em caixa/assets/admin.js: o cartão
// de "Próximos passos" mostra lado a lado o número do telão e o texto daqui.
function mediaExibicao(m) {
  if (typeof m !== "number" || !Number.isFinite(m)) return null;
  let r = Math.round(m * 100) / 100;
  const nivel = nivelDaMedia(m);
  if (nivelDaMedia(r) !== nivel) r = [1.5, 2.5, 3.5][nivel - 1] - 0.01;
  return Math.round(r * 100) / 100;
}

module.exports = { PONTUACAO_ATUAL, nivelDaMedia, mediaExibicao, pontuar };
