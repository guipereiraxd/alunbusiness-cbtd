'use strict';

// Gerador do relatório consolidado da sessão (PRD RF-07, "Exportação PDF de
// relatório consolidado com gráficos, notas e recomendações"). Recebe a
// VISAO (o mesmo objeto do painel e do telão) e devolve um HTML A4 paisagem
// pronto para imprimir. Não calcula nada por conta própria: números, níveis,
// destaques, recomendações e faixas vêm da VISAO; aqui só se escolhe o que
// mostrar e como escrever.
//
// A régua também vem da VISAO: cortes, faixas de média por nível, pesos das
// dimensões e o limite das recomendações saem de VISAO.escala (a regra de
// pontuação congelada na sessão) e de VISAO.dimensoes.colunas[].peso. O
// mesmo modelo de relatório descreve a pont-v1 e a pont-v2 conforme a
// sessão; nenhum corte fica escrito aqui.
//
// Nasceu do mock-up aprovado em 10/12/2026 (mesmo layout, mesmo CSS); a
// versão do modelo do relatório (VERSAO_RELATORIO) sai na página de notas e
// na auditoria, para um PDF já entregue poder ser reproduzido.
//
// opções:
//  ajustes   vem do laço de medição (medicao.js, proximosAjustes): se uma
//            página transborda, o laço reduz a capacidade da tabela por
//            página (porPagina.escolas / porPagina.mapa) ou adensa e, no
//            limite, divide a ficha da escola (fichas[chave] = 1 densa, 2+
//            dividida). O gerador continua puro.
//  recursos  { fontes: {400,500,600,700: url}, logoAlun: url, logoCaixa: url
//            ou null }. O renderizador (pdf.js) passa data: URIs; sem logo
//            da Caixa (marca não aprovada na sessão), o topo leva só a Alun.
//  retratoEm momento dos dados (ISO): o encerramento da coleta, ou a hora da
//            geração quando a sessão ainda está aberta. Padrão: V.atualizadoEm.
//
// Todo texto que vem de fora do código (títulos, nomes de escola, rótulos de
// benchmark, unidade, período e premissas do modelo de ROI, digitados no
// admin) passa por esc(): o HTML é renderizado num Chrome no servidor.

const fs = require('fs');
const path = require('path');

const { mediaExibicao, nivelDaMedia, obterRegra } = require('../motor/pontuacao');
const { ESCOLA_OUTRAS_ID } = require('../conteudo/escolas');
const REC = require('../motor/recomendacoes');

// rel-v2 (11/12/2026): fontes dos benchmarks nomeadas, sem o asterisco da
// referência EUA nem a menção ao modelo anterior.
const VERSAO_RELATORIO = 'rel-v2';
const CSS = fs.readFileSync(path.join(__dirname, 'relatorio.css'), 'utf8');

// ------------------------------------------------------------------ util

const NBSP = ' ';
const MENOS = '−';
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const finito = (x) => typeof x === 'number' && Number.isFinite(x);
const dec = (v, c = 2) => (finito(v) ? v.toFixed(c).replace('.', ',') : '—');
const decSinal = (v, c = 2) => (finito(v) && v < 0 ? `${MENOS}${dec(-v, c)}` : dec(v, c));
// "1,5" e "1,75": as casas que o corte tem, no mínimo uma (o mesmo formato de
// VISAO.escala.cortesTexto).
const corteTxt = (v) => {
  if (!finito(v)) return '—';
  const duas = v.toFixed(2);
  return (duas.endsWith('0') ? v.toFixed(1) : duas).replace('.', ',');
};
// Posição em % para o CSS, com até duas casas ("16.67", "50").
const pctCss = (p) => String(Math.round(p * 100) / 100);
// Percentuais como no telão (G.pct): inteiros. Benchmarks podem ter decimais.
const pctN = (v) => Math.round(v);
const pct = (v) => `${pctN(v)}%`;
const juntarE = (l) => (l.length <= 1 ? l.join('') : `${l.slice(0, -1).join(', ')} e ${l[l.length - 1]}`);
const plural = (n, um, varios) => `${n} ${n === 1 ? um : varios}`;
const unicos = (l) => [...new Set(l)];
// Minúscula depois de dois-pontos, sem estragar siglas ("IA", "FGTS").
const minuscula = (s) => (/^\p{Lu}\p{Ll}/u.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);
const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
function dataExtenso(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return null;
  const dia = Number(m[3]);
  return `${dia === 1 ? '1º' : dia} de ${MESES[Number(m[2]) - 1]} de ${m[1]}`;
}
// Momento do retrato (VISAO.atualizadoEm, UTC) no horário de Brasília.
function dataHora(iso) {
  const d = new Date(iso || '');
  if (!iso || Number.isNaN(d.getTime())) return null;
  const partes = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d);
  const p = Object.fromEntries(partes.map((x) => [x.type, x.value]));
  return { dia: `${p.day}/${p.month}/${p.year}`, hora: `${p.hour}h${p.minute}`, iso: `${p.year}-${p.month}-${p.day}` };
}
const RAMPA = ['#8099FF', '#4166FF', '#012AD3', '#001364'];
const TINTA_SOBRE = ['#001364', '#FFFFFF', '#FFFFFF', '#FFFFFF'];
const SERIE = { br: '#AE4201', eua: '#AD74EF', caixa: '#0033FF' };
const SERIE_CURTA = { br: 'Brasil', eua: 'EUA', caixa: 'Caixa' };
const TRI_A = '<i class="tri tri--a" role="img" aria-label="mais forte"></i>';
const TRI_V = '<i class="tri tri--v" role="img" aria-label="mais frágil"></i>';
const SETA = '<svg class="seta" viewBox="0 0 12 8" role="img" aria-label="para"><path d="M0 4h10M7 1l3 3-3 3" stroke="currentColor" fill="none" stroke-width="1.4"/></svg>';
// Capacidade das tabelas consolidadas, em "linhas de escola com nome curto"
// (a linha da Caixa se repete em cada página). Medido no Chrome: cabem ~7,8
// linhas-padrão na tabela por escola e ~8,5 no mapa; 7,6 deixa 7 escolas por
// página no modo anônimo e acomoda nomes de 3 linhas no nominal.
const ESCOLAS_POR_PAGINA = 7.6;
const MARCA_PAG_VALOR = '\u0000PAG_VALOR\u0000';

// Faixa de referência, com as regras do telão (telao.js, faixaNos): na
// unidade "R$ por R$ 1 investido" sai "R$ 1,20 a R$ 2,00 por R$ 1
// investido"; em "% …" o símbolo cola no número ("−20% a 20% de ROI");
// noutra unidade, "mín. a máx. unidade"; só o central quando não há par;
// período no fim. null quando não há número a mostrar. Devolve HTML: a
// unidade e o período vêm do modelo de ROI digitado no admin e passam por
// esc().
const RE_POR_REAL = /^R\$\s*por\s*R\$\s*1(?![\d,.])/i;
const reais = (v) => `R$${NBSP}${decSinal(v, 2)}`;
const numFx = (v) => decSinal(v, Math.abs(v % 1) > 1e-9 ? 2 : 0);
function faixaTxt(fx) {
  if (!fx || typeof fx !== 'object') return null;
  const par = finito(fx.min) && finito(fx.max);
  const cen = finito(fx.central);
  if (!par && !cen) return null;
  const u = String(fx.unidade || '').trim();
  let t;
  if (RE_POR_REAL.test(u)) t = `${par ? `${reais(fx.min)} a ${reais(fx.max)}` : reais(fx.central)} por${NBSP}R$${NBSP}1${NBSP}investido`;
  else if (u.startsWith('%')) {
    const n = (v) => `${numFx(v)}%`;
    t = `${par ? `${n(fx.min)} a ${n(fx.max)}` : n(fx.central)}${esc(u.slice(1))}`;
  } else t = `${par ? `${numFx(fx.min)} a ${numFx(fx.max)}` : numFx(fx.central)}${u ? ` ${esc(u)}` : ''}`;
  return fx.periodo ? `${t} · ${esc(fx.periodo)}` : t;
}
// "ROI equivalente" só quando a faixa não está em % (senão repetiria).
function roiPctTxt(fx) {
  if (!fx || !finito(fx.roiPctMin) || !finito(fx.roiPctMax) || String(fx.unidade || '').trim().startsWith('%')) return '';
  const s = (v) => { const r = Math.round(v); return `${r > 0 ? '+' : r < 0 ? MENOS : ''}${Math.abs(r)}%`; };
  return `ROI equivalente: ${s(fx.roiPctMin)} a ${s(fx.roiPctMax)}`;
}
// Diferença em pontos percentuais, já entre valores arredondados.
function difPP(d) {
  if (d === 0) return 'igual à';
  const n = Math.abs(d);
  return `${n} ${n === 1 ? 'ponto percentual' : 'pontos percentuais'} ${d > 0 ? 'acima' : 'abaixo'}`;
}

// Quantas linhas um texto ocupa numa coluna de ~porLinha caracteres
// (estimativa por palavras, só para pesar a paginação).
function linhasTexto(txt, porLinha) {
  let linhas = 1;
  let atual = 0;
  for (const w of String(txt).split(/\s+/).filter(Boolean)) {
    if (atual && atual + 1 + w.length > porLinha) { linhas += 1; atual = w.length; } else atual += (atual ? 1 : 0) + w.length;
  }
  return linhas;
}

// Divide a lista em páginas pelo peso de cada item, com o menor número de
// páginas que a capacidade permite e o peso o mais parecido possível entre
// elas (com peso 1 e capacidade 7: 8 escolas → 4 + 4).
function paginar(lista, peso, capacidade) {
  if (!lista.length) return [[]];
  const pesos = lista.map(peso);
  const gulosa = (cap) => {
    const out = [[]];
    let soma = 0;
    lista.forEach((x, i) => {
      if (out[out.length - 1].length && soma + pesos[i] > cap + 1e-9) { out.push([]); soma = 0; }
      out[out.length - 1].push(x);
      soma += pesos[i];
    });
    return out;
  };
  const k = gulosa(capacidade).length;
  let lo = Math.max(...pesos);
  let hi = Math.max(capacidade, lo);
  for (let i = 0; i < 40; i += 1) {
    const meio = (lo + hi) / 2;
    if (gulosa(meio).length <= k) hi = meio; else lo = meio;
  }
  return gulosa(hi);
}

// Quem cabe abaixo do limite do selo "amostra limitada", por extenso: com o
// limite de 3 respostas, "uma ou duas pessoas" (protecao.js, limiteAmostra).
const POR_EXTENSO = ['zero', 'uma', 'duas', 'três', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove', 'dez'];
function pessoasAbaixoDe(limite) {
  const max = Number.isInteger(limite) ? limite - 1 : NaN;
  if (!(max >= 1)) return 'poucas pessoas';
  if (max === 1) return 'uma única pessoa';
  if (max === 2) return 'uma ou duas pessoas';
  return `até ${POR_EXTENSO[max] || max} pessoas`;
}
const NUM_EXTENSO = ['zero', 'uma', 'duas', 'três', 'quatro', 'cinco'];
const quantas = (n) => NUM_EXTENSO[n] || String(n);
// Marca da régua a menos disto (% da largura) de uma ponta fica ancorada
// pelo lado de dentro, para o rótulo não encostar no da ponta (3,75 e 4).
const REGUA_PERTO_DA_PONTA = 12;

// ------------------------------------------------------------------ gerador

function gerarHtml(V, { ajustes = {}, recursos = {}, retratoEm = null } = {}) {
  const LOGO_CAIXA = recursos.logoCaixa || null;
  const LOGO_ALUN = recursos.logoAlun || null;
  const marcas = (classe) =>
    `<div class="${classe}">${LOGO_CAIXA ? `<img class="logo-caixa" src="${esc(LOGO_CAIXA)}" alt="Caixa"><i class="sep"></i>` : ''}${
      LOGO_ALUN ? `<img class="logo-alun" src="${esc(LOGO_ALUN)}" alt="Alun Business">` : '<span class="logo-alun-txt">Alun Business</span>'}</div>`;
  // Escala da regra de pontuação congelada na sessão. Sem ela não há como
  // classificar nem arredondar sem adivinhar a regra: melhor falhar do que
  // imprimir um relatório com a régua de outra sessão.
  const E = V.escala;
  const REGRA = obterRegra(E && E.pontuacao);
  if (!REGRA) throw new TypeError('relatório: VISAO sem escala de pontuação registrada (VISAO.escala.pontuacao)');
  const med = (v) => dec(mediaExibicao(v, REGRA), 2);
  const ESC_MIN = numFx(E.minimo);
  const ESC_MAX = numFx(E.maximo);
  const CORTES_TXT = E.cortes.map(corteTxt);
  const FAIXA_DO_NIVEL = Object.fromEntries(E.faixas.map((f) => [f.nivel, f.texto]));
  // Média com pesos entre as dimensões (pont-v2). "Ponderada", neste produto,
  // já quer dizer "pelo número de respondentes": aqui é sempre "com pesos".
  const COM_PESOS = E.comPesos === true;
  // Peso da dimensão na média geral: o da coluna da VISAO (o mesmo de
  // escala.pesos).
  const pesoCol = (c) => (finito(c.peso) ? c.peso : (E.pesos || {})[c.codigo]);
  const pesoTxt = (c) => `peso${NBSP}${numFx(pesoCol(c))}`;
  const N = Object.fromEntries(V.niveis.map((n) => [n.nivel, n]));
  const TITULO_Q = Object.fromEntries(V.dimensoes.colunas.map((c) => [c.codigo, c.titulo]));
  const COLUNA_Q = Object.fromEntries(V.dimensoes.colunas.map((c) => [c.codigo, c]));
  const CODIGOS = V.dimensoes.colunas.map((c) => c.codigo);
  const ESCOLAS = V.escolas.filter((e) => e.status === 'elegivel');
  const nEscolas = ESCOLAS.length;
  const P = V.pulso;
  const caixaRec = V.recomendacoes && V.recomendacoes.caixa;
  const caixaRoi = V.roi && V.roi.caixa;
  const M = (V.roi && V.roi.modelo) || {};
  const numerico = M.numerico === true;
  const nominal = V.sessao.modo === 'nominal';
  const data = dataExtenso(V.sessao.data);
  const limiteAmostra = V.sessao.amostraLimitadaAbaixoDe;
  const serieCaixa = V.benchmark.series.find((s) => s.id === 'caixa');
  const seriesOk = V.benchmark.series.filter((s) => Array.isArray(s.percentuais));
  const ag = V.benchmark.agrupado;
  const temRef = (id) => seriesOk.some((s) => s.id === id) && ag && finito(ag.baixo[id]);
  const rotuloDe = Object.fromEntries(V.escolas.map((e) => [e.chave, e.rotulo]));
  const qTitulo = (c) => `${esc(c)} ${esc(TITULO_Q[c])}`;
  const semDados = !P.respostas || !P.nivel || !serieCaixa || !Array.isArray(serieCaixa.percentuais) || !caixaRec || !caixaRoi;
  // Parcial só enquanto a coleta está aberta: encerrada e arquivada são o
  // resultado final (arquivar vem do encerramento).
  const parcial = V.sessao.status === 'aberta' || V.sessao.status === 'rascunho';
  const demo = V.sessao.demo === true;
  // "dados até": o encerramento da coleta (ou a geração, se ainda aberta);
  // "gerado em": a hora desta exportação.
  const dh = dataHora(retratoEm || V.atualizadoEm);
  const gerado = dataHora(V.atualizadoEm);
  const nQ = CODIGOS.length;
  const faixaQ = nQ ? `${CODIGOS[0]} a ${CODIGOS[nQ - 1]}` : '';
  // Práticas com salvaguarda própria (as de IA), pelo catálogo congelado.
  const COM_SALVAGUARDA = new Set((V.catalogo || []).filter((p) => p.salvaguarda).map((p) => p.id));
  // "Outras" agrupa escolas diversas: no modo nominal fica nas tabelas e no
  // mapa, sem ficha própria. No anônimo nada a distingue (dar ou tirar a
  // ficha de um código revelaria qual código é o grupo), então todas as
  // escolas com respostas têm ficha.
  const ESCOLAS_FICHA = ESCOLAS.filter((e) => !(nominal && e.chave === ESCOLA_OUTRAS_ID));
  const porPagina = { escolas: (ajustes.porPagina || {}).escolas ?? ESCOLAS_POR_PAGINA, mapa: (ajustes.porPagina || {}).mapa ?? ESCOLAS_POR_PAGINA };
  const nivelFicha = (chave) => (ajustes.fichas || {})[chave] || 0;

  // Escolas em texto: no anônimo, "Escola A" / "Escolas A, C e F"; no
  // nominal, os nomes cadastrados separados por ponto e vírgula (os próprios
  // nomes já têm vírgula e "e").
  const nomesEscolas = (lista) => {
    if (!lista.length) return '';
    if (!nominal) return `${lista.length === 1 ? 'Escola' : 'Escolas'}${NBSP}${juntarE(lista.map((e) => esc(e.chave)))}`;
    return lista.map((e) => esc(e.rotulo)).join('; ');
  };
  const chipEscola = (chave) => `<span class="chip-esc">${esc(chave)}</span>`;

  const nivelChip = (nivel, extra = '') =>
    `<span class="chip-nivel" style="background:${RAMPA[nivel - 1]};color:${TINTA_SOBRE[nivel - 1]}">Nível ${nivel}${extra}</span>`;

  // Barra de distribuição 100% empilhada (níveis 1–4, rampa ordinal). Nas
  // barras compactas o número sai em texto embaixo, com o nível, para a cor
  // nunca ser o único sinal; na barra alta, dentro do segmento.
  function barraDistribuicao(pcts, { alta = false } = {}) {
    const partes = pcts
      .map((p, i) => ({ p, i }))
      .filter((x) => x.p > 0)
      .map((x) => {
        const txt = alta && x.p >= 8 ? `<span>${pct(x.p)}</span>` : '';
        return `<div class="seg" style="flex:${x.p} 1 0;background:${RAMPA[x.i]};color:${TINTA_SOBRE[x.i]}">${txt}</div>`;
      })
      .join('');
    const barra = `<div class="dist${alta ? ' dist--alta' : ''}">${partes}</div>`;
    if (alta) return barra;
    const texto = pcts.map((p, i) => ({ p, i })).filter((x) => x.p > 0).map((x) => `<span>N${x.i + 1}${NBSP}${pct(x.p)}</span>`).join('');
    return `${barra}<p class="dist-txt">${texto}</p>`;
  }

  // Média na escala da sessão (do mínimo ao máximo), com as marcas dos
  // cortes da regra. Serve à média geral e à média de cada dimensão: a régua
  // é a mesma para as duas.
  const pos = (v) => ((Math.max(E.minimo, Math.min(E.maximo, v)) - E.minimo) / (E.maximo - E.minimo)) * 100;
  const CORTES_HTML = E.cortes.map((c) => `<i class="corte" style="left:${pos(c)}%"></i>`).join('');
  function barraMedia(m, { marcador = null, fina = false, neutro = false } = {}) {
    const nivel = nivelDaMedia(m, REGRA);
    const marca = marcador == null ? '' : `<i class="marcador" style="left:${pos(marcador)}%"></i>`;
    return `<div class="escala${fina ? ' escala--fina' : ''}">
    ${CORTES_HTML}
    <div class="preench${neutro ? ' preench--neutro' : ''}" style="width:${pos(m)}%;${neutro ? '' : `background:${RAMPA[nivel - 1]}`}"></div>${marca}
  </div>`;
  }
  const REGUA_HTML = `<div class="regua"><span style="left:0">${ESC_MIN}</span>${E.cortes
    .map((c, i) => {
      const p = pos(c);
      const ancora = p > 100 - REGUA_PERTO_DA_PONTA ? ';transform:translateX(-100%)' : p < REGUA_PERTO_DA_PONTA ? ';transform:none' : '';
      return `<span style="left:${pctCss(p)}%${ancora}">${CORTES_TXT[i]}</span>`;
    })
    .join('')}<span style="left:100%">${ESC_MAX}</span></div>`;
  const reguaEscala = () => REGUA_HTML;
  const legendaNiveis = (pcts = null, compacta = false) =>
    `<div class="legenda${compacta ? ' legenda--compacta' : ''}">${[1, 2, 3, 4]
      .map((n) => `<span><i style="background:${RAMPA[n - 1]}"></i>N${n} ${esc(N[n].nome)}${pcts ? ` <b>${pct(pcts[n - 1])}</b>` : ''}</span>`)
      .join('')}</div>`;
  const legMarcador = (txt) => `<span class="leg-marc"><i></i>${txt}</span>`;

  // Empates na fronteira de uma seleção (destaques ou prioridades): códigos
  // que ficaram de fora com a mesma média do último escolhido.
  function empates(medias, escolhidos, elegivel = () => true) {
    if (!escolhidos.length) return null;
    const ultimo = escolhidos[escolhidos.length - 1];
    const m = medias[ultimo];
    const fora = CODIGOS.filter((c) => !escolhidos.includes(c) && elegivel(c) && Math.abs(medias[c] - m) < 1e-9);
    return fora.length ? { media: m, codigos: [...escolhidos.filter((c) => Math.abs(medias[c] - m) < 1e-9), ...fora].sort() } : null;
  }
  // Os grupos de empate juntos por média ("Q01, Q02 e Q04 (2,50); Q07 e Q08 (3,00)").
  function empatesTexto(grupos) {
    const porMedia = new Map();
    for (const g of grupos.filter(Boolean)) {
      const k = g.media.toFixed(9);
      if (!porMedia.has(k)) porMedia.set(k, { media: g.media, cods: new Set() });
      g.codigos.forEach((c) => porMedia.get(k).cods.add(c));
    }
    const partes = [...porMedia.values()].sort((a, b) => a.media - b.media).map((x) => `${juntarE([...x.cods].sort().map(esc))} (${med(x.media)})`);
    return partes.length ? partes.join('; ') : null;
  }
  // Grupos de empate de um conjunto de médias, destaques e prioridades.
  const gruposEmpate = (medias, d, prioridades) => [
    empates(medias, d.frageis),
    empates(medias, d.fortes, (c) => !d.frageis.includes(c)),
    empates(medias, prioridades.map((p) => p.dimensao), (c) => medias[c] < E.corteRecomendacao),
  ];
  // Destaques que de fato se distinguem: um "mais forte" com a mesma média de
  // um "mais frágil" (dimensões empatadas) fica sem marca dos dois lados.
  function destaquesVisiveis(medias, d) {
    const maxFragil = Math.max(...d.frageis.map((c) => medias[c]));
    const minForte = Math.min(...d.fortes.map((c) => medias[c]));
    return {
      fortes: d.fortes.filter((c) => medias[c] > maxFragil + 1e-9),
      frageis: d.frageis.filter((c) => medias[c] < minForte - 1e-9),
    };
  }

  // Prioridades em texto corrido, agrupadas por nível-alvo; dimensões já no
  // nível 4 viram "consolidar".
  function prioridadesEmTexto(prioridades) {
    const grupos = [];
    for (const p of prioridades) {
      const consolidar = p.nivelDimensao >= 4;
      const chave = consolidar ? 'c' : `a${p.alvo}`;
      let g = grupos.find((x) => x.chave === chave);
      if (!g) grupos.push((g = { chave, consolidar, alvo: p.alvo, itens: [], dias: [] }));
      g.itens.push(qTitulo(p.dimensao));
      if (!g.dias.includes(p.horizonteDias)) g.dias.push(p.horizonteDias);
    }
    const dias = (g) => `${juntarE(g.dias.map(String))} dias`;
    if (grupos.length === 1) {
      const g = grupos[0];
      return g.consolidar
        ? `consolidar ${juntarE(g.itens)} no nível 4, com ações de ${dias(g)}`
        : `levar ${juntarE(g.itens)} ao nível ${g.alvo}, com ações de ${dias(g)}`;
    }
    // O verbo só se repete quando muda ("levar X ao nível 2 (30 dias) e Y ao nível 3").
    return juntarE(grupos.map((g, i) => {
      const verbo = g.consolidar ? 'consolidar' : 'levar';
      const antes = i > 0 && grupos[i - 1].consolidar === g.consolidar;
      const resto = g.consolidar ? `${juntarE(g.itens)} no nível 4 (${dias(g)})` : `${juntarE(g.itens)} ao nível ${g.alvo} (${dias(g)})`;
      return antes ? resto : `${verbo} ${resto}`;
    }));
  }

  // Valor do nível (Caixa ou escola), sem faixa quando o modelo não é
  // numérico e sem "nível 5" no nível 4.
  function valorEmTexto(roi) {
    const fa = numerico ? faixaTxt(roi.faixaAtual) : null;
    const atual = `no nível ${roi.nivel}, o valor típico é ${esc(roi.valorAtual.toLowerCase())}${fa ? ` (${fa})` : ''}`;
    if (typeof roi.proximo === 'string') return `${atual}; como o nível 4 é o último da escala, o próximo passo é ${esc(roi.proximo.toLowerCase())}`;
    const fp = numerico ? faixaTxt(roi.faixaProxima) : null;
    return `${atual}; no nível ${roi.proximo.nivel}, ${esc(roi.proximo.potencial.toLowerCase())}${fp ? ` (${fp})` : ''}`;
  }

  // Premissas do modelo de valor: as do modelo ou, se ele não tiver, as de
  // cada nível (modelos cadastrados no admin), agrupando as iguais.
  function premissasTxt() {
    if (!numerico) return null;
    if (Array.isArray(M.premissas) && M.premissas.length) return M.premissas.map(esc).join(' ');
    const grupos = new Map();
    for (const s of (V.roi && V.roi.estagios) || []) {
      const t = s.faixa && typeof s.faixa.premissas === 'string' && s.faixa.premissas.trim();
      if (!t) continue;
      if (!grupos.has(t)) grupos.set(t, []);
      grupos.get(t).push(s.nivel);
    }
    if (!grupos.size) return null;
    return [...grupos].map(([t, ns]) => (grupos.size === 1 ? esc(t) : `${ns.length > 1 ? 'Níveis' : 'Nível'} ${juntarE(ns.map(String))}: ${esc(t)}`)).join(' ');
  }
  const PREMISSAS = premissasTxt();

  // ------------------------------------------------------------ páginas
  // Cada página é uma função (número, total) → HTML; a numeração sai no fim,
  // quando já se sabe quantas páginas há.

  const retratoCurto = dh ? (dh.iso === String(V.sessao.data || '').slice(0, 10) ? `dados até ${dh.hora}` : `dados até ${dh.dia}, ${dh.hora}`) : null;
  const rodapeTxt = [
    'Diagnóstico de Maturidade em Educação Corporativa · Relatório consolidado',
    data ? `Sessão de ${data}${retratoCurto ? `, ${retratoCurto}` : ''}` : retratoCurto,
    parcial ? 'resultados parciais' : null,
    demo ? 'sessão de demonstração' : null,
    nominal ? 'Escolas pelo nome (modo nominal)' : 'Escolas por código (modo anônimo)',
  ].filter(Boolean).join(' · ');

  const pagina = (conteudo, { secao, titulo, subtitulo = '', classe = '', tipo = '', ajuste = '' }) => {
    const f = (num, total) => `<section class="pag ${classe}" data-tipo="${tipo}"${ajuste ? ` data-ajuste="${esc(ajuste)}"` : ''}>
  <header class="topo">
    ${marcas('topo-marcas')}
    <div class="topo-secao">${esc(secao)}</div>
  </header>
  <div class="cab${titulo.length > 58 ? ' cab--longo' : ''}"><h1>${esc(titulo)}</h1>${subtitulo ? `<p class="sub">${subtitulo}</p>` : ''}</div>
  <div class="corpo">${conteudo}</div>
  <footer class="rodape"><span>${esc(rodapeTxt)}</span><span>${num} / ${total}</span></footer>
</section>`;
    f.tipo = tipo;
    return f;
  };

  function capa() {
    const quando = data ? `${data}${retratoCurto ? `, ${retratoCurto}` : ''}` : retratoCurto;
    const meta = [
      quando,
      P.respostas ? plural(P.respostas, 'resposta válida', 'respostas válidas') : 'nenhuma resposta válida',
      nEscolas ? plural(nEscolas, 'escola temática', 'escolas temáticas') : null,
    ].filter(Boolean).join(' · ');
    const estados = [
      parcial ? '<p class="capa-estado"><b>Resultados parciais.</b> A sessão ainda não estava encerrada quando este relatório foi gerado.</p>' : '',
      demo ? '<p class="capa-estado"><b>Sessão de demonstração.</b> Os dados são fictícios.</p>' : '',
    ].join('');
    const f = () => `<section class="pag capa" data-tipo="capa">
  <div class="capa-planos"><i class="p1"></i><i class="p2"></i><i class="p3"></i></div>
  ${marcas('capa-marcas')}
  <div class="capa-texto">
    <p class="kicker">Relatório consolidado da sessão</p>
    <h1>Diagnóstico de Maturidade em Educação Corporativa</h1>
    <p class="capa-sessao">${esc(V.sessao.titulo || '')}</p>
    <p class="capa-meta">${meta}</p>
    ${estados}
  </div>
  <div></div>
  <p class="capa-real">Realização Alun Business · ${esc(V.modeloMaturidade.fonte)}</p>
</section>`;
    f.tipo = 'capa';
    return f;
  }

  // Sessão sem nenhuma resposta válida: o relatório diz isso e não inventa
  // médias, níveis nem recomendações.
  function semRespostas() {
    const conf = V.escolas.map((e) => `<li>${esc(e.rotulo)}</li>`).join('');
    const conteudo = `
  <div class="sem-dados">
    <p>Não há respostas válidas nesta sessão. Por isso o relatório não traz médias, níveis, comparações nem recomendações.</p>
    ${conf ? `<h3>Escolas configuradas</h3><ul class="notas">${conf}</ul>` : ''}
  </div>`;
    return pagina(conteudo, { secao: 'Resumo executivo', titulo: 'Sessão sem respostas válidas', subtitulo: 'Nada a consolidar até agora.', tipo: 'resumo' });
  }

  function resumo() {
    const d = V.dimensoes.destaquesCaixa;
    const dims = V.dimensoes.caixa;
    const dv = destaquesVisiveis(dims, d);
    const listaQ = (cs) => juntarE(cs.map((c) => `${qTitulo(c)} (${med(dims[c])})`));
    const porNivel = [4, 3, 2, 1].map((n) => ({ n, escolas: ESCOLAS.filter((e) => e.nivel === n) })).filter((x) => x.escolas.length);
    // Com muitas escolas ou nomes longos, só as contagens (lista na página 5).
    const listar = nominal ? nEscolas <= 6 && ESCOLAS.reduce((s, e) => s + String(e.rotulo).length, 0) <= 240 : nEscolas <= 10;
    const partesNivel = porNivel.map((x, i) => {
      const qtd = i === 0 ? plural(x.escolas.length, 'escola', 'escolas') : String(x.escolas.length);
      return `<b>${qtd} no nível ${x.n}</b>${listar ? ` (${nomesEscolas(x.escolas)})` : ''}`;
    });
    let amplitude = '';
    if (nEscolas >= 2) {
      const ms = ESCOLAS.map((e) => ({ e, m: mediaExibicao(e.media, REGRA) }));
      const min = Math.min(...ms.map((x) => x.m));
      const max = Math.max(...ms.map((x) => x.m));
      const todasLimitadas = ESCOLAS.every((e) => e.amostraLimitada);
      if (max - min < 1e-9) amplitude = ` Todas as escolas têm média ${dec(min)}.`;
      else {
        const quem = (lista) => (nominal && lista.length > 1 ? plural(lista.length, 'escola', 'escolas') : nomesEscolas(lista));
        const lo = ms.filter((x) => x.m - min < 1e-9).map((x) => x.e);
        const hi = ms.filter((x) => max - x.m < 1e-9).map((x) => x.e);
        amplitude = ` As médias das escolas vão de ${dec(min)} (${quem(lo)}) a ${dec(max)} (${quem(hi)}).`;
        const limLo = lo.some((e) => e.amostraLimitada);
        const limHi = hi.some((e) => e.amostraLimitada);
        if (!todasLimitadas && (limLo || limHi)) amplitude += ` Há escola com amostra limitada ${limLo && limHi ? 'nas duas pontas' : limLo ? 'na menor média' : 'na maior média'}.`;
      }
      if (todasLimitadas) amplitude += ` Todas as escolas têm amostra limitada (menos de ${limiteAmostra} respostas).`;
    }
    const leituras = [
      `<b>Na percepção dos participantes, a Caixa está no nível ${P.nivel}, ${esc(N[P.nivel].nome)}</b>: ${COM_PESOS ? 'média com pesos' : 'média'} ${med(P.media)} de ${ESC_MAX}, com ${plural(P.respostas, 'resposta', 'respostas')} de ${plural(nEscolas, 'escola', 'escolas')}. O nível descreve como as pessoas percebem a educação corporativa da Caixa hoje; não é auditoria.`,
    ];
    if (ag && finito(ag.baixo.caixa)) {
      const refs = [['br', 'na amostra Brasil'], ['eua', 'na referência EUA']]
        .filter(([id]) => temRef(id))
        .map(([id, r], i) => (i === 0 ? `${r} são ${pct(ag.baixo[id])}` : `${r}, ${pct(ag.baixo[id])}`));
      leituras.push(`<b>${pct(ag.baixo.caixa)} das pessoas ficaram nos níveis 1 e 2.</b>${refs.length ? ` ${juntarE(refs).replace(/^./, (c) => c.toUpperCase())} (comparação contextual; fontes na página 4).` : ''}`);
    }
    const partesD = [
      dv.fortes.length ? `<b>Mais fortes:</b> ${listaQ(dv.fortes)}.` : null,
      dv.frageis.length ? `<b>Mais frágeis:</b> ${listaQ(dv.frageis)}.` : null,
    ].filter(Boolean);
    if (!partesD.length) partesD.push('<b>Sem destaques:</b> as médias das dimensões estão empatadas.');
    const empC = empatesTexto(gruposEmpate(dims, d, caixaRec.prioridades));
    if (empC) partesD.push(`<span class="empate">Empate de médias: ${empC}; nos destaques e nas prioridades, o desempate segue a ordem dos códigos.</span>`);
    leituras.push(partesD.join(' '));
    leituras.push(`<span data-item="niveis">${juntarE(partesNivel)}${listar ? '' : ' (lista por escola na página 5)'}.${amplitude}</span>`);
    if (caixaRec.prioridades.length) leituras.push(`<b>Próximo passo sugerido:</b> ${prioridadesEmTexto(caixaRec.prioridades)}.`);
    leituras.push(`<b>Potencial de valor:</b> ${valorEmTexto(caixaRoi)}. ${numerico ? 'São referências do modelo de valor, não resultado da Caixa.' : `${esc(M.aviso)}.`}`);

    const mi = P.mediaIgualitaria;
    const limitadas = ESCOLAS.filter((e) => e.amostraLimitada).length;
    const kpi3 = mi
      ? `<div class="kpi"><p class="kpi-rot">Média das escolas com respostas</p><p class="kpi-num kpi-num--m">${med(mi.valor)}</p><p class="kpi-nota">Peso igual por escola, em ${plural(mi.escolas, 'escola', 'escolas')}, qualquer que seja o número de respostas.</p></div>`
      : `<div class="kpi"><p class="kpi-rot">Escolas com amostra limitada</p><p class="kpi-num kpi-num--m">${limitadas}</p><p class="kpi-nota">Menos de ${limiteAmostra} respostas.</p></div>`;
    const kpiVar = P.respostas >= 2 && finito(P.desvioPadrao)
      ? `<p class="kpi-num kpi-num--m">${dec(P.desvioPadrao)}</p><p class="kpi-nota">Desvio padrão das médias individuais, na escala de ${ESC_MIN} a ${ESC_MAX}.</p>`
      : '<p class="kpi-num kpi-num--m">—</p><p class="kpi-nota">Precisa de ao menos 2 respostas.</p>';
    const notasPe = [
      temRef('br') || temRef('eua')
        ? `Benchmarks: ${seriesOk.filter((s) => s.id !== 'caixa' && temRef(s.id)).map((s) => esc(s.rotulo)).join('; ')}. A comparação é contextual (página 4).`
        : null,
    ].filter(Boolean);
    const conteudo = `
  <div class="resumo">
    <div class="kpis">
      <div class="kpi kpi--destaque">
        <p class="kpi-rot">Maturidade média da Caixa</p>
        <p class="kpi-num">${med(P.media)}<small> de ${ESC_MAX}</small></p>
        ${nivelChip(P.nivel, ` · ${esc(N[P.nivel].nome)}`)}
        <div class="kpi-escala">${barraMedia(P.media, { neutro: true })}${reguaEscala()}</div>
        <p class="kpi-nota">${COM_PESOS ? 'Média com pesos de todas as respostas (cada pessoa conta uma vez). Pesos das dimensões na página 3.' : 'Média de todas as respostas (cada pessoa conta uma vez).'}</p>
      </div>
      <div class="kpi-grade">
        <div class="kpi"><p class="kpi-rot">Respostas válidas</p><p class="kpi-num kpi-num--m">${P.respostas}</p></div>
        <div class="kpi"><p class="kpi-rot">Escolas com respostas</p><p class="kpi-num kpi-num--m">${P.escolasComRespostas}<small> de ${P.escolasConfiguradas}</small></p></div>
        ${kpi3}
        <div class="kpi"><p class="kpi-rot">Variação entre as pessoas</p>${kpiVar}</div>
      </div>
    </div>
    <div class="leituras">
      <h2>Principais leituras</h2>
      <ol>${leituras.map((l) => `<li>${l}</li>`).join('')}</ol>
      <h3>Distribuição das pessoas por nível (Caixa)</h3>
      ${barraDistribuicao(serieCaixa.percentuais, { alta: true })}
      ${legendaNiveis(serieCaixa.percentuais)}
      <p class="nota">${P.respostas === 1 ? 'Nível da média da única pessoa que respondeu.' : `Percentual das ${P.respostas} pessoas, pelo nível da média de cada uma.`}</p>
      ${notasPe.length ? `<p class="nota nota--pe">${notasPe.join(' ')}</p>` : ''}
    </div>
  </div>`;
    return pagina(conteudo, { secao: 'Resumo executivo', titulo: 'Onde os participantes situam a Caixa hoje', subtitulo: 'Percepções dos representantes das escolas temáticas presentes na sessão.', tipo: 'resumo' });
  }

  // "Como a nota é calculada", escrito pela escala da sessão. Com pesos, os
  // grupos saem das colunas (do maior peso para o menor); o código entre
  // parênteses separa os títulos que já têm vírgula e "e".
  function comoCalcula() {
    const abre = `Cada participante responde a ${nQ} perguntas, uma por dimensão, escolhendo a alternativa que descreve a prática real da sua escola.`;
    const fecha = 'A média de uma escola considera todas as respostas dela; a da Caixa, todas as respostas da sessão.';
    if (!COM_PESOS) {
      return `${abre} Cada alternativa vale de ${ESC_MIN} a ${ESC_MAX} e todas as dimensões têm o mesmo peso. A média de ${ESC_MIN} a ${ESC_MAX} define o nível, com cortes em ${juntarE(CORTES_TXT)}. ${fecha}`;
    }
    const porPeso = new Map();
    for (const c of V.dimensoes.colunas) {
      const p = pesoCol(c);
      if (!porPeso.has(p)) porPeso.set(p, []);
      porPeso.get(p).push(c);
    }
    const pesos = [...porPeso.keys()].sort((a, b) => b - a);
    const extenso = (n) => POR_EXTENSO[n] || String(n);
    const frases = pesos.map((p, i) => {
      const cols = porPeso.get(p);
      if (i > 0 && i === pesos.length - 1) return cols.length === 1 ? `A outra tem peso ${numFx(p)}.` : `As outras ${extenso(cols.length)} têm peso ${numFx(p)}.`;
      return `${juntarE(cols.map((c) => `${esc(c.titulo)} (${esc(c.codigo)})`))} ${cols.length === 1 ? 'tem' : 'têm'} peso ${numFx(p)}.`;
    });
    const inicios = juntarE(E.cortes.map((c, i) => `o nível ${i + 2} ${i === 0 ? 'começa em' : 'em'} ${CORTES_TXT[i]}`));
    return `${abre} Cada alternativa vale de ${ESC_MIN} a ${ESC_MAX}. A nota geral é a média das ${extenso(nQ)} dimensões com pesos. ${frases.join(' ')} ${inicios.replace(/^./, (c) => c.toUpperCase())}. ${fecha}`;
  }

  function modelo() {
    const degraus = V.niveis
      .map(
        (n) => `<div class="degrau degrau--${n.nivel}">
      <div class="degrau-num" style="background:${RAMPA[n.nivel - 1]};color:${TINTA_SOBRE[n.nivel - 1]}">${n.nivel}</div>
      <h3>${esc(n.nome)}</h3>
      <p class="degrau-foco">${esc(n.foco)}</p>
      <p class="degrau-car">${esc(n.caracteristica)}</p>
      <p class="degrau-faixa">Média de ${esc(FAIXA_DO_NIVEL[n.nivel])}</p>
    </div>`,
      )
      .join('');
    const conteudo = `
  <div class="modelo">
    <div class="escada">${degraus}</div>
    <div class="modelo-pe">
      <div class="como">
        <h3>Como a nota é calculada</h3>
        <p>${comoCalcula()}</p>
      </div>
      <div class="dims-lista">
        <h3>As ${nQ} dimensões</h3>
        <ol>${V.dimensoes.colunas.map((c) => `<li><b>${esc(c.codigo)}</b> ${esc(c.titulo)}</li>`).join('')}</ol>
      </div>
      <div class="tese"><p class="tese-rot">A tese do diagnóstico</p><blockquote class="paradigma">${esc(V.modeloMaturidade.paradigma)}</blockquote></div>
    </div>
    <p class="fonte">${esc(V.modeloMaturidade.fonte)}. Nomes e focos dos níveis adaptados ao contexto das escolas temáticas; não é o instrumento original do autor.</p>
  </div>`;
    return pagina(conteudo, { secao: 'O modelo', titulo: 'Quatro níveis de maturidade', subtitulo: 'A régua usada em todo o relatório.', tipo: 'modelo' });
  }

  function benchmark() {
    const series = seriesOk;
    const refsOk = series.filter((s) => s.id !== 'caixa');
    const max = Math.max(...series.flatMap((s) => s.percentuais));
    // O teto é múltiplo do passo, para a última linha da grade ser o teto.
    const passo = max > 60 ? 20 : 10;
    const teto = Math.max(10, Math.ceil(max / passo) * passo);
    const grade = [];
    for (let v = 0; v <= teto; v += passo) grade.push(v);
    const grupos = [0, 1, 2, 3]
      .map(
        (i) => `<div class="cg">
      <div class="cg-cols">${series
        .map(
          (s) => `<div class="cg-col"><div class="cg-barra" data-pct="${s.percentuais[i]}" style="height:${(s.percentuais[i] / teto) * 100}%;background:${SERIE[s.id]}"><span class="cg-val">${pct(s.percentuais[i])}</span></div></div>`,
        )
        .join('')}</div>
      <div class="cg-rot"><b>Nível ${i + 1}</b><span>${esc(N[i + 1].nome)}</span></div>
    </div>`,
      )
      .join('');
    const gradeHtml = grade.map((v) => `<span class="cg-linha" style="bottom:${(v / teto) * 100}%"><span>${v}%</span></span>`).join('');
    const temAg = (s) => ag && finito(ag.baixo[s.id]) && finito(ag.alto[s.id]);
    const linhaAg = (s) =>
      `<div class="ag-linha"><span class="ag-rot"><i style="background:${SERIE[s.id]}"></i>${esc(s.rotulo)}</span>
      <div class="ag-barra">${ag.baixo[s.id] > 0 ? `<div class="ag-baixo" style="flex:${ag.baixo[s.id]} 1 0"><span>${pct(ag.baixo[s.id])}</span></div>` : ''}${ag.alto[s.id] > 0 ? `<div class="ag-alto" style="flex:${ag.alto[s.id]} 1 0"><span>${pct(ag.alto[s.id])}</span></div>` : ''}</div></div>`;
    const comp = [
      temRef('br') ? `${difPP(pctN(ag.alto.caixa) - pctN(ag.alto.br))} da amostra Brasil (${pct(ag.alto.br)})` : null,
      temRef('eua') ? `${difPP(pctN(ag.alto.caixa) - pctN(ag.alto.eua))} da referência EUA (${pct(ag.alto.eua)})` : null,
    ].filter(Boolean);
    const faltam = V.benchmark.series.filter((s) => !Array.isArray(s.percentuais)).map((s) => esc(s.rotulo));
    const conteudo = `
  <div class="bench">
    <div class="bench-graf">
      <div class="legenda legenda--series">${series.map((s) => `<span><i style="background:${SERIE[s.id]}"></i>${esc(s.rotulo)}${s.id === 'caixa' ? ` (${plural(s.n, 'pessoa', 'pessoas')})` : ''}</span>`).join('')}</div>
      <div class="cg-area" data-teto="${teto}"><div class="cg-grade">${gradeHtml}</div>${grupos}</div>
    </div>
    <div class="bench-lado">
      <h3>Níveis 1 e 2 × níveis 3 e 4</h3>
      <div class="ag-cab"><span><i class="ag-i ag-i--baixo"></i>Níveis 1 + 2</span><span><i class="ag-i ag-i--alto"></i>Níveis 3 + 4</span></div>
      ${series.filter(temAg).map(linhaAg).join('')}
      ${ag && finito(ag.alto.caixa) ? `<p class="leitura">A Caixa tem ${pct(ag.alto.caixa)} das pessoas nos níveis 3 e 4${comp.length ? `: ${juntarE(comp)}` : ''}.</p>` : ''}
      ${faltam.length ? `<p class="nota">Sem dados nesta sessão: ${juntarE(faltam)}.</p>` : ''}
      <h3>Como ler</h3>
      <ul class="notas">${V.benchmark.notas.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
    </div>
  </div>`;
    const titulo = refsOk.length ? series.map((s) => SERIE_CURTA[s.id] || s.rotulo).join(' × ') : 'Distribuição da Caixa por nível';
    const sub = refsOk.length
      ? `Distribuição das pessoas por nível, comparada com ${refsOk.length > 1 ? 'as referências do Brasil e dos EUA' : refsOk[0].id === 'br' ? 'a referência do Brasil' : 'a referência dos EUA'}.`
      : 'Distribuição das pessoas por nível. Não há referências nesta sessão.';
    return pagina(conteudo, { secao: 'Benchmark', titulo, subtitulo: sub, tipo: 'benchmark' });
  }

  const sufixoParte = (i, total) => (total > 1 ? ` (${i + 1}/${total})` : '');

  // Peso de cada escola nas tabelas, em linhas-padrão (medidas no Chrome:
  // 14,5 mm na tabela por escola, 10,1 mm no mapa, com nome de até 2 linhas).
  // Nomes que quebram em mais linhas pesam mais; cabem ~32 caracteres por
  // linha nas duas colunas do modo nominal. O laço de medição corrige o que
  // a estimativa errar.
  const pesoTabela = (e) => {
    if (!nominal) return 1;
    const alt = 5.5 + linhasTexto(e.rotulo, 32) * 3.94 + (e.amostraLimitada ? 4.4 : 0);
    return Math.max(1, alt / 14.5);
  };
  const pesoMapa = (e) => {
    if (!nominal) return 1;
    const alt = linhasTexto(`${e.rotulo}${e.amostraLimitada ? ' †' : ''}`, 32) * 3.36 + 4.1;
    return Math.max(1, alt / 10.1);
  };

  function escolas() {
    const destaquesTxt = (medias, d) => {
      const v = destaquesVisiveis(medias, d);
      if (!v.fortes.length && !v.frageis.length) return '<span>sem destaque (empate)</span>';
      return `${v.fortes.length ? `<span>${TRI_A} ${v.fortes.map(esc).join(' · ')}</span>` : ''}${v.frageis.length ? `<span>${TRI_V} ${v.frageis.map(esc).join(' · ')}</span>` : ''}`;
    };
    const linhaEscola = (e) => {
      if (e.status !== 'elegivel') return `<tr><td class="esc-nome">${esc(e.rotulo)}</td><td colspan="5" class="vazio">Sem respostas</td></tr>`;
      const selo = e.amostraLimitada ? '<span class="selo-amostra">amostra limitada</span>' : '';
      return `<tr>
        <td class="esc-nome">${esc(e.rotulo)}${selo}</td>
        <td class="num">${e.n}</td>
        <td class="esc-media"><div class="media-linha">${barraMedia(e.media, { marcador: P.media })}<b>${med(e.media)}</b></div></td>
        <td>${nivelChip(e.nivel)}<span class="nivel-nome">${esc(N[e.nivel].nome)}</span></td>
        <td class="esc-dist">${barraDistribuicao(e.distribuicao.percentuais)}</td>
        <td class="esc-dest">${destaquesTxt(e.dimensoes, e.destaques)}</td>
      </tr>`;
    };
    const linhaCaixa = `<tr class="linha-caixa"><td class="esc-nome">Caixa (todas as respostas)</td><td class="num">${P.respostas}</td>
        <td class="esc-media"><div class="media-linha">${barraMedia(P.media)}<b>${med(P.media)}</b></div></td>
        <td>${nivelChip(P.nivel)}<span class="nivel-nome">${esc(N[P.nivel].nome)}</span></td>
        <td class="esc-dist">${barraDistribuicao(serieCaixa.percentuais)}</td>
        <td class="esc-dest">${destaquesTxt(V.dimensoes.caixa, V.dimensoes.destaquesCaixa)}</td></tr>`;
    const mi = P.mediaIgualitaria;
    // O motor põe "Outras" sempre por último (outrasPorUltimo); no anônimo a
    // ordem é só a do código.
    const comOutras = nominal && V.escolas.some((e) => e.chave === ESCOLA_OUTRAS_ID);
    const nota = `Escolas em ordem de ${nominal ? `nome${comOutras ? ', com “Outras” por último' : ''}` : 'código'}.${mi ? ` Média das escolas com respostas, com peso igual por escola: ${med(mi.valor)}.` : ''} O selo “amostra limitada” marca escolas com menos de ${limiteAmostra} respostas: os números podem refletir a percepção de ${pessoasAbaixoDe(limiteAmostra)}. Diferenças pequenas entre médias não são evidência robusta; considere o número de respostas e a distribuição. ${COM_PESOS ? 'Nomes e pesos das dimensões' : 'Nomes das dimensões'} na página 3.`;
    const partes = paginar(V.escolas, pesoTabela, porPagina.escolas);
    return partes.map((parte, i) =>
      pagina(
        `
  <table class="tab-escolas${nominal ? ' tab-escolas--nominal' : ''}">
    <thead><tr><th>Escola</th><th class="num">Respostas</th><th class="esc-media">Média de ${ESC_MIN} a ${ESC_MAX} ${legMarcador(`média Caixa ${med(P.media)}`)}</th><th>Nível</th><th>Pessoas por nível</th><th>Mais fortes ${TRI_A} · mais frágeis ${TRI_V}</th></tr>
    <tr class="tr-regua"><th></th><th></th><th class="esc-media">${reguaEscala()}</th><th></th><th></th><th></th></tr></thead>
    <tbody>${parte.map(linhaEscola).join('')}${linhaCaixa}</tbody>
  </table>
  ${legendaNiveis()}
  <p class="nota">${nota}</p>`,
        { secao: 'Maturidade por escola', titulo: `Cada escola na mesma régua${sufixoParte(i, partes.length)}`, subtitulo: `Média de ${ESC_MIN} a ${ESC_MAX}, nível e distribuição das pessoas por nível.`, tipo: 'escolas', ajuste: 'escolas' },
      ),
    );
  }

  function dimensoes() {
    const dc = V.dimensoes.caixa;
    const celula = (m) => {
      const nivel = nivelDaMedia(m, REGRA);
      return `<td class="hm-cel" style="background:${RAMPA[nivel - 1]};color:${TINTA_SOBRE[nivel - 1]}">${med(m)}</td>`;
    };
    const linha = (e) =>
      `<tr><th class="hm-esc">${esc(e.rotulo)}${e.amostraLimitada ? `${NBSP}<span class="ast">†</span>` : ''}<small>${plural(e.n, 'resposta', 'respostas')}</small></th>${CODIGOS.map((c) => celula(e.dimensoes[c])).join('')}<td class="hm-media"><b>${med(e.media)}</b></td></tr>`;
    const d = V.dimensoes.destaquesCaixa;
    const dv = destaquesVisiveis(dc, d);
    const item = (c) => `<li><b>${esc(c)}</b> ${esc(TITULO_Q[c])}<span>${med(dc[c])}</span></li>`;
    const lista = (cs) => (cs.length ? cs.map(item).join('') : '<li class="vazio">Médias empatadas; sem destaque.</li>');
    const empC = empatesTexto(gruposEmpate(dc, d, caixaRec.prioridades));
    const partes = paginar(ESCOLAS, pesoMapa, porPagina.mapa);
    return partes.map((parte, i) =>
      pagina(
        `
  <table class="heatmap${nominal ? ' heatmap--nominal' : ''}">
    <thead><tr><th></th>${CODIGOS.map((c) => `<th class="hm-q"><b>${esc(c)}${COM_PESOS ? ` <i class="hm-peso">${pesoTxt(COLUNA_Q[c])}</i>` : ''}</b><span>${esc(TITULO_Q[c])}</span></th>`).join('')}<th class="hm-q hm-q--media"><b>Média</b><span>${COM_PESOS ? 'geral, com pesos' : 'geral'}</span></th></tr></thead>
    <tbody>${parte.map(linha).join('')}
      <tr class="hm-caixa"><th class="hm-esc">Caixa<small>${plural(P.respostas, 'resposta', 'respostas')}</small></th>${CODIGOS.map((c) => celula(dc[c])).join('')}<td class="hm-media"><b>${med(P.media)}</b></td></tr>
    </tbody>
  </table>
  ${legendaNiveis()}
  <div class="hm-pe">
    <div class="hm-lado"><h3>${TRI_A} Mais fortes na Caixa</h3><ul class="dest">${lista(dv.fortes)}</ul></div>
    <div class="hm-lado"><h3>${TRI_V} Mais frágeis na Caixa</h3><ul class="dest">${lista(dv.frageis)}</ul></div>
    <p class="nota">Cada célula é a média da dimensão naquela escola, colorida pelo nível correspondente.${COM_PESOS ? ` A média geral usa o peso indicado em cada dimensão; por isso não é a média simples das ${POR_EXTENSO[nQ] || nQ} células.` : ''} Destaques: as duas maiores e as três menores médias da Caixa; em empate, vale a ordem dos códigos (${faixaQ}).${empC ? ` Empate de médias na Caixa: ${empC}.` : ''} Diferenças de poucos centésimos não são evidência robusta. † Amostra limitada (menos de ${limiteAmostra} respostas).</p>
  </div>`,
        { secao: 'Dimensões', titulo: `Mapa de calor das ${nQ} dimensões${sufixoParte(i, partes.length)}`, subtitulo: 'Onde cada escola é mais forte e mais frágil.', tipo: 'mapa', ajuste: 'mapa' },
      ),
    );
  }

  function valor() {
    const est = V.roi.estagios;
    const ev = V.modeloMaturidade.evidenciasNivel4;
    // Escolas de cada nível: códigos em chips no anônimo; no nominal, os
    // nomes em linhas (ou a contagem, quando são muitos ou longos).
    const escolasDoNivel = (chaves) => {
      if (!chaves.length) return '<span class="sem">nenhuma escola</span>';
      if (!nominal) return chaves.map(chipEscola).join('');
      const nomes = chaves.map((c) => rotuloDe[c]);
      if (nomes.length <= 3 && nomes.join('').length <= 110) return nomes.map((n) => `<span class="vd-nome">${esc(n)}</span>`).join('');
      return `<span class="vd-nome">${plural(nomes.length, 'escola', 'escolas')}; nomes na página 5</span>`;
    };
    const cols = est
      .map((s) => {
        const aqui = s.nivel === P.nivel;
        const fx = numerico ? faixaTxt(s.faixa) : null;
        const par = s.faixa && finito(s.faixa.min) && finito(s.faixa.max);
        const roiPct = fx ? roiPctTxt(s.faixa) : '';
        const blocoFaixa = fx
          ? `<p class="vd-rot">${par ? 'Faixa de referência' : 'Valor de referência'}</p><p class="vd-faixa">${fx}${roiPct ? `<small>${roiPct}</small>` : ''}${s.faixa.rotuloCalculadora ? `<small class="vd-calc">Na calculadora: “${esc(s.faixa.rotuloCalculadora)}” (nome anterior do nível)</small>` : ''}</p>`
          : '';
        return `<div class="vd vd--${s.nivel}${aqui ? ' vd--aqui' : ''}">
        ${aqui ? '<div class="aqui">Média da Caixa nesta sessão</div>' : ''}
        <div class="vd-cab" style="background:${RAMPA[s.nivel - 1]};color:${TINTA_SOBRE[s.nivel - 1]}"><b>${s.nivel}</b> ${esc(s.nome)}</div>
        <div class="vd-corpo">
          <p class="vd-rot">Natureza do valor</p><p class="vd-pot">${esc(s.potencial)}</p>
          <p class="vd-rot">Evidências típicas</p><p class="vd-ev">${esc(s.evidencias)}</p>
          ${blocoFaixa}
          <div class="vd-base"><p class="vd-rot">Escolas neste nível</p><p class="vd-escolas">${escolasDoNivel(s.escolas)}</p></div>
        </div>
      </div>`;
      })
      .join('');
    const fa = numerico ? faixaTxt(caixaRoi.faixaAtual) : null;
    const prox =
      typeof caixaRoi.proximo === 'string'
        ? `<p>Próximo passo: <b>${esc(caixaRoi.proximo.toLowerCase())}</b>. O nível 4 é o último da escala: não há faixa acima dele.</p>`
        : `<p>No nível ${caixaRoi.proximo.nivel}: <b>${esc(caixaRoi.proximo.potencial)}</b>${numerico && faixaTxt(caixaRoi.faixaProxima) ? ` (${faixaTxt(caixaRoi.faixaProxima)})` : ''}.</p>`;
    const notas = numerico
      ? `<p><b>Fonte:</b> ${esc(M.fonte || M.rotulo || 'modelo de valor publicado')}.${M.modeloOrigem ? ` ${esc(M.modeloOrigem)}.` : ''}</p>
        <p><b>Aviso:</b> ${esc(M.aviso)}</p>
        ${PREMISSAS ? `<p><b>Premissas:</b> ${PREMISSAS}</p>` : ''}
        ${M.referencias && M.referencias.length ? '<p>Referências de retorno usadas pelo modelo: na última página.</p>' : ''}`
      : `<p class="aviso-quali"><b>${esc(M.aviso)}.</b> O modelo de valor desta sessão não tem faixas numéricas publicadas; por isso este relatório mostra só a natureza do valor de cada nível.</p>
        <p>A natureza do valor de cada nível é qualitativa e não é causal: descreve o tipo de resultado que organizações nesse nível costumam demonstrar.</p>`;
    const conteudo = `
  <div class="valor">
    <div class="vd-escada${numerico ? '' : ' vd-escada--quali'}${P.nivel === 4 ? ' vd-escada--n4' : ''}">${cols}</div>
    <div class="valor-pe">
      <div class="valor-caixa">
        <h3>Para a Caixa</h3>
        <p>Na percepção dos participantes, nível ${caixaRoi.nivel}: <b>${esc(caixaRoi.valorAtual)}</b>${fa ? ` (${fa})` : ''}.</p>
        ${prox}
      </div>
      <div class="ev4"><p class="ev4-tit">${esc(ev.titulo)}</p>${ev.itens.map((i) => `<p><b>${esc(i.mult)}</b> ${esc(i.texto)}</p>`).join('')}<p class="ev4-ctx">${esc(ev.contexto)} ${esc(ev.ressalva)}</p><p class="ev4-fonte">Fonte: ${esc(ev.fonte)}.</p></div>
      <div class="valor-notas">${notas}</div>
    </div>
  </div>`;
    const sub = numerico
      ? `Natureza do valor e referências de retorno por nível (${esc(M.rotulo || M.fonte || 'modelo de valor')}). São referências, não o ROI da Caixa.`
      : 'Natureza do valor por nível. Potencial qualitativo, sem estimativa financeira.';
    return pagina(conteudo, { secao: 'Potencial de valor', titulo: 'O que cada nível costuma gerar de valor', subtitulo: sub, tipo: 'valor' });
  }

  // Salvaguardas: a geral e, se houver práticas com IA na página, a de IA
  // nomeando-as.
  function salvaguardas(rec) {
    const comIA = rec.prioridades.filter((p) => p.salvaguardas.length > 1 && p.praticas.length);
    const extras = unicos(comIA.flatMap((p) => p.salvaguardas.slice(1)));
    const ids = unicos(comIA.flatMap((p) => p.praticas.map((x) => x.id)).filter((id) => COM_SALVAGUARDA.has(id)));
    const ia = extras.length ? ` Nas práticas com IA${ids.length ? ` (${juntarE(ids.map(esc))})` : ''}: ${minuscula(extras.map(esc).join(' '))}` : '';
    return `${esc(rec.salvaguarda)}${ia}`;
  }

  function cartaoPrioridade(p, i, { compacto = false } = {}) {
    const praticas = p.praticas.map((x) => `<li><b>${esc(x.id)}</b> ${esc(x.texto)}</li>`).join('');
    const consolidaN4 = p.nivelDimensao >= 4;
    const passo = consolidaN4
      ? `${nivelChip(4)} <span class="consol">consolidar e renovar</span>`
      : `${nivelChip(p.nivelDimensao)} ${SETA} ${nivelChip(p.alvo, ' (alvo)')}${p.consolidacao ? ' <span class="consol">práticas do nível atual</span>' : ''}`;
    // A div das práticas fica mesmo vazia: os cartões da p. 8 alinham as
    // linhas por subgrid (cabeçalho, porquê, práticas, ação).
    return `<article class="prio${compacto ? ' prio--compacto' : ''}">
    <div class="prio-cab"><span class="prio-num">${i + 1}</span><div><p class="prio-dim">${esc(p.dimensao)} · ${esc(p.titulo)}</p>
      <p class="prio-passo">${passo}</p></div></div>
    <p class="prio-pq">${esc(p.porQueAgora)}</p>
    <div class="prio-pr">${praticas ? `<p class="prio-rot">Práticas sugeridas</p><ul class="prio-prat">${praticas}</ul>` : ''}</div>
    <div class="prio-acao"><div><p class="prio-rot">Ação inicial</p><p>${esc(p.acao)}</p></div><div><p class="prio-rot">Indicador</p><p>${esc(p.indicador)}</p></div><div class="prio-hor"><p class="prio-rot">Horizonte</p><p><b>${p.horizonteDias}</b> dias</p></div></div>
  </article>`;
  }

  // A regra em texto usa as constantes do motor (recomendacoes.js) e o limite
  // "abaixo do nível 4" da escala da sessão, para não descrever um algoritmo
  // diferente do que calculou.
  const notaAlgoritmo =
    `Como as prioridades são escolhidas: até ${quantas(REC.MAX_PRIORIDADES)} dimensões com média abaixo de ${corteTxt(E.corteRecomendacao)}, da menor para a maior (em empate, vale a ordem dos códigos), cada uma com até ${quantas(REC.MAX_PRATICAS_POR_DIMENSAO)} práticas do nível seguinte. Se todas as dimensões estiverem no nível 4, entram até ${quantas(REC.MAX_CONSOLIDACAO)}, para consolidar. Quando falta prática do nível seguinte, entram práticas do nível atual. O cálculo segue regras fixas e não usa IA generativa. Códigos das práticas: P = lista de práticas de referência; C = práticas complementares do catálogo.`;

  function proximosPassos() {
    const dc = V.dimensoes.caixa;
    const empP = empatesTexto([empates(dc, caixaRec.prioridades.map((p) => p.dimensao), (c) => dc[c] < E.corteRecomendacao)]);
    const conteudo = caixaRec.prioridades.length
      ? `
  <div class="prios prios--${caixaRec.prioridades.length}">${caixaRec.prioridades.map((p, i) => cartaoPrioridade(p, i)).join('')}</div>
  <div class="salva"><b>Salvaguardas.</b> ${salvaguardas(caixaRec)}</div>
  <p class="nota">${empP ? `Empate de médias: ${empP}; o desempate segue a ordem dos códigos. ` : ''}As recomendações são hipóteses a validar com as escolas e não provam que uma prática esteja ausente. ${notaAlgoritmo}</p>`
      : '<p class="vazio">Sem prioridades calculadas para esta sessão.</p>';
    return pagina(conteudo, {
      secao: 'Próximos passos',
      titulo: 'Prioridades para a Caixa',
      subtitulo: `Calculadas sobre ${P.respostas === 1 ? 'a única resposta' : `as ${P.respostas} respostas`} da sessão. Horizontes são sugestões, não prazos.`,
      tipo: 'prioridades',
    });
  }

  function fichaEscola(e) {
    const rec = V.recomendacoes.porEscola[e.chave];
    const roi = V.roi.porEscola[e.chave];
    const dc = V.dimensoes.caixa;
    const dv = destaquesVisiveis(e.dimensoes, e.destaques);
    const nivelAj = nivelFicha(e.chave);
    const linhasPerfil = CODIGOS.map((c) => {
      const forte = dv.fortes.includes(c);
      const fragil = dv.frageis.includes(c);
      return `<div class="perfil-linha${forte ? ' is-forte' : ''}${fragil ? ' is-fragil' : ''}">
      <span class="perfil-q"><b>${c}</b> ${esc(TITULO_Q[c])}${forte ? ` ${TRI_A}` : ''}${fragil ? ` ${TRI_V}` : ''}</span>${COM_PESOS ? `<span class="perfil-peso">${pesoTxt(COLUNA_Q[c])}</span>` : ''}
      ${barraMedia(e.dimensoes[c], { marcador: dc[c], fina: true })}
      <span class="perfil-v">${med(e.dimensoes[c])}</span>
    </div>`;
    }).join('');
    const empTxt = empatesTexto(gruposEmpate(e.dimensoes, e.destaques, rec.prioridades));
    const notaEmpate = empTxt ? `<p class="nota nota--empate">Empate de médias: ${empTxt}. Nos destaques e nas prioridades, o desempate segue a ordem dos códigos.</p>` : '';
    const selo = e.amostraLimitada
      ? `<p class="aviso-amostra"><b>Amostra limitada:</b> ${e.n === 1 ? '1 resposta. Os números são as respostas de uma única pessoa' : `${e.n} respostas. Os números podem refletir a percepção de ${pessoasAbaixoDe(limiteAmostra)}`}; use como ponto de partida para a conversa com a escola, não como retrato.</p>`
      : '';
    const fa = numerico ? faixaTxt(roi.faixaAtual) : null;
    const prox =
      typeof roi.proximo === 'string'
        ? `<p><span class="vd-rot">Próximo passo</span>${esc(roi.proximo)}. O nível 4 é o último da escala.</p>`
        : `<p><span class="vd-rot">Nível ${roi.proximo.nivel}</span>${esc(roi.proximo.potencial)}${numerico && faixaTxt(roi.faixaProxima) ? ` (${faixaTxt(roi.faixaProxima)})` : ''}</p>`;
    const avisoValor = numerico
      ? `Referências do modelo de valor, não ROI obtido pela escola. Fonte${PREMISSAS ? ', premissas' : ''} e ressalvas na página ${MARCA_PAG_VALOR}.`
      : `${esc(M.aviso)}.`;
    // Com ajuste 2 ou mais, os últimos cartões vão para uma página de
    // continuação (o laço de medição só chega aqui se a ficha não couber).
    const k = rec.prioridades.length;
    const naFicha = nivelAj >= 2 && k > 1 ? Math.max(1, k - (nivelAj - 1)) : k;
    const resto = rec.prioridades.slice(naFicha);
    const direita = k
      ? `${rec.prioridades.slice(0, naFicha).map((p, i) => cartaoPrioridade(p, i, { compacto: true })).join('')}
      ${resto.length ? '<p class="continua">Continua na próxima página.</p>' : `<p class="salva salva--ficha"><b>Salvaguardas.</b> ${salvaguardas(rec)}</p>`}`
      : '<p class="vazio">Sem prioridades calculadas para esta escola.</p>';
    const conteudo = `
  <div class="ficha">
    <div class="ficha-esq">
      <div class="ficha-kpis">
        <div><p class="kpi-rot">Média</p><p class="kpi-num kpi-num--m">${med(e.media)}</p></div>
        <div><p class="kpi-rot">Nível</p><p>${nivelChip(e.nivel)}</p><p class="nivel-nome nivel-nome--b">${esc(N[e.nivel].nome)}</p></div>
        <div><p class="kpi-rot">Respostas</p><p class="kpi-num kpi-num--m">${e.n}</p></div>
        <div class="ficha-dist"><p class="kpi-rot">Pessoas por nível</p>${barraDistribuicao(e.distribuicao.percentuais)}</div>
      </div>
      ${selo}
      <div class="perfil${COM_PESOS ? ' perfil--pesos' : ''}">
        <div class="perfil-cab"><span>${COM_PESOS ? 'Média por dimensão e peso na média geral' : 'Média por dimensão'}</span>${legMarcador('média Caixa')}</div>
        <div class="perfil-linha perfil-linha--regua"><span class="perfil-q"></span>${COM_PESOS ? '<span class="perfil-peso"></span>' : ''}${reguaEscala()}<span class="perfil-v"></span></div>
        ${linhasPerfil}
      </div>
      ${legendaNiveis(null, true)}
      ${notaEmpate}
      <div class="ficha-valor">
        <p class="fv-tit">${numerico ? 'Valor de referência do nível (não é o resultado da escola)' : 'Natureza do valor do nível (não é o resultado da escola)'}</p>
        <div class="fv-cols"><p><span class="vd-rot">Nível ${roi.nivel} · hoje</span>${esc(roi.valorAtual)}${fa ? ` (${fa})` : ''}</p>${prox}</div>
        <p class="fv-aviso">${avisoValor}</p>
      </div>
    </div>
    <div class="ficha-dir">
      <h3>Prioridades sugeridas para a conversa com a escola</h3>
      ${direita}
    </div>
  </div>`;
    const subtitulo = `Perfil nas ${nQ} dimensões (${TRI_A} mais fortes, ${TRI_V} mais frágeis) e prioridades sugeridas: hipóteses a validar com a escola; horizontes são sugestões, não prazos.`;
    const paginas = [pagina(conteudo, { secao: 'Ficha da escola', titulo: e.rotulo, subtitulo, classe: nivelAj >= 1 ? 'pag--densa' : '', tipo: 'ficha', ajuste: `ficha:${e.chave}` })];
    if (resto.length) {
      paginas.push(pagina(`
  <div class="prios prios--cont">${resto.map((p, j) => cartaoPrioridade(p, naFicha + j)).join('')}</div>
  <div class="salva"><b>Salvaguardas.</b> ${salvaguardas(rec)}</div>`, { secao: 'Ficha da escola', titulo: `${e.rotulo}: prioridades (continuação)`, subtitulo: 'Hipóteses a validar com a escola; horizontes são sugestões, não prazos.', tipo: 'ficha', ajuste: `ficha:${e.chave}` }));
    }
    return paginas;
  }

  function notas() {
    const v = V.versoes || {};
    const b = v.benchmarks || {};
    const itens = [['questionário', v.questionario], ['pontuação', v.pontuacao], ['catálogo de práticas', v.praticas], ['recomendação', v.recomendacao], ['benchmark Brasil', b.br], ['referência EUA', b.eua], ['modelo de valor', v.roi]];
    const presentes = itens.filter(([, x]) => x).map(([r, x]) => `${r} <code>${esc(x)}</code>`);
    const ausentes = itens.filter(([, x]) => !x).map(([r]) => r);
    // "Dados até" é o encerramento da coleta (ou a geração, com a sessão
    // aberta); a revisão do agregado e o modelo do relatório são do momento
    // da geração: um agregado recalculado depois do encerramento (invalidação,
    // exclusão de titular) aparece com a revisão de quando o PDF foi gerado.
    const retrato = dh ? ` <b>Dados até</b> ${dh.dia}, ${dh.hora}${parcial ? '; sessão ainda aberta, resultados parciais' : ''}.` : '';
    const geradoTxt = gerado ? ` <b>Relatório gerado em</b> ${gerado.dia}, ${gerado.hora}${V.revisao != null ? `, com o agregado na revisão ${esc(V.revisao)}` : ''} (modelo do relatório <code>${VERSAO_RELATORIO}</code>).` : '';
    const refs = numerico && M.referencias && M.referencias.length ? M.referencias : null;
    const privacidade = `<h3>Privacidade</h3>
      <ul class="notas"><li>O relatório traz só resultados agregados por escola e da Caixa, sem nome nem e-mail de quem respondeu. Em escolas com poucas respostas, os números podem refletir as percepções de uma única pessoa.</li></ul>
      <p class="versoes-linha"><b>Versões congeladas na sessão:</b> ${presentes.join(' · ')}${ausentes.length ? ` · sem ${juntarE(ausentes)}` : ''}.${retrato}${geradoTxt}</p>`;
    const metodologia = `<h3>Notas metodológicas</h3>
      <ul class="notas">${V.notas.metodologia.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
      <p class="interp">${esc(V.notas.interpretacao)}</p>`;
    // Com a tabela de referências do modelo de valor, ela ocupa a coluna da
    // direita; sem ela, privacidade e versões vão para a direita, para a
    // página não ficar com uma coluna vazia.
    const conteudo = refs
      ? `
  <div class="notas-pag">
    <div>${metodologia}${privacidade}</div>
    <div>
      <h3>Referências de retorno usadas pelo modelo</h3>
      <table class="refs"><thead><tr><th>Programa</th><th>Contexto</th><th>Retorno por R$${NBSP}1</th><th>Fonte</th></tr></thead>
      <tbody>${refs.map((r) => `<tr><td>${esc(r.programa)}</td><td>${esc(r.contexto)}</td><td>${esc(r.retorno)}</td><td>${esc(r.fonte)}</td></tr>`).join('')}</tbody></table>
      <p class="nota">Estudos de outros programas e organizações, citados pelo modelo como referência; não são resultados da Caixa.</p>
    </div>
  </div>`
      : `
  <div class="notas-pag">
    <div>${metodologia}</div>
    <div>${privacidade}</div>
  </div>`;
    return pagina(conteudo, { secao: 'Notas', titulo: 'Como ler estes resultados', subtitulo: 'Limites do diagnóstico, privacidade, fontes e versões.', tipo: 'notas' });
  }

  // ------------------------------------------------------------ montagem
  const paginas = semDados
    ? [capa(), semRespostas(), notas()]
    : [capa(), resumo(), modelo(), benchmark(), ...escolas(), ...dimensoes(), valor(), proximosPassos(), ...ESCOLAS_FICHA.flatMap(fichaEscola), notas()];
  const total = paginas.length;
  const pagValor = paginas.findIndex((f) => f.tipo === 'valor') + 1;
  const corpo = paginas.map((f, i) => f(i + 1, total)).join('\n').split(MARCA_PAG_VALOR).join(String(pagValor));
  // Fontes: as 4 espessuras da Fira Sans que o layout usa (calibrado com
  // ela). Sem recursos.fontes (testes do HTML), o CSS cai na pilha do sistema.
  const F = recursos.fontes || {};
  const fontFace = [400, 500, 600, 700]
    .filter((w) => F[w])
    .map((w) => `@font-face{font-family:'Fira Sans';font-style:normal;font-weight:${w};font-display:block;src:url("${esc(F[w])}") format("truetype")}`)
    .join('\n');
  const tituloDoc = ['Relatório consolidado', V.sessao.titulo, data].filter(Boolean).map((x) => esc(x)).join(' — ');
  return {
    paginas: total,
    porPagina,
    versao: VERSAO_RELATORIO,
    // Nenhum script e nenhuma rede: fontes e logos chegam como data: URIs.
    html: `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:">
<title>${tituloDoc}</title>
<style>${fontFace}
${CSS}</style></head><body>${corpo}</body></html>`,
  };
}

module.exports = { gerarHtml, faixaTxt, dataExtenso, paginar, linhasTexto, pessoasAbaixoDe, VERSAO_RELATORIO };
