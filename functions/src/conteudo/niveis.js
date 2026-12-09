"use strict";

// Os quatro níveis de maturidade (PRD §3.1), adaptados do Corporate Learning
// Maturity Model da Josh Bersin Company (2026). Nomes e focos são a
// nomenclatura consolidada pelo responsável pelo projeto em 09/12/2026; o
// campo `original` guarda o nome do nível correspondente no modelo da Bersin,
// para rastrear a fonte. As características são sínteses adaptadas às
// escolas temáticas, não a reprodução de um instrumento validado pelo autor —
// por isso o painel cita a fonte como "adaptado" e mostra a nota
// metodológica junto.
//
// NOMENCLATURA_ANTERIOR existe só para rotular a ORIGEM dos benchmarks e da
// calculadora de ROI, que foram construídos com os nomes de 2025. Ela nunca
// é nome de nível na interface: trocar o rótulo dessas fontes em silêncio
// sugeriria uma equivalência entre modelos que não foi comprovada.

function congelar(obj) {
  if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) congelar(v);
  }
  return obj;
}

const NIVEIS = congelar([
  {
    nivel: 1,
    nome: "Treinamento Transacional",
    original: "Static Training",
    foco: "Responder às demandas imediatas de capacitação",
    caracteristica:
      "Treinamentos formais, obrigatórios e reativos. Foco na transmissão de conteúdo e no cumprimento de requisitos.",
  },
  {
    nivel: 2,
    nome: "Aprendizagem em Escala",
    original: "Scaled Learning",
    foco: "Democratizar o acesso e ampliar o alcance da aprendizagem",
    caracteristica:
      "Ampliação da oferta de conteúdos, plataformas, vídeos e recursos educacionais. O colaborador assume maior responsabilidade pela aprendizagem.",
  },
  {
    nivel: 3,
    nome: "Desenvolvimento Integrado",
    original: "Integrated Development",
    foco: "Conectar competências, aprendizagem, carreira e estratégia de negócio",
    caracteristica:
      "Programas estruturados em torno de competências, funções, necessidades do negócio e jornadas de carreira.",
  },
  {
    nivel: 4,
    nome: "Aprendizado Ágil",
    original: "Dynamic Enablement",
    foco: "Antecipar necessidades e desenvolver continuamente as capacidades necessárias à evolução do negócio",
    caracteristica:
      "Convergência entre conhecimento, trabalho e aprendizagem, potencializada por IA e recursos adaptáveis às necessidades do momento.",
  },
]);

const FONTE_MODELO = "Adaptado do Corporate Learning Maturity Model — The Josh Bersin Company, 2026";

const NOMENCLATURA_ANTERIOR = congelar({
  1: "Transacional & Essencial",
  2: "Estabelecida & Florescendo",
  3: "Compreensiva & Escalando",
  4: "Ágil & Indispensável",
});

// A ressalva e a fonte andam sempre com os multiplicadores: são associações
// observadas na pesquisa, e o material aberto não informa a base de
// comparação.
const EVIDENCIAS_NIVEL4 = congelar({
  titulo: "Resultados das organizações no nível 4",
  itens: [
    { mult: "10×", texto: "mais chances de liderar em inovação" },
    { mult: "6×", texto: "mais chances de atingir ou superar metas financeiras" },
    { mult: "16×", texto: "mais chances de se adaptar bem às mudanças" },
  ],
  contexto: "Só 5% das organizações pesquisadas chegaram ao nível 4.",
  ressalva: "São associações identificadas na pesquisa, e não garantias de retorno financeiro nem relação causal.",
  fonte:
    "The Josh Bersin Company, The Definitive Guide to Corporate Learning (2026) — estudo com mais de 800 organizações em 60 países",
});

const PARADIGMA =
  "A maturidade da educação corporativa deixa de ser definida apenas pela capacidade de fazer as pessoas aprenderem e passa a ser definida pela capacidade de habilitar as pessoas a performarem melhor, no momento em que precisam.";

// Cinco fundamentos dos ecossistemas maduros, conforme material fornecido.
const FUNDAMENTOS = congelar([
  "Domínio das competências do core-business",
  "Conexão com áreas de negócio e realidade das pessoas",
  "Aprendizagem no fluxo de trabalho com direcionamento",
  "Incentivos e carreira alinhados",
  "Liderança comprometida",
]);

function nomeDoNivel(nivel) {
  const n = NIVEIS.find((x) => x.nivel === nivel);
  return n ? n.nome : null;
}

module.exports = {
  NIVEIS,
  FONTE_MODELO,
  NOMENCLATURA_ANTERIOR,
  EVIDENCIAS_NIVEL4,
  PARADIGMA,
  FUNDAMENTOS,
  nomeDoNivel,
};
