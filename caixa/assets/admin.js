/* ==========================================================================
   Caixa · Diagnóstico de Maturidade em Educação Corporativa
   Administração — /caixa/admin/

   Por que esta página é assim:
   - O navegador nunca lê nem grava as coleções caixa_*: tudo passa pelas
     callables caixaAdmin({ acao, dados }) e caixaPainel({ sessaoId }), via
     window.CAIXA_API (caixa/assets/caixa-api.js). Quem decide permissão é o
     servidor. Aqui só escondemos o que o papel não pode fazer, para a tela
     não oferecer botões que terminariam em "permission-denied".
   - SPA por hash (#/sessoes/{id}): o GitHub Pages não tem rota dinâmica, e o
     hash não vai para o servidor nem para o cabeçalho Referer.
   - Nenhum dado pessoal em URL, localStorage, sessionStorage ou console. O que
     a tela mostra de pessoa (lista de envios, busca de suporte) já chega
     mínimo e mascarado do servidor. "Sair" encerra o login e recarrega a
     página, para não sobrar nada em memória nem no DOM.
   - Respostas individuais nunca são pedidas ao servidor: o painel usa a
     mesma VISAO agregada do telão (DESIGN §5.5). Não há número mínimo de
     respostas por escola (decisão de 09/12/2026): uma escola com uma só
     resposta mostra as percepções dessa pessoa, então a tela não promete
     "respostas individuais nunca aparecem", só que nome e e-mail não
     aparecem.
   - Toda ação irreversível passa por um diálogo de confirmação; onde o
     contrato pede motivo, o diálogo não deixa seguir sem ele.
   - Formatos de resposta do servidor são lidos com tolerância (lista solta ou
     dentro de { itens } / { sessoes } etc.) porque o contrato do DESIGN fixa
     ações e campos, mas não o envelope de cada retorno.
   ========================================================================== */
(function () {
  "use strict";

  var API = window.CAIXA_API || null;
  var SITE = "https://alunbusiness.md";      // links que vão para QR e telão são sempre os de produção
  var FUSO = "America/Sao_Paulo";
  var BASE = (document.body.getAttribute("data-base") || "/caixa/").replace(/\/?$/, "/");
  var MOTIVO_MIN = 5;                          // motivo curto demais não explica nada na auditoria
  var RE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/; // mesma regra do servidor (DESIGN §4)
  var RE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

  /* ---------------------------------------------------------------------
     Estado em memória. Nada daqui é persistido: recarregar zera tudo.
     --------------------------------------------------------------------- */
  var ST = {
    loteRelatorio: null,   // lote "Um PDF para cada escola" em andamento: { sessaoId, i, n }
    usuario: null,
    eu: null,
    saindo: false,
    geracao: 0,            // cada troca de tela invalida respostas atrasadas da anterior
    sessoes: null,
    config: null,
    filtroSessoes: "ativas",
    ultimaSessao: "",
    sessaoAtual: null,
    // Itens do checklist pendentes que não impedem abrir (certificado e
    // e-mail em demonstração): o diálogo de abertura os lembra.
    checklistAvisos: [],
    // Resultado da exclusão de uma sessão: a página dela some, então o
    // resumo vai para a lista, que o mostra uma vez (o aviso passageiro some em 5 s).
    avisoSessoes: "",
    catalogoEscolas: [],
    benchmarks: [],
    roiModelos: [],
    painel: { timer: null, falhas: 0, auto: true, visao: null, assinatura: "", ultimaOk: null,
              ordem: "padrao", benchEscola: "", abertos: {}, ritmoAnomalo: false },
    envios: { dados: null, filtro: "" },
    suporte: { email: "", r: null },
    escolasLista: [],
    escolaEditando: null,
    auditoria: { itens: [], filtro: "", limite: 100 },
    historico: []
  };

  /* ---------------------------------------------------------------------
     Utilidades
     --------------------------------------------------------------------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c];
    });
  }
  function nada() { return null; }
  function lista(r, chaves) {
    if (Array.isArray(r)) return r;
    if (r && typeof r === "object") {
      for (var i = 0; i < chaves.length; i++) if (Array.isArray(r[chaves[i]])) return r[chaves[i]];
    }
    return [];
  }
  function num(v) { return typeof v === "number" && isFinite(v) ? v : null; }
  function fmtInt(v) { v = num(v); return v == null ? "—" : v.toLocaleString("pt-BR"); }
  /* Régua de cada sessão. Cortes, faixas e pesos são da pontuação congelada
     na sessão e chegam prontos do servidor (VISAO.escala). Esta página mostra
     várias sessões (painel, histórico, comparação): toda média é arredondada
     e toda dimensão é classificada com a escala da PRÓPRIA sessão, passada a
     cada chamada; não existe "escala atual" guardada.
     - sem escala (servidor anterior) ou com a pont-v1: a régua de sempre
       (1,5 · 2,5 · 3,5), com os mesmos números e textos;
     - SEM_REGUA: o servidor não mandou a régua de uma sessão que não é
       pont-v1 (resumos do histórico). Aí a média sai com duas casas, sem
       ajuste de corte, e o nível é só o que o servidor mandou. */
  var CORTES_V1 = [1.5, 2.5, 3.5], SEM_REGUA = { semRegua: true };
  function escalaNova(escala) {
    if (!escala || typeof escala !== "object" || escala === SEM_REGUA || escala.pontuacao === "pont-v1") return null;
    var c = escala.cortes;
    return Array.isArray(c) && c.length === 3 && c.every(function (x) { return num(x) != null; }) &&
      c[0] > 1 && c[0] < c[1] && c[1] < c[2] && c[2] < 4 ? escala : null;
  }
  function cortesDe(escala) {
    if (escala === SEM_REGUA) return null;
    var e = escalaNova(escala);
    return e ? e.cortes : CORTES_V1;
  }
  // Nível da média pelos cortes da sessão, aplicados à média NÃO arredondada
  // (a média igual ao corte já é o nível de cima). Só para pintar a dimensão:
  // o nível geral de cada grupo vem do servidor. Sem régua, null.
  function nivelDaMedia(m, escala) {
    var c = cortesDe(escala);
    if (!c || num(m) == null) return null;
    return m < c[0] ? 1 : m < c[1] ? 2 : m < c[2] ? 3 : 4;
  }
  // Média 1–4 com duas casas sem contradizer o nível (cortes da sessão na
  // média NÃO arredondada): se o arredondado cairia em outro nível, mostra
  // o corte − 0,01 (2,497 → "2,49" na pont-v1, não "2,50 · Nível 2"; 2,746 →
  // "2,74" na pont-v2). Mesma regra de G.media (graficos.js) e de
  // mediaExibicao (functions/src/motor/pontuacao.js).
  function fmtMedia(v, escala) {
    v = num(v);
    if (v == null) return "—";
    var c = cortesDe(escala);
    var r = Math.round(v * 100) / 100;
    if (c && nivelDaMedia(r, escala) !== nivelDaMedia(v, escala)) r = c[nivelDaMedia(v, escala) - 1] - 0.01;
    return r.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  // "1,5" e "1,75": as casas que o corte tem, no mínimo uma.
  function corteTexto(c) {
    return c.toLocaleString("pt-BR", { minimumFractionDigits: 1, maximumFractionDigits: 2 });
  }
  function cortesTexto(escala) {
    var e = escalaNova(escala);
    if (e && typeof e.cortesTexto === "string" && e.cortesTexto) return e.cortesTexto;
    return (cortesDe(escala) || []).map(corteTexto).join(" · ");
  }
  function comPesos(escala) { var e = escalaNova(escala); return !!(e && e.comPesos === true); }
  // "peso 2", "peso 3" para a dimensão (coluna da VISAO); vazio na sessão sem
  // pesos e na dimensão de peso 1, que não leva rótulo.
  function rotuloPeso(coluna, escala) {
    var p = comPesos(escala) && coluna ? num(coluna.peso) : null;
    return p != null && p > 0 && p !== 1 ? "peso " + p.toLocaleString("pt-BR", { maximumFractionDigits: 2 }) : "";
  }
  /* Régua de um resumo do histórico (item de historico.listar ou ponto de
     historico.comparar). O servidor manda `escala` (id da pontuação e
     cortes) em cada resumo, e é ela que vale. Resumo de servidor anterior,
     sem `escala`: só a pont-v1 (ou sessão sem versão, que o servidor lê pela
     pont-v1) tem régua conhecida aqui; as demais ficam SEM_REGUA. */
  function escalaDoResumo(x) {
    if (x && x.escala && typeof x.escala === "object") return x.escala;
    var id = x && x.versoes ? x.versoes.pontuacao : null;
    return id == null || id === "pont-v1" ? null : SEM_REGUA;
  }
  function fmtPct(v) {
    v = num(v);
    return v == null ? "—" : v.toLocaleString("pt-BR", { maximumFractionDigits: 1 }) + "%";
  }
  function fmtNum(v) { v = num(v); return v == null ? "—" : v.toLocaleString("pt-BR", { maximumFractionDigits: 2 }); }
  function fmtReais(v) {
    v = num(v);
    return v == null ? "—" : "R$ " + v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  // Sinal explícito: em ROI%, "−20%" (perda) e "+20%" precisam se distinguir de relance.
  function fmtPctSinal(v) {
    v = num(v);
    return v == null ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toLocaleString("pt-BR", { maximumFractionDigits: 1 }) + "%";
  }
  function listaTextos(x) {
    return (Array.isArray(x) ? x : x ? [x] : []).filter(function (t) { return t != null && t !== ""; }).map(String);
  }
  function paraData(v) {
    if (v == null || v === "") return null;
    if (v instanceof Date) return isNaN(v) ? null : v;
    if (typeof v === "number") return new Date(v);
    if (typeof v === "string") { var d = new Date(v); return isNaN(d) ? null : d; }
    if (typeof v === "object") {
      // Timestamp do Admin SDK chega serializado como { _seconds, _nanoseconds }
      var s = v._seconds != null ? v._seconds : v.seconds;
      if (typeof s === "number") return new Date(s * 1000 + Math.round((v._nanoseconds || v.nanoseconds || 0) / 1e6));
      if (typeof v.toDate === "function") return v.toDate();
    }
    return null;
  }
  function fmtDataHora(v) {
    var d = paraData(v);
    return d ? d.toLocaleString("pt-BR", { timeZone: FUSO, day: "2-digit", month: "2-digit", year: "numeric",
                                            hour: "2-digit", minute: "2-digit" }) : "—";
  }
  function fmtHora(v) {
    var d = paraData(v);
    return d ? d.toLocaleTimeString("pt-BR", { timeZone: FUSO, hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—";
  }
  function fmtDia(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ""));
    return m ? m[3] + "/" + m[2] + "/" + m[1] : (s ? String(s) : "—");
  }
  function slugificar(t) {
    return String(t || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
  }
  // Atraso do certificado: mesmos limites e padrão do servidor
  // (POLITICA.atrasoCertificado* em functions/src/config.js).
  var ATRASO_PADRAO = 1, ATRASO_MIN = 1, ATRASO_MAX = 1440;
  function atrasoDe(cert) {
    var a = cert && cert.atrasoMinutos;
    return typeof a === "number" && isFinite(a) ? a : ATRASO_PADRAO;
  }
  // "entre 1 e 2 minutos": o worker roda a cada minuto, então o envio sai
  // entre o atraso e o atraso + 1 min.
  function textoAtraso(cert) {
    var a = atrasoDe(cert);
    return "entre " + a + " e " + (a + 1) + " minutos";
  }
  function numeroDoCampo(id) {
    var el = $(id); if (!el) return null;
    var t = String(el.value || "").trim().replace(",", ".");
    if (t === "") return null;
    var n = Number(t);
    return isFinite(n) ? n : NaN;
  }
  function valor(id) { var el = $(id); return el ? String(el.value || "").trim() : ""; }
  function marcado(id) { var el = $(id); return !!(el && el.checked); }
  function idSessao(s) { return s && (s.id || s.sessaoId) || ""; }
  function urlSegura(u) { return /^https?:\/\//i.test(String(u || "")) ? String(u) : ""; }

  /* ---------------------------------------------------------------------
     Chamadas ao servidor
     --------------------------------------------------------------------- */
  function normalizarErro(e) {
    e = e || {};
    return {
      codigo: String(e.codigo || e.code || "desconhecido").replace(/^functions\//, ""),
      mensagem: String(e.mensagem || e.message || ""),
      detalhes: e.detalhes || e.details || null
    };
  }
  var ERROS = {
    "unauthenticated": "Seu login expirou. Saia e entre de novo.",
    "permission-denied": "Seu papel não permite esta ação nesta sessão.",
    "invalid-argument": "O servidor recusou algum dado enviado.",
    "failed-precondition": "A ação não é possível no estado atual.",
    "already-exists": "Já existe um registro com esses dados.",
    "not-found": "Registro não encontrado.",
    "resource-exhausted": "Muitas requisições seguidas. Espere alguns segundos.",
    "unavailable": "Servidor indisponível ou sem conexão. Tente de novo.",
    "deadline-exceeded": "O servidor demorou demais para responder. Tente de novo.",
    "aborted": "Houve outra alteração ao mesmo tempo. Recarregue e tente de novo.",
    "internal": "Erro interno no servidor."
  };
  function textoErro(e) {
    e = normalizarErro(e);
    var m = e.mensagem && !/^(internal|INTERNAL|undefined)$/.test(e.mensagem) ? e.mensagem : "";
    var t = m || ERROS[e.codigo] || "Não foi possível concluir.";
    var d = e.detalhes;
    if (d && typeof d === "object") {
      // Item pendente que não bloqueia (certificado em demonstração) não é o
      // motivo da recusa: fica fora da lista.
      var pend = lista(d, ["pendencias", "itens", "checklist"]).filter(function (i) { return i && i.ok === false && i.bloqueia !== false; });
      if (pend.length) t += " Pendências: " + pend.map(function (i) { return i.item || i.id || "?"; }).join("; ") + ".";
      // Recusa com lista simples do que falta (ex.: ligar o certificado numa
      // sessão aberta sem marcas aprovadas ou sem envio de teste).
      var faltam = Array.isArray(d.faltam) ? d.faltam.filter(function (x) { return typeof x === "string" && x; }) : [];
      if (faltam.length && t.indexOf(faltam[0]) < 0) t += " Falta: " + faltam.join(", ") + ".";
      // O servidor cita a situação do envio pelo código interno ("sending");
      // a tela mostra o mesmo rótulo dos chips.
      if (typeof d.status === "string" && STATUS_ENVIO[d.status]) t = t.split('"' + d.status + '"').join("“" + STATUS_ENVIO[d.status][0] + "”");
    }
    return t + " (" + e.codigo + ")";
  }
  function admin(acao, dados, opts) {
    if (!API || typeof API.chamar !== "function") return Promise.reject({ codigo: "unavailable", mensagem: "Ponte com o servidor não carregou." });
    return API.chamar("caixaAdmin", { acao: acao, dados: dados || {} }, opts || {})
      .catch(function (e) { throw normalizarErro(e); });
  }
  function chamarPainel(dados) {
    if (!API || typeof API.chamar !== "function") return Promise.reject({ codigo: "unavailable", mensagem: "" });
    return API.chamar("caixaPainel", dados, { timeoutMs: 20000 }).catch(function (e) { throw normalizarErro(e); });
  }

  /* ---------------------------------------------------------------------
     Avisos (região viva) e estados de carregamento/vazio/erro
     --------------------------------------------------------------------- */
  function anunciar(msg, tipo) {
    var el = tipo === "erro" ? $("cxa-alerta") : $("cxa-anuncio");
    var outro = tipo === "erro" ? $("cxa-anuncio") : $("cxa-alerta");
    if (!el) return;
    outro.classList.remove("cxa-toast--on");
    el.textContent = msg;
    el.classList.add("cxa-toast--on");
    clearTimeout(el._t);
    el._t = setTimeout(function () { el.classList.remove("cxa-toast--on"); el.textContent = ""; }, tipo === "erro" ? 10000 : 5000);
  }
  function htmlCarregando(t) {
    return '<p class="cxa-estado cxa-estado--carregando" role="status"><span class="cxa-giro" aria-hidden="true"></span>' +
      esc(t || "Carregando…") + "</p>";
  }
  function htmlVazio(t) { return '<p class="cxa-estado cxa-estado--vazio">' + esc(t) + "</p>"; }
  function htmlErro(e, acaoRepetir) {
    return '<div class="cxa-estado cxa-estado--erro" role="alert"><p>' + esc(textoErro(e)) + "</p>" +
      (acaoRepetir ? '<button type="button" class="cxa-bt cxa-bt--sec" data-acao="' + esc(acaoRepetir) + '">Tentar de novo</button>' : "") +
      "</div>";
  }
  function cabecalho(titulo, sub) {
    return '<div class="cxa-cab-vista"><h1 id="cxa-h1" tabindex="-1">' + esc(titulo) + "</h1>" +
      (sub ? '<p class="cxa-sub">' + esc(sub) + "</p>" : "") + "</div>";
  }
  function btn(acao, rotulo, tipo, dados, extra) {
    var a = "";
    if (dados) Object.keys(dados).forEach(function (k) { a += " data-" + k + '="' + esc(dados[k]) + '"'; });
    return '<button type="button" class="cxa-bt cxa-bt--' + (tipo || "sec") + '" data-acao="' + esc(acao) + '"' + a + (extra || "") + ">" +
      esc(rotulo) + "</button>";
  }
  function chip(txt, tipo) { return '<span class="cxa-chip cxa-chip--' + (tipo || "neutro") + '">' + esc(txt) + "</span>"; }
  function ocupado(bt, sim, texto) {
    if (!bt) return;
    if (sim) {
      if (!bt.hasAttribute("data-rotulo")) bt.setAttribute("data-rotulo", bt.textContent);
      bt.disabled = true; bt.setAttribute("aria-busy", "true");
      if (texto) bt.textContent = texto;
    } else {
      bt.disabled = false; bt.removeAttribute("aria-busy");
      if (bt.hasAttribute("data-rotulo")) { bt.textContent = bt.getAttribute("data-rotulo"); bt.removeAttribute("data-rotulo"); }
    }
  }
  function erroNoForm(form, msg) {
    var p = form.querySelector(".cxa-form-erro");
    if (!p) { p = document.createElement("p"); p.className = "cxa-form-erro"; p.setAttribute("role", "alert"); form.appendChild(p); }
    p.textContent = msg || "";
    p.hidden = !msg;
  }

  /* Campos de formulário: sem atributo name de propósito. Se o JS falhar e o
     navegador submeter o form, nada vai parar na URL. */
  function campo(o) {
    var id = o.id, dis = o.desab ? " disabled" : "", req = o.obrig ? " required aria-required=\"true\"" : "";
    var ajudaId = o.ajuda ? id + "-ajuda" : "";
    var desc = ajudaId ? ' aria-describedby="' + ajudaId + '"' : "";
    var ajuda = o.ajuda ? '<small id="' + ajudaId + '" class="cxa-ajuda">' + esc(o.ajuda) + "</small>" : "";
    var rot = esc(o.rotulo) + (o.obrig ? ' <span class="cxa-obrig" aria-hidden="true">*</span>' : "");
    var v = o.valor == null ? "" : o.valor;
    if (o.tipo === "checkbox") {
      return '<div class="cxa-campo cxa-campo--check"><label for="' + id + '"><input type="checkbox" id="' + id + '"' +
        (v ? " checked" : "") + dis + desc + (o.muda ? ' data-muda="' + o.muda + '"' : "") + "> " + esc(o.rotulo) + "</label>" + ajuda + "</div>";
    }
    var ctl;
    if (o.tipo === "textarea") {
      ctl = '<textarea id="' + id + '" rows="' + (o.linhas || 3) + '"' + dis + req + desc +
        (o.max ? ' maxlength="' + o.max + '"' : "") + (o.entrada ? ' data-entrada="' + o.entrada + '"' : "") + ">" + esc(v) + "</textarea>";
    } else if (o.tipo === "select") {
      ctl = '<select id="' + id + '"' + dis + req + desc + (o.muda ? ' data-muda="' + o.muda + '"' : "") + ">" +
        (o.opcoes || []).map(function (op) {
          var val = Array.isArray(op) ? op[0] : op, txt = Array.isArray(op) ? op[1] : op;
          return '<option value="' + esc(val) + '"' + (String(val) === String(v) ? " selected" : "") + ">" + esc(txt) + "</option>";
        }).join("") + "</select>";
    } else {
      ctl = '<input id="' + id + '" type="' + (o.tipo || "text") + '" value="' + esc(v) + '"' + dis + req + desc +
        (o.min != null ? ' min="' + o.min + '"' : "") + (o.maxv != null ? ' max="' + o.maxv + '"' : "") +
        (o.passo != null ? ' step="' + o.passo + '"' : "") + (o.max ? ' maxlength="' + o.max + '"' : "") +
        (o.auto ? ' autocomplete="' + o.auto + '"' : ' autocomplete="off"') +
        (o.modo ? ' inputmode="' + o.modo + '"' : "") + (o.padrao ? ' pattern="' + esc(o.padrao) + '"' : "") +
        (o.entrada ? ' data-entrada="' + o.entrada + '"' : "") + ' spellcheck="false">';
    }
    return '<div class="cxa-campo' + (o.largo ? " cxa-campo--largo" : "") + '"><label for="' + id + '">' + rot + "</label>" + ctl + ajuda + "</div>";
  }
  function campoCopiar(id, rotulo, v) {
    return '<div class="cxa-campo cxa-campo--largo"><label for="' + id + '">' + esc(rotulo) + '</label><div class="cxa-copiar">' +
      '<input id="' + id + '" type="text" readonly value="' + esc(v) + '" spellcheck="false">' +
      '<button type="button" class="cxa-bt cxa-bt--sec" data-acao="copiar" data-alvo="' + id + '">Copiar</button></div></div>';
  }

  /* ---------------------------------------------------------------------
     Copiar, baixar, QR
     --------------------------------------------------------------------- */
  function copiarAntigo(texto) {
    var ta = document.createElement("textarea");
    ta.value = texto; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    var ok = false; try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }
  function copiar(texto, bt, campo) {
    function fim(ok) {
      if (!ok) {
        // Sem permissão de área de transferência: deixa o texto selecionado,
        // aí basta Ctrl/Cmd+C.
        if (campo && campo.select) { try { campo.focus(); campo.select(); } catch (e) { /* segue */ } }
        anunciar("Não deu para copiar automaticamente: o texto ficou selecionado, use Ctrl+C (ou Cmd+C).", "erro");
        return;
      }
      anunciar("Copiado para a área de transferência.");
      if (bt) {
        var r = bt.textContent; bt.textContent = "Copiado";
        setTimeout(function () { bt.textContent = r; }, 1800);
      }
    }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(texto).then(function () { fim(true); }, function () { fim(copiarAntigo(texto)); });
    } else fim(copiarAntigo(texto));
  }
  function baixar(nome, conteudo, tipo) {
    var url = URL.createObjectURL(new Blob([conteudo], { type: tipo }));
    var a = document.createElement("a");
    a.href = url; a.download = nome; a.rel = "noopener"; a.style.display = "none";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
  }
  function nomeArquivo(n, ext) {
    n = String(n || "").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+/, "").slice(0, 120) || "caixa";
    if (!new RegExp("\\." + ext + "$", "i").test(n)) n += "." + ext;
    return n;
  }
  /* SVG montado à mão a partir da matriz da biblioteca: assim o QR tem
     rótulo acessível, fundo branco garantido e pode ser baixado para impressão. */
  function qrSvg(texto, rotulo, comCabecalho) {
    if (typeof window.qrcode !== "function") return "";
    var qr;
    try { qr = window.qrcode(0, "M"); qr.addData(texto); qr.make(); } catch (e) { return ""; }
    var n = qr.getModuleCount(), m = 4, t = n + m * 2, d = "";
    for (var r = 0; r < n; r++) for (var c = 0; c < n; c++) if (qr.isDark(r, c)) d += "M" + (c + m) + " " + (r + m) + "h1v1h-1z";
    return (comCabecalho ? '<?xml version="1.0" encoding="UTF-8"?>\n' : "") +
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + t + " " + t + '" shape-rendering="crispEdges" role="img" aria-label="' +
      esc(rotulo) + '"><title>' + esc(rotulo) + '</title><rect width="' + t + '" height="' + t + '" fill="#fff"/><path fill="#000" d="' + d + '"/></svg>';
  }

  /* ---------------------------------------------------------------------
     Diálogo de confirmação genérico (<dialog> nativo: prende o foco e
     devolve ao fechar). Com `executar`, a ação roda com o diálogo aberto e
     o erro do servidor aparece ali mesmo, sem perder o motivo digitado.
     --------------------------------------------------------------------- */
  var DLG = { resolver: null, opts: null, ocupado: false, foco: null };
  var MOTIVO = { nome: "motivo", rotulo: "Motivo (fica registrado na auditoria)", tipo: "textarea", obrig: true, min: MOTIVO_MIN };

  function dialogo(opts) {
    return new Promise(function (resolve) {
      var d = $("cxa-dialogo");
      if (DLG.resolver) DLG.resolver(null);
      DLG.resolver = resolve; DLG.opts = opts; DLG.ocupado = false; DLG.foco = document.activeElement;
      $("dlg-titulo").textContent = opts.titulo || "Confirmar";
      var t = $("dlg-texto"); t.innerHTML = "";
      (Array.isArray(opts.texto) ? opts.texto : [opts.texto]).filter(Boolean).forEach(function (p) {
        var el = document.createElement("p"); el.textContent = p; t.appendChild(el);
      });
      if (opts.html) t.insertAdjacentHTML("beforeend", opts.html);
      var campos = (opts.campos || []).slice();
      if (opts.digitar) campos.push({ nome: "_digitar", rotulo: "Para confirmar, digite " + opts.digitar, tipo: "text", obrig: true, ajuda: opts.ajudaDigitar });
      $("dlg-campos").innerHTML = campos.map(function (c) {
        return campo({ id: "dlg-c-" + c.nome, rotulo: c.rotulo, tipo: c.tipo, valor: c.valor, obrig: c.obrig,
                       ajuda: c.ajuda, opcoes: c.opcoes, linhas: c.linhas || 3, auto: c.auto, max: c.max });
      }).join("");
      $("dlg-erro").textContent = "";
      var ok = $("dlg-ok");
      ok.textContent = opts.rotuloOk || "Confirmar";
      ok.className = "cxa-bt " + (opts.perigo ? "cxa-bt--perigo" : "cxa-bt--pri");
      // O botão OK é o mesmo em todos os diálogos: tira sempre a trava do
      // anterior, senão um travarOk vazaria para o próximo diálogo.
      ok.disabled = false; ok.removeAttribute("aria-busy"); ok.removeAttribute("aria-disabled");
      // travarOk: em ação que apaga de vez, o OK fica visivelmente travado até
      // o texto digitado bater. aria-disabled (e não disabled) mantém o botão
      // focável e anunciado como indisponível; o envio continua conferido por
      // valoresDialogo, que explica o que falta.
      var dig = opts.digitar && opts.travarOk ? $("dlg-c-_digitar") : null;
      if (dig) {
        var avisoTrava = "Digite exatamente " + opts.digitar + " para confirmar.";
        var conferir = function () {
          if (String(dig.value || "").trim() === opts.digitar) {
            ok.removeAttribute("aria-disabled");
            // O aviso de "digite exatamente…" de uma tentativa anterior some
            // quando o texto passa a bater; outros erros (do servidor) ficam.
            if ($("dlg-erro").textContent === avisoTrava) $("dlg-erro").textContent = "";
          } else ok.setAttribute("aria-disabled", "true");
        };
        conferir();
        dig.addEventListener("input", conferir);   // o campo é recriado a cada diálogo: o ouvinte some junto
      }
      $("dlg-cancelar").disabled = false;
      // soAviso: diálogo só informativo (nada a confirmar), um botão só.
      $("dlg-cancelar").hidden = !!opts.soAviso;
      if (typeof d.showModal === "function") d.showModal(); else d.setAttribute("open", "");
      var primeiro = $("dlg-campos").querySelector("input,textarea,select");
      // Sem campos, o foco começa no Cancelar: todo diálogo aqui confirma algo
      // com efeito (abrir, enviar, reenviar…) e Enter não deve confirmar por acidente.
      (primeiro || (opts.soAviso ? ok : $("dlg-cancelar"))).focus();
    });
  }
  function fecharDialogo(resultado) {
    var d = $("cxa-dialogo");
    var r = DLG.resolver; DLG.resolver = null; DLG.ocupado = false;
    if (d.open && typeof d.close === "function") d.close(); else d.removeAttribute("open");
    $("dlg-campos").innerHTML = "";   // não deixa motivo nem e-mail digitado parado no DOM
    if (DLG.foco && document.body.contains(DLG.foco)) { try { DLG.foco.focus(); } catch (e) { /* sem foco anterior */ } }
    if (r) r(resultado);
  }
  function valoresDialogo() {
    var out = {}, campos = (DLG.opts.campos || []).slice();
    // Rótulo legível: sem ele, o campo vazio virava "Preencha: _digitar."
    if (DLG.opts.digitar) campos.push({ nome: "_digitar", rotulo: "o texto de confirmação (" + DLG.opts.digitar + ")", tipo: "text", obrig: true });
    for (var i = 0; i < campos.length; i++) {
      var c = campos[i], el = $("dlg-c-" + c.nome);
      if (!el) continue;
      var v = c.tipo === "checkbox" ? el.checked : String(el.value || "").trim();
      if (c.obrig && c.tipo !== "checkbox" && !v) { el.focus(); throw new Error("Preencha: " + (c.rotulo || c.nome) + "."); }
      if (c.min && v && v.length < c.min) { el.focus(); throw new Error("Escreva ao menos " + c.min + " caracteres em: " + c.rotulo + "."); }
      if (c.tipo === "email" && v && !RE_EMAIL.test(v)) { el.focus(); throw new Error("E-mail inválido."); }
      out[c.nome] = v;
    }
    if (DLG.opts.digitar && out._digitar !== DLG.opts.digitar) {
      $("dlg-c-_digitar").focus();
      throw new Error("Digite exatamente " + DLG.opts.digitar + " para confirmar.");
    }
    delete out._digitar;
    if (typeof DLG.opts.validar === "function") {
      var m = DLG.opts.validar(out);
      if (m) throw new Error(m);
    }
    return out;
  }
  function ligarDialogo() {
    var d = $("cxa-dialogo");
    $("dlg-form").addEventListener("submit", function (ev) {
      ev.preventDefault();
      if (DLG.ocupado || !DLG.opts) return;
      var vals;
      try { vals = valoresDialogo(); } catch (e) { $("dlg-erro").textContent = e.message; return; }
      // OK travado (travarOk) nunca executa, nem por Enter num campo: a trava
      // e a conferência acima usam a mesma regra, isto é só a segunda tranca.
      if ($("dlg-ok").getAttribute("aria-disabled") === "true") {
        $("dlg-erro").textContent = "Digite exatamente " + DLG.opts.digitar + " para confirmar.";
        if ($("dlg-c-_digitar")) $("dlg-c-_digitar").focus();
        return;
      }
      if (typeof DLG.opts.executar !== "function") { fecharDialogo(vals); return; }
      DLG.ocupado = true;
      $("dlg-erro").textContent = "";
      ocupado($("dlg-ok"), true, "Processando…");
      $("dlg-cancelar").disabled = true;
      Promise.resolve().then(function () { return DLG.opts.executar(vals); }).then(function (res) {
        ocupado($("dlg-ok"), false);
        fecharDialogo(res === undefined ? vals : { valores: vals, resposta: res });
      }, function (e) {
        DLG.ocupado = false;
        ocupado($("dlg-ok"), false);
        $("dlg-cancelar").disabled = false;
        $("dlg-erro").textContent = textoErro(e);
      });
    });
    $("dlg-cancelar").addEventListener("click", function () { if (!DLG.ocupado) fecharDialogo(null); });
    d.addEventListener("cancel", function (ev) { ev.preventDefault(); if (!DLG.ocupado) fecharDialogo(null); });
  }

  /* ---------------------------------------------------------------------
     Delegação de eventos: as telas são redesenhadas por innerHTML, então os
     handlers ficam no documento e acham a ação pelo atributo data-*.
     --------------------------------------------------------------------- */
  var ACOES = {}, FORMS = {}, MUDA = {}, ENTRADA = {};
  document.addEventListener("click", function (ev) {
    var el = ev.target.closest ? ev.target.closest("[data-acao]") : null;
    if (!el || el.closest("#cxa-dialogo")) return;
    var f = ACOES[el.getAttribute("data-acao")];
    if (f) { ev.preventDefault(); if (!el.disabled) f(el, ev); }
  });
  document.addEventListener("submit", function (ev) {
    var f = ev.target.closest ? ev.target.closest("form[data-form]") : null;
    if (!f) return;
    ev.preventDefault();
    var h = FORMS[f.getAttribute("data-form")];
    if (h) h(f, ev);
  });
  document.addEventListener("change", function (ev) {
    var el = ev.target.closest ? ev.target.closest("[data-muda]") : null;
    if (!el) return;
    var h = MUDA[el.getAttribute("data-muda")];
    if (h) h(el, ev);
  });
  document.addEventListener("input", function (ev) {
    var el = ev.target.closest ? ev.target.closest("[data-entrada]") : null;
    if (!el) return;
    var h = ENTRADA[el.getAttribute("data-entrada")];
    if (h) h(el, ev);
  });
  document.addEventListener("toggle", function (ev) {
    // guarda quais <details> do painel estão abertos para o polling não fechá-los
    var t = ev.target;
    if (t && t.id && t.id.indexOf("pn-det-") === 0) ST.painel.abertos[t.id] = t.open;
  }, true);

  ACOES.copiar = function (el) { var i = $(el.getAttribute("data-alvo")); if (i) copiar(i.value, el, i); };
  ACOES.recarregar = function () { rotear(); };

  /* ---------------------------------------------------------------------
     Papéis, abas e rotas
     --------------------------------------------------------------------- */
  var ABAS = [
    { id: "sessoes", rotulo: "Sessões", papeis: ["admin", "palestrante", "suporte"] },
    { id: "painel", rotulo: "Painel", papeis: ["admin", "palestrante"] },
    { id: "escolas", rotulo: "Escolas", papeis: ["admin"] },
    { id: "envios", rotulo: "Envios", papeis: ["admin", "suporte"] },
    { id: "referencias", rotulo: "Referências", papeis: ["admin"] },
    { id: "equipe", rotulo: "Equipe", papeis: ["admin"] },
    { id: "historico", rotulo: "Histórico", papeis: ["admin"] },
    { id: "auditoria", rotulo: "Auditoria", papeis: ["admin"] }
  ];
  var PAPEIS = { admin: "Administrador", palestrante: "Palestrante", suporte: "Suporte" };
  function papel() { return ST.eu && ST.eu.papel || null; }
  function eAdmin() { return papel() === "admin"; }
  function pode(l) { return l.indexOf(papel()) >= 0; }
  function abasDoPapel() { return ABAS.filter(function (a) { return pode(a.papeis); }); }
  function vivo(g) { return g === ST.geracao && !ST.saindo; }

  function lerRota() {
    var h = location.hash.replace(/^#\/?/, "");
    var p = h.split("/").filter(Boolean).map(function (x) { try { return decodeURIComponent(x); } catch (e) { return ""; } });
    return { aba: p[0] || "", id: p[1] || "" };
  }
  function irPara(aba, id, substituir) {
    var h = "#/" + aba + (id ? "/" + encodeURIComponent(id) : "");
    if (substituir) { history.replaceState(null, "", h); rotear(); }
    else if (location.hash === h) rotear();
    else location.hash = h;
  }
  function desenharAbas() {
    var nav = $("cxa-abas");
    nav.innerHTML = "<ul>" + abasDoPapel().map(function (a) {
      return '<li><a href="#/' + a.id + '" data-aba="' + a.id + '">' + esc(a.rotulo) + "</a></li>";
    }).join("") + "</ul>";
    nav.hidden = false;
  }
  function marcarAba(id) {
    Array.prototype.forEach.call(document.querySelectorAll("#cxa-abas a"), function (a) {
      if (a.getAttribute("data-aba") === id) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
    });
  }
  var RENDER = {};
  function rotear() {
    if (!ST.eu || !papel() || ST.saindo) return;
    pararPolling();
    ST.geracao++;
    var r = lerRota(), abas = abasDoPapel();
    if (!abas.some(function (a) { return a.id === r.aba; })) { irPara(abas[0].id, "", true); return; }
    marcarAba(r.aba);
    var vista = $("cxa-vista");
    RENDER[r.aba](vista, r.id, ST.geracao);
    var h1 = $("cxa-h1");
    if (h1) h1.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
  window.addEventListener("hashchange", rotear);

  /* ---------------------------------------------------------------------
     Sessões: cache da lista e seletor
     --------------------------------------------------------------------- */
  var STATUS_SESSAO = {
    rascunho: ["Rascunho", "neutro"], aberta: ["Aberta", "ok"],
    encerrada: ["Encerrada", "aviso"], arquivada: ["Arquivada", "apagado"],
    // Exclusão começada e não terminada (sessoes.excluir apaga em partes).
    // Continua no filtro padrão da lista para o admin achar e retomar.
    excluindo: ["Excluindo…", "aviso"]
  };
  function rotuloStatus(s) { return (STATUS_SESSAO[s] || [s || "?"])[0]; }
  function chipStatus(s) { var x = STATUS_SESSAO[s] || [s || "?", "neutro"]; return chip(x[0], x[1]); }
  function normSessao(s) { if (s && !s.id && s.sessaoId) s.id = s.sessaoId; return s; }
  function carregarSessoes(forcar) {
    if (ST.sessoes && !forcar) return Promise.resolve(ST.sessoes);
    return admin("sessoes.listar", {}).then(function (r) {
      var l = lista(r, ["sessoes", "itens", "lista"]).map(normSessao).filter(function (s) { return s && s.id; });
      l.sort(function (a, b) {
        return String(b.data || "").localeCompare(String(a.data || "")) ||
               String(a.titulo || "").localeCompare(String(b.titulo || ""), "pt-BR");
      });
      ST.sessoes = l;
      return l;
    });
  }
  function carregarConfig() {
    if (!eAdmin()) return Promise.resolve(null);
    return admin("config.obter", {}).then(function (r) { ST.config = (r && r.config) || r || {}; return ST.config; });
  }
  function sessaoDaLista(id) { return (ST.sessoes || []).filter(function (s) { return s.id === id; })[0] || null; }
  function rotuloSessao(s) {
    return (s.titulo || s.id) + " — " + fmtDia(s.data) + " (" + rotuloStatus(s.status) + (s.demo ? ", demo" : "") + ")";
  }
  function htmlSeletorSessao(aba, id) {
    return '<div class="cxa-campo cxa-campo--linha"><label for="sel-sessao">Sessão</label><select id="sel-sessao" data-muda="sessao" data-aba="' +
      aba + '">' + (id ? "" : '<option value="">Selecione…</option>') +
      (ST.sessoes || []).map(function (s) {
        return '<option value="' + esc(s.id) + '"' + (s.id === id ? " selected" : "") + ">" + esc(rotuloSessao(s)) + "</option>";
      }).join("") + "</select></div>";
  }
  MUDA.sessao = function (el) { if (el.value) irPara(el.getAttribute("data-aba"), el.value); };
  function sessaoInicial() {
    var l = ST.sessoes || [];
    // Sessão em exclusão não serve de escolha automática: o servidor recusa
    // tudo nela, então Painel e Envios abririam direto num erro.
    function usavel(s) { return s && s.status !== "excluindo" ? s : null; }
    var pref = ST.ultimaSessao && usavel(sessaoDaLista(ST.ultimaSessao));
    var pad = ST.config && ST.config.sessaoPadrao && usavel(sessaoDaLista(ST.config.sessaoPadrao));
    var s = pref || pad || l.filter(function (x) { return x.status === "aberta"; })[0] ||
            l.filter(function (x) { return x.status !== "arquivada" && x.status !== "excluindo"; })[0] || l[0];
    return s ? s.id : "";
  }
  /* Abas presas a uma sessão (Painel, Envios): sem id na rota, escolhe a
     última usada, a padrão ou a aberta, e reescreve a rota. */
  function comSessao(aba, id, g, barraId, seguir) {
    Promise.all([carregarSessoes(), carregarConfig().catch(nada)]).then(function () {
      if (!vivo(g)) return;
      if (!ST.sessoes.length) {
        $(barraId).innerHTML = "";
        seguir(null);
        return;
      }
      if (!id || !sessaoDaLista(id)) { irPara(aba, sessaoInicial(), true); return; }
      ST.ultimaSessao = id;
      seguir(sessaoDaLista(id));
    }).catch(function (e) { if (vivo(g)) $(barraId).innerHTML = htmlErro(e, "recarregar"); });
  }

  /* ---------------------------------------------------------------------
     Aba Sessões
     --------------------------------------------------------------------- */
  RENDER.sessoes = function (vista, id, g) {
    if (id === "nova") return vistaNovaSessao(vista, g);
    if (id) return vistaSessao(vista, id, g);
    return vistaListaSessoes(vista, g);
  };

  function vistaListaSessoes(vista, g) {
    var adm = eAdmin();
    vista.innerHTML = cabecalho("Sessões", "Cada edição do diagnóstico é uma sessão independente, com link, escolas, versões e resultados próprios.") +
      '<div class="cxa-barra">' +
        (adm ? '<a class="cxa-bt cxa-bt--pri" href="#/sessoes/nova">Nova sessão</a>' : "") +
        '<div class="cxa-campo cxa-campo--linha"><label for="f-status-sessao">Mostrar</label><select id="f-status-sessao" data-muda="filtroSessoes">' +
          [["ativas", "Rascunho, abertas e encerradas"], ["todas", "Todas"], ["arquivadas", "Só arquivadas"]].map(function (o) {
            return '<option value="' + o[0] + '"' + (ST.filtroSessoes === o[0] ? " selected" : "") + ">" + o[1] + "</option>";
          }).join("") + "</select></div>" +
        btn("recarregar", "Atualizar") +
        (adm ? btn("sementes", "Preparar referências e escolas") : "") +
      '</div><div id="sementes-res"></div>' +
      // Aviso de uma exclusão recém-concluída: mostrado uma vez e zerado, para
      // não reaparecer na próxima visita à lista.
      (ST.avisoSessoes ? '<div class="cxa-alerta cxa-alerta--ok" role="status"><p>' + esc(ST.avisoSessoes) + "</p></div>" : "") +
      '<div id="sessoes-corpo">' + htmlCarregando("Carregando sessões…") + "</div>";
    ST.avisoSessoes = "";
    Promise.all([carregarSessoes(true), carregarConfig().catch(nada)]).then(function () {
      if (vivo(g)) desenharListaSessoes();
    }).catch(function (e) { if (vivo(g)) $("sessoes-corpo").innerHTML = htmlErro(e, "recarregar"); });
  }
  MUDA.filtroSessoes = function (el) { ST.filtroSessoes = el.value; if ($("sessoes-corpo") && ST.sessoes) desenharListaSessoes(); };

  function desenharListaSessoes() {
    var f = ST.filtroSessoes, pad = (ST.config && ST.config.sessaoPadrao) || "";
    var l = (ST.sessoes || []).filter(function (s) {
      return f === "todas" ? true : f === "arquivadas" ? s.status === "arquivada" : s.status !== "arquivada";
    });
    if (!l.length) {
      $("sessoes-corpo").innerHTML = htmlVazio(!(ST.sessoes || []).length
        ? (eAdmin() ? "Nenhuma sessão ainda. Crie a primeira em “Nova sessão”." : "Nenhuma sessão liberada para o seu acesso. Fale com o administrador.")
        : "Nenhuma sessão neste filtro.");
      return;
    }
    var h = '<div class="cxa-tabela"><table class="cxa-tab"><caption class="vh">Sessões</caption><thead><tr>' +
      '<th scope="col">Sessão</th><th scope="col">Data</th><th scope="col">Situação</th><th scope="col">Tipo</th>' +
      '<th scope="col">Link</th><th scope="col">Atalhos</th></tr></thead><tbody>';
    l.forEach(function (s) {
      var id = encodeURIComponent(s.id);
      h += '<tr><th scope="row"><a class="cxa-lk" href="#/sessoes/' + id + '">' + esc(s.titulo || s.id) + "</a>" +
        (s.padrao === true || pad === s.id ? " " + chip("Padrão de /caixa/", "destaque") : "") + "</th>" +
        "<td>" + esc(fmtDia(s.data)) + "</td><td>" + chipStatus(s.status) + "</td>" +
        "<td>" + (s.demo ? chip("Demonstração", "info") : "Real") + "</td>" +
        '<td><code>?s=' + esc(s.slug || "") + "</code></td><td class=\"cxa-atalhos\">" +
        // Em exclusão, Painel e Envios só dariam erro: o atalho leva à página
        // da sessão, onde está o "Continuar exclusão…".
        (s.status === "excluindo" ? (eAdmin() ? '<a class="cxa-lk" href="#/sessoes/' + id + '">Continuar exclusão</a>' : "") :
          (pode(["admin", "palestrante"]) ? '<a class="cxa-lk" href="#/painel/' + id + '">Painel</a>' : "") +
          (pode(["admin", "suporte"]) ? '<a class="cxa-lk" href="#/envios/' + id + '">Envios</a>' : "")) +
        "</td></tr>";
    });
    $("sessoes-corpo").innerHTML = h + "</tbody></table></div>";
  }

  ACOES.sementes = function (el) {
    dialogo({
      titulo: "Preparar referências e escolas?",
      texto: ["Cria o que ainda não existir: os benchmarks iniciais (Brasil: pesquisa Alun Business, 2026; EUA: The Josh Bersin Company, 2026), os modelos de ROI e a lista oficial das Escolas de Negócios da Caixa (14 siglas e a opção “Outras”).",
              "Nos benchmarks iniciais já gravados, os campos descritivos (rótulo, origem, universo, ano, verificação, nota e modelo de origem) são atualizados para o texto atual; os percentuais nunca mudam. Os benchmarks v2 entram publicados e passam a ser os que as sessões congelam ao abrir. Os modelos de ROI entram sem publicação: o potencial segue qualitativo até alguém publicar um modelo na aba Referências.",
              "Escola oficial já cadastrada não muda (nome corrigido, inativa ou com outra ordem). Escola oficial removida volta por aqui."],
      rotuloOk: "Preparar",
      executar: function () { return admin("sementes.garantir", {}, { timeoutMs: 30000 }); }
    }).then(function (r) {
      if (!r) return;
      var box = $("sementes-res");
      if (box) box.innerHTML = '<div class="cxa-alerta cxa-alerta--ok" role="status"><p><b>Sementes conferidas.</b></p>' + htmlValor(r.resposta) + "</div>";
      anunciar("Sementes conferidas.");
      ST.escolasLista = [];
    });
  };

  /* --- nova sessão --- */
  function vistaNovaSessao(vista) {
    if (!eAdmin()) { irPara("sessoes", "", true); return; }
    vista.innerHTML = '<p class="cxa-migalha"><a class="cxa-lk" href="#/sessoes">← Sessões</a></p>' +
      cabecalho("Nova sessão", "A sessão nasce em rascunho, com as versões atuais do questionário, da pontuação, das práticas e das referências. Escolas e demais ajustes vêm depois, na própria sessão.") +
      '<form class="cxa-form cxa-cartao" data-form="novaSessao" onsubmit="return false" novalidate>' +
        '<div class="cxa-grade">' +
          campo({ id: "ns-titulo", rotulo: "Título da palestra/dinâmica", obrig: true, max: 150, entrada: "tituloNova", largo: true }) +
          campo({ id: "ns-slug", rotulo: "Slug do link", obrig: true, max: 60, padrao: "[a-z0-9]+(-[a-z0-9]+)*", entrada: "slugNova",
                  ajuda: "Vira o link permanente: alunbusiness.md/caixa/?s=slug. Letras minúsculas, números e hífen." }) +
          campo({ id: "ns-data", rotulo: "Data da sessão", tipo: "date", obrig: true }) +
          campo({ id: "ns-palestrante", rotulo: "Palestrante", max: 120 }) +
          campo({ id: "ns-demo", rotulo: "Sessão de demonstração/teste", tipo: "checkbox",
                  ajuda: "Não pode ser mudado depois. Em demonstração, a sessão abre mesmo com o certificado pendente, e o certificado só sai para destinatários de teste cadastrados, com o item “Certificado configurado e testado” cumprido." }) +
        "</div>" +
        '<div class="cxa-acoes-form"><button type="submit" class="cxa-bt cxa-bt--pri">Criar sessão</button>' +
        '<a class="cxa-bt cxa-bt--sec" href="#/sessoes">Cancelar</a></div>' +
      "</form>";
  }
  ENTRADA.tituloNova = function (el) { var s = $("ns-slug"); if (s && !s.getAttribute("data-editado")) s.value = slugificar(el.value); };
  ENTRADA.slugNova = function (el) { el.setAttribute("data-editado", "1"); };
  FORMS.novaSessao = function (form) {
    var d = { titulo: valor("ns-titulo"), slug: valor("ns-slug").toLowerCase(), data: valor("ns-data"),
              demo: marcado("ns-demo"), palestrante: valor("ns-palestrante") };
    if (d.titulo.length < 3) return erroNoForm(form, "Informe o título (ao menos 3 caracteres)."), $("ns-titulo").focus();
    if (!RE_SLUG.test(d.slug) || d.slug.length < 3) return erroNoForm(form, "Slug inválido: use de 3 a 60 caracteres entre letras minúsculas, números e hífen."), $("ns-slug").focus();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.data)) return erroNoForm(form, "Informe a data da sessão."), $("ns-data").focus();
    erroNoForm(form, "");
    var bt = form.querySelector("button[type=submit]");
    ocupado(bt, true, "Criando…");
    admin("sessoes.criar", d).then(function (r) {
      var id = (r && (r.sessaoId || r.id || (r.sessao && (r.sessao.id || r.sessao.sessaoId)))) || "";
      ST.sessoes = null;
      anunciar("Sessão criada em rascunho.");
      irPara("sessoes", id);
    }).catch(function (e) { ocupado(bt, false); erroNoForm(form, textoErro(e)); });
  };

  /* --- detalhe da sessão --- */
  function vistaSessao(vista, id, g) {
    var adm = eAdmin();
    ST.ultimaSessao = id;
    vista.innerHTML = '<p class="cxa-migalha"><a class="cxa-lk" href="#/sessoes">← Sessões</a></p>' + cabecalho("Sessão") +
      '<div id="sessao-corpo">' + htmlCarregando("Carregando a sessão…") + "</div>";
    Promise.all([
      admin("sessoes.obter", { sessaoId: id }),
      adm ? carregarConfig().catch(nada) : null,
      adm ? admin("escolas.listar", {}).catch(nada) : null
    ]).then(function (rs) {
      if (!vivo(g)) return;
      var s = normSessao((rs[0] && rs[0].sessao) || rs[0]);
      if (!s || !s.id) { $("sessao-corpo").innerHTML = htmlErro({ codigo: "not-found" }, "recarregar"); return; }
      ST.sessaoAtual = s;
      ST.catalogoEscolas = lista(rs[2], ["escolas", "itens"]);
      desenharSessao(s);
      if (adm && s.status === "rascunho") carregarChecklist(s.id, g);
      // Em exclusão o servidor recusa a listagem de links (e a seção nem é desenhada).
      if (pode(["admin", "palestrante"]) && s.status !== "excluindo") carregarProjecoes(s.id, g);
    }).catch(function (e) { if (vivo(g)) $("sessao-corpo").innerHTML = htmlErro(e, "recarregar"); });
  }

  function urlParticipante(s) { return SITE + "/caixa/?s=" + encodeURIComponent(s.slug || ""); }

  function desenharSessao(s) {
    var adm = eAdmin(), st = s.status, padrao = s.padrao === true || !!(ST.config && ST.config.sessaoPadrao === s.id);
    $("cxa-h1").textContent = s.titulo || "Sessão sem título";
    var meta = ["Data: " + fmtDia(s.data), "Slug: " + (s.slug || "—"),
                s.palestrante ? "Palestrante: " + s.palestrante : "",
                s.abertaEm ? "Aberta em " + fmtDataHora(s.abertaEm) : "",
                s.encerradaEm ? "Encerrada em " + fmtDataHora(s.encerradaEm) : "",
                s.arquivadaEm ? "Arquivada em " + fmtDataHora(s.arquivadaEm) : "",
                s.piiExcluidaEm ? "Dados pessoais excluídos em " + fmtDataHora(s.piiExcluidaEm) + " (prazo de retenção)" : "",
                s.contagens && s.contagens.submissoesValidas != null ? fmtInt(s.contagens.submissoesValidas) + " resposta(s) válida(s)" : ""].filter(Boolean);
    var h = '<p class="cxa-chips">' + chipStatus(st) + (s.demo ? chip("Demonstração", "info") : chip("Sessão real", "neutro")) +
      (padrao ? chip("Sessão padrão de /caixa/", "destaque") : "") + "</p>" +
      '<p class="cxa-meta">' + meta.map(esc).join(" · ") + "</p>";

    // Exclusão começada e não terminada: o servidor recusa toda ação nesta
    // sessão menos ler e continuar a exclusão. Em vez de oferecer botões que
    // terminariam em erro, a página mostra só o caminho para terminar.
    if (st === "excluindo") {
      h += adm ? secaoExcluirSessao(s)
               : '<p class="cxa-alerta cxa-alerta--aviso">Esta sessão está sendo excluída por um administrador: as ações dela ficam indisponíveis.</p>';
      $("sessao-corpo").innerHTML = h;
      return;
    }

    h += '<div class="cxa-barra cxa-barra--acoes" role="group" aria-label="Ações da sessão">';
    if (adm) {
      if (st === "rascunho") h += btn("transicao", "Abrir sessão", "pri", { t: "abrir" }, ' id="bt-abrir"');
      if (st === "aberta") h += btn("transicao", "Encerrar coleta", "perigo", { t: "encerrar" });
      // Depois da exclusão por retenção o servidor recusa reabrir (motivo 'retencao').
      if (st === "encerrada" && !s.piiExcluidaEm) h += btn("transicao", "Reabrir coleta", "sec", { t: "reabrir" });
      if (st === "rascunho" || st === "encerrada") h += btn("transicao", "Arquivar", "perigo", { t: "arquivar" });
      h += btn("duplicar", "Duplicar configuração");
      if (st !== "arquivada" || padrao) h += btn("padrao", padrao ? "Deixar de ser a padrão" : "Definir como sessão padrão");
      h += btn("exportar", "Exportar CSV agregado", "sec", { sessao: s.id });
      h += btnRelatorio(s);
    }
    if (pode(["admin", "palestrante"])) h += '<a class="cxa-bt cxa-bt--sec" href="#/painel/' + encodeURIComponent(s.id) + '">Painel da sessão</a>';
    if (pode(["admin", "suporte"])) h += '<a class="cxa-bt cxa-bt--sec" href="#/envios/' + encodeURIComponent(s.id) + '">Envios</a>';
    h += "</div>";
    if (adm && st === "rascunho") {
      h += '<p class="cxa-nota" id="abrir-nota">' + (s.demo
        ? "O botão “Abrir sessão” só fica ativo com os itens obrigatórios do checklist cumpridos. Em demonstração, certificado e e-mail pendentes não impedem abrir."
        : "O botão “Abrir sessão” só fica ativo com o checklist completo.") + "</p>";
    }

    if (adm && st === "rascunho") {
      h += '<section class="cxa-sec" aria-labelledby="h-check"><h2 id="h-check">Checklist de abertura</h2>' +
        '<div id="sessao-checklist">' + htmlCarregando("Conferindo requisitos…") + "</div></section>";
    }
    h += secaoLinks(s, padrao);
    if (pode(["admin", "palestrante"])) h += secaoProjecao(s);
    if (adm) h += secaoConfig(s);
    if (adm && s.demo) h += secaoTesteDest(s);
    if (adm && st !== "rascunho") h += secaoMapaCodigos(s);
    if (adm && (st === "aberta" || st === "encerrada")) h += secaoInvalidarJanela(s);
    // Zona de perigo por último, longe da barra de ações do topo.
    if (adm) h += secaoExcluirSessao(s);
    $("sessao-corpo").innerHTML = h;
    desenharQr(s);
    if ($("ij-res")) depoisDeDesenharIJ(s);
  }

  function secaoLinks(s, padrao) {
    var url = urlParticipante(s);
    var aviso = s.status === "aberta" ? "" :
      s.status === "rascunho" ? "Sessão em rascunho: quem abrir o link verá “indisponível” até a abertura." :
      s.status === "encerrada" ? "Coleta encerrada: o link mostra “Esta edição do diagnóstico está encerrada.”" :
      "Sessão arquivada: o link mostra “indisponível”.";
    return '<section class="cxa-sec" aria-labelledby="h-link"><h2 id="h-link">Link e QR do participante</h2>' +
      (aviso ? '<p class="cxa-nota">' + esc(aviso) + "</p>" : "") +
      '<div class="cxa-link-qr"><div class="cxa-qr" id="sessao-qr"></div><div class="cxa-link-campos">' +
        campoCopiar("link-part", "Link permanente desta sessão", url) +
        (padrao ? campoCopiar("link-canon", "Link canônico (abre a sessão padrão)", SITE + "/caixa/") : "") +
        '<p class="cxa-barra">' + btn("baixarQr", "Baixar QR (SVG para impressão)") +
        '<a class="cxa-bt cxa-bt--sec" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">Abrir o link ↗</a></p>' +
      "</div></div></section>";
  }
  function desenharQr(s) {
    var box = $("sessao-qr"); if (!box) return;
    var url = urlParticipante(s);
    var svg = qrSvg(url, "QR code do link " + url);
    box.innerHTML = svg || '<p class="cxa-nota">QR indisponível: a biblioteca qrcode-generator não carregou (a rede pode estar bloqueando cdnjs.cloudflare.com). O link ao lado funciona normalmente.</p>';
  }
  ACOES.baixarQr = function () {
    var s = ST.sessaoAtual; if (!s) return;
    var svg = qrSvg(urlParticipante(s), "QR code do link " + urlParticipante(s), true);
    if (!svg) { anunciar("QR indisponível: a biblioteca não carregou.", "erro"); return; }
    baixar(nomeArquivo("qr-caixa-" + (s.slug || s.id), "svg"), svg, "image/svg+xml");
    anunciar("QR baixado.");
  };

  /* --- link de projeção --- */
  function secaoProjecao(s) {
    var opcoes = []; for (var i = 1; i <= 12; i++) opcoes.push([i, i + (i === 1 ? " hora" : " horas")]);
    return '<section class="cxa-sec" aria-labelledby="h-proj"><h2 id="h-proj">Link de projeção (telão)</h2>' +
      '<p class="cxa-nota">Abre só o telão desta sessão, sem login, com dados agregados, até expirar ou ser revogado. O link completo aparece uma única vez: copie agora. Não publique.</p>' +
      '<form class="cxa-form cxa-linha-form" data-form="projecao" onsubmit="return false">' +
        campo({ id: "pj-horas", rotulo: "Validade", tipo: "select", valor: 4, opcoes: opcoes }) +
        '<button type="submit" class="cxa-bt cxa-bt--pri">Criar link de projeção</button>' +
        '<a class="cxa-bt cxa-bt--sec" href="' + esc(BASE + "apresentacao/?sessao=" + encodeURIComponent(s.id)) + '" target="_blank" rel="noopener">Abrir telão com o seu login ↗</a>' +
      '</form><div id="pj-novo"></div>' +
      '<h3 class="cxa-h3">Links emitidos</h3><div id="pj-lista">' + htmlCarregando("Carregando links…") + "</div></section>";
  }
  FORMS.projecao = function (form) {
    var s = ST.sessaoAtual; if (!s) return;
    var horas = Math.min(12, Math.max(1, parseInt(valor("pj-horas"), 10) || 4));
    var bt = form.querySelector("button[type=submit]");
    ocupado(bt, true, "Criando…"); erroNoForm(form, "");
    admin("apresentacao.criar", { sessaoId: s.id, horas: horas }).then(function (r) {
      ocupado(bt, false);
      var url = urlSegura(r && r.url);
      if (!url) throw { codigo: "internal", mensagem: "O servidor não devolveu o link." };
      $("pj-novo").innerHTML = '<div class="cxa-alerta cxa-alerta--ok">' +
        campoCopiar("pj-url", "Link criado" + (r.expiraEm ? " — válido até " + fmtDataHora(r.expiraEm) : " — válido por " + horas + " h"), url) +
        '<p><a class="cxa-lk" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">Abrir em nova aba ↗</a></p></div>';
      anunciar("Link de projeção criado.");
      carregarProjecoes(s.id, ST.geracao);
    }).catch(function (e) { ocupado(bt, false); erroNoForm(form, textoErro(e)); });
  };
  function carregarProjecoes(id, g) {
    admin("apresentacao.listar", { sessaoId: id }).then(function (r) {
      if (!vivo(g) || !$("pj-lista")) return;
      var l = lista(r, ["links", "apresentacoes", "itens"]);
      if (!l.length) { $("pj-lista").innerHTML = htmlVazio("Nenhum link de projeção emitido para esta sessão."); return; }
      var agora = Date.now();
      var h = '<div class="cxa-tabela"><table class="cxa-tab"><caption class="vh">Links de projeção emitidos</caption><thead><tr>' +
        '<th scope="col">Identificação</th><th scope="col">Criado em</th><th scope="col">Por</th><th scope="col">Expira em</th>' +
        '<th scope="col">Situação</th><th scope="col"><span class="vh">Ações</span></th></tr></thead><tbody>';
      l.forEach(function (it) {
        var lid = it.id || it.hash || "";
        var exp = paraData(it.expiraEm);
        var ativo = typeof it.ativo === "boolean" ? it.ativo : !it.revogado && (!exp || exp.getTime() > agora);
        h += "<tr><td><code>" + esc(String(lid).slice(0, 10)) + "…</code></td><td>" + esc(fmtDataHora(it.criadoEm)) + "</td>" +
          "<td>" + esc(it.criadoPorRotulo || it.criadoPor || "—") + "</td><td>" + esc(fmtDataHora(it.expiraEm)) + "</td>" +
          "<td>" + (it.revogado ? chip("Revogado", "apagado") : ativo ? chip("Ativo", "ok") : chip("Expirado", "apagado")) + "</td>" +
          "<td>" + (ativo ? btn("revogar", "Revogar", "perigo", { id: lid }) : "") + "</td></tr>";
      });
      $("pj-lista").innerHTML = h + "</tbody></table></div>";
    }).catch(function (e) { if (vivo(g) && $("pj-lista")) $("pj-lista").innerHTML = htmlErro(e); });
  }
  ACOES.revogar = function (el) {
    var s = ST.sessaoAtual, lid = el.getAttribute("data-id"); if (!s || !lid) return;
    dialogo({
      titulo: "Revogar este link de projeção?",
      texto: ["Quem estiver com o telão aberto por este link para de receber atualizações. Não dá para reativar: se precisar, crie outro link."],
      rotuloOk: "Revogar link", perigo: true,
      executar: function () { return admin("apresentacao.revogar", { sessaoId: s.id, id: lid }); }
    }).then(function (r) { if (r) { anunciar("Link revogado."); carregarProjecoes(s.id, ST.geracao); } });
  };

  /* --- checklist --- */
  /* Cada item traz ok (cumprido) e bloqueia (impede abrir). Em demonstração,
     os itens de certificado e e-mail chegam com bloqueia: false (decisão de
     09/12/2026): pendentes, aparecem como aviso, nem erro nem cumprido, e não
     seguram o botão. O certificado da demonstração só sai com o item
     cumprido (o servidor segura o envio). Servidor antigo, sem o campo:
     todo item bloqueia, como antes. */
  function itemBloqueia(i) { return i.bloqueia !== false; }
  /* Avisos que seguram o certificado da demonstração enquanto pendentes. O
     "Certificado suspenso com motivo registrado" fica de fora: com o envio
     desligado nenhum certificado sai, com ou sem o motivo, e registrá-lo não
     libera nada (o detalhe que o servidor manda no item diz o mesmo). */
  var AVISOS_SEGURAM_CERT = ["Certificado configurado e testado", "Assunto do e-mail"];
  var ITEM_SUSPENSO = "Certificado suspenso com motivo registrado";
  function avisoSeguraCert(nome) { return AVISOS_SEGURAM_CERT.indexOf(nome) >= 0; }
  /* Resumo dos avisos (pendentes que não impedem abrir), escolhido pelo nome
     do item: só os que seguram o certificado prometem que ele sai ao serem
     cumpridos. */
  function frasesAvisos(nomes) {
    var seguram = nomes.filter(avisoSeguraCert).length;
    var f = [];
    if (seguram) {
      f.push((seguram === 1 ? "Um item de certificado/e-mail está pendente" : seguram + " itens de certificado/e-mail estão pendentes") +
        " (aviso): em demonstração isso não impede abrir, mas nenhum certificado sai enquanto " +
        (seguram === 1 ? "ele não for cumprido." : "eles não forem cumpridos."));
    }
    if (nomes.indexOf(ITEM_SUSPENSO) >= 0) {
      f.push("O motivo da suspensão do certificado está pendente (aviso) e, em demonstração, não impede abrir. Com o envio desligado, nenhum certificado sai, com ou sem o motivo.");
    }
    var outros = nomes.filter(function (n) { return !avisoSeguraCert(n) && n !== ITEM_SUSPENSO; }).length;
    if (outros) f.push(outros === 1 ? "Outro item pendente (aviso) não impede abrir." : outros + " outros itens pendentes (aviso) não impedem abrir.");
    return f.join(" ");
  }
  function carregarChecklist(id, g) {
    ST.checklistAvisos = [];
    admin("sessoes.checklist", { sessaoId: id }).then(function (r) {
      if (!vivo(g) || !$("sessao-checklist")) return;
      var itens = lista(r, ["itens", "checklist", "lista"]);
      var ok = r && typeof r.ok === "boolean" ? r.ok
        : itens.length > 0 && itens.every(function (i) { return i.ok || !itemBloqueia(i); });
      var pend = itens.filter(function (i) { return !i.ok && itemBloqueia(i); }).length;
      var avisos = itens.filter(function (i) { return !i.ok && !itemBloqueia(i); });
      ST.checklistAvisos = avisos.map(function (i) { return i.item || i.id || ""; });
      var nAv = avisos.length;
      var resumo = !ok ? pend + (pend === 1 ? " pendência impede" : " pendências impedem") + " a abertura." +
                         (nAv ? " " + nAv + (nAv === 1 ? " outra, marcada como aviso, não impede." : " outras, marcadas como aviso, não impedem.") : "")
        : nAv ? "A sessão pode ser aberta. " + frasesAvisos(ST.checklistAvisos)
        : "Tudo certo: a sessão pode ser aberta.";
      var h = '<p class="cxa-alerta ' + (ok && !nAv ? "cxa-alerta--ok" : "cxa-alerta--aviso") + '">' + esc(resumo) + "</p>" +
        '<ul class="cxa-check-lista">' + itens.map(function (i) {
          var estado = i.ok ? "ok" : itemBloqueia(i) ? "pendente" : "aviso";
          // Classe própria para o aviso: a .aviso global de caixa.css (que o
          // admin também carrega) pintaria o item de laranja e com outra fonte.
          var cls = { ok: "ok", pendente: "pendente", aviso: "cxa-check-aviso" }[estado];
          var ic = { ok: "✓", pendente: "✕", aviso: "!" }[estado];
          var lido = { ok: "(ok)", pendente: "(pendente)", aviso: "(pendente, não impede abrir)" }[estado];
          return '<li class="' + cls + '"><span class="cxa-check-ic" aria-hidden="true">' + ic + "</span>" +
            '<span><b>' + esc(i.item || i.id || "") + '</b> <span class="vh">' + lido + "</span>" +
            (i.detalhe ? '<small>' + esc(i.detalhe) + "</small>" : "") + "</span></li>";
        }).join("") + "</ul>" + btn("recarregarChecklist", "Conferir de novo");
      $("sessao-checklist").innerHTML = h;
      var bt = $("bt-abrir");
      if (bt) bt.disabled = !ok;
      if ($("abrir-nota")) $("abrir-nota").hidden = ok;
    }).catch(function (e) {
      if (vivo(g) && $("sessao-checklist")) $("sessao-checklist").innerHTML = htmlErro(e, "recarregarChecklist");
      var bt = $("bt-abrir"); if (bt) bt.disabled = true;
    });
  }
  ACOES.recarregarChecklist = function () {
    if (!ST.sessaoAtual) return;
    $("sessao-checklist").innerHTML = htmlCarregando("Conferindo requisitos…");
    carregarChecklist(ST.sessaoAtual.id, ST.geracao);
  };

  /* --- transições de estado --- */
  function textosTransicao(t, s) {
    var real = !s.demo;
    var cert = s.certificado || {};
    var avisos = (!real && ST.checklistAvisos) || [];
    return {
      abrir: { titulo: "Abrir a sessão para respostas?", ok: "Abrir sessão", perigo: false, motivo: false,
        texto: ["Ao abrir, os códigos anônimos das escolas (Escola A, B…) são sorteados e as versões de questionário, pontuação, práticas, recomendação, benchmarks e ROI ficam congeladas.",
                "A lista de escolas, a permissão do modo nominal e os minutos até o envio do certificado deixam de ser editáveis. Para mudar a metodologia depois, será preciso duplicar a sessão.",
                real && cert.ativo ? "Sessão real com certificado ativo: cada conclusão agenda o e-mail de agradecimento com o certificado, que sai " + textoAtraso(cert) + " depois." :
                real ? "Sessão real com o envio de certificado suspenso." :
                cert.ativo ? "Sessão de demonstração: o certificado só sai para os destinatários de teste, e só com o item “Certificado configurado e testado” do checklist cumprido." :
                "Sessão de demonstração com o envio do certificado desligado: nenhum certificado sai."]
                // Só os avisos que seguram o certificado falam de quem fica
                // sem ele; o motivo da suspensão pendente não muda nada no envio.
                .concat(avisos.length ? ["Pendente agora (não impede abrir): " + avisos.join("; ") + "." +
                  (avisos.some(avisoSeguraCert) ? " Quem concluir enquanto isso não recebe o certificado depois, nem sendo destinatário de teste." : "")] : []) },
      encerrar: { titulo: "Encerrar a coleta?", ok: "Encerrar coleta", perigo: true, motivo: false,
        texto: ["Ninguém mais consegue concluir o diagnóstico nesta sessão; quem estiver com rascunho aberto verá que a edição foi encerrada.",
                "Resultados continuam no painel. Encerrar não cancela os envios já agendados."] },
      reabrir: { titulo: "Reabrir a coleta?", ok: "Reabrir coleta", perigo: false, motivo: true,
        texto: ["A sessão volta a aceitar conclusões, com as mesmas versões congeladas.",
                "Quem viu a mensagem de encerramento pode tocar em “Verificar de novo” na revisão, ou recarregar a página: o progresso é retomado.",
                "O motivo fica registrado na auditoria."] },
      arquivar: { titulo: "Arquivar a sessão?", ok: "Arquivar", perigo: true, motivo: false,
        texto: ["O link do participante passa a mostrar “indisponível” e a sessão sai da lista principal.",
                "Nada é apagado: respostas, agregados, envios e auditoria ficam preservados. Não há ação de desarquivar neste painel.",
                "Para apagar de vez uma sessão de teste, use “Excluir sessão”, no fim desta página."] }
    }[t];
  }
  ACOES.transicao = function (el) {
    var s = ST.sessaoAtual, t = el.getAttribute("data-t"); if (!s || !t) return;
    var x = textosTransicao(t, s); if (!x) return;
    dialogo({
      titulo: x.titulo, texto: x.texto, rotuloOk: x.ok, perigo: x.perigo,
      campos: x.motivo ? [MOTIVO] : [],
      executar: function (v) {
        return admin("sessoes.transicionar", { sessaoId: s.id, transicao: t, motivo: v.motivo || null, confirmacao: true }, { timeoutMs: 30000 });
      }
    }).then(function (r) {
      if (!r) return;
      ST.sessoes = null;
      anunciar({ abrir: "Sessão aberta.", encerrar: "Coleta encerrada.", reabrir: "Coleta reaberta.", arquivar: "Sessão arquivada." }[t]);
      rotear();
    });
  };
  ACOES.duplicar = function () {
    var s = ST.sessaoAtual; if (!s) return;
    dialogo({
      titulo: "Duplicar a configuração desta sessão?",
      texto: ["Cria uma sessão nova em rascunho com a mesma configuração e as versões atuais. Não copia pessoas, respostas, envios nem registros."],
      campos: [
        { nome: "titulo", rotulo: "Título da nova sessão", tipo: "text", obrig: true, valor: "Cópia de " + (s.titulo || "") },
        { nome: "slug", rotulo: "Slug da nova sessão (vazio = gerar automaticamente)", tipo: "text", valor: "" },
        { nome: "data", rotulo: "Data da nova sessão", tipo: "date", obrig: true, valor: s.data || "" }
      ],
      validar: function (v) {
        v.slug = v.slug.toLowerCase();
        if (v.titulo.length < 3) return "Título: ao menos 3 caracteres.";
        if (v.slug && (!RE_SLUG.test(v.slug) || v.slug.length < 3)) return "Slug inválido: letras minúsculas, números e hífen (3 a 60).";
        if (!/^\d{4}-\d{2}-\d{2}$/.test(v.data)) return "Informe a data.";
        return "";
      },
      rotuloOk: "Duplicar",
      executar: function (v) { return admin("sessoes.duplicar", { sessaoId: s.id, titulo: v.titulo, slug: v.slug || null, data: v.data }); }
    }).then(function (r) {
      if (!r) return;
      var x = r.resposta || {};
      var nid = x.sessaoId || x.id || (x.sessao && (x.sessao.id || x.sessao.sessaoId)) || "";
      ST.sessoes = null;
      anunciar("Sessão duplicada em rascunho.");
      irPara("sessoes", nid);
    });
  };
  ACOES.padrao = function () {
    var s = ST.sessaoAtual; if (!s) return;
    carregarConfig().then(function (cfg) {
      var remover = cfg && cfg.sessaoPadrao === s.id;
      return dialogo({
        titulo: remover ? "Deixar de usar esta sessão como padrão?" : "Definir como sessão padrão?",
        texto: remover ? ["O endereço alunbusiness.md/caixa/ (sem ?s=) passa a mostrar “indisponível” até outra sessão ser escolhida. O link com ?s= desta sessão continua funcionando."]
                       : ["O endereço alunbusiness.md/caixa/ (sem ?s=) passa a abrir esta sessão." +
                          (cfg && cfg.sessaoPadrao ? " Ela substitui a padrão atual." : ""),
                          s.status !== "aberta" ? "Atenção: esta sessão não está aberta, então a página vai mostrar a mensagem do estado dela." : ""],
        rotuloOk: remover ? "Remover padrão" : "Definir como padrão",
        // config.salvar grava com merge: só o campo que muda vai, para a
        // auditoria não registrar uma mexida na pausa que não aconteceu.
        executar: function () { return admin("config.salvar", { sessaoPadrao: remover ? null : s.id }); }
      });
    }).then(function (r) {
      if (!r) return;
      anunciar("Sessão padrão atualizada.");
      rotear();
    }).catch(function (e) { anunciar(textoErro(e), "erro"); });
  };
  ACOES.exportar = function (el) {
    var id = el.getAttribute("data-sessao") || (ST.sessaoAtual && ST.sessaoAtual.id); if (!id) return;
    ocupado(el, true, "Exportando…");
    admin("exportar.csv", { sessaoId: id }, { timeoutMs: 60000 }).then(function (r) {
      var conteudo = String(r && r.conteudo || "");
      if (!conteudo) throw { codigo: "internal", mensagem: "O servidor devolveu um arquivo vazio." };
      // O servidor já põe o BOM (Excel em pt-BR precisa dele para acentos); só
      // acrescenta se faltar, para não duplicar.
      if (conteudo.charCodeAt(0) !== 0xFEFF) conteudo = "﻿" + conteudo;
      var nome = nomeArquivo(r.nomeArquivo || ("caixa-agregado-" + id), "csv");
      baixar(nome, conteudo, "text/csv;charset=utf-8");
      anunciar("CSV agregado baixado: " + nome);
    }).catch(function (e) { anunciar("Exportação falhou: " + textoErro(e), "erro"); })
      .then(function () { ocupado(el, false); });
  };

  /* Relatórios em PDF: gerados no servidor pela função caixaRelatorio
     (Chrome headless) e baixados direto. Saem de sessão que chegou a abrir:
     aberta (resultados parciais), encerrada ou arquivada. Mesmas regras no
     servidor (admin.js, exportarPdf).
     Dois tipos: o consolidado da sessão (todas as escolas) e o de UMA
     escola, que mostra só ela ao lado da média das demais escolas juntas,
     sem nenhuma outra escola por nome, código ou resultado próprio. "Um PDF
     por escola" pede um de cada vez, em sequência. */
  function podeRelatorio(s) {
    return !!s && !!s.abertaEm && ["aberta", "encerrada", "arquivada"].indexOf(s.status) >= 0;
  }
  function btnRelatorio(s) {
    return podeRelatorio(s) ? btn("relatorioPdf", "Baixar relatório (PDF)", s.status === "encerrada" ? "pri" : "sec", { sessao: s.id }) : "";
  }
  function bytesDeBase64(b64) {
    var bin = atob(String(b64 || "")), u8 = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }
  function chamarRelatorio(sessaoId, modo, escolaId) {
    if (!API || typeof API.chamar !== "function") return Promise.reject({ codigo: "unavailable", mensagem: "Ponte com o servidor não carregou." });
    var dados = { sessaoId: sessaoId, modo: modo };
    if (escolaId) dados.escolaId = escolaId;
    return API.chamar("caixaRelatorio", { acao: "exportar.pdf", dados: dados }, { timeoutMs: 300000 })
      .then(function (res) {
        // Servidor publicado antes do relatório por escola ignora escolaId e
        // devolve o consolidado, com TODAS as escolas: esse não é baixado.
        if (escolaId && (!res || res.relatorio !== "escola")) {
          throw { codigo: "failed-precondition", mensagem: "O servidor ainda não gera o relatório por escola: publique as funções da Caixa (deploy) e tente de novo. Nada foi baixado.", detalhes: { motivo: "servidor_antigo" } };
        }
        return res;
      })
      .catch(function (e) {
        // O caixa-api já normalizou: sem resposta do servidor (função ainda
        // não publicada, instância que caiu por memória, CORS) chega como
        // "unavailable" com rede=true; erro não tratado no servidor, como
        // "internal" com a mensagem genérica. Frases do servidor (sessão não
        // encontrada, relatório grande demais…) passam como vieram.
        var rede = !!(e && e.rede);
        var offline = typeof navigator !== "undefined" && navigator.onLine === false;
        e = normalizarErro(e);
        if (e.codigo === "deadline-exceeded") {
          e.mensagem = "A geração do PDF passou do tempo limite. Tente de novo; se repetir, veja os logs da função caixaRelatorio.";
        } else if (e.codigo === "unavailable" && rede && !offline) {
          e.mensagem = "Não foi possível falar com o gerador de PDF. Confira a conexão; se ela estiver normal, confira se a função caixaRelatorio foi publicada e veja os logs dela.";
        } else if (e.codigo === "internal") {
          e.mensagem = "O servidor não conseguiu gerar o PDF. Veja os logs da função caixaRelatorio e tente de novo.";
        }
        throw e;
      });
  }
  function baixarRelatorio(res, padrao) {
    if (!res || !res.pdfBase64) throw { codigo: "internal", mensagem: "O servidor devolveu um PDF vazio." };
    var nome = nomeArquivo(res.nomeArquivo || padrao, "pdf");
    baixar(nome, bytesDeBase64(res.pdfBase64), "application/pdf");
    return { nome: nome, avisos: Array.isArray(res.avisos) ? res.avisos : [], paginas: res.paginas };
  }
  /* Escolas da sessão na ordem do cadastro do participante ("Outras" por
     último). Na lista de sessões (sessoes.listar) `escolas` é só a contagem:
     sem o array, nenhuma escola (o diálogo busca a sessão antes). */
  function escolasDoRelatorio(s) {
    return (s && Array.isArray(s.escolas) ? s.escolas : []).slice().sort(compararPorRotulo);
  }
  function rotuloEscolaRelatorio(e) {
    return (e.rotulo || e.id) + (e.codigo ? " (código " + e.codigo + ")" : "");
  }
  /* Um PDF por escola, em sequência (o gerador atende um por vez). Escola sem
     resposta válida fica de fora; erro que vale para todas (servidor antigo,
     login, rede) para o lote. Um lote por vez (ST.loteRelatorio): o progresso
     vai para todo botão de relatório na tela, inclusive os redesenhados
     quando o admin troca de aba, e um segundo clique é recusado. */
  function marcarLote(texto) {
    Array.prototype.forEach.call(document.querySelectorAll('[data-acao="relatorioPdf"]'), function (b) { ocupado(b, !!texto, texto); });
  }
  function relatoriosPorEscola(id, s, modo) {
    var escolas = escolasDoRelatorio(s);
    var feitos = [], semRespostas = [], falhas = [], comAvisos = [];
    var PARA_TUDO = ["unauthenticated", "permission-denied", "unavailable", "deadline-exceeded"];
    var cadeia = Promise.resolve(), parou = null;
    ST.loteRelatorio = { sessaoId: id, i: 0, n: escolas.length };
    escolas.forEach(function (e, i) {
      cadeia = cadeia.then(function () {
        if (parou) return;
        ST.loteRelatorio.i = i + 1;
        marcarLote("Gerando " + (i + 1) + " de " + escolas.length + "…");
        // .then(ok).catch(falha): erro ao baixar (PDF vazio, base64 ruim)
        // também é falha desta escola, e o lote segue.
        return chamarRelatorio(id, modo, e.id).then(function (res) {
          var b = baixarRelatorio(res, "caixa-relatorio-" + id + "-escola-" + (modo === "nominal" ? e.rotulo : e.codigo));
          feitos.push(e);
          if (b.avisos.length) comAvisos.push(rotuloEscolaRelatorio(e));
        }).catch(function (err) {
          err = normalizarErro(err);
          if (err.detalhes && err.detalhes.motivo === "sem_respostas") { semRespostas.push(e); return; }
          if (PARA_TUDO.indexOf(err.codigo) >= 0 || (err.detalhes && err.detalhes.motivo === "servidor_antigo")) { parou = err; return; }
          falhas.push(rotuloEscolaRelatorio(e) + ": " + textoErro(err));
        });
      });
    });
    return cadeia.catch(function (e) { parou = parou || normalizarErro(e); }).then(function () {
      ST.loteRelatorio = null;
      marcarLote(null);
      var partes = [feitos.length + " relatório(s) de escola baixado(s)"];
      if (semRespostas.length) partes.push(semRespostas.length + " escola(s) sem respostas válidas ficaram de fora");
      if (comAvisos.length) partes.push("Layout a conferir em: " + comAvisos.join(", "));
      if (falhas.length) partes.push("Falharam: " + falhas.join("; "));
      if (parou) partes.push("O lote parou: " + textoErro(parou));
      anunciar(partes.join(". ") + ".", parou || falhas.length || comAvisos.length ? "erro" : undefined);
    });
  }
  ACOES.relatorioPdf = function (el) {
    var id = el.getAttribute("data-sessao") || (ST.sessaoAtual && ST.sessaoAtual.id); if (!id) return;
    if (ST.loteRelatorio) {
      anunciar("Já há um lote de relatórios por escola em andamento (" + ST.loteRelatorio.i + " de " + ST.loteRelatorio.n + "). Espere ele terminar.", "erro");
      return;
    }
    var s = (ST.sessaoAtual && ST.sessaoAtual.id === id ? ST.sessaoAtual : null) || sessaoDaLista(id);
    // Vinda da lista (aba Painel), a sessão traz `escolas` só como contagem:
    // busca a sessão inteira para oferecer o relatório de cada escola.
    if (s && Array.isArray(s.escolas)) { dialogoRelatorio(id, s); return; }
    ocupado(el, true, "Carregando…");
    // Enquanto a sessão carrega, o admin pode ter saído, trocado de tela ou
    // começado um lote: aí o diálogo não abre.
    var ainda = function () { return !ST.saindo && !ST.loteRelatorio && document.body.contains(el); };
    admin("sessoes.obter", { sessaoId: id }).then(function (r) {
      ocupado(el, false);
      if (!ainda()) return;
      var c = normSessao((r && r.sessao) || r);
      dialogoRelatorio(id, c && c.id === id ? c : s);
    }, function (e) {
      ocupado(el, false);
      if (!ainda()) return;
      dialogoRelatorio(id, s, "Não deu para carregar as escolas da sessão (" + textoErro(e) + "): por enquanto, só o consolidado. Feche e tente de novo para ter o relatório de cada escola.");
    });
  };
  function dialogoRelatorio(id, s, aviso) {
    var nominalOk = !!(s && s.privacidade && s.privacidade.nominalPermitido === true);
    var opcoesModo = nominalOk
      ? [["nominal", "Pelo nome (modo nominal)"], ["anonimo", "Por código (modo anônimo)"]]
      : [["anonimo", "Por código (modo anônimo)"]];
    var escolas = escolasDoRelatorio(s);
    var opcoesQual = [["consolidado", "Consolidado da sessão (todas as escolas)"]]
      .concat(escolas.length > 1 ? [["todas", "Um PDF para cada escola (" + escolas.length + " escolas)"]] : [])
      .concat(escolas.map(function (e) { return ["escola:" + e.id, "Só da escola " + rotuloEscolaRelatorio(e)]; }));
    var modoDe = function (v) { return v.modo === "nominal" && nominalOk ? "nominal" : "anonimo"; };
    dialogo({
      titulo: "Baixar relatório (PDF)",
      texto: [
        aviso || null,
        s && s.status === "aberta"
          ? "A coleta ainda está aberta: o relatório sai marcado como resultados parciais, com os dados deste momento."
          : "O relatório traz os resultados da sessão até o encerramento da coleta.",
        escolas.length
          ? "O consolidado mostra todas as escolas. O de uma escola, para entregar a ela, mostra só os resultados dela ao lado da média das demais escolas juntas, sem nenhuma outra escola por nome, código ou resultado próprio. Se só uma outra escola respondeu, essa média não aparece (seria a dela)."
          : "O consolidado mostra todas as escolas.",
        nominalOk
          ? "No modo nominal as escolas aparecem pelo nome. Nenhum nome ou e-mail de participante aparece em nenhum modo, mas, em escolas com poucas respostas, os números podem refletir as percepções de uma única pessoa."
          : "Esta sessão não permite o modo nominal: as escolas aparecem por código.",
        "Cada PDF leva de alguns segundos a cerca de um minuto." + (escolas.length > 1 ? " Um PDF para cada escola baixa vários arquivos em sequência: se o navegador perguntar, permita os downloads deste site." : "")
      ].filter(Boolean),
      campos: [
        { nome: "qual", rotulo: "Relatório", tipo: "select", valor: "consolidado", opcoes: opcoesQual, obrig: true },
        { nome: "modo", rotulo: "Escolas no relatório", tipo: "select", valor: nominalOk ? "nominal" : "anonimo", opcoes: opcoesModo, obrig: true }
      ],
      rotuloOk: "Gerar PDF",
      executar: function (v) {
        // Um lote começado enquanto este diálogo estava aberto: nada em paralelo.
        if (ST.loteRelatorio) return Promise.reject({ codigo: "failed-precondition", mensagem: "Já há um lote de relatórios por escola em andamento (" + ST.loteRelatorio.i + " de " + ST.loteRelatorio.n + "). Espere ele terminar." });
        // O lote fecha o diálogo e segue com o progresso nos botões.
        if (v.qual === "todas") return undefined;
        var escolaId = v.qual.indexOf("escola:") === 0 ? v.qual.slice(7) : null;
        return chamarRelatorio(id, modoDe(v), escolaId);
      }
    }).then(function (r) {
      if (!r) return;
      if (r.qual === "todas") {
        if (ST.loteRelatorio) { anunciar("Já há um lote de relatórios por escola em andamento. Espere ele terminar.", "erro"); return; }
        relatoriosPorEscola(id, s, modoDe(r));
        return;
      }
      if (!r.resposta) return;
      var b;
      try { b = baixarRelatorio(r.resposta, "caixa-relatorio-" + id); } catch (e) { anunciar(textoErro(e), "erro"); return; }
      if (b.avisos.length) anunciar("Relatório baixado (" + b.nome + "), mas o layout acusou: " + b.avisos.join("; ") + ". Confira essas páginas.", "erro");
      else anunciar("Relatório baixado: " + b.nome + (b.paginas ? " (" + b.paginas + " páginas)." : "."));
    });
  }

  /* Ação nova do servidor: Cloud Functions publicadas antes dela respondem
     "Ação desconhecida", que sozinha não diz ao admin o que fazer. */
  function semAcaoNoServidor(e) {
    e = normalizarErro(e);
    return e.codigo === "invalid-argument" &&
      (/a[cç][aã]o desconhecida/i.test(e.mensagem) || !!(e.detalhes && e.detalhes.campo === "acao"));
  }
  ACOES.atualizarRoi = function (el) {
    var s = ST.sessaoAtual; if (!s) return;
    var atual = (s.versoes && s.versoes.roi) || "";
    ocupado(el, true, "Conferindo modelos…");
    admin("roi.listar", {}).then(function (r) {
      ocupado(el, false);
      var modelos = lista(r, ["modelos", "roi", "itens"]);
      ST.roiModelos = modelos;
      var pub = modelos.filter(function (m) { return m.status === "publicado"; });
      if (!pub.length) {
        anunciar("Nenhum modelo de ROI está publicado. Publique um na aba Referências e volte aqui.", "erro");
        return null;
      }
      var cand = pub.filter(function (m) { return m.id !== atual; });
      if (!cand.length) { anunciar("Esta sessão já usa o modelo de ROI publicado: " + rotuloRoi(pub[0]) + "."); return null; }
      var doAtual = modelos.filter(function (m) { return m.id === atual; })[0];
      var campos = cand.length > 1
        ? [{ nome: "roiId", rotulo: "Modelo publicado a usar", tipo: "select", obrig: true, valor: cand[0].id,
             opcoes: cand.map(function (m) { return [m.id, rotuloRoi(m)]; }) }]
        : [];
      campos.push({ nome: "motivo", rotulo: "Motivo (fica registrado na auditoria)", tipo: "textarea", linhas: 2, obrig: true, min: MOTIVO_MIN });
      return dialogo({
        titulo: "Atualizar a versão de ROI desta sessão?",
        texto: ["Hoje a sessão usa: " + (doAtual ? rotuloRoi(doAtual) + ", " + rotuloStatusRoi(doAtual.status).toLowerCase() : atual || "nenhum modelo") + ".",
                cand.length === 1 ? "Passa a usar: " + rotuloRoi(cand[0]) + ", publicado." : "",
                "Muda só a leitura do potencial de valor no painel e no telão desta sessão. Respostas, níveis, recomendações e as demais versões congeladas não mudam."],
        campos: campos,
        rotuloOk: "Atualizar versão de ROI",
        executar: function (v) {
          var dados = { sessaoId: s.id, roiId: v.roiId || cand[0].id, confirmacao: true, motivo: v.motivo || null };
          return admin("sessoes.atualizarRoi", dados, { timeoutMs: 30000 }).catch(function (e) {
            if (!semAcaoNoServidor(e)) throw e;
            throw { codigo: "invalid-argument", detalhes: null,
                    mensagem: "As Cloud Functions publicadas ainda não têm a ação de atualizar o ROI de uma sessão aberta (sessoes.atualizarRoi). Publique a versão nova das funções e tente de novo." };
          });
        }
      });
    }).then(function (r) {
      if (!r) return;
      ST.sessoes = null;
      anunciar("Versão de ROI da sessão atualizada.");
      rotear();
    }).catch(function (e) { ocupado(el, false); anunciar(textoErro(e), "erro"); });
  };

  /* --- configuração --- */
  function secaoConfig(s) {
    var st = s.status, rasc = st === "rascunho", arq = st === "arquivada";
    var op = !arq;                         // textos operacionais: editáveis até arquivar
    var pv = s.privacidade || {}, cert = s.certificado || {}, em = s.email || {}, vs = s.versoes || {};
    var bm = vs.benchmarks || {};
    var h = '<section class="cxa-sec" aria-labelledby="h-cfg"><h2 id="h-cfg">Configuração</h2>' +
      (rasc ? "" : '<p class="cxa-nota">' + (arq ? "Sessão arquivada: configuração somente leitura." :
        "Sessão " + rotuloStatus(st).toLowerCase() + ": só os textos operacionais (título, descrição, palestrante, meta, certificado e e-mail) podem mudar, e cada mudança fica na auditoria. Escolas, versões e privacidade estão congeladas.") + "</p>") +
      '<form class="cxa-form" data-form="config" onsubmit="return false" novalidate>';

    h += '<fieldset class="cxa-fs"><legend>Identificação</legend><div class="cxa-grade">' +
      campo({ id: "cf-titulo", rotulo: "Título", valor: s.titulo, obrig: true, desab: !op, max: 150, largo: true }) +
      campo({ id: "cf-descricao", rotulo: "Descrição curta", tipo: "textarea", valor: s.descricao, desab: !op, max: 500, largo: true }) +
      campo({ id: "cf-data", rotulo: "Data", tipo: "date", valor: s.data, obrig: true, desab: !rasc }) +
      campo({ id: "cf-slug", rotulo: "Slug", valor: s.slug, obrig: true, desab: !rasc, max: 60,
              ajuda: rasc ? "Mudar o slug muda o link e o QR já impressos." : "Fixo depois da abertura." }) +
      campo({ id: "cf-palestrante", rotulo: "Palestrante", valor: s.palestrante, desab: !op, max: 120 }) +
      campo({ id: "cf-meta", rotulo: "Meta de público (opcional)", tipo: "number", min: 1, maxv: 100000, passo: 1, valor: s.metaPublico, desab: !op,
              ajuda: "Sem meta, o painel não mostra percentual de participação." }) +
      "</div></fieldset>";

    // O selo "amostra limitada" não se configura aqui: é regra fixa do
    // servidor (functions/src/motor/protecao.js), igual para toda sessão.
    h += '<fieldset class="cxa-fs"><legend>Privacidade</legend><div class="cxa-grade">' +
      campo({ id: "cf-nominal", rotulo: "Permitir modo nominal (nomes reais das escolas no painel/telão)", tipo: "checkbox",
              valor: !!pv.nominalPermitido, desab: !rasc }) +
      '<p class="cxa-nota cxa-campo--largo">Modo atual: <b>' + (pv.modo === "nominal" ? "nominal" : "anônimo") + "</b>. A troca é feita no Painel, com confirmação.</p>" +
      '<p class="cxa-nota cxa-campo--largo">O selo “amostra limitada” é regra fixa, igual em toda sessão (o limite aparece na legenda do Painel), e só pede cautela: nenhum resultado é escondido.</p>' +
      "</div></fieldset>";

    h += '<fieldset class="cxa-fs"><legend>Escolas da sessão</legend>' + htmlEscolasDaSessao(s, rasc) + "</fieldset>";

    // Versões não são escolhidas aqui: ao abrir, o servidor congela as que
    // estiverem em vigor (código atual + benchmark publicado mais recente de
    // cada grupo + modelo de ROI publicado ou, sem publicado, a semente
    // qualitativa roi-v1; ver versoesAtuais em functions/src/admin.js).
    h += '<fieldset class="cxa-fs"><legend>Versões ' + (rasc ? "(previstas; congeladas ao abrir)" : "congeladas") + "</legend>" +
      '<p class="cxa-meta">Questionário <code>' + esc(vs.questionario || "—") + "</code> · pontuação <code>" + esc(vs.pontuacao || "—") +
      "</code> · práticas <code>" + esc(vs.praticas || "—") + "</code> · recomendação <code>" + esc(vs.recomendacao || "—") +
      "</code> · benchmark Brasil <code>" + esc(bm.br || "—") + "</code> · benchmark EUA <code>" + esc(bm.eua || "—") +
      "</code> · ROI <code>" + esc(vs.roi || "—") + "</code>" +
      (s.roiAtualizadoEm ? " · ROI trocado em " + esc(fmtDataHora(s.roiAtualizadoEm)) + (s.roiAtualizadoPor ? " por " + esc(quemFez(s.roiAtualizadoPor)) : "") : "") + "</p>" +
      (rasc ? '<p class="cxa-nota">Ao abrir, a sessão congela as versões em vigor naquele momento: o código atual, o benchmark publicado mais recente de cada grupo e o modelo de ROI publicado (sem nenhum publicado, o modelo qualitativo roi-v1, sem números). Publicar um modelo depois de abrir não muda esta sessão: será preciso usar “Atualizar versão de ROI desta sessão”. Para trocar uma referência, publique a versão na aba Referências antes de abrir.</p>' : "") +
      // Depois da abertura, só o ROI pode ser trocado: é apresentação, não
      // muda resposta, nível nem recomendação, então não exige duplicar.
      (st === "aberta" || st === "encerrada"
        ? '<p class="cxa-nota">O modelo de ROI ficou congelado na abertura. Se outro modelo foi publicado depois, dá para trocar só nesta sessão: muda a leitura do potencial de valor no painel e no telão, nenhuma resposta, nível ou recomendação.</p>' +
          '<p class="cxa-barra">' + btn("atualizarRoi", "Atualizar versão de ROI desta sessão") + "</p>"
        : "") +
      "</fieldset>";

    // A15: com a sessão aberta ou encerrada e o envio ligado, o servidor
    // recusa mudar o que o envio de teste conferiu. O aviso fica à vista
    // junto dos campos (nada é desabilitado) e reaparece ao salvar. Em
    // demonstração o servidor não recusa (decisão de 09/12/2026): o quadro
    // explica que a mudança anula o teste e segura os certificados.
    var foraRasc = st === "aberta" || st === "encerrada";
    var envioLigado = foraRasc && cert.ativo === true && !s.demo;
    var demoLigado = foraRasc && cert.ativo === true && !!s.demo;
    var ajudaAtivo = "Sai " + textoAtraso(cert) + " depois de cada conclusão válida.";
    if (s.demo) {
      ajudaAtivo += " Em demonstração, só para os destinatários de teste e só com o item “Certificado configurado e testado” do checklist cumprido: com ele pendente, a sessão abre e o envio pode ficar ligado, mas nenhum certificado sai." +
        (rasc ? "" : " Vale só para quem concluir com o envio ligado e o item cumprido: quem concluiu antes não recebe depois.");
    } else if (!rasc) {
      ajudaAtivo += " Com a sessão " + rotuloStatus(st).toLowerCase() + ", ligar o envio exige o mesmo do checklist de abertura (título, data por extenso, marcas aprovadas e envio de teste) e vale só para quem concluir depois: quem concluiu com o envio desligado não recebe.";
    }
    h += '<fieldset class="cxa-fs"><legend>Certificado (surpresa: nunca aparece para o participante)</legend>' +
      (envioLigado ? htmlNotaA15(s) : demoLigado ? htmlNotaDemoLigado(s) : "") + '<div class="cxa-grade">' +
      campo({ id: "cf-cert-ativo", rotulo: "Enviar certificado por e-mail após a conclusão", tipo: "checkbox", valor: !!cert.ativo, desab: !op, muda: "a15",
              ajuda: ajudaAtivo }) +
      campo({ id: "cf-cert-titulo", rotulo: "Título da palestra no certificado", valor: cert.titulo, desab: !op, max: 180, largo: true, entrada: "a15" }) +
      campo({ id: "cf-cert-data", rotulo: "Data por extenso", valor: cert.dataTexto, desab: !op, max: 60, ajuda: "Ex.: 8 de dezembro de 2026", entrada: "a15" }) +
      // Só o rascunho muda o atraso: o servidor congela na abertura, e o
      // payload só o manda em rascunho (payloadSalvarSessao).
      campo({ id: "cf-cert-atraso", rotulo: "Minutos até o envio", tipo: "number", min: ATRASO_MIN, maxv: ATRASO_MAX, passo: 1, modo: "numeric",
              valor: atrasoDe(cert), obrig: rasc, desab: !op || !rasc,
              ajuda: rasc ? "Contados da conclusão, de " + ATRASO_MIN + " a " + ATRASO_MAX + ". A fila roda a cada minuto: com 1, o certificado sai entre 1 e 2 minutos depois. Congela na abertura." +
                              (atrasoDe(cert) !== ATRASO_PADRAO ? " Esta sessão guarda " + atrasoDe(cert) + " (o padrão das sessões novas é " + ATRASO_PADRAO + "): mude aqui se quiser o padrão." : "")
                          : "Congelado na abertura: sai " + textoAtraso(cert) + " depois de cada conclusão." }) +
      '<p class="cxa-nota cxa-campo--largo">Assinatura: vem impressa na arte do certificado (Guilherme L. Pereira, Diretor de Inovação, ' +
      "Programas &amp; Experiências, Alun Business), igual em todas as sessões.</p>" +
      campo({ id: "cf-cert-marca", rotulo: "Uso das marcas Caixa e Alun Business aprovado para o certificado", tipo: "checkbox",
              valor: !!cert.marcaAprovada, desab: !op, muda: "a15" }) +
      campo({ id: "cf-cert-susp", rotulo: "Motivo da suspensão (se o envio ficar desligado)", tipo: "textarea", valor: cert.suspensoMotivo, desab: !op, max: 300, largo: true,
              ajuda: s.demo ? "Com o envio desligado, o checklist pede este motivo; em demonstração, a falta dele não impede abrir."
                            : "Com o envio desligado, o checklist exige este motivo." }) +
      '<p class="cxa-nota cxa-campo--largo">Último envio de teste: <b>' + esc(cert.testeEnviadoEm ? fmtDataHora(cert.testeEnviadoEm) : "nenhum") +
      '</b>. O teste é feito na aba <a class="cxa-lk" href="#/envios/' + encodeURIComponent(s.id) + '">Envios</a>.</p>' +
      "</div></fieldset>";

    h += '<fieldset class="cxa-fs"><legend>E-mail de agradecimento</legend>' +
      (envioLigado ? '<p class="cxa-alerta cxa-alerta--aviso">Com o envio do certificado ligado, o servidor também recusa mudar assunto, assinatura e remetente (nome, from e reply-to), conferidos no envio de teste. O caminho para mudar está no quadro “Envio ligado”, no certificado acima.</p>' :
       demoLigado ? '<p class="cxa-alerta cxa-alerta--aviso">Em demonstração, mudar assunto, assinatura ou remetente (nome, from e reply-to) anula o envio de teste: veja o quadro “Envio ligado em demonstração”, no certificado acima.</p>' : "") +
      '<div class="cxa-grade">' +
      campo({ id: "cf-em-assunto", rotulo: "Assunto", valor: em.assunto, obrig: true, desab: !op, max: 200, largo: true, entrada: "a15" }) +
      campo({ id: "cf-em-assinatura", rotulo: "Assinatura", tipo: "textarea", valor: em.assinatura, desab: !op, max: 500, entrada: "a15" }) +
      campo({ id: "cf-em-nome", rotulo: "Nome do remetente", valor: em.remetenteNome, desab: !op, max: 80, entrada: "a15" }) +
      campo({ id: "cf-em-from", rotulo: "Remetente (from) autorizado", tipo: "email", valor: em.from, desab: !op, max: 254,
              ajuda: "Vazio = remetente padrão da extensão de e-mail.", entrada: "a15" }) +
      campo({ id: "cf-em-reply", rotulo: "Responder para (reply-to)", tipo: "email", valor: em.replyTo, desab: !op, max: 254, entrada: "a15" }) +
      "</div></fieldset>";

    if (op && !rasc) h += campo({ id: "cf-motivo", rotulo: "Motivo da alteração (vai para a auditoria)", tipo: "textarea", max: 400, largo: true });
    // Região viva sempre presente (vazia some pelo CSS): avisa, enquanto se
    // edita, que o salvar seria recusado (A15) e oferece desfazer.
    if (op && !rasc) h += '<div class="cxa-alerta cxa-alerta--erro cxa-a15-vivo" id="cf-a15-vivo" role="status"></div>' +
      '<p class="cxa-barra" id="cf-a15-desfazer" hidden>' + btn("a15Desfazer", "Desfazer as mudanças nesses campos") + "</p>";
    if (op) h += '<div class="cxa-acoes-form"><button type="submit" class="cxa-bt cxa-bt--pri">Salvar configuração</button></div>';
    return h + "</form></section>";
  }
  /* Ordem do catálogo de escolas: reais antes das fictícias (as antigas
     "Escola 1".."Escola 10" têm ordem 1..10 e se misturariam com a lista
     oficial), depois ordem e nome. Igual a ordenarEscolas no servidor. */
  function compararCatalogo(a, b) {
    return (a.ficticia === true) - (b.ficticia === true) || (a.ordem || 0) - (b.ordem || 0) ||
      String(a.nome || "").localeCompare(String(b.nome || ""), "pt-BR");
  }
  /* Escolas de uma sessão pelo nome, com "Outras" por último, como no
     cadastro do participante. */
  function compararPorRotulo(a, b) {
    return (a.id === "esc_outras") - (b.id === "esc_outras") ||
      String(a.rotulo || a.id).localeCompare(String(b.rotulo || b.id), "pt-BR", { numeric: true, sensitivity: "base" });
  }
  function htmlEscolasDaSessao(s, rasc) {
    var atuais = (s.escolas || []).map(function (e) { return e.id; });
    if (!rasc) {
      return '<p class="cxa-nota">' + (s.escolas || []).length + " escola(s) congelada(s) nesta sessão. Correção de nome oficial é feita na aba Escolas, com motivo.</p>";
    }
    var cat = (ST.catalogoEscolas || []).slice().sort(compararCatalogo);
    // escola já ligada à sessão mas inativa no catálogo continua aparecendo, para não sumir sem querer
    var vis = cat.filter(function (e) { return e.ativo !== false || atuais.indexOf(e.id) >= 0; });
    if (!vis.length) {
      return htmlVazio("Nenhuma escola cadastrada. Cadastre na aba Escolas ou use “Preparar referências e escolas” na lista de sessões.");
    }
    // Escola da sessão que saiu do catálogo (fictícia retirada) não tem caixa
    // para marcar: o aviso diz quais são, e o próximo salvar as tira.
    var idsCat = cat.map(function (e) { return e.id; });
    var fora = (s.escolas || []).filter(function (e) { return idsCat.indexOf(e.id) < 0; });
    return (fora.length ? '<p class="cxa-alerta cxa-alerta--aviso">' + (fora.length === 1 ? "Esta escola saiu" : "Estas escolas saíram") +
        " do catálogo e " + (fora.length === 1 ? "sai" : "saem") + " da sessão ao salvar: " +
        esc(fora.map(function (e) { return e.rotulo || e.id; }).join(", ")) + ".</p>" : "") +
      '<p class="cxa-nota">Marque as escolas que aparecem no cadastro do participante. A ordem do dropdown é alfabética, com “Outras” por último; os códigos anônimos são sorteados ao abrir.</p>' +
      '<p class="cxa-barra">' + btn("escolasTodas", "Marcar todas") + btn("escolasNenhuma", "Desmarcar todas") + "</p>" +
      '<div class="cxa-escolas-sel" role="group" aria-label="Escolas da sessão">' + vis.map(function (e) {
        return '<label class="cxa-check"><input type="checkbox" class="cf-escola" value="' + esc(e.id) + '"' +
          (atuais.indexOf(e.id) >= 0 ? " checked" : "") + "> " + esc(e.nome || e.id) +
          (e.ficticia ? " " + chip("fictícia", "aviso") : "") + (e.ativo === false ? " " + chip("inativa", "apagado") : "") + "</label>";
      }).join("") + "</div>";
  }
  ACOES.escolasTodas = function () { Array.prototype.forEach.call(document.querySelectorAll(".cf-escola"), function (c) { c.checked = true; }); };
  ACOES.escolasNenhuma = function () { Array.prototype.forEach.call(document.querySelectorAll(".cf-escola"), function (c) { c.checked = false; }); };

  /* Montagem do payload de sessoes.salvar num lugar só: se o servidor pedir
     outro envelope, muda aqui. Em sessão não-rascunho só vão os campos que o
     contrato deixa alterar. */
  function payloadSalvarSessao(s, motivo) {
    var rasc = s.status === "rascunho";
    var meta = numeroDoCampo("cf-meta");
    var alt = {
      titulo: valor("cf-titulo"),
      descricao: valor("cf-descricao"),
      palestrante: valor("cf-palestrante"),
      metaPublico: meta == null ? null : Math.round(meta),
      certificado: {
        ativo: marcado("cf-cert-ativo"),
        marcaAprovada: marcado("cf-cert-marca"),
        suspensoMotivo: valor("cf-cert-susp") || null
      },
      email: {
        assunto: valor("cf-em-assunto"),
        assinatura: valor("cf-em-assinatura"),
        remetenteNome: valor("cf-em-nome"),
        from: valor("cf-em-from") || null,
        replyTo: valor("cf-em-reply") || null
      }
    };
    // O servidor recusa título/data vazios do certificado; vazio = não mexe.
    if (valor("cf-cert-titulo")) alt.certificado.titulo = valor("cf-cert-titulo");
    if (valor("cf-cert-data")) alt.certificado.dataTexto = valor("cf-cert-data");
    if (rasc) {
      alt.data = valor("cf-data");
      alt.slug = valor("cf-slug").toLowerCase();
      // Atraso do certificado: só em rascunho (fora dele o servidor recusa).
      var atraso = numeroDoCampo("cf-cert-atraso");
      if (atraso != null) alt.certificado.atrasoMinutos = atraso;
      alt.privacidade = { nominalPermitido: marcado("cf-nominal") };
      // Só manda a lista quando o catálogo carregou (senão iria vazia e
      // apagaria as escolas da sessão).
      if (document.querySelector(".cf-escola")) {
        alt.escolas = Array.prototype.map.call(document.querySelectorAll(".cf-escola:checked"), function (c) { return c.value; });
      }
    }
    return { sessaoId: s.id, alteracoes: alt, motivo: motivo || null };
  }
  FORMS.config = function (form) {
    var s = ST.sessaoAtual; if (!s) return;
    var rasc = s.status === "rascunho";
    if (valor("cf-titulo").length < 3) return erroNoForm(form, "O título precisa de ao menos 3 caracteres."), $("cf-titulo").focus();
    if (valor("cf-em-assunto").length < 3) return erroNoForm(form, "O assunto do e-mail precisa de ao menos 3 caracteres."), $("cf-em-assunto").focus();
    var ct = valor("cf-cert-titulo"), cd = valor("cf-cert-data");
    if (ct && ct.length < 3) return erroNoForm(form, "Título do certificado: ao menos 3 caracteres."), $("cf-cert-titulo").focus();
    if (cd && cd.length < 4) return erroNoForm(form, "Data por extenso: ao menos 4 caracteres."), $("cf-cert-data").focus();
    var meta = numeroDoCampo("cf-meta");
    if (meta != null && (isNaN(meta) || meta < 1 || meta > 100000 || meta !== Math.round(meta))) return erroNoForm(form, "Meta de público: número inteiro de 1 a 100.000, ou vazio."), $("cf-meta").focus();
    if (rasc) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(valor("cf-data"))) return erroNoForm(form, "Informe a data."), $("cf-data").focus();
      var atraso = numeroDoCampo("cf-cert-atraso");
      if (atraso == null || isNaN(atraso) || atraso < ATRASO_MIN || atraso > ATRASO_MAX || atraso !== Math.round(atraso)) {
        return erroNoForm(form, "Minutos até o envio: número inteiro de " + ATRASO_MIN + " a " + ATRASO_MAX + "."), $("cf-cert-atraso").focus();
      }
      var sl = valor("cf-slug").toLowerCase();
      if (!RE_SLUG.test(sl) || sl.length < 3) return erroNoForm(form, "Slug inválido: letras minúsculas, números e hífen (3 a 60)."), $("cf-slug").focus();
      if (document.querySelector(".cf-escola") && !document.querySelector(".cf-escola:checked")) {
        anunciar("Nenhuma escola marcada: o checklist vai impedir a abertura.");
      }
    }
    var f1 = valor("cf-em-from"), f2 = valor("cf-em-reply");
    if (f1 && !RE_EMAIL.test(f1)) return erroNoForm(form, "Remetente (from) inválido."), $("cf-em-from").focus();
    if (f2 && !RE_EMAIL.test(f2)) return erroNoForm(form, "Reply-to inválido."), $("cf-em-reply").focus();
    if (!marcado("cf-cert-ativo") && !valor("cf-cert-susp")) {
      // não bloqueia o salvar (pode ser trabalho em andamento), só avisa
      anunciar("Envio de certificado desligado sem motivo: o checklist vai apontar a pendência.");
    }
    erroNoForm(form, "");
    var motivo = valor("cf-motivo");
    var bt = form.querySelector("button[type=submit]");
    function salvo() {
      ocupado(bt, false);
      ST.sessoes = null;
      anunciar("Configuração salva.");
      rotear();
    }
    if (rasc) {
      ocupado(bt, true, "Salvando…");
      admin("sessoes.salvar", payloadSalvarSessao(s, motivo)).then(salvo)
        .catch(function (e) { ocupado(bt, false); erroNoForm(form, textoErro(e)); });
      return;
    }
    // A15: o servidor recusaria; avisa com o caminho em vez de tentar.
    var a15 = recusaA15();
    if (a15) { avisarRecusaA15(a15, s); return; }
    confirmarSalvarOperacional(form, bt, s, motivo, salvo);
  };

  /* Pendências do item "Certificado configurado e testado" do checklist de
     abertura (calcularChecklist em functions/src/admin.js), conferidas com o
     estado que fica depois de salvar. Aberta ou encerrada, a sessão não passa
     mais pelo checklist: sem esta conferência, ligar o envio no meio da
     dinâmica (ou tirar a aprovação das marcas com ele ligado) mandaria o
     certificado sem teste ou com o marcador "marca oficial pendente". Em
     sessão real isto barra o salvar; em demonstração só alimenta o aviso
     (pendenciasDemoDepois), porque lá quem segura é o envio.
     Cada item: [texto, id do campo a focar ou null]. */
  function pendenciasCertificado(cert) {
    var f = [];
    if (!(valor("cf-cert-titulo") || cert.titulo)) f.push(["título do certificado", "cf-cert-titulo"]);
    if (!(valor("cf-cert-data") || cert.dataTexto)) f.push(["data por extenso", "cf-cert-data"]);
    if (!marcado("cf-cert-marca")) f.push(["aprovação de uso das marcas", "cf-cert-marca"]);
    if (!cert.testeEnviadoEm) f.push(["envio de teste (feito na aba Envios)", null]);
    return f;
  }
  /* Demonstração: o que fica faltando depois deste salvar. O servidor aceita
     (sem a A15 em demonstração, decisão de 09/12/2026), mas o certificado só
     sai com o item cumprido; a lista vai só para o aviso do diálogo. Mudança
     em campo testado anula o teste atual (A04). O assunto não entra: o
     formulário já recusa salvar sem ele. */
  /* Demonstração: o que falta AGORA, no estado salvo, para o certificado
     sair (a mesma lista de pendenciasEnvioDemo em functions/src/prontidao.js,
     que dispensa o arquivo oficial da marca em demonstração). Lê só a sessão,
     não o formulário: serve para montar a tela antes de os campos existirem. */
  function pendenciasDemoSalvas(s) {
    var c = s.certificado || {}, e = s.email || {}, f = [];
    if (!c.titulo) f.push("título do certificado");
    if (!c.dataTexto) f.push("data por extenso");
    if (c.marcaAprovada !== true) f.push("aprovação de uso das marcas");
    if (!c.testeEnviadoEm) f.push("envio de teste (feito na aba Envios)");
    if (!e.assunto) f.push("assunto do e-mail");
    return f;
  }
  function pendenciasDemoDepois(cert) {
    var f = pendenciasCertificado(cert).map(function (x) { return x[0]; });
    if (cert.testeEnviadoEm && testadosAlterados().length) f.push("envio de teste (este salvar anula o atual)");
    return f;
  }

  /* A15 no cliente. Fora do rascunho, com o envio do certificado ligado
     depois do salvar, o servidor RECUSA mudar o que o envio de teste conferiu
     (testeVencidoPor + exigirEnvioCertificadoPronto em functions/src/admin.js):
     mudar zeraria o teste e o certificado sairia sem teste, inclusive para
     quem já está na fila. Aqui só se avisa antes, com o caminho; nada é
     desabilitado. Cada item: [id do campo, nome no aviso]. */
  var CAMPOS_TESTADOS = [
    ["cf-cert-titulo", "título do certificado"], ["cf-cert-data", "data por extenso"],
    ["cf-cert-marca", "aprovação de uso das marcas"], ["cf-em-assunto", "assunto do e-mail"], ["cf-em-assinatura", "assinatura do e-mail"],
    ["cf-em-nome", "nome do remetente"], ["cf-em-from", "remetente (from)"], ["cf-em-reply", "responder para (reply-to)"]
  ];
  // Mesma normalização do servidor (textoLimpo nos textos; e-mail só sem as
  // pontas, maiúscula conta como mudança), para espaço a mais não parecer
  // mudança nem mudança de verdade passar sem aviso.
  function normCampo(id, v) {
    v = String(v == null ? "" : v).normalize("NFC");
    if (id === "cf-em-from" || id === "cf-em-reply") return v.replace(/\p{Cf}/gu, "").trim();   // limparEmail
    if (id === "cf-em-assinatura") {
      return v.replace(/\r\n?/g, "\n").split("\n").map(function (l) { return l.replace(/[ \t]+/g, " ").trim(); })
        .join("\n").replace(/\n{3,}/g, "\n\n").trim();
    }
    return v.replace(/\s+/g, " ").trim();
  }
  // Nomes dos campos testados que diferem do valor salvo (o que a página
  // desenhou). Título e data por extenso vazios não vão no salvar: não mexem.
  function testadosAlterados() {
    return CAMPOS_TESTADOS.filter(function (c) {
      var el = $(c[0]); if (!el || el.disabled) return false;
      if (el.type === "checkbox") return el.checked !== el.defaultChecked;
      var v = normCampo(c[0], el.value);
      if (!v && (c[0] === "cf-cert-titulo" || c[0] === "cf-cert-data")) return false;
      return v !== normCampo(c[0], el.defaultValue);
    }).map(function (c) { return c[1]; });
  }
  // null se o servidor aceitaria; senão { alterados, ligando } (ligando: o
  // envio estava desligado e foi marcado neste mesmo salvar). Em
  // demonstração o servidor não recusa (decisão de 09/12/2026).
  function recusaA15() {
    var s = ST.sessaoAtual;
    if (!s || s.demo || (s.status !== "aberta" && s.status !== "encerrada") || !marcado("cf-cert-ativo")) return null;
    var alt = testadosAlterados();
    return alt.length ? { alterados: alt, ligando: (s.certificado || {}).ativo !== true } : null;
  }
  function juntarE(l) { return l.length < 2 ? (l[0] || "") : l.slice(0, -1).join(", ") + " e " + l[l.length - 1]; }
  // No diálogo modal vai sem link: navegar com ele aberto o deixaria por
  // cima da outra tela.
  function linkEnvios(s, semLink) { return semLink ? "aba Envios" : '<a class="cxa-lk" href="#/envios/' + encodeURIComponent(s.id) + '">aba Envios</a>'; }
  function passosA15(s, ligando, semLink) {
    return ligando
      ? "<ol><li>Desmarque “Enviar certificado por e-mail após a conclusão” e salve a mudança.</li>" +
        "<li>Refaça o envio de teste na " + linkEnvios(s, semLink) + ".</li><li>Marque o envio de novo e salve.</li></ol>"
      : "<ol><li>Se houver envios agendados, pause a fila na " + linkEnvios(s, semLink) + " (eles saem com a configuração do momento do envio).</li>" +
        "<li>Desmarque “Enviar certificado por e-mail após a conclusão” e salve junto a mudança.</li>" +
        "<li>Refaça o envio de teste na " + linkEnvios(s, semLink) + ".</li><li>Religue o envio, salve e retome a fila.</li></ol>";
  }
  function htmlNotaA15(s) {
    return '<div class="cxa-alerta cxa-alerta--aviso cxa-a15" id="cf-a15-nota">' +
      "<p><b>Envio ligado: o que o envio de teste conferiu não pode mudar.</b> Com o envio ligado, o servidor recusa salvar mudança em título, " +
      "data por extenso ou aprovação das marcas do certificado, e em assunto, assinatura ou remetente do e-mail: o certificado " +
      "passaria a sair sem teste, inclusive para quem já está na fila.</p><p>Para mudar algum deles:</p>" + passosA15(s, false) +
      "<p>Enquanto o envio estiver desligado, quem concluir não recebe o certificado.</p></div>";
  }
  /* Demonstração com o envio ligado: o servidor aceita a mudança (sem a A15)
     e a A04 anula o teste. A trava fica no envio: com o item pendente, a
     conclusão não cria envio e o worker cancela os que vencerem. Fora do
     rascunho o checklist não aparece, e com pendência a aba Envios fica
     vazia: este quadro é o único lugar que diz que os certificados estão
     retidos agora, e por quê. */
  function htmlNotaDemoLigado(s) {
    var faltam = pendenciasDemoSalvas(s);
    var campos = "título, data por extenso ou aprovação das marcas do certificado, ou assunto, assinatura ou remetente do e-mail";
    if (faltam.length) {
      return '<div class="cxa-alerta cxa-alerta--aviso cxa-a15" id="cf-demo-nota">' +
        "<p><b>Envio ligado em demonstração, com os certificados retidos.</b> Agora falta: " + esc(juntarE(faltam)) + ". " +
        "Nenhum certificado desta demonstração sai, e quem concluir enquanto isso fica sem envio (não recebe depois, nem sendo destinatário de teste). " +
        "Envios agendados antes que vencerem nesse intervalo são cancelados (para segurá-los, pause a fila na " + linkEnvios(s) + ").</p>" +
        "<p>Depois de cumprido o item, mudar " + campos + " anula o envio de teste e volta a reter os certificados até um novo teste.</p></div>";
    }
    return '<div class="cxa-alerta cxa-alerta--aviso cxa-a15" id="cf-demo-nota">' +
      "<p><b>Envio ligado em demonstração.</b> Mudar " + campos + " anula o envio de teste. Enquanto o item “Certificado configurado e testado” " +
      "não estiver cumprido de novo, nenhum certificado da demonstração sai: quem concluir nesse intervalo fica sem envio, e os envios " +
      "agendados que vencerem são cancelados (para segurá-los, pause a fila na " + linkEnvios(s) + " antes de mudar e retome depois do novo teste).</p></div>";
  }
  function textoRecusaA15(x) {
    return x.ligando
      ? "Ligar o envio e, no mesmo salvar, mudar " + juntarE(x.alterados) + " será recusado pelo servidor: a mudança anula o envio de teste, e o envio só fica ligado com teste válido."
      : "Com o envio do certificado ligado, o servidor vai recusar este salvar porque você mudou " + juntarE(x.alterados) +
        ", que o envio de teste conferiu: o certificado sairia sem teste, inclusive para quem já está na fila.";
  }
  // Aviso ao vivo junto do botão Salvar. Só reescreve quando muda o que se
  // diz, para o leitor de tela não repetir a cada tecla.
  function atualizarAvisoA15() {
    var el = $("cf-a15-vivo"); if (!el) return;
    var x = recusaA15();
    var chave = x ? (x.ligando ? "l:" : "a:") + x.alterados.join("|") : "";
    if ((el.getAttribute("data-chave") || "") === chave) return;
    el.setAttribute("data-chave", chave);
    el.innerHTML = x ? "<p><b>Este salvar será recusado.</b> " + esc(textoRecusaA15(x)) + "</p><p>" +
      (x.ligando ? "Caminho: salve a mudança com o envio desligado, refaça o envio de teste e só então ligue o envio."
                 : "Caminho: veja o quadro “Envio ligado”, no certificado acima, ou desfaça essas mudanças.") + "</p>" : "";
    if ($("cf-a15-desfazer")) $("cf-a15-desfazer").hidden = !x;
  }
  ENTRADA.a15 = atualizarAvisoA15;
  MUDA.a15 = atualizarAvisoA15;
  ACOES.a15Desfazer = function () {
    CAMPOS_TESTADOS.forEach(function (c) {
      var el = $(c[0]); if (!el || el.disabled) return;
      if (el.type === "checkbox") el.checked = el.defaultChecked; else el.value = el.defaultValue;
    });
    atualizarAvisoA15();
    anunciar("Os campos conferidos no envio de teste voltaram aos valores salvos.");
    var bt = document.querySelector('form[data-form="config"] button[type=submit]');
    if (bt) bt.focus();
  };
  // Ao salvar: diálogo só informativo, com o caminho. Nada vai ao servidor.
  function avisarRecusaA15(x, s) {
    atualizarAvisoA15();
    return dialogo({
      titulo: "O servidor vai recusar este salvar",
      texto: [textoRecusaA15(x)],
      html: "<p>Caminho para fazer a mudança:</p>" + passosA15(s, x.ligando, true) +
        (x.ligando ? "" : "<p>Enquanto o envio estiver desligado, quem concluir não recebe o certificado.</p>") +
        "<p>Nada foi salvo; os campos continuam como você deixou.</p>",
      rotuloOk: "Voltar ao formulário",
      soAviso: true
    });
  }

  /* Salvar em sessão aberta ou encerrada. Ao ligar o envio, conta quem já
     concluiu sem envio na fila: o job só nasce na conclusão (publico.js), então
     essas pessoas não recebem o certificado, e o admin precisa saber disso e
     assumir a escolha (fica no motivo, que vai para a auditoria). */
  function confirmarSalvarOperacional(form, bt, s, motivo, salvo) {
    var g = ST.geracao, st = s.status, rotSt = rotuloStatus(st).toLowerCase();
    var ligado = marcado("cf-cert-ativo"), antes = s.certificado || {};
    var desligando = !ligado && antes.ativo === true;
    var marcaRetirada = ligado && antes.marcaAprovada === true && !marcado("cf-cert-marca");
    // Relê a sessão: o envio de teste pode ter sido feito em outra aba, e a
    // contagem de conclusões anda a cada minuto durante a dinâmica.
    var precisaLer = ligado && (antes.ativo !== true || pendenciasCertificado(antes).length > 0);
    var atual = s, n = null, comEnvio = null, faltamDemo = [];
    ocupado(bt, true, "Conferindo…");
    (precisaLer ? admin("sessoes.obter", { sessaoId: s.id }).catch(nada) : Promise.resolve(null)).then(function (r) {
      if (!vivo(g)) return null;
      atual = normSessao((r && r.sessao) || r) || s;
      if (!atual.id) atual = s;
      var cert = atual.certificado || {};
      // Demonstração: o servidor aceita salvar com o envio ligado e o item
      // pendente (decisão de 09/12/2026); o diálogo só avisa o que falta.
      if (ligado && atual.demo) faltamDemo = pendenciasDemoDepois(cert);
      if (ligado && !atual.demo) {
        var faltam = pendenciasCertificado(cert);
        if (faltam.length) {
          ocupado(bt, false);
          erroNoForm(form, (cert.ativo === true ? "Com o envio ligado" : "Para ligar o envio com a sessão " + rotSt) +
            ", o certificado precisa cumprir o mesmo item do checklist de abertura. Falta: " +
            faltam.map(function (f) { return f[0]; }).join(", ") + "." +
            (marcaRetirada ? " Para retirar a aprovação das marcas, desligue também o envio (os já agendados continuam; para segurá-los, use a pausa na aba Envios)."
                           : " Enquanto isso, mantenha o envio desligado com o motivo da suspensão."));
          var alvo = faltam[0][1] && $(faltam[0][1]);
          if (alvo) alvo.focus();
          return null;
        }
      }
      if (!(ligado && cert.ativo !== true)) return "ok";
      n = num(atual.contagens && atual.contagens.submissoesValidas);
      // Em demonstração só destinatários de teste ganham envio: a diferença
      // entre conclusões e envios não diria quem ficou sem.
      if (!n || atual.demo) return "ok";
      return admin("envios.resumo", { sessaoId: s.id }).then(function (x) {
        var c = (x && (x.contagem || x.contagens)) || {};
        if (num(x && x.total) != null) comEnvio = Math.max(0, x.total - (num(c.cancelled) || 0));
        return "ok";
      }, function () { return "ok"; });
    }).then(function (seguir) {
      if (!seguir || !vivo(g)) return;
      ocupado(bt, false);
      var cert = atual.certificado || {};
      var ligando = ligado && cert.ativo !== true;
      var semEnvio = n != null && comEnvio != null ? Math.max(0, n - comEnvio) : null;
      var texto = ["Valem a partir de agora: certificados e e-mails ainda não enviados usam os textos novos. A mudança fica registrada na auditoria."];
      var campos = [], ciente = false;
      if (ligando) {
        texto.push(st === "encerrada"
          ? "Coleta encerrada: ninguém conclui enquanto ela não for reaberta, então ligar o envio agora não gera certificado para ninguém."
          : "Ligar o envio agenda o certificado só para " + (atual.demo ? "os destinatários de teste que concluírem" : "quem concluir") + " daqui em diante, " +
            textoAtraso(cert) + " depois de cada conclusão" +
            (atual.demo ? ", e só com o item “Certificado configurado e testado” cumprido." : "."));
        if (n === 0) {
          // Demonstração com pendência: quem concluir antes de cumprir o item
          // fica sem envio (aviso de faltamDemo, abaixo); "ninguém fica sem"
          // o contradiria.
          texto.push(atual.demo && faltamDemo.length ? "Ninguém concluiu ainda nesta sessão." : "Ninguém concluiu ainda nesta sessão: ninguém fica sem o certificado.");
        } else if (n == null) {
          ciente = true;
          texto.push("Não foi possível contar as conclusões desta sessão. Quem já concluiu com o envio desligado não recebe o certificado, e este painel não agenda envios retroativos.");
        } else if (atual.demo) {
          ciente = true;
          texto.push(fmtInt(n) + " conclusão(ões) válida(s) até agora. Quem concluiu com o envio desligado não recebe o certificado, nem sendo destinatário de teste; este painel não agenda envios retroativos.");
        } else if (semEnvio == null) {
          ciente = true;
          texto.push(fmtInt(n) + " conclusão(ões) válida(s) até agora (a contagem de envios não carregou). Quem concluiu com o envio desligado não recebe o certificado, e este painel não agenda envios retroativos.");
        } else if (semEnvio === 0) {
          texto.push("As " + fmtInt(n) + " conclusão(ões) válida(s) até agora já têm envio criado.");
        } else {
          ciente = true;
          texto.push("Conclusões válidas até agora: " + fmtInt(n) + ". Com envio já criado (fora os cancelados): " + fmtInt(comEnvio) +
            ". Ficam sem o certificado: " + fmtInt(semEnvio) + " pessoa(s), que concluíram com o envio desligado. Este painel não agenda envios retroativos.");
        }
        if (ciente) {
          campos.push({ nome: "ciente", tipo: "checkbox",
            rotulo: "Entendo que " + (semEnvio ? fmtInt(semEnvio) + " pessoa(s) que já concluíram ficam" : "quem já concluiu com o envio desligado fica") + " sem o certificado." });
          campos.push({ nome: "motivo", rotulo: MOTIVO.rotulo, tipo: "textarea", obrig: true, min: MOTIVO_MIN, valor: motivo, max: 400 });
        }
      }
      if (desligando) {
        texto.push("Desligar o envio não cancela os já agendados (para segurá-los, use a pausa na aba Envios). Quem concluir com o envio desligado não recebe o certificado depois, nem se o envio for religado.");
        // Desligar e mudar o que foi testado no mesmo salvar passa (é o
        // caminho da A15), mas os já agendados saem com a configuração do
        // momento do envio: com a fila andando, sairiam sem teste.
        var mudouTestado = testadosAlterados();
        if (mudouTestado.length && atual.demo) {
          // Demonstração: o worker cancela o envio cuja sessão ficou sem teste.
          texto.push("Você também mudou " + juntarE(mudouTestado) + ", o que anula o envio de teste. Em demonstração, os envios já agendados que vencerem antes de um novo teste são cancelados" +
            (ST.config && ST.config.pausaEnvios === true ? "; a fila está pausada agora, então eles esperam: refaça o envio de teste antes de retomá-la." : ". Para segurá-los, pause a fila na aba Envios antes de salvar."));
        } else if (mudouTestado.length) {
          texto.push("Você também mudou " + juntarE(mudouTestado) + ". Os envios já agendados saem com a configuração do momento do envio: " +
            (ST.config && ST.config.pausaEnvios === true ? "a fila está pausada agora, então eles esperam; refaça o envio de teste antes de retomá-la."
              : "se a fila não estiver pausada, sairiam com os textos novos, sem teste. Havendo envios agendados, pause a fila na aba Envios antes de salvar e refaça o envio de teste antes de retomá-la."));
        }
      }
      if (faltamDemo.length) {
        texto.push("Sessão de demonstração: o envio fica ligado, mas nenhum certificado sai enquanto faltar " + juntarE(faltamDemo) +
          ". Quem concluir nesse intervalo fica sem envio, e os envios agendados que vencerem são cancelados.");
      }
      return dialogo({
        titulo: ligando ? "Ligar o envio do certificado na sessão " + rotSt + "?" : "Salvar alterações em sessão " + rotSt + "?",
        texto: texto,
        campos: campos,
        validar: function (v) { return ciente && !v.ciente ? "Marque a confirmação para ligar o envio." : ""; },
        rotuloOk: ligando ? "Ligar o envio e salvar" : "Salvar alterações",
        executar: function (v) {
          var m = motivo;
          if (ciente) {
            // A escolha de não agendar os anteriores fica junto do motivo.
            var nota = "[Envio do certificado ligado com a sessão " + rotSt + ": " + (n == null ? "?" : n) + " conclusão(ões) válida(s), " +
              (semEnvio == null ? "quantidade sem envio não apurada" : semEnvio + " sem envio") + ", não agendadas] ";
            m = (nota + (v.motivo || "")).slice(0, 500);
          }
          return admin("sessoes.salvar", payloadSalvarSessao(s, m));
        }
      }).then(function (r) { if (r) salvo(); });
    }).catch(function (e) { ocupado(bt, false); erroNoForm(form, textoErro(e)); });
  }

  function secaoTesteDest(s) {
    var masc = (s.teste && s.teste.destinatariosMascarados) || [];
    return '<section class="cxa-sec" aria-labelledby="h-tdest"><h2 id="h-tdest">Destinatários de teste (sessão de demonstração)</h2>' +
      '<p class="cxa-nota">Em demonstração, o certificado só é enviado para estes endereços, e só com o item “Certificado configurado e testado” do checklist cumprido. O servidor guarda apenas a versão mascarada e uma chave (HMAC), não o e-mail em claro.</p>' +
      '<p>Atuais: ' + (masc.length ? masc.map(function (m) { return "<code>" + esc(m) + "</code>"; }).join(", ") : "nenhum") + "</p>" +
      '<form class="cxa-form" data-form="testeDest" onsubmit="return false" novalidate>' +
        campo({ id: "td-emails", rotulo: "Novos destinatários (um por linha; substitui a lista atual)", tipo: "textarea", linhas: 4, largo: true }) +
        '<div class="cxa-acoes-form"><button type="submit" class="cxa-bt cxa-bt--pri">Salvar destinatários</button></div>' +
      "</form></section>";
  }
  FORMS.testeDest = function (form) {
    var s = ST.sessaoAtual; if (!s) return;
    var brutos = valor("td-emails").split(/[\s,;]+/).map(function (x) { return x.trim().toLowerCase(); }).filter(Boolean);
    var vistos = {}, emails = brutos.filter(function (e) { if (vistos[e]) return false; vistos[e] = 1; return true; });
    var ruins = emails.filter(function (e) { return !RE_EMAIL.test(e) || e.length > 254; });
    if (ruins.length) return erroNoForm(form, ruins.length + " endereço(s) inválido(s). Confira e tente de novo."), $("td-emails").focus();
    if (emails.length > 20) return erroNoForm(form, "No máximo 20 destinatários de teste.");
    erroNoForm(form, "");
    dialogo({
      titulo: emails.length ? "Substituir os destinatários de teste?" : "Remover todos os destinatários de teste?",
      texto: [emails.length ? emails.length + " endereço(s) passam a ser os destinatários de teste desta sessão de demonstração: recebem o certificado quando concluírem com o envio ligado e o item “Certificado configurado e testado” do checklist cumprido." :
              "Sem destinatários, nenhum certificado sai desta sessão de demonstração."],
      rotuloOk: "Salvar",
      executar: function () { return admin("sessoes.testeDestinatarios", { sessaoId: s.id, emails: emails }); }
    }).then(function (r) {
      if (!r) return;
      $("td-emails").value = "";
      anunciar("Destinatários de teste atualizados.");
      rotear();
    });
  };
  function secaoMapaCodigos(s) {
    var l = (s.escolas || []).slice().sort(function (a, b) { return String(a.codigo || "").localeCompare(String(b.codigo || "")); });
    if (!l.length) return "";
    return '<section class="cxa-sec"><details class="cxa-det"><summary>Mapa de códigos anônimos (não projetar)</summary>' +
      '<p class="cxa-nota">No modo anônimo o painel e o telão mostram só “Escola A, B…”. Este mapa é só para a operação.</p>' +
      '<div class="cxa-tabela"><table class="cxa-tab"><caption class="vh">Mapa de códigos</caption><thead><tr><th scope="col">Código</th><th scope="col">Escola</th><th scope="col">ID</th></tr></thead><tbody>' +
      l.map(function (e) { return "<tr><td>" + esc(e.codigo || "—") + "</td><td>" + esc(e.rotulo || "") + "</td><td><code>" + esc(e.id) + "</code></td></tr>"; }).join("") +
      "</tbody></table></div></details></section>";
  }

  /* --- invalidar respostas por período (submissoes.invalidarJanela, admin) ---
     Mitigação de lote falso (robô, QR code vazado). O período é lido no
     horário de Brasília, qualquer que seja o fuso deste computador, e vai ao
     servidor em ISO UTC. "Simular" só conta; "Invalidar" conta de novo e só
     então abre a confirmação com o número. */
  var IJ_MAX_HORAS = 24;                       // mesma regra do servidor (POLITICA.invalidarJanelaMaxHoras)
  var IJ = { chave: "", feito: null, refazer: null };
  // "AAAA-MM-DDTHH:MM" (datetime-local) no horário de Brasília → ISO UTC.
  // fim: o campo não tem segundos, então o minuto final entra inteiro.
  // null se a data/hora não existe (ex.: 31/02).
  function isoBrasilia(v, fim) {
    var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(v || ""));
    if (!m) return null;
    var y = +m[1], mo = +m[2], d = +m[3], hh = +m[4], mi = +m[5];
    var fmt = new Intl.DateTimeFormat("en-US", { timeZone: FUSO, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
    function partes(t) { var p = {}; fmt.formatToParts(new Date(t)).forEach(function (x) { p[x.type] = +x.value; }); return p; }
    function desvio(t) { var p = partes(t); return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute) - Math.floor(t / 60000) * 60000; }
    var alvo = Date.UTC(y, mo - 1, d, hh, mi);
    var t = alvo - desvio(alvo);
    t = alvo - desvio(t);                        // segunda passada: vale perto de mudança de horário
    var p = partes(t);
    if (p.year !== y || p.month !== mo || p.day !== d || p.hour % 24 !== hh || p.minute !== mi) return null;
    return new Date(t + (fim ? 59999 : 0)).toISOString();
  }
  function secaoInvalidarJanela(s) {
    var escolas = (s.escolas || []).slice().sort(compararPorRotulo);
    var ops = [["", "Todas as escolas da sessão"]].concat(escolas.map(function (e) { return [e.id, e.rotulo || e.id]; }));
    IJ.chave = "";
    return '<section class="cxa-sec" aria-labelledby="h-ij"><h2 id="h-ij">Invalidar respostas por período</h2>' +
      '<p class="cxa-nota">Para um lote de respostas que não deve contar (robô, QR code que circulou fora da sala, teste feito com o link real). ' +
      "As respostas válidas enviadas no período deixam de contar nos agregados, e os certificados delas que ainda não saíram são cancelados. " +
      (s.certificado && s.certificado.ativo
        ? "Como os certificados saem " + esc(textoAtraso(s.certificado)) + " depois de cada conclusão, quase todos já terão saído: para segurar os próximos enquanto confere, pause os envios na " + linkEnvios(s) + " antes. "
        : "") +
      "Simule antes para ver quantas seriam invalidadas.</p>" +
      '<form class="cxa-form" data-form="invJanela" onsubmit="return false" novalidate><div class="cxa-grade">' +
        campo({ id: "ij-de", rotulo: "Início (horário de Brasília)", tipo: "datetime-local", obrig: true, entrada: "ij",
                ajuda: "Pela hora de envio da resposta, no horário de Brasília, qualquer que seja o fuso deste computador." }) +
        campo({ id: "ij-ate", rotulo: "Fim (horário de Brasília)", tipo: "datetime-local", obrig: true, entrada: "ij",
                ajuda: "O minuto final entra inteiro. Período de até " + IJ_MAX_HORAS + " horas." }) +
        campo({ id: "ij-escola", rotulo: "Escola (opcional)", tipo: "select", opcoes: ops, muda: "ij" }) +
        campo({ id: "ij-motivo", rotulo: "Motivo (fica registrado na auditoria)", tipo: "textarea", obrig: true, max: 400, linhas: 2, largo: true,
                ajuda: "Não escreva nome nem e-mail de ninguém: descreva o ocorrido (ex.: “dezenas de respostas em poucos segundos depois que o QR circulou fora da sala”)." }) +
      '</div><div id="ij-res" aria-live="polite"></div>' +
      '<div class="cxa-acoes-form"><button type="submit" class="cxa-bt cxa-bt--sec">Simular</button>' +
        btn("invJanela", "Invalidar respostas do período…", "perigo") + "</div>" +
      "</form></section>";
  }
  // Lê e confere o formulário. comMotivo: exige o motivo (só para invalidar;
  // a simulação não grava nada). → parâmetros ou null (erro já no form).
  function lerIJ(form, comMotivo) {
    var deV = valor("ij-de"), ateV = valor("ij-ate");
    if (!deV) return erroNoForm(form, "Informe o início do período."), $("ij-de").focus(), null;
    if (!ateV) return erroNoForm(form, "Informe o fim do período."), $("ij-ate").focus(), null;
    var de = isoBrasilia(deV, false), ate = isoBrasilia(ateV, true);
    if (!de) return erroNoForm(form, "Início inválido: confira data e hora."), $("ij-de").focus(), null;
    if (!ate) return erroNoForm(form, "Fim inválido: confira data e hora."), $("ij-ate").focus(), null;
    var dms = Date.parse(de), ams = Date.parse(ate);
    if (ams <= dms) return erroNoForm(form, "O fim do período precisa ser depois do início."), $("ij-ate").focus(), null;
    if (ams - dms > IJ_MAX_HORAS * 3600000) return erroNoForm(form, "O período pode ter no máximo " + IJ_MAX_HORAS + " horas."), $("ij-ate").focus(), null;
    var motivo = valor("ij-motivo");
    if (comMotivo) {
      if (motivo.length < MOTIVO_MIN) return erroNoForm(form, "Escreva o motivo (ao menos " + MOTIVO_MIN + " caracteres): ele vai para a auditoria."), $("ij-motivo").focus(), null;
      // o servidor redige e-mail no motivo; aqui nem deixa sair
      if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(motivo)) return erroNoForm(form, "Tire o e-mail do motivo: descreva o ocorrido sem identificar ninguém."), $("ij-motivo").focus(), null;
    }
    erroNoForm(form, "");
    var sel = $("ij-escola"), escolaId = sel ? sel.value : "";
    var escolaTxt = escolaId && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex].text : "todas as escolas da sessão";
    return { de: de, ate: ate, escolaId: escolaId || null, motivo: motivo, futuro: ams > Date.now(),
             chave: [de, ate, escolaId].join("|"),
             resumo: "de " + fmtDataHora(de) + " a " + fmtDataHora(ate) + " (horário de Brasília), " + (escolaId ? "apenas " + escolaTxt : escolaTxt) };
  }
  // "Ação desconhecida": as funções publicadas são anteriores a esta ação.
  function erroIJ(e) {
    if (!semAcaoNoServidor(e)) return e;
    return { codigo: "invalid-argument", detalhes: null,
             mensagem: "As Cloud Functions publicadas ainda não têm a invalidação por período (submissoes.invalidarJanela). Publique a versão nova das funções e tente de novo. Enquanto isso, dá para invalidar uma resposta por vez na aba Envios, em Suporte ao titular." };
  }
  function focoErroIJ(e) {
    var c = e && e.detalhes && e.detalhes.campo;
    var id = { de: "ij-de", ate: "ij-ate", escolaId: "ij-escola", motivo: "ij-motivo" }[c];
    if (id && $(id)) $(id).focus();
  }
  function simularIJ(s, p) {
    return admin("submissoes.invalidarJanela", { sessaoId: s.id, de: p.de, ate: p.ate, escolaId: p.escolaId,
      motivo: p.motivo || null, confirmacao: true, simular: true }, { timeoutMs: 60000 }).catch(function (e) { throw erroIJ(e); });
  }
  function htmlSimulacaoIJ(x, p) {
    var total = num(x && x.total), max = num(x && x.maxPorChamada), ja = num(x && x.jaInvalidadas);
    var h = '<div class="cxa-alerta ' + (total ? "cxa-alerta--aviso" : "cxa-alerta--ok") + '"><p><b>Simulação (nada foi alterado):</b> ' +
      (total == null ? "o servidor não informou a contagem."
        : total === 0 ? "nenhuma resposta válida no período, " + esc(p.resumo) + "."
        : fmtInt(total) + (total === 1 ? " resposta válida seria invalidada" : " respostas válidas seriam invalidadas") + ", " + esc(p.resumo) + ".") + "</p>";
    if (ja) h += "<p>Já invalidadas antes, no mesmo período: " + fmtInt(ja) + " (não contam de novo).</p>";
    if (x && x.haMais && max) h += "<p>Cada confirmação invalida no máximo " + fmtInt(max) + " respostas, as mais antigas primeiro; o restante pede outra confirmação.</p>";
    var por = Array.isArray(x && x.porEscola) ? x.porEscola.filter(function (e) { return e && num(e.n); }) : [];
    if (por.length > 1 || (por.length === 1 && !p.escolaId)) {
      h += '<p>Por escola:</p><ul class="cxa-ij-por">' + por.map(function (e) {
        return "<li>" + esc(e.rotulo || e.escolaId || "—") + ": " + fmtInt(e.n) + "</li>";
      }).join("") + "</ul>";
    }
    return h + "</div>";
  }
  FORMS.invJanela = function (form) {
    var s = ST.sessaoAtual; if (!s) return;
    var p = lerIJ(form, false); if (!p) return;
    var bt = form.querySelector("button[type=submit]"), g = ST.geracao;
    ocupado(bt, true, "Simulando…");
    $("ij-res").innerHTML = htmlCarregando("Contando as respostas do período…");
    simularIJ(s, p).then(function (x) {
      ocupado(bt, false);
      if (!vivo(g) || !$("ij-res")) return;
      IJ.chave = p.chave;
      $("ij-res").innerHTML = htmlSimulacaoIJ(x, p);
    }).catch(function (e) {
      ocupado(bt, false);
      if (!vivo(g) || !$("ij-res")) return;
      $("ij-res").innerHTML = "";
      erroNoForm(form, textoErro(e)); focoErroIJ(e);
    });
  };
  // Mudou período ou escola: a simulação mostrada deixa de valer.
  function ijMudou() {
    var r = $("ij-res");
    if (r && IJ.chave) { IJ.chave = ""; r.innerHTML = '<p class="cxa-nota">Período ou escola mudou: simule de novo.</p>'; }
  }
  ENTRADA.ij = ijMudou;
  MUDA.ij = ijMudou;
  ACOES.invJanela = function (el) {
    var s = ST.sessaoAtual, form = el.closest("form"); if (!s || !form) return;
    var p = lerIJ(form, true); if (!p) return;
    var g = ST.geracao;
    ocupado(el, true, "Contando…");
    // Conta de novo na hora: a confirmação mostra o número de agora.
    simularIJ(s, p).then(function (x) {
      ocupado(el, false);
      if (!vivo(g) || !$("ij-res")) return null;
      IJ.chave = p.chave;
      $("ij-res").innerHTML = htmlSimulacaoIJ(x, p);
      var total = num(x && x.total), max = num(x && x.maxPorChamada);
      if (total === 0) { anunciar("Nenhuma resposta válida no período: nada a invalidar."); return null; }
      var n = total != null && max && total > max ? max : total;
      return dialogo({
        titulo: n == null ? "Invalidar as respostas válidas do período?" : "Invalidar " + fmtInt(n) + (n === 1 ? " resposta válida?" : " respostas válidas?"),
        texto: [
          "Período: " + p.resumo + ".",
          (n === 1 ? "Ela deixa" : "Elas deixam") + " de contar nos agregados (painel e telão são recalculados), e os certificados que ainda não saíram são cancelados.",
          n != null && total > n ? "O período tem " + fmtInt(total) + " respostas válidas: esta confirmação invalida as " + fmtInt(n) + " mais antigas, e o restante pede outra confirmação." : "",
          "Na prática não tem volta: nada é apagado (cada resposta fica marcada como inválida, com o motivo, e a ação vai para a auditoria), mas não há como desfazer pelo painel, e certificado cancelado não é reagendado.",
          p.futuro ? "O fim do período ainda não chegou: só entram as respostas já recebidas; as que chegarem depois continuam valendo." : "",
          "O número é o da contagem feita agora; se mudar até a confirmação, vale o que estiver no período naquele momento."
        ],
        digitar: "INVALIDAR",
        rotuloOk: n == null ? "Invalidar" : "Invalidar " + fmtInt(n), perigo: true,
        executar: function () {
          return admin("submissoes.invalidarJanela", { sessaoId: s.id, de: p.de, ate: p.ate, escolaId: p.escolaId, motivo: p.motivo, confirmacao: true },
            { timeoutMs: 120000 }).catch(function (e) { throw erroIJ(e); });
        }
      }).then(function (r) {
        if (!r) return;
        var y = r.resposta || {}, inv = num(y.invalidadas), canc = num(y.enviosCancelados), rest = num(y.restantes);
        var msg = (inv == null ? "Respostas do período invalidadas" : fmtInt(inv) + (inv === 1 ? " resposta invalidada" : " respostas invalidadas")) +
          (canc ? "; " + fmtInt(canc) + (canc === 1 ? " certificado pendente cancelado" : " certificados pendentes cancelados") : "") + ".";
        IJ.feito = { sessao: s.id, msg: msg, resto: y.haMais && rest ? "Ainda restam " + fmtInt(rest) + " respostas válidas no período: confirme de novo para invalidá-las." : "" };
        // com resto, o formulário volta preenchido para a próxima confirmação
        IJ.refazer = IJ.feito.resto ? { de: valor("ij-de"), ate: valor("ij-ate"), escola: valor("ij-escola"), motivo: p.motivo } : null;
        anunciar(msg);
        ST.sessoes = null;
        rotear();
      });
    }).catch(function (e) {
      ocupado(el, false);
      if (!vivo(g) || !$("ij-res")) return;
      $("ij-res").innerHTML = "";
      erroNoForm(form, textoErro(e)); focoErroIJ(e);
    });
  };
  // Depois de redesenhar a sessão: mostra o resultado da última invalidação
  // (e devolve os campos se ainda sobrou parte do período).
  function depoisDeDesenharIJ(s) {
    var f = IJ.feito, rf = IJ.refazer;
    IJ.feito = null; IJ.refazer = null;
    if (!f || f.sessao !== s.id) return;
    $("ij-res").innerHTML = '<div class="cxa-alerta cxa-alerta--ok"><p><b>' + esc(f.msg) + "</b> Os agregados do painel e do telão são recalculados.</p>" +
      (f.resto ? "<p>" + esc(f.resto) + "</p>" : "") + "</div>";
    if (rf) { $("ij-de").value = rf.de; $("ij-ate").value = rf.ate; $("ij-escola").value = rf.escola; $("ij-motivo").value = rf.motivo; }
  }

  /* --- excluir sessão (sessoes.excluir, só admin) ---
     Serve para limpar sessões de teste e de demonstração: apaga a sessão e
     tudo o que é dela, e a auditoria guarda só quem, quando, o motivo e as
     contagens. Segue o molde do "invalidar por período": conta na hora (a
     simulação não grava nada), mostra os números na confirmação e só então
     executa. O servidor marca a sessão como "excluindo" antes de começar e
     apaga em partes, com orçamento por chamada; a tela repete a chamada
     sozinha enquanto vier haMais. Se parar no meio (rede, limite de partes,
     aba fechada), a página da sessão oferece "Continuar exclusão…", e a
     mesma confirmação retoma de onde parou. */
  // Cada chamada apaga até alguns milhares de documentos: 15 cobrem com folga
  // uma sessão de centenas de pessoas sem prender o diálogo indefinidamente.
  var EXCLUIR_MAX_CHAMADAS = 15;
  var EXC = { parcial: null };      // exclusão interrompida: aviso mostrado no redesenho da sessão
  // details.motivo das recusas de sessoes.excluir. A confirmação já confere
  // tudo isto antes de enviar; quando o servidor ainda recusa, é porque algo
  // mudou entre a contagem e a confirmação (outra aba, o worker de envios).
  var MSG_EXCLUIR = {
    status: "Sessão aberta: encerre a coleta antes de excluir a sessão.",
    confirmacao: "A exclusão exige confirmação explícita. Abra “Excluir sessão…” de novo e confirme.",
    confirmacao_slug: "O texto digitado não confere com o link atual da sessão (o slug pode ter mudado em outra aba). Cancele e abra “Excluir sessão…” de novo.",
    aceite_perda: "Esta sessão real passou a ter respostas válidas depois da contagem. Cancele e abra “Excluir sessão…” de novo: a confirmação mostra os números atuais e pede o aceite.",
    envios_em_curso: "Há certificados desta sessão sendo gerados ou entregues neste momento. Espere alguns minutos e tente de novo; para a fila não pegar outros enquanto isso, dá para pausar os envios na aba Envios.",
    emails_em_curso: "Há e-mails desta sessão com entrega em andamento no provedor. Aguarde o provedor concluir e tente de novo.",
    excluindo: "A exclusão desta sessão já começou. Recarregue a página e use “Continuar exclusão…”."
  };
  function erroExcluir(e) {
    e = normalizarErro(e);
    if (semAcaoNoServidor(e)) {
      return { codigo: "invalid-argument", detalhes: null,
               mensagem: "As Cloud Functions publicadas ainda não têm a exclusão de sessão. Publique a versão nova das funções e tente de novo. Enquanto isso, dá para arquivar a sessão." };
    }
    // Outra aba (ou outro admin) terminou a exclusão primeiro.
    if (e.codigo === "not-found") return { codigo: "not-found", detalhes: null, mensagem: "Esta sessão já não existe.", sumiu: true };
    var m = e.detalhes && e.detalhes.motivo;
    if (e.codigo === "failed-precondition" && m && MSG_EXCLUIR[m]) return { codigo: e.codigo, detalhes: null, mensagem: MSG_EXCLUIR[m] };
    return e;
  }
  function qtd(n, um, varios) { return fmtInt(n) + " " + (n === 1 ? um : varios); }
  // Soma as contagens de cada chamada (o servidor devolve o apagado naquela parte).
  function somarContagens(soma, c) {
    if (!c || typeof c !== "object") return;
    Object.keys(c).forEach(function (k) { var n = num(c[k]); if (n != null) soma[k] = (soma[k] || 0) + n; });
  }
  function resumoExclusao(c) {
    c = c || {};
    var partes = [];
    [["submissoes", "resposta", "respostas"], ["participantes", "cadastro", "cadastros"], ["rascunhos", "rascunho", "rascunhos"],
     ["envios", "envio", "envios"], ["mails", "e-mail", "e-mails"], ["apresentacoes", "link de projeção", "links de projeção"]
    ].forEach(function (x) { var n = num(c[x[0]]); if (n) partes.push(qtd(n, x[1], x[2])); });
    return juntarE(partes);
  }
  function secaoExcluirSessao(s) {
    var st = s.status, validas = num(s.contagens && s.contagens.submissoesValidas);
    var parcial = EXC.parcial && EXC.parcial.sessao === s.id ? EXC.parcial.msg : "";
    EXC.parcial = null;
    var h = '<section class="cxa-sec cxa-sec--perigo" aria-labelledby="h-excluir"><h2 id="h-excluir">Excluir sessão</h2>';
    if (st === "excluindo") {
      var ex = s.exclusao || {};
      return h + '<div class="cxa-alerta cxa-alerta--aviso"><p><b>A exclusão desta sessão começou e não terminou.</b> ' +
        (ex.iniciadaEm ? "Começou em " + esc(fmtDataHora(ex.iniciadaEm)) + ". " : "") +
        "Parte dos dados já pode ter sido apagada, e as demais ações desta sessão ficam bloqueadas até o fim. " +
        "Continue para apagar o que falta: as mesmas confirmações são pedidas de novo.</p>" +
        (parcial ? "<p>" + esc(parcial) + "</p>" : "") +
        "<p>" + btn("excluirSessao", "Continuar exclusão…", "perigo") + '</p></div><div id="excl-res"></div></section>';
    }
    h += '<p class="cxa-nota">Apaga de vez esta sessão e tudo o que pertence a ela: respostas, cadastros de participante, rascunhos, ' +
      "envios e e-mails de certificado, links de projeção e agregados" + (s.slug ? ", e libera o link ?s=" + esc(s.slug) : "") + ". " +
      "Serve para limpar sessões de teste e de demonstração. Não tem volta: a auditoria guarda só quem excluiu, quando, o motivo e as contagens.</p>";
    // Sem botão desabilitado sem explicação: a nota diz o que fazer.
    if (st === "aberta") return h + '<p class="cxa-nota"><b>Sessão aberta: encerre a coleta antes de excluir.</b></p></section>';
    if (s.demo !== true && validas > 0) {
      h += '<p class="cxa-alerta cxa-alerta--aviso">Sessão real com ' + esc(qtd(validas, "resposta válida", "respostas válidas")) + ". " +
        (st === "arquivada" ? "Ela já está fora da lista principal: excluir apaga também os resultados e o Histórico desta edição."
                            : "Se a ideia é só tirá-la da lista, prefira “Arquivar”, na barra de ações do topo: arquivar preserva resultados e Histórico.") + "</p>";
    }
    return h + '<p class="cxa-barra">' + btn("excluirSessao", "Excluir sessão…", "perigo") + '</p><div id="excl-res"></div></section>';
  }
  // Corpo do diálogo: tudo o que vem do servidor passa por esc()/fmtInt().
  function htmlConfirmarExclusao(c, x) {
    var n = function (k) { return num(c[k]) || 0; };
    var itens = [qtd(n("submissoes"), "resposta", "respostas") + " (" + qtd(n("submissoesValidas"), "válida", "válidas") + ")"];
    if (n("participantes")) itens.push(qtd(n("participantes"), "cadastro de participante", "cadastros de participante") + " (nome e e-mail cifrados)");
    if (n("rascunhos")) itens.push(qtd(n("rascunhos"), "rascunho", "rascunhos") + " de quem ainda não tinha concluído");
    if (n("envios")) {
      var fila = n("enviosNaFila");
      itens.push(qtd(n("envios"), "envio de certificado", "envios de certificado") +
        (fila ? ", " + fmtInt(fila) + (fila === 1 ? " ainda na fila, que não sairá" : " ainda na fila, que não sairão") : ""));
    }
    if (n("mails")) itens.push(qtd(n("mails"), "e-mail gerado", "e-mails gerados") + " (certificados e envios de teste)");
    if (n("apresentacoes")) {
      var at = n("apresentacoesAtivas");
      itens.push(qtd(n("apresentacoes"), "link de projeção", "links de projeção") +
        (at ? ", " + (at === 1 ? "1 ativo: o telão aberto por ele para" : fmtInt(at) + " ativos: os telões abertos por eles param") + " de atualizar" : ""));
    }
    if (c.agregado) itens.push("os agregados do painel e do telão");
    if (x.slug) itens.push("o link " + SITE.replace(/^https?:\/\//, "") + "/caixa/?s=" + x.slug + ", que fica livre para outra sessão");
    var avisos = [];
    // Tentativas que a extensão de e-mail abandonou não bloqueiam a exclusão:
    // somem com o resto, mas a pessoa pode ou não ter recebido o e-mail.
    var abandonados = num(x.mailsAbandonados) || 0;
    if (abandonados > 0) avisos.push(qtd(abandonados, "tentativa de e-mail que a extensão abandonou", "tentativas de e-mail que a extensão abandonou") + " (entrega incerta): " +
      (abandonados === 1 ? "será apagado." : "serão apagados."));
    if (x.padrao) avisos.push("Esta é a sessão padrão: o endereço /caixa/ sem ?s= passa a mostrar “indisponível” até você escolher outra.");
    if (n("papeis")) avisos.push(qtd(n("papeis"), "acesso de palestrante ou suporte cita", "acessos de palestrante ou suporte citam") +
      " esta sessão: ela sai da lista dessas pessoas (o acesso em si não é desativado).");
    if (!x.demo && n("submissoesValidas") > 0) avisos.push("Sessão real com respostas válidas: os resultados somem também do Histórico e das comparações entre edições.");
    return "<p><b>" + (x.continuar ? "Ainda falta apagar:" : "Será apagado:") + '</b></p><ul class="cxa-dlg-lista">' +
      itens.map(function (t) { return "<li>" + esc(t) + "</li>"; }).join("") + "</ul>" +
      avisos.map(function (t) { return '<p class="cxa-dlg-aviso">' + esc(t) + "</p>"; }).join("") +
      "<p>Fica na auditoria: quem excluiu, quando, o motivo e estas contagens — sem nomes nem e-mails.</p>" +
      "<p>Os números são de agora; o que existir na confirmação também é apagado.</p>" +
      '<p id="dlg-excl-prog" class="cxa-dlg-progresso" role="status"></p>';
  }
  // Recusas que o servidor dá antes de apagar qualquer coisa (bloqueio, slug,
  // motivo, papel). Qualquer outra falha (rede, prazo, erro interno) pode ter
  // chegado depois de o servidor apagar parte, sem dizer quanto.
  var EXCLUIR_RECUSA_ANTES = { "failed-precondition": 1, "invalid-argument": 1, "permission-denied": 1, "unauthenticated": 1 };
  // Chama a execução e, enquanto o servidor responder haMais, chama de novo
  // (até EXCLUIR_MAX_CHAMADAS por confirmação), com o progresso no próprio
  // diálogo. `acum` vem de ACOES.excluirSessao e vive enquanto o diálogo
  // estiver aberto: confirmar de novo depois de uma parada continua somando,
  // em vez de o resumo final contar só a última confirmação.
  //   acum = { soma, partes, interrompida, retomada }
  //   interrompida: alguma chamada falhou sem informar o que apagou (o total
  //     é "pelo menos"); retomada: a sessão já estava "excluindo" ao abrir o
  //     diálogo, e o que as tentativas anteriores apagaram não entra na soma.
  // → { concluida, contagens somadas, padraoLimpo, papeisAjustados, partes, interrompida, retomada } ou { sumiu: true }.
  function executarExclusao(dados, acum) {
    var soma = acum.soma, vezes = 0;   // vezes: desta confirmação (teto e progresso)
    function progresso(t) { var p = $("dlg-excl-prog"); if (p) p.textContent = t; }
    function resultado(extra) {
      var r = { contagens: soma, partes: acum.partes, interrompida: acum.interrompida, retomada: acum.retomada };
      Object.keys(extra).forEach(function (k) { r[k] = extra[k]; });
      return r;
    }
    function passo() {
      vezes++;
      var ate = resumoExclusao(soma);
      progresso(vezes === 1
        ? (acum.partes ? "Retomando de onde parou" + (ate ? " (até agora: " + ate + ")" : "") + "." : "Excluindo…") +
          " Cada parte pode levar até 2 minutos; não feche esta página."
        : "Parte " + (vezes - 1) + " concluída" + (ate ? " (até agora: " + ate + ")" : "") + ". Continuando, parte " + vezes + "…");
      return admin("sessoes.excluir", dados, { timeoutMs: 120000 }).then(function (x) {
        x = x || {};
        acum.partes++;
        somarContagens(soma, x.contagens);
        if (x.concluida === true) {
          // papeisAjustados vem só da última parte; a soma de contagens.papeis
          // inclui os acessos ajustados nas partes anteriores.
          var papeis = num(soma.papeis) != null ? soma.papeis : num(x.papeisAjustados) || 0;
          return resultado({ concluida: true, padraoLimpo: x.padraoLimpo === true, papeisAjustados: papeis });
        }
        if (x.haMais === true && vezes < EXCLUIR_MAX_CHAMADAS) return passo();
        return resultado({ concluida: false });
      }, function (e) {
        e = erroExcluir(e);
        if (e.sumiu) return { sumiu: true };
        if (!EXCLUIR_RECUSA_ANTES[e.codigo]) acum.interrompida = true;
        // Nenhuma parte respondeu ainda neste diálogo: o erro vai como veio.
        if (!acum.partes) throw e;
        // Parte já foi apagada: o diálogo continua aberto e confirmar de novo
        // retoma (a sessão está "excluindo" e o servidor segue de onde parou).
        throw { codigo: e.codigo, detalhes: null,
                mensagem: "A exclusão parou no meio (" + (e.mensagem || ERROS[e.codigo] || "erro sem descrição") + "). " +
                          "Parte dos dados já foi apagada; confirme de novo para continuar de onde parou." };
      });
    }
    return passo();
  }
  // Contagens para o resumo, com a ressalva de quando a tela não viu tudo o
  // que foi apagado. `vazio`: o texto quando não há nada a listar.
  function contagensDaExclusao(y, vazio) {
    var r = resumoExclusao(y.contagens);
    if (!y.interrompida) return r || vazio;
    return r ? "pelo menos " + r + " — a parte interrompida não informou o que apagou"
             : "sem contagem completa — a parte interrompida não informou o que apagou";
  }
  function sessaoSumiu(id) {
    ST.sessoes = null; ST.sessaoAtual = null;
    if (ST.ultimaSessao === id) ST.ultimaSessao = "";
    anunciar("Esta sessão já não existe.", "erro");
    irPara("sessoes", "", true);
  }
  function depoisDeExcluir(s, y, titulo, slug) {
    if (y.sumiu) { sessaoSumiu(s.id); return; }
    if (!y.concluida) {
      // Limite de partes desta confirmação: a sessão segue "excluindo" e a
      // página dela mostra o caminho para continuar.
      var ate = contagensDaExclusao(y, "");
      EXC.parcial = { sessao: s.id, msg: (y.retomada ? "Nesta retomada, a exclusão avançou em " : "A exclusão avançou em ") +
        qtd(y.partes, "parte", "partes") + (ate ? " (" + ate + ")" : "") + ", mas ainda não terminou." };
      ST.sessoes = null;
      anunciar("A exclusão ainda não terminou: continue pela página da sessão.");
      rotear();
      return;
    }
    ST.sessoes = null; ST.sessaoAtual = null;
    if (ST.ultimaSessao === s.id) ST.ultimaSessao = "";
    if (ST.config && ST.config.sessaoPadrao === s.id) ST.config.sessaoPadrao = null;
    var resumo = contagensDaExclusao(y, "nada além da própria sessão");
    // Retomada pela página: ela não conhece as partes de antes da parada, então
    // os números são só desta confirmação.
    ST.avisoSessoes = "Sessão “" + titulo + "” excluída" +
      (y.retomada ? ". Nesta retomada: " + resumo + "; o que as tentativas anteriores apagaram não entra nesta conta."
                  : ": " + resumo + ".") +
      (slug ? " O link ?s=" + slug + " ficou livre." : "") +
      (y.papeisAjustados ? " " + qtd(y.papeisAjustados, "acesso da equipe deixou", "acessos da equipe deixaram") + " de citar a sessão." : "") +
      // Não há tela de configurações: a padrão se escolhe na página de cada sessão.
      (y.padraoLimpo ? " /caixa/ ficou sem sessão padrão; escolha outra na página da sessão, em “Definir como sessão padrão”." : "");
    anunciar("Sessão “" + titulo + "” excluída.");
    // replaceState: o Voltar do navegador não reabre a página da sessão apagada.
    irPara("sessoes", "", true);
  }
  ACOES.excluirSessao = function (el) {
    var s = ST.sessaoAtual; if (!s) return;
    var g = ST.geracao, tentou = false, titulo = s.titulo || s.id, slug = s.slug || "";
    if ($("excl-res")) $("excl-res").innerHTML = "";
    ocupado(el, true, "Contando…");
    // Conta na hora: a confirmação mostra o que existe agora, não o da página.
    admin("sessoes.excluir", { sessaoId: s.id, simular: true }, { timeoutMs: 60000 }).then(function (r) {
      ocupado(el, false);
      if (!vivo(g)) return null;
      r = r || {};
      var ses = r.sessao || {}, c = r.contagens || {};
      var continuar = r.emExclusao === true;
      titulo = ses.titulo || titulo;
      slug = ses.slug || slug;
      el.focus();   // o diálogo devolve o foco a quem o abriu (o botão perde o foco enquanto conta)
      // Em exclusão já começada o servidor não confere os bloqueios de novo.
      if (r.podeExcluir === false && !continuar) {
        var bl = (Array.isArray(r.bloqueios) ? r.bloqueios : []).map(function (b) {
          return (b && (b.mensagem || MSG_EXCLUIR[b.motivo])) || "";
        }).filter(Boolean);
        return dialogo({
          titulo: "Ainda não dá para excluir “" + titulo + "”",
          texto: bl.length ? bl : ["O servidor não liberou a exclusão agora. Recarregue a página e tente de novo."],
          rotuloOk: "Entendi", soAviso: true
        }).then(function () { return null; });
      }
      var exige = r.exigeAceitePerda === true;
      // Texto a digitar: o slug (ou o id, se a sessão não tiver slug). O servidor
      // compara de novo, sem diferenciar maiúsculas.
      var confirmar = String(r.confirmarSlug || slug || s.id);
      // E-mails parados na extensão há mais de 30 min: o servidor pode mandar
      // o número solto ou dentro de contagens; ausente vale 0.
      var abandonados = num(r.mailsAbandonados) != null ? r.mailsAbandonados : num(c.mailsAbandonados) || 0;
      // Acumulado deste diálogo: confirmar de novo depois de uma parada soma
      // ao que as partes anteriores já apagaram (ver executarExclusao).
      var acum = { soma: {}, partes: 0, interrompida: false, retomada: continuar };
      return dialogo({
        titulo: (continuar ? "Continuar a exclusão da sessão “" : "Excluir a sessão “") + titulo + "”?",
        texto: [continuar
          ? "A exclusão desta sessão começou e não terminou: parte dos dados já pode ter sido apagada. Continuar apaga o que falta, e não há como desfazer."
          : "Isto apaga de vez a sessão e tudo o que pertence a ela. Não há como desfazer nem recuperar pelo painel."],
        html: htmlConfirmarExclusao(c, { slug: slug, padrao: ses.padrao === true, demo: (ses.demo != null ? ses.demo : s.demo) === true, continuar: continuar,
                                         mailsAbandonados: abandonados }),
        campos: (exige ? [{ nome: "aceite", tipo: "checkbox", rotulo: "Entendo que os resultados desta sessão real serão apagados e não podem ser recuperados" }] : []).concat([MOTIVO]),
        validar: function (v) { return exige && !v.aceite ? "Marque que entende que os resultados desta sessão real serão apagados." : ""; },
        digitar: confirmar, travarOk: true,
        ajudaDigitar: slug ? "É o final do link da sessão (?s=" + slug + ")." : "Esta sessão não tem link próprio: digite o identificador interno dela.",
        rotuloOk: "Excluir sessão definitivamente", perigo: true,
        executar: function (v) {
          tentou = true;
          var dados = { sessaoId: s.id, confirmacao: true, motivo: v.motivo, confirmarSlug: confirmar };
          if (exige && v.aceite === true) dados.aceitarPerdaRespostas = true;
          return executarExclusao(dados, acum);
        }
      });
    }).then(function (r) {
      if (!r) {
        // Cancelou depois de tentar: a sessão pode ter ficado "excluindo" no
        // servidor, então a página é relida para não oferecer ações recusadas.
        if (tentou) { ST.sessoes = null; if (vivo(g)) rotear(); }
        return;
      }
      depoisDeExcluir(s, r.resposta || {}, titulo, slug);
    }).catch(function (e) {
      ocupado(el, false);
      e = erroExcluir(e);
      if (e.sumiu) { sessaoSumiu(s.id); return; }
      if (!vivo(g)) return;
      var box = $("excl-res");
      if (box) box.innerHTML = '<p class="cxa-alerta cxa-alerta--erro" role="alert">' + esc(textoErro(e)) + "</p>";
      else anunciar(textoErro(e), "erro");
    });
  };

  /* ---------------------------------------------------------------------
     Aba Painel — mesma VISAO do telão, em tabelas densas
     --------------------------------------------------------------------- */
  function pararPolling() { clearTimeout(ST.painel.timer); ST.painel.timer = null; }

  RENDER.painel = function (vista, id, g) {
    vista.innerHTML = cabecalho("Painel", "Visão de operação: os mesmos agregados do telão, em tabelas. Nenhum nome ou e-mail de quem respondeu aparece; em escola com uma só resposta, os números da escola são os dessa pessoa.") +
      '<div class="cxa-barra" id="pn-barra">' + htmlCarregando("Carregando sessões…") + "</div>" +
      '<p id="pn-estado" class="cxa-ao-vivo"></p><div id="pn-corpo"></div>';
    ST.painel.visao = null; ST.painel.assinatura = ""; ST.painel.falhas = 0; ST.painel.abertos = {}; ST.painel.ritmoAnomalo = false;
    comSessao("painel", id, g, "pn-barra", function (s) {
      if (!s) { $("pn-corpo").innerHTML = htmlVazio("Nenhuma sessão disponível para o seu acesso."); return; }
      $("pn-barra").innerHTML = htmlSeletorSessao("painel", s.id) +
        '<div class="cxa-grupo" role="group" aria-labelledby="pn-modo-rot"><span id="pn-modo-rot" class="cxa-grupo-rot">Modo</span>' +
          '<button type="button" class="cxa-bt cxa-bt--alt" data-acao="modo" data-modo="anonimo" id="pn-anon" aria-pressed="false">Anônimo</button>' +
          '<button type="button" class="cxa-bt cxa-bt--alt" data-acao="modo" data-modo="nominal" id="pn-nom" aria-pressed="false">Nominal</button></div>' +
        btn("atualizarPainel", "Atualizar agora") +
        '<label class="cxa-check"><input type="checkbox" id="pn-auto" data-muda="autoPainel"' + (ST.painel.auto ? " checked" : "") + "> Atualizar a cada 5 s</label>" +
        (eAdmin() ? btn("exportar", "Exportar CSV agregado", "sec", { sessao: s.id }) + btnRelatorio(s) : "") +
        '<a class="cxa-bt cxa-bt--sec" href="' + esc(BASE + "apresentacao/?sessao=" + encodeURIComponent(s.id)) + '" target="_blank" rel="noopener">Abrir telão ↗</a>';
      $("pn-corpo").innerHTML = htmlCarregando("Calculando a visão agregada…");
      buscarVisao(g, s.id);
    });
  };
  function buscarVisao(g, id) {
    clearTimeout(ST.painel.timer);
    return chamarPainel({ sessaoId: id }).then(function (v) {
      if (!vivo(g)) return;
      var estavaFalhando = ST.painel.falhas > 0 && ST.painel.visao;
      ST.painel.falhas = 0; ST.painel.ultimaOk = new Date();
      var ass = JSON.stringify(v);
      if (ass !== ST.painel.assinatura) { ST.painel.assinatura = ass; ST.painel.visao = v; desenharVisaoPreservando(); }
      // O alerta de ritmo é anunciado uma vez, quando aparece (o texto fica no Pulso).
      var rt = ritmoDoPulso(v && v.pulso), anom = !!(rt && rt.anomalo);
      if (anom && !ST.painel.ritmoAnomalo) anunciar("Alerta de ritmo: " + fmtInt(rt.ultimoMinuto) + " conclusões no último minuto, acima do limite de " + fmtInt(rt.limite) + ". Veja o Pulso.", "erro");
      ST.painel.ritmoAnomalo = anom;
      estadoPainel();
      if (estavaFalhando) anunciar("Atualização do painel restabelecida.");
      agendarPainel(g, id);
    }).catch(function (e) {
      if (!vivo(g)) return;
      ST.painel.falhas++;
      var fatal = /permission-denied|unauthenticated|not-found|invalid-argument/.test(e.codigo);
      if (!ST.painel.visao) $("pn-corpo").innerHTML = htmlErro(e, "atualizarPainel");
      else if (ST.painel.falhas === 1) anunciar("Atualização do painel interrompida; mostrando o último dado válido.", "erro");
      estadoPainel(e, fatal);
      if (!fatal) agendarPainel(g, id);
    });
  }
  function atrasoPainel() { var f = ST.painel.falhas; return f ? [5, 10, 20, 30][Math.min(f - 1, 3)] * 1000 : 5000; }
  function agendarPainel(g, id) {
    clearTimeout(ST.painel.timer);
    if (!ST.painel.auto) return;
    ST.painel.timer = setTimeout(function () {
      if (!vivo(g)) return;
      if (document.hidden) { agendarPainel(g, id); return; } // aba em segundo plano não consome a callable
      buscarVisao(g, id);
    }, atrasoPainel());
  }
  function estadoPainel(e, fatal) {
    var el = $("pn-estado"); if (!el) return;
    var ult = ST.painel.ultimaOk ? fmtHora(ST.painel.ultimaOk) : "—";
    if (!e) {
      el.className = "cxa-ao-vivo cxa-ao-vivo--ok";
      el.innerHTML = '<span class="cxa-ponto" aria-hidden="true"></span>' + (ST.painel.auto ? "Ao vivo · " : "Atualização automática desligada · ") +
        "última atualização às " + esc(ult);
    } else {
      el.className = "cxa-ao-vivo cxa-ao-vivo--erro";
      el.innerHTML = '<span class="cxa-ponto" aria-hidden="true"></span>' +
        (fatal ? esc(textoErro(e)) : "Atualização temporariamente interrompida · último dado válido às " + esc(ult) +
          (ST.painel.auto ? " · nova tentativa em " + Math.round(atrasoPainel() / 1000) + " s" : ""));
    }
  }
  ACOES.atualizarPainel = function () {
    var r = lerRota(); if (r.aba !== "painel" || !r.id) { rotear(); return; }
    ST.painel.falhas = 0;
    if (!ST.painel.visao && $("pn-corpo")) $("pn-corpo").innerHTML = htmlCarregando("Calculando a visão agregada…");
    buscarVisao(ST.geracao, r.id);
  };
  MUDA.autoPainel = function (el) {
    ST.painel.auto = el.checked;
    var r = lerRota();
    if (ST.painel.auto && r.id) buscarVisao(ST.geracao, r.id); else { pararPolling(); estadoPainel(); }
  };
  MUDA.ordemEscolas = function (el) { ST.painel.ordem = el.value; desenharVisaoPreservando(); };
  MUDA.benchEscola = function (el) { ST.painel.benchEscola = el.value; desenharVisaoPreservando(); };

  /* Redesenho a cada mudança da visão sem perder foco, rolagem e <details> abertos. */
  function desenharVisaoPreservando() {
    var corpo = $("pn-corpo"), v = ST.painel.visao; if (!corpo || !v) return;
    var ativo = document.activeElement, focoId = ativo && corpo.contains(ativo) ? ativo.id : "";
    var y = window.scrollY;
    corpo.innerHTML = htmlVisao(v);
    Object.keys(ST.painel.abertos).forEach(function (k) { var d = $(k); if (d) d.open = ST.painel.abertos[k]; });
    if (focoId && $(focoId)) $(focoId).focus({ preventScroll: true });
    window.scrollTo(0, y);
    var modo = v.sessao && v.sessao.modo === "nominal" ? "nominal" : "anonimo";
    if ($("pn-anon")) $("pn-anon").setAttribute("aria-pressed", String(modo === "anonimo"));
    if ($("pn-nom")) $("pn-nom").setAttribute("aria-pressed", String(modo === "nominal"));
  }

  ACOES.modo = function (el) {
    var v = ST.painel.visao, alvo = el.getAttribute("data-modo"), r = lerRota();
    if (!v || !r.id) return;
    var atual = v.sessao && v.sessao.modo === "nominal" ? "nominal" : "anonimo";
    if (alvo === atual) return;
    var s = sessaoDaLista(r.id);
    if (alvo === "nominal" && s && s.privacidade && s.privacidade.nominalPermitido === false) {
      anunciar("Esta sessão não permite modo nominal (configuração de privacidade).", "erro");
      return;
    }
    function trocar() { return admin("painel.modo", { sessaoId: r.id, modo: alvo, confirmacao: true }); }
    var p = alvo === "nominal" ? dialogo({
      titulo: "Mostrar os nomes reais das escolas?",
      texto: ["O painel e o telão desta sessão passam a exibir os nomes oficiais das escolas, para todos que estiverem vendo, inclusive na projeção.",
              "Nenhum nome ou e-mail de participante aparece em nenhum modo. Atenção: em escolas com poucas respostas, os números da escola podem refletir as percepções de uma única pessoa e, com o nome da escola na tela, quem conhece o grupo pode reconhecer quem respondeu."],
      rotuloOk: "Mudar para nominal", perigo: true, executar: trocar
    }) : trocar().then(function (x) { return x || true; }).catch(function (e) { anunciar(textoErro(e), "erro"); return null; });
    p.then(function (ok) {
      if (!ok) return;
      anunciar(alvo === "nominal" ? "Modo nominal ativado." : "Modo anônimo ativado.");
      ST.painel.falhas = 0;
      buscarVisao(ST.geracao, r.id);
    });
  };

  // "elegivel" é o valor de contrato da VISAO para escola com ao menos uma resposta.
  var STATUS_ESCOLA = { sem_respostas: ["Sem respostas", "apagado"], elegivel: ["Com respostas", "ok"] };
  function htmlVisao(v) {
    var nomes = {}; (v.niveis || []).forEach(function (n) { nomes[n.nivel] = n.nome; });
    var rot = {}; (v.escolas || []).forEach(function (e) { rot[e.chave] = e.rotulo; });
    var p = v.pulso || {}, ses = v.sessao || {};
    var h = "";

    /* Pulso */
    // o servidor manda o rótulo em minúscula (o histórico o usa no meio da frase)
    var rotResp = String(p.rotuloRespostas || "Respostas válidas");
    rotResp = rotResp.charAt(0).toUpperCase() + rotResp.slice(1);
    h += '<section class="cxa-sec" aria-labelledby="pn-h-pulso"><h2 id="pn-h-pulso">Pulso</h2><div class="cxa-kpis">' +
      kpi(rotResp, p.respostas == null ? "—" : fmtInt(p.respostas), "") +
      kpi("Escolas com respostas", fmtInt(p.escolasComRespostas), "de " + fmtInt(p.escolasConfiguradas) + " configuradas") +
      kpi("Maturidade média (1–4)", p.media == null ? "—" : fmtMedia(p.media, v.escala),
          p.media == null ? p.mensagem || "Aguardando participantes" : "Nível " + p.nivel + (nomes[p.nivel] ? " · " + nomes[p.nivel] : ""));
    if (p.meta && p.meta.valor) {
      var pr = num(p.meta.progresso), pct = pr == null ? null : pr * 100; // fração de respostas/meta (pode passar de 1)
      h += kpi("Meta de público", fmtInt(p.meta.valor), pct == null ? "" : fmtPct(Math.round(pct)) + " atingido");
    }
    if (p.emAndamento != null) h += kpi("Em andamento (rascunhos)", fmtInt(p.emAndamento), "só admin vê; não entra em nenhuma métrica");
    var ritmo = ritmoDoPulso(p);
    if (ritmo) h += kpi("Conclusões no último minuto", fmtInt(ritmo.ultimoMinuto), "alerta acima de " + fmtInt(ritmo.limite) + " · só admin vê");
    h += "</div>";
    if (ritmo && ritmo.anomalo) h += htmlAlertaRitmo(ritmo, ses);
    h += '<p class="cxa-nota">As estatísticas da Caixa somam todas as escolas com respostas. Não há número mínimo por escola: em escolas com poucas respostas, os números podem refletir as percepções de uma única pessoa.</p>';
    // Regra da média e do nível em sessão com régua própria (VISAO.escala);
    // na pont-v1 e com servidor sem escala, nada muda nesta seção.
    var regua = escalaNova(v.escala);
    if (regua) {
      h += '<p class="cxa-nota">' + esc((comPesos(regua) ? "Média com pesos (" + (typeof regua.pesosTexto === "string" && regua.pesosTexto ? regua.pesosTexto : "indicados em cada dimensão") + ") · nível" : "Nível") +
        " pelos cortes " + cortesTexto(regua) + " aplicados à média não arredondada.") + "</p>";
    }
    h += '<p class="cxa-meta">Sessão ' + esc(ses.titulo || "") + " · " + esc(fmtDia(ses.data)) + " · " + esc(rotuloStatus(ses.status)) +
      " · modo " + (ses.modo === "nominal" ? "nominal" : "anônimo") + " · revisão " + esc(v.revisao != null ? v.revisao : "—") +
      " · agregado calculado em " + esc(fmtDataHora(v.atualizadoEm)) + "</p></section>";

    h += htmlBenchmark(v, rot);
    h += htmlEscolas(v, nomes);
    h += htmlDimensoes(v, rot);
    h += htmlRoi(v, rot);
    h += htmlRecomendacoes(v, rot);
    h += htmlNotas(v);
    return h;
  }
  /* Ritmo anômalo (pulso.ritmo = { ultimoMinuto, limite, anomalo }): o
     servidor só manda ao admin e nunca na projeção (painel.js). Tolerante a
     servidor anterior, sem o campo: não mostra nada. */
  function ritmoDoPulso(p) {
    var r = p && p.ritmo;
    if (!r || typeof r !== "object" || num(r.ultimoMinuto) == null || num(r.limite) == null) return null;
    return { ultimoMinuto: r.ultimoMinuto, limite: r.limite, anomalo: r.anomalo === true };
  }
  function htmlAlertaRitmo(r, ses) {
    var sid = ses && ses.id;
    return '<div class="cxa-alerta cxa-alerta--erro" id="pn-ritmo"><p><b>Alerta de ritmo:</b> ' + fmtInt(r.ultimoMinuto) +
      (r.ultimoMinuto === 1 ? " conclusão" : " conclusões") + " no último minuto, acima do limite de " + fmtInt(r.limite) +
      ". Pode ser um lote falso (robô, QR code que circulou fora da sala) ou um pico legítimo da dinâmica: confira antes de agir.</p>" +
      // A visão do painel não traz a configuração do certificado (é a mesma
      // do telão), então o aviso não cita o atraso da sessão.
      (eAdmin() && sid ? "<p>Para segurar os certificados enquanto confere, pause os envios na " + linkEnvios(ses) +
          ": a invalidação só cancela os que ainda não saíram, e eles saem poucos minutos depois de cada conclusão.</p>" +
        '<p>Se for lote falso, use “Invalidar respostas por período” na <a class="cxa-lk" href="#/sessoes/' + encodeURIComponent(sid) +
        '">página da sessão</a>, simulando antes. Este alerta não aparece no telão.</p>' : "<p>Este alerta não aparece no telão.</p>") + "</div>";
  }
  function kpi(rotulo, valorTxt, nota) {
    return '<div class="cxa-kpi"><span class="cxa-kpi-rot">' + esc(rotulo) + '</span><b class="cxa-kpi-val">' + esc(valorTxt) + "</b>" +
      (nota ? '<span class="cxa-kpi-nota">' + esc(nota) + "</span>" : "") + "</div>";
  }
  function htmlBenchmark(v, rot) {
    var b = v.benchmark || {}, series = (b.series || []).slice(), por = b.porEscola || {};
    var chaves = Object.keys(por);
    var sel = ST.painel.benchEscola && por[ST.painel.benchEscola] ? ST.painel.benchEscola : "";
    if (sel) series.push({ id: "escola", rotulo: (rot[sel] || sel) + " — percepções", percentuais: por[sel].percentuais, contagens: por[sel].contagens, n: por[sel].n });
    var h = '<section class="cxa-sec" aria-labelledby="pn-h-bench"><h2 id="pn-h-bench">Benchmark Brasil × EUA × Caixa</h2>' +
      '<div class="cxa-barra">' + campo({ id: "pn-bench-escola", rotulo: "Comparar também com a escola", tipo: "select", muda: "benchEscola", valor: sel,
        opcoes: [["", "— nenhuma —"]].concat(chaves.map(function (k) { return [k, rot[k] || k]; })),
        ajuda: chaves.length ? "Só escolas com respostas; cada série usa o próprio denominador." : "Nenhuma escola com respostas ainda." }) + "</div>";
    if (!series.length) return h + htmlVazio("Sem séries de benchmark nesta visão.") + "</section>";
    h += '<div class="cxa-tabela"><table class="cxa-tab cxa-tab--num"><caption class="vh">Distribuição percentual por nível em cada série</caption><thead><tr><th scope="col">Nível</th>' +
      series.map(function (s) {
        return '<th scope="col">' + esc(s.rotulo || s.id) + (s.n != null ? '<br><small>n = ' + esc(fmtInt(s.n)) + "</small>" : "") +
          (s.modeloOrigem ? "<br><small>Origem: " + esc(s.modeloOrigem) + "</small>" : "") + "</th>";
      }).join("") + "</tr></thead><tbody>";
    var nomes = {}; (v.niveis || []).forEach(function (n) { nomes[n.nivel] = n.nome; });
    for (var i = 0; i < 4; i++) {
      h += '<tr><th scope="row">N' + (i + 1) + (nomes[i + 1] ? " · " + esc(nomes[i + 1]) : "") + "</th>" + series.map(function (s) {
        var pc = s.percentuais ? s.percentuais[i] : null, ct = s.contagens ? s.contagens[i] : null;
        return "<td>" + (pc == null ? '<span aria-hidden="true">—</span><span class="vh">indisponível</span>' :
          esc(fmtPct(pc)) + (ct != null ? ' <small>(' + esc(fmtInt(ct)) + ")</small>" : "")) + "</td>";
      }).join("") + "</tr>";
    }
    var ag = b.agrupado || {};
    [["baixo", "Níveis 1 + 2"], ["alto", "Níveis 3 + 4"]].forEach(function (g) {
      h += '<tr class="cxa-tr-soma"><th scope="row">' + g[1] + "</th>" + series.map(function (s) {
        var x = s.id === "escola" ? (s.percentuais ? (g[0] === "baixo" ? s.percentuais[0] + s.percentuais[1] : s.percentuais[2] + s.percentuais[3]) : null)
                                  : (ag[g[0]] ? ag[g[0]][s.id] : null);
        return "<td>" + (x == null ? "—" : esc(fmtPct(x))) + "</td>";
      }).join("") + "</tr>";
    });
    h += "</tbody></table></div>";
    var notas = listaTextos([b.notaModelo].concat(b.notas || [], series.filter(function (s) { return s.nota; }).map(function (s) { return (s.rotulo || s.id) + ": " + s.nota; })))
      .filter(function (n, i, a) { return a.indexOf(n) === i; });
    if (notas.length) h += '<ul class="cxa-notas">' + notas.map(function (n) { return "<li>" + esc(n) + "</li>"; }).join("") + "</ul>";
    return h + '<p class="cxa-nota">Diferenças são em pontos percentuais e contextuais: não indicam causa nem significância estatística.</p></section>';
  }
  function htmlEscolas(v, nomes) {
    var l = (v.escolas || []).slice(), o = ST.painel.ordem;
    function chaveOrd(e, campoNum) { return e.status === "elegivel" && num(e[campoNum]) != null ? e[campoNum] : -1; }
    if (o === "maturidade") l.sort(function (a, b) { return chaveOrd(b, "media") - chaveOrd(a, "media"); });
    if (o === "volume") l.sort(function (a, b) { return chaveOrd(b, "n") - chaveOrd(a, "n"); });
    var h = '<section class="cxa-sec" aria-labelledby="pn-h-esc"><h2 id="pn-h-esc">Maturidade por escola</h2><div class="cxa-barra">' +
      campo({ id: "pn-ordem", rotulo: "Ordenar por", tipo: "select", muda: "ordemEscolas", valor: o,
              opcoes: [["padrao", "Ordem da visão (código/alfabética)"], ["maturidade", "Maturidade média"], ["volume", "Número de respostas"]] }) + "</div>";
    if (!l.length) return h + htmlVazio("Nenhuma escola configurada nesta sessão.") + "</section>";
    h += '<div class="cxa-tabela cxa-tabela--alta"><table class="cxa-tab cxa-tab--num"><caption class="vh">Maturidade por escola</caption><thead><tr>' +
      '<th scope="col">Escola</th><th scope="col">Situação</th><th scope="col">n</th><th scope="col">Média</th><th scope="col">Nível</th>' +
      '<th scope="col">N1</th><th scope="col">N2</th><th scope="col">N3</th><th scope="col">N4</th><th scope="col">Distribuição</th>' +
      '<th scope="col">Mais fortes</th><th scope="col">Mais frágeis</th></tr></thead><tbody>';
    l.forEach(function (e) {
      var st = STATUS_ESCOLA[e.status] || [e.status || "?", "neutro"];
      var ok = e.status === "elegivel", d = ok && e.distribuicao ? e.distribuicao : null;
      var pc = d && d.percentuais ? d.percentuais : null;
      h += '<tr><th scope="row">' + esc(e.rotulo || e.chave) + "</th><td>" + chip(st[0], st[1]) +
        (ok && e.amostraLimitada ? " " + chip("amostra limitada", "aviso") : "") + "</td>" +
        "<td>" + (ok ? esc(fmtInt(e.n)) : "—") + "</td><td>" + (ok ? esc(fmtMedia(e.media, v.escala)) : "—") + "</td>" +
        "<td>" + (ok && e.nivel ? "N" + esc(e.nivel) : "—") + "</td>" +
        [0, 1, 2, 3].map(function (i) { return "<td>" + (pc ? esc(fmtPct(pc[i])) : "—") + "</td>"; }).join("") +
        "<td>" + (pc ? miniBarra(pc) : "—") + "</td>" +
        "<td>" + (ok && e.destaques ? esc((e.destaques.fortes || []).join(", ")) : "—") + "</td>" +
        "<td>" + (ok && e.destaques ? esc((e.destaques.frageis || []).join(", ")) : "—") + "</td></tr>";
    });
    var lim = v.sessao && num(v.sessao.amostraLimitadaAbaixoDe);
    h += "</tbody></table></div>" + legendaNiveis(nomes, originaisNiveis(v)) +
      '<p class="cxa-nota">“Amostra limitada”: escola com ' + (lim != null ? "menos de " + esc(fmtInt(lim)) + " respostas" : "poucas respostas") +
      "; leia com cautela, os números podem refletir as percepções de uma única pessoa.</p>";
    return h + "</section>";
  }
  function miniBarra(pc) {
    return '<span class="cxa-mini" aria-hidden="true">' + pc.map(function (x, i) {
      return x > 0 ? '<i class="cxa-n' + (i + 1) + '" style="width:' + Math.max(0, Math.min(100, Number(x) || 0)) + '%"></i>' : "";
    }).join("") + "</span>";
  }
  function originaisNiveis(v) {
    var o = {}; (v.niveis || []).forEach(function (n) { if (n && n.original) o[n.nivel] = n.original; });
    return o;
  }
  function legendaNiveis(nomes, originais) {
    originais = originais || {};
    return '<ul class="cxa-legenda" aria-label="Legenda dos níveis">' + [1, 2, 3, 4].map(function (n) {
      return '<li><span class="cxa-sw cxa-n' + n + '" aria-hidden="true"></span>N' + n + (nomes[n] ? " · " + esc(nomes[n]) : "") +
        (originais[n] ? ' <small lang="en">(' + esc(originais[n]) + ")</small>" : "") + "</li>";
    }).join("") + "</ul>";
  }
  // escala: a VISAO.escala da sessão da célula (cor e arredondamento)
  function celulaDim(m, forte, fragil, escala) {
    if (num(m) == null) return '<td class="cxa-cel-sup"><span aria-hidden="true">—</span><span class="vh">sem dado</span></td>';
    var n = nivelDaMedia(m, escala);
    return '<td class="cxa-cel"><span class="cxa-sw cxa-n' + n + '" aria-hidden="true"></span>' + esc(fmtMedia(m, escala)) +
      '<span class="vh"> (nível ' + n + ")</span>" +
      (forte ? '<span class="cxa-marca" aria-hidden="true">▲</span><span class="vh">, entre as mais fortes</span>' : "") +
      (fragil ? '<span class="cxa-marca" aria-hidden="true">▼</span><span class="vh">, entre as mais frágeis</span>' : "") + "</td>";
  }
  function htmlDimensoes(v, rot) {
    var d = v.dimensoes || {}, cols = d.colunas || [];
    var h = '<section class="cxa-sec" aria-labelledby="pn-h-dim"><h2 id="pn-h-dim">Dez dimensões (Q01–Q10)</h2>';
    if (!cols.length) return h + htmlVazio("Sem dimensões nesta visão.") + "</section>";
    h += '<div class="cxa-tabela cxa-tabela--alta"><table class="cxa-tab cxa-tab--num cxa-tab--mapa"><caption class="vh">Média por dimensão; células sem dado não têm valor nem cor</caption><thead><tr><th scope="col">Grupo</th>' +
      cols.map(function (c) {
        // em sessão com pesos, o peso da dimensão na média geral (peso 1 não leva rótulo)
        var peso = rotuloPeso(c, v.escala);
        return '<th scope="col"><abbr title="' + esc(c.titulo) + '">' + esc(c.codigo) + "</abbr>" + (peso ? " <small>" + esc(peso) + "</small>" : "") + "</th>";
      }).join("") + "</tr></thead><tbody>";
    function linha(rotulo, medias, dest) {
      var f = (dest && dest.fortes) || [], fr = (dest && dest.frageis) || [];
      return '<tr><th scope="row">' + esc(rotulo) + "</th>" + cols.map(function (c) {
        return celulaDim(medias ? medias[c.codigo] : null, f.indexOf(c.codigo) >= 0, fr.indexOf(c.codigo) >= 0, v.escala);
      }).join("") + "</tr>";
    }
    h += linha("Caixa (ponderada)", d.caixa, d.destaquesCaixa);
    (v.escolas || []).forEach(function (e) { h += linha(e.rotulo || e.chave, e.status === "elegivel" ? e.dimensoes : null, e.destaques); });
    var nomes = {}; (v.niveis || []).forEach(function (n) { nomes[n.nivel] = n.nome; });
    h += "</tbody></table></div>" + legendaNiveis(nomes, originaisNiveis(v)) +
      '<p class="cxa-nota">▲ duas dimensões mais fortes · ▼ três mais frágeis (empate pelo código). Diferenças pequenas não são evidência robusta.</p>';
    var en = escalaNova(v.escala);
    if (en) {
      h += '<p class="cxa-nota">' + esc("Cor pelo nível da média da dimensão (cortes " + cortesTexto(en) + ")." +
        (comPesos(en) ? " O peso ao lado do código vale para a média geral, não para a cor." : "")) + "</p>";
    }
    return h + "</section>";
  }
  function htmlFaixa(f, m) {
    var t = textoFaixa(f, m && m.unidade);
    if (!t) return "—";
    var h = esc(t), pct = textoRoiPct(f);
    if (pct) h += "<small>ROI " + esc(pct) + "</small>";
    if (f.rotuloCalculadora) h += "<small>Na calculadora: " + esc(f.rotuloCalculadora) + "</small>";
    if (f.periodo) h += "<small>Período: " + esc(f.periodo) + "</small>";
    if (listaTextos(f.premissas).length && !mesmasPremissas(f.premissas, m && m.premissas)) {
      h += "<small>Premissas: " + esc(listaTextos(f.premissas).join(" ")) + "</small>";
    }
    return h;
  }
  function htmlRoi(v, rot) {
    var r = v.roi || {}, m = r.modelo || {}, numr = !!m.numerico;
    var h = '<section class="cxa-sec" aria-labelledby="pn-h-roi"><h2 id="pn-h-roi">Potencial de geração de valor</h2>' +
      '<p class="cxa-meta">Modelo: ' + esc(m.rotulo || m.id || "—") + (m.id && m.rotulo ? " <code>" + esc(m.id) + "</code>" : "") +
      " · " + esc(rotuloStatusRoi(m.status)) + (m.fonte ? " · fonte: " + esc(m.fonte) : "") + "</p>";
    if (numr) {
      h += (m.unidade || m.modeloOrigem ? '<dl class="cxa-kv">' +
        (m.unidade ? "<dt>Unidade</dt><dd>" + esc(m.unidade) + "</dd>" : "") +
        (m.modeloOrigem ? "<dt>Níveis de origem</dt><dd>" + esc(m.modeloOrigem) + "</dd>" : "") + "</dl>" : "");
    } else {
      h += '<p class="cxa-alerta cxa-alerta--aviso">' + esc(m.aviso || "Potencial qualitativo — estimativa financeira ainda não publicada") + "</p>";
    }
    var est = r.estagios || [];
    if (est.length) {
      h += '<div class="cxa-tabela"><table class="cxa-tab"><caption class="vh">Estágios de potencial de valor</caption><thead><tr><th scope="col">Nível</th><th scope="col">Potencial de valor</th>' +
        '<th scope="col">Evidências para mensurar</th>' + (numr ? '<th scope="col">Faixa de referência</th>' : "") + '<th scope="col">Escolas neste nível</th></tr></thead><tbody>' +
        est.map(function (e) {
          return '<tr><th scope="row">N' + esc(e.nivel) + (e.nome ? " · " + esc(e.nome) : "") + "</th><td>" + esc(e.potencial || "—") + "</td><td>" + esc(e.evidencias || "—") + "</td>" +
            (numr ? "<td>" + htmlFaixa(e.faixa, m) + "</td>" : "") +
            "<td>" + esc((e.escolas || []).map(function (k) { return rot[k] || k; }).join(", ") || "—") + "</td></tr>";
        }).join("") + "</tbody></table></div>";
    }
    // Caixa e escolas na mesma tabela, uma linha por grupo: faixas lado a
    // lado, nunca somadas nem ponderadas entre grupos.
    var por = r.porEscola || {}, ks = Object.keys(por), linhas = [];
    if (r.caixa) linhas.push(["Caixa (geral)", r.caixa]);
    ks.forEach(function (k) { linhas.push([rot[k] || k, por[k]]); });
    if (linhas.length) {
      h += '<h3 class="cxa-h3">Caixa e escolas com respostas</h3><div class="cxa-tabela"><table class="cxa-tab"><caption class="vh">Potencial de valor da Caixa e de cada escola com respostas</caption><thead><tr>' +
        '<th scope="col">Grupo</th><th scope="col">Nível</th><th scope="col">Valor atual</th><th scope="col">Próximo passo</th>' +
        '<th scope="col">Dimensões a evoluir</th><th scope="col">Práticas</th>' +
        (numr ? '<th scope="col">Faixa atual</th><th scope="col">Faixa do próximo nível</th>' : "") + "</tr></thead><tbody>" +
        linhas.map(function (l) {
          var x = l[1] || {}, pr = x.proximo;
          var prTxt = pr == null ? "—" : typeof pr === "string" ? pr : "N" + pr.nivel + (pr.potencial ? " · " + pr.potencial : "");
          return '<tr><th scope="row">' + esc(l[0]) + "</th><td>" + (x.nivel ? "N" + esc(x.nivel) : "—") + "</td><td>" + esc(x.valorAtual || "—") + "</td><td>" + esc(prTxt) + "</td>" +
            "<td>" + esc((x.dimensoesAEvoluir || []).join(", ") || "—") + "</td><td>" + esc((x.praticas || []).join(", ") || "—") + "</td>" +
            (numr ? "<td>" + htmlFaixa(x.faixaAtual, m) + "</td><td>" + htmlFaixa(x.faixaProxima, m) + "</td>" : "") + "</tr>";
        }).join("") + "</tbody></table></div>";
    } else h += htmlVazio("Nenhuma escola com respostas para a leitura de potencial de valor.");
    var premissas = listaTextos(m.premissas), refs = Array.isArray(m.referencias) ? m.referencias : [];
    if (numr && premissas.length) {
      h += '<h3 class="cxa-h3">Premissas do modelo</h3><ul class="cxa-notas">' + premissas.map(function (p) { return "<li>" + esc(p) + "</li>"; }).join("") + "</ul>";
    }
    if (numr && refs.length) {
      h += '<details class="cxa-det" id="pn-det-refs"' + (ST.painel.abertos["pn-det-refs"] ? " open" : "") + "><summary>Referências de valor (" + refs.length +
        "; contexto, não são resultado da Caixa)</summary>" + htmlReferencias(refs, "Referências de valor do modelo de ROI") + "</details>";
    }
    return h + '<p class="cxa-nota">Hipótese de evolução da capacidade de capturar e demonstrar valor: maturidade não é causa matemática de ROI. Não some nem pondere ROI entre escolas.</p></section>';
  }
  // escala: a VISAO.escala da sessão das recomendações (arredondamento das médias)
  function htmlRec(rec, idDet, titulo, aberto, escala) {
    var h = '<details class="cxa-det" id="' + idDet + '"' + (aberto ? " open" : "") + "><summary>" + esc(titulo) +
      (rec ? " · nível " + esc(rec.nivel) + " · média " + esc(fmtMedia(rec.media, escala)) + " · n = " + esc(fmtInt(rec.n)) : " · sem respostas") + "</summary>";
    if (!rec) return h + htmlVazio("Sem recomendações: grupo sem respostas.") + "</details>";
    var pr = rec.prioridades || [];
    if (!pr.length) h += htmlVazio("Nenhuma prioridade calculada.");
    else {
      h += '<div class="cxa-tabela"><table class="cxa-tab"><caption class="vh">Prioridades — ' + esc(titulo) + "</caption><thead><tr>" +
        '<th scope="col">Dimensão</th><th scope="col">Média</th><th scope="col">Nível → alvo</th><th scope="col">Práticas</th>' +
        '<th scope="col">Ação inicial</th><th scope="col">Indicador</th><th scope="col">Horizonte</th></tr></thead><tbody>' +
        pr.map(function (p) {
          // salvaguardas da prioridade além da geral (a de IA vem com a Q09,
          // PRD §9), como no cartão do telão
          var extras = (Array.isArray(p.salvaguardas) ? p.salvaguardas : []).filter(function (t, i, l) {
            return t && t !== rec.salvaguarda && l.indexOf(t) === i;
          });
          return '<tr><th scope="row">' + esc(p.dimensao) + (p.titulo ? " · " + esc(p.titulo) : "") +
            (p.consolidacao ? " " + chip("consolidação", "info") : "") + (p.porQueAgora ? "<small>" + esc(p.porQueAgora) + "</small>" : "") + "</th>" +
            "<td>" + esc(fmtMedia(p.media, escala)) + "</td><td>N" + esc(p.nivelDimensao) + " → N" + esc(p.alvo) + "</td>" +
            '<td><ul class="cxa-praticas">' + (p.praticas || []).map(function (x) {
              return "<li><b>" + esc(x.id) + "</b> " + esc(x.texto || "") + "</li>";
            }).join("") + "</ul>" +
            (extras.length ? '<p class="cxa-nota" role="note"><b>Atenção:</b> ' + esc(extras.join(" ")) + "</p>" : "") +
            "</td><td>" + esc(p.acao || "—") + "</td><td>" + esc(p.indicador || "—") + "</td>" +
            "<td>" + (p.horizonteDias ? esc(p.horizonteDias) + " dias" : "—") + "</td></tr>";
        }).join("") + "</tbody></table></div>";
    }
    if (rec.salvaguarda) h += '<p class="cxa-nota">' + esc(rec.salvaguarda) + "</p>";
    return h + "</details>";
  }
  function htmlRecomendacoes(v, rot) {
    var r = v.recomendacoes || {}, por = r.porEscola || {};
    // Limite "abaixo do nível 4" da régua da sessão (3,5 na pont-v1 e com
    // servidor sem VISAO.escala).
    var en = escalaNova(v.escala);
    var corteRec = en ? corteTexto(num(en.corteRecomendacao) != null ? en.corteRecomendacao : en.cortes[2]) : "3,5";
    var h = '<section class="cxa-sec" aria-labelledby="pn-h-rec"><h2 id="pn-h-rec">Próximos passos</h2>' +
      '<p class="cxa-nota">Algoritmo determinístico (sem IA): até três dimensões prioritárias abaixo de ' + esc(corteRec) + ', com práticas do nível seguinte. São hipóteses a validar com a escola.</p>' +
      htmlRec(r.caixa, "pn-det-rec-caixa", "Caixa (médias gerais)", ST.painel.abertos["pn-det-rec-caixa"] !== false, v.escala);
    (v.escolas || []).forEach(function (e) {
      if (e.status !== "elegivel") return;
      h += htmlRec(por[e.chave] || null, "pn-det-rec-" + String(e.chave).replace(/[^A-Za-z0-9_-]/g, "_"), e.rotulo || e.chave, false, v.escala);
    });
    var cat = v.catalogo || [];
    if (cat.length) {
      // salvaguarda da prática (PRD §9: C19–C24 usam IA; outras pedem cuidado
      // em contexto regulado): só texto vindo da VISAO; sem o campo, nada
      var salva = function (c) { return c && typeof c.salvaguarda === "string" ? c.salvaguarda.trim() : ""; };
      var nSalva = cat.filter(salva).length;
      h += '<details class="cxa-det" id="pn-det-catalogo"' + (ST.painel.abertos["pn-det-catalogo"] ? " open" : "") + "><summary>Catálogo de práticas (" + cat.length +
        (nSalva ? " · " + nSalva + " com salvaguarda" : "") + ")</summary>" +
        '<div class="cxa-tabela cxa-tabela--alta"><table class="cxa-tab"><caption class="vh">Catálogo de práticas</caption><thead><tr><th scope="col">ID</th><th scope="col">Categoria</th>' +
        '<th scope="col">Dimensão</th><th scope="col">Nível-alvo</th><th scope="col">Prática</th></tr></thead><tbody>' +
        cat.map(function (c) {
          var sg = salva(c);
          return '<tr><th scope="row">' + esc(c.id) + "</th><td>" + esc(c.categoria) + "</td><td>" + esc(c.dimensao) + "</td><td>N" + esc(c.nivelAlvo) + "</td><td>" + esc(c.texto) +
            (sg ? '<p class="cxa-salva"><b>Salvaguarda:</b> ' + esc(sg) + "</p>" : "") + "</td></tr>";
        }).join("") + "</tbody></table></div></details>";
    }
    return h + "</section>";
  }
  function htmlNotas(v) {
    var n = v.notas || {}, vs = v.versoes || {}, bm = vs.benchmarks || {};
    var h = '<section class="cxa-sec" aria-labelledby="pn-h-notas"><h2 id="pn-h-notas">Notas metodológicas e versões</h2>';
    var met = n.metodologia || [];
    if (met.length) h += '<ul class="cxa-notas">' + met.map(function (x) { return "<li>" + esc(x) + "</li>"; }).join("") + "</ul>";
    if (n.interpretacao) h += '<p class="cxa-nota">' + esc(n.interpretacao) + "</p>";
    var mm = v.modeloMaturidade || {};
    if (mm.fonte) h += '<p class="cxa-meta">Níveis: ' + esc(mm.fonte) + ".</p>";
    h += '<p class="cxa-meta">Questionário <code>' + esc(vs.questionario || "—") + "</code> · pontuação <code>" + esc(vs.pontuacao || "—") +
      "</code> · práticas <code>" + esc(vs.praticas || "—") + "</code> · recomendação <code>" + esc(vs.recomendacao || "—") +
      "</code> · benchmark BR <code>" + esc(bm.br || "—") + "</code> · EUA <code>" + esc(bm.eua || "—") + "</code> · ROI <code>" + esc(vs.roi || "—") + "</code></p>";
    return h + "</section>";
  }

  /* ---------------------------------------------------------------------
     Aba Envios
     --------------------------------------------------------------------- */
  var STATUS_ENVIO = {
    scheduled: ["Agendado", "neutro"], processing: ["Processando", "info"], generated: ["PDF gerado", "info"],
    sending: ["Enviando", "info"], accepted: ["Aceito pelo provedor", "ok"], delivered: ["Entregue", "ok"],
    retry_wait: ["Aguardando nova tentativa", "aviso"], failed: ["Falhou", "erro"], bounced: ["Devolvido (bounce)", "erro"],
    cancelled: ["Cancelado", "apagado"], unknown_delivery: ["Entrega incerta", "erro"]
  };
  var ORDEM_ENVIO = ["scheduled", "processing", "generated", "sending", "retry_wait", "accepted", "delivered",
                     "unknown_delivery", "failed", "bounced", "cancelled"];
  var CANCELAVEIS = ["scheduled", "processing", "generated", "retry_wait"];
  var REENVIAVEIS = ["failed", "bounced", "unknown_delivery", "accepted"];
  function chipEnvio(s) { var x = STATUS_ENVIO[s] || [s || "?", "neutro"]; return chip(x[0], x[1]); }

  RENDER.envios = function (vista, id, g) {
    var adm = eAdmin();
    vista.innerHTML = cabecalho("Envios", "Acompanhamento do e-mail de agradecimento com o certificado. A lista mostra só o mínimo: primeiro nome e e-mail mascarado.") +
      '<div class="cxa-barra" id="ev-barra">' + htmlCarregando("Carregando sessões…") + "</div>" +
      (adm ? '<section class="cxa-sec" aria-labelledby="h-pausa"><h2 id="h-pausa">Pausa geral (todas as sessões)</h2><div id="ev-pausa">' + htmlCarregando() + "</div></section>" : "") +
      '<section class="cxa-sec" aria-labelledby="h-ev-resumo"><h2 id="h-ev-resumo">Resumo por situação</h2><div id="ev-resumo"></div></section>' +
      '<section class="cxa-sec" aria-labelledby="h-ev-lista"><h2 id="h-ev-lista">Envios da sessão</h2><div id="ev-lista"></div></section>' +
      '<div id="ev-extra"></div>';
    ST.envios.dados = null;
    ST.suporte = { email: "", r: null };
    if (adm) carregarPausa(g);
    comSessao("envios", id, g, "ev-barra", function (s) {
      if (!s) { $("ev-resumo").innerHTML = htmlVazio("Nenhuma sessão disponível para o seu acesso."); return; }
      $("ev-barra").innerHTML = htmlSeletorSessao("envios", s.id) + btn("recarregarEnvios", "Atualizar");
      $("ev-extra").innerHTML = (adm ? secaoEnvioTeste(s) : "") + secaoSuporte();
      carregarEnvios(g, s.id);
    });
  };
  function carregarPausa(g) {
    carregarConfig().then(function (cfg) {
      if (!vivo(g) || !$("ev-pausa")) return;
      var p = !!(cfg && cfg.pausaEnvios);
      $("ev-pausa").innerHTML = (p
        ? '<p class="cxa-alerta cxa-alerta--erro"><b>Envios pausados.</b> O worker não pega envios novos; os que já estavam em voo continuam sendo conferidos. Nada se perde.' +
          (cfg.atualizadoEm ? " Desde " + esc(fmtDataHora(cfg.atualizadoEm)) + "." : "") + "</p>" + btn("pausa", "Retomar envios", "pri", { pausar: "0" })
        : '<p class="cxa-alerta cxa-alerta--ok">Envios em operação normal.</p>' + btn("pausa", "Pausar todos os envios", "perigo", { pausar: "1" }));
    }).catch(function (e) { if (vivo(g) && $("ev-pausa")) $("ev-pausa").innerHTML = htmlErro(e, "recarregar"); });
  }
  ACOES.pausa = function (el) {
    var pausar = el.getAttribute("data-pausar") === "1";
    dialogo({
      titulo: pausar ? "Pausar todos os envios?" : "Retomar os envios?",
      texto: pausar ? ["Vale para todas as sessões. O worker para de pegar envios novos; os que já estão em voo continuam sendo conferidos. A fila fica guardada e volta a andar quando você retomar."]
                    : ["Os envios que venceram durante a pausa voltam a sair nas próximas rodadas do worker, que roda a cada minuto."],
      campos: [{ nome: "motivo", rotulo: "Motivo (vai para a auditoria)", tipo: "textarea", obrig: pausar, min: pausar ? MOTIVO_MIN : 0 }],
      rotuloOk: pausar ? "Pausar envios" : "Retomar envios", perigo: pausar,
      executar: function (v) { return admin("envios.pausa", { pausar: pausar, motivo: v.motivo || null }); }
    }).then(function (r) {
      if (!r) return;
      anunciar(pausar ? "Envios pausados." : "Envios retomados.");
      carregarPausa(ST.geracao);
    });
  };
  ACOES.recarregarEnvios = function () { var r = lerRota(); if (r.id) carregarEnvios(ST.geracao, r.id); };
  function carregarEnvios(g, id) {
    $("ev-resumo").innerHTML = htmlCarregando("Carregando envios…");
    $("ev-lista").innerHTML = "";
    admin("envios.resumo", { sessaoId: id }).then(function (r) {
      if (!vivo(g)) return;
      ST.envios.dados = {
        contagens: (r && (r.contagem || r.contagens || r.porStatus)) || {},
        itens: lista(r, ["lista", "envios", "itens"]),
        pausa: !!(r && r.pausaEnvios),
        total: r && r.total
      };
      desenharEnvios();
    }).catch(function (e) { if (vivo(g)) $("ev-resumo").innerHTML = htmlErro(e, "recarregarEnvios"); });
  }
  MUDA.filtroEnvios = function (el) { ST.envios.filtro = el.value; desenharListaEnvios(); };
  function desenharEnvios() {
    var d = ST.envios.dados, c = d.contagens, total = 0;
    var linhas = ORDEM_ENVIO.concat(Object.keys(c).filter(function (k) { return ORDEM_ENVIO.indexOf(k) < 0; }));
    linhas.forEach(function (k) { total += Number(c[k]) || 0; });
    var decidir = (Number(c.unknown_delivery) || 0) + (Number(c.failed) || 0) + (Number(c.bounced) || 0);
    var h = (d.pausa && !eAdmin() ? '<p class="cxa-alerta cxa-alerta--erro"><b>Envios pausados pelo administrador.</b> A fila está guardada e volta a andar quando a pausa for retirada.</p>' : "") +
      (decidir ? '<p class="cxa-alerta cxa-alerta--erro">' + decidir + " envio(s) precisam de decisão (falha, devolução ou entrega incerta).</p>" : "") +
      '<div class="cxa-tabela cxa-tabela--estreita"><table class="cxa-tab cxa-tab--num"><caption class="vh">Quantidade de envios por situação</caption><thead><tr><th scope="col">Situação</th><th scope="col">Quantidade</th></tr></thead><tbody>' +
      linhas.map(function (k) {
        return '<tr><th scope="row">' + chipEnvio(k) + "</th><td>" + esc(fmtInt(Number(c[k]) || 0)) + "</td></tr>";
      }).join("") + '<tr class="cxa-tr-soma"><th scope="row">Total</th><td>' + esc(fmtInt(total)) + "</td></tr></tbody></table></div>" +
      '<p class="cxa-nota">Com SMTP pela extensão de e-mail, o fim normal é “Aceito pelo provedor”: não há confirmação de entrega na caixa de entrada.' +
      (num(d.total) > d.itens.length ? " A lista abaixo mostra os " + d.itens.length + " mais recentes de " + esc(fmtInt(d.total)) + "." : "") + "</p>";
    $("ev-resumo").innerHTML = h;
    desenharListaEnvios();
  }
  function desenharListaEnvios() {
    var d = ST.envios.dados; if (!d || !$("ev-lista")) return;
    var f = ST.envios.filtro;
    var presentes = ORDEM_ENVIO.filter(function (k) { return d.itens.some(function (i) { return i.status === k; }); });
    var l = d.itens.filter(function (i) { return !f || i.status === f; });
    var h = '<div class="cxa-barra">' + campo({ id: "ev-filtro", rotulo: "Situação", tipo: "select", muda: "filtroEnvios", valor: f,
      opcoes: [["", "Todas (" + d.itens.length + ")"]].concat(presentes.map(function (k) { return [k, (STATUS_ENVIO[k] || [k])[0]]; })) }) + "</div>";
    if (!d.itens.length) { $("ev-lista").innerHTML = htmlVazio("Nenhum envio nesta sessão ainda."); return; }
    if (!l.length) { $("ev-lista").innerHTML = h + htmlVazio("Nenhum envio nesta situação."); return; }
    h += '<div class="cxa-tabela cxa-tabela--alta"><table class="cxa-tab"><caption class="vh">Envios da sessão (dados mínimos)</caption><thead><tr>' +
      '<th scope="col">Código</th><th scope="col">Situação</th><th scope="col">Tentativa</th><th scope="col">Vence/venceu em</th>' +
      '<th scope="col">Primeiro nome</th><th scope="col">E-mail</th><th scope="col"><span class="vh">Ações</span></th></tr></thead><tbody>';
    l.forEach(function (i) {
      var eid = i.id || i.submissaoId || "";
      h += '<tr><td><code>' + esc(i.codigo || "—") + "</code></td><td>" + chipEnvio(i.status) + (i.reenvioManual ? " " + chip("reenvio manual", "info") : "") + "</td>" +
        "<td>" + esc(fmtInt(i.tentativa)) + "</td><td>" + esc(fmtDataHora(i.venceEm)) + "</td>" +
        "<td>" + esc(i.primeiroNome || "—") + "</td><td>" + esc(i.emailMascarado || "—") + '</td><td class="cxa-atalhos">' +
        (CANCELAVEIS.indexOf(i.status) >= 0 ? btn("cancelarEnvio", "Cancelar", "perigo", { id: eid, codigo: i.codigo || "" }) : "") +
        (REENVIAVEIS.indexOf(i.status) >= 0 ? btn("reenviar", "Reenviar", "sec", { id: eid, status: i.status, codigo: i.codigo || "" }) : "") +
        "</td></tr>";
    });
    $("ev-lista").innerHTML = h + "</tbody></table></div>";
  }
  function depoisDeAcaoEnvio() {
    var r = lerRota();
    if (r.id) carregarEnvios(ST.geracao, r.id);
    if (ST.suporte.email && $("sp-email")) buscarSuporte(ST.suporte.email);
  }
  ACOES.cancelarEnvio = function (el) {
    var r = lerRota(), eid = el.getAttribute("data-id"); if (!r.id || !eid) return;
    dialogo({
      titulo: "Cancelar o envio " + (el.getAttribute("data-codigo") || "") + "?",
      texto: ["O e-mail com o certificado não será enviado. Só funciona antes de o envio começar.", "Use quando o titular pedir ou por decisão operacional."],
      campos: [MOTIVO], rotuloOk: "Cancelar envio", perigo: true,
      executar: function (v) { return admin("envios.cancelar", { sessaoId: r.id, envioId: eid, motivo: v.motivo }); }
    }).then(function (x) { if (x) { anunciar("Envio cancelado."); depoisDeAcaoEnvio(); } });
  };
  ACOES.reenviar = function (el) {
    var r = lerRota(), eid = el.getAttribute("data-id"), st = el.getAttribute("data-status"); if (!r.id || !eid) return;
    var texto = {
      accepted: "O provedor já aceitou o envio anterior. Reenviar faz a pessoa receber um segundo e-mail, marcado como reenvio manual.",
      unknown_delivery: "Não sabemos se o envio anterior saiu. Antes de reenviar, confira o status do documento na extensão de e-mail: reenviar pode duplicar.",
      failed: "As tentativas automáticas se esgotaram. Confira se o endereço está correto (corrija o contato antes, se preciso).",
      bounced: "O endereço foi recusado pelo servidor de destino. Sem corrigir o e-mail, o reenvio deve falhar de novo."
    }[st] || "Cria uma nova tentativa, distinguível da original.";
    dialogo({
      titulo: "Reenviar o certificado " + (el.getAttribute("data-codigo") || "") + "?",
      texto: [texto, "A nova tentativa fica registrada como reenvio manual, com o motivo na auditoria."],
      campos: [MOTIVO], rotuloOk: "Reenviar", perigo: st === "accepted" || st === "unknown_delivery",
      executar: function (v) {
        return admin("envios.reenviar", { sessaoId: r.id, envioId: eid, motivo: v.motivo, confirmacao: true }).catch(function (e) {
          // Entrega incerta abandonada pelo provedor: o servidor só reenvia
          // com uma segunda confirmação explícita (aceitarPossivelDuplicidade).
          if (e && e.detalhes && e.detalhes.motivo === "incerto") return { incerto: true, mensagem: e.mensagem, motivo: v.motivo };
          throw e;
        });
      }
    }).then(function (x) {
      if (!x) return;
      var inc = x.resposta && x.resposta.incerto ? x.resposta : null;
      if (!inc) { anunciar("Reenvio agendado."); depoisDeAcaoEnvio(); return; }
      return dialogo({
        titulo: "Reenviar mesmo assim o certificado " + (el.getAttribute("data-codigo") || "") + "?",
        texto: [inc.mensagem || "O provedor abandonou a tentativa anterior sem informar o resultado: o e-mail pode ou não ter saído.",
          "Se o e-mail anterior chegou, a pessoa recebe dois. O reenvio fica registrado na auditoria como feito com entrega anterior incerta."],
        campos: [{ nome: "ciente", tipo: "checkbox", rotulo: "Entendo que a pessoa pode receber o certificado em duplicidade." }],
        validar: function (v) { return v.ciente ? "" : "Marque a confirmação para reenviar."; },
        rotuloOk: "Reenviar mesmo assim", perigo: true,
        executar: function () {
          return admin("envios.reenviar", { sessaoId: r.id, envioId: eid, motivo: inc.motivo, confirmacao: true, aceitarPossivelDuplicidade: true });
        }
      }).then(function (y) { if (y) { anunciar("Reenvio agendado."); depoisDeAcaoEnvio(); } });
    });
  };

  /* --- envio de teste --- */
  function secaoEnvioTeste(s) {
    var cert = s.certificado || {};
    return '<section class="cxa-sec" aria-labelledby="h-ev-teste"><h2 id="h-ev-teste">Envio de teste do certificado</h2>' +
      '<p class="cxa-nota">Gera o PDF com o título e a data desta sessão e envia agora para o endereço informado. ' +
      (s.demo ? "Em demonstração, a falta dele não impede abrir a sessão, mas nenhum certificado sai sem ele: os envios que vencerem sem teste válido são cancelados. "
              : "É requisito do checklist de abertura. ") + "Último teste: <b>" +
      esc(cert.testeEnviadoEm ? fmtDataHora(cert.testeEnviadoEm) : "nenhum registrado na lista") + "</b>.</p>" +
      '<form class="cxa-form" data-form="envioTeste" onsubmit="return false" novalidate><div class="cxa-grade">' +
        campo({ id: "et-nome", rotulo: "Nome no certificado", obrig: true, max: 150 }) +
        campo({ id: "et-email", rotulo: "E-mail de destino", tipo: "email", obrig: true, max: 254, modo: "email" }) +
      '</div><div class="cxa-acoes-form"><button type="submit" class="cxa-bt cxa-bt--pri">Enviar teste</button></div></form>' +
      '<div id="et-res"></div></section>';
  }
  FORMS.envioTeste = function (form) {
    var r = lerRota(); if (!r.id) return;
    var nome = valor("et-nome").replace(/\s+/g, " "), email = valor("et-email");
    if (nome.length < 2) return erroNoForm(form, "Informe o nome (ao menos 2 caracteres)."), $("et-nome").focus();
    if (!RE_EMAIL.test(email)) return erroNoForm(form, "E-mail inválido."), $("et-email").focus();
    erroNoForm(form, "");
    dialogo({
      titulo: "Enviar o e-mail de teste agora?",
      texto: ["Um e-mail real, com o certificado em PDF, sai para " + email + ".", "Use um endereço seu ou da equipe."],
      rotuloOk: "Enviar teste",
      executar: function () { return admin("envios.teste", { sessaoId: r.id, nome: nome, email: email }, { timeoutMs: 60000 }); }
    }).then(function (x) {
      if (!x) return;
      var mid = x.resposta && (x.resposta.mailDocId || x.resposta.id) || "";
      var kb = x.resposta && x.resposta.tamanhoKb;
      $("et-res").innerHTML = '<div class="cxa-alerta cxa-alerta--ok"><p>Teste gravado na fila de e-mail' + (mid ? ' (documento <code>' + esc(mid) + "</code>)" : "") +
        (kb != null ? ", PDF de " + esc(fmtInt(kb)) + " KB" : "") + ". O checklist da sessão já considera o teste feito.</p>" +
        (mid ? btn("statusMail", "Conferir status de entrega", "sec", { id: mid }) + '<div id="et-status" aria-live="polite"></div>' : "") + "</div>";
      anunciar("E-mail de teste enviado para a fila.");
    });
  };
  ACOES.statusMail = function (el) {
    var mid = el.getAttribute("data-id"); if (!mid) return;
    ocupado(el, true, "Conferindo…");
    admin("envios.statusMail", { mailDocId: mid }).then(function (r) {
      ocupado(el, false);
      var d = (r && r.delivery) || r || {};
      var st = d.state || null;
      var txt = d.existe === false ? "Documento não encontrado na fila de e-mail (pode já ter sido limpo)." :
        ({ SUCCESS: "Aceito pelo servidor SMTP.", ERROR: "Erro no envio.", PENDING: "Na fila da extensão de e-mail.",
           PROCESSING: "Sendo processado pela extensão.", RETRY: "A extensão vai tentar de novo." }[st] ||
         "Ainda não processado pela extensão de e-mail.");
      var erroTxt = d.erro || d.error, tent = d.tentativas != null ? d.tentativas : d.attempts;
      $("et-status").innerHTML = '<p class="cxa-nota">' + esc(txt) + (erroTxt ? " Detalhe: " + esc(erroTxt) : "") +
        (tent ? " Tentativas: " + esc(tent) + "." : "") + (d.fim ? " Concluído às " + esc(fmtHora(d.fim)) + "." : "") +
        ' <span class="vh">Conferido às ' + esc(fmtHora(new Date())) + "</span></p>";
    }).catch(function (e) { ocupado(el, false); $("et-status").innerHTML = htmlErro(e); });
  };

  /* --- suporte ao titular --- */
  function secaoSuporte() {
    return '<section class="cxa-sec" aria-labelledby="h-sup"><h2 id="h-sup">Suporte ao titular</h2>' +
      '<p class="cxa-nota">Busca pelo e-mail exato, nesta sessão, para atender um pedido. Mostra só o mínimo; respostas nunca aparecem.</p>' +
      '<form class="cxa-form cxa-linha-form" data-form="suporteBuscar" onsubmit="return false" novalidate>' +
        campo({ id: "sp-email", rotulo: "E-mail do titular", tipo: "email", max: 254, modo: "email" }) +
        '<button type="submit" class="cxa-bt cxa-bt--pri">Buscar</button>' + btn("limparSuporte", "Limpar") +
      '</form><div id="sp-res" aria-live="polite"></div></section>';
  }
  ACOES.limparSuporte = function () { ST.suporte = { email: "", r: null }; if ($("sp-email")) $("sp-email").value = ""; if ($("sp-res")) $("sp-res").innerHTML = ""; };
  FORMS.suporteBuscar = function (form) {
    var email = valor("sp-email");
    if (!RE_EMAIL.test(email)) return erroNoForm(form, "E-mail inválido."), $("sp-email").focus();
    erroNoForm(form, "");
    buscarSuporte(email, form.querySelector("button[type=submit]"));
  };
  function buscarSuporte(email, bt) {
    var r = lerRota(); if (!r.id) return;
    ocupado(bt, true, "Buscando…");
    $("sp-res").innerHTML = htmlCarregando("Buscando…");
    admin("suporte.buscar", { sessaoId: r.id, email: email }).then(function (x) {
      ocupado(bt, false);
      ST.suporte = { email: email, r: x };
      desenharSuporte();
    }).catch(function (e) { ocupado(bt, false); $("sp-res").innerHTML = htmlErro(e); });
  }
  function desenharSuporte() {
    var x = ST.suporte.r || {}, adm = eAdmin();
    if (!x.encontrado) { $("sp-res").innerHTML = htmlVazio("Nenhum registro com esse e-mail nesta sessão."); return; }
    var sub = x.submissao || null, env = x.envio || null;
    var eid = (env && (env.id || env.envioId)) || (sub && sub.id) || "";
    var h = '<div class="cxa-cartao"><dl class="cxa-kv">' +
      "<dt>Nome</dt><dd>" + esc(x.nomeMascarado || "—") + "</dd>" +
      "<dt>Submissão</dt><dd>" + (sub ? "<code>" + esc(sub.id) + "</code> · enviada em " + esc(fmtDataHora(sub.enviadoEm)) + " · " +
        (sub.valida === false ? chip("invalidada", "erro") : chip("válida", "ok")) : "nenhuma (só cadastro)") + "</dd>" +
      "<dt>Envio do certificado</dt><dd>" + (env ? chipEnvio(env.status) : "sem envio") + "</dd></dl>" +
      '<div class="cxa-barra">' + btn("corrigirContato", "Corrigir nome ou e-mail");
    if (env && CANCELAVEIS.indexOf(env.status) >= 0) h += btn("cancelarEnvio", "Cancelar envio", "perigo", { id: eid });
    if (env && REENVIAVEIS.indexOf(env.status) >= 0) h += btn("reenviar", "Reenviar", "sec", { id: eid, status: env.status });
    if (adm && sub && sub.valida !== false) h += btn("invalidar", "Invalidar submissão", "perigo", { id: sub.id });
    if (adm) h += btn("excluirTitular", "Excluir dados do titular", "perigo");
    $("sp-res").innerHTML = h + "</div></div>";
  }
  ACOES.corrigirContato = function () {
    var r = lerRota(), email = ST.suporte.email; if (!r.id || !email) return;
    dialogo({
      titulo: "Corrigir nome ou e-mail do titular",
      texto: ["Preencha só o que muda. Trocar o e-mail mantém a regra de uma resposta por e-mail na sessão. Respostas não são alteradas."],
      campos: [{ nome: "novoNome", rotulo: "Nome correto", tipo: "text", max: 150 },
               { nome: "novoEmail", rotulo: "E-mail correto", tipo: "email", max: 254 }, MOTIVO],
      validar: function (v) {
        if (!v.novoNome && !v.novoEmail) return "Informe o nome ou o e-mail corrigido.";
        if (v.novoNome && v.novoNome.replace(/\s+/g, " ").length < 2) return "Nome curto demais.";
        return "";
      },
      rotuloOk: "Salvar correção",
      executar: function (v) {
        return admin("suporte.corrigirContato", { sessaoId: r.id, email: email, novoNome: v.novoNome || null, novoEmail: v.novoEmail || null, motivo: v.motivo });
      }
    }).then(function (x) {
      if (!x) return;
      anunciar("Contato corrigido.");
      var novo = x.valores && x.valores.novoEmail;
      if (novo) { ST.suporte.email = novo; if ($("sp-email")) $("sp-email").value = novo; }
      buscarSuporte(ST.suporte.email);
    });
  };
  ACOES.invalidar = function (el) {
    var r = lerRota(), sid = el.getAttribute("data-id"); if (!r.id || !sid) return;
    dialogo({
      titulo: "Invalidar esta submissão?",
      texto: ["A resposta deixa de contar nos agregados (o painel é recalculado) e o envio pendente, se houver, é cancelado.",
              "Nada é apagado: a submissão fica marcada como inválida, com o motivo. Não há como desfazer pelo painel."],
      campos: [MOTIVO], rotuloOk: "Invalidar", perigo: true,
      executar: function (v) { return admin("submissoes.invalidar", { sessaoId: r.id, submissaoId: sid, motivo: v.motivo }); }
    }).then(function (x) { if (x) { anunciar("Submissão invalidada."); depoisDeAcaoEnvio(); } });
  };
  ACOES.excluirTitular = function () {
    var r = lerRota(), email = ST.suporte.email; if (!r.id || !email) return;
    dialogo({
      titulo: "Excluir os dados pessoais deste titular?",
      texto: ["Apaga nome e e-mail cifrados desta sessão e cancela envio pendente. Não pode ser desfeito.",
              "Marque a opção abaixo para remover também a resposta: ela sai dos agregados e o painel é recalculado."],
      campos: [{ nome: "excluirRespostas", rotulo: "Excluir também a resposta", tipo: "checkbox" }, MOTIVO],
      digitar: "EXCLUIR", rotuloOk: "Excluir definitivamente", perigo: true,
      executar: function (v) {
        return admin("titulares.excluir", { sessaoId: r.id, email: email, motivo: v.motivo, excluirRespostas: !!v.excluirRespostas });
      }
    }).then(function (x) {
      if (!x) return;
      if (x.resposta && x.resposta.encontrado === false) { anunciar("Titular não encontrado nesta sessão: nada foi excluído.", "erro"); return; }
      ST.suporte = { email: "", r: null };
      if ($("sp-email")) $("sp-email").value = "";
      $("sp-res").innerHTML = '<p class="cxa-alerta cxa-alerta--ok">Dados do titular excluídos' +
        (x.resposta && x.resposta.respostasExcluidas ? ", inclusive a resposta" : "; a resposta continua nos agregados, sem nome nem e-mail") + ".</p>";
      anunciar("Dados do titular excluídos.");
      var rr = lerRota(); if (rr.id) carregarEnvios(ST.geracao, rr.id);
    });
  };

  /* ---------------------------------------------------------------------
     Aba Escolas
     --------------------------------------------------------------------- */
  RENDER.escolas = function (vista, id, g) {
    vista.innerHTML = cabecalho("Escolas", "Catálogo de escolas temáticas. O ID nunca muda; corrigir o nome oficial exige motivo e fica no histórico. Escola usada em sessão não é removida: desative. Fictícias saem todas de uma vez com “Retirar escolas fictícias”.") +
      '<div class="cxa-barra">' + btn("novaEscola", "Nova escola", "pri") + btn("recarregar", "Atualizar") + "</div>" +
      '<div id="es-form"></div><div id="es-retirada"></div><div id="es-lista">' + htmlCarregando("Carregando escolas…") + "</div>" +
      '<section class="cxa-sec" aria-labelledby="h-imp"><h2 id="h-imp">Importar CSV</h2>' +
        '<p class="cxa-nota">Uma escola por linha, separador “;” ou “,”. Primeira coluna: nome oficial (linha de cabeçalho opcional). A prévia separa novas, duplicadas (comparação sem acento e sem maiúsculas) e inválidas antes de gravar.</p>' +
        '<form class="cxa-form" data-form="importarPrevia" onsubmit="return false" novalidate><div class="cxa-grade">' +
          '<div class="cxa-campo"><label for="es-arquivo">Arquivo CSV</label><input type="file" id="es-arquivo" accept=".csv,.txt,text/csv,text/plain" data-muda="arquivoCsv"></div>' +
          campo({ id: "es-csv", rotulo: "Ou cole o conteúdo", tipo: "textarea", linhas: 6, largo: true }) +
          campo({ id: "es-ficticia", rotulo: "Importar como escolas fictícias (só para demonstração)", tipo: "checkbox",
                  ajuda: "Fictícias não podem entrar em sessão real: o checklist barra a abertura." }) +
        '</div><div class="cxa-acoes-form"><button type="submit" class="cxa-bt cxa-bt--pri">Pré-visualizar</button></div></form>' +
        '<div id="es-previa"></div></section>';
    ST.escolaEditando = null;
    carregarEscolas(g);
  };
  function carregarEscolas(g) {
    admin("escolas.listar", {}).then(function (r) {
      if (!vivo(g)) return;
      ST.escolasLista = lista(r, ["escolas", "itens"]).slice().sort(compararCatalogo);
      desenharEscolas();
    }).catch(function (e) { if (vivo(g)) $("es-lista").innerHTML = htmlErro(e, "recarregar"); });
  }
  function desenharEscolas() {
    var l = ST.escolasLista;
    if (!l.length) { $("es-lista").innerHTML = htmlVazio("Nenhuma escola cadastrada. Crie uma, importe um CSV ou use “Preparar referências e escolas” na aba Sessões."); return; }
    var nFic = l.filter(function (e) { return e.ficticia === true; }).length;
    var h = (nFic ? '<div class="cxa-alerta cxa-alerta--aviso"><p>' + nFic + (nFic === 1 ? " escola fictícia" : " escolas fictícias") +
        " no catálogo (de teste: não entram em sessão real). A semente não cria mais fictícias; agora elas só entram por importação de CSV marcada como fictícia. O botão tira todas de uma vez; a que estiver em sessão real que chegou a abrir só fica desativada, e a resposta diz qual sessão a segura.</p>" +
        '<p class="cxa-barra">' + btn("retirarFicticias", "Retirar escolas fictícias", "perigo", { n: nFic }) + "</p></div>" : "") +
      '<div class="cxa-tabela cxa-tabela--alta"><table class="cxa-tab"><caption class="vh">Escolas cadastradas</caption><thead><tr>' +
      '<th scope="col">Ordem</th><th scope="col">Nome oficial</th><th scope="col">ID</th><th scope="col">Situação</th>' +
      '<th scope="col">Aliases</th><th scope="col">Correções de nome</th><th scope="col"><span class="vh">Ações</span></th></tr></thead><tbody>';
    l.forEach(function (e) {
      var hist = e.historicoRotulos || [];
      h += "<tr><td>" + esc(e.ordem != null ? e.ordem : "—") + '</td><th scope="row">' + esc(e.nome || "") +
        (e.ficticia ? " " + chip("fictícia", "aviso") : "") + "</th><td><code>" + esc(e.id) + "</code></td>" +
        "<td>" + (e.ativo === false ? chip("Inativa", "apagado") : chip("Ativa", "ok")) + "</td>" +
        "<td>" + esc((e.aliases || []).join(", ") || "—") + "</td><td>" +
        (hist.length ? '<details class="cxa-det cxa-det--min"><summary>' + hist.length + "</summary><ul class=\"cxa-hist\">" + hist.map(function (x) {
          return "<li>" + esc(fmtDataHora(x.em)) + ": “" + esc(x.de) + "” → “" + esc(x.para) + "”" + (x.motivo ? " — " + esc(x.motivo) : "") + "</li>";
        }).join("") + "</ul></details>" : "—") + "</td>" +
        "<td>" + btn("editarEscola", "Editar", "sec", { id: e.id }) + "</td></tr>";
    });
    $("es-lista").innerHTML = h + "</tbody></table></div>";
  }
  function formEscola(e) {
    var nova = !e;
    e = e || { nome: "", aliases: [], ordem: (ST.escolasLista.length + 1), ativo: true };
    ST.escolaEditando = nova ? null : e;
    $("es-form").innerHTML = '<form class="cxa-form cxa-cartao" data-form="escola" onsubmit="return false" novalidate aria-labelledby="h-es-form">' +
      '<h2 id="h-es-form" class="cxa-h3">' + (nova ? "Nova escola" : "Editar escola <code>" + esc(e.id) + "</code>") + "</h2><div class=\"cxa-grade\">" +
      campo({ id: "es-nome", rotulo: "Nome oficial", obrig: true, valor: e.nome, max: 150, largo: true }) +
      campo({ id: "es-aliases", rotulo: "Aliases internos (separados por vírgula)", valor: (e.aliases || []).join(", "), max: 400 }) +
      campo({ id: "es-ordem", rotulo: "Ordem", tipo: "number", min: 0, passo: 1, valor: e.ordem }) +
      campo({ id: "es-ativo", rotulo: "Ativa (aparece para novas sessões)", tipo: "checkbox", valor: e.ativo !== false }) +
      (nova ? "" : campo({ id: "es-motivo", rotulo: "Motivo da correção (obrigatório se o nome mudar)", tipo: "textarea", max: 400, largo: true })) +
      '</div><div class="cxa-acoes-form"><button type="submit" class="cxa-bt cxa-bt--pri">' + (nova ? "Criar escola" : "Salvar") + "</button>" +
      btn("fecharEscola", "Cancelar") + (nova ? "" : btn("removerEscola", "Remover do catálogo", "perigo", { id: e.id })) + "</div>" +
      (nova ? "" : '<p class="cxa-nota">' + (e.ficticia
        ? "Escola fictícia pode ser removida mesmo se usada em sessão de demonstração ou em rascunho; só sessão real já aberta impede (aí desmarque “Ativa”)."
        : "Remover só funciona para escola que nenhuma sessão usa. Com sessão ou respostas, desmarque “Ativa”.") + "</p>") + "</form>";
    $("es-nome").focus();
  }
  ACOES.novaEscola = function () { formEscola(null); };
  ACOES.editarEscola = function (el) {
    var e = ST.escolasLista.filter(function (x) { return x.id === el.getAttribute("data-id"); })[0];
    if (e) formEscola(e);
  };
  ACOES.fecharEscola = function () { ST.escolaEditando = null; $("es-form").innerHTML = ""; };
  ACOES.removerEscola = function (el) {
    var id = el.getAttribute("data-id"), e = ST.escolaEditando; if (!id || !e) return;
    dialogo({
      titulo: "Remover “" + (e.nome || id) + "” do catálogo?",
      texto: [e.ficticia
                ? "Escola fictícia: sai do catálogo mesmo se usada em sessão de demonstração ou em rascunho. Só sessão real já aberta impede; aí o caminho é desativar."
                : "Só é possível se nenhuma sessão usa esta escola; caso contrário o servidor recusa e o caminho é desativar.",
              "A remoção não pode ser desfeita."],
      campos: [MOTIVO], rotuloOk: "Remover escola", perigo: true,
      executar: function (v) { return admin("escolas.salvar", { escola: { id: id }, remover: true, motivo: v.motivo }); }
    }).then(function (x) {
      if (!x) return;
      ST.escolaEditando = null; $("es-form").innerHTML = "";
      anunciar("Escola removida do catálogo.");
      carregarEscolas(ST.geracao);
    });
  };
  ACOES.retirarFicticias = function () {
    var fic = (ST.escolasLista || []).filter(function (e) { return e.ficticia === true; });
    if (!fic.length) return;
    dialogo({
      titulo: "Retirar " + (fic.length === 1 ? "a escola fictícia" : "as " + fic.length + " escolas fictícias") + " do catálogo?",
      texto: [fic.map(function (e) { return e.nome || e.id; }).join(", ") + ".",
              "Elas saem do catálogo e da escolha de escolas das sessões. Sessões de demonstração já abertas ou encerradas guardam os nomes que tinham.",
              "Se alguma estiver em sessão real que chegou a abrir, ela só é desativada.",
              "A remoção não pode ser desfeita. Para ter escolas de teste de novo, importe um CSV marcado como fictício."],
      campos: [MOTIVO], rotuloOk: "Retirar escolas", perigo: true,
      executar: function (v) { return admin("escolas.retirarFicticias", { confirmacao: true, motivo: v.motivo }); }
    }).then(function (x) {
      if (!x) return;
      var r = x.resposta || {};
      var rem = lista(r.removidas, []), des = lista(r.desativadas, []), ina = lista(r.jaInativas, []), ras = lista(r.rascunhos, []);
      // O formulário aberto de uma fictícia pode ser de uma escola que saiu
      // (ou que, salvo com "Ativa" marcado, voltaria a ficar ativa). O de
      // escola real ou nova fica como está.
      if (ST.escolaEditando && ST.escolaEditando.ficticia === true) { ST.escolaEditando = null; $("es-form").innerHTML = ""; }
      var linkSessao = function (y) {
        return '<a class="cxa-lk" href="#/sessoes/' + encodeURIComponent(y.id) + '">' + esc(y.titulo || y.id) + "</a>";
      };
      var partes = [];
      if (rem.length) partes.push(rem.length + (rem.length === 1 ? " removida" : " removidas"));
      if (des.length) partes.push(des.length + (des.length === 1 ? " desativada (usada em sessão real que chegou a abrir)" : " desativadas (usadas em sessão real que chegou a abrir)"));
      if (ina.length) partes.push(ina.length + (ina.length === 1 ? " já estava inativa e continua (usada em sessão real que chegou a abrir)" : " já estavam inativas e continuam (usadas em sessão real que chegou a abrir)"));
      var resumo = partes.length ? "Escolas fictícias: " + partes.join("; ") + "." : "Nenhuma escola fictícia mudou.";
      var presas = des.concat(ina);
      $("es-retirada").innerHTML = '<div class="cxa-alerta cxa-alerta--ok"><p>' + esc(resumo) + "</p>" +
        (presas.length ? "<p>Para tirar estas do catálogo, exclua antes a sessão que as segura (se for de teste):</p><ul>" + presas.map(function (d) {
          return "<li>" + esc(d.nome || d.id) + ": segura por " + lista(d.presaPor, []).map(linkSessao).join(", ") + "</li>";
        }).join("") + "</ul>" : "") +
        (ras.length ? "<p>" + (ras.length === 1 ? "Este rascunho usava" : "Estes rascunhos usavam") +
          " escola removida; revise as escolas antes de abrir: " + ras.map(linkSessao).join(", ") + ".</p>" : "") + "</div>";
      anunciar(resumo);
      carregarEscolas(ST.geracao);
    });
  };
  FORMS.escola = function (form) {
    var e = ST.escolaEditando;
    var nome = valor("es-nome").replace(/\s+/g, " ");
    if (nome.length < 2) return erroNoForm(form, "Informe o nome oficial."), $("es-nome").focus();
    var ordem = numeroDoCampo("es-ordem");
    if (ordem != null && (isNaN(ordem) || ordem < 0)) return erroNoForm(form, "Ordem: número inteiro de 0 para cima."), $("es-ordem").focus();
    var motivo = e ? valor("es-motivo") : "";
    var mudouNome = e && nome !== String(e.nome || "");
    if (mudouNome && motivo.length < MOTIVO_MIN) return erroNoForm(form, "Corrigir o nome oficial exige motivo (ao menos " + MOTIVO_MIN + " caracteres)."), $("es-motivo").focus();
    erroNoForm(form, "");
    var dados = {
      escola: { id: e ? e.id : undefined, nome: nome,
                aliases: valor("es-aliases").split(",").map(function (x) { return x.trim(); }).filter(Boolean),
                ordem: ordem == null ? null : Math.round(ordem), ativo: marcado("es-ativo") },
      motivo: motivo || null
    };
    var bt = form.querySelector("button[type=submit]");
    function salvar() {
      ocupado(bt, true, "Salvando…");
      return admin("escolas.salvar", dados).then(function () {
        anunciar(e ? "Escola atualizada." : "Escola criada.");
        $("es-form").innerHTML = ""; ST.escolaEditando = null;
        carregarEscolas(ST.geracao);
      }).catch(function (err) { ocupado(bt, false); erroNoForm(form, textoErro(err)); });
    }
    if (!mudouNome) { salvar(); return; }
    dialogo({
      titulo: "Corrigir o nome oficial da escola?",
      texto: ["“" + e.nome + "” passa a ser “" + nome + "”. O ID não muda e a troca fica no histórico da escola, com o motivo.",
              "Sessões já abertas mostram o nome novo no modo nominal."],
      rotuloOk: "Corrigir nome"
    }).then(function (ok) { if (ok) salvar(); });
  };
  MUDA.arquivoCsv = function (el) {
    var f = el.files && el.files[0]; if (!f) return;
    if (f.size > 200 * 1024) { anunciar("Arquivo grande demais (máximo 200 KB).", "erro"); el.value = ""; return; }
    var rd = new FileReader();
    rd.onload = function () { $("es-csv").value = String(rd.result || "").replace(/^﻿/, ""); anunciar("Arquivo carregado. Confira e pré-visualize."); };
    rd.onerror = function () { anunciar("Não deu para ler o arquivo.", "erro"); };
    rd.readAsText(f, "utf-8");
  };
  function itensPrevia(l, titulo, tipo) {
    if (!l.length) return "";
    return '<h3 class="cxa-h3">' + esc(titulo) + " (" + l.length + ")</h3><ul class=\"cxa-previa cxa-previa--" + tipo + '">' + l.map(function (x) {
      if (x == null || typeof x !== "object") return "<li>" + esc(x) + "</li>";
      var t = x.nome || x.rotulo || x.conteudo || x.texto || "";
      var extra = [x.linha != null ? "linha " + x.linha : "", x.existente ? "já existe como “" + (x.existente.nome || x.existente) + "”" : "",
                   x.motivo || x.erro || ""].filter(Boolean).join(" · ");
      return "<li>" + esc(t || "(vazio)") + (extra ? " <small>" + esc(extra) + "</small>" : "") + "</li>";
    }).join("") + "</ul>";
  }
  FORMS.importarPrevia = function (form) {
    var csv = $("es-csv").value;
    if (!csv.trim()) return erroNoForm(form, "Escolha um arquivo ou cole o conteúdo."), $("es-csv").focus();
    if (csv.length > 200 * 1024) return erroNoForm(form, "Conteúdo grande demais (máximo 200 KB).");
    erroNoForm(form, "");
    var bt = form.querySelector("button[type=submit]");
    ocupado(bt, true, "Analisando…");
    admin("escolas.importarPrevia", { csv: csv }).then(function (r) {
      ocupado(bt, false);
      var novas = lista(r && r.novas, []), dup = lista(r && r.duplicadas, []), inv = lista(r && r.invalidas, []);
      ST.importCsv = csv;
      $("es-previa").innerHTML = '<div class="cxa-cartao">' +
        (novas.length ? "" : '<p class="cxa-alerta cxa-alerta--aviso">Nada novo para importar.</p>') +
        itensPrevia(novas, "Novas", "nova") + itensPrevia(dup, "Duplicadas (ignoradas)", "dup") + itensPrevia(inv, "Inválidas (ignoradas)", "inv") +
        (novas.length ? '<div class="cxa-acoes-form">' + btn("importarConfirmar", "Importar " + novas.length + " escola(s) nova(s)", "pri", { n: novas.length }) +
          btn("descartarPrevia", "Descartar") + "</div>" : "") + "</div>";
    }).catch(function (e) { ocupado(bt, false); erroNoForm(form, textoErro(e)); });
  };
  ACOES.descartarPrevia = function () { ST.importCsv = ""; $("es-previa").innerHTML = ""; };
  ACOES.importarConfirmar = function (el) {
    var csv = ST.importCsv; if (!csv) return;
    dialogo({
      titulo: "Importar " + el.getAttribute("data-n") + " escola(s)?",
      texto: ["As escolas novas entram ativas no catálogo, com IDs estáveis. Duplicadas e inválidas são ignoradas.",
              marcado("es-ficticia") ? "Elas entram marcadas como FICTÍCIAS: servem só para sessão de demonstração." : ""].filter(Boolean),
      rotuloOk: "Importar",
      executar: function () { return admin("escolas.importarConfirmar", { csv: csv, ficticia: marcado("es-ficticia") }, { timeoutMs: 30000 }); }
    }).then(function (x) {
      if (!x) return;
      ST.importCsv = ""; $("es-previa").innerHTML = ""; $("es-csv").value = ""; if ($("es-arquivo")) $("es-arquivo").value = "";
      var n = x.resposta && Array.isArray(x.resposta.criadas) ? x.resposta.criadas.length : null;
      anunciar(n == null ? "Importação concluída." : n + " escola(s) importada(s).");
      carregarEscolas(ST.geracao);
    });
  };

  /* ---------------------------------------------------------------------
     Aba Referências (benchmarks e ROI)
     --------------------------------------------------------------------- */
  // Aviso para versão de benchmark sem modelo de origem ou levantada com a
  // nomenclatura anterior dos níveis (as sementes atuais usam o modelo atual).
  var AVISO_MODELO_ANTERIOR = "Há versão de benchmark sem modelo de origem ou levantada com a nomenclatura anterior dos níveis. Não há equivalência estatística comprovada entre os modelos; com essas versões, a comparação por nível é só contextual.";
  RENDER.referencias = function (vista, id, g) {
    vista.innerHTML = cabecalho("Referências", "Benchmarks e modelos de ROI são versionados: números nunca são editados, cada mudança de número vira uma versão nova. A sessão congela as versões escolhidas ao abrir.") +
      '<div class="cxa-barra">' + btn("sementes", "Preparar referências e escolas") + btn("recarregar", "Atualizar") + '</div><div id="sementes-res"></div>' +
      '<section class="cxa-sec" aria-labelledby="h-bm"><h2 id="h-bm">Benchmarks</h2><div id="rf-bm">' + htmlCarregando("Carregando benchmarks…") + "</div>" +
        '<details class="cxa-det" id="rf-det-bm"><summary>Nova versão de benchmark</summary>' + formBenchmark() + "</details></section>" +
      '<section class="cxa-sec" aria-labelledby="h-roi"><h2 id="h-roi">Modelos de ROI</h2>' +
        '<p class="cxa-nota">Por padrão o potencial é só qualitativo. Números só aparecem no painel e no telão com um modelo publicado que tenha unidade e valores nos quatro níveis. Só um modelo fica publicado por vez. As faixas são referência do nível, não ROI obtido pela Caixa.</p>' +
        '<div id="rf-roi">' + htmlCarregando("Carregando modelos…") + "</div>" +
        '<details class="cxa-det" id="rf-det-roi"><summary>Nova versão de modelo de ROI</summary>' + formRoi() + "</details></section>";
    carregarReferencias(g);
  };
  function carregarReferencias(g) {
    admin("benchmarks.listar", {}).then(function (r) {
      if (!vivo(g)) return;
      ST.benchmarks = lista(r, ["benchmarks", "itens"]);
      desenharBenchmarks();
    }).catch(function (e) { if (vivo(g)) $("rf-bm").innerHTML = htmlErro(e, "recarregar"); });
    admin("roi.listar", {}).then(function (r) {
      if (!vivo(g)) return;
      ST.roiModelos = lista(r, ["modelos", "roi", "itens"]);
      desenharRoiModelos();
    }).catch(function (e) { if (vivo(g)) $("rf-roi").innerHTML = htmlErro(e, "recarregar"); });
  }
  function desenharBenchmarks() {
    var l = (ST.benchmarks || []).slice().sort(function (a, b) {
      return String(a.grupo).localeCompare(String(b.grupo)) || (b.versao || 0) - (a.versao || 0);
    });
    if (!l.length) { $("rf-bm").innerHTML = htmlVazio("Nenhum benchmark cadastrado. Use “Preparar referências e escolas”."); return; }
    // Documento sem modeloOrigem é anterior ao campo, logo do modelo antigo.
    var anterior = l.some(function (b) { return !b.modeloOrigem || /anterior/i.test(b.modeloOrigem); });
    $("rf-bm").innerHTML = (anterior ? '<p class="cxa-alerta cxa-alerta--aviso">' + esc(AVISO_MODELO_ANTERIOR) + "</p>" : "") +
      '<div class="cxa-tabela"><table class="cxa-tab cxa-tab--num"><caption class="vh">Versões de benchmark</caption><thead><tr>' +
      '<th scope="col">Grupo</th><th scope="col">Versão</th><th scope="col">Rótulo</th><th scope="col">Modelo de origem</th><th scope="col">N1</th><th scope="col">N2</th><th scope="col">N3</th><th scope="col">N4</th>' +
      '<th scope="col">Verificação</th><th scope="col">Publicação</th><th scope="col">Origem · universo · ano</th><th scope="col">Nota</th></tr></thead><tbody>' +
      l.map(function (b) {
        var p = b.percentuais || [];
        return "<tr><td>" + (b.grupo === "br" ? "Brasil" : b.grupo === "eua" ? "EUA" : esc(b.grupo)) + "</td><td>v" + esc(b.versao) + '</td><th scope="row">' + esc(b.rotulo) +
          "<br><small><code>" + esc(b.id) + "</code></small></th><td>" + esc(b.modeloOrigem || "não informado") + "</td>" +
          [0, 1, 2, 3].map(function (i) { return "<td>" + esc(fmtPct(p[i])) + "</td>"; }).join("") +
          "<td>" + (b.verificacao === "verificado" ? chip("verificado", "ok") : chip("não verificado", "aviso")) + "</td>" +
          "<td>" + (b.publicacao === "publicado" ? chip("publicado", "ok") : chip("rascunho", "neutro")) + "</td>" +
          "<td>" + esc([b.origem, b.universo, b.ano].filter(function (x) { return x != null && x !== ""; }).join(" · ") || "—") + "</td>" +
          "<td>" + esc(b.nota || "—") + "</td></tr>";
      }).join("") + "</tbody></table></div>";
  }
  function formBenchmark() {
    return '<form class="cxa-form" data-form="benchmark" onsubmit="return false" novalidate><div class="cxa-grade">' +
      campo({ id: "bm-grupo", rotulo: "Grupo", tipo: "select", opcoes: [["br", "Brasil"], ["eua", "EUA"]], valor: "br" }) +
      campo({ id: "bm-rotulo", rotulo: "Rótulo exibido", obrig: true, max: 120, largo: true }) +
      campo({ id: "bm-modelo", rotulo: "Modelo de origem (opcional)", max: 150, largo: true,
              ajuda: "Nomenclatura ou metodologia de níveis com que a distribuição foi levantada, por exemplo “Modelo atual (níveis de 2026)” ou “Nomenclatura anterior (2025)”. A comparação com o diagnóstico é sempre pelo número do nível." }) +
      [1, 2, 3, 4].map(function (n) {
        return campo({ id: "bm-n" + n, rotulo: "Nível " + n + " (%)", tipo: "number", min: 0, maxv: 100, passo: "any", obrig: true, entrada: "somaBench", modo: "decimal" });
      }).join("") +
      '<p class="cxa-nota cxa-campo--largo" id="bm-soma" aria-live="polite">Soma: —</p>' +
      campo({ id: "bm-origem", rotulo: "Origem", max: 300, largo: true }) +
      campo({ id: "bm-universo", rotulo: "Universo", max: 200 }) +
      campo({ id: "bm-ano", rotulo: "Ano (se conhecido)", tipo: "number", min: 1990, maxv: 2100, passo: 1 }) +
      campo({ id: "bm-verif", rotulo: "Verificação", tipo: "select", opcoes: [["nao_verificado", "Não verificado"], ["verificado", "Verificado"]], valor: "nao_verificado" }) +
      campo({ id: "bm-pub", rotulo: "Publicação", tipo: "select", opcoes: [["rascunho", "Rascunho"], ["publicado", "Publicado"]], valor: "rascunho" }) +
      campo({ id: "bm-nota", rotulo: "Nota metodológica", tipo: "textarea", max: 600, largo: true }) +
      '</div><div class="cxa-acoes-form"><button type="submit" class="cxa-bt cxa-bt--pri">Criar versão</button></div></form>';
  }
  function somaBench() {
    var s = 0, ok = true;
    for (var i = 1; i <= 4; i++) { var n = numeroDoCampo("bm-n" + i); if (n == null || isNaN(n) || n < 0) ok = false; else s += n; }
    return { soma: Math.round(s * 1e6) / 1e6, completo: ok };
  }
  ENTRADA.somaBench = function () {
    var x = somaBench(), el = $("bm-soma"); if (!el) return;
    el.textContent = "Soma: " + x.soma.toLocaleString("pt-BR") + "%" + (x.completo && Math.abs(x.soma - 100) < 1e-6 ? " ✓" : " (precisa ser 100%)");
  };
  FORMS.benchmark = function (form) {
    var x = somaBench();
    if (!valor("bm-rotulo")) return erroNoForm(form, "Informe o rótulo."), $("bm-rotulo").focus();
    if (!x.completo) return erroNoForm(form, "Preencha os quatro percentuais com números de 0 a 100.");
    if (Math.abs(x.soma - 100) > 1e-6) return erroNoForm(form, "Os quatro percentuais precisam somar 100 (soma atual: " + x.soma.toLocaleString("pt-BR") + ").");
    var ano = numeroDoCampo("bm-ano");
    if (ano != null && (isNaN(ano) || ano !== Math.round(ano))) return erroNoForm(form, "Ano inválido."), $("bm-ano").focus();
    erroNoForm(form, "");
    var d = { grupo: valor("bm-grupo"), rotulo: valor("bm-rotulo"), modeloOrigem: valor("bm-modelo") || null,
              percentuais: [1, 2, 3, 4].map(function (i) { return numeroDoCampo("bm-n" + i); }),
              origem: valor("bm-origem"), universo: valor("bm-universo") || null, ano: ano,
              verificacao: valor("bm-verif"), nota: valor("bm-nota"), publicacao: valor("bm-pub") };
    dialogo({
      titulo: "Criar nova versão do benchmark " + (d.grupo === "br" ? "Brasil" : "EUA") + "?",
      texto: ["Versões não são editadas depois: corrigir algo exige outra versão. Sessões já abertas continuam com a versão congelada.",
              "Percentuais: " + d.percentuais.map(function (x) { return fmtNum(x); }).join(" / ") + " · " + (d.publicacao === "publicado" ? "publicada" : "em rascunho") + ".",
              d.modeloOrigem ? "Modelo de origem: " + d.modeloOrigem + "." : "Sem modelo de origem informado."],
      rotuloOk: "Criar versão",
      executar: function () { return admin("benchmarks.criarVersao", d); }
    }).then(function (r) {
      if (!r) return;
      anunciar("Versão de benchmark criada.");
      form.reset(); ENTRADA.somaBench();
      carregarReferencias(ST.geracao);
    });
  };
  /* Modelos de ROI. O servidor mantém no máximo um publicado: é o que as
     sessões em rascunho mostram e o que a abertura congela. */
  var STATUS_ROI = { rascunho: ["Rascunho", "neutro"], validado: ["Validado", "info"], publicado: ["Publicado", "ok"] };
  function rotuloStatusRoi(s) { return (STATUS_ROI[s] || [s || "—"])[0]; }
  function rotuloRoi(m) { return m ? (m.rotulo ? m.rotulo + " (" + m.id + ")" : String(m.id || "?")) : "—"; }
  function quemFez(uid) {
    if (!uid) return "—";
    if (uid === "semente") return "carga inicial";
    return ST.eu && uid === ST.eu.uid ? "você (" + uid + ")" : String(uid);
  }
  function nivelDoModelo(m, k) {
    return ((m && m.niveis) || []).filter(function (y) { return y && Number(y.nivel) === k; })[0] || null;
  }
  // Mesma regra do servidor para haver números: os quatro níveis com unidade
  // e com valor central ou mínimo e máximo.
  function faixasCompletas(m) {
    return [1, 2, 3, 4].every(function (k) {
      var x = nivelDoModelo(m, k);
      return !!(x && String(x.unidade || "").trim() &&
        (num(x.central) != null || (num(x.min) != null && num(x.max) != null && x.min <= x.max)));
    });
  }
  /* A unidade da calculadora é a razão benefício ÷ custo, que se lê melhor em
     reais: "R$ 0,80 a R$ 1,20 por R$ 1 investido". Outras unidades saem como
     número seguido da unidade. */
  function porRealInvestido(un) { return /R\$\s*por\s*R\$\s*1\b/i.test(String(un || "")); }
  function textoFaixa(f, unidadeModelo) {
    if (!f || typeof f !== "object") return "";
    var un = String(f.unidade || unidadeModelo || ""), reais = porRealInvestido(un);
    var v = reais ? fmtReais : un === "%" ? function (x) { return fmtNum(x) + "%"; } : un === "multiplo" ? function (x) { return fmtNum(x) + "×"; } : fmtNum;
    var t = "";
    if (num(f.min) != null && num(f.max) != null) t = v(f.min) + " a " + v(f.max);
    else if (num(f.min) != null) t = "a partir de " + v(f.min);
    else if (num(f.max) != null) t = "até " + v(f.max);
    if (num(f.central) != null) t += t ? " (central " + v(f.central) + ")" : "central " + v(f.central);
    if (!t) return "";
    return t + (reais ? " por R$ 1 investido" : un && un !== "%" && un !== "multiplo" ? " " + un : "");
  }
  function textoRoiPct(f) {
    return f && num(f.roiPctMin) != null && num(f.roiPctMax) != null ? fmtPctSinal(f.roiPctMin) + " a " + fmtPctSinal(f.roiPctMax) : "";
  }
  function mesmasPremissas(a, b) {
    var x = listaTextos(a).join(" "), y = listaTextos(b).join(" ");
    return !!x && x === y;
  }
  function htmlReferencias(refs, legenda) {
    return '<div class="cxa-tabela"><table class="cxa-tab"><caption class="vh">' + esc(legenda) + "</caption><thead><tr>" +
      '<th scope="col">Programa</th><th scope="col">Contexto</th><th scope="col">Retorno por R$ 1</th><th scope="col">Fonte</th></tr></thead><tbody>' +
      refs.map(function (r) {
        r = r || {};
        return '<tr><th scope="row">' + esc(r.programa || "—") + "</th><td>" + esc(r.contexto || "—") + "</td><td>" + esc(r.retorno || "—") +
          "</td><td>" + esc(r.fonte || "—") + "</td></tr>";
      }).join("") + "</tbody></table></div>";
  }

  function desenharRoiModelos() {
    var ordem = { publicado: 0, validado: 1, rascunho: 2 };
    function pos(m) { return ordem[m.status] != null ? ordem[m.status] : 3; }
    var l = (ST.roiModelos || []).slice().sort(function (a, b) {
      return pos(a) - pos(b) || (b.versao || 0) - (a.versao || 0) || String(a.id).localeCompare(String(b.id));
    });
    if (!l.length) { $("rf-roi").innerHTML = htmlVazio("Nenhum modelo de ROI cadastrado. Use “Preparar referências e escolas”."); return; }
    var pub = l.filter(function (m) { return m.status === "publicado"; });
    var h = pub.length
      ? '<p class="cxa-alerta cxa-alerta--ok">Publicado agora: <b>' + esc(rotuloRoi(pub[0])) + "</b>." +
        (pub.length > 1 ? " Atenção: " + pub.length + " modelos aparecem como publicados; o painel usa o de versão mais alta." : "") + "</p>"
      : '<p class="cxa-alerta cxa-alerta--aviso">Nenhum modelo publicado: o painel e o telão mostram só o potencial qualitativo.</p>';
    $("rf-roi").innerHTML = h + l.map(function (m) { return htmlModeloRoi(m, l.length <= 3); }).join("");
  }
  function htmlModeloRoi(m, aberto) {
    var s = STATUS_ROI[m.status] || [m.status || "?", "neutro"];
    var did = "rf-roi-" + String(m.id).replace(/[^A-Za-z0-9_-]/g, "_");
    var pub = m.status === "publicado", completo = faixasCompletas(m);
    var unidades = listaTextos([m.unidade].concat((m.niveis || []).map(function (n) { return n && n.unidade; })))
      .filter(function (u, i, a) { return a.indexOf(u) === i; });
    var premissas = listaTextos(m.premissas), refs = Array.isArray(m.referencias) ? m.referencias : [];

    var kv = "<dt>Situação</dt><dd>" + chip(s[0], s[1]) + "</dd>" +
      "<dt>Fonte</dt><dd>" + esc(m.fonte || "—") + "</dd>" +
      "<dt>Unidade</dt><dd>" + esc(unidades.join(" · ") || "—") + "</dd>" +
      (m.modeloOrigem ? "<dt>Níveis de origem</dt><dd>" + esc(m.modeloOrigem) + "</dd>" : "");
    if (pub) {
      kv += "<dt>Publicado por</dt><dd>" + esc(quemFez(m.publicadoPor || m.responsavel)) + "</dd>" +
        "<dt>Publicado em</dt><dd>" + esc(fmtDataHora(m.publicadoEm || m.aprovadoEm)) + "</dd>";
    } else {
      kv += "<dt>Responsável</dt><dd>" + esc(m.responsavel ? quemFez(m.responsavel) : "—") + "</dd>" +
        (m.aprovadoEm ? "<dt>Aprovado em</dt><dd>" + esc(fmtDataHora(m.aprovadoEm)) + "</dd>" : "");
      if (m.despublicadoEm || m.despublicadoPor) {
        kv += "<dt>Despublicado</dt><dd>" + esc(fmtDataHora(m.despublicadoEm)) + (m.despublicadoPor ? " · por " + esc(quemFez(m.despublicadoPor)) : "") +
          (m.substituidoPor ? " · substituído por " + esc(m.substituidoPor) : "") + "</dd>";
      }
    }
    kv += "<dt>Criado</dt><dd>" + esc(fmtDataHora(m.criadoEm)) + (m.criadoPor ? " · por " + esc(quemFez(m.criadoPor)) : "") + "</dd>";

    var h = '<details class="cxa-det" id="' + did + '"' + (aberto ? " open" : "") + "><summary>" + esc(m.rotulo || m.id) +
      " <small>v" + esc(m.versao != null ? m.versao : "?") + "</small> " + chip(s[0], s[1]) + "</summary>" +
      '<p class="cxa-meta"><code>' + esc(m.id) + "</code></p>" +
      '<dl class="cxa-kv">' + kv + "</dl>";
    if (!completo) {
      h += '<p class="cxa-nota">Sem faixas numéricas nos quatro níveis: ' +
        (pub ? "mesmo publicado, " : "se publicado, ") + "o painel e o telão mostram só o potencial qualitativo.</p>";
    }
    h += '<div class="cxa-tabela"><table class="cxa-tab cxa-tab--num"><caption class="vh">Faixas por nível do modelo ' + esc(m.rotulo || m.id) + "</caption><thead><tr>" +
      '<th scope="col">Nível</th><th scope="col">Faixa de referência</th><th scope="col">ROI %</th>' +
      '<th scope="col">Nível na calculadora</th><th scope="col">Período</th><th scope="col">Premissas do nível</th></tr></thead><tbody>' +
      [1, 2, 3, 4].map(function (k) {
        var n = nivelDoModelo(m, k) || {};
        var pre = mesmasPremissas(n.premissas, premissas) ? "as do modelo (abaixo)" : listaTextos(n.premissas).join(" ") || "—";
        return '<tr><th scope="row">N' + k + "</th><td>" + esc(textoFaixa(n, m.unidade) || "sem estimativa") + "</td>" +
          "<td>" + esc(textoRoiPct(n) || "—") + "</td><td>" + esc(n.rotuloCalculadora || "—") + "</td>" +
          "<td>" + esc(n.periodo || "—") + "</td><td>" + esc(pre) + "</td></tr>";
      }).join("") + "</tbody></table></div>";
    if (premissas.length) {
      h += '<h3 class="cxa-h3">Premissas do modelo</h3><ul class="cxa-notas">' +
        premissas.map(function (p) { return "<li>" + esc(p) + "</li>"; }).join("") + "</ul>";
    }
    if (refs.length) {
      h += '<h3 class="cxa-h3">Referências de valor (contexto; não são resultado da Caixa)</h3>' +
        htmlReferencias(refs, "Referências de valor do modelo " + (m.rotulo || m.id));
    }
    var opcoes = (pub ? [["validado", "Validado (despublica)"], ["rascunho", "Rascunho (despublica)"]]
                      : [["validado", "Validado"], ["rascunho", "Rascunho"]]).filter(function (o) { return o[0] !== m.status; });
    h += '<div class="cxa-linha-form cxa-roi-acoes">' +
      (pub ? "" : btn("roiPublicar", "Publicar", "pri", { id: m.id })) +
      campo({ id: did + "-st", rotulo: "Mudar status para", tipo: "select", valor: opcoes[0][0], opcoes: opcoes }) +
      btn("roiStatus", "Alterar status", "sec", { id: m.id, sel: did + "-st", atual: m.status || "" }) + "</div>";
    return h + "</details>";
  }
  function modeloRoi(id) { return (ST.roiModelos || []).filter(function (x) { return x.id === id; })[0] || null; }
  ACOES.roiPublicar = function (el) {
    var id = el.getAttribute("data-id"), m = modeloRoi(id); if (!m) return;
    var outro = (ST.roiModelos || []).filter(function (x) { return x.status === "publicado" && x.id !== id; })[0];
    dialogo({
      titulo: "Publicar o modelo “" + (m.rotulo || m.id) + "”?",
      texto: [
        faixasCompletas(m)
          ? "O painel e o telão passam a mostrar a faixa de referência por nível, com fonte, unidade, premissas e referências de valor."
          : "Este modelo não tem faixas numéricas nos quatro níveis: mesmo publicado, o painel e o telão continuam só com o potencial qualitativo.",
        outro ? "Só um modelo fica publicado por vez: “" + (outro.rotulo || outro.id) + "” deixa de ser o publicado." : "",
        "Sessões em rascunho passam a usar este modelo. Sessões já abertas mantêm o modelo congelado na abertura; para trocar, use “Atualizar versão de ROI desta sessão” na página da sessão.",
        "O servidor registra quem publicou e quando."
      ],
      campos: [{ nome: "motivo", rotulo: "Referência da aprovação (opcional, vai para a auditoria)", tipo: "textarea", linhas: 2 }],
      rotuloOk: "Publicar modelo",
      executar: function (v) {
        var dados = { id: id, motivo: v.motivo || null, confirmacao: true };
        // roi.publicar é o atalho de roi.alterarStatus(status "publicado"):
        // funções publicadas antes do atalho seguem atendendo pelo caminho longo.
        return admin("roi.publicar", dados).catch(function (e) {
          if (!semAcaoNoServidor(e)) throw e;
          return admin("roi.alterarStatus", { id: id, status: "publicado", motivo: dados.motivo, confirmacao: true });
        });
      }
    }).then(function (r) {
      if (!r) return;
      anunciar("Modelo de ROI publicado.");
      carregarReferencias(ST.geracao);
    });
  };
  ACOES.roiStatus = function (el) {
    var id = el.getAttribute("data-id"), novo = valor(el.getAttribute("data-sel")), atual = el.getAttribute("data-atual");
    if (!id || !novo || novo === atual) { anunciar("Escolha um status diferente do atual."); return; }
    var m = modeloRoi(id), despublica = atual === "publicado";
    dialogo({
      titulo: despublica ? "Despublicar o modelo “" + ((m && m.rotulo) || id) + "”?"
                         : "Mudar o status do modelo para “" + rotuloStatusRoi(novo) + "”?",
      texto: despublica
        ? ["O modelo volta a “" + rotuloStatusRoi(novo) + "”. O painel e o telão de toda sessão que usa este modelo, inclusive as já abertas, passam a mostrar só o potencial qualitativo.",
           "Uma sessão aberta só volta a ter números se este modelo for publicado de novo ou se ela for atualizada para outro modelo publicado."]
        : ["Só o modelo publicado aparece em números no painel e no telão; esta mudança não publica nada."],
      campos: [{ nome: "motivo", rotulo: "Motivo (fica registrado na auditoria)", tipo: "textarea", linhas: 2,
                 obrig: despublica, min: despublica ? MOTIVO_MIN : 0 }],
      rotuloOk: despublica ? "Despublicar" : "Mudar status", perigo: despublica,
      executar: function (v) { return admin("roi.alterarStatus", { id: id, status: novo, motivo: v.motivo || null, confirmacao: true }); }
    }).then(function (r) { if (r) { anunciar(despublica ? "Modelo despublicado." : "Status do modelo alterado."); carregarReferencias(ST.geracao); } });
  };
  function formRoi() {
    var h = '<form class="cxa-form" data-form="roi" onsubmit="return false" novalidate><div class="cxa-grade">' +
      campo({ id: "ro-rotulo", rotulo: "Rótulo", obrig: true, max: 120 }) +
      campo({ id: "ro-fonte", rotulo: "Fonte", obrig: true, max: 300, largo: true }) +
      campo({ id: "ro-resp", rotulo: "Responsável", max: 120 }) + "</div>" +
      '<p class="cxa-nota">Deixe os números vazios enquanto não houver metodologia validada: vazio é “sem estimativa”, nunca zero.</p>';
    for (var n = 1; n <= 4; n++) {
      h += '<fieldset class="cxa-fs"><legend>Nível ' + n + '</legend><div class="cxa-grade">' +
        campo({ id: "ro-" + n + "-rot", rotulo: "Rótulo na calculadora", max: 120 }) +
        campo({ id: "ro-" + n + "-un", rotulo: "Unidade", tipo: "select", valor: "", opcoes: [["", "—"], ["%", "%"], ["multiplo", "múltiplo"], ["faixa", "faixa"], ["categoria", "categoria"]] }) +
        campo({ id: "ro-" + n + "-min", rotulo: "Mínimo", tipo: "number", passo: "any", modo: "decimal" }) +
        campo({ id: "ro-" + n + "-cen", rotulo: "Central", tipo: "number", passo: "any", modo: "decimal" }) +
        campo({ id: "ro-" + n + "-max", rotulo: "Máximo", tipo: "number", passo: "any", modo: "decimal" }) +
        campo({ id: "ro-" + n + "-per", rotulo: "Período de referência", max: 80 }) +
        campo({ id: "ro-" + n + "-pre", rotulo: "Premissas", tipo: "textarea", max: 600, largo: true }) +
        "</div></fieldset>";
    }
    return h + '<div class="cxa-acoes-form"><button type="submit" class="cxa-bt cxa-bt--pri">Criar versão em rascunho</button></div></form>';
  }
  FORMS.roi = function (form) {
    if (!valor("ro-rotulo")) return erroNoForm(form, "Informe o rótulo."), $("ro-rotulo").focus();
    if (!valor("ro-fonte")) return erroNoForm(form, "Informe a fonte."), $("ro-fonte").focus();
    var niveis = [], erro = "";
    for (var n = 1; n <= 4; n++) {
      var mi = numeroDoCampo("ro-" + n + "-min"), ce = numeroDoCampo("ro-" + n + "-cen"), ma = numeroDoCampo("ro-" + n + "-max");
      if ([mi, ce, ma].some(function (x) { return x != null && isNaN(x); })) erro = "Nível " + n + ": valor numérico inválido.";
      else if (mi != null && ma != null && mi > ma) erro = "Nível " + n + ": mínimo maior que o máximo.";
      niveis.push({ nivel: n, rotuloCalculadora: valor("ro-" + n + "-rot") || null, unidade: valor("ro-" + n + "-un") || null,
                    min: mi, max: ma, central: ce, periodo: valor("ro-" + n + "-per") || null, premissas: valor("ro-" + n + "-pre") || null });
    }
    if (erro) return erroNoForm(form, erro);
    erroNoForm(form, "");
    var d = { rotulo: valor("ro-rotulo"), fonte: valor("ro-fonte"), responsavel: valor("ro-resp") || null, niveis: niveis };
    dialogo({
      titulo: "Criar nova versão do modelo de ROI?",
      texto: ["Nasce em rascunho e não é editada depois. Para aparecer em números, precisa ser publicada e escolhida numa sessão em rascunho."],
      rotuloOk: "Criar versão",
      executar: function () { return admin("roi.criarVersao", d); }
    }).then(function (r) {
      if (!r) return;
      anunciar("Versão do modelo de ROI criada.");
      form.reset();
      carregarReferencias(ST.geracao);
    });
  };

  /* ---------------------------------------------------------------------
     Aba Equipe (papéis por UID)
     --------------------------------------------------------------------- */
  RENDER.equipe = function (vista, id, g) {
    vista.innerHTML = cabecalho("Equipe", "Acesso por UID do Firebase Auth. A pessoa entra uma vez nesta página, vê o próprio UID e o envia para você.") +
      '<div class="cxa-grade cxa-grade--2">' + campoCopiar("eq-meu-uid", "Seu UID", (ST.eu && ST.eu.uid) || (ST.usuario && ST.usuario.uid) || "") + "</div>" +
      '<section class="cxa-sec" aria-labelledby="h-eq"><h2 id="h-eq">Papéis</h2><div id="eq-lista">' + htmlCarregando("Carregando papéis…") + "</div></section>" +
      '<section class="cxa-sec" aria-labelledby="h-eq-form"><h2 id="h-eq-form">Conceder ou alterar acesso</h2><div id="eq-form">' + htmlCarregando() + "</div></section>";
    Promise.all([admin("papeis.listar", {}), carregarSessoes(true).catch(function () { return []; })]).then(function (rs) {
      if (!vivo(g)) return;
      var r = rs[0];
      ST.papeis = lista(r, ["papeis", "itens"]).map(function (p) { if (!p.uid && p.id) p.uid = p.id; return p; });
      desenharPapeis();
      formPapel(null);
    }).catch(function (e) { if (vivo(g)) { $("eq-lista").innerHTML = htmlErro(e, "recarregar"); $("eq-form").innerHTML = ""; } });
  };
  function rotuloEscopo(s) {
    if (!Array.isArray(s) || !s.length) return "nenhuma";
    if (s.indexOf("*") >= 0) return "todas";
    return s.map(function (id) { var x = sessaoDaLista(id); return x ? x.titulo : id; }).join(", ");
  }
  function desenharPapeis() {
    var l = ST.papeis || [], h = "";
    if (!l.length) { $("eq-lista").innerHTML = htmlVazio("Nenhum papel concedido ainda."); return; }
    h += '<div class="cxa-tabela"><table class="cxa-tab"><caption class="vh">Papéis concedidos</caption><thead><tr><th scope="col">Rótulo</th><th scope="col">UID</th>' +
      '<th scope="col">Papel</th><th scope="col">Sessões</th><th scope="col">Situação</th><th scope="col"><span class="vh">Ações</span></th></tr></thead><tbody>' +
      l.map(function (p) {
        // Admin de partida vem do parâmetro CAIXA_ADMIN_UIDS do servidor: não se edita por aqui.
        var fixo = p.origem === "parametro";
        return '<tr><th scope="row">' + esc(p.rotulo || "—") + "</th><td><code>" + esc(p.uid) + "</code></td><td>" + esc(PAPEIS[p.papel] || p.papel) + "</td>" +
          "<td>" + esc(rotuloEscopo(p.sessoes)) + "</td><td>" + (p.ativo === false ? chip("Inativo", "apagado") : chip("Ativo", "ok")) +
          (fixo ? " " + chip("parâmetro do servidor", "info") : "") + "</td>" +
          "<td>" + (fixo ? '<span class="cxa-meta">não editável aqui</span>' : btn("editarPapel", "Editar", "sec", { uid: p.uid })) + "</td></tr>";
      }).join("") + "</tbody></table></div>";
    $("eq-lista").innerHTML = h;
  }
  function formPapel(p) {
    var novo = !p;
    p = p || { uid: "", rotulo: "", papel: "palestrante", sessoes: ["*"], ativo: true };
    var todas = (p.sessoes || []).indexOf("*") >= 0;
    $("eq-form").innerHTML = '<form class="cxa-form" data-form="papel" onsubmit="return false" novalidate><div class="cxa-grade">' +
      campo({ id: "pp-uid", rotulo: "UID", obrig: true, valor: p.uid, desab: !novo, max: 128 }) +
      campo({ id: "pp-rotulo", rotulo: "Rótulo (quem é)", valor: p.rotulo, max: 120, ajuda: "Só para reconhecer a pessoa na lista. Evite e-mail." }) +
      campo({ id: "pp-papel", rotulo: "Papel", tipo: "select", valor: p.papel,
              opcoes: [["palestrante", "Palestrante — painel, telão, modo nominal e links de projeção"],
                       ["suporte", "Suporte — envios e atendimento ao titular"],
                       ["admin", "Administrador — tudo"]] }) +
      campo({ id: "pp-ativo", rotulo: "Acesso ativo", tipo: "checkbox", valor: p.ativo !== false }) +
      '<fieldset class="cxa-fs cxa-campo--largo"><legend>Sessões</legend>' +
        '<label class="cxa-check"><input type="radio" name="pp-escopo" id="pp-todas" value="todas"' + (todas ? " checked" : "") + "> Todas as sessões (inclusive futuras)</label>" +
        '<label class="cxa-check"><input type="radio" name="pp-escopo" id="pp-algumas" value="algumas"' + (todas ? "" : " checked") + "> Só as sessões marcadas:</label>" +
        '<div class="cxa-escolas-sel">' + (ST.sessoes || []).map(function (s) {
          return '<label class="cxa-check"><input type="checkbox" class="pp-sessao" value="' + esc(s.id) + '"' +
            ((p.sessoes || []).indexOf(s.id) >= 0 ? " checked" : "") + "> " + esc(rotuloSessao(s)) + "</label>";
        }).join("") + "</div></fieldset>" +
      '</div><div class="cxa-acoes-form"><button type="submit" class="cxa-bt cxa-bt--pri">' + (novo ? "Conceder acesso" : "Salvar alterações") + "</button>" +
      (novo ? "" : btn("novoPapel", "Cancelar edição")) + "</div></form>";
  }
  ACOES.editarPapel = function (el) {
    var p = (ST.papeis || []).filter(function (x) { return x.uid === el.getAttribute("data-uid"); })[0];
    if (p) { formPapel(p); $("pp-rotulo").focus(); }
  };
  ACOES.novoPapel = function () { formPapel(null); };
  FORMS.papel = function (form) {
    var uid = valor("pp-uid");
    if (!/^[A-Za-z0-9:_-]{1,128}$/.test(uid)) return erroNoForm(form, "UID inválido: copie exatamente o que a pessoa viu na tela."), $("pp-uid").focus();
    if ((ST.papeis || []).some(function (p) { return p.uid === uid && p.origem === "parametro"; })) {
      return erroNoForm(form, "Este UID é administrador pelo parâmetro do servidor e não é editável aqui."), $("pp-uid").focus();
    }
    var todas = marcado("pp-todas");
    var sessoes = todas || valor("pp-papel") === "admin" ? ["*"] : Array.prototype.map.call(document.querySelectorAll(".pp-sessao:checked"), function (c) { return c.value; });
    if (!sessoes.length) return erroNoForm(form, "Marque ao menos uma sessão ou escolha “Todas as sessões”.");
    erroNoForm(form, "");
    var d = { uid: uid, papel: valor("pp-papel"), rotulo: valor("pp-rotulo") || null, sessoes: sessoes, ativo: marcado("pp-ativo") };
    var proprio = ST.eu && uid === ST.eu.uid;
    dialogo({
      titulo: d.ativo ? "Conceder o papel “" + (PAPEIS[d.papel] || d.papel) + "”?" : "Desativar este acesso?",
      texto: [d.papel === "admin" && d.ativo ? "Administrador pode tudo: sessões, envios, exclusão de titulares, papéis e exportações." :
              d.ativo ? "Sessões: " + rotuloEscopo(sessoes) + "." : "A pessoa perde o acesso na próxima ação que fizer.",
              proprio ? "Atenção: este é o seu próprio UID." : ""],
      rotuloOk: d.ativo ? "Salvar acesso" : "Desativar", perigo: d.papel === "admin" || !d.ativo || proprio,
      executar: function () { return admin("papeis.salvar", d); }
    }).then(function (r) {
      if (!r) return;
      anunciar("Acesso salvo.");
      rotear();
    });
  };

  /* ---------------------------------------------------------------------
     Aba Histórico
     --------------------------------------------------------------------- */
  RENDER.historico = function (vista, id, g) {
    vista.innerHTML = cabecalho("Histórico", "Resumos agregados de cada sessão, com a mesma regra do painel. A variação só é calculada quando questionário e pontuação são da mesma versão; diferença de público não é evolução causal.") +
      '<section class="cxa-sec" aria-labelledby="h-hi"><h2 id="h-hi">Sessões</h2><div id="hi-lista">' + htmlCarregando("Carregando histórico…") + "</div></section>" +
      '<section class="cxa-sec" aria-labelledby="h-hi-cmp"><h2 id="h-hi-cmp">Comparar edições</h2><div id="hi-form"></div><div id="hi-res" aria-live="polite"></div></section>';
    Promise.all([admin("historico.listar", {}), admin("escolas.listar", {}).catch(nada)]).then(function (rs) {
      if (!vivo(g)) return;
      ST.historico = lista(rs[0], ["sessoes", "resumos", "itens"]).map(function (x) { if (!x.sessaoId && x.id) x.sessaoId = x.id; return x; });
      ST.escolasLista = lista(rs[1], ["escolas", "itens"]);
      ST.catalogoHistoricoOk = Array.isArray(rs[1]) || !!(rs[1] && (Array.isArray(rs[1].escolas) || Array.isArray(rs[1].itens)));
      desenharHistorico();
    }).catch(function (e) { if (vivo(g)) $("hi-lista").innerHTML = htmlErro(e, "recarregar"); });
  };
  function desenharHistorico() {
    var l = ST.historico;
    if (!l.length) { $("hi-lista").innerHTML = htmlVazio("Nenhuma sessão aberta ainda: rascunhos não entram no histórico."); $("hi-form").innerHTML = ""; return; }
    // Forma de resumirSessao(): "caixa" vem null quando a sessão não tem
    // respostas.
    $("hi-lista").innerHTML = '<div class="cxa-tabela"><table class="cxa-tab cxa-tab--num"><caption class="vh">Resumo agregado por sessão</caption><thead><tr>' +
      '<th scope="col">Sessão</th><th scope="col">Data</th><th scope="col">Situação</th><th scope="col">Respostas</th><th scope="col">Escolas com respostas</th>' +
      '<th scope="col">Média Caixa</th><th scope="col">Nível</th><th scope="col">N1</th><th scope="col">N2</th><th scope="col">N3</th><th scope="col">N4</th>' +
      '<th scope="col">Questionário · pontuação</th></tr></thead><tbody>' +
      l.map(function (x) {
        var vs = x.versoes || {}, c = x.caixa || null, pc = c && c.distribuicao && c.distribuicao.percentuais;
        var resp = (x.respostas == null ? "—" : esc(fmtInt(x.respostas))) + (x.rotuloRespostas ? "<small>" + esc(x.rotuloRespostas) + "</small>" : "");
        // escolasElegiveis: nome antigo do mesmo número (servidor anterior).
        var comResp = x.escolasComRespostas != null ? x.escolasComRespostas : x.escolasElegiveis;
        return '<tr><th scope="row">' + esc(x.titulo || x.sessaoId) + "</th><td>" + esc(fmtDia(x.data)) + "</td><td>" + (x.status ? chipStatus(x.status) : "—") + "</td>" +
          "<td>" + resp + "</td><td>" + esc(fmtInt(comResp)) + "</td>" +
          "<td>" + (c ? esc(fmtMedia(c.media, escalaDoResumo(x))) : "—") + "</td><td>" + (c && c.nivel ? "N" + esc(c.nivel) : "—") + "</td>" +
          [0, 1, 2, 3].map(function (i) { return "<td>" + (pc ? esc(fmtPct(pc[i])) : "—") + "</td>"; }).join("") +
          "<td><code>" + esc(vs.questionario || "—") + "</code> · <code>" + esc(vs.pontuacao || "—") + "</code></td></tr>";
      }).join("") + "</tbody></table></div>" +
      '<p class="cxa-nota">“—” é dado ausente (sem respostas), nunca zero.</p>';
    var ops = l.map(function (x) { return [x.sessaoId, (x.titulo || x.sessaoId) + " — " + fmtDia(x.data)]; });
    $("hi-form").innerHTML = '<form class="cxa-form" data-form="comparar" onsubmit="return false" novalidate><div class="cxa-grade">' +
      campo({ id: "hi-a", rotulo: "Edição A", tipo: "select", opcoes: ops, valor: ops[1] ? ops[1][0] : ops[0][0] }) +
      campo({ id: "hi-b", rotulo: "Edição B", tipo: "select", opcoes: ops, valor: ops[0][0] }) +
      campo({ id: "hi-escola", rotulo: "Escola (mesmo ID nas duas edições)", tipo: "select", valor: "",
              opcoes: [["", "Caixa (todas as escolas)"]].concat(opcoesEscolaHistorico(l)) }) +
      '</div><div class="cxa-acoes-form"><button type="submit" class="cxa-bt cxa-bt--pri">Comparar</button></div></form>';
  }
  /* Escolas para comparar: o catálogo e, depois, as que só existem nas
     edições (fictícia retirada do catálogo continua nas demonstrações). */
  function opcoesEscolaHistorico(l) {
    var ops = (ST.escolasLista || []).map(function (e) { return [e.id, e.nome || e.id]; });
    var vistos = {}, extras = [];
    ops.forEach(function (o) { vistos[o[0]] = true; });
    (l || []).forEach(function (x) {
      Object.keys(x.escolas || {}).forEach(function (id) {
        if (vistos[id]) return;
        vistos[id] = true;
        // Sem o catálogo (falhou ao carregar), não dá para dizer o que saiu dele.
        extras.push([id, String((x.escolas[id] && x.escolas[id].rotulo) || id) + (ST.catalogoHistoricoOk ? " (fora do catálogo)" : "")]);
      });
    });
    extras.sort(function (a, b) { return a[1].localeCompare(b[1], "pt-BR", { numeric: true, sensitivity: "base" }); });
    return ops.concat(extras);
  }
  var STATUS_PONTO = { elegivel: "com respostas", sem_respostas: "sem respostas", ausente: "escola fora desta edição" };
  /* Forma de compararSessoes(): compatível → pontos + variações; senão "lado" sem variação. */
  function htmlComparacao(r) {
    r = r || {};
    var h = '<p class="cxa-alerta ' + (r.compativel ? "cxa-alerta--ok" : "cxa-alerta--aviso") + '">' +
      esc(r.aviso || (r.compativel ? "Mesma metodologia." : "Comparação indisponível.")) + "</p>";
    var pontos = r.compativel ? (r.pontos || []) : (r.lado || []);
    if (!pontos.length) return h + htmlVazio("Nada para comparar.");
    h += '<div class="cxa-tabela"><table class="cxa-tab cxa-tab--num"><caption class="vh">Edições comparadas</caption><thead><tr>' +
      '<th scope="col">Edição</th><th scope="col">Data</th><th scope="col">Situação do grupo</th><th scope="col">n</th><th scope="col">Média</th><th scope="col">Nível</th>' +
      '<th scope="col">N1</th><th scope="col">N2</th><th scope="col">N3</th><th scope="col">N4</th><th scope="col">Questionário · pontuação</th></tr></thead><tbody>' +
      pontos.map(function (p) {
        var pc = p.distribuicao && p.distribuicao.percentuais, vs = p.versoes || {};
        return '<tr><th scope="row">' + esc(p.titulo || p.sessaoId) + "</th><td>" + esc(fmtDia(p.data)) + "</td><td>" + esc(STATUS_PONTO[p.escolaStatus] || p.escolaStatus || "—") + "</td>" +
          "<td>" + (p.n == null ? "—" : esc(fmtInt(p.n))) + "</td><td>" + esc(fmtMedia(p.media, escalaDoResumo(p))) + "</td><td>" + (p.nivel ? "N" + esc(p.nivel) : "—") + "</td>" +
          [0, 1, 2, 3].map(function (i) { return "<td>" + (pc ? esc(fmtPct(pc[i])) : "—") + "</td>"; }).join("") +
          "<td><code>" + esc(vs.questionario || "—") + "</code> · <code>" + esc(vs.pontuacao || "—") + "</code></td></tr>";
      }).join("") + "</tbody></table></div>";
    if (r.compativel && (r.variacoes || []).length) {
      var tit = {}; pontos.forEach(function (p) { tit[p.sessaoId] = p.titulo || p.sessaoId; });
      var sinal = function (x, casas) {
        if (num(x) == null) return "—";
        var t = Math.abs(x).toLocaleString("pt-BR", { minimumFractionDigits: casas, maximumFractionDigits: casas });
        return (x > 0 ? "+" : x < 0 ? "−" : "") + t;
      };
      h += '<h3 class="cxa-h3">Variações</h3><div class="cxa-tabela"><table class="cxa-tab cxa-tab--num"><caption class="vh">Variação entre edições consecutivas</caption><thead><tr>' +
        '<th scope="col">De → para</th><th scope="col">n (de → para)</th><th scope="col">Δ média</th>' +
        '<th scope="col">Δ N1 (p.p.)</th><th scope="col">Δ N2 (p.p.)</th><th scope="col">Δ N3 (p.p.)</th><th scope="col">Δ N4 (p.p.)</th></tr></thead><tbody>' +
        r.variacoes.map(function (v) {
          var dp = v.deltaPercentuais;
          return '<tr><th scope="row">' + esc(tit[v.de] || v.de) + " → " + esc(tit[v.para] || v.para) + "</th>" +
            "<td>" + esc(v.nDe == null ? "—" : fmtInt(v.nDe)) + " → " + esc(v.nPara == null ? "—" : fmtInt(v.nPara)) + "</td>" +
            (v.disponivel ? "<td>" + esc(sinal(v.deltaMedia, 2)) + "</td>" + [0, 1, 2, 3].map(function (i) { return "<td>" + esc(dp ? sinal(dp[i], 1) : "—") + "</td>"; }).join("")
                          : '<td colspan="5">Sem variação: um dos lados está sem respostas.</td>') + "</tr>";
        }).join("") + "</tbody></table></div>";
    }
    return h;
  }
  FORMS.comparar = function (form) {
    var a = valor("hi-a"), b = valor("hi-b");
    if (!a || !b || a === b) return erroNoForm(form, "Escolha duas edições diferentes.");
    erroNoForm(form, "");
    var bt = form.querySelector("button[type=submit]");
    ocupado(bt, true, "Comparando…");
    $("hi-res").innerHTML = htmlCarregando("Comparando…");
    admin("historico.comparar", { sessaoIds: [a, b], escolaId: valor("hi-escola") || null }).then(function (r) {
      ocupado(bt, false);
      $("hi-res").innerHTML = htmlComparacao(r);
    }).catch(function (e) { ocupado(bt, false); $("hi-res").innerHTML = htmlErro(e); });
  };

  /* Renderização genérica (resumos e comparações têm forma variável). */
  function htmlValor(v, prof) {
    prof = prof || 0;
    if (v == null || v === "") return "—";
    if (typeof v === "object" && !Array.isArray(v) && (v._seconds != null || v.seconds != null) && paraData(v)) return esc(fmtDataHora(v));
    if (typeof v === "boolean") return v ? "sim" : "não";
    // número genérico (diferenças, percentuais): duas casas sem a regra de nível de fmtMedia
    if (typeof v === "number") return esc(v === Math.round(v) ? fmtInt(v) : v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    if (typeof v !== "object") return esc(String(v));
    if (prof > 4) return "<code>" + esc(JSON.stringify(v).slice(0, 300)) + "</code>";
    if (Array.isArray(v)) {
      if (!v.length) return "—";
      if (v.every(function (x) { return x == null || typeof x !== "object"; })) return esc(v.map(function (x) { return x == null ? "—" : x; }).join(" · "));
      return '<ol class="cxa-kv-lista">' + v.map(function (x) { return "<li>" + htmlValor(x, prof + 1) + "</li>"; }).join("") + "</ol>";
    }
    var ks = Object.keys(v);
    if (!ks.length) return "—";
    return '<dl class="cxa-kv">' + ks.map(function (k) { return "<dt>" + esc(k) + "</dt><dd>" + htmlValor(v[k], prof + 1) + "</dd>"; }).join("") + "</dl>";
  }

  /* ---------------------------------------------------------------------
     Aba Auditoria
     --------------------------------------------------------------------- */
  RENDER.auditoria = function (vista, id, g) {
    var a = ST.auditoria;
    vista.innerHTML = cabecalho("Auditoria", "Últimas ações registradas pelo servidor, inclusive tentativas negadas. Sem dados pessoais em claro.") +
      '<div class="cxa-barra">' +
        campo({ id: "au-limite", rotulo: "Mostrar", tipo: "select", muda: "limiteAud", valor: a.limite, opcoes: [[50, "50 últimas"], [100, "100 últimas"], [200, "200 últimas"], [500, "500 últimas"]] }) +
        campo({ id: "au-filtro", rotulo: "Filtrar (ação, ator, entidade, resultado)", entrada: "filtroAud", valor: a.filtro }) +
        btn("recarregar", "Atualizar") +
      '</div><div id="au-lista">' + htmlCarregando("Carregando auditoria…") + "</div>";
    admin("auditoria.listar", { limite: a.limite }).then(function (r) {
      if (!vivo(g)) return;
      a.itens = lista(r, ["itens", "entradas", "auditoria"]);
      desenharAuditoria();
    }).catch(function (e) { if (vivo(g)) $("au-lista").innerHTML = htmlErro(e, "recarregar"); });
  };
  MUDA.limiteAud = function (el) { ST.auditoria.limite = parseInt(el.value, 10) || 100; rotear(); };
  ENTRADA.filtroAud = function (el) { ST.auditoria.filtro = el.value; desenharAuditoria(); };
  function desenharAuditoria() {
    var a = ST.auditoria, f = a.filtro.trim().toLowerCase();
    if (!$("au-lista")) return;
    var l = a.itens.filter(function (x) {
      if (!f) return true;
      var ent = x.entidade || {};
      return [x.acao, x.ator, x.papel, x.resultado, ent.tipo, ent.id, x.motivo].join(" ").toLowerCase().indexOf(f) >= 0;
    });
    if (!a.itens.length) { $("au-lista").innerHTML = htmlVazio("Nenhum registro de auditoria."); return; }
    if (!l.length) { $("au-lista").innerHTML = htmlVazio("Nenhum registro com esse filtro."); return; }
    var res = { ok: ["ok", "ok"], negado: ["negado", "aviso"], erro: ["erro", "erro"] };
    $("au-lista").innerHTML = '<p class="cxa-meta">' + l.length + " de " + a.itens.length + ' registro(s).</p><div class="cxa-tabela cxa-tabela--alta"><table class="cxa-tab"><caption class="vh">Registros de auditoria</caption><thead><tr>' +
      '<th scope="col">Quando</th><th scope="col">Ator</th><th scope="col">Papel</th><th scope="col">Ação</th><th scope="col">Entidade</th>' +
      '<th scope="col">Resultado</th><th scope="col">Motivo</th><th scope="col">Detalhes</th></tr></thead><tbody>' +
      l.map(function (x) {
        var ent = x.entidade || {}, rr = res[x.resultado] || [x.resultado || "—", "neutro"];
        return "<tr><td>" + esc(fmtDataHora(x.quando)) + "</td><td><code>" + esc(x.atorRotulo || x.ator || "—") + "</code></td><td>" + esc(PAPEIS[x.papel] || x.papel || "—") + "</td>" +
          '<th scope="row"><code>' + esc(x.acao || "—") + "</code></th><td>" + esc([ent.tipo, ent.id].filter(Boolean).join(" ") || "—") + "</td>" +
          "<td>" + chip(rr[0], rr[1]) + "</td><td>" + esc(x.motivo || "—") + "</td>" +
          "<td>" + (x.detalhes && typeof x.detalhes === "object"
            ? (Object.keys(x.detalhes).length ? '<details class="cxa-det cxa-det--min"><summary>ver</summary>' + htmlValor(x.detalhes) + "</details>" : "—")
            : esc(x.detalhes || "—")) + "</td></tr>";
      }).join("") + "</tbody></table></div>";
  }

  /* ---------------------------------------------------------------------
     Entrada: indisponível, login, sem papel, aplicação
     --------------------------------------------------------------------- */
  var VISTAS = ["v-carregando", "v-indisponivel", "v-login", "v-sem-papel", "v-app"];
  function mostrar(id) {
    VISTAS.forEach(function (v) { var el = $(v); if (el) el.hidden = v !== id; });
    $("cxa-abas").hidden = id !== "v-app";
    $("cxa-quem").hidden = !(id === "v-app" || id === "v-sem-papel");
  }
  function mostrarIndisponivel(motivo) {
    var txt = {
      "sem-api": "A ponte com o servidor (caixa-api.js) não carregou. Recarregue a página.",
      "sem-config": "A configuração do Firebase não foi encontrada. No site publicado ela é gerada no build (assets/firebase-config.js); localmente, use o emulador com ?emu=1.",
      "sem-sdk": "Os componentes do Firebase não carregaram. A rede pode estar bloqueando gstatic.com. Recarregue ou troque de rede.",
      "init-falhou": "O Firebase não conseguiu iniciar nesta página. Recarregue; se persistir, confira a configuração.",
      "sem-auth": "O componente de login do Firebase não carregou. A rede pode estar bloqueando gstatic.com. Recarregue a página."
    }[motivo] || "A administração não conseguiu iniciar.";
    $("ind-texto").textContent = txt;
    mostrar("v-indisponivel");
  }
  function mostrarLogin() {
    $("l-senha").value = "";
    mostrar("v-login");
    $("l-email").focus();
  }
  function mostrarQuem() {
    var u = ST.usuario;
    $("cxa-quem-txt").textContent = (u && u.email ? u.email : "Conectado") + (papel() ? " · " + (PAPEIS[papel()] || papel()) : "");
  }
  function carregarEu() {
    $("car-texto").textContent = "Verificando seu acesso…";
    mostrar("v-carregando");
    $("cxa-quem").hidden = false; mostrarQuem();
    admin("eu", {}).then(function (r) {
      if (ST.saindo) return;
      ST.eu = r || {};
      mostrarQuem();
      if (!papel()) {
        $("np-uid").value = (r && r.uid) || (ST.usuario && ST.usuario.uid) || "";
        mostrar("v-sem-papel");
        $("np-titulo").focus();
        return;
      }
      if (!PAPEIS[papel()]) { $("car-texto").textContent = "Papel desconhecido: " + papel() + "."; return; }
      desenharAbas();
      mostrar("v-app");
      rotear();
    }).catch(function (e) {
      if (ST.saindo) return;
      $("car-texto").textContent = "Não deu para verificar seu acesso: " + textoErro(e);
      $("car-repetir").hidden = false;
    });
  }
  function limparTudo() {
    pararPolling();
    ST.saindo = true;
    if ($("cxa-vista")) $("cxa-vista").innerHTML = "";
    Array.prototype.forEach.call(document.querySelectorAll("input,textarea"), function (i) { if (i.type !== "checkbox" && i.type !== "radio") i.value = ""; });
  }
  function sair() {
    limparTudo();
    var p = API && API.auth ? Promise.resolve().then(function () { return API.auth.signOut(); }) : Promise.resolve();
    p.catch(nada).then(function () {
      // Recarrega sem o hash: zera memória, DOM e qualquer estado de tela.
      try { history.replaceState(null, "", location.pathname + location.search); } catch (e) { /* segue */ }
      location.reload();
    });
  }

  function iniciar() {
    ligarDialogo();
    $("cxa-sair").addEventListener("click", sair);
    $("np-sair").addEventListener("click", sair);
    $("car-repetir").addEventListener("click", function () { this.hidden = true; carregarEu(); });
    $("np-copiar").addEventListener("click", function () { copiar($("np-uid").value, this, $("np-uid")); });
    if (!API) return mostrarIndisponivel("sem-api");
    if (!API.pronto) return mostrarIndisponivel(API.motivo || "init-falhou");
    if (!API.auth) return mostrarIndisponivel("sem-auth");

    $("f-login").addEventListener("submit", function (ev) {
      ev.preventDefault();
      var email = $("l-email").value.trim(), senha = $("l-senha").value, bt = $("l-bt");
      if (!email || !senha) { $("l-erro").textContent = "Informe e-mail e senha."; return; }
      $("l-erro").textContent = "";
      ocupado(bt, true, "Entrando…");
      // SESSION: o login vale só para esta aba. No computador do auditório,
      // fechar o navegador encerra o acesso.
      var SESSION = (window.firebase && firebase.auth && firebase.auth.Auth && firebase.auth.Auth.Persistence &&
                     firebase.auth.Auth.Persistence.SESSION) || "session";
      Promise.resolve().then(function () { return API.auth.setPersistence(SESSION); })
        .then(function () { return API.auth.signInWithEmailAndPassword(email, senha); })
        .then(function () { $("l-senha").value = ""; ocupado(bt, false); })
        .catch(function (err) {
          ocupado(bt, false);
          $("l-senha").value = "";
          var c = String(err && (err.code || err.codigo) || "");
          $("l-erro").textContent =
            /invalid-credential|wrong-password|user-not-found|invalid-email|invalid-login/.test(c) ? "E-mail ou senha não conferem." :
            /too-many-requests/.test(c) ? "Muitas tentativas seguidas. Espere um pouco e tente de novo." :
            /network/.test(c) ? "Sem conexão com o servidor de login. Confira a rede." :
            /user-disabled/.test(c) ? "Este usuário está desativado." :
            /operation-not-allowed/.test(c) ? "O login por e-mail e senha não está habilitado no projeto Firebase." :
            "Não deu para entrar" + (c ? " (" + c + ")" : "") + ".";
          $("l-senha").focus();
        });
    });

    API.auth.onAuthStateChanged(function (u) {
      if (ST.saindo) return;
      if (!u) {
        // Perdeu o login com a aplicação aberta (expirou ou saiu em outro lugar):
        // limpa tudo do mesmo jeito que o botão Sair.
        if (ST.usuario) { sair(); return; }
        mostrarLogin();
        return;
      }
      if (ST.usuario && ST.usuario.uid === u.uid && ST.eu) return; // renovação de token
      ST.usuario = u;
      carregarEu();
    });
  }

  iniciar();
})();
