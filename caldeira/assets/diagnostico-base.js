/* AI Day Caldeira · Base do diagnóstico.

   Mesmo Firebase do /bbts/, do /cadastro/ e das enquetes: o config vem de
   /assets/firebase-config.js, gerado no build a partir dos GitHub Secrets.
   Sem config (ambiente local) tudo cai para localStorage e continua
   funcionando neste navegador — o painel avisa em destaque. Sem SDK em
   produção (rede bloqueando gstatic.com) é FALHA, não modo local: o
   `motivo` diz qual dos dois aconteceu, e as páginas tratam diferente.

   Coleção caldeira_diagnosticos. O documento é identificado pelo hash do
   e-mail, então a mesma pessoa refazendo o diagnóstico atualiza o próprio
   registro em vez de duplicar. A gravação é o documento inteiro, na forma
   exata que firestore.rules aceita — campo a mais ou a menos é recusado.
   Ler e excluir exige login: ver caldeira/caldeira-repositorio/README.md. */
window.CALD_BASE = (function(){

  var COL = "caldeira_diagnosticos";
  var K_EU  = "caldeira_diag_eu_v1";        // quem respondeu neste navegador
  var K_REG = "caldeira_diag_registros_v1"; // espelho local (só no modo sem Firebase)

  function ler(k, def){ try { var v = JSON.parse(localStorage.getItem(k)); return v == null ? def : v; } catch(e){ return def; } }
  function grava(k, v){ try { localStorage.setItem(k, JSON.stringify(v)); } catch(e){} }

  var db = null, fbAuth = null;
  if (window.FIREBASE_CONFIG && window.firebase) {
    try {
      var app = firebase.apps.length ? firebase.app() : firebase.initializeApp(window.FIREBASE_CONFIG);
      db = firebase.firestore(app);
      if (firebase.auth) fbAuth = firebase.auth(app);
    } catch (e) { console.warn("[Caldeira] Firebase init falhou:", e); }
  }
  var ligado = !!db;
  /* "" = conectado · "sem-config" = ambiente local · "sem-sdk" = a rede não
     deixou o Firebase carregar · "init-falhou" = carregou e não iniciou */
  var motivo = ligado ? "" : !window.FIREBASE_CONFIG ? "sem-config" : !window.firebase ? "sem-sdk" : "init-falhou";
  var local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);

  /* ---- identidade ------------------------------------------------ */
  function normEmail(e){ return String(e||"").trim().toLowerCase(); }
  function idDoEmail(email){
    var e = normEmail(email), h = 0;
    for (var i=0;i<e.length;i++) h = (h*31 + e.charCodeAt(i)) | 0;
    return "p" + (h >>> 0).toString(36);
  }
  function valido(email){ return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normEmail(email)) && normEmail(email).length <= 180; }

  function eu(){ return ler(K_EU, null); }
  function esquecer(){ try { localStorage.removeItem(K_EU); } catch(e){} }
  function marcarSincronizado(id){
    var atual = eu();
    if (atual && atual.id === id) { atual.sincronizado = true; grava(K_EU, atual); }
  }

  /* ---- gravação --------------------------------------------------- */
  /* Monta o registro na forma exata das regras e grava. Nunca rejeita:
     devolve {ok, modo, erro}. Uma guarda de 8s impede que a tela trave
     esperando a rede do auditório — mas a gravação original continua
     valendo: se ela confirmar depois da guarda, aoConfirmarTarde avisa.

     K_EU guarda a pessoa com `sincronizado:false` até o Firestore
     confirmar. Quem recarrega a página com um registro não sincronizado
     tem o envio refeito sozinho — senão a pessoa veria o próprio
     resultado e nunca entraria na contagem da turma. */
  function salvar(d, aoConfirmarTarde){
    var D = window.CALD_DIAG;
    var email = normEmail(d.email);
    var anterior = eu();
    var resp = {};
    D.perguntas.forEach(function(p){ resp[p.id] = Number(d.respostas[p.id]); });
    var calc = D.calcular(resp);
    var reg = {
      id: idDoEmail(email),
      nome: String(d.nome||"").trim().slice(0,120),
      email: email,
      optin: !!d.optin,
      respostas: resp,
      nivel: calc.nivel,
      nivelDeclarado: calc.nivelDeclarado,
      versao: D.versao,
      fonte: D.fonte,
      criado: (anterior && anterior.email === email && anterior.criado) || new Date().toISOString()
    };

    var espelho = Object.assign({}, reg, { ts: new Date().toISOString(), sincronizado: false });
    grava(K_EU, espelho);

    if (!ligado) {
      // só o ambiente local guarda a lista inteira; em produção o aparelho
      // não acumula nome e e-mail de quem usou o celular antes
      var lista = ler(K_REG, []).filter(function(r){ return r.id !== reg.id; });
      lista.push(espelho); grava(K_REG, lista);
      return Promise.resolve({ ok: local, modo:"local", motivo:motivo, reg:espelho });
    }
    return new Promise(function(resolve){
      var resolvido = false;
      var fim = function(r){ if (!resolvido) { resolvido = true; resolve(r); } };
      var guarda = setTimeout(function(){ fim({ ok:false, modo:"remoto", reg:espelho, erro:"timeout" }); }, 8000);
      var doc = Object.assign({}, reg, { ts: firebase.firestore.FieldValue.serverTimestamp() });
      db.collection(COL).doc(reg.id).set(doc)
        .then(function(){
          clearTimeout(guarda);
          marcarSincronizado(reg.id);
          if (resolvido) { if (aoConfirmarTarde) aoConfirmarTarde(); }
          else fim({ ok:true, modo:"remoto", reg:espelho });
        })
        .catch(function(err){
          console.warn("[Caldeira] gravação falhou:", err);
          clearTimeout(guarda);
          fim({ ok:false, modo:"remoto", reg:espelho, erro:String(err && err.code || err) });
        });
    });
  }

  /* ---- leitura (painel, exige login quando há Firebase) ----------- */
  function normalizar(d){
    var ts = d.ts && typeof d.ts.toDate === "function" ? d.ts.toDate().toISOString() : (d.ts || d.criado || "");
    return Object.assign({}, d, { ts: ts });
  }

  /* Assinatura em tempo real: o painel enche sozinho conforme as pessoas
     respondem. cb recebe {modo, registros, cache} ou {erro}. `cache` é
     true quando o que chegou veio da memória do navegador, sem servidor —
     o painel usa isso para não mostrar "ao vivo" com a rede caída. */
  function assinar(cb){
    if (!ligado) {
      cb({ modo:"local", registros: ler(K_REG, []) });
      var onStorage = function(e){ if (e.key === K_REG) cb({ modo:"local", registros: ler(K_REG, []) }); };
      window.addEventListener("storage", onStorage);
      return function(){ window.removeEventListener("storage", onStorage); };
    }
    return db.collection(COL).onSnapshot({ includeMetadataChanges:true }, function(snap){
      var out = []; snap.forEach(function(doc){ out.push(normalizar(doc.data())); });
      cb({ modo:"remoto", registros: out, cache: snap.metadata.fromCache });
    }, function(err){
      console.warn("[Caldeira] leitura falhou:", err);
      cb({ modo:"remoto", registros: [], erro: String(err && err.code || err) });
    });
  }
  function lerLocal(){ return ler(K_REG, []); }

  function excluir(id){
    grava(K_REG, ler(K_REG, []).filter(function(r){ return r.id !== id; }));
    if (!ligado) return Promise.resolve({ ok:true });
    return db.collection(COL).doc(id).delete()
      .then(function(){ return { ok:true }; })
      .catch(function(err){ return { ok:false, erro:String(err && err.code || err) }; });
  }

  /* ---- login do painel -------------------------------------------- */
  /* Sessão só enquanto a aba estiver aberta: o computador do auditório
     não fica logado depois que o facilitador fecha o navegador. */
  function aoMudarLogin(cb){ if (fbAuth) return fbAuth.onAuthStateChanged(cb); cb(null); return function(){}; }
  function entrar(email, senha){
    if (!fbAuth) return Promise.reject(new Error("Login indisponível nesta página."));
    return fbAuth.setPersistence(firebase.auth.Auth.Persistence.SESSION)
      .then(function(){ return fbAuth.signInWithEmailAndPassword(String(email||"").trim(), senha); });
  }
  function sair(){ return fbAuth ? fbAuth.signOut() : Promise.resolve(); }

  return { ligado:ligado, motivo:motivo, local:local, temAuth:!!fbAuth, colecao:COL,
           idDoEmail:idDoEmail, valido:valido, normEmail:normEmail,
           eu:eu, esquecer:esquecer, salvar:salvar,
           assinar:assinar, lerLocal:lerLocal, excluir:excluir,
           aoMudarLogin:aoMudarLogin, entrar:entrar, sair:sair };
})();
