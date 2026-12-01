/* AI Day Caldeira · Diagnóstico de prontidão em IA — instrumento e regra.

   Recorte do assessment do /bbts/ (v6): só o indivíduo, nada sobre a
   empresa, e no máximo dez perguntas. Nove vêm de lá. A décima (D1, o
   degrau) é nova: liga o diagnóstico à primeira ideia do workshop,
   perguntar → colaborar → delegar → orquestrar.

   v2 (01/12/2026), DE PROPÓSITO MAIS EXIGENTE QUE O /bbts/: no teste com
   o público do workshop, muita gente saiu Autônomo ou Construtor. Dois
   ajustes leves, sem mudar ids nem escalas:
   - P2 e P3, as duas perguntas que decidem o nível, descrevem os
     degraus 3 e 4 por comportamento que dá para apontar ("colegas usam
     no dia a dia", "colegas me procuram"), e o degrau 2 deixou de soar
     como demérito, para quem está nele escolher sem constrangimento;
   - a porta da prática ficou graduada: Autônomo pede T1 e T2 a partir
     de 2 (como no /bbts/); Construtor pede os dois a partir de 3 —
     pedir com formato e critério, conferir dados e vieses.
   Os quatro níveis têm os mesmos nomes do /bbts/, mas aqui a régua é
   mais alta: não compare as duas distribuições como se fossem uma.

   As regras do Firestore (firestore.rules, bloco caldeira_diagnosticos)
   validam ids e faixas destas perguntas. Acrescentar, tirar ou mudar a
   escala de uma pergunta exige mudar as regras junto — senão a gravação
   passa a ser recusada. */
window.CALD_DIAG = (function(){

  var VERSAO = "caldeira-v2";

  var blocos = [
    { id:"uso",     nome:"Como você usa",    desc:"O hábito: o que você já faz com IA hoje." },
    { id:"pratica", nome:"Como você pratica", desc:"O que você faz quando a IA trabalha para você." },
    { id:"retorno", nome:"O que volta",       desc:"O que o uso já devolve para você e para quem está perto." }
  ];

  /* min/max são a escala gravada: perguntas P vão de 1 a 4; as T e a D
     começam em 0, porque "ainda não sei" é resposta legítima e
     diferente de "faço de forma rudimentar". */
  var perguntas = [
    { id:"P1", bloco:"uso", min:1, titulo:"Frequência de uso",
      enunciado:"Com que frequência você usa ferramentas de IA no seu trabalho?",
      opcoes:["Nunca usei IA no trabalho","Já experimentei, mas não virou hábito","Uso algumas vezes por semana","Uso todos os dias"],
      curtas:["Nunca","Experimentou","Semanal","Diário"] },

    { id:"D1", bloco:"uso", min:0, titulo:"Seu degrau hoje",
      enunciado:"Quando você usa IA no trabalho, como costuma ser?",
      opcoes:["Ainda não uso IA no trabalho",
              "Pergunto e aproveito a resposta",
              "Trabalho junto: peço, ajusto e peço de novo até ficar bom",
              "Entrego uma tarefa inteira, com contexto e critério, e confiro o resultado",
              "Coordeno várias IAs ou automações que trabalham em sequência"],
      curtas:["Não usa","Perguntar","Colaborar","Delegar","Orquestrar"] },

    { id:"P2", bloco:"uso", min:1, titulo:"Para que usa", nivel:true,
      enunciado:"Para que você usa IA no trabalho hoje? Marque a situação mais avançada.",
      opcoes:["Não uso IA no trabalho",
              "Uso para tirar dúvidas, pesquisar e pedir ideias",
              "Faço partes das minhas entregas com IA, toda semana: escrever, resumir, analisar",
              "Criei com IA algo que colegas usam no dia a dia deles, como um assistente, um modelo ou uma automação"],
      curtas:["Não usa","Dúvidas e ideias","Parte das entregas","Criou algo que o time usa"] },

    { id:"P3", bloco:"uso", min:1, titulo:"Autonomia", nivel:true,
      enunciado:"Quando você usa IA, consegue se virar sozinho?",
      opcoes:["Não sei usar essas ferramentas",
              "Me viro bem no que já conheço; numa tarefa nova, preciso de um exemplo ou de ajuda",
              "Resolvo sozinho também tarefas novas e sei apontar onde a resposta erra",
              "Colegas me procuram para destravar o uso de IA, e eu corrijo o que não funciona"],
      curtas:["Não sabe usar","Precisa de exemplo","Sozinho, até no novo","Referência do time"] },

    { id:"T1", bloco:"pratica", min:0, titulo:"Como você pede", nivel:true,
      enunciado:"Como você prepara uma solicitação para uma IA realizar uma tarefa do seu trabalho?",
      opcoes:["Ainda não sei como formular uma solicitação.",
              "Faço pedidos simples e genéricos.",
              "Explico o objetivo e forneço contexto sobre a tarefa.",
              "Também defino o formato da resposta, os critérios de qualidade e as restrições.",
              "Estruturo solicitações reutilizáveis, testo diferentes versões e ajusto com base nos resultados."],
      curtas:["Não formula","Genérico","Objetivo e contexto","Formato e critério","Reutilizável"] },

    { id:"T2", bloco:"pratica", min:0, titulo:"Como você confere", nivel:true,
      enunciado:"Como você verifica a qualidade e a confiabilidade de uma resposta produzida por IA?",
      opcoes:["Ainda não sei como verificar.",
              "Leio a resposta e avalio se ela parece fazer sentido.",
              "Confiro as principais informações em fontes confiáveis.",
              "Também verifico cálculos, inconsistências, possíveis vieses e se as conclusões são sustentadas pelos dados.",
              "Defino critérios de avaliação e testo a IA em diferentes situações, incluindo casos em que ela pode falhar ou embutir viés."],
      curtas:["Não verifica","Parece fazer sentido","Confere em fonte","Checa dados e viés","Testa com critério"] },

    { id:"T5", bloco:"pratica", min:0, titulo:"Automação com IA",
      enunciado:"Qual é sua capacidade de automatizar uma tarefa com IA?",
      opcoes:["Ainda não sei como automatizar uma tarefa.",
              "Uso IA em uma etapa, mas transfiro manualmente as informações entre as ferramentas.",
              "Configuro uma automação simples com IA, com um gatilho e uma saída definidos.",
              "Conecto etapas e ferramentas, incluindo validações e tratamento de falhas.",
              "Configuro um fluxo com agentes, ações permitidas, registros de execução e aprovação humana quando necessária."],
      curtas:["Não automatiza","Passo manual","Gatilho e saída","Etapas com validação","Agentes com governança"] },

    { id:"T7", bloco:"pratica", min:0, titulo:"Dado sensível",
      enunciado:"Como você lida com dado sensível e conformidade ao usar IA?",
      opcoes:["Não sei o que pode ou não pode ser usado com IA.",
              "Evito colocar o que me parece sensível.",
              "Conheço a política da empresa e classifico o que posso usar.",
              "Avalio risco antes de usar, registro a decisão e escolho ferramenta homologada.",
              "Defino critério para a área e reviso o uso de outras pessoas."],
      curtas:["Não sabe","Evita o óbvio","Classifica","Avalia e registra","Define critério"] },

    { id:"P9", bloco:"retorno", min:1, titulo:"Compartilha e ensina",
      enunciado:"Você já ensinou ou mostrou para colegas alguma coisa sobre IA?",
      opcoes:["Nunca mostrei nada sobre o assunto","Já comentei com alguém o que aprendi","Já apresentei para o meu time, de forma preparada","Já organizei alguma ação de treinamento para mais de um time"],
      curtas:["Nunca","Comentou","Apresentou ao time","Organizou treinamento"] },

    { id:"P13", bloco:"retorno", min:1, titulo:"Tempo economizado",
      enunciado:"Somando tudo o que você faz com IA, quanto tempo você acha que ela te economiza por semana?",
      opcoes:["Não percebo ganho de tempo, ou não uso IA","Até 1 hora por semana","De 1 a 3 horas por semana","Mais de 3 horas por semana"],
      curtas:["Sem ganho","Até 1 h","1 a 3 h","Mais de 3 h"] }
  ];
  perguntas.forEach(function(p){ p.max = p.min + p.opcoes.length - 1; });

  /* Os quatro níveis — nomes e descrições do /bbts/. "proximo" diz o que
     separa a pessoa do degrau seguinte; "curso" aponta por onde entrar
     no curso complementar, pelos atos que a página /caldeira/ lista. */
  var NIVEIS = [
    { nivel:1, id:"iniciante", nome:"Iniciante",
      desc:"Não usa IA no trabalho, ou usa sem conseguir avaliar o resultado.",
      proximo:"Usar IA numa tarefa real do seu trabalho, não só para tirar dúvida — e conferir o que ela entregou.",
      curso:"Comece pelo Ato I do curso: entender o que um agente faz antes de construir o seu." },
    { nivel:2, id:"praticante", nome:"Praticante",
      desc:"Usa no próprio trabalho, mas depende de exemplo pronto ou de alguém para destravar.",
      proximo:"Resolver sozinho também o que é novo: dar objetivo e contexto no pedido, conferir em fonte confiável e apontar onde a resposta erra.",
      curso:"Os Atos I e II do curso são o seu trecho: entender o poder dos agentes e construir o primeiro." },
    { nivel:3, id:"autonomo", nome:"Autônomo",
      desc:"Resolve sozinho e reconhece quando a resposta não serve — é o que separa usar de depender.",
      proximo:"Fazer o que você faz com IA servir a outras pessoas, algo que o time use no dia a dia, e subir o rigor: pedir com formato e critério, conferir dados e vieses.",
      curso:"Vá direto aos Atos II e III: construir o seu agente e conectá-lo ao mundo real." },
    { nivel:4, id:"construtor", nome:"Construtor",
      desc:"O que faz com IA serve a outras pessoas: criou algo que o time usa e é quem os colegas procuram para destravar.",
      proximo:"Orquestrar, o quarto degrau do workshop: delegar a agentes com permissões, critério de pronto e você na posição certa do loop.",
      curso:"O Ato III e as missões complementares do Ato IV são o seu terreno." }
  ];

  /* Porta da prática: o mínimo em T1 (como pede) e T2 (como confere)
     para o nível declarado valer. Autônomo = /bbts/; Construtor é mais
     alto aqui (v2). PORTA_TECNICA fica exportado como a porta do 3. */
  var PORTA = { 3:2, 4:3 };
  var PORTA_TECNICA = PORTA[3];

  var HORAS_FAIXA = {
    1:{ rotulo:"Sem ganho percebido", min:0, max:0 },
    2:{ rotulo:"Até 1 h por semana",  min:0, max:1 },
    3:{ rotulo:"De 1 a 3 h por semana", min:1, max:3 },
    4:{ rotulo:"Mais de 3 h por semana", min:3, max:null }
  };

  function porId(id){ for (var i=0;i<perguntas.length;i++) if (perguntas[i].id===id) return perguntas[i]; return null; }

  /* Todas respondidas e dentro da escala — a mesma checagem que as
     regras do Firestore fazem do lado de lá. */
  function completo(r){
    return perguntas.every(function(p){
      var v = r && r[p.id];
      return typeof v === "number" && v % 1 === 0 && v >= p.min && v <= p.max;
    });
  }

  function calcular(r){
    var v = function(id){ return Number(r[id]) || 0; };
    var eloDeclarado = Math.min(v("P2") || 1, v("P3") || 1);
    var lastro = Math.min(v("T1"), v("T2"));
    /* desce até o nível cuja porta a prática sustenta (o 2 não tem porta) */
    var elo = eloDeclarado;
    while (elo >= 3 && lastro < PORTA[elo]) elo--;
    var rebaixado = elo < eloDeclarado;
    var aCaminho = !rebaixado && Math.max(v("P2"), v("P3")) > elo;
    return {
      nivel: elo,
      nivelDeclarado: eloDeclarado,
      rebaixado: rebaixado,
      aCaminho: aCaminho,
      perfil: NIVEIS[elo-1],
      declarado: NIVEIS[eloDeclarado-1],
      lastro: lastro,
      horas: HORAS_FAIXA[v("P13")] || null
    };
  }

  return { versao:VERSAO, fonte:"caldeira-2026", blocos:blocos, perguntas:perguntas,
           NIVEIS:NIVEIS, PORTA:PORTA, PORTA_TECNICA:PORTA_TECNICA, HORAS_FAIXA:HORAS_FAIXA,
           porId:porId, completo:completo, calcular:calcular };
})();
