/* Caixa · Telão (/caixa/apresentacao/?sessao=<id>[#t=<token>]).

   O que esta página faz e por quê:
   - Acesso por login (Firebase Auth e-mail/senha, persistência SESSION: o
     acesso morre com a aba, adequado a um computador de palco) OU por link
     de projeção com token no fragmento (#t=). O fragmento não vai ao
     servidor em nenhuma requisição; mesmo assim ele é apagado da barra de
     endereço assim que lido, porque o telão fica projetado.
   - Busca a VISAO (DESIGN §5.5) chamando caixaPainel a cada 3 s; em erro,
     recua 5, 10, 20, 30 s e mantém o último retrato na tela, marcado como
     "Atualização temporariamente interrompida". A VISAO já chega pronta do
     servidor (modo anônimo aplicado); o telão só desenha o que recebeu e
     nunca preenche lacuna com zero. Não há número mínimo de respostas por
     escola: uma escola com uma só resposta aparece com os números dessa
     pessoa, e o selo "amostra limitada" pede cautela.
   - Congelar segura a tela para a condução da palestra; a coleta e a busca
     continuam, e "Voltar ao vivo" aplica o retrato mais recente.
   - Anônimo/Nominal só para quem está logado, sempre com confirmação, pela
     ação painel.modo do caixaAdmin.
   - Abas A–F do PRD §RF-06, navegáveis por ←/→ e 1–6. A aba E não cabe
     numa tela só sem rolagem, então é dividida em vistas (escada, atual e
     próximo, comparação, referências, paradigma): ←/→ percorrem as vistas
     e só então passam de aba, como slides; Page Up/Down e ↑/↓ ficam nas
     vistas.
   - Nomes de nível, fonte do modelo, evidências do nível 4 e a frase de
     fechamento vêm todos da VISAO: nada disso é fixo aqui.

   Nada de dado pessoal passa por aqui: a VISAO não tem nome, e-mail, linha
   individual nem estado de envio — e o telão não pede nada disso.

   Pré-visualização sem servidor: em localhost, ?demo=1 carrega uma VISAO de
   exemplo de um JSON na mesma pasta (visao-demo.json, ou ?arquivo=<nome>) ou
   de window.CAIXA_VISAO_DEMO, sem chamar nenhuma função. Fora de localhost o
   parâmetro é ignorado. */
(function () {
  "use strict";

  var G = window.CAIXA_GRAFICOS;
  var h = G.h;

  var INTERVALO = 3000;
  var RECUO = [5000, 10000, 20000, 30000];
  // Menu de um <select> do painel provavelmente aberto: o redesenho recria o
  // select e fecharia o menu na mão do palestrante. O retrato novo espera no
  // máximo isto — depois entra de qualquer jeito (a tela não pode congelar
  // dizendo "Ao vivo").
  var MENU_MAX = 1500;
  var ABAS = [
    { id: "pulso", letra: "A", nome: "Pulso" },
    { id: "benchmark", letra: "B", nome: "Benchmark" },
    { id: "escolas", letra: "C", nome: "Escolas" },
    { id: "dimensoes", letra: "D", nome: "Dimensões" },
    { id: "valor", letra: "E", nome: "Potencial de valor" },
    { id: "passos", letra: "F", nome: "Próximos passos" }
  ];
  var NIVEL_VAR = ["--tl-nivel-1", "--tl-nivel-2", "--tl-nivel-3", "--tl-nivel-4"];
  var SERIE_VAR = { br: "--tl-serie-br", eua: "--tl-serie-eua", caixa: "--tl-serie-caixa", escola: "--tl-serie-escola" };
  var SERIE_CURTO = { br: "Brasil", eua: "EUA", caixa: "Caixa" };
  var STATUS_TXT = { sem_respostas: "Sem respostas" };
  var NOTA_ABA = {
    // O "poucas respostas" vira "menos de N respostas" em notaPulso(), com o
    // limite que a VISAO manda.
    // "escolas" e "dimensoes" são os textos da pont-v1 (e de servidor sem
    // VISAO.escala); sessão com outra régua usa notaEscolas() e
    // notaDimensoes(), com os cortes que a VISAO manda.
    pulso: "Percepções de participantes presentes — não é auditoria de maturidade nem amostra representativa. Escolas com poucas respostas levam o selo “amostra limitada”: leia com cautela.",
    benchmark: "Comparação contextual e exploratória: outras amostras e instrumentos. Diferenças em pontos percentuais, sem significância estatística nem ganho causal.",
    escolas: "Escala fixa de 1 a 4; nível pelos cortes 1,5 · 2,5 · 3,5 aplicados à média não arredondada. Ordem padrão por código (anônimo) ou nome (nominal) — não é ranking.",
    dimensoes: "Cor = nível da média da dimensão. ▲ duas maiores e ▼ três menores médias da linha, desempate pelo código. Pequenas diferenças não são evidência robusta.",
    valor: "Hipótese qualitativa de correspondência entre maturidade e capacidade de gerar e demonstrar valor. Não somar ROI entre escolas; maturidade não é causa matemática de ROI.",
    passos: "Recomendações determinísticas a partir das médias agregadas: hipóteses a validar com a escola, não comprovação de ausência de práticas."
  };
  var NOTA_VALOR_NUMERICO = "Faixas de referência por nível, com correspondência pelo número do nível — não são ROI obtido pela Caixa. Não somar ROI entre escolas; maturidade não é causa matemática de ROI.";
  // Vistas da aba E, na ordem em que a palestra as percorre. A lista real
  // depende dos dados (vistasE): referências só com modelo publicado,
  // comparação só com duas escolas com respostas, paradigma só se vier da VISAO.
  var VISTAS_E = {
    escada: "Escada de valor", atual: "Atual e próximo", comparar: "Comparar escolas",
    referencias: "Referências de valor", paradigma: "Paradigma"
  };

  var url = new URL(location.href);
  var LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  var DEMO = LOCAL && url.searchParams.get("demo") === "1";

  var est = {
    sessaoId: null, token: null, logado: false, uid: null, papel: null,
    visao: null,        // último retrato recebido
    exibida: null,      // retrato desenhado (difere do último quando congelado)
    assinatura: "", congelado: false, congeladoEm: null, novidade: false,
    conexao: "conectando", falhas: 0, ultimaOk: null, parado: true, emVoo: false, rebuscar: false, timer: null,
    pendente: false, timerPendente: null, menuAberto: 0, selMouse: null,
    aba: 0, tabela: {}, pag: { escolas: 0, dimensoes: 0, escada: 0 }, porPagina: { escolas: 8, dimensoes: 8, escada: 10 }, ajusteEscada: null,
    ordem: "padrao", benchEscola: "", subE: "escada", roiAlvo: "caixa", roiA: "", roiB: "", passos: "caixa",
    catCat: "", catDim: "", escolaAberta: null, demoModo: "anonimo", demoN: 0
  };

  function $(id) { return document.getElementById(id); }
  function txt(id, t) { var e = $(id); if (e && e.textContent !== t) e.textContent = G.limpo(t); }
  function vazio(el) { while (el.firstChild) el.removeChild(el.firstChild); }
  function maiuscula(s) { s = String(s || ""); return s.charAt(0).toUpperCase() + s.slice(1); }
  function hora(d) {
    try { return d.toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit", second: "2-digit" }); }
    catch (e) { return d.toLocaleTimeString("pt-BR"); }
  }
  function dataBR(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
    return m ? m[3] + "/" + m[2] + "/" + m[1] : "";
  }
  function debounce(fn, ms) { var t; return function () { clearTimeout(t); t = setTimeout(fn, ms); }; }

  /* ── dados auxiliares da VISAO ───────────────────────────────── */
  function V() { return est.exibida; }
  // Régua da sessão que está na tela (VISAO.escala): cortes, faixas e pesos
  // da pontuação congelada nela, lidos a cada desenho do retrato exibido.
  // Ausente (servidor anterior) ou pont-v1: G cai na régua de sempre e os
  // textos ficam os de NOTA_ABA (ver G.escalaNova).
  function E() { return (V() && V().escala) || null; }
  function med(v) { return G.media(v, E()); }
  // Notas da regra em sessão com régua própria: os números saem da escala.
  var NOTA_PESOS = "Média com pesos (indicados na aba Dimensões)";
  function notaEscolas() {
    var e = G.escalaNova(E());
    if (!e) return NOTA_ABA.escolas;
    return "Escala fixa de 1 a 4. " + (G.comPesos(e) ? NOTA_PESOS + " · nível" : "Nível") + " pelos cortes " + G.cortesTexto(e) +
      " aplicados à média não arredondada. Ordem padrão por código (anônimo) ou nome (nominal). Não é ranking.";
  }
  // As faixas de média de cada nível já estão na legenda do heatmap; aqui
  // só entra o que a legenda não diz: para que serve o peso.
  function notaDimensoes() {
    if (!G.comPesos(E())) return NOTA_ABA.dimensoes;
    return "Cor = nível da média da dimensão. O peso ao lado do código vale só para a média geral. ▲ duas maiores e ▼ três menores médias da linha, desempate pelo código. Pequenas diferenças não são evidência robusta.";
  }
  function nivelInfo(n) {
    var l = (V() && V().niveis) || [];
    for (var i = 0; i < l.length; i++) if (l[i] && l[i].nivel === n) return l[i];
    return null;
  }
  function nomeNivel(n) { var i = nivelInfo(n); return (i && i.nome) || ""; }
  function originalNivel(n) { var i = nivelInfo(n); return (i && i.original) || ""; }
  function focoNivel(n) { var i = nivelInfo(n); return (i && i.foco) || ""; }
  function nomesNiveis() { return [1, 2, 3, 4].map(nomeNivel); }
  function modeloMat() { var m = V() && V().modeloMaturidade; return m && typeof m === "object" ? m : null; }
  // Nome do nível com o original (do modelo de origem) em texto menor.
  function nomeComOriginal(n, cls) {
    var o = originalNivel(n);
    return h("span", { cls: cls || null }, [nomeNivel(n), o ? h("span", { cls: "tl-orig", text: o, attrs: { lang: "en" } }) : null]);
  }
  // Troca os filhos só quando o texto muda (o poll redesenha a cada 3 s).
  function trocarNos(el, nos) {
    var novo = h("span", null, nos);
    if (el.textContent === novo.textContent && el.dataset.montado) return;
    vazio(el);
    while (novo.firstChild) el.appendChild(novo.firstChild);
    el.dataset.montado = "1";
  }
  function escolaPorChave(ch) {
    var l = (V() && V().escolas) || [];
    for (var i = 0; i < l.length; i++) if (l[i].chave === ch) return l[i];
    return null;
  }
  function rotuloEscola(ch) { var e = escolaPorChave(ch); return e ? e.rotulo : String(ch); }
  // "elegivel" é o valor de contrato da VISAO para escola com ao menos uma resposta.
  function elegiveis() { return ((V() && V().escolas) || []).filter(function (e) { return e.status === "elegivel"; }); }
  function colunasQ() { return (V() && V().dimensoes && V().dimensoes.colunas) || []; }
  function tituloQ(cod) {
    var c = colunasQ();
    for (var i = 0; i < c.length; i++) if (c[i].codigo === cod) return c[i].titulo;
    return "";
  }
  function pratica(id) {
    var c = (V() && V().catalogo) || [];
    for (var i = 0; i < c.length; i++) if (c[i].id === id) return c[i];
    return null;
  }
  // A média da Caixa só falta quando nenhuma resposta chegou.
  function msgCaixaNula() {
    var p = V().pulso || {};
    return p.mensagem || "Aguardando participantes";
  }
  // Status fora do contrato cai num texto neutro, não em "Sem respostas":
  // durante a publicação (site novo, funções ainda antigas) o servidor
  // anterior manda "aguardando" para escola que TEM respostas, e o KPI do
  // cabeçalho já a conta como escola com respostas.
  function statusTexto(e) { return STATUS_TXT[e.status] || "Sem dados"; }
  // "menos de 3 respostas": o limite do selo "amostra limitada" é regra fixa
  // do servidor (functions/src/motor/protecao.js) e chega na VISAO só como
  // informação; o telão não repete o número. Sem ele (servidor anterior,
  // retrato incompleto), fica o genérico "poucas respostas".
  function textoLimiteAmostra() {
    var lim = V() && V().sessao && V().sessao.amostraLimitadaAbaixoDe;
    return typeof lim === "number" && isFinite(lim) && lim > 1 ? "menos de " + G.num(lim) + " respostas" : "poucas respostas";
  }
  function notaPulso() { return NOTA_ABA.pulso.replace("poucas respostas", textoLimiteAmostra()); }

  /* ── vistas ───────────────────────────────────────────────────── */
  var VISTAS = ["v-estado", "v-login", "v-sessoes", "v-telao"];
  function mostrarVista(id) {
    VISTAS.forEach(function (v) { $(v).hidden = v !== id; });
    $("t-ctl").hidden = id !== "v-telao";
    G.esconderTip();
  }
  // opcoes: { carregando, entrar, sair, tentar }
  function mostrarEstado(titulo, texto, op) {
    op = op || {};
    var t = $("e-titulo");
    t.textContent = titulo;
    t.className = op.carregando ? "tl-carregando" : "";
    txt("e-texto", texto || "");
    var ac = $("e-acoes");
    vazio(ac);
    if (op.entrar && api() && api().auth) ac.appendChild(h("button", { cls: "tl-bt", text: "Entrar com minha conta", attrs: { type: "button" }, on: { click: mostrarLogin } }));
    if (op.tentar) ac.appendChild(h("button", { cls: "tl-bt-sec", text: "Tentar de novo", attrs: { type: "button" }, on: { click: function () { est.parado = false; est.falhas = 0; buscar(); } } }));
    if (op.sair && est.logado) ac.appendChild(h("button", { cls: "tl-bt-sec", text: "Sair", attrs: { type: "button" }, on: { click: sair } }));
    mostrarVista("v-estado");
  }
  function mostrarLogin() {
    if (!api() || !api().auth) { mostrarEstado("Login indisponível", "O módulo de autenticação não carregou nesta página."); return; }
    txt("l-erro", "");
    mostrarVista("v-login");
    setTimeout(function () { $("l-email").focus(); }, 30);
  }

  /* ── acesso ───────────────────────────────────────────────────── */
  function api() { return window.CAIXA_API || null; }
  function chamar(nome, dados, ms) { return api().chamar(nome, dados || {}, { timeoutMs: ms || 12000 }); }

  function chaveToken() { return "caixa_tl_t_" + (est.sessaoId || ""); }
  function lerToken() {
    var m = /(?:^#|[#&])t=([A-Za-z0-9_-]{16,256})/.exec(location.hash || "");
    if (m) {
      est.token = m[1];
      try { sessionStorage.setItem(chaveToken(), est.token); } catch (e) { /* sem storage: vale só nesta carga */ }
      // o telão fica projetado: o link de acesso não pode ficar legível na barra
      history.replaceState(null, "", location.pathname + location.search);
    } else {
      try { est.token = sessionStorage.getItem(chaveToken()) || null; } catch (e) { est.token = null; }
    }
  }
  function esquecerToken() {
    est.token = null;
    try { sessionStorage.removeItem(chaveToken()); } catch (e) { /* nada a limpar */ }
  }

  function aoMudarLogin(user) {
    est.logado = !!user;
    est.uid = user ? user.uid : null;
    $("b-sair").hidden = !user;
    if (!user) {
      est.papel = null;
      limparDados();
      if (est.token && est.sessaoId) return comecar();
      return mostrarLogin();
    }
    mostrarEstado("Verificando acesso…", "", { carregando: true });
    chamar("caixaAdmin", { acao: "eu" }).then(function (r) {
      est.papel = (r && r.papel) || null;
      if (!est.papel) {
        if (est.token && est.sessaoId) return comecar();
        return mostrarSemPapel(user.uid);
      }
      if (!est.sessaoId) return listarSessoes();
      comecar();
    }, function (e) {
      if (est.token && est.sessaoId) return comecar();
      mostrarEstado("Não foi possível verificar o acesso", (e && e.mensagem) || "Tente de novo em instantes.", { sair: true });
    });
  }
  function mostrarSemPapel(uid) {
    mostrarEstado("Acesso ainda não liberado", "Peça ao administrador para liberar este acesso.", { sair: true });
    var p = h("p", null, ["Seu identificador: ", h("span", { cls: "tl-uid", text: uid })]);
    $("e-texto").appendChild(p);
  }

  function entrar() {
    var a = api(), auth = a && a.auth;
    var email = $("l-email").value.trim(), senha = $("l-senha").value;
    if (!auth) return;
    if (!email || !senha) { txt("l-erro", "Informe e-mail e senha."); return; }
    txt("l-erro", "");
    $("l-bt").disabled = true;
    var SESSAO = (window.firebase && firebase.auth && firebase.auth.Auth && firebase.auth.Auth.Persistence) ?
      firebase.auth.Auth.Persistence.SESSION : "session";
    auth.setPersistence(SESSAO).then(function () {
      return auth.signInWithEmailAndPassword(email, senha);
    }).then(function () {
      // nada da conta fica no formulário: ao sair, o login reaparece no telão
      $("l-senha").value = ""; $("l-email").value = "";
    }, function (err) {
      var c = (err && err.code) || "";
      txt("l-erro", /too-many-requests/.test(c) ? "Muitas tentativas. Aguarde alguns minutos e tente de novo." :
        /network/.test(c) ? "Sem conexão. Confira a rede e tente de novo." : "E-mail ou senha não conferem.");
    }).then(function () { $("l-bt").disabled = false; });
  }
  function sair() {
    if (DEMO) { location.href = location.pathname + "?demo=1"; return; }
    var a = api();
    limparDados();
    if (a && a.auth) a.auth.signOut();
  }
  function limparDados() {
    // ao sair, nada do retrato anterior pode continuar na tela nem na memória
    est.parado = true;
    clearTimeout(est.timer);
    est.visao = est.exibida = null;
    est.assinatura = "";
    est.congelado = false; est.novidade = false;
    est.pendente = false; est.menuAberto = 0; clearTimeout(est.timerPendente);
    ABAS.forEach(function (a) { var p = $("painel-" + a.id); if (p) vazio(p); });
    ["k1-rot", "k1", "k1-sub", "k2", "k2-sub", "k3", "k3-sub", "t-info", "r-nota", "r-fonte", "r-versao", "t-hora", "t-anuncio",
      "de-titulo", "de-corpo", "dn-corpo", "dc-lista", "dc-total"].forEach(function (id) { if ($(id)) vazio($(id)); });
    txt("t-titulo", "Telão do diagnóstico");
    $("t-titulo").title = "";
    document.title = "Telão · Maturidade em Educação Corporativa · Caixa × Alun Business";
    fecharDialogos();
  }

  function listarSessoes() {
    mostrarVista("v-sessoes");
    txt("s-texto", "Carregando sessões…");
    var ul = $("s-lista");
    vazio(ul);
    chamar("caixaAdmin", { acao: "sessoes.listar" }).then(function (r) {
      var lista = Array.isArray(r) ? r : (r && (r.sessoes || r.itens)) || [];
      lista = lista.filter(function (s) { return s && s.id && s.status !== "arquivada"; });
      if (!lista.length) { txt("s-texto", "Nenhuma sessão disponível para a sua conta."); return; }
      txt("s-texto", "Selecione a sessão que vai para o telão.");
      lista.forEach(function (s) {
        var bt = h("button", { attrs: { type: "button" }, on: { click: function () { escolherSessao(s.id); } } }, [
          h("b", { text: s.titulo || s.id }),
          h("span", { text: [dataBR(s.data), s.status, s.demo ? "demonstração" : ""].filter(Boolean).join(" · ") })
        ]);
        ul.appendChild(h("li", null, [bt]));
      });
    }, function (e) {
      txt("s-texto", (e && e.mensagem) || "Não foi possível listar as sessões.");
    });
  }
  function escolherSessao(id) {
    if (!/^[A-Za-z0-9_-]{3,64}$/.test(id)) return;
    est.sessaoId = id;
    url.searchParams.set("sessao", id);
    history.replaceState(null, "", url.pathname + "?" + url.searchParams.toString());
    comecar();
  }

  /* ── busca periódica ──────────────────────────────────────────── */
  function comecar() {
    if (!est.sessaoId) {
      mostrarEstado("Link incompleto", "Falta indicar a sessão no endereço (?sessao=…). Peça o link de projeção ao administrador.");
      return;
    }
    est.parado = false;
    if (!est.exibida) mostrarEstado("Carregando o painel…", "", { carregando: true });
    buscar();
  }
  function agendar(ms) { clearTimeout(est.timer); if (!est.parado) est.timer = setTimeout(buscar, ms); }
  function buscar() {
    clearTimeout(est.timer);
    if (est.parado) return;
    // pedido no meio de outro (ex.: logo após trocar o modo): a resposta em
    // voo é anterior à mudança, então busca de novo assim que ela chegar
    if (est.emVoo) { est.rebuscar = true; return; }
    est.emVoo = true;
    var p;
    if (DEMO) p = obterDemo();
    else {
      // projecao: true — o telão é projeção mesmo aberto com conta admin; o
      // servidor então omite "em andamento" (dado de operação, PRD RF-06 A).
      var dados = { sessaoId: est.sessaoId, projecao: true };
      if (est.token) dados.token = est.token;
      p = chamar("caixaPainel", dados, 10000);
    }
    function depois() { if (est.rebuscar && !est.parado) { est.rebuscar = false; buscar(); } }
    p.then(function (v) { est.emVoo = false; aoReceber(v); depois(); }, function (e) { est.emVoo = false; aoFalhar(e); depois(); });
  }
  function valida(v) {
    return v && typeof v === "object" && v.sessao && Array.isArray(v.escolas) && v.pulso && v.benchmark &&
      Array.isArray(v.benchmark.series) && v.dimensoes && v.roi && v.recomendacoes;
  }
  function aoReceber(v) {
    if (est.parado) return; // chegou depois de sair
    if (!valida(v)) { aoFalhar({ codigo: "internal" }); return; }
    est.falhas = 0;
    est.conexao = "ao-vivo";
    est.ultimaOk = new Date();
    // Assinatura sem `atualizadoEm` (o motor carimba a hora a cada cálculo):
    // com ele, todo poll redesenharia a tela — piscando, fechando dica e
    // tirando o foco — mesmo sem nenhum dado novo.
    var semHora = {};
    Object.keys(v).forEach(function (k) { if (k !== "atualizadoEm") semHora[k] = v[k]; });
    var assin = JSON.stringify(semHora);
    var mudou = assin !== est.assinatura;
    est.visao = v;
    est.assinatura = assin;
    if (!est.exibida) {
      est.exibida = v;
      mostrarVista("v-telao");
      renderTudo();
    } else if (est.congelado) {
      if (mudou) est.novidade = true;
    } else if (mudou) {
      trocarExibida();
    }
    atualizarStatus();
    agendar(INTERVALO);
  }
  // O foco num <select> fechado não adia nada: renderPainel devolve o foco ao
  // select recriado pelo id. Só o menu aberto (marcado por mousedown ou tecla
  // que abre o menu, e desmarcado por change/Esc/Tab) segura o retrato, e por
  // no máximo MENU_MAX.
  function menuProvavelAberto() {
    var a = document.activeElement;
    return !!(a && a.tagName === "SELECT" && $("paineis").contains(a) && est.menuAberto && Date.now() - est.menuAberto < MENU_MAX);
  }
  function trocarExibida(forcar) {
    // troca de modo (nominal ↔ anônimo) nunca espera: nome de escola não
    // pode continuar projetado depois de voltar ao anônimo
    var trocouModo = !!(est.exibida && est.visao && est.exibida.sessao.modo !== est.visao.sessao.modo);
    if (!forcar && !trocouModo && menuProvavelAberto()) {
      est.pendente = true;
      clearTimeout(est.timerPendente);
      est.timerPendente = setTimeout(function () {
        if (est.pendente && !est.congelado && !est.parado) trocarExibida(true);
      }, Math.max(50, est.menuAberto + MENU_MAX - Date.now()));
      atualizarStatus();
      return;
    }
    clearTimeout(est.timerPendente);
    est.pendente = false;
    est.menuAberto = 0;
    est.exibida = est.visao;
    if (trocouModo) { fecharDialogos(); est.escolaAberta = null; }
    renderTudo();
    atualizarStatus();
  }
  // Depois de escolher num select do painel: se havia retrato esperando o
  // menu fechar, ele entra agora junto com a escolha.
  function escolheu() {
    est.menuAberto = 0;
    if (est.pendente && !est.congelado) trocarExibida(true);
    else renderPainel();
  }
  function aoFalhar(e) {
    if (est.parado) return;
    var cod = (e && e.codigo) || "";
    if (cod === "unauthenticated" || cod === "permission-denied") {
      est.parado = true;
      limparDados();
      if (est.token && !est.logado) {
        esquecerToken();
        return mostrarEstado("Link de projeção expirado ou revogado", "Peça um novo link de projeção ao administrador ou entre com uma conta autorizada.", { entrar: true });
      }
      if (!est.logado) return mostrarLogin();
      return mostrarEstado("Sem acesso a esta sessão", "Sua conta não tem permissão para o painel desta sessão.", { sair: true });
    }
    if (cod === "not-found" || cod === "invalid-argument") {
      est.parado = true;
      limparDados();
      return mostrarEstado("Sessão não encontrada", "Confira o endereço do telão ou peça um novo link de projeção.", { sair: true });
    }
    est.falhas++;
    if (est.exibida) est.conexao = "interrompida";
    else if (est.falhas >= 2) mostrarEstado("Sem conexão com o painel", "Tentando de novo automaticamente…", { carregando: true, tentar: true });
    atualizarStatus();
    agendar(RECUO[Math.min(est.falhas - 1, RECUO.length - 1)]);
  }

  function atualizarStatus() {
    var el = $("t-vivo"), estado, t;
    if (est.congelado) {
      estado = "congelado";
      t = "Congelado" + (est.congeladoEm ? " às " + hora(est.congeladoEm) : "") + (est.novidade ? " · há dados novos" : "");
    } else if (est.conexao === "ao-vivo") { estado = "ao-vivo"; t = "Ao vivo" + (est.pendente ? " · há dados novos" : ""); }
    else if (est.conexao === "interrompida") { estado = "interrompida"; t = "Atualização temporariamente interrompida"; }
    else { estado = "conectando"; t = "Conectando…"; }
    if (el.dataset.estado !== estado) el.dataset.estado = estado;
    txt("t-vivo", t);
    txt("t-hora", est.ultimaOk ? "Última atualização " + hora(est.ultimaOk) : "");
  }

  /* ── congelar ─────────────────────────────────────────────────── */
  function alternarCongelar() {
    if (!est.exibida) return;
    if (est.congelado) {
      est.congelado = false; est.novidade = false; est.congeladoEm = null;
      if (est.visao && est.visao !== est.exibida) { est.exibida = est.visao; renderTudo(); }
      buscar(); // busca agora em vez de esperar o próximo ciclo
    } else {
      est.congelado = true;
      est.congeladoEm = new Date();
      // retrato que esperava o menu fechar: fica como "há dados novos"
      if (est.pendente) { est.pendente = false; clearTimeout(est.timerPendente); est.novidade = true; }
    }
    var b = $("b-congelar");
    b.textContent = est.congelado ? "Voltar ao vivo" : "Congelar";
    b.setAttribute("aria-pressed", est.congelado ? "true" : "false");
    atualizarStatus();
  }

  /* ── modo anônimo / nominal ───────────────────────────────────── */
  function modoAtual() { return V() && V().sessao.modo === "nominal" ? "nominal" : "anonimo"; }
  function pedirModo() {
    if (!est.exibida || !(est.logado || DEMO)) return;
    var novo = modoAtual() === "nominal" ? "anonimo" : "nominal";
    txt("dm-titulo", novo === "nominal" ? "Mostrar o nome das escolas?" : "Voltar ao modo anônimo?");
    txt("dm-texto", novo === "nominal" ?
      "No modo nominal o telão passa a mostrar o nome de cada escola. Nenhum nome ou e-mail de participante é exibido, mas em escolas com poucas respostas os números da escola podem refletir as percepções de uma única pessoa. Só confirme se a exibição nominal estiver autorizada para esta sessão." :
      "As escolas voltam a aparecer por código (Escola A, Escola B…), sem o nome.");
    txt("dm-erro", "");
    $("dm-ok").disabled = false;
    $("dm-ok").dataset.modo = novo;
    $("dlg-modo").showModal();
  }
  function confirmarModo() {
    var novo = $("dm-ok").dataset.modo;
    $("dm-ok").disabled = true;
    var p = DEMO ? Promise.resolve(est.demoModo = novo) :
      chamar("caixaAdmin", { acao: "painel.modo", dados: { sessaoId: est.sessaoId, modo: novo, confirmacao: true } });
    p.then(function () {
      $("dlg-modo").close();
      // quem pediu a troca quer ver o resultado: sai do congelamento
      if (est.congelado) alternarCongelar(); else buscar();
    }, function (e) {
      $("dm-ok").disabled = false;
      var c = (e && e.codigo) || "";
      txt("dm-erro", c === "failed-precondition" || c === "permission-denied" ?
        "O modo nominal não está autorizado para esta sessão ou para a sua conta." :
        ((e && e.mensagem) || "Não foi possível alterar o modo agora."));
    });
  }

  /* ── abas ─────────────────────────────────────────────────────── */
  function montarAbas() {
    var nav = $("abas"), pn = $("paineis");
    ABAS.forEach(function (a, i) {
      nav.appendChild(h("button", {
        cls: "tl-aba", attrs: { type: "button", role: "tab", id: "aba-" + a.id, "aria-controls": "painel-" + a.id,
          "aria-selected": i === est.aba ? "true" : "false", tabindex: i === est.aba ? "0" : "-1", title: "Tecla " + (i + 1) },
        on: { click: function () { irAba(i, true); } }
      }, [h("span", { cls: "tl-aba-k", text: a.letra, attrs: { "aria-hidden": "true" } }), a.nome]));
      var sec = h("section", { cls: "tl-painel", attrs: { role: "tabpanel", id: "painel-" + a.id, "aria-labelledby": "aba-" + a.id, tabindex: "-1" } });
      sec.hidden = i !== est.aba;
      pn.appendChild(sec);
    });
  }
  function irAba(i, foco) {
    var n = ABAS.length;
    i = ((i % n) + n) % n;
    var abaComFoco = document.activeElement && document.activeElement.getAttribute("role") === "tab";
    est.aba = i;
    G.esconderTip();
    ABAS.forEach(function (a, j) {
      var b = $("aba-" + a.id);
      b.setAttribute("aria-selected", j === i ? "true" : "false");
      b.setAttribute("tabindex", j === i ? "0" : "-1");
      var p = $("painel-" + a.id);
      if (p) p.hidden = j !== i;
    });
    if (est.exibida) { renderRodape(); renderPainel(); }
    if (foco && abaComFoco) $("aba-" + ABAS[i].id).focus();
  }

  /* ── desenho geral ────────────────────────────────────────────── */
  // O rodapé vem ANTES do painel: a nota muda de aba para aba e pode mudar
  // de altura; o painel mede a área que sobra para caber sem rolagem.
  function renderTudo() {
    if (!est.exibida) return;
    renderCabecalho();
    renderKpis();
    renderRodape();
    renderPainel();
  }
  function renderCabecalho() {
    var s = V().sessao;
    txt("t-titulo", s.titulo || "Sessão");
    $("t-titulo").title = G.limpo(s.titulo || "");
    txt("t-info", [dataBR(s.data), s.status === "encerrada" ? "coleta encerrada" : s.status === "aberta" ? "coleta aberta" :
      s.status === "rascunho" ? "sessão em rascunho" : s.status].filter(Boolean).join(" · "));
    document.title = G.limpo(s.titulo || "Telão") + " · Telão · Caixa × Alun Business";
    $("t-demo").hidden = !s.demo;
    $("t-local").hidden = !DEMO;
    var rot = modoAtual() === "nominal" ? "Modo nominal" : "Modo anônimo";
    var podeAlternar = est.logado || DEMO;
    $("b-modo").hidden = !podeAlternar;
    $("t-modo-fixo").hidden = podeAlternar;
    txt("b-modo", rot);
    // sessão sem autorização de nominal: o botão fica, desabilitado e explicado
    var bloqueado = s.nominalPermitido === false && modoAtual() === "anonimo";
    $("b-modo").disabled = bloqueado;
    $("b-modo").title = bloqueado ? "O modo nominal não foi autorizado para esta sessão" : "Alternar com confirmação";
    $("b-modo").setAttribute("aria-label", rot + (bloqueado ? ". Modo nominal não autorizado nesta sessão" :
      ". Alternar para " + (modoAtual() === "nominal" ? "anônimo" : "nominal")));
    txt("t-modo-fixo", rot);
  }
  function renderKpis() {
    var p = V().pulso || {};
    txt("k1-rot", maiuscula(p.rotuloRespostas || "respostas válidas"));
    txt("k1", p.respostas == null ? "—" : G.num(p.respostas));
    txt("k1-sub", p.respostas == null ? msgCaixaNula().toLowerCase() : (p.meta && p.meta.valor ? "meta " + G.num(p.meta.valor) : ""));
    txt("k2", p.escolasComRespostas == null ? "—" : G.num(p.escolasComRespostas));
    txt("k2-sub", "de " + G.num(p.escolasConfiguradas || 0) + " configuradas");
    txt("k3", p.media == null ? "—" : med(p.media));
    trocarNos($("k3-sub"), p.media == null ? [msgCaixaNula()] : ["Nível " + p.nivel + " · ", nomeComOriginal(p.nivel)]);
  }
  function roiNumerico() { var r = V() && V().roi; return !!(r && r.modelo && r.modelo.numerico); }
  function renderRodape() {
    if (!V()) return;
    var aba = ABAS[est.aba].id;
    var nota = aba === "pulso" ? notaPulso() : aba === "escolas" ? notaEscolas() : aba === "dimensoes" ? notaDimensoes() : NOTA_ABA[aba];
    if (aba === "valor") {
      var m = (V().roi && V().roi.modelo) || {};
      nota = roiNumerico() ? NOTA_VALOR_NUMERICO : (m.aviso ? m.aviso + ". " : "") + nota;
    }
    txt("r-nota", nota);
    var mm = modeloMat();
    txt("r-fonte", mm && mm.fonte ? mm.fonte : "");
    var ve = V().versoes || {};
    var b = ve.benchmarks || {};
    txt("r-versao", ["rev. " + (V().revisao != null ? V().revisao : "—"), ve.questionario, ve.pontuacao, ve.praticas, ve.recomendacao,
      b.br, b.eua, ve.roi].filter(Boolean).join(" · "));
    $("r-versao").title = "Revisão dos dados e versões de questionário, pontuação, práticas, recomendação, benchmarks e ROI: " + $("r-versao").textContent;
  }

  function painelAtual() { return $("painel-" + ABAS[est.aba].id); }
  function renderPainel() {
    var p = painelAtual();
    if (!p || !est.exibida) return;
    // Foco a devolver depois do redesenho: pelo id (controles) ou pela chave
    // estável data-foco (nós do SVG, que não têm id). Sem isso, cada retrato
    // novo jogaria o foco do teclado para o <body>.
    var ativo = document.activeElement, foco = null, focoDado = null;
    if (ativo && ativo !== p && p.contains(ativo)) {
      foco = ativo.id || null;
      if (!foco && ativo.getAttribute) focoDado = ativo.getAttribute("data-foco");
    }
    G.esconderTip();
    vazio(p);
    var id = ABAS[est.aba].id;
    try {
      ({ pulso: renderPulso, benchmark: renderBenchmark, escolas: renderEscolas, dimensoes: renderDimensoes,
        valor: renderValor, passos: renderPassos })[id](p);
    } catch (err) {
      // um defeito de desenho não pode derrubar o telão inteiro
      vazio(p);
      p.appendChild(h("div", { cls: "tl-vazio", text: "Não foi possível desenhar esta análise. As outras abas continuam disponíveis." }));
      if (window.console) console.error("[telão] falha ao desenhar a aba " + id, err && err.message);
    }
    Array.prototype.forEach.call(p.querySelectorAll(".tl-modo-tabela:not([data-ajuste=proprio])"), caberTabela);
    // botão de página/vista que ficou desabilitado na ponta (◀ na primeira,
    // ▶ na última) não recebe foco: vai para o par dele, senão o foco cairia
    // no <body>
    var par = foco && $(foco) && $(foco).disabled ? foco.replace(/^(pg-|e-)(ant|prox)/, function (x, a, b) { return a + (b === "ant" ? "prox" : "ant"); }) : null;
    if (par && $(par) && !$(par).disabled) foco = par;
    if (foco && $(foco)) $(foco).focus();
    else if (focoDado) {
      var alvo = p.querySelector('[data-foco="' + (window.CSS && CSS.escape ? CSS.escape(focoDado) : focoDado.replace(/["\\]/g, "\\$&")) + '"]');
      if (alvo) alvo.focus();
    }
  }
  // Modo tabela: começa maior (é um telão; sobra altura com poucas linhas) e
  // encolhe até caber, sem passar do piso de 12 px (0,8rem × 0,94). Se ainda
  // assim sobrar, a área rola e entra na ordem de tabulação (região rolável
  // precisa de teclado). Devolve true quando coube sem rolar. A tabela da
  // escada faz o próprio ajuste (data-ajuste="proprio"), igual em todas as
  // páginas, e fica de fora da passada geral do renderPainel.
  var K_TAB_MAX = 1.3, K_TAB_MIN = 0.937, K_TAB_PASSO = 0.04;
  function escalaTabela(t, k) { t.style.fontSize = (0.8 * k).toFixed(3) + "rem"; }
  function sobraTabela(g) { return g.scrollHeight > g.clientHeight || g.scrollWidth > g.clientWidth + 1; }
  // maior escala em que a tabela cabe sem rolar; null se nem no piso couber
  // (a tabela fica no piso)
  function kQueCabe(g) {
    var t = g.querySelector(".tl-tabela");
    if (!t) return K_TAB_MAX;
    for (var k = K_TAB_MAX; k >= K_TAB_MIN; k -= K_TAB_PASSO) {
      escalaTabela(t, k);
      if (!sobraTabela(g)) return k;
    }
    return null;
  }
  function marcarRolavel(g) {
    var cap = g.querySelector(".tl-tabela caption");
    g.setAttribute("tabindex", "0");
    g.setAttribute("data-foco", "tabela");
    g.setAttribute("role", "region");
    g.setAttribute("aria-label", (cap ? cap.textContent : "Tabela") + " (role para ver tudo)");
  }
  function caberTabela(g) {
    ["tabindex", "data-foco", "role", "aria-label"].forEach(function (a) { g.removeAttribute(a); });
    if (kQueCabe(g) != null) return true;
    marcarRolavel(g);
    return false;
  }

  // Linha de controles padrão + figura com gráfico/tabela + resumo.
  function botaoTabela(chave) {
    var on = !!est.tabela[chave];
    return h("button", { cls: "tl-bt-sec", attrs: { type: "button", id: "bt-tab-" + chave, "aria-pressed": on ? "true" : "false", title: "Atalho: T" },
      text: on ? "Ver gráfico" : "Ver tabela", on: { click: function () { alternarTabela(); } } });
  }
  function alternarTabela() {
    var id = ABAS[est.aba].id;
    if (id === "pulso" || id === "passos") return;
    if (id === "valor" && est.subE !== "escada") return;
    est.tabela[id] = !est.tabela[id];
    if (id === "valor") est.pag.escada = 0; // a tabela da escada abre na 1ª página
    renderPainel();
    var b = $("bt-tab-" + id);
    if (b) b.focus();
  }
  function figura(painel, resumo) {
    var g = h("div", { cls: "tl-grafico" });
    // legenda com espaço reservado: a área do gráfico é medida antes do texto
    // final, e a linha da legenda não pode roubar altura depois disso
    var cap = h("figcaption", { cls: "tl-resumo", text: resumo || "\u00a0" });
    var fig = h("figure", { cls: "tl-fig" }, [g, cap]);
    painel.appendChild(fig);
    return { fig: fig, g: g, cap: cap };
  }
  function paginador(chave, total) {
    var por = est.porPagina[chave], paginas = Math.max(1, Math.ceil(total / por));
    if (est.pag[chave] > paginas - 1) est.pag[chave] = paginas - 1;
    if (est.pag[chave] < 0) est.pag[chave] = 0;
    var atual = est.pag[chave];
    if (paginas <= 1) return h("span", { cls: "tl-pag" }, [h("span", { text: total + (total === 1 ? " escola" : " escolas") })]);
    return h("span", { cls: "tl-pag", attrs: { role: "group", "aria-label": "Páginas" } }, [
      h("button", { cls: "tl-bt-sec", text: "◀", attrs: { type: "button", id: "pg-ant-" + chave, "aria-label": "Página anterior", title: "Page Up", disabled: atual === 0 }, on: { click: function () { paginar(-1); } } }),
      h("span", { text: "Página " + (atual + 1) + " de " + paginas, attrs: { "aria-live": "polite" } }),
      h("button", { cls: "tl-bt-sec", text: "▶", attrs: { type: "button", id: "pg-prox-" + chave, "aria-label": "Próxima página", title: "Page Down", disabled: atual >= paginas - 1 }, on: { click: function () { paginar(1); } } })
    ]);
  }
  function paginar(d) {
    var id = ABAS[est.aba].id;
    if (id === "valor") { paginarEscada(d); return; }
    if (id !== "escolas" && id !== "dimensoes") return;
    est.pag[id] += d;
    renderPainel();
  }
  // Páginas da tabela da escada (E › Escada de valor › tabela). Devolve
  // false fora dela ou na ponta: aí Page Up/Down seguem para a vista vizinha.
  function paginarEscada(d) {
    if (!est.exibida || ABAS[est.aba].id !== "valor" || est.subE !== "escada" || !est.tabela.valor) return false;
    var paginas = Math.max(1, Math.ceil(escolasEscada().length / est.porPagina.escada));
    var j = Math.min(est.pag.escada, paginas - 1) + d;
    if (j < 0 || j > paginas - 1) return false;
    est.pag.escada = j;
    renderPainel();
    // o painel é recriado: o anúncio fica na região fixa
    txt("t-anuncio", "Tabela da escada de valor: página " + (j + 1) + " de " + paginas);
    return true;
  }
  // Escolas por página no telão: 8 a 10, conforme a altura disponível. Com
  // nome que não cabe numa linha (modo nominal, nomes longos), a linha fica
  // mais alta para quebrar sem cortar e a página aceita até 6 escolas — o
  // PRD pede páginas de ATÉ 8–10 e nenhum nome relevante truncado.
  function calcularPorPagina(alturaPx, linhaRem, minimo) {
    var fs = G.base();
    return Math.max(minimo || 8, Math.min(10, Math.floor(alturaPx / (linhaRem * fs))));
  }
  function algumNomeLongo(larg, fs, peso) {
    return ((V() && V().escolas) || []).some(function (e) { return G.medir(e.rotulo, fs, peso) > larg; });
  }

  /* ══ A · Pulso ao vivo ════════════════════════════════════════════ */
  function tile(rot, val, sub, cls) {
    return h("div", { cls: "tl-tile" + (cls ? " " + cls : "") }, [
      h("span", { cls: "tl-tile-rot", text: rot }),
      val, sub ? h("span", { cls: "tl-tile-sub", text: sub }) : null
    ]);
  }
  function renderPulso(painel) {
    var v = V(), p = v.pulso || {};
    var wrap = h("div", { cls: "tl-pulso" });
    var tiles = h("div", { cls: "tl-tiles" });

    var vResp = h("b", { cls: "tl-tile-val tl-heroi", text: p.respostas == null ? "—" : G.num(p.respostas) });
    tiles.appendChild(tile(maiuscula(p.rotuloRespostas || "respostas válidas"), vResp,
      p.respostas == null ? msgCaixaNula() : (v.sessao.status === "aberta" ? "coleta em andamento" : "coleta encerrada")));

    tiles.appendChild(tile("Escolas com respostas",
      h("b", { cls: "tl-tile-val" }, [G.num(p.escolasComRespostas || 0), h("small", { text: "de " + G.num(p.escolasConfiguradas || 0) })]),
      "escolas configuradas nesta sessão"));

    if (p.meta && p.meta.valor) {
      // progresso = respostas / meta (fração; passa de 1 quando a meta é batida).
      // Nulo só por defesa contra visão malformada.
      var prog = p.meta.progresso == null ? null : Number(p.meta.progresso);
      if (prog != null && !isFinite(prog)) prog = null;
      var medidor = null;
      if (prog != null) {
        var i = h("i");
        i.style.width = Math.max(0, Math.min(100, prog * 100)) + "%";
        medidor = h("div", { cls: "tl-medidor", attrs: { role: "img", "aria-label": "Progresso da meta: " + G.pct(prog * 100) } }, [i]);
      }
      var t = tile("Meta de público", h("b", { cls: "tl-tile-val" }, [prog != null ? G.pct(prog * 100) : "—", h("small", { text: "de " + G.num(p.meta.valor) })]), null);
      if (medidor) t.appendChild(medidor);
      tiles.appendChild(t);
    }
    if (p.emAndamento != null) {
      tiles.appendChild(tile("Em andamento agora", h("b", { cls: "tl-tile-val", text: G.num(p.emAndamento) }),
        "visível só para administração · rascunhos não entram nos resultados", "tl-tile-adm"));
    }
    wrap.appendChild(tiles);

    var f = h("figure", { cls: "tl-fig" });
    var titulo = h("div", { cls: "tl-ctl" }, [h("strong", { text: "Maturidade média da Caixa (escala 1–4)" }),
      p.cobertura ? h("span", { text: "base: " + qtd(p.cobertura.n, "resposta", "respostas") + " em " + qtd(p.cobertura.escolas, "escola", "escolas") }) : null]);
    var g = h("div", { cls: "tl-grafico" });
    // média com peso igual por escola: sempre rotulada à parte, nunca no lugar da ponderada
    if (p.media != null && p.mediaIgualitaria && p.mediaIgualitaria.valor != null) {
      titulo.appendChild(h("span", { cls: "tl-notas", text: (p.mediaIgualitaria.rotulo || "Média das escolas (peso igual por escola)") + ": " +
        med(p.mediaIgualitaria.valor) + " em " + qtd(p.mediaIgualitaria.escolas, "escola", "escolas") + " — referência à parte" +
        (p.desvioPadrao != null ? " · desvio padrão das médias individuais: " + G.num(p.desvioPadrao, 2) : "") }));
    }
    var resumo = p.media == null ? msgCaixaNula() + ": a média da Caixa aparece com a primeira resposta válida." :
      "Média " + med(p.media) + " — nível " + p.nivel + " (" + nomeNivel(p.nivel) + ")" +
      (p.cobertura ? ", com base em " + qtd(p.cobertura.n, "resposta", "respostas") + " de " + qtd(p.cobertura.escolas, "escola", "escolas") + "." : ".") +
      " Média ponderada pelo número de respostas." + (G.comPesos(E()) ? " " + NOTA_PESOS + "." : "");
    f.appendChild(titulo);
    f.appendChild(g);
    f.appendChild(h("figcaption", { cls: "tl-resumo", text: resumo }));
    wrap.appendChild(f);
    painel.appendChild(wrap);
    G.regua(g, { media: p.media, niveis: v.niveis, coresVar: NIVEL_VAR, mensagem: msgCaixaNula(), escala: E(),
      aria: "Régua de maturidade de 1 a 4. " + resumo });
  }

  /* ══ B · Benchmark Brasil × EUA × Caixa ═══════════════════════════ */
  function serieDoBench(se) {
    var extra;
    if (se.id === "caixa") extra = Array.isArray(se.percentuais) ? "n = " + G.num(se.n) : msgCaixaNula().toLowerCase() + " — sem coluna";
    else if (!Array.isArray(se.percentuais)) extra = "referência indisponível";
    else extra = se.n != null ? "n = " + G.num(se.n) : "n não informado";
    return { id: se.id, rotulo: se.rotulo, curto: SERIE_CURTO[se.id] || se.id, corVar: SERIE_VAR[se.id] || SERIE_VAR.escola,
      valores: Array.isArray(se.percentuais) ? se.percentuais : null, contagens: Array.isArray(se.contagens) ? se.contagens : null, extra: extra,
      modeloOrigem: se.modeloOrigem || null };
  }
  function renderBenchmark(painel) {
    var v = V(), b = v.benchmark;
    var porEscola = b.porEscola || {};
    var chaves = elegiveis().map(function (e) { return e.chave; }).filter(function (k) { return porEscola[k]; });
    if (est.benchEscola && chaves.indexOf(est.benchEscola) < 0) est.benchEscola = "";

    var sel = h("select", { attrs: { id: "b-escola" }, on: { change: function () { est.benchEscola = this.value; escolheu(); } } });
    sel.appendChild(h("option", { text: "— nenhuma —", attrs: { value: "" } }));
    chaves.forEach(function (k) {
      var o = h("option", { text: rotuloEscola(k) + " (n = " + G.num(porEscola[k].n) + ")", attrs: { value: k } });
      if (k === est.benchEscola) o.selected = true;
      sel.appendChild(o);
    });
    if (!chaves.length) sel.disabled = true;
    painel.appendChild(h("div", { cls: "tl-ctl" }, [
      h("label", { text: "Comparar também com uma escola", attrs: { "for": "b-escola" } }), sel,
      h("span", { cls: "tl-esp" }), botaoTabela("benchmark")
    ]));

    var series = b.series.map(serieDoBench);
    if (est.benchEscola) {
      var pe = porEscola[est.benchEscola], rot = rotuloEscola(est.benchEscola);
      series.push({ id: "escola", rotulo: rot + " — percepções de participantes", curto: G.medir(rot, 12) < 70 ? rot : "Escola",
        corVar: SERIE_VAR.escola, valores: pe.percentuais, contagens: pe.contagens, extra: "n = " + G.num(pe.n) });
    }
    var bench = h("div", { cls: "tl-bench" });
    painel.appendChild(bench);
    var cx = series.filter(function (s) { return s.id === "caixa"; })[0];
    var br = series.filter(function (s) { return s.id === "br"; })[0];
    var eua = series.filter(function (s) { return s.id === "eua"; })[0];
    var ag = b.agrupado || {};
    // Referência sem dados na sessão fica fora da frase: "Caixa − null"
    // daria o próprio percentual da Caixa como diferença.
    var refsAlto = [["br", "Brasil", "ao Brasil"], ["eua", "referência EUA", "à referência EUA"]].filter(function (r) {
      return ag.alto && ag.alto[r[0]] != null && isFinite(ag.alto[r[0]]);
    });
    var resumo = cx && cx.valores && ag.alto && ag.alto.caixa != null ?
      "Níveis 3 + 4: Caixa " + G.pct(ag.alto.caixa) + refsAlto.map(function (r, i) { return (i === refsAlto.length - 1 ? " e " : ", ") + r[1] + " " + G.pct(ag.alto[r[0]]); }).join("") +
      (refsAlto.length ? " (" + refsAlto.map(function (r) { return G.pp(ag.alto.caixa - ag.alto[r[0]]) + " em relação " + r[2]; }).join("; ") + ")." : ".") :
      "Caixa: " + msgCaixaNula().toLowerCase() + ". Brasil e referência EUA aparecem como contexto.";

    var col = h("div", { attrs: { style: "min-height:0;display:flex;flex-direction:column" } });
    bench.appendChild(col);
    var f = figura(col, resumo);
    if (est.tabela.benchmark) {
      f.g.classList.add("tl-modo-tabela");
      var cols = [{ rotulo: "Nível" }].concat(series.map(function (s) { return { rotulo: s.rotulo + (s.extra ? " (" + s.extra + ")" : ""), num: true }; }));
      var linhas = [1, 2, 3, 4].map(function (n) {
        var o = originalNivel(n);
        return [n + " · " + nomeNivel(n) + (o ? " (" + o + ")" : "")].concat(series.map(function (s) {
          if (!s.valores) return "—";
          return G.pct(s.valores[n - 1]) + (s.contagens ? " (" + G.num(s.contagens[n - 1]) + ")" : "");
        }));
      });
      [["Níveis 1 + 2", 0, 1], ["Níveis 3 + 4", 2, 3]].forEach(function (gr) {
        linhas.push([gr[0]].concat(series.map(function (s) { return s.valores ? G.pct(s.valores[gr[1]] + s.valores[gr[2]]) : "—"; })));
      });
      var temOrigem = series.some(function (s) { return s.modeloOrigem; });
      if (temOrigem) {
        linhas.push(["Modelo de origem"].concat(series.map(function (s) { return s.modeloOrigem || "—"; })));
      }
      var tabB = G.tabela({ legenda: "Distribuição por nível (% de cada série; contagens entre parênteses quando conhecidas). Comparação pelo número do nível.", colunas: cols, linhas: linhas });
      // a linha de origem é texto longo numa coluna numérica: precisa quebrar
      if (temOrigem) tabB.tBodies[0].lastChild.classList.add("tl-linha-texto");
      f.g.appendChild(tabB);
    } else {
      // número + nome 2026 no eixo (quebra em duas linhas se preciso); o
      // original vai embaixo, menor — os benchmarks usam outra nomenclatura,
      // então o número é a chave da comparação
      var cats = [1, 2, 3, 4].map(function (n) { return { rotulo: n + " · " + nomeNivel(n), sub: originalNivel(n), subLang: "en" }; });
      G.colunasAgrupadas(f.g, { titulo: "Distribuição por nível: " + series.map(function (s) { return s.rotulo; }).join(", "), categorias: cats, series: series, agrupar: true });
    }

    // lateral: ênfase N1+N2 × N3+N4 e notas visíveis sem passar o mouse
    var lado = h("aside", { cls: "tl-lado", attrs: { "aria-label": "Níveis agrupados e notas" } });
    var agBox = h("div", { cls: "tl-agrup" });
    [["Níveis 1 + 2", "baixo", 0, 1], ["Níveis 3 + 4", "alto", 2, 3]].forEach(function (gr) {
      var sec = h("section", null, [h("h3", { text: gr[0] })]);
      var vals = ag[gr[1]] || {};
      series.forEach(function (s) {
        var val = s.id === "escola" ? (s.valores ? s.valores[gr[2]] + s.valores[gr[3]] : null) : vals[s.id];
        if (s.id !== "escola" && val == null && s.valores) val = s.valores[gr[2]] + s.valores[gr[3]];
        var sw = h("span", { cls: "tl-sw", attrs: { "aria-hidden": "true" } });
        sw.style.background = G.cor(s.corVar);
        var tr = h("div", { cls: "tl-ag-tr", attrs: { "aria-hidden": "true" } });
        if (val != null) { var i = h("i"); i.style.width = Math.max(0, Math.min(100, val)) + "%"; i.style.background = G.cor(s.corVar); tr.appendChild(i); }
        sec.appendChild(h("div", { cls: "tl-ag-l" }, [sw, h("span", { cls: "tl-ag-n", text: s.id === "escola" ? s.curto : SERIE_CURTO[s.id] || s.rotulo }), tr,
          h("span", { cls: "tl-ag-v" + (val == null ? " tl-ag-vazio" : ""), text: val == null ? "aguard." : G.pct(val) })]));
      });
      var difs = [["br", "Brasil"], ["eua", "EUA"]].filter(function (r) { return vals[r[0]] != null && isFinite(vals[r[0]]); });
      if (vals.caixa != null && difs.length) {
        sec.appendChild(h("p", { cls: "tl-ag-dif", text: difs.map(function (r) { return "Caixa − " + r[1] + ": " + G.pp(vals.caixa - vals[r[0]]); }).join(" · ") }));
      }
      agBox.appendChild(sec);
    });
    lado.appendChild(agBox);

    var notas = h("div", { cls: "tl-notas-b" }, [h("h3", { text: "Notas" })]);
    // Nota de modelo em destaque, antes das outras: diz de onde vêm as
    // referências e que a comparação é contextual. Ela também pode vir
    // dentro de `notas`; aqui aparece uma vez só.
    if (b.notaModelo) notas.appendChild(h("p", { cls: "tl-nota-modelo", text: b.notaModelo }));
    var ul = h("ul");
    // As notas da VISAO já trazem as fontes de Brasil e EUA; a nota de
    // cada série só entra se não houver lista geral (sem repetir a mesma coisa).
    if (!(b.notas || []).length) b.series.forEach(function (s) { if (s.nota) ul.appendChild(h("li", null, [h("b", { text: (SERIE_CURTO[s.id] || s.rotulo) + ": " }), s.nota])); });
    (b.notas || []).forEach(function (n) { if (n !== b.notaModelo) ul.appendChild(h("li", { text: n })); });
    if (est.benchEscola) ul.appendChild(h("li", { text: "A escola é comparada pela distribuição das próprias respostas (n próprio); denominadores não se misturam." }));
    notas.appendChild(ul);
    lado.appendChild(notas);
    bench.appendChild(lado);
    ajustar(lado); // notas sempre visíveis sem passar o mouse: encolhe antes de cortar
  }

  /* ══ C · Maturidade por escola ════════════════════════════════════ */
  function ordenarEscolas(lista) {
    if (est.ordem === "padrao") return lista;
    var idx = function (e) { return V().escolas.indexOf(e); };
    var eleg = lista.filter(function (e) { return e.status === "elegivel"; });
    var resto = lista.filter(function (e) { return e.status !== "elegivel"; });
    eleg.sort(est.ordem === "maturidade" ?
      function (a, b) { return (b.media - a.media) || (idx(a) - idx(b)); } :
      function (a, b) { return (b.n - a.n) || (idx(a) - idx(b)); });
    return eleg.concat(resto);
  }
  function partesDist(e) {
    var d = e.distribuicao;
    return [0, 1, 2, 3].map(function (i) {
      return { valor: d.percentuais[i], contagem: d.contagens ? d.contagens[i] : null, rotulo: "Nível " + (i + 1) + " · " + nomeNivel(i + 1),
        curto: "N" + (i + 1), corVar: NIVEL_VAR[i] };
    });
  }
  // "Distribuição de Escola A: N2 22%, N3 78%" — o gráfico não fica mudo
  function ariaDist(e) {
    var d = e.distribuicao || { percentuais: [] };
    var partes = [0, 1, 2, 3].filter(function (i) { return d.percentuais[i] > 0; }).map(function (i) { return "N" + (i + 1) + " " + G.pct(d.percentuais[i]); });
    return "Distribuição de " + e.rotulo + (partes.length ? ": " + partes.join(", ") : "");
  }
  function renderEscolas(painel) {
    var v = V(), todas = ordenarEscolas(v.escolas.slice());
    var ordem = h("select", { attrs: { id: "c-ordem" }, on: { change: function () { est.ordem = this.value; est.pag.escolas = 0; escolheu(); } } });
    [["padrao", "Padrão (código ou nome)"], ["maturidade", "Maior média primeiro"], ["volume", "Mais respostas primeiro"]].forEach(function (o) {
      var op = h("option", { text: o[1], attrs: { value: o[0] } });
      if (o[0] === est.ordem) op.selected = true;
      ordem.appendChild(op);
    });
    var ctl = h("div", { cls: "tl-ctl" }, [h("label", { text: "Ordem", attrs: { "for": "c-ordem" } }), ordem]);
    painel.appendChild(ctl);

    var cont = { elegivel: 0, sem_respostas: 0 };
    v.escolas.forEach(function (e) { cont[e.status] = (cont[e.status] || 0) + 1; });
    var f = figura(painel, "");

    // quantas linhas cabem: mede a área depois de montada
    var leg = G.legenda([
      { corVar: "--tl-serie-media", rotulo: G.comPesos(E()) ? "Média com pesos (escala fixa 1–4)" : "Média (escala fixa 1–4)" },
      { corVar: NIVEL_VAR[0], rotulo: "N1" }, { corVar: NIVEL_VAR[1], rotulo: "N2" },
      { corVar: NIVEL_VAR[2], rotulo: "N3" }, { corVar: NIVEL_VAR[3], rotulo: "N4", extra: "distribuição das percepções por nível" }
    ], "Legenda");
    f.g.appendChild(leg);
    var areaH = f.g.clientHeight - leg.offsetHeight - G.base() * 1.7;
    // largura da coluna do nome no modo nominal (grade de .tl-esc.tl-nominal)
    var fsB = G.base(), colNome = Math.max(11 * fsB, (f.g.clientWidth - 18.3 * fsB) * 1.75 / 5.65);
    var longoC = modoAtual() === "nominal" && algumNomeLongo(colNome, fsB * 0.9, 700);
    est.porPagina.escolas = longoC ? calcularPorPagina(areaH, 3.5, 6) : calcularPorPagina(areaH, 2.7);
    ctl.appendChild(h("span", { cls: "tl-esp" }));
    ctl.appendChild(paginador("escolas", todas.length));
    ctl.appendChild(botaoTabela("escolas"));
    var ini = est.pag.escolas * est.porPagina.escolas;
    var pagina = todas.slice(ini, ini + est.porPagina.escolas);

    var resumo = G.num(v.escolas.length) + " escolas configuradas: " + G.num(cont.elegivel || 0) + " com respostas e " +
      G.num(cont.sem_respostas || 0) + " sem respostas." +
      (pagina.length < todas.length ? " Mostrando " + (ini + 1) + "–" + (ini + pagina.length) + "." : "");
    f.cap.textContent = resumo;

    if (est.tabela.escolas) {
      vazio(f.g);
      f.g.classList.add("tl-modo-tabela");
      f.g.appendChild(G.tabela({
        legenda: "Maturidade por escola (página " + (est.pag.escolas + 1) + ")",
        colunas: [{ rotulo: "Escola" }, { rotulo: "Situação" }, { rotulo: "n", num: true }, { rotulo: "Média", num: true }, { rotulo: "Nível" },
          { rotulo: "N1", num: true }, { rotulo: "N2", num: true }, { rotulo: "N3", num: true }, { rotulo: "N4", num: true },
          { rotulo: "Amplitude entre dimensões", num: true }],
        linhas: pagina.map(function (e) {
          if (e.status !== "elegivel") return [e.rotulo, statusTexto(e), null, null, null, null, null, null, null, null];
          var d = e.distribuicao || { percentuais: [] };
          return [e.rotulo, e.amostraLimitada ? "Com respostas · amostra limitada" : "Com respostas", G.num(e.n), med(e.media),
            "N" + e.nivel + " · " + nomeNivel(e.nivel)].concat([0, 1, 2, 3].map(function (i) { return G.pct(d.percentuais[i]); }))
            .concat([e.amplitudeQ != null ? G.num(e.amplitudeQ, 2) : null]);
        })
      }));
      return;
    }

    var grade = h("div", { cls: "tl-esc" + (modoAtual() === "nominal" ? " tl-nominal" : ""), attrs: { role: "table", "aria-label": "Maturidade por escola" } });
    var eixo = h("div", { cls: "tl-esc-eixo", attrs: { "aria-hidden": "true" } });
    grade.appendChild(h("div", { cls: "tl-esc-cab", attrs: { role: "row" } }, [
      h("span", { text: "Escola", attrs: { role: "columnheader" } }), h("div", { attrs: { role: "columnheader", "aria-label": "Média de 1 a 4" } }, [eixo]),
      h("span", { text: "Nível", attrs: { role: "columnheader" } }), h("span", { text: "n", attrs: { role: "columnheader", style: "text-align:right" } }),
      h("span", { text: "Distribuição N1 → N4", attrs: { role: "columnheader" } })
    ]));
    f.g.appendChild(grade);
    var cabH = grade.firstChild.offsetHeight;
    var linhaH = Math.max(G.base() * 2.3, Math.min(G.base() * 3.6, (f.g.clientHeight - altExt(leg) - cabH - 4) / est.porPagina.escolas));
    var aDesenhar = [];
    pagina.forEach(function (e) {
      var nome = h("div", { cls: "tl-esc-nome", attrs: { role: "rowheader" } }, [h("span", { text: e.rotulo }),
        e.status === "elegivel" && e.amostraLimitada ? h("span", { cls: "tl-selo", text: "amostra limitada", attrs: { title: "Escola com " + textoLimiteAmostra() + ": leia com cautela" } }) : null]);
      var l = h("div", { cls: "tl-esc-l", attrs: { role: "row" } }, [nome]);
      l.style.height = linhaH + "px";
      if (e.status !== "elegivel") {
        // sem barra, sem número, sem cor: só o status
        l.appendChild(h("div", { cls: "tl-esc-status", text: statusTexto(e), attrs: { role: "cell" } }));
      } else {
        var barra = h("div", { cls: "tl-esc-barra", attrs: { role: "cell" } });
        var dist = h("div", { cls: "tl-esc-dist", attrs: { role: "cell" } });
        l.appendChild(barra);
        l.appendChild(h("div", { cls: "tl-esc-nivel", attrs: { role: "cell" } }, [h("b", { text: "N" + e.nivel }), nomeNivel(e.nivel)]));
        l.appendChild(h("div", { cls: "tl-esc-n", text: G.num(e.n), attrs: { role: "cell", "aria-label": qtd(e.n, "resposta", "respostas") } }));
        l.appendChild(dist);
        aDesenhar.push([barra, dist, e]);
      }
      grade.appendChild(l);
    });
    // Nome longo (modo nominal): encolhe até caber na linha; se nem assim
    // couber, corta em duas linhas com o nome completo no title e na tabela.
    Array.prototype.forEach.call(grade.querySelectorAll(".tl-esc-nome"), function (nm) {
      var lim = linhaH - 2, fs = 0.9;
      while (nm.offsetHeight > lim && fs - 0.04 >= 0.749) { fs -= 0.04; nm.style.fontSize = fs.toFixed(2) + "rem"; }
      if (nm.offsetHeight > lim) { nm.classList.add("tl-cortado"); nm.title = nm.firstChild.textContent; }
    });
    G.eixoMedia(eixo);
    aDesenhar.forEach(function (x) {
      var e = x[2];
      G.barraMedia(x[0], { media: e.media, corVar: "--tl-serie-media", foco: "media-" + e.chave, escala: E(),
        aria: e.rotulo + ": média " + med(e.media) + ", nível " + e.nivel + ", " + qtd(e.n, "resposta", "respostas"),
        dica: [{ valor: med(e.media), rotulo: e.rotulo + " · média 1–4", cor: G.cor("--tl-serie-media") },
          { valor: "N" + e.nivel, rotulo: nomeNivel(e.nivel) }, { valor: G.num(e.n), rotulo: (e.n === 1 ? "resposta" : "respostas") + (e.amostraLimitada ? " · amostra limitada" : "") }] });
      if (e.distribuicao) G.barraSegmentada(x[1], { partes: partesDist(e), comTexto: true, aria: ariaDist(e) });
    });
  }

  function qtd(n, um, varios) { return G.num(n) + " " + (n === 1 ? um : varios); }
  // altura ocupada no fluxo, com margens (offsetHeight não as conta)
  function altExt(el) {
    var cs = getComputedStyle(el);
    return el.offsetHeight + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0);
  }

  /* ══ D · Heatmap das dez dimensões ════════════════════════════════ */
  function renderDimensoes(painel) {
    var v = V(), d = v.dimensoes, todas = v.escolas;
    var ctl = h("div", { cls: "tl-ctl" }, [h("span", { text: "Selecione uma escola para abrir a análise." })]);
    painel.appendChild(ctl);
    var f = figura(painel, "");
    var leg = h("div", { cls: "tl-hm-leg", attrs: { "aria-label": "Legenda do heatmap" } });
    G.faixasTexto(E()).forEach(function (faixa, i) {
      var sw = h("span", { cls: "tl-sw", attrs: { "aria-hidden": "true" } });
      sw.style.background = G.cor(NIVEL_VAR[i]);
      G.aplicarAro(sw, NIVEL_VAR[i]);
      var nm = nomeNivel(i + 1);
      leg.appendChild(h("span", null, [sw, h("b", { text: "N" + (i + 1) }), (nm ? nm + " · " : "") + faixa]));
    });
    leg.appendChild(h("span", { text: "▲ duas maiores · ▼ três menores médias da linha" }));
    f.g.appendChild(leg);
    var areaH = f.g.clientHeight - leg.offsetHeight;
    // nome que não cabe numa linha de 12 px na coluna de rótulos: linhas para
    // duas linhas de nome (ver G.heatmap), com até 6 escolas por página
    var fsD = G.base(), longoD = modoAtual() === "nominal" && algumNomeLongo(f.g.clientWidth * 0.27 - fsD * 1.85, fsD * 0.75, 600);
    est.porPagina.dimensoes = longoD ?
      Math.max(5, Math.min(10, Math.floor((areaH - fsD * 5.4) / (fsD * 2.1)) - 1)) :
      Math.max(8, Math.min(10, Math.floor((areaH - fsD * 4.5) / (fsD * 2.3)) - 1));
    ctl.appendChild(h("span", { cls: "tl-esp" }));
    ctl.appendChild(paginador("dimensoes", todas.length));
    ctl.appendChild(botaoTabela("dimensoes"));
    var ini = est.pag.dimensoes * est.porPagina.dimensoes;
    var pagina = todas.slice(ini, ini + est.porPagina.dimensoes);

    var dc = d.destaquesCaixa || {};
    var p = v.pulso || {};
    var linhaCaixa = { chave: "__caixa", rotulo: "Caixa", caixa: true, valores: d.caixa || null,
      sub: p.cobertura ? qtd(p.cobertura.n, "resposta", "respostas") + " · " + qtd(p.cobertura.escolas, "escola", "escolas") : "",
      status: msgCaixaNula(), fortes: dc.fortes, frageis: dc.frageis, clicavel: false };
    var linhas = [linhaCaixa].concat(pagina.map(function (e) {
      var ok = e.status === "elegivel" && e.dimensoes;
      return { chave: e.chave, rotulo: e.rotulo, valores: ok ? e.dimensoes : null, status: statusTexto(e),
        sub: ok ? "n " + G.num(e.n) + (e.amostraLimitada ? " · amostra limitada" : "") : "", limitada: !!(ok && e.amostraLimitada),
        fortes: ok && e.destaques ? e.destaques.fortes : [], frageis: ok && e.destaques ? e.destaques.frageis : [], clicavel: !!ok };
    }));

    // amostra limitada: marcador fixo (◆) em toda linha que a tiver, na legenda
    if (linhas.some(function (l) { return l.limitada; })) {
      leg.appendChild(h("span", null, [h("b", { text: "◆", attrs: { "aria-hidden": "true" } }), "amostra limitada (" + textoLimiteAmostra() + ": leia com cautela)"]));
    }
    var fr = d.caixa && dc.frageis && dc.frageis.length ? dc.frageis.map(function (c) { return c + " " + tituloQ(c) + " (" + med(d.caixa[c]) + ")"; }).join("; ") : null;
    f.cap.textContent = fr ? "Na média Caixa, as dimensões mais frágeis são " + fr + "." : "Média Caixa por dimensão: " + msgCaixaNula().toLowerCase() + ".";

    if (est.tabela.dimensoes) {
      vazio(f.g);
      f.g.classList.add("tl-modo-tabela");
      f.g.appendChild(G.tabela({
        legenda: "Média por dimensão (1–4) — Caixa e escolas da página " + (est.pag.dimensoes + 1),
        colunas: [{ rotulo: "Escola" }].concat(d.colunas.map(function (c) { return { rotulo: c.codigo, num: true }; })).concat([{ rotulo: "Destaques" }]),
        linhas: linhas.map(function (l) {
          if (!l.valores) return [l.rotulo].concat(d.colunas.map(function () { return null; })).concat([l.status]);
          var dest = [];
          if (l.fortes && l.fortes.length) dest.push("▲ " + l.fortes.join(", "));
          if (l.frageis && l.frageis.length) dest.push("▼ " + l.frageis.join(", "));
          return [l.rotulo + (l.limitada ? " (amostra limitada)" : "")].concat(d.colunas.map(function (c) { return l.valores[c.codigo] == null ? null : med(l.valores[c.codigo]); })).concat([dest.join(" · ")]);
        })
      }));
      f.g.appendChild(G.h("p", { cls: "tl-notas", text: d.colunas.map(function (c) {
        var peso = G.rotuloPeso(c, E());
        return c.codigo + " " + c.titulo + (peso ? " (" + peso + ")" : "");
      }).join(" · ") }));
      return;
    }
    var area = h("div");
    // re-mede com a legenda final já no lugar (ela pode ter quebrado linha)
    area.style.height = Math.max(160, Math.floor(f.g.clientHeight - altExt(leg))) + "px";
    f.g.appendChild(area);
    G.heatmap(area, { titulo: "Heatmap: média por dimensão de cada escola", colunas: d.colunas, coresVar: NIVEL_VAR,
      nomesNivel: nomesNiveis(), linhas: linhas, aoSelecionar: abrirEscola, escala: E() });
  }

  function abrirEscola(chave) {
    var e = escolaPorChave(chave);
    if (!e || e.status !== "elegivel") return;
    est.escolaAberta = chave;
    var dlg = $("dlg-escola"), corpo = $("de-corpo");
    txt("de-titulo", "Análise · " + e.rotulo);
    vazio(corpo);
    corpo.appendChild(h("p", null, [h("b", null, ["Nível " + e.nivel + " · ", nomeComOriginal(e.nivel)]),
      " — média " + med(e.media) + " em " + qtd(e.n, "resposta", "respostas") + (e.amostraLimitada ? " (amostra limitada: leia com cautela)" : "") +
      (e.amplitudeQ != null ? "; amplitude entre dimensões " + G.num(e.amplitudeQ, 2) : "") + "."]));
    var dist = h("div", { cls: "tl-dlg-dist" });
    corpo.appendChild(h("p", { cls: "tl-notas", text: "Distribuição das percepções por nível (N1 → N4)" }));
    corpo.appendChild(dist);
    var graf = h("div", { cls: "tl-dlg-graf" });
    corpo.appendChild(graf);
    var dest = e.destaques || {};
    var fmt = function (l) { return (l || []).map(function (c) { return c + " " + tituloQ(c) + " (" + med(e.dimensoes[c]) + ")"; }).join("; "); };
    if (dest.fortes && dest.fortes.length) corpo.appendChild(h("p", null, [h("b", { text: "▲ Mais fortes: " }), fmt(dest.fortes)]));
    if (dest.frageis && dest.frageis.length) corpo.appendChild(h("p", null, [h("b", { text: "▼ Mais frágeis: " }), fmt(dest.frageis)]));
    corpo.appendChild(h("p", { cls: "tl-notas", text: "Percepções de quem respondeu nesta escola; pequenas diferenças entre dimensões não são evidência robusta." }));
    $("de-passos").hidden = !(V().recomendacoes.porEscola || {})[chave];
    dlg.showModal();
    G.barraSegmentada(dist, { partes: partesDist(e), comTexto: true, focavel: true, foco: "dist", aria: ariaDist(e) });
    G.barrasDimensoes(graf, { titulo: "Média por dimensão de " + e.rotulo, colunas: colunasQ(), valores: e.dimensoes,
      fortes: dest.fortes, frageis: dest.frageis, corVar: "--tl-serie-media", escala: E() });
  }

  /* ══ E · Potencial de geração de valor / ROI ══════════════════════ */
  function elegComRoi() {
    var por = (V().roi && V().roi.porEscola) || {};
    return elegiveis().filter(function (e) { return por[e.chave]; });
  }
  function vistaE() {
    var m = (V().roi && V().roi.modelo) || {}, mm = modeloMat();
    var l = ["escada", "atual"];
    if (elegComRoi().length >= 2) l.push("comparar");
    if (m.numerico && Array.isArray(m.referencias) && m.referencias.length) l.push("referencias");
    if (mm && mm.paradigma) l.push("paradigma");
    if (est.subE === "__ultima") est.subE = l[l.length - 1];
    if (l.indexOf(est.subE) < 0) est.subE = l[0];
    return l;
  }
  // Anda d vistas; devolve false na ponta, e quem chama decide se troca de aba.
  function passoE(d) {
    var l = vistaE(), j = l.indexOf(est.subE) + d;
    if (j < 0 || j >= l.length) return false;
    // voltando para a escada em tabela, como num slide: entra pela última
    // página (o desenho limita ao total de páginas)
    if (l[j] === "escada") est.pag.escada = d < 0 ? 1e6 : 0;
    irVistaE(l[j]);
    return true;
  }
  function irVistaE(k) {
    var l = vistaE();
    if (l.indexOf(k) < 0) return;
    est.subE = k;
    renderRodape();
    renderPainel();
    // o painel é recriado a cada troca: o anúncio fica numa região fixa
    txt("t-anuncio", "Vista " + (l.indexOf(k) + 1) + " de " + l.length + ": " + VISTAS_E[k]);
  }
  function navE(lista) {
    var pos = lista.indexOf(est.subE);
    var g = h("div", { cls: "tl-subnav", attrs: { role: "group", "aria-label": "Vistas da aba Potencial de valor" } });
    g.appendChild(h("button", { cls: "tl-bt-sec", text: "◀", attrs: { type: "button", id: "e-ant", "aria-label": "Vista anterior", title: "← ou Page Up", disabled: pos === 0 },
      on: { click: function () { passoE(-1); } } }));
    lista.forEach(function (k, j) {
      g.appendChild(h("button", { cls: "tl-subnav-b", text: VISTAS_E[k], attrs: { type: "button", id: "e-v-" + k, "aria-current": j === pos ? "step" : null },
        on: { click: function () { irVistaE(k); } } }));
    });
    g.appendChild(h("button", { cls: "tl-bt-sec", text: "▶", attrs: { type: "button", id: "e-prox", "aria-label": "Próxima vista", title: "→ ou Page Down", disabled: pos === lista.length - 1 },
      on: { click: function () { passoE(1); } } }));
    g.appendChild(h("span", { cls: "tl-subnav-pos", text: (pos + 1) + "/" + lista.length, attrs: { "aria-hidden": "true" } }));
    return g;
  }

  // Faixa de referência. Na unidade "R$ por R$ 1 investido" sai como
  // "R$ 0,80 a R$ 1,20 por R$ 1 investido"; noutra unidade, "mín. a máx.
  // unidade". Cada valor em reais fica num bloco que não quebra entre o
  // símbolo e o número.
  var RE_POR_REAL = /^R\$\s*por\s*R\$\s*1(?![\d,.])/i;
  function finito(x) { return typeof x === "number" && isFinite(x); }
  function reais(v) { return h("span", { cls: "tl-nw", text: "R$ " + G.num(v, 2) }); }
  function numFx(v) { return G.num(v, Math.abs(v % 1) > 1e-9 ? 2 : 0); }
  function faixaNos(fx) {
    if (!fx || typeof fx !== "object") return null;
    var par = finito(fx.min) && finito(fx.max), cen = finito(fx.central);
    if (!par && !cen) return null;
    if (RE_POR_REAL.test(fx.unidade || "")) {
      return { valor: par ? [reais(fx.min), " a ", reais(fx.max)] : [reais(fx.central)], sufixo: "por R$ 1 investido" };
    }
    return { valor: [par ? numFx(fx.min) + " a " + numFx(fx.max) : numFx(fx.central)], sufixo: fx.unidade || "" };
  }
  function pctSinal(v) { var r = Math.round(v); return (r > 0 ? "+" : r < 0 ? "−" : "") + G.num(Math.abs(r)) + "%"; }
  function roiPctTexto(fx) {
    if (!fx || !finito(fx.roiPctMin) || !finito(fx.roiPctMax)) return "";
    return "ROI equivalente: " + pctSinal(fx.roiPctMin) + " a " + pctSinal(fx.roiPctMax);
  }
  // Mesma faixa em texto corrido (tabela e comparação).
  function faixaTexto(fx, comPct) {
    var f = faixaNos(fx);
    if (!f) return null;
    var t = h("span", null, f.valor).textContent + (f.sufixo ? " " + f.sufixo : "") + (fx.periodo ? " · " + fx.periodo : "");
    var p = comPct ? roiPctTexto(fx) : "";
    return t + (p ? " · " + p : "");
  }
  // op = { rotulo, grande, compacto, calc } — compacto junta unidade e ROI%
  // numa linha (degraus estreitos); calc mostra o nível da calculadora, que
  // usa a nomenclatura anterior (só como rótulo de origem).
  function blocoFaixa(fx, op) {
    op = op || {};
    var f = faixaNos(fx);
    if (!f) return null;
    var pct = roiPctTexto(fx);
    var u = [f.sufixo, fx.periodo].filter(Boolean).join(" · ");
    var uNos = u ? [u] : [];
    if (op.compacto && pct) {
      // a faixa de ROI% quebra inteira, nunca no meio ("+100% a" / "+300%")
      uNos = uNos.concat([u ? " · " : "", h("span", { cls: "tl-nw", text: pct.replace("ROI equivalente: ", "ROI ") })]);
      pct = "";
    }
    return h("div", { cls: "tl-faixa" + (op.grande ? " tl-faixa-g" : "") }, [
      op.rotulo ? h("span", { cls: "tl-faixa-rot", text: op.rotulo }) : null,
      h("span", { cls: "tl-faixa-v" }, f.valor),
      uNos.length ? h("span", { cls: "tl-faixa-u" }, uNos) : null,
      pct ? h("span", { cls: "tl-faixa-pct", text: pct }) : null,
      op.calc && fx.rotuloCalculadora ? h("span", { cls: "tl-faixa-calc", text: "Nível da calculadora: " + fx.rotuloCalculadora + " (nomenclatura anterior)" }) : null
    ]);
  }

  // semFonte: a vista já mostra a fonte logo abaixo (quadro "Como ler")
  function avisoRoi(m, semFonte) {
    var partes = [];
    // O status interno do modelo (rascunho/validado) não vai para a projeção:
    // o aviso em negrito já diz que a estimativa financeira não está validada.
    if (!m.numerico && m.rotulo) partes.push(m.rotulo);
    if (m.fonte && !semFonte) partes.push("Fonte: " + m.fonte + (m.numerico && m.modeloOrigem ? " (níveis da calculadora: nomenclatura anterior)" : ""));
    return h("div", { cls: "tl-aviso-roi", attrs: { role: "note" } }, [
      h("strong", { text: m.aviso || "Potencial qualitativo — estimativa financeira ainda não publicada" }),
      partes.length ? h("span", { text: partes.join(" · ") }) : null
    ]);
  }

  function renderValor(painel) {
    var m = (V().roi && V().roi.modelo) || {};
    var lista = vistaE();
    var ctl = h("div", { cls: "tl-ctl" }, [navE(lista)]);
    painel.appendChild(ctl);
    if (est.subE !== "paradigma") painel.appendChild(avisoRoi(m, est.subE === "atual" && m.numerico));
    ({ escada: vistaEscada, atual: vistaAtual, comparar: vistaComparar, referencias: vistaReferencias, paradigma: vistaParadigma })[est.subE](painel, ctl, m);
  }

  // "Só 5% das…": o percentual em negrito, sem mudar o texto.
  function destacarPct(t) {
    return String(t).split(/(\d+(?:,\d+)?\s?%)/).filter(function (p) { return p !== ""; })
      .map(function (p) { return /^\d+(?:,\d+)?\s?%$/.test(p) ? h("b", { text: p }) : p; });
  }
  // Resultados das organizações no nível 4: números, contexto, ressalva e
  // fonte sempre juntos — nenhum deles aparece sem os outros.
  function cartaoEvidencias(ev, horizontal) {
    var itens = Array.isArray(ev.itens) ? ev.itens.filter(function (it) { return it && it.mult; }) : [];
    return h("section", { cls: "tl-ev4" + (horizontal ? " tl-ev4-h" : ""), attrs: { "aria-label": ev.titulo || "Evidências do nível 4" } }, [
      ev.titulo ? h("h4", { cls: "tl-ev4-t", text: ev.titulo }) : null,
      itens.length ? h("ul", { cls: "tl-ev4-tiles" }, itens.map(function (it) {
        return h("li", null, [h("b", { cls: "tl-ev4-m", text: it.mult }), h("span", { text: it.texto || "" })]);
      })) : null,
      h("div", { cls: "tl-ev4-rod" }, [
        ev.contexto ? h("p", { cls: "tl-ev4-ctx" }, destacarPct(ev.contexto)) : null,
        ev.ressalva ? h("p", { cls: "tl-ev4-res", text: ev.ressalva }) : null,
        ev.fonte ? h("p", { cls: "tl-ev4-fonte", text: "Fonte: " + ev.fonte }) : null
      ])
    ]);
  }

  // Escolas da escada na ordem da tabela: estágio a estágio, e dentro de
  // cada um na ordem que a VISAO já traz (código ou nome, nunca ranking).
  function escolasEscada() {
    var roi = (V() && V().roi) || {};
    var l = [];
    (roi.estagios || []).slice().sort(function (a, b) { return a.nivel - b.nivel; }).forEach(function (s) {
      (s.escolas || []).forEach(function (ch) { l.push({ ch: ch, nivel: s.nivel }); });
    });
    return l;
  }
  function listaPaginas(l) {
    return l.length < 2 ? String(l[0]) : l.slice(0, -1).join(", ") + " e " + l[l.length - 1];
  }
  // Escada em tabela (tecla T). Tem de caber na projeção sem rolar, com o
  // piso de 12 px em 1280×720: as colunas são as do gráfico (estágio com o
  // original em inglês, foco, potencial, faixa e escolas), o cartão do nível
  // 4 vira uma faixa compacta e as escolas são paginadas, até 10 por página.
  // Se nem assim couber (nomes reais longos no modo nominal), a página
  // aceita menos escolas; só no limite a área vira região rolável.
  var ESCADA_POR_PAGINA = 10, ESCADA_MIN_PAGINA = 2;
  function tabelaEscada(painel, ctl, m, estagios, ev) {
    var todas = escolasEscada();
    var slotPag = h("span", { cls: "tl-pag-slot" });
    ctl.appendChild(slotPag);
    ctl.appendChild(botaoTabela("valor"));
    var f = figura(painel, "");
    // a tabela já diz estágio a estágio o que o resumo diria; a linha
    // reservada vira espaço para ela
    f.fig.removeChild(f.cap);
    f.g.classList.add("tl-modo-tabela");
    // o cartão entra antes da medida: a altura dele conta
    if (ev) painel.appendChild(cartaoEvidencias(ev, true));

    // unidade comum "R$ por R$ 1" vai para o cabeçalho; outra unidade fica
    // na célula
    var porReal = m.numerico && estagios.every(function (s) { return !s.faixa || RE_POR_REAL.test(s.faixa.unidade || ""); });
    function celEstagio(s) {
      var o = originalNivel(s.nivel);
      return [h("span", { text: "N" + s.nivel + " · " + (nomeNivel(s.nivel) || s.nome || "") }),
        o ? h("span", { cls: "tl-orig", text: o, attrs: { lang: "en" } }) : null];
    }
    function celFaixa(fx) {
      var fn = faixaNos(fx);
      if (!fn) return null;
      var valor = h("span", null, fn.valor).textContent + (!porReal && fn.sufixo ? " " + fn.sufixo : "") + (fx.periodo ? " · " + fx.periodo : "");
      var pct = roiPctTexto(fx).replace("ROI equivalente: ", "ROI ");
      return [valor, pct ? " · " : null, pct ? h("span", { cls: "tl-nw", text: pct }) : null,
        // "(nomenclatura anterior)" já está na fonte do aviso logo acima
        fx.rotuloCalculadora ? h("span", { cls: "tl-tab-sub", text: "Calculadora: " + fx.rotuloCalculadora }) : null];
    }
    function celEscolas(s, pagina, por) {
      var nomes = [], fora = [];
      todas.forEach(function (x, i) {
        if (x.nivel !== s.nivel) return;
        if (pagina.indexOf(x) >= 0) nomes.push(rotuloEscola(x.ch));
        else { var pg = Math.floor(i / por) + 1; if (fora.indexOf(pg) < 0) fora.push(pg); }
      });
      var nFora = (s.escolas || []).length - nomes.length;
      if (!nomes.length && !nFora) return "nenhuma";
      var onde = (fora.length > 1 ? "nas páginas " : "na página ") + listaPaginas(fora);
      if (!nomes.length) return h("span", { cls: "tl-tab-outras", text: nFora + (nFora === 1 ? " escola " : " escolas ") + onde });
      // nome real com vírgula ("Finanças, Crédito e…"): separa com ponto e vírgula
      var sep = nomes.some(function (n) { return n.indexOf(",") >= 0; }) ? "; " : ", ";
      return [nomes.join(sep), nFora ? h("span", { cls: "tl-tab-outras", text: " · +" + nFora + " " + onde }) : null];
    }
    // Desenha a página pag com por escolas por página (paginador incluso:
    // a linha de controles entra na medida).
    function montar(por, pag) {
      var paginas = Math.max(1, Math.ceil(todas.length / por));
      var ini = pag * por, pagina = todas.slice(ini, ini + por);
      vazio(slotPag);
      if (paginas > 1) {
        var salvo = est.pag.escada;
        est.porPagina.escada = por; est.pag.escada = pag;
        slotPag.appendChild(paginador("escada", todas.length));
        est.pag.escada = salvo;
      }
      vazio(f.g);
      var tab = G.tabela({
        cls: "tl-tab-escada" + (m.numerico ? " tl-tab-escada-roi" : ""),
        legenda: "Escada de potencial de valor" + (m.numerico ? ", com as faixas de referência do modelo publicado" : " (hipótese qualitativa)") +
          (paginas > 1 ? ". Escolas " + (ini + 1) + " a " + (ini + pagina.length) + " de " + todas.length + ", página " + (pag + 1) + " de " + paginas : ""),
        colunas: [{ rotulo: "Estágio", cls: "tl-c-est" }, { rotulo: "Foco", cls: "tl-c-foco" }, { rotulo: "Potencial de valor", cls: "tl-c-pot" }]
          .concat(m.numerico ? [{ rotulo: porReal ? "Faixa por R$ 1 investido" : "Faixa de referência", cls: "tl-c-faixa" }] : [])
          .concat([{ rotulo: "Escolas" + (paginas > 1 ? " · " + (ini + 1) + "–" + (ini + pagina.length) + " de " + todas.length : ""), cls: "tl-c-esc" }]),
        linhas: estagios.map(function (s) {
          return [celEstagio(s), focoNivel(s.nivel) || null, s.potencial || null]
            .concat(m.numerico ? [celFaixa(s.faixa)] : [])
            .concat([celEscolas(s, pagina, por)]);
        })
      });
      // a legenda repete o aviso logo acima: fica só para leitor de tela
      var cap = tab.querySelector("caption");
      if (cap) cap.classList.add("tl-vh");
      f.g.appendChild(tab);
    }
    // Escala comum a todas as páginas com por escolas (a fonte não muda ao
    // paginar), ou null se alguma página não couber nem no piso.
    function testar(por) {
      var paginas = Math.max(1, Math.ceil(todas.length / por)), kMin = K_TAB_MAX;
      for (var pg = 0; pg < paginas; pg++) {
        montar(por, pg);
        var k = kQueCabe(f.g);
        if (k == null) return null;
        kMin = Math.min(kMin, k);
      }
      return kMin;
    }
    // O ajuste (escolas por página e escala) só é refeito quando muda o que
    // pesa na medida: tamanho do painel, lista de escolas, faixas, fontes.
    var fontes = document.fonts && document.fonts.forEach ? (function () { var n = 0; document.fonts.forEach(function (ff) { if (ff.status === "loaded") n++; }); return n; })() : 0;
    var chave = [painel.clientWidth, painel.clientHeight, m.numerico ? 1 : 0, ev ? 1 : 0, fontes,
      todas.map(function (x) { return x.nivel + ":" + rotuloEscola(x.ch); }).join("|")].join("#");
    var aj = est.ajusteEscada && est.ajusteEscada.chave === chave ? est.ajusteEscada : null;
    if (!aj) {
      // com menos escolas que o teto, a página já começa do tamanho da lista
      var inicial = Math.max(ESCADA_MIN_PAGINA, Math.min(ESCADA_POR_PAGINA, todas.length)), por = inicial, k = testar(por);
      while (k == null && por > ESCADA_MIN_PAGINA) k = testar(--por);
      // nem com páginas mínimas coube (tela baixa demais): paginar mais não
      // ajuda; volta ao teto e a área rola (região focável)
      aj = est.ajusteEscada = k == null ? { chave: chave, por: inicial, k: null } : { chave: chave, por: por, k: k };
    }
    est.porPagina.escada = aj.por;
    var paginas = Math.max(1, Math.ceil(todas.length / aj.por));
    est.pag.escada = Math.max(0, Math.min(est.pag.escada || 0, paginas - 1));
    montar(aj.por, est.pag.escada);
    f.g.setAttribute("data-ajuste", "proprio");
    if (aj.k == null) caberTabela(f.g);
    else escalaTabela(f.g.querySelector(".tl-tabela"), aj.k);
  }

  function vistaEscada(painel, ctl, m) {
    var v = V(), roi = v.roi || {};
    ctl.appendChild(h("span", { cls: "tl-esp" }));
    if (!est.tabela.valor) ctl.appendChild(botaoTabela("valor"));
    var estagios = (roi.estagios || []).slice().sort(function (a, b) { return a.nivel - b.nivel; });
    var mm = modeloMat(), ev = mm && mm.evidenciasNivel4 && typeof mm.evidenciasNivel4 === "object" ? mm.evidenciasNivel4 : null;
    var resumo = "Cada escola com respostas aparece no estágio do seu nível atual." + (m.numerico ?
      " Faixas" + (m.unidade ? " em " + m.unidade : "") + ": referência do nível, não ROI obtido pela Caixa; premissas em “Atual e próximo”." : "");

    if (est.tabela.valor) {
      tabelaEscada(painel, ctl, m, estagios, ev);
      return;
    }

    var aj = h("div", { cls: "tl-ajusta" });
    var escada = h("div", { cls: "tl-escada" + (ev ? " tl-escada-ev" : ""), attrs: { role: "list", "aria-label": "Escada de quatro estágios de potencial de valor" } });
    var nivelCaixa = v.pulso && v.pulso.nivel;
    estagios.forEach(function (s) {
      var n = s.nivel, o = originalNivel(n), foco = focoNivel(n);
      var cv = NIVEL_VAR[Math.max(0, Math.min(3, n - 1))];
      var topo = h("div", { cls: "tl-degrau-topo" }, [
        h("span", { cls: "tl-degrau-nome" }, [h("span", { cls: "tl-degrau-n", text: "N" + n }), nomeNivel(n) || s.nome || ""]),
        o ? h("span", { cls: "tl-orig", text: o, attrs: { lang: "en" } }) : null
      ]);
      topo.style.background = G.cor(cv);
      topo.style.color = G.tintaSobre(cv);
      var chips = h("div", { cls: "tl-chips" });
      if (nivelCaixa === n) chips.appendChild(h("span", { cls: "tl-chip tl-chip-caixa", text: "Caixa (média)" }));
      // data-curto: o código, só no modo anônimo (é o que ajustarEscada usa
      // para resumir um degrau lotado; no nominal não existe — código ao lado
      // do nome revelaria o mapa código → escola)
      (s.escolas || []).forEach(function (ch) {
        chips.appendChild(h("span", { cls: "tl-chip tl-chip-esc", text: rotuloEscola(ch),
          attrs: { "data-curto": modoAtual() === "anonimo" ? String(ch) : null } }));
      });
      if (!chips.firstChild) chips.appendChild(h("span", { cls: "tl-chip-vazio", text: "nenhuma escola neste estágio" }));
      var principal = [
        foco ? h("p", { cls: "tl-foco" }, [h("span", { cls: "tl-foco-r", text: "Foco " }), foco]) : null,
        h("h4", { text: "Potencial de valor" }), h("p", { cls: "tl-pot", text: s.potencial || "" }),
        m.numerico ? blocoFaixa(s.faixa, { rotulo: "Faixa de referência", compacto: true }) : null,
        h("h4", { text: "Escolas neste nível" }), chips
      ];
      // o degrau 4 é mais largo e divide o corpo: conteúdo do nível à
      // esquerda, resultados das organizações no nível 4 à direita
      var corpo = n === 4 && ev ?
        h("div", { cls: "tl-degrau-corpo tl-degrau-corpo-ev" }, [h("div", { cls: "tl-degrau-col" }, principal), cartaoEvidencias(ev, false)]) :
        h("div", { cls: "tl-degrau-corpo" }, principal);
      escada.appendChild(h("div", { cls: "tl-degrau" + (n === 4 && ev ? " tl-degrau-ev" : ""), attrs: { role: "listitem" } }, [topo, corpo]));
    });
    escada.setAttribute("aria-description", resumo);
    aj.appendChild(escada);
    painel.appendChild(aj);
    ajustarEscada(aj, escada);
  }

  // Nível atual e próximo de um alvo (Caixa ou escola com respostas).
  function caixaDerivada() {
    // VISAO sem roi.caixa (servidor anterior): monta pelo nível e pela escada
    var v = V(), n = v.pulso && v.pulso.nivel;
    if (!n) return null;
    var lst = (v.roi && v.roi.estagios) || [];
    var at = lst.filter(function (s) { return s.nivel === n; })[0], px = lst.filter(function (s) { return s.nivel === n + 1; })[0];
    return { nivel: n, valorAtual: at ? at.potencial : null, proximo: px ? { nivel: px.nivel, potencial: px.potencial } : null,
      faixaAtual: at ? at.faixa : null, faixaProxima: px ? px.faixa : null };
  }
  function alvoRoi(chave) {
    var v = V(), roi = v.roi || {};
    if (chave === "caixa") {
      var r = roi.caixa === undefined ? caixaDerivada() : roi.caixa;
      if (!r || !r.nivel) return null;
      var prios = (v.recomendacoes && v.recomendacoes.caixa && v.recomendacoes.caixa.prioridades) || [];
      var prs = [];
      prios.forEach(function (p) { (p.praticas || []).forEach(function (pr) { if (pr && pr.id) prs.push(pr.id); }); });
      var cob = v.pulso && v.pulso.cobertura;
      return { nome: "Caixa", r: r, meta: cob ? qtd(cob.n, "resposta", "respostas") + " em " + qtd(cob.escolas, "escola", "escolas") : "",
        dims: prios.map(function (p) { return p.dimensao; }), praticas: prs };
    }
    var r2 = (roi.porEscola || {})[chave], e = escolaPorChave(chave);
    if (!r2 || !e || !(r2.nivel || e.nivel)) return null;
    return { nome: e.rotulo, r: r2, meta: "n = " + G.num(e.n) + (e.amostraLimitada ? " · amostra limitada" : ""),
      dims: r2.dimensoesAEvoluir || [], praticas: r2.praticas || [] };
  }
  function selo(n) {
    var cv = NIVEL_VAR[Math.max(0, Math.min(3, n - 1))];
    var b = h("span", { cls: "tl-nv-selo", text: "N" + n });
    b.style.background = G.cor(cv);
    b.style.color = G.tintaSobre(cv);
    G.aplicarAro(b, cv);
    return b;
  }
  // "Evidências para mensurar" de um nível (matriz do PRD §8.1). Usa o texto
  // do próprio alvo se a VISAO um dia o trouxer em roi.porEscola / roi.caixa;
  // senão, o do estágio da escada (roi.estagios[].evidencias). Sem texto, a
  // linha não aparece.
  function evidenciasNivel(n, propria) {
    if (typeof propria === "string" && propria.trim()) return propria.trim();
    var s = (((V() && V().roi) || {}).estagios || []).filter(function (x) { return x && x.nivel === n; })[0];
    return s && typeof s.evidencias === "string" && s.evidencias.trim() ? s.evidencias.trim() : "";
  }
  // rot = [rótulo, nome do alvo?]: o nome sai sem caixa-alta (ver CSS).
  // A faixa vai compacta (unidade e ROI% numa linha) para a linha de
  // evidências caber sem rolar e sem descer do piso de 12 px.
  function cartaoNivel(rot, n, rotValor, valor, fx, meta, evid) {
    var foco = focoNivel(n);
    return h("article", { cls: "tl-nv" }, [
      h("span", { cls: "tl-nv-rot" }, [rot[0], rot[1] ? " · " : null, rot[1] ? h("span", { cls: "tl-nv-quem", text: rot[1] }) : null]),
      h("h3", { cls: "tl-nv-tit" }, [selo(n), nomeComOriginal(n)]),
      foco ? h("p", { cls: "tl-foco" }, [h("span", { cls: "tl-foco-r", text: "Foco " }), foco]) : null,
      h("h4", { text: rotValor }), h("p", { cls: "tl-pot", text: valor || "—" }),
      evid ? h("p", { cls: "tl-nv-evid" }, [h("b", { text: "Evidências para mensurar: " }), evid]) : null,
      fx ? blocoFaixa(fx, { grande: true, calc: true, compacto: true, rotulo: "Faixa de referência do nível" }) : null,
      meta ? h("p", { cls: "tl-nv-meta", text: meta }) : null
    ]);
  }
  function vistaAtual(painel, ctl, m) {
    var opcoes = [{ k: "caixa", t: "Caixa (média geral)" }].concat(elegComRoi().map(function (e) { return { k: e.chave, t: e.rotulo }; }));
    if (!opcoes.some(function (o) { return o.k === est.roiAlvo; })) est.roiAlvo = "caixa";
    var sel = h("select", { attrs: { id: "e-alvo" }, on: { change: function () { est.roiAlvo = this.value; escolheu(); } } });
    opcoes.forEach(function (o) {
      var op = h("option", { text: o.t, attrs: { value: o.k } });
      if (o.k === est.roiAlvo) op.selected = true;
      sel.appendChild(op);
    });
    ctl.appendChild(h("span", { cls: "tl-esp" }));
    ctl.appendChild(h("label", { text: "Mostrar", attrs: { "for": "e-alvo" } }));
    ctl.appendChild(sel);

    var aj = h("div", { cls: "tl-ajusta" });
    painel.appendChild(aj);
    var a = alvoRoi(est.roiAlvo);
    if (!a) {
      aj.appendChild(h("div", { cls: "tl-vazio tl-vazio-curto", text: est.roiAlvo === "caixa" ?
        "Caixa: " + msgCaixaNula().toLowerCase() + ". O nível atual e o próximo aparecem com a primeira resposta válida." :
        "Sem dados para esta escola." }));
      if (m.numerico) aj.appendChild(comoLer(m));
      ajustar(aj, 1.3);
      return;
    }
    var r = a.r, nv = r.nivel, prox = r.proximo, grade = h("div", { cls: "tl-atual" });
    grade.appendChild(cartaoNivel(["Nível atual", a.nome], nv, "Natureza do valor no nível atual", r.valorAtual, m.numerico ? r.faixaAtual : null, a.meta,
      evidenciasNivel(nv, r.evidencias)));
    grade.appendChild(h("div", { cls: "tl-seta", text: "→", attrs: { "aria-hidden": "true" } }));
    if (prox && typeof prox === "object" && prox.nivel) {
      grade.appendChild(cartaoNivel(["Próximo nível"], prox.nivel, "Natureza do valor no próximo nível", prox.potencial, m.numerico ? r.faixaProxima : null, "",
        evidenciasNivel(prox.nivel, prox.evidencias)));
    } else {
      grade.appendChild(h("article", { cls: "tl-nv" }, [
        h("span", { cls: "tl-nv-rot", text: "Próximo passo" }),
        h("h3", { cls: "tl-nv-tit", text: typeof prox === "string" ? prox : "Consolidar e renovar capacidades" }),
        h("p", { text: "O nível 4 é o último da escala: não há faixa acima dele." })
      ]));
    }
    grade.appendChild(blocoPraticas(a));
    aj.appendChild(grade);
    if (m.numerico) aj.appendChild(comoLer(m));
    ajustar(aj, 1.35);
  }
  function blocoPraticas(a) {
    var dims = (a.dims || []).slice(0, 3).map(function (c) { return h("li", null, [h("b", { text: c + " " }), tituloQ(c)]); });
    var lst = a.praticas || [];
    var prs = lst.slice(0, 3).map(function (id) { var p = pratica(id); return h("li", null, [h("b", { text: id + " " }), p ? p.texto : ""]); });
    var resto = lst.length - prs.length;
    return h("aside", { cls: "tl-nv tl-nv-prat", attrs: { "aria-label": "Onde começar" } }, [
      h("span", { cls: "tl-nv-rot", text: "Onde começar" }),
      h("h4", { text: "Dimensões a evoluir" }), dims.length ? h("ul", null, dims) : h("p", { text: "—" }),
      h("h4", { text: "Práticas prioritárias" }), prs.length ? h("ul", null, prs) : h("p", { text: "—" }),
      resto > 0 ? h("p", { cls: "tl-nv-meta", text: "Mais " + resto + (resto === 1 ? " prática" : " práticas") + " na aba F · Próximos passos." }) : null
    ]);
  }
  function comoLer(m) {
    var prem = Array.isArray(m.premissas) ? m.premissas.filter(Boolean) : (m.premissas ? [String(m.premissas)] : []);
    var dl = h("dl");
    [["Unidade", m.unidade], ["Fonte", m.fonte ? m.fonte + (m.modeloOrigem ? " (níveis da calculadora: nomenclatura anterior)" : "") : null],
      ["Origem dos níveis", m.modeloOrigem]].forEach(function (x) {
      if (!x[1]) return;
      dl.appendChild(h("dt", { text: x[0] }));
      dl.appendChild(h("dd", { text: x[1] }));
    });
    return h("section", { cls: "tl-comoler", attrs: { "aria-label": "Como ler as faixas" } }, [
      h("div", null, [h("h4", { text: "Como ler as faixas" }), dl]),
      prem.length ? h("div", null, [h("h4", { text: "Premissas" }), h("ul", null, prem.map(function (p) { return h("li", { text: p }); }))]) : null
    ]);
  }

  function vistaComparar(painel, ctl) {
    var eleg = elegComRoi(), ch = eleg.map(function (e) { return e.chave; });
    if (ch.indexOf(est.roiA) < 0) est.roiA = ch[0];
    if (ch.indexOf(est.roiB) < 0 || est.roiB === est.roiA) est.roiB = ch.filter(function (k) { return k !== est.roiA; })[0];
    ctl.appendChild(h("span", { cls: "tl-esp" }));
    [["e-a", "Escola 1", "roiA"], ["e-b", "Escola 2", "roiB"]].forEach(function (x) {
      var sel = h("select", { attrs: { id: x[0] }, on: { change: function () { est[x[2]] = this.value; escolheu(); } } });
      eleg.forEach(function (e) {
        var o = h("option", { text: e.rotulo, attrs: { value: e.chave } });
        if (e.chave === est[x[2]]) o.selected = true;
        sel.appendChild(o);
      });
      ctl.appendChild(h("label", { text: x[1], attrs: { "for": x[0] } }));
      ctl.appendChild(sel);
    });
    var aj = h("div", { cls: "tl-ajusta" });
    aj.appendChild(h("div", { cls: "tl-comp" }, [cartaoComparacao(est.roiA), cartaoComparacao(est.roiB)]));
    aj.appendChild(h("p", { cls: "tl-notas", attrs: { style: "margin-top:.6em" },
      text: "Visões lado a lado, sem somar nem fazer média de ROI entre escolas. Referências e cenários não são ROI obtido pela Caixa." }));
    painel.appendChild(aj);
    ajustar(aj, 1.3);
  }
  function cartaoComparacao(chave) {
    var r = (V().roi.porEscola || {})[chave] || {}, e = escolaPorChave(chave) || {};
    var nv = r.nivel || e.nivel, prox = r.proximo, num = roiNumerico();
    var proxNos = typeof prox === "string" ? [prox] : prox && prox.nivel ?
      [h("b", { text: "N" + prox.nivel + " · " }), nomeComOriginal(prox.nivel), prox.potencial ? " — " + prox.potencial : ""] : ["Consolidar e renovar capacidades"];
    var dims = (r.dimensoesAEvoluir || []).map(function (c) { return h("li", null, [h("b", { text: c + " " }), tituloQ(c)]); });
    // até 3 práticas por escola (como em "Atual e próximo"): a lista inteira
    // está na aba F; com nomes longos, a comparação não cabe sem rolar
    var lstP = r.praticas || [];
    var prs = lstP.slice(0, 3).map(function (id) { var p = pratica(id); return h("li", null, [h("b", { text: id + " " }), p ? p.texto : ""]); });
    var restoP = lstP.length - prs.length;
    var fa = num ? faixaTexto(r.faixaAtual) : null, fp = num ? faixaTexto(r.faixaProxima) : null;
    return h("article", { cls: "tl-comp-c" }, [
      h("h3", { text: e.rotulo || chave }),
      h("div", { cls: "tl-comp-cols" }, [h("dl", null, [
        h("dt", { text: "Nível atual" }), h("dd", null, [h("b", null, ["N" + nv + " · ", nomeComOriginal(nv)]),
          // com faixas na tela, a média 1–4 sai daqui: lado a lado com a faixa
          // ela convidaria a interpolar um valor dentro do intervalo
          (num ? " — n = " : " — média " + med(e.media) + ", n = ") + G.num(e.n) + (e.amostraLimitada ? " (amostra limitada)" : "")]),
        focoNivel(nv) ? h("dt", { text: "Foco" }) : null, focoNivel(nv) ? h("dd", { text: focoNivel(nv) }) : null,
        h("dt", { text: "Natureza do valor no nível atual" }), h("dd", { text: r.valorAtual || "" }),
        h("dt", { text: "Próximo estágio" }), h("dd", null, proxNos),
        num ? h("dt", { text: "Faixas de referência do modelo publicado" }) : null,
        num ? h("dd", { text: "Atual: " + (fa || "—") + (r.faixaProxima ? " · Próxima: " + (fp || "—") : "") }) : null
      ]), h("dl", null, [
        h("dt", { text: "Dimensões a evoluir" }), h("dd", null, [dims.length ? h("ul", null, dims) : "—"]),
        h("dt", { text: "Práticas relacionadas" }), h("dd", null, [prs.length ? h("ul", null, prs) : "—",
          restoP > 0 ? h("span", { cls: "tl-comp-mais", text: "Mais " + restoP + (restoP === 1 ? " prática" : " práticas") + " na aba F · Próximos passos." }) : null])
      ])])
    ]);
  }

  function vistaReferencias(painel, ctl, m) {
    var refs = (m.referencias || []).filter(function (x) { return x && typeof x === "object"; });
    var aj = h("div", { cls: "tl-ajusta tl-refs" });
    aj.appendChild(G.tabela({
      legenda: "Referências de valor — retorno por R$ 1 investido em programas de outras organizações (contexto para a dinâmica)",
      colunas: [{ rotulo: "Programa" }, { rotulo: "Contexto" }, { rotulo: "Retorno por R$ 1" }, { rotulo: "Fonte" }],
      linhas: refs.map(function (x) { return [x.programa || null, x.contexto || null, x.retorno || null, x.fonte || null]; })
    }));
    aj.appendChild(h("p", { cls: "tl-notas", text: "Casos de outras organizações, com métodos, períodos e bases diferentes: contexto para a discussão, não ROI obtido pela Caixa, meta nem garantia." }));
    painel.appendChild(aj);
    ajustar(aj, 1.5);
  }

  function vistaParadigma(painel) {
    var mm = modeloMat() || {}, frase = String(mm.paradigma || "");
    // a segunda metade (o "para onde") ganha peso; o texto não muda
    var i = frase.indexOf(" passa a ser ");
    var nos = i > 0 ? [frase.slice(0, i + 1), h("strong", { text: frase.slice(i + 1) })] : [frase];
    var focos = [1, 2, 3, 4].map(function (n) { return { n: n, foco: focoNivel(n), nome: nomeNivel(n) }; });
    var aj = h("div", { cls: "tl-ajusta tl-paradigma" }, [
      h("p", { cls: "tl-paradigma-rot", text: "Mudança de paradigma" }),
      h("p", { cls: "tl-paradigma-frase" }, nos),
      focos.every(function (x) { return x.foco; }) ? h("ol", { cls: "tl-percurso", attrs: { "aria-label": "Foco de cada nível" } }, focos.map(function (x) {
        return h("li", null, [selo(x.n), h("b", { text: x.foco }), h("span", { text: x.nome })]);
      })) : null
    ]);
    painel.appendChild(aj);
    ajustar(aj, 1.2);
  }

  // A escada tem degraus de altura fixa. Se o texto não couber: (1) reduz a
  // escala só um pouco (até 0,88); (2) num degrau ainda lotado — muitas
  // escolas no mesmo nível, nomes longos —, resume as escolas DAQUELE degrau
  // (anônimo: só os códigos; nominal: só a contagem, com a lista completa na
  // tabela) em vez de encolher a escada inteira, o que arrastaria Foco,
  // faixas e as evidências 10×/6×/16× dos outros degraus; (3) só então
  // encolhe mais (os rótulos pequenos têm piso de 12 px no CSS). Nada é
  // cortado em silêncio: degrau que ainda assim não couber passa a rolar.
  function ajustarEscada(aj, escada) {
    var k = 1;
    function aplicar(x) { k = x; aj.style.setProperty("--tl-k", x.toFixed(2)); }
    function estoura(d) { return d.scrollHeight > d.clientHeight + 1; }
    function cabe() { return !Array.prototype.some.call(escada.children, estoura) && aj.scrollHeight <= aj.clientHeight + 1; }
    function encolher(min) { while (!cabe() && k > min + 0.001) aplicar(Math.max(min, k - 0.04)); }
    aplicar(1);
    encolher(0.88);
    if (cabe()) return;
    var resumiu = false;
    Array.prototype.forEach.call(escada.children, function (d) {
      if (!estoura(d)) return;
      var chips = d.querySelector(".tl-chips");
      var esc = chips ? Array.prototype.slice.call(chips.querySelectorAll(".tl-chip-esc")) : [];
      if (esc.length < 2) return;
      resumiu = true;
      var curtos = esc.map(function (c) { return c.getAttribute("data-curto"); });
      if (curtos.every(Boolean)) {
        esc.forEach(function (c, i) { c.title = c.textContent; c.textContent = curtos[i]; });
        if (!estoura(d)) return;
      }
      esc.forEach(function (c) { chips.removeChild(c); });
      chips.appendChild(h("span", { cls: "tl-chip tl-chip-resumo", text: esc.length + " escolas neste estágio — lista completa em “Ver tabela” (tecla T)" }));
    });
    if (resumiu) { aplicar(1); encolher(0.88); }
    encolher(0.66);
    Array.prototype.forEach.call(escada.children, function (d) { if (estoura(d)) d.style.overflowY = "auto"; });
  }
  // Auto-ajuste de painéis de texto: começa em kMax (texto maior quando
  // sobra altura — é um telão) e encolhe até caber, sem rolagem.
  function ajustar(aj, kMax) {
    var k = kMax || 1;
    aj.style.setProperty("--tl-k", k.toFixed(2));
    while (aj.scrollHeight > aj.clientHeight && k > 0.66) { k -= 0.04; aj.style.setProperty("--tl-k", k.toFixed(2)); }
  }

  /* ══ F · Próximos passos ══════════════════════════════════════════ */
  function renderPassos(painel) {
    var v = V(), rec = v.recomendacoes || {}, por = rec.porEscola || {};
    var chaves = v.escolas.filter(function (e) { return e.status === "elegivel" && por[e.chave]; }).map(function (e) { return e.chave; });
    if (est.passos !== "caixa" && chaves.indexOf(est.passos) < 0) est.passos = "caixa";
    var sel = h("select", { attrs: { id: "f-alvo" }, on: { change: function () { est.passos = this.value; escolheu(); } } });
    var oc = h("option", { text: "Visão Caixa (médias gerais)", attrs: { value: "caixa" } });
    if (est.passos === "caixa") oc.selected = true;
    sel.appendChild(oc);
    chaves.forEach(function (k) {
      var o = h("option", { text: rotuloEscola(k), attrs: { value: k } });
      if (k === est.passos) o.selected = true;
      sel.appendChild(o);
    });
    painel.appendChild(h("div", { cls: "tl-ctl" }, [
      h("label", { text: "Recomendações para", attrs: { "for": "f-alvo" } }), sel,
      h("span", { cls: "tl-esp" }),
      h("button", { cls: "tl-bt-sec", text: "Catálogo de práticas", attrs: { type: "button", id: "f-cat" }, on: { click: abrirCatalogo } })
    ]));
    var r = est.passos === "caixa" ? rec.caixa : por[est.passos];
    var aj = h("div", { cls: "tl-ajusta" });
    painel.appendChild(aj);
    if (!r) {
      aj.appendChild(h("div", { cls: "tl-vazio", text: est.passos === "caixa" ? "Visão Caixa: " + msgCaixaNula().toLowerCase() + "." : "Sem recomendações para esta escola." }));
      return;
    }
    var nome = est.passos === "caixa" ? "Caixa" : rotuloEscola(est.passos);
    var e = est.passos === "caixa" ? null : escolaPorChave(est.passos);
    aj.appendChild(h("div", { cls: "tl-passos-cab" }, [
      h("h3", null, [nome + " · Nível " + r.nivel + " — ", nomeComOriginal(r.nivel)]),
      h("span", { text: "média " + med(r.media) + " · n = " + G.num(r.n) + (e && e.amostraLimitada ? " · amostra limitada" : "") })
    ]));
    var prios = h("div", { cls: "tl-prios" });
    (r.prioridades || []).slice(0, 3).forEach(function (p) {
      var praticas = (p.praticas || []).map(function (pr) { return h("li", null, [h("b", { text: pr.id }), pr.texto]); });
      // salvaguardas além da geral (a de IA vem com a Q09, PRD §9): no próprio
      // cartão, porque valem para as práticas dele; a geral fica no rodapé
      var extras = (Array.isArray(p.salvaguardas) ? p.salvaguardas : []).filter(function (t, i, l) {
        return t && t !== r.salvaguarda && l.indexOf(t) === i;
      });
      prios.appendChild(h("article", { cls: "tl-prio" }, [
        h("span", { cls: "tl-prio-cod" }, [p.dimensao, p.consolidacao ? h("span", { cls: "tl-tag", text: "consolidação" }) : null]),
        h("h4", { text: p.titulo || tituloQ(p.dimensao) }),
        h("span", { cls: "tl-prio-ev", text: "Média " + med(p.media) + " · nível " + p.nivelDimensao + " → alvo nível " + p.alvo }),
        p.porQueAgora ? h("p", { cls: "tl-prio-pq", text: p.porQueAgora }) : null,
        praticas.length ? h("ul", { attrs: { "aria-label": "Práticas" } }, praticas) : null,
        h("dl", null, [
          h("dt", { text: "Ação inicial" }), h("dd", { text: p.acao || "" }),
          h("dt", { text: "Indicador" }), h("dd", { text: p.indicador || "" }),
          h("dt", { text: "Horizonte" }), h("dd", { text: p.horizonteDias ? p.horizonteDias + " dias (sugestão)" : "" })
        ]),
        extras.length ? h("p", { cls: "tl-salva tl-salva-prio", attrs: { role: "note" } }, [h("b", { text: "Atenção: " }), extras.join(" ")]) : null
      ]));
    });
    if (!prios.firstChild) prios.appendChild(h("div", { cls: "tl-vazio", text: "Nenhuma dimensão prioritária calculada." }));
    aj.appendChild(prios);
    if (r.salvaguarda) aj.appendChild(h("p", { cls: "tl-salva", text: r.salvaguarda }));
    ajustar(aj, 1.4);
  }

  function abrirCatalogo() {
    var cat = V().catalogo || [];
    var sc = $("dc-cat"), sd = $("dc-dim");
    vazio(sc); vazio(sd);
    sc.appendChild(h("option", { text: "Todas", attrs: { value: "" } }));
    cat.map(function (p) { return p.categoria; }).filter(function (c, i, a) { return c && a.indexOf(c) === i; }).forEach(function (c) {
      var o = h("option", { text: c, attrs: { value: c } }); if (c === est.catCat) o.selected = true; sc.appendChild(o);
    });
    sd.appendChild(h("option", { text: "Todas", attrs: { value: "" } }));
    colunasQ().forEach(function (c) {
      var o = h("option", { text: c.codigo + " · " + c.titulo, attrs: { value: c.codigo } }); if (c.codigo === est.catDim) o.selected = true; sd.appendChild(o);
    });
    listarCatalogo();
    $("dlg-catalogo").showModal();
  }
  function listarCatalogo() {
    est.catCat = $("dc-cat").value; est.catDim = $("dc-dim").value;
    var lista = (V().catalogo || []).filter(function (p) {
      return (!est.catCat || p.categoria === est.catCat) && (!est.catDim || p.dimensao === est.catDim);
    });
    var nSalva = lista.filter(salvaguardaPratica).length;
    txt("dc-total", lista.length + (lista.length === 1 ? " prática" : " práticas") +
      (nSalva ? " · " + nSalva + " com salvaguarda" : ""));
    var box = $("dc-lista");
    vazio(box);
    box.appendChild(G.tabela({
      colunas: [{ rotulo: "ID" }, { rotulo: "Prática" }, { rotulo: "Categoria" }, { rotulo: "Dimensão" }, { rotulo: "Nível-alvo", num: true }],
      linhas: lista.map(function (p) {
        var sg = salvaguardaPratica(p);
        var pratica = sg ? [p.texto || "", h("span", { cls: "tl-cat-salva" }, [h("b", { text: "Salvaguarda: " }), sg])] : p.texto;
        return [p.id, pratica, p.categoria, p.dimensao + " " + tituloQ(p.dimensao), "N" + p.nivelAlvo];
      })
    }));
  }
  // Salvaguarda da prática no catálogo (PRD §9: C19–C24 usam IA; outras
  // pedem cuidado em contexto regulado). Só texto vindo da VISAO: servidor
  // sem o campo, ou com outro tipo nele, não mostra nada.
  function salvaguardaPratica(p) {
    var t = p && typeof p.salvaguarda === "string" ? p.salvaguarda.trim() : "";
    return t || null;
  }

  /* ── notas e diálogos ─────────────────────────────────────────── */
  function abrirNotas() {
    if (!V()) return;
    var c = $("dn-corpo"), n = V().notas || {};
    vazio(c);
    var ul = h("ul");
    (n.metodologia || []).forEach(function (t) { ul.appendChild(h("li", { text: t })); });
    c.appendChild(ul);
    if (n.interpretacao) c.appendChild(h("p", { text: n.interpretacao }));
    var mm = modeloMat();
    if (mm && mm.fonte) c.appendChild(h("p", null, [h("b", { text: "Modelo de maturidade: " }), mm.fonte]));
    var ve = V().versoes || {}, b = ve.benchmarks || {};
    c.appendChild(h("p", { cls: "tl-notas", text: "Versões congeladas nesta sessão: questionário " + (ve.questionario || "—") + " · pontuação " + (ve.pontuacao || "—") +
      " · práticas " + (ve.praticas || "—") + " · recomendação " + (ve.recomendacao || "—") + " · benchmarks " + [b.br, b.eua].filter(Boolean).join(" e ") +
      " · ROI " + (ve.roi || "—") + "." }));
    $("dlg-notas").showModal();
  }
  function fecharDialogos() {
    Array.prototype.forEach.call(document.querySelectorAll("dialog[open]"), function (d) { d.close(); });
  }
  function ligarDialogos() {
    Array.prototype.forEach.call(document.querySelectorAll("dialog"), function (d) {
      d.addEventListener("click", function (e) {
        if (e.target.hasAttribute && e.target.hasAttribute("data-fechar")) d.close();
        else if (e.target === d) { // clique no fundo escurecido
          var r = d.getBoundingClientRect();
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) d.close();
        }
      });
      d.addEventListener("close", function () { G.esconderTip(); if (est.pendente && !est.congelado) trocarExibida(); });
    });
    $("dm-ok").addEventListener("click", confirmarModo);
    $("dm-nao").addEventListener("click", function () { $("dlg-modo").close(); });
    $("de-passos").addEventListener("click", function () {
      $("dlg-escola").close();
      if (est.escolaAberta) est.passos = est.escolaAberta;
      irAba(5);
    });
    $("dc-cat").addEventListener("change", listarCatalogo);
    $("dc-dim").addEventListener("change", listarCatalogo);
  }

  /* ── teclado ──────────────────────────────────────────────────── */
  function ligarTeclado() {
    document.addEventListener("keydown", function (e) {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if ($("v-telao").hidden) return;
      if (document.querySelector("dialog[open]")) return; // o diálogo cuida do próprio Esc
      var a = e.target, tag = a && a.tagName;
      var k = e.key, ok = true;
      if (k === "Tab") est.selMouse = null;
      if (tag === "INPUT" || tag === "TEXTAREA" || (a && a.isContentEditable)) return;
      // Select fechado com foco (ficou focado depois de uma escolha): Page
      // Up/Down (clicker), C e F seguem valendo; ← → também, se a última
      // escolha nele foi com o mouse. Letras e ↑ ↓ continuam do select.
      if (tag === "SELECT" && !(k === "PageUp" || k === "PageDown" || k === "c" || k === "C" || k === "f" || k === "F" ||
        ((k === "ArrowLeft" || k === "ArrowRight") && a.id && est.selMouse === a.id))) return;
      // Com foco numa aba vale o padrão ARIA (setas trocam de aba). Fora
      // dela, na aba E as setas percorrem as vistas como slides: na última,
      // → segue para a aba seguinte; chegando de F com ←, abre na última vista.
      var naAba = !!(a && a.getAttribute && a.getAttribute("role") === "tab");
      var emE = !!est.exibida && ABAS[est.aba].id === "valor";
      if (k === "ArrowRight") {
        if (naAba || !emE || !passoE(1)) {
          if (!naAba && est.exibida && ABAS[(est.aba + 1) % ABAS.length].id === "valor") { est.subE = "escada"; est.pag.escada = 0; }
          irAba(est.aba + 1, true);
        }
      } else if (k === "ArrowLeft") {
        if (naAba || !emE || !passoE(-1)) {
          if (!naAba && est.exibida && ABAS[(est.aba + ABAS.length - 1) % ABAS.length].id === "valor") est.subE = "__ultima";
          irAba(est.aba - 1, true);
        }
      }
      else if (/^[1-6]$/.test(k)) irAba(parseInt(k, 10) - 1, true);
      // na aba E, a tabela da escada paginada passa antes pelas páginas
      else if (k === "PageDown" || (emE && k === "ArrowDown")) { if (emE) { if (!paginarEscada(1)) passoE(1); } else paginar(1); }
      else if (k === "PageUp" || (emE && k === "ArrowUp")) { if (emE) { if (!paginarEscada(-1)) passoE(-1); } else paginar(-1); }
      else if (k === "t" || k === "T") alternarTabela();
      else if (k === "c" || k === "C") alternarCongelar();
      else if (k === "f" || k === "F") telaCheia();
      else if (k === "Home" && a && a.getAttribute("role") === "tab") irAba(0, true);
      else if (k === "End" && a && a.getAttribute("role") === "tab") irAba(ABAS.length - 1, true);
      else ok = false;
      if (ok) e.preventDefault();
    });
  }
  function telaCheia() {
    var d = document;
    if (!d.fullscreenElement) { if (d.documentElement.requestFullscreen) d.documentElement.requestFullscreen().catch(function () {}); }
    else if (d.exitFullscreen) d.exitFullscreen();
  }

  function ligarControles() {
    $("f-login").addEventListener("submit", function (e) { e.preventDefault(); entrar(); });
    $("b-congelar").addEventListener("click", alternarCongelar);
    $("b-modo").addEventListener("click", pedirModo);
    $("b-cheia").addEventListener("click", telaCheia);
    $("b-sair").addEventListener("click", sair);
    $("s-sair").addEventListener("click", sair);
    $("b-notas").addEventListener("click", abrirNotas);
    $("b-atalhos").addEventListener("click", function () { $("dlg-atalhos").showModal(); });
    document.addEventListener("fullscreenchange", function () { txt("b-cheia", document.fullscreenElement ? "Sair da tela cheia" : "Tela cheia"); });
    // seleção fechada: aplica o retrato que ficou esperando
    document.addEventListener("focusout", function () { setTimeout(function () { if (est.pendente && !est.congelado) trocarExibida(); }, 0); });
    // Menu dos selects do painel: marca quando provavelmente abriu (mouse ou
    // tecla que abre) e desmarca quando fecha. Só isso adia o redesenho.
    var pn = $("paineis");
    pn.addEventListener("mousedown", function (e) {
      var t = e.target;
      if (t && t.tagName === "SELECT") { est.menuAberto = Date.now(); est.selMouse = t.id || null; }
      else est.selMouse = null;
    }, true);
    pn.addEventListener("keydown", function (e) {
      var t = e.target, k = e.key;
      if (!t || t.tagName !== "SELECT") return;
      // tecla chegando ao select = menu fechado agora; estas o abrem
      // (↑ ↓ abrem no macOS; no Windows trocam o valor e o change desmarca)
      if (k === " " || k === "Enter" || k === "F4" || k === "ArrowDown" || k === "ArrowUp") est.menuAberto = Date.now();
      else est.menuAberto = 0;
      // uso de teclado no select: ← → voltam a ser dele
      if (!(k === "PageUp" || k === "PageDown" || k === "ArrowLeft" || k === "ArrowRight" || /^[cCfF]$/.test(k))) est.selMouse = null;
    }, true);
    pn.addEventListener("change", function (e) { if (e.target && e.target.tagName === "SELECT") est.menuAberto = 0; }, true);
    // Redesenha quando a ÁREA dos painéis muda de tamanho — não só a janela:
    // a fonte Inter chegando depois, o cabeçalho mudando de altura ou a
    // tela cheia alteram a altura disponível sem disparar `resize`.
    var redesenhar = debounce(function () { if (est.exibida && !$("v-telao").hidden) renderPainel(); }, 160);
    if (window.ResizeObserver) {
      var ultimo = "";
      new ResizeObserver(function (ents) {
        var r = ents[0].contentRect, chave = Math.round(r.width) + "x" + Math.round(r.height);
        if (chave !== ultimo) { var antes = ultimo; ultimo = chave; if (antes) redesenhar(); }
      }).observe($("paineis"));
    } else window.addEventListener("resize", redesenhar);
    if (document.fonts && document.fonts.addEventListener) document.fonts.addEventListener("loadingdone", redesenhar);
  }

  /* ── pré-visualização local (?demo=1, só localhost) ─────────────── */
  var demoCache = {};
  function arquivoDemo() {
    var nome = url.searchParams.get("arquivo") || (est.demoModo === "nominal" ? "visao-demo-nominal" : "visao-demo");
    if (!/^[a-z0-9-]{1,40}$/.test(nome)) nome = "visao-demo";
    return new URL(nome + ".json", location.href).href; // mesma pasta, mesma origem
  }
  function obterDemo() {
    est.demoN++;
    if (url.searchParams.get("falha") === "1" && est.demoN > 1) return Promise.reject({ codigo: "unavailable", mensagem: "Falha simulada" });
    var base;
    if (window.CAIXA_VISAO_DEMO) base = Promise.resolve(window.CAIXA_VISAO_DEMO);
    else {
      var arq = arquivoDemo();
      base = demoCache[arq] ? Promise.resolve(demoCache[arq]) :
        fetch(arq, { cache: "no-store", credentials: "same-origin" }).then(function (r) {
          if (!r.ok) throw { codigo: "not-found", mensagem: "Arquivo de pré-visualização não encontrado: " + arq };
          return r.json();
        }).then(function (j) { demoCache[arq] = j; return j; });
    }
    return base.then(function (j) {
      var c = JSON.parse(JSON.stringify(j));
      c.atualizadoEm = new Date().toISOString();
      return c;
    });
  }

  /* ── partida ──────────────────────────────────────────────────── */
  function iniciar() {
    montarAbas();
    ligarControles();
    ligarDialogos();
    ligarTeclado();
    var sid = url.searchParams.get("sessao");
    est.sessaoId = sid && /^[A-Za-z0-9_-]{3,64}$/.test(sid) ? sid : null;
    var a = parseInt(url.searchParams.get("aba"), 10);
    if (a >= 1 && a <= 6) irAba(a - 1);

    if (DEMO) {
      est.sessaoId = est.sessaoId || "ses_demo";
      est.logado = true; // só para exercitar a troca de modo com confirmação
      $("b-sair").hidden = true;
      comecar();
      return;
    }
    lerToken();
    var ap = api();
    if (!ap || !ap.pronto) {
      mostrarEstado("Telão indisponível neste ambiente", "A ligação com o servidor não foi carregada (" + ((ap && ap.motivo) || "sem-config") + "). Confira a publicação do site.");
      return;
    }
    if (ap.auth) ap.auth.onAuthStateChanged(aoMudarLogin);
    else if (est.token && est.sessaoId) comecar();
    else mostrarEstado("Login indisponível", "Abra o telão pelo link de projeção criado no painel administrativo.");
  }

  // As medidas de texto do SVG dependem da fonte carregada.
  var pronto = function () {
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(iniciar, iniciar);
    else iniciar();
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", pronto);
  else pronto();
})();
