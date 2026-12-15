"use strict";

// Recorte de saída por escola (DESIGN §5.5) num lugar só.
//
// Visão do painel, histórico e exportação CSV passam todos por aqui, para
// que não exista um caminho de saída que monte as escolas de outro jeito:
// só escolas CONFIGURADAS na sessão entram, id repetido conta uma vez e o
// bloco de cada uma sai normalizado.
//
// Regra vigente (decisão do usuário em 09/12/2026, que substituiu a
// proteção de grupos pequenos do PRD §7.2):
// - n = 0 → "sem_respostas"; n ≥ 1 → "elegivel", com todos os resultados da
//   escola. Não há número mínimo nem máximo de respostas por escola: uma
//   escola com uma só resposta mostra as percepções dessa pessoa, e o aviso
//   de privacidade (desde o aviso-v4) diz isso ao participante.
// - O total Caixa soma TODAS as escolas com respostas. Não há supressão
//   complementar: a diferença entre dois retratos seguidos do telão pode
//   isolar a resposta de quem acabou de responder, e isso foi aceito.
// - privacidade.k gravado em sessões antigas é ignorado (nada mais o lê).
// - O selo "amostra limitada" vale para escola com 1 ou 2 respostas
//   (0 < n < AMOSTRA_LIMITADA_ABAIXO_DE) e só alerta; não esconde nada.
//   É regra fixa (decisão do usuário em 09/12/2026, na mesma linha da
//   retirada do k): não há parâmetro por sessão. Sessões antigas têm
//   privacidade.amostraLimitadaAbaixoDe gravado (10 era o padrão); nada mais
//   lê esse valor, para que a mesma escola não leve o selo numa sessão e
//   não na outra.
// O modo anônimo (códigos no lugar dos nomes) continua em visao.js.
//
// É também o lugar onde a REGRA de pontuação entra na leitura: médias, níveis
// e desvio de cada escola e da Caixa saem pela regra congelada na sessão
// (pontuacao.regraDaSessao), e ela segue na saída (`regra`) para a visão, o
// histórico e o CSV usarem a mesma, sem resolver de novo.
//
// A string "elegivel" segue como valor de contrato porque o telão, o admin,
// o CSV e o histórico filtram por ela; agora quer dizer "tem respostas".

const { normalizarBloco, combinar, estatisticas } = require("./agregacao");
const { regraDaSessao } = require("./pontuacao");

// O único lugar com o limite do selo. A visão repassa o número (só como
// informação, para o painel, o telão e o CSV explicarem o selo); nenhum
// outro módulo nem o front o repete.
const AMOSTRA_LIMITADA_ABAIXO_DE = 3;

function protegerAgregado({ sessao, agregado }) {
  if (!sessao || typeof sessao !== "object") throw new TypeError("sessao é obrigatória");
  const porEscola = (agregado && agregado.porEscola) || {};
  const regra = regraDaSessao(sessao);

  // Só escolas CONFIGURADAS na sessão entram; chaves estranhas no snapshot
  // são ignoradas (nunca iteramos o snapshot para produzir saída).
  // Id repetido na configuração contaria o mesmo grupo duas vezes; fica o
  // primeiro.
  const vistos = new Set();
  const configuradas = (Array.isArray(sessao.escolas) ? sessao.escolas : []).filter((e) => {
    if (!e || typeof e.id !== "string" || vistos.has(e.id)) return false;
    vistos.add(e.id);
    return true;
  });
  const escolas = configuradas.map((escola) => {
    const bruto = Object.prototype.hasOwnProperty.call(porEscola, escola.id) ? porEscola[escola.id] : null;
    const bloco = normalizarBloco(bruto, regra);
    const n = bloco.n;
    return {
      escola,
      bloco,
      status: n === 0 ? "sem_respostas" : "elegivel",
      est: n > 0 ? estatisticas(bloco, regra) : null,
      amostraLimitada: n > 0 && n < AMOSTRA_LIMITADA_ABAIXO_DE,
    };
  });

  // "elegiveis" mantém o nome por compatibilidade com quem lê a saída
  // (visao.js, historico.js); agora quer dizer "escolas com respostas".
  const elegiveis = escolas.filter((x) => x.bloco.n > 0);
  const blocoCobertura = combinar(elegiveis.map((x) => x.bloco), regra);
  const nTotal = blocoCobertura.n;
  // estatisticas() devolve null quando n = 0.
  const caixa = estatisticas(blocoCobertura, regra);

  return {
    // Regra de pontuação que leu este agregado (objeto de pontuacao.REGRAS).
    regra,
    limiteAmostra: AMOSTRA_LIMITADA_ABAIXO_DE,
    escolas,
    elegiveis,
    caixa,
    cobertura: caixa ? { n: nTotal, escolas: elegiveis.length } : null,
    respostas: nTotal,
    // Constante; segue na saída porque o painel, o telão, o CSV e a tabela
    // do histórico mostram o rótulo que vem daqui.
    rotuloRespostas: "respostas válidas",
    statusCaixa: nTotal === 0 ? "aguardando_participantes" : "disponivel",
    mensagemCaixa: nTotal === 0 ? "Aguardando participantes" : null,
    escolasComRespostas: elegiveis.length,
  };
}

module.exports = { AMOSTRA_LIMITADA_ABAIXO_DE, protegerAgregado };
