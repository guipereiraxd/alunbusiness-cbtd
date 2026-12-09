/* Caixa · ponte com o servidor → window.CAIXA_API

   Todas as páginas /caixa/ (participante, admin e telão) falam com o servidor
   só por funções chamáveis (Cloud Functions 2ª geração, região
   southamerica-east1). O navegador nunca lê nem grava no Firestore: por isso
   aqui não existe SDK de banco, só app + functions (+ auth, se a página
   carregou o auth-compat antes deste arquivo).

   Ordem dos <script> que este arquivo espera (DESIGN §9.2):
     firebase-app-compat → firebase-functions-compat → (firebase-auth-compat)
     → /assets/firebase-config.js → caixa-api.js → script da página

   Config: window.FIREBASE_CONFIG vem de /assets/firebase-config.js, gerado no
   build pelo deploy.yml a partir dos GitHub Secrets. Em ambiente local ele não
   existe e a página precisa dizer isso em vez de travar — `motivo` informa
   qual foi o problema.

   Emulador: só em localhost/127.0.0.1/[::1], com ?emu=1 na URL ou
   localStorage.caixa_emu === "1". Usa um config falso do projeto demo-caixa,
   de modo que nada local consegue tocar o projeto real.

   Contrato (não renomear — admin.js e telao.js dependem dele):
     CAIXA_API.pronto    bool    config + SDK carregados e app iniciado
     CAIXA_API.motivo    ""|"sem-config"|"sem-sdk"|"init-falhou"
     CAIXA_API.local     bool    página servida de localhost/127.0.0.1/[::1]
     CAIXA_API.chamar(nome, dados, { timeoutMs = 15000 }) → Promise<data>
         rejeita com erro normalizado { codigo, mensagem, detalhes }
     CAIXA_API.auth      null | firebase.auth.Auth
   Extras (acréscimos ao contrato, sem mudar o que já existe):
     CAIXA_API.emulador          bool  usando o emulador local
     CAIXA_API.normalizarErro(e) mesmo formato de erro de chamar(), para
                                 quem precisar tratar erros do Auth
     erro.rede                   bool  a falha veio da conexão (sem resposta
                                 do servidor ou tempo esgotado) — a chamada
                                 pode ser repetida */
(function () {
  "use strict";

  if (window.CAIXA_API) return; // carregado duas vezes: mantém a primeira instância

  var REGIAO = "southamerica-east1";
  var TIMEOUT_PADRAO = 15000;
  var CONFIG_EMULADOR = { apiKey: "fake", projectId: "demo-caixa", authDomain: "localhost", appId: "x" };

  var local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);

  function pediuEmulador() {
    if (/(?:^|[?&])emu=1(?:&|$)/.test(location.search)) return true;
    try { return window.localStorage.getItem("caixa_emu") === "1"; } catch (e) { return false; }
  }
  // Fora de localhost o pedido de emulador é ignorado: um link com ?emu=1
  // em produção não pode desviar ninguém para um servidor local.
  var emulador = local && pediuEmulador();

  /* Mensagens públicas genéricas, em pt-BR. O servidor já manda mensagens
     genéricas em pt-BR para os erros que ele lança de propósito; os códigos
     que o próprio SDK gera (rede, tempo esgotado, erro não tratado) chegam
     em inglês ou só com o código, e são trocados por estas. */
  var MENSAGENS = {
    "invalid-argument": "Confira os dados informados e tente novamente.",
    "not-found": "Não encontramos o que você procurava.",
    "already-exists": "Não foi possível concluir esta ação. Procure o facilitador.",
    "failed-precondition": "Esta ação não está disponível no momento.",
    "permission-denied": "Você não tem permissão para esta ação.",
    "unauthenticated": "Sua sessão expirou. Entre novamente para continuar.",
    "resource-exhausted": "Muitas tentativas em pouco tempo. Aguarde alguns segundos e tente de novo.",
    "aborted": "Os dados mudaram enquanto você salvava. Tente novamente.",
    "deadline-exceeded": "O servidor demorou para responder. Verifique a conexão e tente novamente.",
    "unavailable": "Sem conexão com o servidor. Verifique sua internet e tente novamente.",
    "cancelled": "A operação foi interrompida. Tente novamente.",
    "internal": "Ocorreu um erro inesperado. Tente novamente em instantes."
  };
  var MENSAGEM_GENERICA = MENSAGENS.internal;

  // Erros do Firebase Auth (admin e telão) chegam com texto em inglês; os
  // mais comuns ganham versão em português, os demais caem na genérica.
  var MENSAGENS_AUTH = {
    "invalid-credential": "E-mail ou senha incorretos.",
    "invalid-login-credentials": "E-mail ou senha incorretos.",
    "wrong-password": "E-mail ou senha incorretos.",
    "user-not-found": "E-mail ou senha incorretos.",
    "invalid-email": "Confira o e-mail informado.",
    "user-disabled": "Este acesso está desativado. Procure o administrador.",
    "too-many-requests": "Muitas tentativas. Aguarde alguns minutos e tente de novo.",
    "network-request-failed": MENSAGENS.unavailable
  };

  // Mensagem escrita por gente (frase com espaço e não toda em maiúsculas),
  // e não o código cru ("INTERNAL", "not-found") que o SDK usa como fallback.
  function ehFrase(msg) {
    return typeof msg === "string" && /\s/.test(msg) && msg !== msg.toUpperCase() && msg.length <= 400;
  }

  function normalizarErro(err) {
    if (err && err.__caixa) return err; // já normalizado
    var bruto = err && err.code ? String(err.code) : "";
    var doAuth = /^auth\//.test(bruto);
    var codigo = bruto.replace(/^(functions|auth)\//, "") || "internal";
    var msg = err && typeof err.message === "string" ? err.message : "";
    var detalhes = err && err.details !== undefined ? err.details : null;
    var rede = false;

    if (doAuth) {
      rede = codigo === "network-request-failed";
      return {
        __caixa: true, codigo: rede ? "unavailable" : codigo, detalhes: null, rede: rede,
        mensagem: MENSAGENS_AUTH[codigo] || "Não foi possível entrar. Tente novamente."
      };
    }

    // Sem resposta do servidor (fetch falhou, CORS, rede caiu), o SDK de
    // functions devolve code "internal" com a mensagem "internal" minúscula.
    // Um erro não tratado no servidor chega como "INTERNAL" — esse não é rede.
    if (codigo === "internal" && (msg === "internal" || msg === "")) { rede = true; codigo = "unavailable"; }
    if (codigo === "deadline-exceeded") rede = true;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      rede = true;
      if (codigo === "internal") codigo = "unavailable";
    }

    var mensagem = (!rede && ehFrase(msg) && codigo !== "internal") ? msg : (MENSAGENS[codigo] || MENSAGEM_GENERICA);
    return { __caixa: true, codigo: codigo, mensagem: mensagem, detalhes: detalhes, rede: rede };
  }

  var api = {
    pronto: false,
    motivo: "",
    local: local,
    emulador: emulador,
    auth: null,
    chamar: chamar,
    normalizarErro: normalizarErro
  };

  var fns = null;

  try {
    if (!emulador && !window.FIREBASE_CONFIG) {
      api.motivo = "sem-config";
    } else if (!window.firebase || typeof window.firebase.initializeApp !== "function") {
      api.motivo = "sem-sdk";
    } else {
      var fb = window.firebase;
      var app;
      if (emulador) {
        // Se outra coisa já iniciou o app padrão com config real, o emulador
        // ganha um app próprio para não misturar os dois.
        app = fb.apps.length ? fb.initializeApp(CONFIG_EMULADOR, "caixa-emulador") : fb.initializeApp(CONFIG_EMULADOR);
      } else {
        app = fb.apps.length ? fb.app() : fb.initializeApp(window.FIREBASE_CONFIG);
      }
      if (typeof app.functions !== "function") {
        api.motivo = "sem-sdk"; // firebase-functions-compat não carregou
      } else {
        fns = app.functions(REGIAO);
        if (emulador) fns.useEmulator("127.0.0.1", 5001);
        if (typeof fb.auth === "function" && typeof app.auth === "function") {
          api.auth = app.auth();
          if (emulador) api.auth.useEmulator("http://127.0.0.1:9099");
        }
        api.pronto = true;
      }
    }
  } catch (e) {
    api.pronto = false;
    api.motivo = "init-falhou";
    fns = null;
    api.auth = null;
  }

  function chamar(nome, dados, opcoes) {
    var timeoutMs = opcoes && opcoes.timeoutMs > 0 ? opcoes.timeoutMs : TIMEOUT_PADRAO;
    if (!api.pronto || !fns) {
      return Promise.reject({
        __caixa: true, codigo: "unavailable", rede: false,
        mensagem: "Serviço indisponível neste ambiente.",
        detalhes: { motivo: api.motivo || "init-falhou" }
      });
    }
    var fn;
    try {
      fn = fns.httpsCallable(nome, { timeout: timeoutMs });
    } catch (e) {
      return Promise.reject(normalizarErro(e));
    }
    return Promise.resolve()
      .then(function () { return fn(dados == null ? {} : dados); })
      .then(function (r) { return r ? r.data : r; }, function (e) { throw normalizarErro(e); });
  }

  window.CAIXA_API = api;
})();
