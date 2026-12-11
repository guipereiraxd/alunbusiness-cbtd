'use strict';

// Medição das páginas do relatório no próprio Chrome que imprime o PDF
// (pdf.js), portada do laço do mock-up aprovado.
//
// medirPaginas() roda DENTRO da página (page.evaluate): precisa ser
// autocontida, sem nada de fora do corpo da função. Devolve a lista de
// problemas encontrados:
//  baixo/direita  elemento do corpo além da área útil (folga de 3 mm)
//  corte          texto que não cabe na própria caixa
//  rotulo-fora    número fora do segmento da barra
//  barra          barra do benchmark com altura diferente do valor, coluna
//                 fora da grade ou rótulo acima da área do gráfico
//  capa-*         texto da capa além da margem ou sobre o rodapé da capa
//  h1-linhas      título com mais de 2 linhas; rodape-2linhas
//
// proximosAjustes() é a parte pura do laço: a partir dos problemas "baixo"
// das páginas que aceitam ajuste (data-ajuste), reduz as escolas por página
// da tabela ou do mapa, ou adensa e depois divide a ficha da escola. O que
// não tem ajuste (corte, direita…) volta como aviso para o admin.

function medirPaginas() {
  const mm = 3.7795;
  const r = [];
  document.querySelectorAll('.pag').forEach((pag, i) => {
    const p = i + 1;
    const aj = pag.getAttribute('data-ajuste') || null;
    const pr = pag.getBoundingClientRect();
    const corpo = pag.querySelector('.corpo');
    if (corpo) {
      const limite = corpo.getBoundingClientRect().bottom - 3 * mm + 0.6;
      const direita = pr.right - 14 * mm + 0.6;
      corpo.querySelectorAll('*').forEach((el) => {
        const b = el.getBoundingClientRect();
        if (!b.width && !b.height) return;
        if (b.bottom > limite) r.push({ p, aj, t: 'baixo', el: String(el.className || el.tagName), px: +(b.bottom - limite).toFixed(1) });
        if (b.right > direita) r.push({ p, aj, t: 'direita', el: String(el.className || el.tagName), px: +(b.right - direita).toFixed(1) });
      });
    } else {
      const limite = pr.bottom - 14 * mm + 0.6;
      pag.querySelectorAll('.capa-texto, .capa-texto *, .capa-real').forEach((el) => {
        const b = el.getBoundingClientRect();
        if (b.bottom > limite) r.push({ p, aj, t: 'capa-baixo', el: String(el.className || el.tagName), px: +(b.bottom - limite).toFixed(1) });
      });
      const t = pag.querySelector('.capa-texto');
      const real = pag.querySelector('.capa-real');
      if (t && real && t.getBoundingClientRect().bottom > real.getBoundingClientRect().top - 2) {
        r.push({ p, aj, t: 'capa-sobrepoe', el: 'capa-texto', px: +(t.getBoundingClientRect().bottom - real.getBoundingClientRect().top).toFixed(1) });
      }
    }
    const h1 = pag.querySelector('.cab h1');
    if (h1) {
      const lh = parseFloat(getComputedStyle(h1).lineHeight);
      if (h1.getBoundingClientRect().height > lh * 2 + 2) r.push({ p, aj, t: 'h1-linhas', el: 'cab h1', px: Math.round(h1.getBoundingClientRect().height / lh) });
    }
    const rod = pag.querySelector('.rodape span');
    if (rod) {
      const lh = parseFloat(getComputedStyle(rod).lineHeight) || 10;
      if (rod.getBoundingClientRect().height > lh * 1.5) r.push({ p, aj, t: 'rodape-2linhas', el: 'rodape' });
    }
    pag.querySelectorAll('.perfil-q, .esc-dest span, .chip-nivel, .dist-txt span, .prio-rot, .kpi-rot, .chip-esc, .cg-val, .ag-barra span, .esc-nome, .hm-esc, .vd-nome, .aqui, .versoes-linha code').forEach((el) => {
      if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 2) r.push({ p, aj, t: 'corte', el: String(el.className || el.tagName), txt: el.textContent.slice(0, 40) });
    });
    pag.querySelectorAll('.aqui').forEach((el) => {
      const a = el.getBoundingClientRect();
      const c = el.parentElement.getBoundingClientRect();
      if (a.right > c.right + 0.5) r.push({ p, aj, t: 'corte', el: 'aqui', txt: el.textContent });
      const cab = pag.querySelector('.cab');
      if (cab && a.top < cab.getBoundingClientRect().bottom - 0.5) r.push({ p, aj, t: 'sobrepoe', el: 'aqui/cab', txt: el.textContent });
    });
    pag.querySelectorAll('.seg span, .ag-barra span').forEach((el) => {
      const a = el.getBoundingClientRect();
      const b = el.parentElement.getBoundingClientRect();
      if (a.left < b.left - 0.5 || a.right > b.right + 0.5) r.push({ p, aj, t: 'rotulo-fora', el: el.parentElement.className, txt: el.textContent });
    });
    pag.querySelectorAll('.cg-area').forEach((area) => {
      const teto = +area.getAttribute('data-teto');
      const linhas = [...area.querySelectorAll('.cg-linha')];
      const topoGrade = linhas.length ? Math.min(...linhas.map((l) => l.getBoundingClientRect().top)) : null;
      const baseGrade = linhas.length ? Math.max(...linhas.map((l) => l.getBoundingClientRect().top)) : null;
      area.querySelectorAll('.cg-barra').forEach((b) => {
        const col = b.parentElement.getBoundingClientRect();
        const v = +b.getAttribute('data-pct');
        const esperado = Math.max((v / teto) * col.height, 1);
        const real = b.getBoundingClientRect().height;
        if (Math.abs(real - esperado) > 1.5) r.push({ p, aj, t: 'barra', el: 'cg-barra', txt: `${v}% desenhado como ${((real / col.height) * teto).toFixed(1)}%` });
        if (topoGrade != null && (Math.abs(col.top - topoGrade) > 1.5 || Math.abs(col.bottom - baseGrade) > 1.5)) r.push({ p, aj, t: 'barra', el: 'cg-col', txt: 'coluna fora da grade' });
        const val = b.querySelector('.cg-val');
        if (val && val.getBoundingClientRect().top < area.getBoundingClientRect().top - 0.5) r.push({ p, aj, t: 'barra', el: 'cg-val', txt: 'rótulo acima da área' });
      });
    });
  });
  return r;
}

// Fontes carregadas de verdade (document.fonts.check devolve true mesmo sem
// a face, por isso a conferência é por FontFace com status "loaded").
async function conferirFontes(pesos) {
  await document.fonts.ready;
  await Promise.all(pesos.map((w) => document.fonts.load(`${w} 10pt "Fira Sans"`).catch(() => [])));
  const carregadas = [...document.fonts].filter((f) => /Fira Sans/.test(f.family) && f.status === 'loaded').map((f) => String(f.weight));
  return pesos.filter((w) => !carregadas.includes(String(w)));
}

const MAX_VOLTAS = 10;
const MAX_NIVEL_FICHA = 4;

/**
 * Ajustes da próxima volta, ou null quando nada mais pode ser ajustado.
 * medida: lista de medirPaginas(); r: retorno do gerarHtml desta volta
 * ({ porPagina }); ajustes: os ajustes usados nesta volta.
 */
function proximosAjustes(medida, r, ajustes) {
  const alvos = [...new Set(medida.filter((x) => x.t === 'baixo' && x.aj).map((x) => x.aj))];
  if (!alvos.length) return null;
  const novo = { porPagina: { ...(ajustes.porPagina || {}) }, fichas: { ...(ajustes.fichas || {}) } };
  let mudou = false;
  for (const aj of alvos) {
    if (aj === 'escolas' || aj === 'mapa') {
      const cap = r.porPagina && r.porPagina[aj];
      if (cap > 1) {
        novo.porPagina[aj] = Math.max(1, Math.ceil(cap) - 1);
        mudou = true;
      }
    } else if (aj.startsWith('ficha:')) {
      const k = aj.slice(6);
      const n = (novo.fichas[k] || 0) + 1;
      if (n <= MAX_NIVEL_FICHA) {
        novo.fichas[k] = n;
        mudou = true;
      }
    }
  }
  return mudou ? novo : null;
}

/** Problemas da medição em texto curto, para o admin e o log. */
function descreverProblemas(medida) {
  const porPagina = new Map();
  for (const x of medida) {
    const k = `${x.p}`;
    if (!porPagina.has(k)) porPagina.set(k, new Set());
    porPagina.get(k).add(x.t);
  }
  return [...porPagina].map(([p, tipos]) => `página ${p}: ${[...tipos].join(', ')}`);
}

module.exports = { medirPaginas, conferirFontes, proximosAjustes, descreverProblemas, MAX_VOLTAS };
