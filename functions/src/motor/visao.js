"use strict";

// VISAO — o único objeto que painel, telão e exportação recebem
// (contrato do DESIGN §5.5). Tudo aqui já sai pronto para exibir:
//
// - só agregados por escola e da Caixa: nenhuma submissão sai como registro
//   próprio, e nome e e-mail de quem respondeu nunca entram. Toda escola com
//   ao menos uma resposta válida aparece completa, sem número mínimo
//   (protecao.js, decisão de 09/12/2026). Por isso não chamamos a saída de
//   "sem respostas individuais" nem "sem dados pessoais": numa escola com uma
//   só resposta, os números da escola são os dessa pessoa, e com o nome da
//   escola na tela ela pode ser reconhecida;
// - no modo ANÔNIMO nenhum nome real e nenhum escolaId real entram no
//   objeto: cada escola vira { chave: código, rotulo: "Escola " + código }
//   e TODA lista/objeto por escola é montado na ordem dos códigos. Se
//   iterássemos na ordem da configuração (muitas vezes alfabética), a
//   posição de um código em qualquer lista denunciaria o nome por trás dele;
// - nominal só vale com `nominalPermitido`; caso contrário cai para anônimo;
// - médias, níveis e recomendações saem pela regra de pontuação congelada na
//   sessão, e `escala` descreve essa regra (cortes, faixas, pesos) para o
//   telão, o admin, o CSV e o relatório mostrarem sem repetir números.

const { NIVEIS, FONTE_MODELO, EVIDENCIAS_NIVEL4, PARADIGMA } = require("../conteudo/niveis");
const { obter, QUESTIONARIO_ATUAL } = require("../conteudo/questionario");
const { PRATICAS_ATUAL, obterPraticas, COM_SALVAGUARDA, SALVAGUARDA } = require("../conteudo/praticas");
const { validarPercentuais, sementeDoGrupo, sementePorId, NOTA_MODELO, NOTA_BR, NOTA_EUA } = require("../conteudo/benchmarks");
const { MATRIZ, SEMENTE_ROI, AVISO, PROXIMO_N4, roiNumericoDisponivel } = require("../conteudo/roi");
const { mediaIgualitaria, combinar, estatisticas } = require("./agregacao");
const { recomendar, salvaguardasDa } = require("./recomendacoes");
const { protegerAgregado } = require("./protecao");
const { escalaDaRegra, pesoDe } = require("./pontuacao");
const { outrasPorUltimo, ehOutras } = require("../conteudo/escolas");

const ROTULO_CAIXA = "Caixa — percepções de participantes";
const AVISO_ROI_NUMERICO =
  "Faixas de referência do modelo publicado, com as premissas indicadas; não são ROI efetivamente obtido pela Caixa nem resultado garantido.";

const NOTA_COMPARACAO_CONTEXTUAL =
  "Comparação contextual e exploratória entre instrumentos potencialmente distintos; diferenças em pontos percentuais, sem significância estatística nem relação causal.";
const NOTAS_BENCHMARK = Object.freeze([
  NOTA_BR,
  NOTA_EUA,
  NOTA_MODELO,
  "Caixa: percepções de participantes desta sessão; cada pessoa é uma observação.",
  NOTA_COMPARACAO_CONTEXTUAL,
]);
// Relatório de uma escola: a série da Caixa dá lugar à escola e às demais.
// Sem comparação (uma ou nenhuma outra escola), a nota fala só da escola.
const NOTA_ESCOLA_E_DEMAIS = "Escola e demais escolas: percepções de participantes desta sessão; cada pessoa é uma observação.";
const NOTA_ESCOLA_SEM_DEMAIS = "Escola: percepções de participantes desta sessão; cada pessoa é uma observação.";
const NOTAS_BENCHMARK_ESCOLA = Object.freeze([NOTA_BR, NOTA_EUA, NOTA_MODELO, NOTA_ESCOLA_E_DEMAIS, NOTA_COMPARACAO_CONTEXTUAL]);

/**
 * Salvaguarda própria da prática no catálogo (VISAO.catalogo[i].salvaguarda):
 * texto para exibir junto da prática, ou null. COM_SALVAGUARDA (praticas.js)
 * reúne dois grupos que pedem tratamentos diferentes aqui:
 * - C19–C24 (IA, dimensão Q09): o texto delas não traz o cuidado com dados,
 *   então recebem SALVAGUARDA_IA, o mesmo aviso que recomendar() anexa às
 *   prioridades da Q09 (salvaguardasDa, fonte única da regra);
 * - P02, P06, P09 e P38: a salvaguarda de contexto regulado já está no
 *   próprio texto ("contestação responsável", "risco controlado", "papéis,
 *   limites e controles claros", "sem punir relato de boa-fé"). Repeti-la
 *   como aviso seria redundante, então ficam null.
 * As demais práticas também ficam null: a SALVAGUARDA geral vale para todas
 * e sai uma vez em recomendacoes.*.salvaguarda, não item a item.
 */
function salvaguardaDoCatalogo(p) {
  if (!COM_SALVAGUARDA.has(p.id)) return null;
  const propria = salvaguardasDa(p.dimensao).filter((t) => t !== SALVAGUARDA);
  return propria.length ? propria.join(" ") : null;
}

// escala: a VISAO.escala da sessão. Só em regra com pesos entra a nota que
// diz como a média de cada resposta é formada; a lista de uma sessão
// pont-v1 fica com as oito notas de sempre (o CSV e o PDF dela não mudam).
function notasMetodologia(limiteAmostra, escala) {
  const comPesos = escala && escala.comPesos === true && escala.pesosTexto;
  return [
    "Os resultados expressam percepções de participantes presentes, sujeitas a seleção e autoavaliação; não são auditoria de maturidade institucional nem medida de desempenho individual.",
    "Não há amostragem representativa: os resultados não devem ser extrapolados para todas as escolas nem para toda a Caixa.",
    "Os benchmarks vêm de outras unidades, amostras e instrumentos; a comparação é contextual e exploratória.",
    NOTA_EUA,
    NOTA_BR,
    `Toda escola com ao menos uma resposta completa tem seus resultados exibidos; em escolas com poucas respostas, os números podem refletir as percepções de uma única pessoa. Escolas com menos de ${limiteAmostra} respostas levam o selo “amostra limitada”, que só pede cautela. Os totais da Caixa incluem todas as escolas com respostas.`,
    "Média Caixa ponderada pelo número de respondentes (equivale à média de todas as respostas válidas); a média das escolas com peso igual, quando exibida, é rotulada à parte.",
    ...(comPesos
      ? [`A média de cada resposta é a média com pesos das dez dimensões (${escala.pesosTexto}); a média de uma escola ou da Caixa é a média dessas médias. A média de cada dimensão não tem peso.`]
      : []),
    "Percentuais inteiros calculados pelo método dos maiores restos para somarem 100.",
  ];
}

// Notas do relatório de UMA escola: as do consolidado, sem as que falam da
// lista de escolas e dos totais da Caixa, e com a que explica a comparação.
// `comparacao`: "disponivel", "uma_escola" ou "sem_demais" (montarVisaoEscola).
const TEXTO_COMPARACAO = Object.freeze({
  disponivel:
    "A média das demais escolas junta todas as respostas válidas da sessão que não são desta escola (cada pessoa conta uma vez; escolas com mais respostas pesam mais). Ela não identifica nenhuma escola e não é a média da Caixa, porque a escola deste relatório fica de fora.",
  uma_escola:
    "Só uma outra escola respondeu nesta sessão: a média das demais seria a dessa escola. Por isso este relatório não traz a comparação.",
  sem_demais: "Nenhuma outra escola respondeu nesta sessão, então não há média das demais escolas para comparar.",
});

function notasMetodologiaEscola(limiteAmostra, escala, comparacao) {
  const comPesos = escala && escala.comPesos === true && escala.pesosTexto;
  return [
    "Os resultados expressam percepções de participantes presentes, sujeitas a seleção e autoavaliação; não são auditoria de maturidade institucional nem medida de desempenho individual.",
    "Não há amostragem representativa: os resultados não devem ser extrapolados para toda a escola nem para toda a Caixa.",
    "Os benchmarks vêm de outras unidades, amostras e instrumentos; a comparação é contextual e exploratória.",
    NOTA_EUA,
    NOTA_BR,
    `Em escola com poucas respostas, os números podem refletir as percepções de uma única pessoa. Escolas com menos de ${limiteAmostra} respostas levam o selo “amostra limitada”, que só pede cautela.`,
    TEXTO_COMPARACAO[comparacao],
    ...(comPesos
      ? [`A média de cada resposta é a média com pesos das dez dimensões (${escala.pesosTexto}); ${comparacao === "disponivel" ? "a média da escola ou das demais escolas" : "a média da escola"} é a média dessas médias. A média de cada dimensão não tem peso.`]
      : []),
    "Percentuais inteiros calculados pelo método dos maiores restos para somarem 100.",
  ];
}

const INTERPRETACAO =
  "Diferenças pequenas entre médias não são evidência robusta: considere o volume (n) e a dispersão. Os níveis descrevem a capacidade percebida de gerar e demonstrar valor, não causam ROI. Recomendações são hipóteses a validar, não comprovam a inexistência de uma prática.";

function paraISO(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v.toDate === "function") return paraISO(v.toDate());
  if (typeof v === "number" || typeof v === "string") return paraISO(new Date(v));
  return null;
}

// "A".."Z", "AA".."AZ", … — usado só para códigos provisórios de rascunho.
function codigoPorIndice(i) {
  let s = "";
  let x = i;
  do {
    s = String.fromCharCode(65 + (x % 26)) + s;
    x = Math.floor(x / 26) - 1;
  } while (x >= 0);
  return s;
}

// Códigos ordenam por tamanho e depois alfabeticamente ("B" antes de "AA").
function compararCodigo(a, b) {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

const colador = new Intl.Collator("pt-BR", { numeric: true, sensitivity: "base" });

// Define chave/rótulo/ordem de exibição de cada escola conforme o modo.
function identificarEscolas(itens, modo, statusSessao) {
  if (modo === "nominal") {
    return {
      provisorios: false,
      itens: itens
        .map((x) => ({ ...x, chave: x.escola.id, rotulo: String(x.escola.rotulo || x.escola.id) }))
        .sort((a, b) => outrasPorUltimo(a.escola, b.escola) || colador.compare(a.rotulo, b.rotulo) || (a.chave < b.chave ? -1 : a.chave > b.chave ? 1 : 0)),
    };
  }

  const codigos = itens.map((x) => (typeof x.escola.codigo === "string" ? x.escola.codigo.trim() : ""));
  const completos = codigos.every((c) => c !== "") && new Set(codigos).size === codigos.length;
  let provisorios = false;
  if (!completos) {
    // Os códigos são sorteados ao ABRIR a sessão. Em rascunho ainda não há
    // respostas, então numerar pela ordem configurada não expõe nada (e o
    // sorteio da abertura substitui). Fora do rascunho, faltar código é
    // defeito: qualquer numeração derivada de dados públicos (ids e rótulos
    // saem na API pública) permitiria refazer o mapa código→escola.
    if (statusSessao !== "rascunho") {
      throw new Error("Sessão sem códigos de escola válidos: o modo anônimo não pode ser montado.");
    }
    provisorios = true;
    const ordem = itens
      .map((x, i) => ({ i, ordem: Number.isFinite(x.escola.ordem) ? x.escola.ordem : i }))
      .sort((a, b) => a.ordem - b.ordem || a.i - b.i);
    ordem.forEach((o, pos) => {
      codigos[o.i] = codigoPorIndice(pos);
    });
  }
  return {
    provisorios,
    itens: itens
      .map((x, i) => ({ ...x, chave: codigos[i], rotulo: `Escola ${codigos[i]}` }))
      .sort((a, b) => compararCodigo(a.chave, b.chave)),
  };
}

// Duas maiores e três menores dimensões, desempate por código. As frágeis
// saem primeiro e as fortes são escolhidas entre as restantes, para que uma
// dimensão nunca apareça nos dois grupos quando as médias empatam.
function destacar(mediasQ) {
  if (!mediasQ) return null;
  const lista = Object.keys(mediasQ)
    .map((c) => ({ c, m: mediasQ[c] }))
    .filter((x) => typeof x.m === "number" && Number.isFinite(x.m));
  const porCodigo = (a, b) => (a.c < b.c ? -1 : a.c > b.c ? 1 : 0);
  const frageis = lista
    .slice()
    .sort((a, b) => a.m - b.m || porCodigo(a, b))
    .slice(0, 3)
    .map((x) => x.c);
  const fortes = lista
    .filter((x) => !frageis.includes(x.c))
    .sort((a, b) => b.m - a.m || porCodigo(a, b))
    .slice(0, 2)
    .map((x) => x.c);
  return { fortes, frageis };
}

function textoOuNulo(v) {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

// Percentuais sempre do documento congelado na sessão. Os campos
// descritivos de um documento-SEMENTE (rótulo, nota, origem, verificação e
// modelo de origem) vêm do código: o documento pode ter sido gravado antes
// da revisão desses textos (como a troca das fontes em 11/12/2026), e a
// sessão mostra a descrição corrigida mesmo antes de `sementes.garantir`
// regravar o documento. Nos demais documentos, só o rótulo que faltar vem da
// semente mais recente do grupo; modelo de origem ausente fica ausente (o
// admin trata documento sem o campo como de modelo anterior).
function serieReferencia(doc, grupo) {
  const semente = sementeDoGrupo(grupo) || {};
  const ok = doc && validarPercentuais(doc.percentuais).ok;
  const meta = (doc && sementePorId(doc.id)) || doc || {};
  return {
    id: grupo,
    rotulo: textoOuNulo(meta.rotulo) || semente.rotulo || grupo,
    percentuais: ok ? doc.percentuais.slice() : null,
    n: null,
    nota: textoOuNulo(meta.nota),
    verificacao: meta.verificacao || "nao_verificado",
    origem: meta.origem || null,
    modeloOrigem: textoOuNulo(meta.modeloOrigem),
    versao: doc && doc.versao != null ? doc.versao : null,
  };
}

function agrupar(p) {
  if (!p) return { baixo: null, alto: null };
  return { baixo: p[0] + p[1], alto: p[2] + p[3] };
}

function faixaDoModelo(modelo, nivel) {
  const l = (modelo.niveis || []).find((x) => x && x.nivel === nivel);
  if (!l) return null;
  return {
    rotuloCalculadora: l.rotuloCalculadora ?? null,
    unidade: l.unidade ?? null,
    min: l.min ?? null,
    max: l.max ?? null,
    central: l.central ?? null,
    roiPctMin: l.roiPctMin ?? null,
    roiPctMax: l.roiPctMax ?? null,
    periodo: l.periodo ?? null,
    premissas: l.premissas ?? null,
  };
}

// Unidade, origem, premissas e referências do modelo. Só é chamada com o
// modelo liberado (roiNumericoDisponivel); modelos cadastrados no admin
// guardam a unidade por nível, então a do modelo cai para a dos níveis
// quando todos concordam.
function detalhesDoModelo(modelo) {
  const unidades = new Set((modelo.niveis || []).map((l) => textoOuNulo(l && l.unidade)).filter(Boolean));
  let premissas = [];
  if (Array.isArray(modelo.premissas)) premissas = modelo.premissas.filter((x) => textoOuNulo(x));
  else if (textoOuNulo(modelo.premissas)) premissas = [modelo.premissas];
  const referencias = (Array.isArray(modelo.referencias) ? modelo.referencias : [])
    .filter((r) => r && typeof r === "object")
    .map((r) => ({
      programa: textoOuNulo(r.programa),
      contexto: textoOuNulo(r.contexto),
      retorno: textoOuNulo(r.retorno),
      fonte: textoOuNulo(r.fonte),
    }));
  return {
    unidade: textoOuNulo(modelo.unidade) || (unidades.size === 1 ? [...unidades][0] : null),
    modeloOrigem: textoOuNulo(modelo.modeloOrigem),
    premissas,
    referencias,
  };
}

function versoesDaSessao(sessao) {
  const v = (sessao && sessao.versoes) || {};
  const b = v.benchmarks || {};
  return {
    questionario: v.questionario ?? null,
    pontuacao: v.pontuacao ?? null,
    praticas: v.praticas ?? null,
    recomendacao: v.recomendacao ?? null,
    benchmarks: { br: b.br ?? null, eua: b.eua ?? null },
    roi: v.roi ?? null,
  };
}

/**
 * montarVisao({ sessao, agregado, benchmarks:{br,eua}, roiModelo, papel,
 *               emAndamento, ritmo?, agora, modo? })
 *  - ritmo (só admin): { ultimoMinuto, limite, anomalo } de painel.avaliarRitmo
 *  - sessao: documento caixa_sessoes com `id`
 *  - agregado: documento caixa_agregados (ou null)
 *  - modo (opcional): força "anonimo"; "nominal" só se a sessão permitir
 */
function montarVisao({ sessao, agregado, benchmarks, roiModelo, papel, emAndamento, ritmo, agora, modo: modoPedido } = {}) {
  if (!sessao || typeof sessao !== "object") throw new TypeError("sessao é obrigatória");
  const priv = sessao.privacidade || {};
  const nominalPermitido = priv.nominalPermitido === true;
  const modoDesejado = modoPedido !== undefined && modoPedido !== null ? modoPedido : priv.modo;
  const modo = modoDesejado === "nominal" && nominalPermitido ? "nominal" : "anonimo";

  const versoes = versoesDaSessao(sessao);
  const versaoQuest = obter(versoes.questionario) ? versoes.questionario : QUESTIONARIO_ATUAL;
  const versaoPraticas = versoes.praticas || PRATICAS_ATUAL;
  const catalogoVersao = obterPraticas(versaoPraticas);
  if (!catalogoVersao) throw new Error(`Versão de práticas desconhecida: ${versaoPraticas}`);

  // A regra de pontuação da sessão vem de protegerAgregado, o mesmo lugar
  // que calcula as estatísticas com ela.
  const prot = protegerAgregado({ sessao, agregado });
  const regra = prot.regra;
  // Cada coluna leva o peso da dimensão na média geral (1 em todas na
  // pont-v1), para a tela reconciliar a média geral com as dez médias.
  const colunas = obter(versaoQuest).perguntas.map((p) => ({ codigo: p.codigo, titulo: p.titulo, peso: pesoDe(regra, p.codigo) }));
  const { itens, provisorios } = identificarEscolas(prot.escolas, modo, sessao.status);
  // "elegivel" = escola com ao menos uma resposta (protecao.js).
  const elegiveis = itens.filter((x) => x.status === "elegivel");
  const caixa = prot.caixa;

  // Recomendações primeiro: o ROI por escola reaproveita as prioridades.
  // O nível do escopo é o da estatística (não é recalculado lá dentro).
  const recomendar_ = (est) =>
    recomendar({
      mediasQ: est.mediasQ,
      n: est.n,
      media: est.media,
      nivel: est.nivel,
      regra,
      praticasVersao: versaoPraticas,
      questionarioVersao: versaoQuest,
    });
  const recPorEscola = {};
  for (const x of elegiveis) recPorEscola[x.chave] = recomendar_(x.est);

  // ---- pulso
  const media = caixa ? caixa.media : null;
  const metaValor = Number.isInteger(sessao.metaPublico) && sessao.metaPublico > 0 ? sessao.metaPublico : null;
  const igual = mediaIgualitaria(elegiveis.map((x) => x.est.media));
  const pulso = {
    respostas: prot.respostas,
    rotuloRespostas: prot.rotuloRespostas,
    escolasComRespostas: prot.escolasComRespostas,
    // Igual a escolasComRespostas desde o fim do número mínimo por escola.
    // Mantido só para o telão e o admin anteriores a esta mudança (ou em
    // cache) não quebrarem ao ler o campo. Isso não torna corretos os textos
    // deles, que ainda falam em "elegíveis" e em k ao lado de escolas com
    // n = 1: por isso o site sai antes das funções e as abas abertas são
    // recarregadas (README, Operação → Privacidade).
    escolasElegiveis: elegiveis.length,
    escolasConfiguradas: itens.length,
    meta: metaValor ? { valor: metaValor, progresso: prot.respostas / metaValor } : null,
    media,
    nivel: caixa ? caixa.nivel : null,
    cobertura: prot.cobertura,
    status: prot.statusCaixa,
    mensagem: prot.mensagemCaixa,
    mediaIgualitaria:
      igual === null
        ? null
        : { valor: igual, escolas: elegiveis.length, rotulo: "Média das escolas com respostas (peso igual por escola)" },
    desvioPadrao: caixa ? caixa.desvioPadrao : null,
    emAndamento: papel === "admin" && Number.isInteger(emAndamento) ? emAndamento : null,
    // Alerta operacional (conclusões no último minuto acima do limite): como
    // emAndamento, só para o admin e nunca na projeção.
    ritmo:
      papel === "admin" && ritmo && Number.isInteger(ritmo.ultimoMinuto) && Number.isInteger(ritmo.limite)
        ? { ultimoMinuto: ritmo.ultimoMinuto, limite: ritmo.limite, anomalo: ritmo.anomalo === true }
        : null,
  };

  // ---- benchmark
  const b = benchmarks || {};
  const serieBr = serieReferencia(b.br, "br");
  const serieEua = serieReferencia(b.eua, "eua");
  const serieCaixa = {
    id: "caixa",
    rotulo: ROTULO_CAIXA,
    percentuais: caixa ? caixa.distribuicao.percentuais : null,
    contagens: caixa ? caixa.distribuicao.contagens : null,
    exatos: caixa ? caixa.distribuicao.exatos : null,
    n: caixa ? caixa.n : null,
    modeloOrigem: null,
  };
  const ag = { br: agrupar(serieBr.percentuais), eua: agrupar(serieEua.percentuais), caixa: agrupar(serieCaixa.percentuais) };
  const benchmarkPorEscola = {};
  for (const x of elegiveis) {
    benchmarkPorEscola[x.chave] = {
      percentuais: x.est.distribuicao.percentuais,
      contagens: x.est.distribuicao.contagens,
      n: x.est.n,
    };
  }

  // ---- escolas
  const escolas = itens.map((x) => {
    const e = x.status === "elegivel" ? x.est : null;
    return {
      chave: x.chave,
      rotulo: x.rotulo,
      status: x.status,
      n: e ? e.n : null,
      media: e ? e.media : null,
      nivel: e ? e.nivel : null,
      distribuicao: e ? { contagens: e.distribuicao.contagens, percentuais: e.distribuicao.percentuais } : null,
      amostraLimitada: x.amostraLimitada,
      dimensoes: e ? { ...e.mediasQ } : null,
      destaques: e ? destacar(e.mediasQ) : null,
      amplitudeQ: e ? e.amplitudeQ : null,
    };
  });

  // ---- ROI (qualitativo até haver modelo publicado completo)
  const modeloRoi = roiModelo || SEMENTE_ROI;
  const numerico = roiNumericoDisponivel(modeloRoi);
  const detalhes = numerico
    ? detalhesDoModelo(modeloRoi)
    : { unidade: null, modeloOrigem: null, premissas: null, referencias: null };
  const estagios = MATRIZ.map((m) => {
    const n = NIVEIS.find((x) => x.nivel === m.nivel);
    return {
      nivel: m.nivel,
      nome: n.nome,
      original: n.original,
      foco: n.foco,
      potencial: m.potencial,
      evidencias: m.evidencias,
      faixa: numerico ? faixaDoModelo(modeloRoi, m.nivel) : null,
      escolas: elegiveis.filter((x) => x.est.nivel === m.nivel).map((x) => x.chave),
    };
  });
  // Mesmas regras para escola e Caixa: só escolas com respostas chegam
  // aqui, e faixa numérica só com modelo publicado.
  const valorDoNivel = (nivel) => ({
    nivel,
    valorAtual: MATRIZ[nivel - 1].potencial,
    proximo: nivel < 4 ? { nivel: nivel + 1, potencial: MATRIZ[nivel].potencial } : PROXIMO_N4,
    faixaAtual: numerico ? faixaDoModelo(modeloRoi, nivel) : null,
    faixaProxima: numerico && nivel < 4 ? faixaDoModelo(modeloRoi, nivel + 1) : null,
  });
  const roiPorEscola = {};
  for (const x of elegiveis) {
    const rec = recPorEscola[x.chave];
    const { faixaAtual, faixaProxima, ...base } = valorDoNivel(x.est.nivel);
    roiPorEscola[x.chave] = {
      ...base,
      dimensoesAEvoluir: rec.prioridades.map((p) => p.dimensao),
      praticas: rec.prioridades.flatMap((p) => p.praticas.map((pr) => pr.id)),
      faixaAtual,
      faixaProxima,
    };
  }

  // Escala da regra de pontuação congelada na sessão (em rascunho, a
  // atual): mínimo e máximo, cortes, faixas de média por nível, pesos por
  // dimensão e o limite das recomendações. `pontuacao` é o id da regra que
  // de fato calculou esta visão.
  const escala = escalaDaRegra(regra, colunas.map((c) => c.codigo));

  return {
    sessao: {
      id: sessao.id ?? null,
      titulo: sessao.titulo ?? null,
      data: sessao.data ?? null,
      status: sessao.status ?? null,
      demo: sessao.demo === true,
      modo,
      nominalPermitido,
      // Limite do selo "amostra limitada" (regra fixa de protecao.js, não
      // mais um parâmetro da sessão): só informação, para o painel, o telão
      // e o CSV dizerem "menos de 3 respostas" sem repetir o número.
      amostraLimitadaAbaixoDe: prot.limiteAmostra,
      metaPublico: metaValor,
      codigosProvisorios: provisorios,
    },
    revisao: agregado && Number.isInteger(agregado.revisao) ? agregado.revisao : 0,
    atualizadoEm: paraISO(agora) || new Date().toISOString(),
    niveis: NIVEIS.map((n) => ({
      nivel: n.nivel,
      nome: n.nome,
      original: n.original,
      foco: n.foco,
      caracteristica: n.caracteristica,
    })),
    modeloMaturidade: {
      fonte: FONTE_MODELO,
      evidenciasNivel4: structuredClone(EVIDENCIAS_NIVEL4),
      paradigma: PARADIGMA,
    },
    pulso,
    benchmark: {
      series: [serieBr, serieEua, serieCaixa],
      agrupado: {
        baixo: { br: ag.br.baixo, eua: ag.eua.baixo, caixa: ag.caixa.baixo },
        alto: { br: ag.br.alto, eua: ag.eua.alto, caixa: ag.caixa.alto },
      },
      porEscola: benchmarkPorEscola,
      notaModelo: NOTA_MODELO,
      notas: NOTAS_BENCHMARK.slice(),
    },
    escala,
    escolas,
    dimensoes: {
      colunas,
      caixa: caixa ? { ...caixa.mediasQ } : null,
      destaquesCaixa: caixa ? destacar(caixa.mediasQ) : null,
    },
    roi: {
      modelo: {
        id: modeloRoi.id ?? null,
        versao: modeloRoi.versao ?? null,
        rotulo: modeloRoi.rotulo ?? null,
        status: modeloRoi.status ?? null,
        numerico,
        fonte: modeloRoi.fonte ?? null,
        aviso: numerico ? AVISO_ROI_NUMERICO : AVISO,
        unidade: detalhes.unidade,
        modeloOrigem: detalhes.modeloOrigem,
        premissas: detalhes.premissas,
        referencias: detalhes.referencias,
      },
      estagios,
      porEscola: roiPorEscola,
      caixa: caixa ? valorDoNivel(caixa.nivel) : null,
    },
    recomendacoes: {
      caixa: caixa ? recomendar_(caixa) : null,
      porEscola: recPorEscola,
    },
    catalogo: catalogoVersao.map((p) => ({
      id: p.id,
      categoria: p.categoria,
      texto: p.texto,
      dimensao: p.dimensao,
      nivelAlvo: p.nivelAlvo,
      origem: p.origem,
      salvaguarda: salvaguardaDoCatalogo(p),
    })),
    notas: { metodologia: notasMetodologia(prot.limiteAmostra, escala), interpretacao: INTERPRETACAO },
    versoes,
  };
}

/**
 * montarVisaoEscola({ ...as entradas de montarVisao, escolaId })
 *
 * VISAO de UMA escola, para o relatório que vai para ela: os números dela e
 * os das DEMAIS escolas juntas (todas as outras respostas válidas da sessão,
 * cada pessoa contando uma vez). Nenhuma outra escola entra: o objeto não
 * tem lista de escolas nem rótulo, código, contagem, nível, médias ou
 * posição de outra escola, e o ROI por nível vem sem a lista de escolas de
 * cada nível. Assim um descuido no modelo do relatório não tem o que vazar.
 *
 * A comparação só existe com DUAS ou mais outras escolas com respostas: com
 * uma só, "as demais" seriam exatamente ela.
 *
 * O modo segue montarVisao (nominal só com nominalPermitido). No anônimo a
 * escola sai como "Escola " + código, e nada diz se ela é "Outras".
 * → null quando a escola não está na sessão ou não tem resposta válida.
 */
function montarVisaoEscola({ escolaId, ...entrada } = {}) {
  const V = montarVisao({ ...entrada, papel: "admin", emAndamento: null, ritmo: null });
  const prot = protegerAgregado({ sessao: entrada.sessao, agregado: entrada.agregado });
  const regra = prot.regra;
  const { itens } = identificarEscolas(prot.escolas, V.sessao.modo, entrada.sessao.status);
  const foco = itens.find((x) => x.escola.id === escolaId);
  if (!foco || foco.status !== "elegivel") return null;
  const daVisao = V.escolas.find((e) => e.chave === foco.chave);

  const outras = prot.escolas.filter((x) => x.escola.id !== escolaId && x.bloco.n > 0);
  let demais = null;
  let comparacao = "disponivel";
  if (outras.length >= 2) {
    const d = estatisticas(combinar(outras.map((x) => x.bloco), regra), regra);
    demais = {
      n: d.n,
      escolas: outras.length,
      media: d.media,
      nivel: d.nivel,
      distribuicao: { contagens: d.distribuicao.contagens, percentuais: d.distribuicao.percentuais },
      dimensoes: { ...d.mediasQ },
      destaques: destacar(d.mediasQ),
      desvioPadrao: d.desvioPadrao,
    };
  } else {
    comparacao = outras.length === 1 ? "uma_escola" : "sem_demais";
  }

  const est = foco.est;
  const escola = {
    chave: foco.chave,
    rotulo: foco.rotulo,
    // Só no nominal: no anônimo, dizer que o código é o grupo "Outras"
    // revelaria o que o código esconde.
    grupoOutras: V.sessao.modo === "nominal" && ehOutras(foco.escola),
    n: est.n,
    media: est.media,
    nivel: est.nivel,
    distribuicao: { contagens: est.distribuicao.contagens, percentuais: est.distribuicao.percentuais },
    amostraLimitada: foco.amostraLimitada,
    dimensoes: { ...est.mediasQ },
    destaques: daVisao.destaques,
    amplitudeQ: est.amplitudeQ,
    desvioPadrao: est.desvioPadrao,
  };

  const referencias = V.benchmark.series.filter((s) => s.id === "br" || s.id === "eua");
  const agrupado = { baixo: {}, alto: {} };
  for (const [id, p] of [
    ...referencias.map((s) => [s.id, s.percentuais]),
    ["escola", escola.distribuicao.percentuais],
    ["demais", demais ? demais.distribuicao.percentuais : null],
  ]) {
    const g = agrupar(p);
    agrupado.baixo[id] = g.baixo;
    agrupado.alto[id] = g.alto;
  }

  const { amostraLimitadaAbaixoDe, id, titulo, data, status, demo, modo } = V.sessao;
  return {
    tipo: "escola",
    sessao: { id, titulo, data, status, demo, modo, amostraLimitadaAbaixoDe },
    revisao: V.revisao,
    atualizadoEm: V.atualizadoEm,
    niveis: V.niveis,
    modeloMaturidade: V.modeloMaturidade,
    escala: V.escala,
    escola,
    demais,
    comparacao,
    dimensoes: { colunas: V.dimensoes.colunas },
    benchmark: {
      series: referencias,
      agrupado,
      notaModelo: V.benchmark.notaModelo,
      notas: demais ? NOTAS_BENCHMARK_ESCOLA.slice() : NOTAS_BENCHMARK_ESCOLA.map((t) => (t === NOTA_ESCOLA_E_DEMAIS ? NOTA_ESCOLA_SEM_DEMAIS : t)),
    },
    roi: {
      modelo: V.roi.modelo,
      // Sem `escolas`: a lista de quem está em cada nível é das outras escolas.
      estagios: V.roi.estagios.map(({ escolas, ...s }) => s), // eslint-disable-line no-unused-vars
      escola: V.roi.porEscola[foco.chave],
    },
    recomendacoes: { escola: V.recomendacoes.porEscola[foco.chave] },
    catalogo: V.catalogo,
    notas: { metodologia: notasMetodologiaEscola(prot.limiteAmostra, V.escala, comparacao), interpretacao: INTERPRETACAO },
    versoes: V.versoes,
  };
}

module.exports = { montarVisao, montarVisaoEscola, destacar, codigoPorIndice, paraISO };
