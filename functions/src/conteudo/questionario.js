"use strict";

// Questionário do diagnóstico de maturidade em educação corporativa (PRD §6).
//
// Por que mora no código e não no banco: o instrumento só muda por release
// (o git é o histórico) e cada sessão congela o id da versão ao abrir. Mudar
// um texto, um ponto ou a instrução exige uma versão nova (como o
// "q-caixa-v3" abaixo), nunca editar uma publicada, para que as respostas
// antigas continuem interpretáveis sem recálculo silencioso. Uma sessão
// aberta segue servindo a versão que congelou, mesmo que não seja a atual.
//
// Por que os ids das opções são opacos: a ordem exibida é embaralhada por
// pergunta e por tentativa, e o navegador recebe só id + texto. Se o id
// carregasse o nível ("q1n3"), a escala de pontuação ficaria visível na
// resposta da API. Os ids abaixo foram sorteados uma vez e fixados aqui;
// a posição na lista deste arquivo segue N1→N4 só para facilitar a revisão
// humana, e paraPublico() devolve as opções em outra ordem (por id).

// Versão que as sessões NOVAS congelam ao abrir.
const QUESTIONARIO_ATUAL = "q-caixa-v3";

// Versão de uma sessão FORA do rascunho que não tenha o id gravado: a única
// que existia antes de a abertura congelar versões diferentes. Só rótulo de
// exportação usa (csv.js); a abertura sempre grava o id, então nenhuma
// sessão conhecida depende disto.
const QUESTIONARIO_LEGADO = "q-caixa-v2";

// A instrução mostrada acima das perguntas mora DENTRO de cada versão
// (campo `instrucao`): mudar a instrução muda o que a pessoa lê antes de
// responder, então é mudança de instrumento. O servidor entrega a da versão
// congelada na sessão (publico.js). O texto do cadastro vale para todas.
const TEXTO_CADASTRO =
  "Responda considerando a realidade atual da escola temática à qual você pertence. Não há respostas certas ou erradas. Os resultados serão apresentados de forma consolidada.";

// Congela em profundidade: o conteúdo é compartilhado por todas as chamadas
// da instância e um módulo que o alterasse por engano contaminaria as demais.
function congelar(obj) {
  if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) congelar(v);
  }
  return obj;
}

const V2 = {
  id: "q-caixa-v2",
  instrucao:
    "Considere as práticas que efetivamente acontecem hoje na sua escola temática, e não apenas as que estão previstas. Escolha a alternativa que melhor representa a realidade predominante.",
  perguntas: [
    {
      codigo: "Q01",
      titulo: "Papel estratégico e performance",
      enunciado: "Qual é o papel da sua escola na definição das prioridades de desenvolvimento?",
      opcoes: [
        { id: "h5upd", pontos: 1, texto: "Atendemos principalmente a pedidos de treinamento, obrigações e necessidades imediatas." },
        { id: "7nsd8", pontos: 2, texto: "Planejamos um portfólio de programas a partir de levantamentos de necessidades, com integração limitada às prioridades das áreas de negócio." },
        { id: "um5xu", pontos: 3, texto: "Construímos as prioridades com as áreas de negócio, ligadas a competências, objetivos e indicadores das operações." },
        { id: "061ge", pontos: 4, texto: "Atuamos como parceiros de performance: participamos das decisões e do redesenho do trabalho, antecipamos necessidades e ajustamos as prioridades continuamente." },
      ],
    },
    {
      codigo: "Q02",
      titulo: "Competências críticas e velocidade",
      enunciado: "Como a sua escola identifica e desenvolve as competências de que o negócio precisa?",
      opcoes: [
        { id: "hqga6", pontos: 1, texto: "Identificamos necessidades principalmente quando surgem problemas, solicitações ou exigências de capacitação." },
        { id: "sbqiv", pontos: 2, texto: "Mapeamos competências e lacunas periodicamente, com foco nas necessidades atuais e no calendário de programas." },
        { id: "omhmo", pontos: 3, texto: "Mantemos um mapa de competências críticas conectado aos processos e às áreas de negócio, com evidências de lacunas e de evolução." },
        { id: "9plde", pontos: 4, texto: "Detectamos cedo competências emergentes e respondemos em semanas, acompanhando o tempo até a proficiência e ajustando prioridades com evidências." },
      ],
    },
    {
      codigo: "Q03",
      titulo: "Aprendizagem no fluxo de trabalho",
      enunciado: "Como o aprendizado se conecta ao trabalho real das pessoas atendidas pela sua escola?",
      opcoes: [
        { id: "ppntb", pontos: 1, texto: "A maior parte do aprendizado ocorre em treinamentos separados das atividades do dia a dia." },
        { id: "3m4g0", pontos: 2, texto: "Incentivamos a aplicação dos conteúdos no trabalho, mas ela depende principalmente da iniciativa de cada pessoa ou gestor." },
        { id: "yimyx", pontos: 3, texto: "Projetamos experiências com desafios reais, apoio à aplicação e recursos acessíveis durante a execução do trabalho." },
        { id: "u9z3u", pontos: 4, texto: "Aprender faz parte da rotina: as pessoas encontram orientação no momento da necessidade, experimentam melhorias e retroalimentam processos e conteúdos continuamente." },
      ],
    },
    {
      codigo: "Q04",
      titulo: "Governança e escala do ecossistema",
      enunciado: "Como a sua escola organiza, amplia e aprimora as soluções de aprendizagem?",
      opcoes: [
        { id: "kdzkh", pontos: 1, texto: "Criamos ou contratamos soluções para necessidades específicas, com pouca reutilização ou padronização." },
        { id: "kktbg", pontos: 2, texto: "Ampliamos o acesso com catálogo, plataformas e conteúdos reutilizáveis, geridos de forma centralizada pela escola." },
        { id: "72pgw", pontos: 3, texto: "Combinamos padrões comuns com adaptação local: replicamos soluções entre públicos e áreas e revisamos sua efetividade com dados." },
        { id: "qlr96", pontos: 4, texto: "Operamos uma governança federada: escolas, áreas de negócio e especialistas criam e publicam soluções rapidamente, com padrões, papéis e controles comuns." },
      ],
    },
    {
      codigo: "Q05",
      titulo: "Protagonismo e cultura de aprendizagem",
      enunciado: "Como é a cultura de aprendizagem entre as pessoas atendidas pela sua escola?",
      opcoes: [
        { id: "axveh", pontos: 1, texto: "Em geral, as pessoas participam quando convocadas ou para cumprir requisitos, e predomina a preocupação em evitar falhas." },
        { id: "f7365", pontos: 2, texto: "Existem oportunidades de escolha e abertura para novas ideias, mas o engajamento depende de campanhas e da liderança de cada área." },
        { id: "aau7u", pontos: 3, texto: "As pessoas assumem o próprio desenvolvimento, com tempo e apoio para aplicar o que aprendem e momentos estruturados para refletir sobre resultados e erros." },
        { id: "chytz", pontos: 4, texto: "As pessoas propõem soluções, experimentam com limites claros e compartilham aprendizados, inclusive erros e riscos, em ambiente de confiança." },
      ],
    },
    {
      codigo: "Q06",
      titulo: "Liderança comprometida",
      enunciado: "Como as lideranças participam da agenda de aprendizagem da sua escola?",
      opcoes: [
        { id: "ieq3m", pontos: 1, texto: "A participação ocorre principalmente na aprovação de treinamentos ou liberação de pessoas quando necessário." },
        { id: "mjfpv", pontos: 2, texto: "Algumas lideranças apoiam programas e acompanham a participação, mas a responsabilidade permanece concentrada em T&D." },
        { id: "mzadt", pontos: 3, texto: "As lideranças ajudam a definir prioridades, participam do desenvolvimento, dão feedback e acompanham a aplicação no trabalho." },
        { id: "fey47", pontos: 4, texto: "A liderança incorpora aprendizagem às decisões de negócio, protege espaço para desenvolvimento e experimentação responsável e responde pela evolução das capacidades das equipes." },
      ],
    },
    {
      codigo: "Q07",
      titulo: "Carreira, reconhecimento e mobilidade",
      enunciado: "Como a aprendizagem se conecta à carreira e ao reconhecimento das pessoas atendidas pela sua escola?",
      opcoes: [
        { id: "suc24", pontos: 1, texto: "Treinamentos e decisões de carreira funcionam, em geral, de forma independente." },
        { id: "s99yw", pontos: 2, texto: "Existem planos de desenvolvimento e trilhas relacionados à carreira, mas a conexão com oportunidades e reconhecimento é irregular." },
        { id: "pvkrz", pontos: 3, texto: "Competências desenvolvidas orientam planos de carreira, oportunidades internas, feedback e reconhecimento, com critérios claros." },
        { id: "9g6vi", pontos: 4, texto: "Desenvolvimento, mobilidade e reconhecimento são coordenados pelas capacidades de hoje e do futuro, incluindo funções novas ou transformadas pela IA, com evidências de aplicação." },
      ],
    },
    {
      codigo: "Q08",
      titulo: "Conhecimento e aprendizagem integrados",
      enunciado: "Como o conhecimento da organização se conecta às soluções de aprendizagem da sua escola?",
      opcoes: [
        { id: "jwp7c", pontos: 1, texto: "O conhecimento fica concentrado em pessoas, cursos ou equipes específicas, com compartilhamento informal." },
        { id: "nyng4", pontos: 2, texto: "Temos repositórios e canais de compartilhamento, mas funcionam separados dos cursos e são atualizados por esforços pontuais." },
        { id: "qjo1h", pontos: 3, texto: "Gestão do conhecimento e educação trabalham juntas: especialistas cocriam e atualizam conteúdos, e comunidades trocam soluções entre equipes e áreas." },
        { id: "hylhc", pontos: 4, texto: "Trabalho, conhecimento e aprendizagem convergem: o que se aprende nas operações, com clientes e entre escolas é capturado e chega a quem precisa no momento do uso." },
      ],
    },
    {
      codigo: "Q09",
      titulo: "IA aplicada à aprendizagem",
      enunciado: "Como a inteligência artificial é usada no desenvolvimento das pessoas atendidas pela sua escola?",
      opcoes: [
        { id: "x23il", pontos: 1, texto: "O uso é inexistente ou individual e informal, sem orientação da escola." },
        { id: "60egc", pontos: 2, texto: "Há iniciativas pontuais, como apoio à produção de conteúdos, e orientações iniciais de uso responsável." },
        { id: "ycgby", pontos: 3, texto: "A IA apoia de forma planejada a criação, a curadoria e a personalização das soluções, com diretrizes de segurança, privacidade e revisão humana." },
        { id: "ubkmu", pontos: 4, texto: "A IA faz parte da experiência de aprendizagem no trabalho: orienta no momento da necessidade, adapta trilhas e gera dados para decisões, com governança e supervisão humana." },
      ],
    },
    {
      codigo: "Q10",
      titulo: "Mensuração de impacto",
      enunciado: "Como a sua escola acompanha os resultados das iniciativas de aprendizagem?",
      opcoes: [
        { id: "fzu5t", pontos: 1, texto: "Acompanhamos principalmente oferta, presença, horas de treinamento, conclusão ou satisfação." },
        { id: "sifbh", pontos: 2, texto: "Além da participação, avaliamos aprendizagem e evolução de competências em algumas iniciativas." },
        { id: "ontqz", pontos: 3, texto: "Medimos aplicação no trabalho e indicadores de negócio definidos com as áreas, com linha de base quando possível." },
        { id: "svh2n", pontos: 4, texto: "Usamos evidências de aplicação, resultados e custos para decidir investimentos, estimar contribuição e ROI quando viável, ajustar programas e testar continuamente novas hipóteses de valor." },
      ],
    },
  ],
};

// q-caixa-v3 (decisão de 14/12/2026): as mesmas dez perguntas do q-caixa-v2,
// com os mesmos códigos, títulos, enunciados e pontos. Mudam a instrução e
// quatro alternativas de 1 ponto, reescritas para descrever também quem
// ainda não tem a prática (o texto anterior supunha que ela já existia).
// Continua com quatro alternativas por pergunta: não há quinta opção. As
// quatro reescritas ganham id novo (uma alternativa com outro texto é outra
// alternativa); as outras 36 seguem com o id e o texto do q-caixa-v2, e por
// isso são derivadas dele, sem cópia que possa divergir.
const REESCRITAS_V3 = {
  Q03: {
    sai: "ppntb",
    id: "2ijld",
    texto: "A maior parte do aprendizado ocorre em treinamentos separados do dia a dia; fora deles, aprende-se de modo informal, sem apoio da escola.",
  },
  Q05: {
    sai: "axveh",
    id: "u3uan",
    texto: "Em geral, as pessoas participam quando convocadas ou para cumprir requisitos; buscar aprendizado por iniciativa própria é exceção.",
  },
  Q06: {
    sai: "ieq3m",
    id: "fslak",
    texto: "A participação das lideranças é rara ou se limita a aprovar treinamentos e liberar pessoas quando necessário.",
  },
  Q10: {
    sai: "fzu5t",
    id: "zp5m4",
    texto: "Não acompanhamos as iniciativas de forma regular, ou acompanhamos só oferta, presença, horas, conclusão ou satisfação.",
  },
};

const V3 = {
  id: "q-caixa-v3",
  instrucao:
    "Responda pelo que já é rotina na maior parte da sua escola temática. O que existe só em piloto ou em casos isolados conta como pontual; o que está só planejado não conta. Na dúvida entre duas alternativas, escolha a que afirma menos.",
  perguntas: V2.perguntas.map((p) => {
    const troca = REESCRITAS_V3[p.codigo];
    if (!troca) return p;
    // A alternativa trocada tem de ser a de 1 ponto que o v2 tinha: se o id
    // não bater, o arquivo foi editado errado e o módulo não carrega.
    const alvo = p.opcoes.find((o) => o.id === troca.sai);
    if (!alvo || alvo.pontos !== 1) throw new Error(`q-caixa-v3: alternativa ${troca.sai} de ${p.codigo} não é a de 1 ponto do q-caixa-v2`);
    return {
      ...p,
      opcoes: p.opcoes.map((o) => (o === alvo ? { id: troca.id, pontos: o.pontos, texto: troca.texto } : o)),
    };
  }),
};

const QUESTIONARIOS = congelar({ "q-caixa-v2": V2, "q-caixa-v3": V3 });

// Códigos das dez dimensões na ordem fixa do instrumento, iguais em todas as
// versões. O motor usa esta lista para exigir "exatamente as 10 perguntas" e
// para montar colunas.
const CODIGOS = congelar(V2.perguntas.map((p) => p.codigo));

// Títulos curtos por dimensão (painel, recomendações, CSV).
const DIMENSOES = congelar(
  Object.fromEntries(V2.perguntas.map((p) => [p.codigo, p.titulo]))
);

function obter(versaoId) {
  return Object.prototype.hasOwnProperty.call(QUESTIONARIOS, versaoId)
    ? QUESTIONARIOS[versaoId]
    : null;
}

// Versão para o navegador: mesma estrutura, SEM `pontos`, com a instrução da
// versão. As opções saem ordenadas por id (que é aleatório) para que nem a
// ordem desta resposta denuncie a escala; a ordem de exibição de cada
// tentativa vem do rascunho.
function paraPublico(versaoId) {
  const q = obter(versaoId);
  if (!q) return null;
  return {
    id: q.id,
    instrucao: q.instrucao,
    perguntas: q.perguntas.map((p) => ({
      codigo: p.codigo,
      titulo: p.titulo,
      enunciado: p.enunciado,
      opcoes: p.opcoes
        .map((o) => ({ id: o.id, texto: o.texto }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    })),
  };
}

// { Q01: [id×4], … } — insumo do embaralhamento por tentativa (o servidor
// aplica Fisher–Yates com crypto.randomInt sobre cada lista).
function opcoesPorPergunta(versaoId) {
  const q = obter(versaoId);
  if (!q) return null;
  return Object.fromEntries(q.perguntas.map((p) => [p.codigo, p.opcoes.map((o) => o.id)]));
}

module.exports = {
  QUESTIONARIO_ATUAL,
  QUESTIONARIO_LEGADO,
  TEXTO_CADASTRO,
  QUESTIONARIOS,
  CODIGOS,
  DIMENSOES,
  obter,
  paraPublico,
  opcoesPorPergunta,
};
