/* Caixa · Telão — gráficos em SVG inline, sem biblioteca externa.

   Por que tudo aqui é desenhado à mão: o telão roda num site estático sem
   bundler e não pode carregar script de terceiros não aprovado. Cada gráfico
   mede o próprio contêiner em pixels e monta o SVG naquele tamanho (viewBox =
   tamanho real), para o texto ficar nítido e nada transbordar em 1280×720 nem
   em 1920×1080. Quem chama redesenha no redimensionamento.

   Regras que valem para todos os gráficos (método da skill dataviz):
   - cor por função: séries br/eua/caixa são identidade (categórica, ordem
     fixa); níveis 1–4 são ordinais (rampa de um matiz só); a média por escola
     é uma série só (uma cor);
   - marcas finas, ponta de dado arredondada em 4px e quadrada na base, 2px de
     respiro entre partes encostadas;
   - texto sempre em tinta de texto, nunca na cor da série; dentro de um
     preenchimento, branco ou quase-preto conforme a luminância;
   - dica (tooltip) só complementa: todo valor também está em rótulo direto ou
     na tabela alternativa;
   - grupo sem respostas nunca vira zero nem cor: quem chama simplesmente
     não passa valor, e aqui nada é desenhado no lugar.

   Todo texto vindo de dados entra por textContent (nunca innerHTML). Como
   rede de segurança contra vazamento acidental, qualquer coisa com cara de
   e-mail é trocada por "[oculto]" antes de ir para a tela. */
window.CAIXA_GRAFICOS = (function () {
  "use strict";

  var NS = "http://www.w3.org/2000/svg";
  var RE_EMAIL = /[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']{2,}/g;
  var MENOS = "−"; // sinal de menos tipográfico, mais legível à distância

  /* ── texto e DOM ─────────────────────────────────────────────── */
  function limpo(v) { return v == null ? "" : String(v).replace(RE_EMAIL, "[oculto]"); }

  // h("div", { cls, text, attrs:{}, on:{} }, [filhos])
  function h(tag, p, filhos) {
    var e = document.createElement(tag);
    p = p || {};
    if (p.cls) e.className = p.cls;
    if (p.text != null) e.textContent = limpo(p.text);
    if (p.attrs) Object.keys(p.attrs).forEach(function (k) {
      if (p.attrs[k] != null && p.attrs[k] !== false) e.setAttribute(k, p.attrs[k] === true ? "" : String(p.attrs[k]));
    });
    if (p.on) Object.keys(p.on).forEach(function (k) { e.addEventListener(k, p.on[k]); });
    (filhos || []).forEach(function (f) {
      if (f == null || f === false) return;
      e.appendChild(typeof f === "string" || typeof f === "number" ? document.createTextNode(limpo(String(f))) : f);
    });
    return e;
  }

  function s(tag, attrs, pai) {
    var e = document.createElementNS(NS, tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (attrs[k] != null) e.setAttribute(k, String(attrs[k]));
    });
    if (pai) pai.appendChild(e);
    return e;
  }

  function svgRaiz(W, H, rotulo) {
    var sv = s("svg", { width: W, height: H, viewBox: "0 0 " + W + " " + H, role: "group",
      "aria-label": limpo(rotulo || ""), "class": "tl-svg" });
    sv.style.display = "block";
    return sv;
  }

  /* ── números em pt-BR ────────────────────────────────────────── */
  function num(v, casas) {
    if (v == null || !isFinite(v)) return "—";
    casas = casas || 0;
    return Number(v).toLocaleString("pt-BR", { minimumFractionDigits: casas, maximumFractionDigits: casas });
  }
  /* ── régua da sessão (VISAO.escala) ───────────────────────────
     Cortes, faixas e pesos são da pontuação congelada na sessão que está na
     tela e chegam prontos em VISAO.escala; nada disso é fixo aqui. Quem
     desenha passa a escala da própria VISAO a cada chamada (não há "escala
     atual" guardada): uma média nunca é lida pela régua de outra sessão.
     Sem escala (servidor anterior) ou com a pont-v1, vale a régua de sempre,
     com os mesmos números e textos: é o que mantém a tela das sessões
     antigas exatamente como era. */
  var CORTES_V1 = [1.5, 2.5, 3.5];
  var avisouEscala = false;
  // A escala quando ela muda a tela; null quando vale a régua de sempre.
  function escalaNova(escala) {
    if (!escala || typeof escala !== "object" || escala.pontuacao === "pont-v1") return null;
    var c = escala.cortes;
    var ok = Array.isArray(c) && c.length === 3 && c.every(function (x) { return typeof x === "number" && isFinite(x); }) &&
      c[0] > 1 && c[0] < c[1] && c[1] < c[2] && c[2] < 4;
    if (!ok && !avisouEscala && window.console) {
      avisouEscala = true;
      console.warn("[telão] escala da sessão sem três cortes válidos: usando a régua 1,5 · 2,5 · 3,5");
    }
    return ok ? escala : null;
  }
  function cortesDe(escala) { var e = escalaNova(escala); return e ? e.cortes : CORTES_V1; }
  // Cortes aplicados à média NÃO arredondada, como no motor (a média igual
  // ao corte já é o nível de cima). O telão só precisa disto para pintar a
  // dimensão: o nível geral de cada grupo já vem na VISAO.
  function nivelDaMedia(m, escala) {
    if (m == null || !isFinite(m)) return null;
    var c = cortesDe(escala);
    return m < c[0] ? 1 : m < c[1] ? 2 : m < c[2] ? 3 : 4;
  }
  // Média 1–4 com duas casas que nunca cruza o corte do nível ao lado:
  // arredondar 2,495 daria "2,50", que é nível 3, para uma média de nível 2
  // (na pont-v2, 2,746 daria "2,75"). Arredonda normalmente e, só se o
  // arredondado cair em outro nível, mostra o corte − 0,01 ("2,49"; "2,74").
  // Fora da beira dos cortes, igual a num(v, 2). Mesma regra de
  // mediaExibicao (functions/src/motor/pontuacao.js).
  // Só para médias da escala 1–4; desvio, amplitude e reais usam num().
  function media(v, escala) {
    if (v == null || !isFinite(v)) return "—";
    var m = Number(v), r = Math.round(m * 100) / 100;
    if (nivelDaMedia(r, escala) !== nivelDaMedia(m, escala)) r = cortesDe(escala)[nivelDaMedia(m, escala) - 1] - 0.01;
    return num(r, 2);
  }
  // "1,5" e "1,75": as casas que o corte tem, no mínimo uma (inteiro sem casas).
  function corteTexto(c) {
    return num(c, c % 1 === 0 ? 0 : Math.abs(c * 10 - Math.round(c * 10)) < 1e-9 ? 1 : 2);
  }
  // "1,5 · 2,5 · 3,5"
  function cortesTexto(escala) {
    var e = escalaNova(escala);
    if (e && typeof e.cortesTexto === "string" && e.cortesTexto) return e.cortesTexto;
    return cortesDe(escala).map(corteTexto).join(" · ");
  }
  // Faixa de média de cada nível, para a legenda do heatmap.
  function faixasTexto(escala) {
    var e = escalaNova(escala);
    if (!e) return ["< 1,5", "1,5 a 2,49", "2,5 a 3,49", "≥ 3,5"];
    var f = e.faixas;
    if (Array.isArray(f) && f.length === 4 && f.every(function (x) { return x && typeof x.texto === "string" && x.texto; })) {
      return f.map(function (x) { return x.texto; });
    }
    var c = e.cortes;
    return ["< " + corteTexto(c[0]), corteTexto(c[0]) + " a " + num(c[1] - 0.01, 2), corteTexto(c[1]) + " a " + num(c[2] - 0.01, 2), "≥ " + corteTexto(c[2])];
  }
  // Sessão em que a média geral tem pesos por dimensão.
  function comPesos(escala) { var e = escalaNova(escala); return !!(e && e.comPesos === true); }
  // "peso 2", "peso 3" para a dimensão (coluna da VISAO); vazio na sessão
  // sem pesos e na dimensão de peso 1, que não leva rótulo.
  function rotuloPeso(coluna, escala) {
    if (!comPesos(escala) || !coluna) return "";
    var p = coluna.peso;
    return typeof p === "number" && isFinite(p) && p > 0 && p !== 1 ? "peso " + num(p, p % 1 === 0 ? 0 : 2) : "";
  }
  function pct(v) { return v == null || !isFinite(v) ? "—" : num(v, 0) + "%"; }
  // diferença em pontos percentuais: nunca "ganho", só a distância entre dois números
  function pp(v) {
    if (v == null || !isFinite(v)) return "—";
    var r = Math.round(v);
    return (r > 0 ? "+" : r < 0 ? MENOS : "") + num(Math.abs(r), 0) + " p.p.";
  }

  /* ── medidas ─────────────────────────────────────────────────── */
  function base() { return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16; }
  function familia() { return getComputedStyle(document.body).fontFamily || "system-ui, sans-serif"; }

  var tela = null, c2d = null;
  function ctx() {
    if (!c2d) { tela = document.createElement("canvas"); tela.width = tela.height = 2; c2d = tela.getContext("2d", { willReadFrequently: true }); }
    return c2d;
  }
  // Mede com a mesma fonte do SVG: é o que permite quebrar linha sem cortar nome.
  function medir(t, fs, peso) {
    var c = ctx();
    c.font = (peso || 400) + " " + fs + "px " + familia();
    return c.measureText(String(t)).width;
  }
  function quebrar(texto, larg, fs, peso) {
    var pal = limpo(texto).split(/\s+/).filter(Boolean), linhas = [], atual = "";
    pal.forEach(function (p) {
      var teste = atual ? atual + " " + p : p;
      if (!atual || medir(teste, fs, peso) <= larg) atual = teste;
      else { linhas.push(atual); atual = p; }
    });
    if (atual) linhas.push(atual);
    return linhas.length ? linhas : [""];
  }
  // Reduz a fonte até caber em maxLinhas; no mínimo, aceita mais linhas.
  // Nunca corta texto: nome de escola truncado vira outra escola.
  // Reduz a fonte até o texto caber em maxLinhas. Por padrão nunca corta
  // (números e rótulos curtos). Com `cortar`, se nem na fonte mínima couber
  // (nome de escola muito longo no modo nominal), fica em maxLinhas com "…"
  // e devolve cortado:true — quem chama põe o texto completo num <title>.
  function caber(texto, larg, fs, peso, maxLinhas, fsMin, cortar) {
    var f = fs, l, ok;
    for (;;) {
      l = quebrar(texto, larg, f, peso);
      ok = l.length <= maxLinhas && l.every(function (x) { return medir(x, f, peso) <= larg; });
      if (ok || f <= fsMin) break;
      f = Math.max(fsMin, f - 0.5);
    }
    if (ok || !cortar) return { linhas: l, fs: f, cortado: false };
    l = l.slice(0, maxLinhas);
    var ult = l[l.length - 1];
    while (ult.length > 1 && medir(ult + "…", f, peso) > larg) ult = ult.slice(0, -1).replace(/[\s,;·—-]+$/, "");
    l[l.length - 1] = ult + "…";
    return { linhas: l, fs: f, cortado: true };
  }
  function textoSvg(pai, linhas, x, y, fs, attrs) {
    var a = { x: x, y: y, "font-size": fs };
    Object.keys(attrs || {}).forEach(function (k) { a[k] = attrs[k]; });
    var t = s("text", a, pai);
    linhas.forEach(function (ln, i) {
      var ts = s("tspan", { x: x, dy: i ? fs * 1.18 : 0 }, t);
      ts.textContent = limpo(ln);
    });
    return t;
  }

  /* ── cores ───────────────────────────────────────────────────── */
  // As cores moram em CSS (tokens de caixa.css, com reserva em telao.css).
  // Pintamos com var(--…) e só resolvemos o valor quando precisamos decidir
  // a tinta do texto dentro de um preenchimento.
  function cor(nomeVar) { return "var(" + nomeVar + ")"; }
  function resolver(nomeVar) { return getComputedStyle(document.documentElement).getPropertyValue(nomeVar).trim(); }
  function rgb(valorCss) {
    var c = ctx();
    c.clearRect(0, 0, 2, 2);
    c.fillStyle = "#000"; c.fillStyle = valorCss || "#000";
    c.fillRect(0, 0, 1, 1);
    var d = c.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2]];
  }
  function lum(r) {
    var f = r.map(function (v) { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2];
  }
  function contraste(a, b) { var x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); }
  // Preenchimento claro demais contra a superfície (< 2:1) ganha um aro fino
  // em --tl-linha-2: é o que caixa.css pede para os níveis 1–2 da rampa e
  // mantém o bloco visível no projetor, que lava os tons claros. Calculado,
  // não fixo: se a rampa oficial passar a ter contraste, o aro some sozinho.
  var cacheAro = {};
  function precisaAro(nomeVar) {
    var v = resolver(nomeVar), sup = resolver("--tl-superficie") || "#ffffff";
    var chave = v + "|" + sup;
    if (cacheAro[chave] == null) cacheAro[chave] = contraste(rgb(v), rgb(sup)) < 2;
    return cacheAro[chave];
  }
  function aplicarAro(el, nomeVar) { if (precisaAro(nomeVar)) el.classList.add("tl-aro"); }

  var cacheTinta = {};
  // Branco ou a tinta escura do tema, o que contrastar mais com o fundo.
  function tintaSobre(nomeVar) {
    var v = resolver(nomeVar), escura = resolver("--tl-tinta") || "#0b1f33";
    var chave = v + "|" + escura;
    if (!cacheTinta[chave]) {
      var f = rgb(v);
      cacheTinta[chave] = contraste(f, [255, 255, 255]) >= contraste(f, rgb(escura)) ? "#ffffff" : escura;
    }
    return cacheTinta[chave];
  }

  /* ── dica (tooltip) ──────────────────────────────────────────── */
  var tip = null;
  function tipEl() {
    if (!tip) {
      tip = h("div", { cls: "tl-tip", attrs: { role: "tooltip", id: "tl-tip" } });
      tip.hidden = true;
      document.body.appendChild(tip);
    }
    return tip;
  }
  // Valor em destaque, rótulo depois: quem passa o mouse já sabe a série e quer o número.
  function mostrarTip(itens, x, y) {
    var t = tipEl();
    t.textContent = "";
    itens.forEach(function (it) {
      var l = h("div", { cls: "tl-tip-l" });
      if (it.cor) { var k = h("span", { cls: "tl-tip-k", attrs: { "aria-hidden": "true" } }); k.style.background = it.cor; l.appendChild(k); }
      l.appendChild(h("strong", { text: it.valor }));
      if (it.rotulo) l.appendChild(h("span", { text: it.rotulo }));
      t.appendChild(l);
    });
    t.hidden = false;
    var r = t.getBoundingClientRect();
    var px = x + 16, py = y + 16;
    if (px + r.width > innerWidth - 8) px = x - r.width - 16;
    if (py + r.height > innerHeight - 8) py = y - r.height - 16;
    t.style.left = Math.max(8, px) + "px";
    t.style.top = Math.max(8, py) + "px";
  }
  function esconderTip() { if (tip) tip.hidden = true; }
  function ligar(el, itensFn) {
    el.addEventListener("pointermove", function (e) { el.classList.add("tl-ativo"); mostrarTip(itensFn(), e.clientX, e.clientY); });
    el.addEventListener("pointerleave", function () { el.classList.remove("tl-ativo"); esconderTip(); });
    el.addEventListener("focus", function () {
      var r = el.getBoundingClientRect();
      mostrarTip(itensFn(), r.left + r.width / 2, r.top + r.height / 2);
    });
    el.addEventListener("blur", esconderTip);
  }

  /* ── formas ──────────────────────────────────────────────────── */
  // Coluna: topo arredondado (ponta do dado), base reta (presa ao eixo).
  function pathColuna(x, y, w, hh, r) {
    if (hh <= 0 || w <= 0) return "";
    r = Math.min(r, hh, w / 2);
    return "M" + x + "," + (y + hh) + "V" + (y + r) + "Q" + x + "," + y + " " + (x + r) + "," + y +
      "H" + (x + w - r) + "Q" + (x + w) + "," + y + " " + (x + w) + "," + (y + r) + "V" + (y + hh) + "Z";
  }
  // Barra horizontal: ponta direita arredondada, início reto na base da escala.
  function pathBarraH(x, y, w, hh, r) {
    if (hh <= 0 || w <= 0) return "";
    r = Math.min(r, w, hh / 2);
    return "M" + x + "," + y + "H" + (x + w - r) + "Q" + (x + w) + "," + y + " " + (x + w) + "," + (y + r) +
      "V" + (y + hh - r) + "Q" + (x + w) + "," + (y + hh) + " " + (x + w - r) + "," + (y + hh) + "H" + x + "Z";
  }

  function legenda(itens, rotulo) {
    var ul = h("ul", { cls: "tl-legenda", attrs: { "aria-label": rotulo || "Legenda" } });
    itens.forEach(function (it) {
      var sw = h("span", { cls: "tl-sw" + (it.forma === "linha" ? " tl-sw-linha" : ""), attrs: { "aria-hidden": "true" } });
      if (it.corVar) { sw.style.background = cor(it.corVar); aplicarAro(sw, it.corVar); }
      else if (it.cor) sw.style.background = it.cor;
      ul.appendChild(h("li", null, [sw, h("span", { cls: "tl-leg-rot", text: it.rotulo }),
        it.extra ? h("span", { cls: "tl-leg-extra", text: it.extra }) : null]));
    });
    return ul;
  }

  /* ══ B · colunas agrupadas (Brasil × EUA × Caixa [× escola]) ═══════
     cfg = { titulo, categorias:[{rotulo, sub, subLang}], agrupar:bool,
             series:[{ id, rotulo, curto, corVar, valores:[4]|null,
                       contagens:[4]|null, extra }] }
     O rótulo da categoria quebra em até duas linhas (nome do nível longo);
     `sub` é uma linha menor em itálico (o nome original, em outro idioma).
     Série sem valores fica só na legenda (com o motivo em `extra`): sem
     coluna, sem zero. */
  function colunasAgrupadas(alvo, cfg) {
    alvo.textContent = "";
    var fs = base();
    var leg = legenda(cfg.series.map(function (se) {
      return { corVar: se.corVar, rotulo: se.rotulo, extra: se.extra };
    }), "Séries do gráfico");
    alvo.appendChild(leg);

    var W = Math.max(200, alvo.clientWidth);
    var H = Math.max(160, alvo.clientHeight - leg.offsetHeight - fs * 0.4);
    var visiveis = cfg.series.filter(function (se) { return Array.isArray(se.valores); });
    var nC = cfg.categorias.length, nS = Math.max(1, visiveis.length);

    // piso de leitura: nenhum rótulo abaixo de .75 da base (12 px em 1280×720)
    var fsEixo = fs * 0.75, fsCat = fs * 0.95, fsSerie = fs * 0.75;
    var padL = medir("100%", fsEixo) + fs * 0.7, padR = fs * 0.4;
    var plotW = W - padL - padR, gw = plotW / nC;

    var gap = fs * 0.35;
    // coluna um pouco mais larga quando há espaço: cabe o nome da série embaixo
    var cw = Math.min(fs * 2.5, (gw * 0.8 - (nS - 1) * gap) / nS);
    // rótulo de valor não pode invadir a coluna vizinha
    var fsV = fs * 0.95;
    while (medir("100%", fsV, 700) > cw + gap - 2 && fsV > fs * 0.75) fsV -= 0.5;

    // Todas as categorias no mesmo corpo de letra (o menor que couber), para
    // o eixo não parecer desalinhado; depois requebra cada uma nesse corpo.
    var larCat = gw - fs * 0.5;
    var cats = cfg.categorias.map(function (c) { return caber(c.rotulo || "", larCat, fsCat, 700, 2, fs * 0.7); });
    fsCat = Math.min.apply(null, cats.map(function (x) { return x.fs; }));
    cats = cfg.categorias.map(function (c) { return quebrar(c.rotulo || "", larCat, fsCat, 700); });
    var catLinhas = Math.max.apply(null, cats.map(function (l) { return l.length; }));
    var temSub = cfg.categorias.some(function (c) { return c.sub; });
    var subs = cfg.categorias.map(function (c) { return caber(c.sub || "", gw - fs * 0.8, fs * 0.78, 400, 2, fs * 0.75); });
    var subLinhas = temSub ? Math.max.apply(null, subs.map(function (x) { return x.linhas.length; })) : 0;
    var fsSub = Math.min.apply(null, subs.map(function (x) { return x.fs; }));
    var rotSerieCabe = visiveis.every(function (se) { return medir(se.curto, fsSerie, 600) <= cw + gap * 0.9; });
    var padT = fsV * 1.6;
    var padB = (rotSerieCabe ? fsSerie * 1.7 : fs * 0.5) + fsCat * (0.35 + catLinhas * 1.18) + subLinhas * fsSub * 1.18 +
      (temSub ? fsSub * 0.25 : 0) + (cfg.agrupar ? fs * 2.1 : fs * 0.3);
    var plotH = Math.max(fs * 5, H - padT - padB);
    H = padT + plotH + padB;

    var maxV = 0;
    visiveis.forEach(function (se) { se.valores.forEach(function (v) { if (v > maxV) maxV = v; }); });
    var yMax = Math.min(100, Math.max(50, Math.ceil((maxV + 0.001) / 10) * 10));
    var passo = yMax <= 60 ? 10 : 20;
    function y(v) { return padT + plotH * (1 - v / yMax); }

    var sv = svgRaiz(W, H, cfg.titulo);
    // grade recessiva: linhas finas e contínuas, um tom acima da superfície
    for (var t = 0; t <= yMax; t += passo) {
      s("line", { x1: padL, x2: W - padR, y1: y(t), y2: y(t), "class": t === 0 ? "tl-eixo" : "tl-grade" }, sv);
      var tx = s("text", { x: padL - fs * 0.4, y: y(t), "font-size": fsEixo, "text-anchor": "end",
        "dominant-baseline": "middle", "class": "tl-tx2 tl-num" }, sv);
      tx.textContent = num(t) + "%";
    }

    cfg.categorias.forEach(function (cat, ci) {
      var gx0 = padL + ci * gw;
      var largG = nS * cw + (nS - 1) * gap;
      var x0 = gx0 + (gw - largG) / 2;
      visiveis.forEach(function (se, si) {
        var v = se.valores[ci], x = x0 + si * (cw + gap);
        var topo = y(v), alt = y(0) - topo;
        var marca;
        if (v > 0) {
          marca = s("path", { d: pathColuna(x, topo, cw, alt, 4), "class": "tl-marca" }, sv);
          marca.style.fill = cor(se.corVar);
        } else {
          // zero de verdade (ninguém naquele nível): alvo invisível para a dica
          marca = s("rect", { x: x, y: y(0) - 6, width: cw, height: 6, "class": "tl-marca", fill: "transparent" }, sv);
        }
        var aria = se.rotulo + ", " + cat.rotulo + ": " + pct(v) +
          (se.contagens ? " (" + num(se.contagens[ci]) + " de " + num(soma(se.contagens)) + ")" : "");
        marca.setAttribute("tabindex", "0");
        marca.setAttribute("data-foco", "col-" + se.id + "-" + ci);
        marca.setAttribute("role", "img");
        marca.setAttribute("aria-label", limpo(aria));
        ligar(marca, function () {
          var itens = [{ valor: pct(v), rotulo: se.rotulo + " · " + cat.rotulo, cor: cor(se.corVar) }];
          if (se.contagens) itens.push({ valor: num(se.contagens[ci]) + " de " + num(soma(se.contagens)), rotulo: "respostas neste nível" });
          return itens;
        });
        var rv = s("text", { x: x + cw / 2, y: topo - fsV * 0.4, "font-size": fsV, "text-anchor": "middle",
          "class": "tl-tinta tl-num", "font-weight": 700 }, sv);
        rv.textContent = pct(v);
        // nome curto da série sob a coluna: identidade que não depende de cor
        if (rotSerieCabe) {
          var rs = s("text", { x: x + cw / 2, y: y(0) + fsSerie * 1.25, "font-size": fsSerie, "text-anchor": "middle",
            "class": "tl-tx2", "font-weight": 600 }, sv);
          rs.textContent = limpo(se.curto);
        }
      });
      var yc = y(0) + (rotSerieCabe ? fsSerie * 1.7 : fs * 0.5) + fsCat;
      textoSvg(sv, cats[ci], gx0 + gw / 2, yc, fsCat, { "text-anchor": "middle", "class": "tl-tinta", "font-weight": 700 });
      if (cat.sub) {
        var ys = yc + (cats[ci].length - 1) * fsCat * 1.18 + fsSub * 1.3;
        var ts = textoSvg(sv, subs[ci].linhas, gx0 + gw / 2, ys, fsSub, { "text-anchor": "middle", "class": "tl-tx2", "font-style": "italic" });
        if (cat.subLang) ts.setAttribute("lang", cat.subLang);
      }
    });

    // ênfase N1+N2 e N3+N4: colchetes sob as categorias
    if (cfg.agrupar && nC === 4) {
      var yb = padT + plotH + padB - fs * 1.55;
      [[0, 1, "Níveis 1 + 2"], [2, 3, "Níveis 3 + 4"]].forEach(function (g) {
        var xa = padL + g[0] * gw + gw * 0.1, xb = padL + (g[1] + 1) * gw - gw * 0.1;
        s("path", { d: "M" + xa + "," + (yb - fs * 0.35) + "V" + yb + "H" + xb + "V" + (yb - fs * 0.35), "class": "tl-colchete" }, sv);
        var tb = s("text", { x: (xa + xb) / 2, y: yb + fs * 0.95, "font-size": fs * 0.78, "text-anchor": "middle",
          "class": "tl-tx2", "font-weight": 700 }, sv);
        tb.textContent = g[2];
      });
    }
    alvo.appendChild(sv);
    return sv;
  }

  function soma(a) { return (a || []).reduce(function (x, y) { return x + (y || 0); }, 0); }

  /* ══ escala fixa 1–4 (média) ═══════════════════════════════════════
     Compartilhada entre o eixo do cabeçalho e as barras de cada linha, para
     que as marcas 1, 2, 3, 4 caiam no mesmo x em todas as linhas. */
  function escalaMedia(W, fs) {
    var folga = medir("4,00", fs * 0.9, 700) + fs * 0.7;
    var x1 = fs * 0.3, x4 = Math.max(x1 + 40, W - folga);
    return { x1: x1, x4: x4, x: function (v) { return x1 + (Math.max(1, Math.min(4, v)) - 1) / 3 * (x4 - x1); } };
  }
  function eixoMedia(alvo) {
    alvo.textContent = "";
    var fs = base(), W = Math.max(80, alvo.clientWidth), H = Math.max(fs * 1.2, alvo.clientHeight);
    var sc = escalaMedia(W, fs), sv = svgRaiz(W, H, "Escala de 1 a 4");
    sv.setAttribute("aria-hidden", "true");
    [1, 2, 3, 4].forEach(function (v) {
      var t = s("text", { x: sc.x(v), y: H - fs * 0.25, "font-size": fs * 0.75, "text-anchor": v === 1 ? "start" : "middle",
        "class": "tl-tx2 tl-num", "font-weight": 600 }, sv);
      t.textContent = String(v);
    });
    alvo.appendChild(sv);
  }
  /* cfg = { media, corVar, aria, dica:[itens], foco, escala } — média nula não
     desenha nada; `foco` é a chave estável do alvo focável (o telão redesenha
     a cada retrato novo e devolve o foco pelo data-foco); `escala` é a
     VISAO.escala da sessão (arredondamento do número ao lado da barra) */
  function barraMedia(alvo, cfg) {
    alvo.textContent = "";
    var fs = base(), W = Math.max(80, alvo.clientWidth), H = Math.max(fs * 1.4, alvo.clientHeight);
    var sc = escalaMedia(W, fs), sv = svgRaiz(W, H, cfg.aria);
    [1, 2, 3, 4].forEach(function (v) { s("line", { x1: sc.x(v), x2: sc.x(v), y1: 0, y2: H, "class": v === 1 ? "tl-eixo" : "tl-grade" }, sv); });
    if (cfg.media != null && isFinite(cfg.media)) {
      var bh = Math.min(fs * 1.5, H * 0.56), y0 = (H - bh) / 2, xm = sc.x(cfg.media);
      var p = s("path", { d: pathBarraH(sc.x1, y0, xm - sc.x1, bh, 4), "class": "tl-marca" }, sv);
      p.style.fill = cor(cfg.corVar || "--tl-serie-media");
      var alvoDica = s("rect", { x: sc.x1, y: y0 - 4, width: Math.max(8, xm - sc.x1), height: bh + 8, fill: "transparent",
        tabindex: 0, role: "img", "aria-label": limpo(cfg.aria), "class": "tl-alvo", "data-foco": cfg.foco || null }, sv);
      ligar(alvoDica, function () { return cfg.dica || [{ valor: media(cfg.media, cfg.escala), rotulo: "média 1–4" }]; });
      var t = s("text", { x: xm + fs * 0.35, y: y0 + bh / 2, "font-size": fs * 0.9, "dominant-baseline": "central",
        "class": "tl-tinta tl-num", "font-weight": 700 }, sv);
      t.textContent = media(cfg.media, cfg.escala);
    }
    alvo.appendChild(sv);
  }

  /* ══ barra segmentada 100% (distribuição por nível) ════════════════
     cfg = { partes:[{ valor (percentual inteiro), contagem, rotulo, curto, corVar }],
             aria, comTexto:bool, focavel:bool, altura, foco }
     Cada parte é um bloco próprio com 2px de respiro; parte zero não
     desenha nada; texto só entra se couber com folga (senão vai para a dica
     e para a tabela). Com `curto` ("N2"), o bloco diz o nível — a rampa
     clara se confunde no projetor e a posição não basta quando falta um
     nível: "N2 22%", ou só "N2" se o percentual não couber. */
  function barraSegmentada(alvo, cfg) {
    alvo.textContent = "";
    var fs = base(), W = Math.max(60, alvo.clientWidth), H = Math.max(10, cfg.altura || alvo.clientHeight);
    var bh = Math.min(H, fs * 1.75), y0 = (H - bh) / 2;
    var sv = svgRaiz(W, H, cfg.aria);
    var partes = cfg.partes.filter(function (p) { return p.valor > 0; });
    var total = soma(partes.map(function (p) { return p.valor; })) || 1;
    var GAP = 2, util = W - GAP * Math.max(0, partes.length - 1), x = 0;
    var fsT = fs * 0.78;
    partes.forEach(function (p) {
      var w = util * p.valor / total;
      var r = s("rect", { x: x, y: y0, width: Math.max(0.5, w), height: bh, rx: Math.min(4, w / 2), "class": "tl-marca" }, sv);
      r.style.fill = cor(p.corVar);
      aplicarAro(r, p.corVar);
      var desc = p.rotulo + ": " + pct(p.valor) + (p.contagem != null ? " (" + num(p.contagem) + ")" : "");
      if (cfg.focavel) {
        r.setAttribute("tabindex", "0"); r.setAttribute("role", "img"); r.setAttribute("aria-label", limpo(desc));
        r.setAttribute("data-foco", (cfg.foco || "seg") + "-" + cfg.partes.indexOf(p));
      }
      ligar(r, function () {
        var it = [{ valor: pct(p.valor), rotulo: p.rotulo, cor: cor(p.corVar) }];
        if (p.contagem != null) it.push({ valor: num(p.contagem), rotulo: p.contagem === 1 ? "resposta" : "respostas" });
        return it;
      });
      var opcoes = p.curto ? [p.curto + " " + pct(p.valor), p.curto] : [pct(p.valor)];
      var rot = null;
      for (var oi = 0; oi < opcoes.length && !rot; oi++) if (medir(opcoes[oi], fsT, 700) + fs * 0.7 <= w) rot = opcoes[oi];
      if (cfg.comTexto && rot && bh >= fsT * 1.2) {
        var t = s("text", { x: x + fs * 0.35, y: y0 + bh / 2, "font-size": fsT, "dominant-baseline": "central",
          "font-weight": 700, "class": "tl-num" }, sv);
        t.style.fill = tintaSobre(p.corVar);
        t.setAttribute("pointer-events", "none");
        t.textContent = rot;
      }
      x += w + GAP;
    });
    alvo.appendChild(sv);
    return sv;
  }

  /* ══ A · régua de maturidade 1–4 ═══════════════════════════════════
     As faixas têm a largura verdadeira dos cortes da sessão (na pont-v1,
     1–1,5 · 1,5–2,5 · 2,5–3,5 · 3,5–4): o nível 1 e o 4 são mais estreitos
     de propósito.
     cfg = { media|null, niveis:[{nivel,nome,original}], coresVar:[4], mensagem, escala }
     `original` (nome no idioma do modelo de origem) vai numa linha menor,
     em itálico, sob o nome em português. `escala` é a VISAO.escala da sessão:
     dela saem os cortes das faixas, as marcas e o arredondamento da média. */
  function regua(alvo, cfg) {
    alvo.textContent = "";
    var fs0 = base(), W = Math.max(200, alvo.clientWidth), H = Math.max(fs0 * 6, alvo.clientHeight);
    var temOrig = (cfg.niveis || []).some(function (n) { return n && n.original; });
    // altura do conteúdo na escala-base; cresce até 1,6× se sobrar espaço
    // (o número da média é o que a sala lê de longe) e centraliza na vertical
    // (nomes dos níveis: até duas linhas de 0,85·f com entrelinha 1,2)
    function altura(f) {
      return f * 2.1 * 1.55 + f * 0.9 + f * 0.45 + f * 2.4 + f * 0.85 * (1.35 + 1.2 + 0.45) + (temOrig ? f * 0.72 * 1.4 : 0);
    }
    var fs = fs0 * Math.max(1, Math.min(1.45, (H * 0.96) / altura(fs0)));
    var oy = Math.max(0, (H - altura(fs)) / 2);
    var sv = svgRaiz(W, H, cfg.aria);
    var mx = fs0 * 0.8, x1 = mx, x4 = W - mx;
    function x(v) { return x1 + (v - 1) / 3 * (x4 - x1); }
    var cortes = [1].concat(cortesDe(cfg.escala), [4]);
    var fsMarca = fs * 2.1;
    var yTicks = oy + fsMarca * 1.55 + fs * 0.9, bh = fs * 2.4, yb = yTicks + fs * 0.45;
    cortes.forEach(function (c) {
      var t = s("text", { x: x(c), y: yTicks, "font-size": fs * 0.78, "text-anchor": c === 1 ? "start" : c === 4 ? "end" : "middle",
        "class": "tl-tx2 tl-num", "font-weight": 600 }, sv);
      t.textContent = corteTexto(c);
    });
    var fsNome = fs * 0.85;
    for (var i = 0; i < 4; i++) {
      var xa = x(cortes[i]) + (i ? 1 : 0), xb = x(cortes[i + 1]) - (i < 3 ? 1 : 0);
      var r = s("rect", { x: xa, y: yb, width: xb - xa, height: bh, rx: 4 }, sv);
      r.style.fill = cor(cfg.coresVar[i]);
      aplicarAro(r, cfg.coresVar[i]);
      var tn = s("text", { x: (xa + xb) / 2, y: yb + bh / 2, "font-size": fs * 0.95, "text-anchor": "middle",
        "dominant-baseline": "central", "font-weight": 700 }, sv);
      tn.style.fill = tintaSobre(cfg.coresVar[i]);
      tn.textContent = "N" + (i + 1);
      var nv = (cfg.niveis || [])[i] || {};
      var q = caber(nv.nome || "", xb - xa - fs * 0.4, fsNome, 600, 2, fs0 * 0.75);
      textoSvg(sv, q.linhas, (xa + xb) / 2, yb + bh + q.fs * 1.35, q.fs, { "text-anchor": "middle", "class": "tl-tinta", "font-weight": 600 });
      if (nv.original) {
        var qo = caber(nv.original, xb - xa - fs * 0.4, Math.max(fs * 0.72, fs0 * 0.75), 400, 1, fs0 * 0.75);
        var to = textoSvg(sv, qo.linhas, (xa + xb) / 2, yb + bh + q.fs * 1.35 + (q.linhas.length - 1) * q.fs * 1.18 + qo.fs * 1.3, qo.fs,
          { "text-anchor": "middle", "class": "tl-tx2", "font-style": "italic" });
        to.setAttribute("lang", "en");
      }
    }
    if (cfg.media != null && isFinite(cfg.media)) {
      var xm = x(Math.max(1, Math.min(4, cfg.media)));
      s("line", { x1: xm, x2: xm, y1: yTicks + fs * 0.25, y2: yb + bh + fs * 0.25, "class": "tl-ponteiro" }, sv);
      s("circle", { cx: xm, cy: yb + bh / 2, r: fs * 0.42, "class": "tl-ponteiro-p" }, sv);
      var lm = s("text", { x: xm, y: oy + fsMarca * 1.05, "font-size": fsMarca, "text-anchor": xm < W * 0.12 ? "start" : xm > W * 0.88 ? "end" : "middle",
        "class": "tl-tinta", "font-weight": 800 }, sv);
      lm.textContent = media(cfg.media, cfg.escala);
    } else if (cfg.mensagem) {
      var tm = s("text", { x: W / 2, y: oy + fsMarca * 0.95, "font-size": fs * 1.05, "text-anchor": "middle", "class": "tl-tx2", "font-weight": 600 }, sv);
      tm.textContent = limpo(cfg.mensagem);
    }
    alvo.appendChild(sv);
  }

  /* ══ D · heatmap escolas × Q01–Q10 ═════════════════════════════════
     cfg = { titulo, colunas:[{codigo,titulo,peso}], coresVar:[4], nomesNivel:[4],
             linhas:[{ chave, rotulo, sub, valores:{Q01:m}|null, status,
                       fortes:[], frageis:[], caixa:bool, clicavel:bool,
                       limitada:bool }],
             aoSelecionar(chave), escala }
     `escala` é a VISAO.escala da sessão: a cor da célula é o nível da média
     da dimensão pelos cortes dela. Em sessão com pesos, a dimensão de peso
     2 ou 3 leva "peso 2" / "peso 3" ao lado do código, em texto menor.
     Linha sem valores (escola sem respostas): uma faixa com contorno
     fino e o texto do status — nenhuma cor de nível, nenhum número.
     Rótulos: nunca abaixo de 12 px (piso do telão). O sub-rótulo ("n 2 ·
     amostra limitada") vale para a página inteira — todas as linhas ou
     nenhuma —, e a amostra limitada também tem um marcador fixo (◆, na
     legenda do telão) que não depende de sobrar altura. Nome longo quebra
     em até 3 linhas antes de qualquer corte; o corte com "…" é o último
     recurso, com o nome completo no <title> e no aria-label. */
  function heatmap(alvo, cfg) {
    alvo.textContent = "";
    var fs = base(), W = Math.max(400, alvo.clientWidth), H = Math.max(200, alvo.clientHeight);
    var nCol = cfg.colunas.length, linhas = cfg.linhas;
    var fsRot = fs * 0.86, fsMin = fs * 0.75, fsSub = fs * 0.75;
    var temLimitada = linhas.some(function (l) { return l.limitada; });
    var maxRot = 0;
    linhas.forEach(function (l) { maxRot = Math.max(maxRot, medir(l.rotulo, fsRot, 600)); });
    var Lw = Math.max(W * 0.15, Math.min(W * 0.27, maxRot + fs * (temLimitada ? 1.95 : 1.6)));
    var cw = (W - Lw) / nCol;
    var larRot = Lw - fs * (temLimitada ? 1.85 : 1.5);

    var fsCod = fs * 0.86;
    var tit = cfg.colunas.map(function (c) { return caber(c.titulo, cw - fs * 0.35, fs * 0.78, 400, 3, fsMin); });
    var fsTit = Math.min.apply(null, tit.map(function (t) { return t.fs; }));
    tit = cfg.colunas.map(function (c) { return { linhas: quebrar(c.titulo, cw - fs * 0.35, fsTit, 400) }; });
    var nTit = Math.max.apply(null, tit.map(function (t) { return t.linhas.length; }));
    // Peso da dimensão na média geral (só em sessão com pesos; peso 1 não
    // leva rótulo): ao lado do código se couber em todas as colunas, senão
    // numa linha própria sob o código. Sempre no piso de 12 px, nunca abaixo.
    var pesos = cfg.colunas.map(function (c) { return rotuloPeso(c, cfg.escala); });
    var temPeso = pesos.some(Boolean), fsPeso = fsMin;
    var pesoAoLado = temPeso && cfg.colunas.every(function (c, ci) {
      return !pesos[ci] || medir(c.codigo, fsCod, 800) + medir(" · " + pesos[ci], fsPeso, 400) <= cw - fs * 0.25;
    });
    var linhaPeso = temPeso && !pesoAoLado ? fsPeso * 1.25 : 0;
    var cabH = fsCod * 1.3 + linhaPeso + nTit * fsTit * 1.18 + fs * 0.45;

    var temCaixa = linhas.length && linhas[0].caixa;
    var vaoCaixa = temCaixa ? fs * 0.55 : 0;
    // A altura da linha sai do espaço disponível (nada de rolagem no telão);
    // o piso só evita linhas ilegíveis em janelas muito baixas.
    var rh = Math.max(fs * 1.35, Math.min(fs * 3.1, (H - cabH - vaoCaixa - 2) / Math.max(1, linhas.length)));
    H = cabH + vaoCaixa + rh * linhas.length + 2;
    var sv = svgRaiz(W, H, cfg.titulo);

    cfg.colunas.forEach(function (c, ci) {
      var cx = Lw + ci * cw + cw / 2;
      var tc = s("text", { x: cx, y: fsCod, "font-size": fsCod, "text-anchor": "middle", "class": "tl-tinta", "font-weight": 800 }, sv);
      if (pesos[ci] && pesoAoLado) {
        s("tspan", null, tc).textContent = limpo(c.codigo);
        s("tspan", { "font-size": fsPeso, "font-weight": 400, "class": "tl-tx2" }, tc).textContent = "\u00a0·\u00a0" + pesos[ci];
      } else {
        tc.textContent = limpo(c.codigo);
        if (pesos[ci]) {
          var tp = s("text", { x: cx, y: fsCod * 1.3 + fsPeso * 0.85, "font-size": fsPeso, "text-anchor": "middle", "class": "tl-tx2" }, sv);
          tp.textContent = pesos[ci];
        }
      }
      textoSvg(sv, tit[ci].linhas, cx, fsCod * 1.3 + linhaPeso + fsTit, fsTit, { "text-anchor": "middle", "class": "tl-tx2" });
    });

    // Rótulos de todas as linhas para uma altura `alt`: tenta 1 linha, depois
    // 2 e 3 (se a altura comportar), sempre com piso de 12 px.
    function cabe(q, peso) { return q.linhas.every(function (x) { return medir(x, q.fs, peso) <= larRot + 0.5; }); }
    function rotulos(alt) {
      var maxL = Math.max(1, Math.min(3, Math.floor(alt / (fsMin * 1.18))));
      var cortou = false;
      var qs = linhas.map(function (l) {
        var peso = l.caixa ? 800 : 600;
        for (var nl = 1; nl <= maxL; nl++) {
          var teto = Math.min(fsRot, alt / (nl * 1.18));
          if (teto < fsMin) break;
          var q = caber(l.rotulo, larRot, teto, peso, nl, fsMin, false);
          if (q.linhas.length <= nl && cabe(q, peso)) return q;
        }
        var qc = caber(l.rotulo, larRot, Math.max(fsMin, Math.min(fsRot, alt / (maxL * 1.18))), peso, maxL, fsMin, true);
        if (qc.cortado) cortou = true;
        return qc;
      });
      return { qs: qs, cortou: cortou };
    }
    var espSub = fsSub * 1.35;
    var temSubs = linhas.some(function (l) { return l.sub; });
    var mostrarSub = false, rr = null;
    if (temSubs && rh - espSub - 2 >= fsMin * 1.18) {
      rr = rotulos(rh - espSub - 2);
      mostrarSub = !rr.cortou; // sub só se nenhum nome precisar de corte por causa dele
    }
    if (!mostrarSub) rr = rotulos(rh - 2);

    linhas.forEach(function (l, li) {
      var ry = cabH + li * rh + (l.caixa ? 0 : vaoCaixa);
      var q = rr.qs[li];
      var temSub = mostrarSub && l.sub;
      var blocoH = q.linhas.length * q.fs * 1.18 + (temSub ? espSub : 0);
      var ty = ry + (rh - blocoH) / 2 + q.fs * 0.9;
      var g = s("g", { "class": "tl-hm-rot" + (l.clicavel ? " tl-clicavel" : "") }, sv);
      if (q.cortado) s("title", null, g).textContent = limpo(l.rotulo);
      textoSvg(g, q.linhas, 0, ty, q.fs, { "class": "tl-tinta", "font-weight": l.caixa ? 800 : 600 });
      if (temSub) {
        var ts = s("text", { x: 0, y: ty + (q.linhas.length - 1) * q.fs * 1.18 + fsSub * 1.25, "font-size": fsSub, "class": "tl-tx2" }, g);
        ts.textContent = limpo(l.sub);
      }
      if (l.limitada) {
        var lm = s("text", { x: Lw - fs * 1.05, y: ry + rh / 2, "font-size": fs * 0.8, "text-anchor": "end", "dominant-baseline": "central",
          "class": "tl-tinta tl-hm-limitada", "aria-hidden": "true" }, g);
        lm.textContent = "◆";
      }
      if (l.clicavel) {
        var seta = s("text", { x: Lw - fs * 0.55, y: ry + rh / 2, "font-size": fs, "text-anchor": "end", "dominant-baseline": "central",
          "class": "tl-tx2", "aria-hidden": "true" }, g);
        seta.textContent = "›";
        var hit = s("rect", { x: 0, y: ry, width: Lw - fs * 0.3, height: rh, fill: "transparent" }, g);
        hit.setAttribute("pointer-events", "all");
        g.setAttribute("tabindex", "0");
        g.setAttribute("data-foco", "hm-" + l.chave);
        g.setAttribute("role", "button");
        g.setAttribute("aria-label", limpo("Abrir análise da escola: " + l.rotulo + (l.limitada ? " (amostra limitada)" : "")));
        g.addEventListener("click", function () { cfg.aoSelecionar(l.chave); });
        g.addEventListener("keydown", function (e) {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); cfg.aoSelecionar(l.chave); }
        });
      }

      if (!l.valores) {
        s("rect", { x: Lw + 1, y: ry + 1, width: W - Lw - 2, height: rh - 2, rx: 3, "class": "tl-hm-vazio" }, sv);
        var tv = s("text", { x: Lw + (W - Lw) / 2, y: ry + rh / 2, "font-size": fs * 0.8, "text-anchor": "middle",
          "dominant-baseline": "central", "class": "tl-tx2", "font-style": "italic" }, sv);
        tv.textContent = limpo(l.status || "Sem respostas");
        return;
      }
      cfg.colunas.forEach(function (c, ci) {
        var m = l.valores[c.codigo];
        var x = Lw + ci * cw;
        if (m == null || !isFinite(m)) return; // sem valor, sem célula
        var nv = nivelDaMedia(m, cfg.escala);
        var corVar = cfg.coresVar[nv - 1];
        var rect = s("rect", { x: x + 1, y: ry + 1, width: cw - 2, height: rh - 2, rx: 3, "class": "tl-marca tl-hm-cel" }, sv);
        rect.style.fill = cor(corVar);
        aplicarAro(rect, corVar);
        var forte = (l.fortes || []).indexOf(c.codigo) >= 0, fragil = (l.frageis || []).indexOf(c.codigo) >= 0;
        var marca = forte ? " ▲" : fragil ? " ▼" : "";
        var fsCel = Math.max(fsMin, Math.min(fs * 0.9, rh * 0.42));
        var txtCel = media(m, cfg.escala);
        while (medir(txtCel + marca, fsCel, 700) > cw - fs * 0.3 && fsCel > fsMin) fsCel -= 0.5;
        var tt = s("text", { x: x + cw / 2, y: ry + rh / 2, "font-size": fsCel, "text-anchor": "middle", "dominant-baseline": "central",
          "font-weight": 700, "class": "tl-num", "pointer-events": "none" }, sv);
        tt.style.fill = tintaSobre(corVar);
        tt.textContent = txtCel + marca;
        ligar(rect, function () {
          var it = [{ valor: txtCel, rotulo: l.rotulo + " · " + c.codigo + " " + c.titulo, cor: cor(corVar) },
            { valor: "Nível " + nv, rotulo: (cfg.nomesNivel || [])[nv - 1] || "" }];
          if (forte) it.push({ valor: "▲", rotulo: "entre as duas maiores médias" });
          if (fragil) it.push({ valor: "▼", rotulo: "entre as três menores médias" });
          return it;
        });
      });
    });
    alvo.appendChild(sv);
    return sv;
  }

  /* ══ análise de uma escola: Q01–Q10 em barras na escala 1–4 ══════════
     cfg = { titulo, colunas:[{codigo,titulo,peso}], valores:{Q01:m}, fortes, frageis, corVar, escala }
     `escala` é a VISAO.escala da sessão (nível e arredondamento de cada
     dimensão; em sessão com pesos, "peso 2" / "peso 3" depois do título). */
  function barrasDimensoes(alvo, cfg) {
    alvo.textContent = "";
    var fs = base(), W = Math.max(320, alvo.clientWidth), H = Math.max(fs * 14, alvo.clientHeight);
    var n = cfg.colunas.length, fsR = fs * 0.82;
    // peso da dimensão na média geral, depois do título (só em sessão com pesos)
    var pesos = cfg.colunas.map(function (c) { var t = rotuloPeso(c, cfg.escala); return t ? " · " + t : ""; });
    var Lw = Math.min(W * 0.42, Math.max.apply(null, cfg.colunas.map(function (c, i) {
      return medir(c.codigo + " · " + c.titulo, fsR, 600) + (pesos[i] ? medir(pesos[i], fsR, 400) : 0);
    })) + fs);
    var cabH = fs * 1.3, rh = Math.min(fs * 2.4, (H - cabH) / n);
    H = cabH + rh * n;
    var sv = svgRaiz(W, H, cfg.titulo);
    var sc = escalaMedia(W - Lw - fs * 1.4, fs);
    function x(v) { return Lw + sc.x(v); }
    [1, 2, 3, 4].forEach(function (v) {
      s("line", { x1: x(v), x2: x(v), y1: cabH - fs * 0.2, y2: H, "class": v === 1 ? "tl-eixo" : "tl-grade" }, sv);
      var t = s("text", { x: x(v), y: cabH - fs * 0.45, "font-size": fs * 0.75, "text-anchor": "middle", "class": "tl-tx2 tl-num", "font-weight": 600 }, sv);
      t.textContent = String(v);
    });
    cfg.colunas.forEach(function (c, i) {
      var ry = cabH + i * rh, m = cfg.valores ? cfg.valores[c.codigo] : null;
      var rot = s("text", { x: 0, y: ry + rh / 2, "font-size": fsR, "dominant-baseline": "central", "class": "tl-tinta", "font-weight": 600 }, sv);
      if (pesos[i]) {
        s("tspan", null, rot).textContent = limpo(c.codigo + " · " + c.titulo);
        s("tspan", { "font-weight": 400, "class": "tl-tx2" }, rot).textContent = pesos[i].replace(/ /g, "\u00a0");
      } else rot.textContent = limpo(c.codigo + " · " + c.titulo);
      if (m == null || !isFinite(m)) return;
      var bh = Math.min(fs * 1.2, rh * 0.55), y0 = ry + (rh - bh) / 2;
      var p = s("path", { d: pathBarraH(x(1), y0, x(m) - x(1), bh, 4), "class": "tl-marca" }, sv);
      p.style.fill = cor(cfg.corVar || "--tl-serie-media");
      var forte = (cfg.fortes || []).indexOf(c.codigo) >= 0, fragil = (cfg.frageis || []).indexOf(c.codigo) >= 0;
      var tv = s("text", { x: x(m) + fs * 0.35, y: ry + rh / 2, "font-size": fs * 0.82, "dominant-baseline": "central",
        "class": "tl-tinta tl-num", "font-weight": 700 }, sv);
      tv.textContent = media(m, cfg.escala) + (forte ? " ▲" : fragil ? " ▼" : "");
      ligar(p, function () {
        return [{ valor: media(m, cfg.escala), rotulo: c.codigo + " " + c.titulo }, { valor: "Nível " + nivelDaMedia(m, cfg.escala), rotulo: "pela média da dimensão" }];
      });
    });
    alvo.appendChild(sv);
  }

  /* ══ tabela alternativa (gêmea acessível de cada gráfico) ══════════
     cfg = { legenda, cls, colunas:[{rotulo, num:bool, cls}], linhas:[[células]], cabecalhoLinha:bool }
     Célula: texto ou número; ou um nó, ou uma lista de nós e textos, quando
     precisa de marcação (nome original em inglês, salvaguarda em destaque). */
  function tabela(cfg) {
    var t = h("table", { cls: "tl-tabela" + (cfg.cls ? " " + cfg.cls : "") });
    if (cfg.legenda) t.appendChild(h("caption", { text: cfg.legenda }));
    var tr = h("tr");
    function clsCol(c) { return [c.num ? "tl-num-c" : "", c.cls || ""].filter(Boolean).join(" "); }
    cfg.colunas.forEach(function (c) { tr.appendChild(h("th", { text: c.rotulo, cls: clsCol(c), attrs: { scope: "col" } })); });
    t.appendChild(h("thead", null, [tr]));
    var tb = h("tbody");
    cfg.linhas.forEach(function (l) {
      var r = h("tr");
      l.forEach(function (v, i) {
        var col = cfg.colunas[i] || {};
        var cab = i === 0 && cfg.cabecalhoLinha !== false;
        var nos = Array.isArray(v) ? v : (v && typeof v === "object" && v.nodeType ? [v] : null);
        r.appendChild(h(cab ? "th" : "td", { text: nos ? null : (v == null ? "—" : v), cls: clsCol(col), attrs: cab ? { scope: "row" } : null }, nos));
      });
      tb.appendChild(r);
    });
    t.appendChild(tb);
    return t;
  }

  return {
    h: h, s: s, limpo: limpo, num: num, media: media, pct: pct, pp: pp, soma: soma, nivelDaMedia: nivelDaMedia,
    escalaNova: escalaNova, cortesDe: cortesDe, corteTexto: corteTexto, cortesTexto: cortesTexto, faixasTexto: faixasTexto,
    comPesos: comPesos, rotuloPeso: rotuloPeso,
    base: base, medir: medir, quebrar: quebrar, caber: caber, cor: cor, resolver: resolver, tintaSobre: tintaSobre,
    precisaAro: precisaAro, aplicarAro: aplicarAro,
    ligar: ligar, esconderTip: esconderTip, legenda: legenda,
    colunasAgrupadas: colunasAgrupadas, escalaMedia: escalaMedia, eixoMedia: eixoMedia, barraMedia: barraMedia,
    barraSegmentada: barraSegmentada, regua: regua, heatmap: heatmap, barrasDimensoes: barrasDimensoes, tabela: tabela
  };
})();
