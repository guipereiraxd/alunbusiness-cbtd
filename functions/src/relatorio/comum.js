'use strict';

// Peças comuns aos relatórios em PDF da /caixa/: o consolidado da sessão
// (gerador.js) e o relatório de uma escola (escola.js). Utilidades de
// texto e número, a régua, as barras, os chips de nível, os cartões de
// prioridade, a página do modelo e o invólucro do documento. Saíram de
// gerador.js sem mudar uma vírgula do HTML que ele produz.
//
// kit(V) recebe a VISAO (ou a VISAO da escola, que tem os mesmos campos de
// régua, níveis, dimensões, catálogo e modelo de valor) e devolve as
// funções que dependem dela.

const fs = require('fs');
const path = require('path');

const { mediaExibicao, nivelDaMedia, obterRegra } = require('../motor/pontuacao');
const REC = require('../motor/recomendacoes');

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

// ------------------------------------------------------------------ kit

function kit(V, { recursos = {}, retratoEm = null } = {}) {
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
  const M = (V.roi && V.roi.modelo) || {};
  const numerico = M.numerico === true;
  const nominal = V.sessao.modo === 'nominal';
  const data = dataExtenso(V.sessao.data);
  const limiteAmostra = V.sessao.amostraLimitadaAbaixoDe;
  const qTitulo = (c) => `${esc(c)} ${esc(TITULO_Q[c])}`;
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

  const retratoCurto = dh ? (dh.iso === String(V.sessao.data || '').slice(0, 10) ? `dados até ${dh.hora}` : `dados até ${dh.dia}, ${dh.hora}`) : null;

  // Página com cabeçalho e rodapé; cada relatório passa o texto do rodapé.
  const criarPagina = (rodapeTxt) => {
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
    return pagina;
  };

  // "Como a nota é calculada", escrito pela escala da sessão. Com pesos, os
  // grupos saem das colunas (do maior peso para o menor); o código entre
  // parênteses separa os títulos que já têm vírgula e "e".
  function comoCalcula(fecha) {
    const abre = `Cada participante responde a ${nQ} perguntas, uma por dimensão, escolhendo a alternativa que descreve a prática real da sua escola.`;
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

  function paginaModelo(pagina, fecha) {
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
        <p>${comoCalcula(fecha)}</p>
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

  return {
    LOGO_CAIXA, LOGO_ALUN, marcas, E, REGRA, med, ESC_MIN, ESC_MAX, CORTES_TXT, FAIXA_DO_NIVEL, COM_PESOS,
    pesoCol, pesoTxt, N, TITULO_Q, COLUNA_Q, CODIGOS, M, numerico, nominal, data, limiteAmostra, qTitulo,
    parcial, demo, dh, gerado, nQ, faixaQ, COM_SALVAGUARDA, nivelChip, barraDistribuicao, pos, CORTES_HTML,
    barraMedia, REGUA_HTML, reguaEscala, legendaNiveis, legMarcador, empates, empatesTexto, gruposEmpate,
    destaquesVisiveis, prioridadesEmTexto, valorEmTexto, premissasTxt, PREMISSAS, retratoCurto, criarPagina,
    comoCalcula, paginaModelo, salvaguardas, cartaoPrioridade, notaAlgoritmo
  };
}

// Documento completo: CSP sem rede nem script, as fontes como data: URIs e o
// CSS do relatório. `titulo` já vem escapado.
function documentoHtml({ titulo, corpo, recursos = {} }) {
  // Fontes: as 4 espessuras da Fira Sans que o layout usa (calibrado com
  // ela). Sem recursos.fontes (testes do HTML), o CSS cai na pilha do sistema.
  const F = recursos.fontes || {};
  const fontFace = [400, 500, 600, 700]
    .filter((w) => F[w])
    .map((w) => `@font-face{font-family:'Fira Sans';font-style:normal;font-weight:${w};font-display:block;src:url("${esc(F[w])}") format("truetype")}`)
    .join('\n');
  // Nenhum script e nenhuma rede: fontes e logos chegam como data: URIs.
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:">
<title>${titulo}</title>
<style>${fontFace}
${CSS}</style></head><body>${corpo}</body></html>`;
}

module.exports = {
  NBSP, MENOS, esc, finito, dec, decSinal, corteTxt, pctCss, pctN, pct, juntarE, plural, unicos, minuscula,
  MESES, dataExtenso, dataHora, RAMPA, TINTA_SOBRE, SERIE, SERIE_CURTA, TRI_A, TRI_V, SETA,
  ESCOLAS_POR_PAGINA, MARCA_PAG_VALOR, RE_POR_REAL, reais, numFx, faixaTxt, roiPctTxt, difPP, linhasTexto,
  paginar, POR_EXTENSO, pessoasAbaixoDe, NUM_EXTENSO, quantas, REGUA_PERTO_DA_PONTA, CSS, kit, documentoHtml
};
