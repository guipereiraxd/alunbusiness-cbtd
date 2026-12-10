"use strict";

// Biblioteca de boas práticas e insumos do algoritmo de recomendação
// (PRD §9 e §9.1).
//
// Por que versionado no código: a sessão congela a versão atual ao abrir, e
// as recomendações exibidas no telão precisam ser reproduzíveis depois. Para
// mudar um texto, uma dimensão ou um nível-alvo, crie a versão seguinte ao
// lado — nunca altere a lista de uma versão já usada. As ações e os
// indicadores sugeridos por dimensão (ACOES) seguem a mesma regra e são
// versionados junto com o catálogo.
//
// prat-v3 (10/12/2026) só revisa texto, sem mudar dimensão, nível-alvo nem
// salvaguarda: C02 troca "core-business" por "negócio principal", e os
// indicadores percentuais passam a "% de …". A prat-v2 fica como estava,
// para as sessões que já a congelaram.
//
// `dimensao` é a dimensão PRIMÁRIA (Q01–Q10) e `nivelAlvo` diz quando a
// prática entra como passo de evolução; não é a "maturidade exclusiva" dela.
// P01–P38 vêm das seis categorias dos slides enviados (origem "lista38");
// C01–C18 são complementares derivadas dos cinco fundamentos e da proposta
// de mensuração (origem "complementar"); C19–C28 são complementares
// derivadas dos temas do modelo de 2026 (origem "complementar-2026"). O
// texto é o do PRD sem o prefixo de categoria.

function congelar(obj) {
  if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) congelar(v);
  }
  return obj;
}

const PRATICAS_ATUAL = "prat-v3";

const CATEGORIAS = congelar([
  "Empoderamento",
  "Suporte",
  "Engajamento",
  "Conhecimento",
  "Reflexão",
  "Confiança",
  "Complementar",
]);

// Set somente leitura: Object.freeze não impede add/delete num Set, e o
// conjunto é compartilhado por todas as chamadas da instância.
function conjuntoFixo(valores) {
  const s = new Set(valores);
  for (const m of ["add", "delete", "clear"]) {
    Object.defineProperty(s, m, {
      value() {
        throw new TypeError("Conjunto somente leitura.");
      },
    });
  }
  return Object.freeze(s);
}

// P02, P06, P09 e P38 carregam salvaguarda para contexto regulado no próprio
// texto; C19–C24 envolvem IA e recebem também SALVAGUARDA_IA. A marca ajuda
// o painel a sinalizar isso.
const COM_SALVAGUARDA = conjuntoFixo(["P02", "P06", "P09", "P38", "C19", "C20", "C21", "C22", "C23", "C24"]);

const SALVAGUARDA_IA =
  "Não insira dados de clientes, dados pessoais ou informações sigilosas em ferramentas de IA não homologadas pela Caixa.";

// [id, categoria, dimensão, nível-alvo, texto]
const TABELA_V2 = [
  ["P01", "Empoderamento", "Q06", 2, "Líderes acolhem notícias desfavoráveis e alertas."],
  ["P02", "Empoderamento", "Q05", 2, "Incentivar questionamentos e contestação responsável."],
  ["P03", "Empoderamento", "Q01", 2, "Explicitar como e por quem decisões são tomadas."],
  ["P04", "Empoderamento", "Q05", 3, "Dar voz às pessoas na definição de suas tarefas e desafios."],
  ["P05", "Empoderamento", "Q05", 3, "Tratar erros como fonte de aprendizado e melhoria."],
  ["P06", "Empoderamento", "Q06", 4, "Reconhecer experimentação responsável e risco controlado de líderes."],
  ["P07", "Empoderamento", "Q05", 3, "Valorizar quem inicia projetos e soluções."],
  ["P08", "Empoderamento", "Q03", 3, "Estimular propostas de melhoria do trabalho à liderança."],
  ["P09", "Empoderamento", "Q05", 4, "Distribuir autoridade com papéis, limites e controles claros."],
  ["P10", "Suporte", "Q02", 3, "Propor desafios além das habilidades atuais, com apoio."],
  ["P11", "Suporte", "Q06", 2, "Líderes participam do próprio desenvolvimento."],
  ["P12", "Suporte", "Q07", 2, "Manter planos de desenvolvimento de carreira."],
  ["P13", "Suporte", "Q07", 2, "Comunicar valores e cultura nos processos de ingresso, com critérios inclusivos."],
  ["P14", "Suporte", "Q05", 4, "Criar programas de inovação abertos a todos os níveis."],
  ["P15", "Suporte", "Q04", 3, "Reavaliar regularmente ofertas e modelos de aprendizagem."],
  ["P16", "Suporte", "Q07", 3, "Ampliar oportunidades de recrutamento e mobilidade internos conforme regras aplicáveis."],
  ["P17", "Suporte", "Q06", 3, "Executivos acompanham capacidades das equipes e das pessoas."],
  ["P18", "Suporte", "Q01", 4, "Promover vivências e rotações entre T&D e áreas de negócio, quando viáveis."],
  ["P19", "Engajamento", "Q07", 3, "Reconhecer aquisição e aplicação de conhecimentos e habilidades."],
  ["P20", "Engajamento", "Q03", 2, "Proteger tempo e valorizar o aprendizado no trabalho."],
  ["P21", "Engajamento", "Q10", 2, "Verificar se as oportunidades são percebidas como relevantes."],
  ["P22", "Engajamento", "Q05", 3, "Estimular responsabilidade ativa pelo próprio desenvolvimento."],
  ["P23", "Engajamento", "Q05", 2, "Tornar oportunidades e caminhos de acesso claros."],
  ["P24", "Conhecimento", "Q01", 3, "Entrevistar e ouvir clientes regularmente."],
  ["P25", "Conhecimento", "Q08", 2, "Compartilhar histórias e aprendizados institucionais."],
  ["P26", "Conhecimento", "Q04", 3, "Disseminar inovações e soluções pela organização."],
  ["P27", "Conhecimento", "Q08", 3, "Reconhecer ajudar colegas a aprender como parte do trabalho."],
  ["P28", "Conhecimento", "Q08", 2, "Usar colaboração como método de aprendizagem."],
  ["P29", "Conhecimento", "Q08", 3, "Ouvir colaboradores, responder ao feedback com agilidade."],
  ["P30", "Conhecimento", "Q08", 4, "Compartilhar ideias e soluções dos clientes internamente, sem expor dados protegidos."],
  ["P31", "Conhecimento", "Q08", 3, "Incentivar feedback entre pares."],
  ["P32", "Reflexão", "Q05", 3, "Estruturar momentos para aprender com falhas."],
  ["P33", "Reflexão", "Q05", 2, "Reservar tempo para analisar resultados e refletir."],
  ["P34", "Reflexão", "Q05", 3, "Permitir compartilhamento de conhecimento sem retaliação política."],
  ["P35", "Confiança", "Q06", 2, "Alinhar decisões e práticas aos valores institucionais."],
  ["P36", "Confiança", "Q06", 3, "Garantir que valores e crenças sejam compreendidos e comunicáveis."],
  ["P37", "Confiança", "Q05", 2, "Promover segurança psicológica no trabalho."],
  ["P38", "Confiança", "Q06", 3, "Aplicar consequências justas e proporcionais a comportamentos, sem punir relato de boa-fé."],
  ["C01", "Complementar", "Q01", 3, "Pactuar prioridades educacionais e indicadores com áreas de negócio."],
  ["C02", "Complementar", "Q02", 2, "Mapear competências do core-business e lacunas por processo."],
  ["C03", "Complementar", "Q02", 4, "Criar radar de competências emergentes e revisar mapa periodicamente."],
  ["C04", "Complementar", "Q03", 3, "Disponibilizar recursos de apoio no fluxo de trabalho e testar uso."],
  ["C05", "Complementar", "Q03", 4, "Integrar orientação contextual e aprendizado contínuo às rotinas."],
  ["C06", "Complementar", "Q04", 3, "Padronizar componentes reutilizáveis e compartilhar entre escolas."],
  ["C07", "Complementar", "Q04", 4, "Operar ciclos curtos de revisão de portfólio com evidências."],
  ["C08", "Complementar", "Q10", 3, "Definir indicadores de aprendizagem e aplicação antes do programa."],
  ["C09", "Complementar", "Q10", 4, "Estabelecer linha de base, custos, hipóteses de atribuição e critérios de ROI."],
  ["C10", "Complementar", "Q07", 4, "Desenvolver critérios claros de mobilidade por competências e evidências."],
  ["C11", "Complementar", "Q08", 4, "Organizar comunidades de prática e curadoria compartilhada entre escolas."],
  ["C12", "Complementar", "Q05", 4, "Incorporar revisão de incidentes e melhoria contínua com salvaguardas."],
  ["C13", "Complementar", "Q01", 4, "Instituir fórum estratégico de antecipação de capacidades com o negócio."],
  ["C14", "Complementar", "Q10", 2, "Registrar indicadores de participação e uma avaliação de aprendizagem básica."],
  ["C15", "Complementar", "Q04", 2, "Formalizar calendário, donos e inventário de soluções educacionais."],
  ["C16", "Complementar", "Q06", 4, "Reconhecer liderança pelo desenvolvimento das capacidades da equipe."],
  ["C17", "Complementar", "Q07", 4, "Definir planos de desenvolvimento conectados às capacidades futuras."],
  ["C18", "Complementar", "Q10", 4, "Instituir ciclo de revisão de evidências e reinvestimento por programa."],
  ["C19", "Complementar", "Q09", 2, "Publicar diretrizes de uso responsável de IA na aprendizagem, alinhadas às políticas de segurança e dados."],
  ["C20", "Complementar", "Q09", 2, "Capacitar a equipe da escola para criar e revisar conteúdos com apoio de IA."],
  ["C21", "Complementar", "Q09", 3, "Pilotar IA na produção ou atualização de uma solução, com revisão humana e métricas de tempo e qualidade."],
  ["C22", "Complementar", "Q09", 3, "Testar personalização de trilhas ou recomendações com IA em um público definido."],
  ["C23", "Complementar", "Q09", 4, "Oferecer assistente de IA com base de conhecimento curada no fluxo de trabalho, com supervisão humana."],
  ["C24", "Complementar", "Q09", 4, "Usar dados de uso e desempenho para ajustar as soluções continuamente."],
  ["C25", "Complementar", "Q04", 4, "Instituir governança federada: padrões, papéis e controles comuns para que áreas e especialistas publiquem soluções."],
  ["C26", "Complementar", "Q08", 3, "Integrar gestão do conhecimento e educação: especialistas cocriam e atualizam conteúdos em base curada."],
  ["C27", "Complementar", "Q02", 3, "Medir o tempo até a proficiência nas competências críticas."],
  ["C28", "Complementar", "Q07", 4, "Mapear funções novas ou transformadas pela IA e abrir trilhas de desenvolvimento para elas."],
];

// C19 em diante derivam dos temas do modelo de 2026 (PRD §9).
function origemDa(id) {
  if (id.startsWith("P")) return "lista38";
  return Number(id.slice(1)) >= 19 ? "complementar-2026" : "complementar";
}

// prat-v3: a tabela da v2 com os textos revisados (mesma ordem e mesmos ids).
const TEXTOS_REVISADOS_V3 = Object.freeze({
  C02: "Mapear competências do negócio principal e lacunas por processo.",
});
const TABELA_V3 = TABELA_V2.map(([id, categoria, dimensao, nivelAlvo, texto]) => [
  id,
  categoria,
  dimensao,
  nivelAlvo,
  Object.prototype.hasOwnProperty.call(TEXTOS_REVISADOS_V3, id) ? TEXTOS_REVISADOS_V3[id] : texto,
]);

function daTabela(tabela) {
  return tabela.map(([id, categoria, dimensao, nivelAlvo, texto]) => ({
    id,
    categoria,
    texto,
    dimensao,
    nivelAlvo,
    origem: origemDa(id),
    salvaguarda: COM_SALVAGUARDA.has(id),
  }));
}

const PRATICAS = congelar({
  "prat-v2": daTabela(TABELA_V2),
  "prat-v3": daTabela(TABELA_V3),
});

// Ação inicial e indicador sugeridos por dimensão (tabela do PRD §9.1).
// São modelos determinísticos — o PRD proíbe gerar recomendação por IA.
// Esta é a tabela da prat-v2; a da prat-v3 vem logo abaixo.
const ACOES_V2 = congelar({
  Q01: {
    acao: "Pactuar prioridades e responsáveis com área de negócio.",
    indicador: "% prioridades educacionais ligadas a objetivo de negócio",
  },
  Q02: {
    acao: "Mapear competências críticas e medir o tempo até a proficiência.",
    indicador: "tempo até a proficiência nas competências críticas",
  },
  Q03: {
    acao: "Pilotar recurso ou desafio integrado ao trabalho.",
    indicador: "% participantes com evidência de aplicação",
  },
  Q04: {
    acao: "Definir padrões comuns e reutilizar soluções entre escolas e áreas.",
    indicador: "taxa de reutilização e tempo para publicar ou escalar solução",
  },
  Q05: {
    acao: "Tornar oportunidades visíveis e criar rotina de reflexão sem retaliação.",
    indicador: "adesão voluntária e melhorias propostas pelas equipes",
  },
  Q06: {
    acao: "Inserir desenvolvimento em rituais de liderança.",
    indicador: "% líderes com acompanhamento de aplicação",
  },
  Q07: {
    acao: "Conectar trilhas a critérios de carreira.",
    indicador: "% pessoas com plano de desenvolvimento vinculado a competências",
  },
  Q08: {
    acao: "Conectar especialistas e base de conhecimento às soluções da escola.",
    indicador: "conteúdos atualizados por especialistas e soluções reutilizadas",
  },
  Q09: {
    acao: "Publicar diretrizes e pilotar IA em uma solução, com revisão humana.",
    indicador: "% de soluções produzidas ou atualizadas com IA e revisão humana; tempo de produção",
  },
  Q10: {
    acao: "Selecionar piloto de mensuração com linha de base.",
    indicador: "% programas prioritários com indicadores e linha de base",
  },
});

// Variações por dimensão + nível-alvo que o próprio PRD dá como exemplo de
// saída no §9.1 (Q03 alvo 2 e Q10 alvo 3). Quando existe entrada aqui ela
// vence a tabela geral, para que o exemplo documentado e o painel digam o
// mesmo; nas demais combinações vale ACOES.
const ACOES_POR_ALVO_V2 = congelar({
  "Q03:2": {
    acao: "Proteger bloco recorrente de aprendizagem e aplicar um conteúdo em tarefa real.",
    indicador: "% de equipes com tempo protegido e exemplos de aplicação",
  },
  "Q10:3": {
    acao: "Escolher um programa piloto com indicadores de aplicação e de negócio.",
    indicador: "% de programas prioritários com indicadores definidos",
  },
});

// prat-v3: indicadores percentuais com "de" ("% de participantes…"), como os
// que já estavam assim (Q09 e os exemplos por alvo). As ações não mudam.
const INDICADORES_REVISADOS_V3 = Object.freeze({
  Q01: "% de prioridades educacionais ligadas a objetivo de negócio",
  Q03: "% de participantes com evidência de aplicação",
  Q06: "% de líderes com acompanhamento de aplicação",
  Q07: "% de pessoas com plano de desenvolvimento vinculado a competências",
  Q10: "% de programas prioritários com indicadores e linha de base",
});
const ACOES_V3 = congelar(
  Object.fromEntries(
    Object.entries(ACOES_V2).map(([q, a]) => [
      q,
      Object.prototype.hasOwnProperty.call(INDICADORES_REVISADOS_V3, q) ? { acao: a.acao, indicador: INDICADORES_REVISADOS_V3[q] } : { ...a },
    ])
  )
);

// Ações e indicadores por versão do catálogo. `geral` vale por dimensão;
// `porAlvo` (dimensão:nível-alvo) vence quando existe.
const ACOES_POR_VERSAO = congelar({
  "prat-v2": { geral: ACOES_V2, porAlvo: ACOES_POR_ALVO_V2 },
  "prat-v3": { geral: ACOES_V3, porAlvo: ACOES_POR_ALVO_V2 },
});

// Atalhos da versão atual (sessões novas).
const ACOES = ACOES_POR_VERSAO[PRATICAS_ATUAL].geral;
const ACOES_POR_ALVO = ACOES_POR_VERSAO[PRATICAS_ATUAL].porAlvo;

// Horizonte sugerido por nível-alvo, em dias (sugestão, não SLA).
const HORIZONTE = congelar({ 2: 30, 3: 60, 4: 90 });

const SALVAGUARDA =
  "Respeite a governança, as políticas de segurança, a confidencialidade, as atribuições e os limites regulatórios da Caixa.";

function obterPraticas(versaoId) {
  return Object.prototype.hasOwnProperty.call(PRATICAS, versaoId) ? PRATICAS[versaoId] : null;
}

function obterAcoes(versaoId) {
  return Object.prototype.hasOwnProperty.call(ACOES_POR_VERSAO, versaoId) ? ACOES_POR_VERSAO[versaoId] : null;
}

module.exports = {
  PRATICAS_ATUAL,
  PRATICAS,
  ACOES,
  ACOES_POR_ALVO,
  ACOES_POR_VERSAO,
  HORIZONTE,
  SALVAGUARDA,
  SALVAGUARDA_IA,
  COM_SALVAGUARDA,
  CATEGORIAS,
  obterPraticas,
  obterAcoes,
};
