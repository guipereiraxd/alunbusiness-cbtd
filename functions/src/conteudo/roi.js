"use strict";

// Potencial de valor / ROI por nível (PRD §8).
//
// A MATRIZ é qualitativa e vale sempre: descreve a natureza do valor que
// cada nível costuma gerar e demonstrar, sem relação causal entre
// maturidade e ROI. Números só aparecem quando um modelo versionado chega a
// status "publicado" com unidade e valores em todos os níveis
// (roiNumericoDisponivel). Até lá o painel mostra o AVISO e nunca renderiza
// 0%, demonstração ou placeholder como se fosse resultado real.
//
// A calculadora de ROI foi construída com a nomenclatura de níveis de 2025;
// por isso `faixa` e `rotuloCalculadora` usam NOMENCLATURA_ANTERIOR, como
// rótulo de origem. A correspondência com o diagnóstico é pelo número do
// nível: as réguas são diferentes (ver premissas da semente).

const { NOMENCLATURA_ANTERIOR } = require("./niveis");

function congelar(obj) {
  if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) congelar(v);
  }
  return obj;
}

// Linhas do PRD §8.1.
const MATRIZ = congelar([
  {
    nivel: 1,
    faixa: NOMENCLATURA_ANTERIOR[1],
    potencial: "Eficiência operacional e atendimento a requisitos",
    evidencias: "Custos, horas, alcance, redução de retrabalho em capacitação",
  },
  {
    nivel: 2,
    faixa: NOMENCLATURA_ANTERIOR[2],
    potencial: "Desenvolvimento de competências e produtividade individual",
    evidencias: "Aprendizagem, proficiência, tempo até autonomia, aplicação",
  },
  {
    nivel: 3,
    faixa: NOMENCLATURA_ANTERIOR[3],
    potencial: "Escala e desempenho de processos do negócio",
    evidencias: "Aplicação, indicadores operacionais, custo por resultado, linha de base",
  },
  {
    nivel: 4,
    faixa: NOMENCLATURA_ANTERIOR[4],
    potencial: "Capacidade adaptativa, inovação e performance",
    evidencias:
      "Resultados estratégicos, benefícios atribuíveis, custos completos e análise de cenários",
  },
]);

// Modelo de partida: todos os números nulos de propósito (PRD §8.2).
const SEMENTE_ROI = congelar({
  id: "roi-v1",
  versao: 1,
  rotulo: "Natureza do valor por nível",
  status: "rascunho",
  fonte: "Alun Business — correspondência qualitativa entre maturidade e natureza do valor",
  responsavel: null,
  aprovadoEm: null,
  niveis: MATRIZ.map((m) => ({
    nivel: m.nivel,
    rotuloCalculadora: m.faixa,
    unidade: null,
    min: null,
    max: null,
    central: null,
    periodo: null,
    premissas: null,
  })),
});

const UNIDADE_CALCULADORA = "R$ por R$ 1 investido (benefício ÷ custo)";

const PREMISSAS_CALCULADORA = [
  "Faixa de referência do nível, não ROI obtido pela Caixa; não é causal e não se soma entre escolas.",
  "Correspondência por número do nível: a calculadora usa 13 critérios ponderados (score 0–100 em quartis) e o diagnóstico usa a média 1–4 de 10 perguntas — réguas diferentes.",
  "Retorno bruto por R$ 1 (benefício ÷ custo); ROI% = (razão − 1) × 100.",
];

// [nível, min, max, ROI% mín., ROI% máx.] — razão benefício ÷ custo.
const FAIXAS_CALCULADORA = [
  [1, 0.8, 1.2, -20, 20],
  [2, 1.2, 2.0, 20, 100],
  [3, 2.0, 4.0, 100, 300],
  [4, 4.0, 8.0, 300, 700],
];

// Validada, mas NÃO publicada: só o admin publica, registrando responsável
// e data. As premissas também vão em cada nível, como texto, porque é o
// formato que os modelos cadastrados no admin usam por nível.
const SEMENTE_CALCULADORA = congelar({
  id: "roi-calculadora-v1",
  versao: 1,
  rotulo: "Calculadora de ROI em T&D — Alun Business",
  status: "validado",
  fonte: "Calculadora de ROI em T&D — Alun Business (Guilherme Pereira), 2026",
  modeloOrigem: "Níveis da calculadora com a nomenclatura anterior; correspondência por número do nível",
  unidade: UNIDADE_CALCULADORA,
  niveis: FAIXAS_CALCULADORA.map(([nivel, min, max, roiPctMin, roiPctMax]) => ({
    nivel,
    rotuloCalculadora: NOMENCLATURA_ANTERIOR[nivel],
    unidade: UNIDADE_CALCULADORA,
    min,
    max,
    central: null,
    roiPctMin,
    roiPctMax,
    periodo: null,
    premissas: PREMISSAS_CALCULADORA.join(" "),
  })),
  premissas: PREMISSAS_CALCULADORA,
  referencias: [
    { programa: "Apoio educacional", contexto: "Cigna (EUA), 2012–2014", retorno: "2,29", fonte: "Lumina Foundation" },
    { programa: "Apoio educacional", contexto: "Discover Financial (EUA), 2010–2013", retorno: "2,44", fonte: "Lumina Foundation" },
    { programa: "Apprenticeship", contexto: "68 empregadores (EUA)", retorno: "1,44 (mediana)", fonte: "U.S. Department of Labor" },
    { programa: "Apprenticeship", contexto: "18 empregadores (Kansas)", retorno: "3,49 bruto / 2,49 líquido", fonte: "Kansas Dept. of Commerce" },
    { programa: "Projetos e análise de negócios", contexto: "30.000 alunos (ESI)", retorno: "2,91", fonte: "ATD" },
    { programa: "Coaching de liderança", contexto: "752 líderes (EUA/CA/UK), 2023", retorno: "3 a 11 (média 7), autodeclarado", fonte: "bettermanager.co" },
    { programa: "Soft skills na produção", contexto: "RCT em 5 fábricas (Índia)", retorno: "≈3,58 bruto / 2,58 líquido", fonte: "NBER" },
    { programa: "E-learning técnico", contexto: "Motorola (cit. IBM)", retorno: "≈30 (dado antigo)", fonte: "IBM" },
  ],
  responsavel: null,
  aprovadoEm: null,
});

const SEMENTES_ROI = congelar([SEMENTE_ROI, SEMENTE_CALCULADORA]);

const AVISO = "Potencial qualitativo — estimativa financeira ainda não publicada";

// N4 não tem "N5": o próximo passo é consolidar.
const PROXIMO_N4 = "Consolidar e renovar capacidades";

function numeroValido(v) {
  return typeof v === "number" && Number.isFinite(v);
}

// Só libera números se o modelo foi PUBLICADO (validado não basta: o PRD
// exige aprovação antes de exibir) e se CADA nível de 1 a 4 tem unidade e
// ao menos o valor central ou o par mínimo/máximo. Um nível faltando
// bloqueia tudo, para o painel nunca mostrar uma escada com degrau vazio
// que pareça "zero".
function roiNumericoDisponivel(modelo) {
  if (!modelo || modelo.status !== "publicado" || !Array.isArray(modelo.niveis)) return false;
  for (const nivel of [1, 2, 3, 4]) {
    const linha = modelo.niveis.find((x) => x && x.nivel === nivel);
    if (!linha) return false;
    if (typeof linha.unidade !== "string" || linha.unidade.trim() === "") return false;
    const temCentral = numeroValido(linha.central);
    const temFaixa = numeroValido(linha.min) && numeroValido(linha.max) && linha.min <= linha.max;
    if (!temCentral && !temFaixa) return false;
  }
  return true;
}

module.exports = {
  MATRIZ,
  SEMENTE_ROI,
  SEMENTE_CALCULADORA,
  SEMENTES_ROI,
  AVISO,
  PROXIMO_N4,
  roiNumericoDisponivel,
};
