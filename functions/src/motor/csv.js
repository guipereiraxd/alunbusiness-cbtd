"use strict";

// Exportação CSV agregada (PRD RF-07, DESIGN §5.7).
//
// Parte SEMPRE da VISAO (montarVisao): assim o CSV reproduz o painel
// (mesma visão, inclusive o modo anônimo, só com códigos). Só agregados por
// escola e da Caixa, sem nome nem e-mail de quem respondeu. Não dizemos
// "sem dados pessoais": sem número mínimo desde 09/12/2026 (protecao.js),
// numa escola com uma só resposta a linha da escola traz as percepções
// dessa pessoa, e com o nome da escola (nominal, ou o mapa de códigos do
// admin) isso é dado de pessoa identificável. O cabeçalho do arquivo diz
// isso com as mesmas palavras do aviso de privacidade.
//
// Formato pensado para o Excel em pt-BR: separador ";", vírgula decimal,
// quebra "\r\n" e BOM UTF-8 (sem BOM o Excel abre acentos quebrados).

const { nomeDoNivel, FONTE_MODELO } = require("../conteudo/niveis");
const { mediaExibicao, obterRegra, regraDaSessao, escalaDaRegra } = require("./pontuacao");
const { QUESTIONARIO_ATUAL, QUESTIONARIO_LEGADO } = require("../conteudo/questionario");
const { PRATICAS_ATUAL, SALVAGUARDA_IA } = require("../conteudo/praticas");

const SEP = ";";
const EOL = "\r\n";
const BOM = "﻿";

// A chave "elegivel" é o valor de contrato da VISAO (escola com respostas).
const STATUS_ESCOLA = {
  elegivel: "Com respostas",
  sem_respostas: "Sem respostas",
};

// Mesmos rótulos do admin (select de verificação dos benchmarks).
const VERIFICACAO = {
  verificado: "Verificado",
  nao_verificado: "Não verificado",
};

// Proteção contra injeção de fórmula: planilhas executam células que
// começam com = + - @ (e tab/CR, que alguns leitores descartam antes de
// avaliar). Prefixar com apóstrofo faz a célula ser lida como texto.
// Números NÃO passam por isso: são gerados por nós e o apóstrofo quebraria
// valores negativos legítimos.
const INICIO_PERIGOSO = /^[=+\-@\t\r]/;

function celula(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return "";
    return String(v).replace(".", ",");
  }
  if (typeof v === "boolean") return v ? "sim" : "não";
  let s = String(v);
  if (INICIO_PERIGOSO.test(s)) s = "'" + s;
  if (/[";\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function linha(valores) {
  return valores.map(celula).join(SEP);
}

// Regra de pontuação que montou a visão: o id em visao.escala é o da regra
// de fato aplicada. Uma visão sem escala (montada por código anterior) cai
// na regra das versões que ela traz.
function regraDaVisao(visao) {
  return obterRegra(visao.escala && visao.escala.pontuacao) || regraDaSessao({ id: visao.sessao.id, status: visao.sessao.status, versoes: visao.versoes });
}

function rotuloNivel(n) {
  const nome = Number.isInteger(n) ? nomeDoNivel(n) : null;
  return nome ? `${n} — ${nome}` : null;
}

function exportarAgregado(visao, sessao) {
  if (!visao || !visao.sessao) throw new TypeError("visao é obrigatória");
  const s = visao.sessao;
  const p = visao.pulso || {};
  const colunas = (visao.dimensoes && visao.dimensoes.colunas) || [];
  const codigos = colunas.map((c) => c.codigo);
  const v = visao.versoes || {};
  const regra = regraDaVisao(visao);
  // Médias 1–4 arredondadas para exibição sem virar string (celula cuida da
  // vírgula), com a mesma regra do telão e do admin e pelos cortes da
  // sessão: nunca "2,50" com nível 2 (pont-v1) nem "2,75" com nível 2
  // (pont-v2).
  const decMedia = (m) => mediaExibicao(m, regra);
  const L = [];

  L.push(["Diagnóstico de maturidade em educação corporativa — exportação agregada"]);
  L.push(["Somente dados agregados por escola e da Caixa, sem nome nem e-mail de quem respondeu; em escolas com poucas respostas, os números podem refletir as percepções de uma única pessoa."]);
  L.push([]);
  L.push(["Metadados"]);
  L.push(["Sessão", s.titulo]);
  L.push(["Identificador da sessão", s.id]);
  if (sessao && sessao.slug) L.push(["Slug", sessao.slug]);
  L.push(["Data", s.data]);
  L.push(["Status", s.status]);
  L.push(["Demonstração", s.demo]);
  L.push(["Modo", s.modo === "nominal" ? "Nominal" : "Anônimo (somente códigos)"]);
  // Regra fixa do motor (protecao.js); o número vem da visão, como no painel.
  L.push(["Selo de amostra limitada", `escolas com menos de ${s.amostraLimitadaAbaixoDe} respostas (só alerta, nada é omitido)`]);
  L.push(["Gerado em (UTC)", visao.atualizadoEm]);
  L.push(["Revisão do agregado", visao.revisao]);
  L.push([]);
  L.push(["Versões"]);
  // Sessão em rascunho ainda não congelou versões; a visão usou as atuais.
  // Fora do rascunho, a falta do id é sessão anterior ao registro de
  // versões: o rótulo não acompanha a troca da versão atual.
  L.push(["Questionário", v.questionario || (s.status === "rascunho" ? QUESTIONARIO_ATUAL : QUESTIONARIO_LEGADO)]);
  L.push(["Pontuação", v.pontuacao]);
  // Só em regra com pesos (pont-v2): duas linhas dizem os pesos e os cortes,
  // para quem refizer a conta na planilha. O arquivo de uma sessão pont-v1
  // sai idêntico ao de sempre.
  if (regra.comPesos) {
    const escala = escalaDaRegra(regra, codigos);
    L.push(["Pesos na média geral", `${escala.pesosTexto} (média com pesos; soma dos pesos: ${escala.somaPesos})`]);
    L.push(["Cortes dos níveis", escala.cortesTexto.split(" · ").map((c, i) => `nível ${i + 2} a partir de ${c}`).join("; ")]);
  }
  L.push(["Práticas", v.praticas || PRATICAS_ATUAL]);
  L.push(["Recomendação", v.recomendacao]);
  L.push(["Benchmark Brasil", v.benchmarks && v.benchmarks.br]);
  L.push(["Benchmark EUA", v.benchmarks && v.benchmarks.eua]);
  L.push(["Modelo ROI", v.roi]);
  L.push(["Modelo de maturidade", (visao.modeloMaturidade && visao.modeloMaturidade.fonte) || FONTE_MODELO]);
  if (visao.benchmark && visao.benchmark.notaModelo) L.push(["Nota de modelo dos benchmarks", visao.benchmark.notaModelo]);
  L.push([]);

  L.push(["Caixa (todas as escolas com respostas)"]);
  L.push([p.rotuloRespostas || "respostas válidas", p.respostas]);
  if (p.mensagem) L.push(["Situação", p.mensagem]);
  L.push(["Escolas configuradas", p.escolasConfiguradas]);
  L.push(["Escolas com respostas", p.escolasComRespostas]);
  L.push(["Média 1–4 (ponderada por respondentes)", decMedia(p.media)]);
  L.push(["Nível", rotuloNivel(p.nivel)]);
  if (p.mediaIgualitaria) L.push([p.mediaIgualitaria.rotulo, decMedia(p.mediaIgualitaria.valor)]);
  const serieCaixa = ((visao.benchmark && visao.benchmark.series) || []).find((x) => x.id === "caixa") || {};
  L.push(["Distribuição", "N1", "N2", "N3", "N4"]);
  L.push(["Contagens"].concat(serieCaixa.contagens || [null, null, null, null]));
  L.push(["Percentuais (maiores restos)"].concat(serieCaixa.percentuais || [null, null, null, null]));
  L.push(["Médias por dimensão"].concat(codigos));
  const dimCaixa = visao.dimensoes && visao.dimensoes.caixa;
  L.push(["Caixa"].concat(codigos.map((c) => (dimCaixa ? decMedia(dimCaixa[c]) : null))));
  L.push([]);

  L.push(["Benchmark (percentuais por nível)"]);
  L.push(["Série", "N1 %", "N2 %", "N3 %", "N4 %", "N1+N2", "N3+N4", "n", "Verificação", "Nota", "Modelo de origem"]);
  for (const serie of (visao.benchmark && visao.benchmark.series) || []) {
    const pc = serie.percentuais || [null, null, null, null];
    L.push([
      serie.rotulo,
      ...pc,
      serie.percentuais ? pc[0] + pc[1] : null,
      serie.percentuais ? pc[2] + pc[3] : null,
      serie.n,
      serie.verificacao ? VERIFICACAO[serie.verificacao] || serie.verificacao : null,
      serie.nota || null,
      serie.modeloOrigem || null,
    ]);
  }
  for (const nota of (visao.benchmark && visao.benchmark.notas) || []) L.push(["Nota", nota]);
  L.push([]);

  const recPorEscola = (visao.recomendacoes && visao.recomendacoes.porEscola) || {};
  L.push(["Escolas"]);
  L.push(
    [
      s.modo === "nominal" ? "Escola" : "Escola (código)",
      "Chave",
      "Status",
      "n",
      "Média",
      "Nível",
      "Amostra limitada",
      "N1 n",
      "N2 n",
      "N3 n",
      "N4 n",
      "N1 %",
      "N2 %",
      "N3 %",
      "N4 %",
    ]
      .concat(codigos)
      .concat(["Dimensões fortes", "Dimensões frágeis", "Práticas recomendadas"])
  );
  for (const e of visao.escolas || []) {
    const d = e.distribuicao;
    const rec = Object.prototype.hasOwnProperty.call(recPorEscola, e.chave) ? recPorEscola[e.chave] : null;
    L.push(
      [
        e.rotulo,
        e.chave,
        STATUS_ESCOLA[e.status] || e.status,
        e.n,
        decMedia(e.media),
        rotuloNivel(e.nivel),
        e.status === "elegivel" ? e.amostraLimitada : null,
        ...(d ? d.contagens : [null, null, null, null]),
        ...(d && d.percentuais ? d.percentuais : [null, null, null, null]),
      ]
        .concat(codigos.map((c) => (e.dimensoes ? decMedia(e.dimensoes[c]) : null)))
        .concat([
          e.destaques ? e.destaques.fortes.join(", ") : null,
          e.destaques ? e.destaques.frageis.join(", ") : null,
          rec ? rec.prioridades.flatMap((pr) => pr.praticas.map((x) => x.id)).join(", ") : null,
        ])
    );
  }
  L.push([]);

  L.push(["Recomendações (hipóteses a validar)"]);
  L.push(["Escopo", "Dimensão", "Média", "n", "Nível da dimensão", "Alvo", "Consolidação", "Práticas", "Ação inicial", "Indicador", "Horizonte (dias)"]);
  const escopos = [];
  if (visao.recomendacoes && visao.recomendacoes.caixa) escopos.push(["Caixa", visao.recomendacoes.caixa]);
  for (const e of visao.escolas || []) {
    if (Object.prototype.hasOwnProperty.call(recPorEscola, e.chave)) escopos.push([e.rotulo, recPorEscola[e.chave]]);
  }
  for (const [escopo, rec] of escopos) {
    for (const pr of rec.prioridades) {
      L.push([
        escopo,
        `${pr.dimensao} — ${pr.titulo}`,
        decMedia(pr.media),
        rec.n,
        pr.nivelDimensao,
        pr.alvo,
        pr.consolidacao,
        pr.praticas.map((x) => x.id).join(", "),
        pr.acao,
        pr.indicador,
        pr.horizonteDias,
      ]);
    }
  }
  if (escopos.length) L.push(["Salvaguarda", escopos[0][1].salvaguarda]);
  const temIA = escopos.some(([, rec]) => rec.prioridades.some((pr) => (pr.salvaguardas || []).includes(SALVAGUARDA_IA)));
  if (temIA) L.push(["Salvaguarda (IA)", SALVAGUARDA_IA]);
  L.push([]);

  L.push(["Potencial de valor (ROI)"]);
  const modelo = (visao.roi && visao.roi.modelo) || {};
  L.push(["Modelo", modelo.rotulo, modelo.status, modelo.fonte]);
  L.push(["Aviso", modelo.aviso]);
  if (modelo.numerico) {
    L.push(["Unidade", modelo.unidade]);
    if (modelo.modeloOrigem) L.push(["Modelo de origem", modelo.modeloOrigem]);
    for (const premissa of modelo.premissas || []) L.push(["Premissa", premissa]);
    L.push(["Nível", "Nível da calculadora (nomenclatura anterior)", "Mínimo", "Máximo", "Central", "ROI% mínimo", "ROI% máximo"]);
    for (const e of (visao.roi && visao.roi.estagios) || []) {
      const f = e.faixa || {};
      L.push([rotuloNivel(e.nivel), f.rotuloCalculadora, f.min, f.max, f.central, f.roiPctMin, f.roiPctMax]);
    }
    if ((modelo.referencias || []).length) {
      L.push(["Referências de valor", "Contexto", "Retorno por R$ 1", "Fonte"]);
      for (const r of modelo.referencias) L.push([r.programa, r.contexto, r.retorno, r.fonte]);
    }
  }
  L.push([]);

  L.push(["Notas metodológicas"]);
  for (const nota of (visao.notas && visao.notas.metodologia) || []) L.push([nota]);
  if (visao.notas && visao.notas.interpretacao) L.push(["Interpretação", visao.notas.interpretacao]);

  return BOM + L.map(linha).join(EOL) + EOL;
}

// Nome de arquivo sem PII e só com caracteres seguros.
function nomeArquivoCsv(sessao, agora) {
  const base = String((sessao && (sessao.slug || sessao.id)) || "sessao")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "sessao";
  const d = agora instanceof Date && !Number.isNaN(agora.getTime()) ? agora : new Date();
  return `caixa-agregado-${base}-${d.toISOString().slice(0, 10)}.csv`;
}

module.exports = { celula, exportarAgregado, nomeArquivoCsv };
