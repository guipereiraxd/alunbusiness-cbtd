"use strict";

/**
 * Testes de unidade do servidor (sem emulador): cripto, papéis e permissões,
 * rate limit, transições do worker de envios (funções puras), frescor do
 * agregado, utilidades e o contrato de silêncio da resposta pública.
 *
 * Rodar: cd functions && npm test   (ou node --test test/servidor.test.js)
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

// Chaves de teste geradas na hora (nunca reais). Precisam existir antes do
// require dos módulos que as leem.
process.env.CAIXA_CHAVE_DADOS = crypto.randomBytes(32).toString("base64");
process.env.CAIXA_CHAVE_HMAC = crypto.randomBytes(32).toString("base64");
process.env.CAIXA_ADMIN_UIDS = "uid-admin-1, uid-admin-2";

const cripto = require("../src/cripto");
const seg = require("../src/seguranca");
const util = require("../src/util");
const envios = require("../src/envios");
const painel = require("../src/painel");
const publico = require("../src/publico");
const adminMod = require("../src/admin");
const auditoria = require("../src/auditoria");
const config = require("../src/config");
const conteudoQ = require("../src/conteudo/questionario");

// ---------------------------------------------------------------------------
// Firestore falso mínimo (só leitura de documentos por caminho).
// ---------------------------------------------------------------------------
function fakeDb(docs) {
  const snap = (path) => {
    const data = docs[path];
    return {
      exists: data !== undefined,
      id: path.split("/").pop(),
      data: () => (data === undefined ? undefined : JSON.parse(JSON.stringify(data))),
      get: (f) => (data === undefined ? undefined : data[f]),
    };
  };
  const colecao = (base) => ({
    doc: (id) => ({
      id,
      path: `${base}/${id}`,
      get: async () => snap(`${base}/${id}`),
      collection: (sub) => colecao(`${base}/${id}/${sub}`),
    }),
  });
  return { collection: (nome) => colecao(nome) };
}

// ---------------------------------------------------------------------------
// Firestore em memória para as ações do admin: documentos, consultas por
// igualdade, transações (todas as leituras antes das escritas, como o
// Firestore exige; escritas aplicadas juntas no fim) e lotes.
// ---------------------------------------------------------------------------
const DELETAR = Symbol("FieldValue.delete");

function memDb(inicial = {}) {
  const dados = new Map();
  let auto = 0;

  // Timestamps são imutáveis: passam por referência. `undefined` é recusado,
  // como no Firestore real sem ignoreUndefinedProperties. FieldValue.delete()
  // e serverTimestamp() são aplicados como no Firestore.
  function clonar(v, caminho = "") {
    if (v === undefined) throw new Error(`valor undefined em "${caminho}"`);
    if (v === DELETAR) return v;
    if (v === null || typeof v !== "object") return v;
    if (typeof v.toMillis === "function") return v;
    const tipo = v.constructor && v.constructor.name;
    if (tipo === "DeleteTransform") return DELETAR;
    if (tipo === "ServerTimestampTransform") return util.ts(Date.now());
    if (Array.isArray(v)) return v.map((x, i) => clonar(x, `${caminho}[${i}]`));
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      const c = clonar(x, caminho ? `${caminho}.${k}` : k);
      if (c !== DELETAR) o[k] = c;
    }
    return o;
  }
  const campo = (obj, caminho) => caminho.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
  const chaveOrdem = (v) => (v != null && typeof v.toMillis === "function" ? v.toMillis() : v);

  function snap(ref) {
    const v = dados.get(ref.path);
    return {
      exists: v !== undefined,
      id: ref.id,
      ref,
      data: () => (v === undefined ? undefined : clonar(v)),
      get: (c) => (v === undefined ? undefined : campo(v, c)),
    };
  }

  function aplicar({ tipo, ref, v, op }) {
    if (tipo === "create") {
      if (dados.has(ref.path)) {
        const e = new Error(`ALREADY_EXISTS ${ref.path}`);
        e.code = 6;
        throw e;
      }
      dados.set(ref.path, clonar(v));
    } else if (tipo === "set") {
      dados.set(ref.path, op && op.merge ? { ...(dados.get(ref.path) || {}), ...clonar(v) } : clonar(v));
    } else if (tipo === "update") {
      const atual = dados.get(ref.path);
      if (atual === undefined) {
        const e = new Error(`NOT_FOUND ${ref.path}`);
        e.code = 5;
        throw e;
      }
      const novo = clonar(atual);
      for (const [k, x] of Object.entries(v)) {
        const partes = k.split(".");
        let o = novo;
        for (const p of partes.slice(0, -1)) {
          if (o[p] == null || typeof o[p] !== "object") o[p] = {};
          o = o[p];
        }
        const c = clonar(x, k);
        if (c === DELETAR) delete o[partes[partes.length - 1]];
        else o[partes[partes.length - 1]] = c;
      }
      dados.set(ref.path, novo);
    } else if (tipo === "delete") {
      dados.delete(ref.path);
    }
  }

  function aplicarTodas(ops) {
    const antes = new Map(dados);
    try {
      ops.forEach(aplicar);
    } catch (e) {
      dados.clear();
      antes.forEach((v, k) => dados.set(k, v));
      throw e;
    }
  }

  function docRef(base, id) {
    const ref = {
      id,
      path: `${base}/${id}`,
      get: async () => snap(ref),
      create: async (v) => aplicar({ tipo: "create", ref, v }),
      set: async (v, op) => aplicar({ tipo: "set", ref, v, op }),
      update: async (v) => aplicar({ tipo: "update", ref, v }),
      delete: async () => aplicar({ tipo: "delete", ref }),
      collection: (sub) => colecao(`${base}/${id}/${sub}`),
    };
    return ref;
  }

  function consulta(base, filtros = [], ordem = null, limite = null) {
    const executar = () => {
      const docs = [];
      for (const path of [...dados.keys()].sort()) {
        if (!path.startsWith(`${base}/`)) continue;
        const id = path.slice(base.length + 1);
        if (id.includes("/")) continue;
        const v = dados.get(path);
        const passa = filtros.every(([c, op, val]) => {
          if (op === "==") return campo(v, c) === val;
          if (op === "array-contains") return (campo(v, c) || []).includes(val);
          if (op === "in") return val.includes(campo(v, c));
          if (["<", "<=", ">", ">="].includes(op)) {
            // Como no Firestore: campo ausente/nulo não entra em desigualdade.
            const x = campo(v, c);
            if (x == null) return false;
            const a = chaveOrdem(x);
            const b = chaveOrdem(val);
            return op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : a >= b;
          }
          throw new Error(`operador ${op} não suportado no banco de teste`);
        });
        if (passa) docs.push(snap(docRef(base, id)));
      }
      if (ordem) {
        const [c, dir] = ordem;
        docs.sort((a, b) => {
          const x = chaveOrdem(a.get(c));
          const y = chaveOrdem(b.get(c));
          return (x < y ? -1 : x > y ? 1 : 0) * (dir === "desc" ? -1 : 1);
        });
      }
      return limite == null ? docs : docs.slice(0, limite);
    };
    return {
      _consulta: true,
      where: (c, op, val) => consulta(base, [...filtros, [c, op, val]], ordem, limite),
      orderBy: (c, dir = "asc") => consulta(base, filtros, [c, dir], limite),
      limit: (n) => consulta(base, filtros, ordem, n),
      select: () => consulta(base, filtros, ordem, limite),
      count: () => ({ get: async () => ({ data: () => ({ count: executar().length }) }) }),
      get: async () => {
        const docs = executar();
        return { docs, empty: docs.length === 0, size: docs.length, forEach: (f) => docs.forEach(f) };
      },
    };
  }

  function colecao(base) {
    return { ...consulta(base), doc: (id) => docRef(base, id || `auto${String(++auto).padStart(6, "0")}`) };
  }

  for (const [p, v] of Object.entries(inicial)) dados.set(p, clonar(v));

  return {
    _dados: dados,
    ler: (path) => (dados.has(path) ? clonar(dados.get(path)) : undefined),
    listar: (base) => [...dados.entries()].filter(([p]) => p.startsWith(`${base}/`) && !p.slice(base.length + 1).includes("/")).map(([p, v]) => ({ id: p.slice(base.length + 1), ...clonar(v) })),
    collection: colecao,
    getAll: async (...refs) => refs.map(snap),
    batch: () => {
      const ops = [];
      return {
        create: (ref, v) => ops.push({ tipo: "create", ref, v }),
        set: (ref, v, op) => ops.push({ tipo: "set", ref, v, op }),
        update: (ref, v) => ops.push({ tipo: "update", ref, v }),
        delete: (ref) => ops.push({ tipo: "delete", ref }),
        commit: async () => aplicarTodas(ops),
      };
    },
    runTransaction: async (fn) => {
      const ops = [];
      const tx = {
        get: async (alvo) => {
          if (ops.length) throw new Error("transação: leitura depois de escrita");
          if (alvo._consulta) return alvo.get();
          return snap(alvo);
        },
        create: (ref, v) => (ops.push({ tipo: "create", ref, v }), tx),
        set: (ref, v, op) => (ops.push({ tipo: "set", ref, v, op }), tx),
        update: (ref, v) => (ops.push({ tipo: "update", ref, v }), tx),
        delete: (ref) => (ops.push({ tipo: "delete", ref }), tx),
      };
      const r = await fn(tx);
      aplicarTodas(ops);
      return r;
    },
  };
}

/** Roda `fn` com o banco em memória injetado e caches do painel limpos. */
async function comMemDb(inicial, fn) {
  const banco = memDb(inicial);
  util.definirDb(banco);
  painel.limparCacheVisao();
  painel.limparCacheBenchmarks();
  try {
    return await fn(banco);
  } finally {
    util.definirDb(null);
    painel.limparCacheVisao();
    painel.limparCacheBenchmarks();
  }
}

const UID_ADMIN = "uid-admin-1";
const chamarAdmin = (acao, dados) => adminMod.admin({ auth: { uid: UID_ADMIN }, data: { acao, dados } });
const recusa = (motivo, code = "failed-precondition") => (e) => e.code === code && (!motivo || (e.details && e.details.motivo === motivo));

// ---------------------------------------------------------------------------
// Cripto
// ---------------------------------------------------------------------------

test("cripto: cifrar/decifrar ida e volta, com acentos e emoji", () => {
  for (const t of ["Ana", "José da Silva Ção", "名前", "Ana 😀", ""]) {
    const c = cripto.cifrar(t);
    assert.match(c, /^v1\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]*$/);
    assert.equal(cripto.decifrar(c), t);
  }
});

test("cripto: IV aleatório (mesma entrada, cifras diferentes)", () => {
  assert.notEqual(cripto.cifrar("igual"), cripto.cifrar("igual"));
});

test("cripto: cifra adulterada não decifra em silêncio", () => {
  const c = cripto.cifrar("dado sensível");
  const partes = c.split(".");
  const ct = Buffer.from(partes[3], "base64");
  ct[0] ^= 0xff;
  partes[3] = ct.toString("base64");
  assert.throws(() => cripto.decifrar(partes.join(".")));
  assert.throws(() => cripto.decifrar("v2.a.b.c"));
});

test("cripto: JSON cifrado ida e volta", () => {
  const o = { nome: "Maria Ñúñez", email: "m@x.com" };
  assert.deepEqual(cripto.decifrarJson(cripto.cifrarJson(o)), o);
});

test("cripto: HMAC estável, normalizado (trim/caixa) e sem remover ponto ou +", () => {
  const a = cripto.hmacEmail("Ana.Silva+evento@Exemplo.com ");
  const b = cripto.hmacEmail("  ana.silva+evento@exemplo.com");
  assert.equal(a, b);
  assert.match(a, /^[a-f0-9]{64}$/);
  assert.notEqual(cripto.hmacEmail("anasilva+evento@exemplo.com"), a, "ponto é significativo");
  assert.notEqual(cripto.hmacEmail("ana.silva@exemplo.com"), a, "sufixo + é significativo");
  // Não é um sha256 simples do e-mail (resistente a dicionário sem a chave).
  const simples = crypto.createHash("sha256").update("ana.silva+evento@exemplo.com").digest("hex");
  assert.notEqual(a, simples);
});

test("cripto: chave ausente ou curta gera erro sem vazar valor", () => {
  const original = process.env.CAIXA_CHAVE_HMAC;
  process.env.CAIXA_CHAVE_HMAC = Buffer.alloc(16).toString("base64");
  try {
    assert.throws(() => cripto.hmacEmail("a@b.com"), (e) => /32 bytes/.test(e.message) && !e.message.includes(process.env.CAIXA_CHAVE_HMAC));
  } finally {
    process.env.CAIXA_CHAVE_HMAC = original;
  }
});

test("cripto: validação de nome (Unicode, 2–150, sem exigir sobrenome)", () => {
  for (const ok of ["Jo", "José", "Maria da Conceição", "Ñandú Pérez", "李小龙", "Anne-Marie O'Neil", "  Ana   Paula  "]) {
    assert.equal(cripto.validarNome(ok), true, ok);
  }
  for (const ruim of ["", "A", " ", "12345", "a".repeat(151), null, undefined]) {
    assert.equal(cripto.validarNome(ruim), false, String(ruim));
  }
  assert.equal(cripto.validarNome("é".repeat(150)), true);
});

test("cripto: validação de e-mail (qualquer domínio, ≤254)", () => {
  for (const ok of ["a@b.co", "nome.sobrenome+tag@empresa.com.br", " ANA@X.COM "]) assert.equal(cripto.validarEmail(ok), true, ok);
  for (const ruim of ["", "a@b", "a@b.c", "a b@c.com", "@x.com", "a@.com", `${"a".repeat(250)}@x.com`, null]) {
    assert.equal(cripto.validarEmail(ruim), false, String(ruim));
  }
});

test("cripto: máscaras não revelam o dado", () => {
  assert.equal(cripto.mascararEmail("ana.silva@x.com"), "a•••@x.com");
  assert.equal(cripto.mascararEmail("invalido"), "•••");
  assert.equal(cripto.mascararNome("Ana Maria Silva"), "A•• M•• S••");
});

test("cripto: tokens de 32 bytes em base64url e hash sha256", () => {
  const t = cripto.novoToken();
  assert.equal(t.length, 43);
  assert.equal(cripto.tokenValido(t), true);
  assert.equal(cripto.tokenValido(t + "x"), false);
  assert.equal(cripto.tokenValido("../../etc/passwd"), false);
  assert.match(cripto.hashToken(t), /^[a-f0-9]{64}$/);
  assert.notEqual(cripto.novoToken(), t);
});

// ---------------------------------------------------------------------------
// Papéis, escopo e permissões
// ---------------------------------------------------------------------------

test("papéis: admin pelo parâmetro dispensa documento", async () => {
  assert.deepEqual(config.adminUids(), ["uid-admin-1", "uid-admin-2"]);
  const info = await seg.papelDe("uid-admin-2", { db: fakeDb({}) });
  assert.equal(info.papel, "admin");
  assert.deepEqual(info.sessoes, ["*"]);
});

test("papéis: documento ativo, inativo, papel inválido e ausente", async () => {
  const db = fakeDb({
    "caixa_papeis/p1": { papel: "palestrante", sessoes: ["ses_aaaaaaaaaa"], ativo: true },
    "caixa_papeis/p2": { papel: "palestrante", sessoes: ["*"], ativo: false },
    "caixa_papeis/p3": { papel: "superusuario", sessoes: ["*"], ativo: true },
    "caixa_papeis/s1": { papel: "suporte", sessoes: ["*"], ativo: true },
  });
  const p1 = await seg.papelDe("p1", { db, adminUids: [] });
  assert.equal(p1.papel, "palestrante");
  assert.equal(await seg.papelDe("p2", { db, adminUids: [] }), null);
  assert.equal(await seg.papelDe("p3", { db, adminUids: [] }), null);
  assert.equal(await seg.papelDe("ninguem", { db, adminUids: [] }), null);
  assert.equal(await seg.papelDe("", { db, adminUids: [] }), null);
  const s1 = await seg.papelDe("s1", { db, adminUids: [] });
  assert.equal(seg.temEscopo(s1, "ses_qualquer00"), true);
  assert.equal(seg.temEscopo(p1, "ses_aaaaaaaaaa"), true);
  assert.equal(seg.temEscopo(p1, "ses_bbbbbbbbbb"), false);
  assert.equal(seg.temEscopo(null, "ses_aaaaaaaaaa"), false);
});

test("permissões: tabela cobre exatamente as ações implementadas", () => {
  const acoes = Object.keys(adminMod.ACOES).sort();
  const tabela = Object.keys(seg.PERMISSOES).sort();
  assert.deepEqual(acoes, tabela);
});

test("permissões: regras do DESIGN §4/§6.3", () => {
  assert.equal(seg.permitido("eu", null), true, "qualquer logado vê o próprio UID");
  assert.equal(seg.permitido("sessoes.listar", null), false);
  assert.equal(seg.permitido("acao.inexistente", "admin"), false);
  for (const a of Object.keys(seg.PERMISSOES)) assert.equal(seg.permitido(a, "admin"), true, a);
  // palestrante: painel, modo, projeção; nada de envios, exportação, PII
  assert.equal(seg.permitido("painel.modo", "palestrante"), true);
  assert.equal(seg.permitido("apresentacao.criar", "palestrante"), true);
  for (const a of ["envios.resumo", "suporte.buscar", "exportar.csv", "sessoes.transicionar", "titulares.excluir"]) {
    assert.equal(seg.permitido(a, "palestrante"), false, a);
  }
  // suporte: envios.* exceto pausa (e teste/statusMail, que são do admin), suporte.*
  for (const a of ["envios.resumo", "envios.cancelar", "envios.reenviar", "suporte.buscar", "suporte.corrigirContato"]) {
    assert.equal(seg.permitido(a, "suporte"), true, a);
  }
  for (const a of ["envios.pausa", "painel.modo", "exportar.csv", "submissoes.invalidar", "sessoes.salvar"]) {
    assert.equal(seg.permitido(a, "suporte"), false, a);
  }
});

// ---------------------------------------------------------------------------
// Rate limit
// ---------------------------------------------------------------------------

test("rate limit: bloqueia acima do limite na janela e libera depois", () => {
  const l = new seg.LimitadorJanela({ limite: 3, janelaMs: 60000 });
  const t0 = 1_000_000 * 60000; // início exato de uma janela
  assert.equal(l.permitir("a", t0), true);
  assert.equal(l.permitir("a", t0 + 1), true);
  assert.equal(l.permitir("a", t0 + 2), true);
  assert.equal(l.permitir("a", t0 + 3), false, "4ª na mesma janela");
  assert.equal(l.permitir("b", t0 + 3), true, "chaves independentes");
  // Logo no início da janela seguinte a anterior ainda pesa quase inteira.
  assert.equal(l.permitir("a", t0 + 60000 + 10), false);
  // Na metade da janela seguinte, metade do peso: cabe 1.
  assert.equal(l.permitir("a", t0 + 90000), true);
  // Duas janelas depois, zerado.
  assert.equal(l.permitir("a", t0 + 180000), true);
  assert.equal(l.permitir("a", t0 + 180001), true);
  assert.equal(l.permitir("a", t0 + 180002), true);
  assert.equal(l.permitir("a", t0 + 180003), false);
});

test("rate limit: memória limitada sob chaves novas", () => {
  const l = new seg.LimitadorJanela({ limite: 5, janelaMs: 60000, maxChaves: 100 });
  for (let i = 0; i < 1000; i++) l.permitir(`k${i}`, 0);
  assert.ok(l.mapa.size <= 101, `tamanho ${l.mapa.size}`);
});

test("rate limit: limites configurados (90/min IP, 180/min token)", () => {
  assert.equal(seg.limitadorIp.limite, 90);
  assert.equal(seg.limitadorToken.limite, 180);
});

test("rate limit: IP vem do último item do X-Forwarded-For", () => {
  assert.equal(seg.ipDe({ headers: { "x-forwarded-for": "1.1.1.1, 200.1.2.3" } }), "200.1.2.3");
  assert.equal(seg.ipDe({ headers: {}, ip: "10.0.0.1" }), "10.0.0.1");
  assert.equal(seg.ipDe(undefined), "desconhecido");
});

// ---------------------------------------------------------------------------
// Worker de envios — transições como funções puras
// ---------------------------------------------------------------------------

const MIN = 60 * 1000;

test("envios: tabela de transições (DESIGN §6.4)", () => {
  const sim = [
    ["scheduled", "processing"],
    ["retry_wait", "processing"],
    ["processing", "generated"],
    ["generated", "sending"],
    ["sending", "accepted"],
    ["sending", "bounced"],
    ["sending", "retry_wait"],
    ["sending", "failed"],
    ["sending", "unknown_delivery"],
    ["scheduled", "cancelled"],
    ["accepted", "scheduled"],
    ["failed", "scheduled"],
    ["bounced", "scheduled"],
    ["unknown_delivery", "scheduled"],
  ];
  for (const [de, para] of sim) assert.equal(envios.podeTransicionar(de, para), true, `${de}→${para}`);
  const nao = [
    ["sending", "cancelled"],
    ["sending", "scheduled"],
    ["cancelled", "scheduled"],
    ["delivered", "scheduled"],
    ["scheduled", "sending"],
    ["accepted", "cancelled"],
  ];
  for (const [de, para] of nao) assert.equal(envios.podeTransicionar(de, para), false, `${de}→${para}`);
  for (const e of envios.ESTADOS) assert.ok(Array.isArray(envios.TRANSICOES[e]), e);
});

test("envios: classificação de erro permanente × transitório", () => {
  const perm = ["550 5.1.1 <x@y.com>: Recipient address rejected: User unknown", "No recipients defined", "Invalid recipient", "553 mailbox name not allowed", "5.7.1 rejected"];
  const trans = ["Invalid login: 535 5.7.8 Authentication failed", "Error: EAUTH", "421 Service not available, try again later", "ETIMEDOUT", "Connection closed unexpectedly", ""];
  for (const m of perm) assert.equal(envios.classificarErro(m), "permanente", m);
  for (const m of trans) assert.equal(envios.classificarErro(m), "transitorio", m);
});

test("envios: retentativas +2, +10, +30, +120 min e depois failed; jitter limitado", () => {
  const atrasos = [1, 2, 3, 4].map((t) => envios.decidirRetentativa({ tentativa: t, cicloInicio: 1 }, 0));
  assert.deepEqual(
    atrasos.map((r) => r.atrasoMs / MIN),
    [2, 10, 30, 120]
  );
  assert.deepEqual(envios.decidirRetentativa({ tentativa: 5, cicloInicio: 1 }), { para: "failed" });
  const comJitter = envios.decidirRetentativa({ tentativa: 1, cicloInicio: 1 }, 10 * MIN);
  assert.equal(comJitter.atrasoMs, 2 * MIN + 60 * 1000, "jitter máximo de 60 s");
  // Reenvio manual abre novo ciclo: tentativa 6 com cicloInicio 6 volta a +2.
  assert.equal(envios.decidirRetentativa({ tentativa: 6, cicloInicio: 6 }, 0).atrasoMs, 2 * MIN);
});

test("envios: reivindicação só de vencidos, na fila e sem lease ativo", () => {
  const agora = 10 * MIN;
  const base = { status: "scheduled", filaVence: agora - 1, leaseAte: null };
  assert.equal(envios.podeReivindicar(base, agora), true);
  assert.equal(envios.podeReivindicar({ ...base, status: "retry_wait" }, agora), true);
  assert.equal(envios.podeReivindicar({ ...base, filaVence: agora + 1 }, agora), false);
  assert.equal(envios.podeReivindicar({ ...base, filaVence: undefined }, agora), false);
  assert.equal(envios.podeReivindicar({ ...base, leaseAte: agora + MIN }, agora), false);
  assert.equal(envios.podeReivindicar({ ...base, leaseAte: agora - 1 }, agora), true);
  for (const s of ["processing", "generated", "sending", "accepted", "cancelled", "failed"]) {
    assert.equal(envios.podeReivindicar({ ...base, status: s }, agora), false, s);
  }
});

test("envios: conferência do doc de mail (SUCCESS, ERROR, pendente, sem resposta)", () => {
  const agora = 100 * MIN;
  const envio = { status: "sending", tentativa: 1, cicloInicio: 1, enviadoEm: agora - 2 * MIN };

  const ok = envios.decidirConferencia({ envio, mail: { delivery: { state: "SUCCESS", info: { messageId: "<id@smtp>" } } }, agoraMs: agora });
  assert.equal(ok.para, "accepted");
  assert.equal(ok.messageId, "<id@smtp>");

  const bounce = envios.decidirConferencia({ envio, mail: { delivery: { state: "ERROR", error: "550 5.1.1 user unknown" } }, agoraMs: agora });
  assert.equal(bounce.para, "bounced");

  const retry = envios.decidirConferencia({ envio, mail: { delivery: { state: "ERROR", error: "Connection timeout" } }, agoraMs: agora, jitterMs: 5000 });
  assert.equal(retry.para, "retry_wait");
  assert.equal(retry.filaVenceMs, agora + 2 * MIN + 5000);

  const esgotou = envios.decidirConferencia({
    envio: { ...envio, tentativa: 5 },
    mail: { delivery: { state: "ERROR", error: "Connection timeout" } },
    agoraMs: agora,
  });
  assert.equal(esgotou.para, "failed");

  for (const mail of [{ delivery: { state: "PENDING" } }, { delivery: { state: "PROCESSING" } }, { delivery: { state: "RETRY" } }, {}, null]) {
    const d = envios.decidirConferencia({ envio, mail, agoraMs: agora });
    assert.equal(d.para, null);
    assert.equal(d.filaConferirMs, agora + MIN);
  }
  const sumiu = envios.decidirConferencia({ envio: { ...envio, enviadoEm: agora - 31 * MIN }, mail: { delivery: { state: "PROCESSING" } }, agoraMs: agora });
  assert.equal(sumiu.para, "unknown_delivery");
  // SUCCESS tardio ainda vence o limite de 30 min (não é "desconhecido").
  const tardio = envios.decidirConferencia({ envio: { ...envio, enviadoEm: agora - 40 * MIN }, mail: { delivery: { state: "SUCCESS", info: {} } }, agoraMs: agora });
  assert.equal(tardio.para, "accepted");
});

test("envios: lease vencido retoma sem duplicar e-mail", () => {
  assert.deepEqual(envios.decidirLeaseVencido({ mailExiste: true }), { para: "sending" });
  assert.deepEqual(envios.decidirLeaseVencido({ mailExiste: false }), { para: "scheduled" });
  assert.equal(envios.nomeMailDoc("sub_abc", 2), "caixa_sub_abc_t2");
});

test("envios: histórico limitado a 30 itens", () => {
  let h = [];
  for (let i = 0; i < 45; i++) h = envios.comHistorico(h, { i });
  assert.equal(h.length, 30);
  assert.equal(h[0].i, 15);
  assert.equal(h[29].i, 44);
});

test("envios: documento de mail no formato da extensão, sem injeção de cabeçalho", () => {
  const doc = envios.montarDocMail({
    email: "pessoa@x.com",
    sessao: { email: { from: "contato@alunbusiness.md", replyTo: "resp@alunbusiness.md", remetenteNome: 'Alun "Business"\r\nBcc: x@y.com' } },
    envio: { codigo: "CX-ABCD-EFGH", sessaoId: "ses_1", submissaoId: "sub_1" },
    mensagem: { subject: "S", text: "T", html: "<p>H</p>" },
    pdfBase64: "JVBERi0=",
    nomeArquivo: "Certificado_CAIXA_CX-ABCD-EFGH.pdf",
    agora: null,
  });
  assert.deepEqual(doc.to, ["pessoa@x.com"]);
  assert.equal(doc.message.attachments[0].filename, "Certificado_CAIXA_CX-ABCD-EFGH.pdf");
  assert.equal(doc.message.attachments[0].encoding, "base64");
  assert.equal(doc.message.attachments[0].contentType, "application/pdf");
  assert.equal(doc.origem, "caixa_certificado");
  assert.equal(doc.envioId, "sub_1");
  assert.ok(!/[\r\n]/.test(doc.from), "sem quebra de linha no From");
  assert.match(doc.from, /<contato@alunbusiness\.md>$/);
  assert.equal(doc.replyTo, "resp@alunbusiness.md");
  const semFrom = envios.montarDocMail({ email: "a@b.com", sessao: { email: {} }, envio: { codigo: "C", sessaoId: "s", submissaoId: "u" }, mensagem: { subject: "", text: "", html: "" }, pdfBase64: "", agora: null });
  assert.equal("from" in semFrom, false, "sem from: a extensão usa o remetente padrão dela");
});

test("envios: dados do certificado vêm da sessão, sem nível/escola/e-mail", () => {
  const d = envios.dadosCertificado(
    { titulo: "Palestra X", data: "2026-12-08", certificado: { titulo: "Título cert", dataTexto: "", signatario: null, marcaAprovada: true } },
    { nome: "Ana", codigo: "CX-1" }
  );
  assert.deepEqual(Object.keys(d).sort(), ["codigo", "dataTexto", "marcaAprovada", "nome", "signatario", "titulo"]);
  assert.equal(d.titulo, "Título cert");
  assert.equal(d.dataTexto, "8 de dezembro de 2026", "cai para a data da sessão por extenso");
});

// ---------------------------------------------------------------------------
// Frescor do agregado (painel)
// ---------------------------------------------------------------------------

test("painel: agregado velho quando há submissão mais nova ou exclusão", () => {
  const ag = { baseAtualizadoEm: 1000, geracao: 0 };
  assert.equal(painel.agregadoVelho({ agregado: null, ultimaAtualizacaoMs: null }), true);
  assert.equal(painel.agregadoVelho({ agregado: ag, ultimaAtualizacaoMs: 1000, geracaoSessao: 0 }), false);
  assert.equal(painel.agregadoVelho({ agregado: ag, ultimaAtualizacaoMs: 1001, geracaoSessao: 0 }), true);
  assert.equal(painel.agregadoVelho({ agregado: ag, ultimaAtualizacaoMs: 999, geracaoSessao: 1 }), true, "exclusão de respostas");
  assert.equal(painel.agregadoVelho({ agregado: { baseAtualizadoEm: null }, ultimaAtualizacaoMs: null }), false, "sessão sem respostas");
});

test("painel: gravação monotônica do agregado", () => {
  assert.equal(painel.podeSobrescrever(null, { geracao: 0, baseAtualizadoEm: 5 }), true);
  assert.equal(painel.podeSobrescrever({ geracao: 0, baseAtualizadoEm: 5 }, { geracao: 0, baseAtualizadoEm: 5 }), true);
  assert.equal(painel.podeSobrescrever({ geracao: 0, baseAtualizadoEm: 5 }, { geracao: 0, baseAtualizadoEm: 4 }), false, "não volta no tempo");
  assert.equal(painel.podeSobrescrever({ geracao: 0, baseAtualizadoEm: 5 }, { geracao: 1, baseAtualizadoEm: 3 }), true, "geração nova vence");
  assert.equal(painel.podeSobrescrever({ geracao: 2, baseAtualizadoEm: 1 }, { geracao: 1, baseAtualizadoEm: 9 }), false);
  assert.equal(painel.podeSobrescrever({ geracao: 0, baseAtualizadoEm: null }, { geracao: 0, baseAtualizadoEm: 1 }), true);
});

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

test("util: ids sem caracteres ambíguos e códigos de certificado", () => {
  for (let i = 0; i < 200; i++) {
    const id = util.novoId("ses");
    assert.match(id, /^ses_[abcdefghjkmnpqrstuvwxyz23456789]{10}$/);
    assert.match(util.codigoCertificado(), /^CX-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    assert.match(util.refOpaca(), /^[a-z2-9]{8}$/);
  }
});

test("util: letras de código anônimo A..Z, AA..", () => {
  assert.equal(util.letraCodigo(0), "A");
  assert.equal(util.letraCodigo(25), "Z");
  assert.equal(util.letraCodigo(26), "AA");
  assert.equal(util.letraCodigo(27), "AB");
  assert.equal(util.letraCodigo(51), "AZ");
  assert.equal(util.letraCodigo(52), "BA");
});

test("util: embaralhar é permutação e não altera a entrada", () => {
  const a = [1, 2, 3, 4, 5, 6, 7, 8];
  const b = util.embaralhar(a);
  assert.deepEqual([...b].sort(), [...a].sort());
  assert.deepEqual(a, [1, 2, 3, 4, 5, 6, 7, 8]);
  // Em 200 sorteios de 4 itens, todas as 24 ordens devem aparecer ao menos uma vez com altíssima probabilidade.
  const vistas = new Set();
  for (let i = 0; i < 2000; i++) vistas.add(util.embaralhar(["a", "b", "c", "d"]).join(""));
  assert.equal(vistas.size, 24);
});

test("util: slug, data e data por extenso", () => {
  assert.equal(util.slugValido("caixa-2026"), true);
  for (const s of ["", "ab", "-abc", "abc-", "ABC", "a b c", "a--b", "a".repeat(61)]) assert.equal(util.slugValido(s), false, s);
  assert.equal(util.slugDe("Educação Corporativa — Edição 1"), "educacao-corporativa-edicao-1");
  assert.equal(util.dataValida("2026-12-08"), true);
  assert.equal(util.dataValida("2026-02-31"), false);
  assert.equal(util.dataValida("08/12/2026"), false);
  assert.equal(util.dataPorExtenso("2026-12-08"), "8 de dezembro de 2026");
  assert.equal(util.dataPorExtenso("2026-03-01"), "1 de março de 2026");
});

test("util: CSV com ;, vírgula, aspas e BOM", () => {
  const a = util.lerCsv("﻿nome;apelido\nEscola de Negócios;ENeg\n\n\"Escola; com ponto e vírgula\";x\n");
  assert.equal(a.separador, ";");
  assert.deepEqual(a.linhas.map((l) => l.campos), [["nome", "apelido"], ["Escola de Negócios", "ENeg"], ["Escola; com ponto e vírgula", "x"]]);
  const b = util.lerCsv('Escola A,apelido\r\n"Escola ""B""",y');
  assert.equal(b.separador, ",");
  assert.deepEqual(b.linhas[1].campos, ['Escola "B"', "y"]);
});

test("util: textoLimpo e normalização de espaços", () => {
  assert.equal(util.normalizarEspacos("  Ana \t  Paula\n "), "Ana Paula");
  assert.equal(util.textoLimpo("a\r\n\r\n\r\nb", 100, { multilinha: true }), "a\n\nb");
  assert.equal(util.textoLimpo("x".repeat(20), 5), "xxxxx");
  assert.equal(util.chaveComparacao("  ESCOLA de Negócios "), "escola de negocios");
});

// ---------------------------------------------------------------------------
// Público: rascunho e contrato de silêncio
// ---------------------------------------------------------------------------

const VERSAO_Q = conteudoQ.QUESTIONARIO_ATUAL;

test("público: ordem embaralhada cobre as 10 perguntas com as 4 opções", () => {
  const ordem = publico.montarOrdem(VERSAO_Q);
  const base = conteudoQ.opcoesPorPergunta(VERSAO_Q);
  assert.deepEqual(Object.keys(ordem).sort(), Object.keys(base).sort());
  assert.equal(Object.keys(ordem).length, 10);
  for (const [q, ids] of Object.entries(ordem)) {
    assert.equal(ids.length, 4);
    assert.deepEqual([...ids].sort(), [...base[q]].sort());
  }
  assert.equal(publico.montarOrdem("versao-que-nao-existe"), null);
});

test("público: seleções parciais validadas por pergunta da versão", () => {
  const base = conteudoQ.opcoesPorPergunta(VERSAO_Q);
  const ok = publico.validarSelecoesParciais(VERSAO_Q, { Q01: base.Q01[2], Q05: null });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.valor, { Q01: base.Q01[2], Q05: null });
  assert.equal(publico.validarSelecoesParciais(VERSAO_Q, { Q01: base.Q02[0] }).ok, false, "opção de outra pergunta");
  assert.equal(publico.validarSelecoesParciais(VERSAO_Q, { Q11: base.Q01[0] }).ok, false, "pergunta inexistente");
  assert.equal(publico.validarSelecoesParciais(VERSAO_Q, JSON.parse('{"__proto__":{"x":1}}')).ok, false);
  assert.equal(publico.validarSelecoesParciais(VERSAO_Q, { Q01: 3 }).ok, false);
  assert.equal(publico.validarSelecoesParciais(VERSAO_Q, ["x"]).ok, false);
  assert.deepEqual(publico.validarSelecoesParciais(VERSAO_Q, undefined), { ok: true, valor: null });
});

test("público: caixaSessaoPublica não expõe pontos nem nada da etapa pós-envio (A18)", async () => {
  const sessao = {
    slug: "edicao-teste",
    titulo: "Diagnóstico de teste",
    status: "aberta",
    demo: false,
    escolas: [
      { id: "esc_bbbbbb", rotulo: "Escola 10", codigo: "A", ordem: 2 },
      { id: "esc_aaaaaa", rotulo: "Escola 2", codigo: "B", ordem: 1 },
    ],
    versoes: { questionario: VERSAO_Q, pontuacao: "pont-v1", praticas: "prat-v2", roi: "roi-calculadora-v1" },
    privacidade: { k: 5, modo: "anonimo" },
    certificado: { ativo: true, titulo: "Certificado de teste", dataTexto: "8 de dezembro de 2026", atrasoMinutos: 30 },
    email: { assunto: "Um agradecimento especial pela sua participação!" },
  };
  util.definirDb(
    fakeDb({
      "caixa_slugs/edicao-teste": { sessaoId: "ses_abcdefghjk" },
      "caixa_sessoes/ses_abcdefghjk": sessao,
      "caixa_config/geral": { sessaoPadrao: "ses_abcdefghjk", pausaEnvios: false },
    })
  );
  try {
    publico._cachePublico.clear();
    const req = { data: { slug: "edicao-teste" }, rawRequest: { headers: { "x-forwarded-for": "203.0.113.9" } } };
    const r = await publico.sessaoPublica(req);
    assert.equal(r.disponivel, true);
    assert.deepEqual(Object.keys(r).sort(), ["aviso", "disponivel", "escolas", "questionario", "sessao"]);
    assert.deepEqual(Object.keys(r.sessao).sort(), ["id", "slug", "titulo"]);
    assert.deepEqual(r.escolas.map((e) => e.rotulo), ["Escola 2", "Escola 10"], "ordem alfabética natural");
    assert.deepEqual(Object.keys(r.escolas[0]).sort(), ["id", "rotulo"], "sem código anônimo nem ordem");
    assert.equal(r.questionario.versao, "q-caixa-v2");
    assert.equal(r.questionario.perguntas.length, 10);
    for (const p of r.questionario.perguntas) {
      assert.equal(p.opcoes.length, 4);
      for (const o of p.opcoes) assert.deepEqual(Object.keys(o).sort(), ["id", "texto"]);
    }
    const json = JSON.stringify(r).toLowerCase();
    for (const proibido of ["certificado", "certificate", "envio agendado", "pontos", "pontuação", "nível", "benchmark", "atraso", "agradecimento especial"]) {
      assert.equal(json.includes(proibido), false, `resposta pública contém "${proibido}"`);
    }
    // Sem slug → sessão padrão.
    publico._cachePublico.clear();
    const padrao = await publico.sessaoPublica({ data: {}, rawRequest: { headers: {} } });
    assert.equal(padrao.sessao.id, "ses_abcdefghjk");
    // Slug inválido/inexistente → indisponível, sem detalhes.
    publico._cachePublico.clear();
    assert.deepEqual(await publico.sessaoPublica({ data: { slug: "nao-existe" }, rawRequest: { headers: {} } }), { disponivel: false, motivo: "indisponivel" });
    assert.deepEqual(await publico.sessaoPublica({ data: { slug: "../x" }, rawRequest: { headers: {} } }), { disponivel: false, motivo: "indisponivel" });
  } finally {
    util.definirDb(null);
    publico._cachePublico.clear();
  }
});

test("público: sessão encerrada e rascunho/arquivada", async () => {
  const base = { slug: "s1", titulo: "T", escolas: [], versoes: { questionario: VERSAO_Q } };
  for (const [status, esperado] of [
    ["encerrada", "encerrada"],
    ["rascunho", "indisponivel"],
    ["arquivada", "indisponivel"],
  ]) {
    util.definirDb(fakeDb({ "caixa_slugs/s1x": { sessaoId: "ses_abcdefghjk" }, "caixa_sessoes/ses_abcdefghjk": { ...base, status } }));
    publico._cachePublico.clear();
    const r = await publico.sessaoPublica({ data: { slug: "s1x" }, rawRequest: { headers: {} } });
    assert.equal(r.disponivel, false, status);
    assert.equal(r.motivo, esperado, status);
    assert.equal("questionario" in r, false);
  }
  util.definirDb(null);
  publico._cachePublico.clear();
});

// ---------------------------------------------------------------------------
// Admin (partes puras) e auditoria
// ---------------------------------------------------------------------------

test("admin: prévia de importação detecta novas, duplicadas (sem acento/caixa) e inválidas", () => {
  const existentes = [{ nome: "Escola de Negócios", aliases: ["ENeg"] }];
  const csv = "nome;apelido\nESCOLA DE NEGOCIOS\nEscola de Tecnologia;Tec\nescola de tecnologia\nX\n123\nEscola de Gestão de Pessoas\neneg\n";
  const p = adminMod.previaImportacao(csv, existentes);
  assert.deepEqual(p.novas.map((n) => n.nome), ["Escola de Tecnologia", "Escola de Gestão de Pessoas"]);
  assert.deepEqual(p.novas[0].aliases, ["Tec"]);
  assert.deepEqual(p.duplicadas.map((d) => d.motivo), ["já cadastrada", "repetida no arquivo", "já cadastrada"]);
  assert.equal(p.invalidas.length, 2);
  assert.equal(p.total, 7);
  // 17 escolas sem quebra (A02)
  const dezessete = Array.from({ length: 17 }, (_, i) => `Escola Temática ${i + 1}`).join("\n");
  assert.equal(adminMod.previaImportacao(dezessete, []).novas.length, 17);
});

test("admin: extração de campos aceita formatos comuns do cliente", () => {
  assert.deepEqual(adminMod.extrairCampos({ sessaoId: "s", titulo: "A" }), { titulo: "A" });
  assert.deepEqual(adminMod.extrairCampos({ sessaoId: "s", campos: { titulo: "B" } }), { titulo: "B" });
  assert.deepEqual(adminMod.extrairCampos({ sessaoId: "s", sessao: { id: "x", titulo: "C" } }), { titulo: "C" });
});

test("admin: sessão aberta só aceita campos operacionais", async () => {
  const aberta = { status: "aberta", privacidade: { k: 5 } };
  await assert.rejects(adminMod.montarAtualizacaoSessao(aberta, { escolas: [] }), (e) => e.code === "failed-precondition");
  await assert.rejects(adminMod.montarAtualizacaoSessao(aberta, { privacidade: { k: 3 } }), (e) => e.code === "failed-precondition");
  const upd = await adminMod.montarAtualizacaoSessao(aberta, { titulo: "Novo título", certificado: { marcaAprovada: true }, email: { from: "a@b.com" } });
  assert.deepEqual(upd, { titulo: "Novo título", "certificado.marcaAprovada": true, "email.from": "a@b.com" });
  await assert.rejects(adminMod.montarAtualizacaoSessao(aberta, { certificado: { atrasoMinutos: 5 } }), (e) => e.code === "failed-precondition");
  const rasc = { status: "rascunho", privacidade: { k: 5, modo: "anonimo", nominalPermitido: false } };
  await assert.rejects(adminMod.montarAtualizacaoSessao(rasc, { privacidade: { k: 4 } }), (e) => e.code === "invalid-argument", "k < 5");
  const p = await adminMod.montarAtualizacaoSessao(rasc, { privacidade: { modo: "nominal" } });
  assert.equal(p.privacidade.modo, "anonimo", "nominal sem autorização cai para anônimo");
});

test("admin: limites do certificado iguais aos do gerador de PDF", async () => {
  // Valor aceito no admin e recusado pelo PDF faria o worker falhar o envio
  // de cada participante da sessão: os dois lados precisam do mesmo limite.
  const pdf = require("../src/pdf/certificado");
  assert.equal(adminMod.LIMITES_CERTIFICADO.titulo, pdf.LIMITE_TITULO);
  assert.equal(adminMod.LIMITES_CERTIFICADO.dataTexto, pdf.LIMITE_DATA);
  assert.equal(adminMod.LIMITES_CERTIFICADO.signatario, pdf.LIMITE_SIGNATARIO);
  const aberta = { status: "aberta", privacidade: { k: 5 } };
  const ok = await adminMod.montarAtualizacaoSessao(aberta, { certificado: { titulo: "T".repeat(pdf.LIMITE_TITULO), dataTexto: "d".repeat(pdf.LIMITE_DATA) } });
  assert.equal(ok["certificado.titulo"].length, pdf.LIMITE_TITULO);
  await assert.rejects(adminMod.montarAtualizacaoSessao(aberta, { certificado: { titulo: "T".repeat(pdf.LIMITE_TITULO + 1) } }), (e) => e.code === "invalid-argument");
  await assert.rejects(adminMod.montarAtualizacaoSessao(aberta, { certificado: { dataTexto: "d".repeat(pdf.LIMITE_DATA + 1) } }), (e) => e.code === "invalid-argument");
});

// ---------------------------------------------------------------------------
// Admin com banco em memória: sementes, ROI, benchmarks e versões
// ---------------------------------------------------------------------------

const { SEMENTES: SEMENTES_BM } = require("../src/conteudo/benchmarks");
const conteudoRoi = require("../src/conteudo/roi");

const semId = (s) => {
  const { id, ...resto } = s;
  return JSON.parse(JSON.stringify(resto));
};
const auditoriaDe = (banco) => banco.listar("caixa_auditoria");
const publicados = (banco) => banco.listar("caixa_roi").filter((m) => m.status === "publicado").map((m) => m.id);

test("admin: sementes gravam os dois modelos de ROI e corrigem só rótulo, nota e modelo de origem dos benchmarks", async () => {
  const br = SEMENTES_BM.find((s) => s.grupo === "br");
  const eua = SEMENTES_BM.find((s) => s.grupo === "eua");
  const { modeloOrigem: _a, ...brAntigo } = semId(br);
  const { modeloOrigem: _b, ...euaAntigo } = semId(eua);
  await comMemDb(
    {
      // Semente gravada antes da revisão: mesmos números, rótulo e nota antigos.
      "caixa_benchmarks/br-educorp-v1": { ...brAntigo, rotulo: "Rótulo antigo", nota: "Nota antiga", criadoPor: "semente" },
      // Documento que já não coincide com a semente (percentuais diferentes): intocável.
      "caixa_benchmarks/eua-bersin-v1": { ...euaAntigo, rotulo: "Rótulo antigo EUA", percentuais: [10, 40, 40, 10], criadoPor: "semente" },
    },
    async (banco) => {
      const r = await chamarAdmin("sementes.garantir", {});
      assert.deepEqual([...r.roi].sort(), conteudoRoi.SEMENTES_ROI.map((s) => s.id).sort());
      assert.deepEqual([...r.roi].sort(), ["roi-calculadora-v1", "roi-v1"]);
      assert.deepEqual(r.benchmarks, []);
      assert.deepEqual(r.benchmarksAtualizados, ["br-educorp-v1"]);
      assert.equal(r.escolas, 10);

      const docBr = banco.ler("caixa_benchmarks/br-educorp-v1");
      assert.equal(docBr.rotulo, br.rotulo);
      assert.equal(docBr.nota, br.nota);
      assert.equal(docBr.modeloOrigem, br.modeloOrigem);
      assert.ok(docBr.modeloOrigem, "a semente traz o modelo de origem");
      assert.deepEqual(docBr.percentuais, br.percentuais, "percentuais nunca mudam");
      assert.equal(docBr.atualizadoPor, "semente");
      const docEua = banco.ler("caixa_benchmarks/eua-bersin-v1");
      assert.equal(docEua.rotulo, "Rótulo antigo EUA");
      assert.deepEqual(docEua.percentuais, [10, 40, 40, 10]);
      assert.equal("modeloOrigem" in docEua, false);

      const calc = banco.ler("caixa_roi/roi-calculadora-v1");
      assert.equal(calc.status, "validado", "nasce validado; só aparece depois de publicado");
      assert.equal(calc.responsavel, null);
      assert.equal(calc.criadoPor, "semente");
      assert.equal(conteudoRoi.roiNumericoDisponivel(calc), false);
      assert.equal(conteudoRoi.roiNumericoDisponivel({ ...calc, status: "publicado" }), true);
      assert.equal(banco.ler("caixa_roi/roi-v1").status, conteudoRoi.SEMENTE_ROI.status);

      const r2 = await chamarAdmin("sementes.garantir", {});
      assert.deepEqual(r2.roi, [], "idempotente");
      assert.deepEqual(r2.benchmarks, []);
      assert.deepEqual(r2.benchmarksAtualizados, []);
      assert.equal(r2.escolas, 0);
      const aud = auditoriaDe(banco).filter((a) => a.acao === "sementes.garantir");
      assert.equal(aud.length, 2);
      assert.ok(aud.some((a) => a.detalhes.benchmarksAtualizados.includes("br-educorp-v1")));
    }
  );
});

test("admin: publicar ROI exige confirmação, grava responsável e data e mantém um só publicado", async () => {
  await comMemDb({}, async (banco) => {
    await chamarAdmin("sementes.garantir", {});
    await assert.rejects(chamarAdmin("roi.publicar", { id: "roi-calculadora-v1" }), recusa("confirmacao"));
    await assert.rejects(chamarAdmin("roi.alterarStatus", { id: "roi-calculadora-v1", status: "publicado" }), recusa("confirmacao"));
    await assert.rejects(chamarAdmin("roi.publicar", { id: "../roi", confirmacao: true }), recusa(null, "invalid-argument"));
    await assert.rejects(chamarAdmin("roi.publicar", { id: "roi-inexistente", confirmacao: true }), recusa(null, "not-found"));
    assert.equal(banco.ler("caixa_roi/roi-calculadora-v1").status, "validado");

    const r = await chamarAdmin("roi.publicar", { id: "roi-calculadora-v1", confirmacao: true, motivo: "Metodologia recebida do autor" });
    assert.equal(r.status, "publicado");
    assert.deepEqual(r.despublicados, []);
    const calc = banco.ler("caixa_roi/roi-calculadora-v1");
    assert.equal(calc.status, "publicado");
    assert.equal(calc.responsavel, UID_ADMIN, "sem responsável informado, fica quem publicou");
    assert.equal(calc.publicadoPor, UID_ADMIN);
    assert.ok(util.ms(calc.publicadoEm) > 0);
    assert.ok(util.ms(calc.aprovadoEm) > 0);
    assert.equal(conteudoRoi.roiNumericoDisponivel(calc), true);
    assert.deepEqual(publicados(banco), ["roi-calculadora-v1"]);
    assert.equal(banco.ler("caixa_config/geral").roiPublicado, "roi-calculadora-v1");

    // O modelo qualitativo continua publicável e substitui o anterior.
    const r2 = await chamarAdmin("roi.alterarStatus", { id: "roi-v1", status: "publicado", confirmacao: true });
    assert.deepEqual(r2.despublicados, ["roi-calculadora-v1"]);
    assert.deepEqual(publicados(banco), ["roi-v1"]);
    const calc2 = banco.ler("caixa_roi/roi-calculadora-v1");
    assert.equal(calc2.status, "validado");
    assert.equal(calc2.substituidoPor, "roi-v1");
    assert.equal(calc2.despublicadoPor, UID_ADMIN);
    assert.ok(util.ms(calc2.despublicadoEm) > 0);
    assert.equal(banco.ler("caixa_config/geral").roiPublicado, "roi-v1");

    const audRoi = auditoriaDe(banco).filter((a) => a.entidade && a.entidade.tipo === "roi");
    assert.ok(audRoi.some((a) => a.acao === "roi.publicar" && a.entidade.id === "roi-calculadora-v1" && a.ator === UID_ADMIN && a.motivo === "Metodologia recebida do autor"));
    assert.ok(
      audRoi.some((a) => a.entidade.id === "roi-calculadora-v1" && a.detalhes.de === "publicado" && a.detalhes.para === "validado" && a.detalhes.substituidoPor === "roi-v1"),
      "despublicação do anterior auditada"
    );
    assert.ok(audRoi.some((a) => a.entidade.id === "roi-v1" && a.detalhes.para === "publicado"));

    // Despublicar também muda o telão: exige confirmação.
    await assert.rejects(chamarAdmin("roi.alterarStatus", { id: "roi-v1", status: "validado" }), recusa("confirmacao"));
    await chamarAdmin("roi.alterarStatus", { id: "roi-v1", status: "validado", confirmacao: true });
    assert.deepEqual(publicados(banco), []);
    assert.equal(banco.ler("caixa_config/geral").roiPublicado, null);
    assert.equal(banco.ler("caixa_roi/roi-v1").despublicadoPor, UID_ADMIN);
    // Fora da publicação, status muda sem confirmação.
    await chamarAdmin("roi.alterarStatus", { id: "roi-v1", status: "rascunho" });
    assert.equal(banco.ler("caixa_roi/roi-v1").aprovadoEm, null);
  });
});

test("admin: modelo de ROI com números incompletos não é publicado", async () => {
  await comMemDb({}, async (banco) => {
    await chamarAdmin("sementes.garantir", {});
    const parcial = await chamarAdmin("roi.criarVersao", {
      rotulo: "Modelo parcial",
      fonte: "Teste",
      responsavel: "Equipe de teste",
      niveis: [{ nivel: 1, unidade: "%", min: 1, max: 2 }],
    });
    await assert.rejects(chamarAdmin("roi.publicar", { id: parcial.id, confirmacao: true }), recusa("incompleto"));
    const semUnidade = await chamarAdmin("roi.criarVersao", {
      rotulo: "Modelo sem unidade",
      fonte: "Teste",
      niveis: [1, 2, 3, 4].map((nivel) => ({ nivel, min: nivel, max: nivel + 1 })),
    });
    await assert.rejects(chamarAdmin("roi.publicar", { id: semUnidade.id, confirmacao: true }), recusa("incompleto"));
    const completo = await chamarAdmin("roi.criarVersao", {
      rotulo: "Modelo completo",
      fonte: "Teste",
      responsavel: "Equipe de teste",
      niveis: [1, 2, 3, 4].map((nivel) => ({ nivel, unidade: "multiplo", min: nivel, max: nivel + 1 })),
    });
    await chamarAdmin("roi.publicar", { id: completo.id, confirmacao: true });
    const m = banco.ler(`caixa_roi/${completo.id}`);
    assert.equal(m.responsavel, "Equipe de teste", "responsável informado é mantido");
    assert.equal(m.publicadoPor, UID_ADMIN);
    assert.deepEqual(publicados(banco), [completo.id]);
  });
});

const VERSOES_ABERTA = Object.freeze({
  questionario: "q-caixa-v2",
  pontuacao: "pont-v1",
  praticas: "prat-v2",
  recomendacao: "rec-v1",
  benchmarks: { br: "br-educorp-v1", eua: "eua-bersin-v1" },
  roi: "roi-v1",
});

function sessaoDeTeste(status, extra = {}) {
  return {
    status,
    titulo: `Sessão ${status}`,
    slug: `sessao-${status}`,
    data: "2026-12-08",
    demo: false,
    escolas: [{ id: "esc_aaaa1111", rotulo: "Escola 1", codigo: status === "rascunho" ? null : "A", ordem: 1 }],
    escolaIds: ["esc_aaaa1111"],
    privacidade: { k: 5, modo: "anonimo", nominalPermitido: false, amostraLimitadaAbaixoDe: 10 },
    versoes: JSON.parse(JSON.stringify(VERSOES_ABERTA)),
    agregadoGeracao: 0,
    ...extra,
  };
}

test("admin: sessoes.atualizarRoi troca só o modelo de ROI da sessão aberta, com confirmação e auditoria", async () => {
  const sub = { escolaId: "esc_aaaa1111", respostas: { Q01: "h5upd" }, total: 22, nivel: 2, valida: true };
  await comMemDb(
    {
      "caixa_sessoes/ses_abertaaaaa": sessaoDeTeste("aberta"),
      "caixa_sessoes/ses_abertaaaaa/submissoes/sub_aaaaaaaa": sub,
      "caixa_sessoes/ses_encerrada1": sessaoDeTeste("encerrada"),
      "caixa_sessoes/ses_rascunhoaa": sessaoDeTeste("rascunho"),
      "caixa_sessoes/ses_arquivada1": sessaoDeTeste("arquivada"),
    },
    async (banco) => {
      await chamarAdmin("sementes.garantir", {});
      const dados = { sessaoId: "ses_abertaaaaa", roiId: "roi-calculadora-v1", confirmacao: true };
      await assert.rejects(chamarAdmin("sessoes.atualizarRoi", { ...dados, confirmacao: undefined }), recusa("confirmacao"));
      await assert.rejects(chamarAdmin("sessoes.atualizarRoi", dados), recusa("nao_publicado"), "calculadora ainda só validada");
      await chamarAdmin("roi.publicar", { id: "roi-calculadora-v1", confirmacao: true });
      await assert.rejects(chamarAdmin("sessoes.atualizarRoi", { ...dados, roiId: "roi-nao-existe" }), recusa(null, "not-found"));
      await assert.rejects(chamarAdmin("sessoes.atualizarRoi", { ...dados, roiId: "a/b" }), recusa(null, "invalid-argument"));
      await assert.rejects(chamarAdmin("sessoes.atualizarRoi", { ...dados, sessaoId: "ses_rascunhoaa" }), recusa("status"));
      await assert.rejects(chamarAdmin("sessoes.atualizarRoi", { ...dados, sessaoId: "ses_arquivada1" }), recusa("status"));
      await assert.rejects(chamarAdmin("sessoes.atualizarRoi", { ...dados, sessaoId: "ses_naoexiste1" }), recusa(null, "not-found"));
      assert.equal(banco.ler("caixa_sessoes/ses_abertaaaaa").versoes.roi, "roi-v1", "recusas não gravam nada");

      const r = await chamarAdmin("sessoes.atualizarRoi", { ...dados, motivo: "Modelo publicado depois da abertura" });
      assert.equal(r.alterado, true);
      assert.equal(r.de, "roi-v1");
      assert.equal(r.roi, "roi-calculadora-v1");
      assert.equal(r.sessao.versoes.roi, "roi-calculadora-v1");
      const s = banco.ler("caixa_sessoes/ses_abertaaaaa");
      assert.equal(s.status, "aberta");
      assert.deepEqual(s.versoes, { ...VERSOES_ABERTA, roi: "roi-calculadora-v1" }, "só o ROI muda");
      assert.equal(s.roiAtualizadoPor, UID_ADMIN);
      assert.ok(util.ms(s.roiAtualizadoEm) > 0);
      assert.deepEqual(banco.ler("caixa_sessoes/ses_abertaaaaa/submissoes/sub_aaaaaaaa"), sub, "respostas intocadas");
      const aud = auditoriaDe(banco).filter((a) => a.acao === "sessoes.atualizarRoi");
      assert.equal(aud.length, 1);
      assert.deepEqual(aud[0].entidade, { tipo: "sessao", id: "ses_abertaaaaa" });
      assert.deepEqual(aud[0].detalhes, { status: "aberta", de: "roi-v1", para: "roi-calculadora-v1" });
      assert.equal(aud[0].motivo, "Modelo publicado depois da abertura");

      // Repetir não grava nem audita de novo.
      const r2 = await chamarAdmin("sessoes.atualizarRoi", dados);
      assert.equal(r2.alterado, false);
      assert.equal(auditoriaDe(banco).filter((a) => a.acao === "sessoes.atualizarRoi").length, 1);
      // Encerrada também pode.
      assert.equal((await chamarAdmin("sessoes.atualizarRoi", { ...dados, sessaoId: "ses_encerrada1" })).alterado, true);
      assert.equal(banco.ler("caixa_sessoes/ses_encerrada1").status, "encerrada");
    }
  );
});

test("admin: benchmark novo aceita modelo de origem opcional e saneado; a listagem devolve", async () => {
  await comMemDb({}, async () => {
    await chamarAdmin("sementes.garantir", {});
    const base = { grupo: "br", rotulo: "Brasil — nova amostra", percentuais: [40, 30, 20, 10] };
    const a = await chamarAdmin("benchmarks.criarVersao", { ...base, modeloOrigem: "  Nomenclatura\n\tanterior   (2025) " });
    assert.equal(a.modeloOrigem, "Nomenclatura anterior (2025)");
    const b = await chamarAdmin("benchmarks.criarVersao", { ...base, grupo: "eua" });
    assert.equal(b.modeloOrigem, null);
    const c = await chamarAdmin("benchmarks.criarVersao", { ...base, modeloOrigem: "x".repeat(400) });
    assert.equal(c.modeloOrigem.length, 150);
    const d = await chamarAdmin("benchmarks.criarVersao", { ...base, modeloOrigem: { injetado: true } });
    assert.equal(d.modeloOrigem, null);
    const lista = await chamarAdmin("benchmarks.listar", {});
    for (const x of lista) assert.ok("modeloOrigem" in x, x.id);
    assert.equal(lista.find((x) => x.id === a.id).modeloOrigem, "Nomenclatura anterior (2025)");
    assert.equal(lista.find((x) => x.id === b.id).modeloOrigem, null);
    for (const s of SEMENTES_BM) assert.equal(lista.find((x) => x.id === s.id).modeloOrigem, s.modeloOrigem);
  });
});

test("admin: sessão nova congela q-caixa-v2 e prat-v2; sem publicado, o ROI é o qualitativo", async () => {
  await comMemDb({}, async () => {
    const v = await adminMod.versoesAtuais();
    assert.equal(v.questionario, "q-caixa-v2");
    assert.equal(v.praticas, "prat-v2");
    assert.equal(v.roi, conteudoRoi.SEMENTE_ROI.id, "nada publicado: hipótese qualitativa, nunca a calculadora em validação");
    assert.deepEqual(v.benchmarks, { br: "br-educorp-v1", eua: "eua-bersin-v1" });
    const s = await chamarAdmin("sessoes.criar", { titulo: "Sessão da revisão", data: "2026-12-08", demo: true });
    assert.equal(s.versoes.questionario, "q-caixa-v2");
    assert.equal(s.versoes.praticas, "prat-v2");
    await chamarAdmin("roi.publicar", { id: "roi-calculadora-v1", confirmacao: true });
    assert.equal((await adminMod.versoesAtuais()).roi, "roi-calculadora-v1");
  });
});

test("painel: rascunho mostra o ROI publicado atual; aberta mostra o congelado até sessoes.atualizarRoi", async () => {
  await comMemDb(
    {
      "caixa_sessoes/ses_rascunhoaa": sessaoDeTeste("rascunho"),
      "caixa_sessoes/ses_abertaaaaa": sessaoDeTeste("aberta"),
    },
    async (banco) => {
      await chamarAdmin("sementes.garantir", {});
      const ler = (id) => util.lerSessao(id);
      const modelo = async (id) => (await painel.construirVisao(await ler(id), { papel: "admin" })).roi.modelo;

      // Nada publicado: os dois ficam qualitativos.
      assert.equal((await painel.modeloRoiDaSessao(await ler("ses_rascunhoaa"))).id, "roi-v1");
      assert.equal((await modelo("ses_rascunhoaa")).numerico, false);

      await chamarAdmin("roi.publicar", { id: "roi-calculadora-v1", confirmacao: true });
      const mr = await modelo("ses_rascunhoaa");
      assert.equal(mr.id, "roi-calculadora-v1", "rascunho pré-visualiza o publicado atual");
      assert.equal(mr.numerico, true);
      const ma = await modelo("ses_abertaaaaa");
      assert.equal(ma.id, "roi-v1", "aberta segue com o congelado na abertura");
      assert.equal(ma.numerico, false);

      await chamarAdmin("sessoes.atualizarRoi", { sessaoId: "ses_abertaaaaa", roiId: "roi-calculadora-v1", confirmacao: true });
      const ma2 = await modelo("ses_abertaaaaa");
      assert.equal(ma2.id, "roi-calculadora-v1");
      assert.equal(ma2.numerico, true);

      // Despublicado (outro modelo publicado no lugar), os números saem do
      // telão na hora, mesmo na sessão que o congelou.
      await chamarAdmin("roi.publicar", { id: "roi-v1", confirmacao: true });
      const ma3 = await modelo("ses_abertaaaaa");
      assert.equal(ma3.id, "roi-calculadora-v1");
      assert.equal(ma3.numerico, false);
      assert.equal(banco.ler("caixa_sessoes/ses_abertaaaaa").versoes.roi, "roi-calculadora-v1");
    }
  );
});

test("auditoria: detalhes sem PII em claro", () => {
  const d = auditoria.limparDetalhes({ email: "a@b.com", nome: "Ana", motivo: "pedido de ana@x.com", alvo: "a•••@x.com", n: 3, lista: [{ to: "x@y.com", ok: true }] });
  assert.equal("email" in d, false);
  assert.equal("nome" in d, false);
  assert.equal(d.motivo, "pedido de [e-mail omitido]");
  assert.equal(d.alvo, "a•••@x.com");
  assert.deepEqual(d.lista, [{ ok: true }]);
});

test("config: região, CORS e política", () => {
  assert.equal(config.REGIAO, "southamerica-east1");
  assert.ok(config.CORS_ORIGENS.some((r) => r.test("https://alunbusiness.md")));
  assert.ok(config.CORS_ORIGENS.some((r) => r.test("https://www.alunbusiness.md")));
  assert.ok(config.CORS_ORIGENS.some((r) => r.test("http://localhost:4000")));
  assert.ok(!config.CORS_ORIGENS.some((r) => r.test("https://alunbusiness.md.evil.com")));
  assert.ok(!config.CORS_ORIGENS.some((r) => r.test("https://evil.com")));
  assert.deepEqual(config.POLITICA.retentativasMin, [2, 10, 30, 120]);
  assert.equal(config.POLITICA.rascunhoDias, 7);
});

test("index: exporta as nove funções em southamerica-east1", () => {
  const idx = require("../index.js");
  const nomes = ["caixaSessaoPublica", "caixaRascunhoCriar", "caixaRascunhoObter", "caixaRascunhoSalvar", "caixaEnviar", "caixaPainel", "caixaAdmin", "caixaWorkerEnvios", "caixaManutencao"];
  assert.deepEqual(Object.keys(idx).sort(), [...nomes].sort());
  for (const n of nomes) {
    const ep = idx[n].__endpoint;
    assert.deepEqual(ep.region, ["southamerica-east1"], n);
  }
  assert.ok(idx.caixaWorkerEnvios.__endpoint.scheduleTrigger, "worker agendado");
  assert.equal(idx.caixaManutencao.__endpoint.scheduleTrigger.timeZone, "America/Sao_Paulo");
  // Público sem login não recebe segredos que não usa.
  assert.equal((idx.caixaSessaoPublica.__endpoint.secretEnvironmentVariables || []).length, 0);
  assert.equal((idx.caixaPainel.__endpoint.secretEnvironmentVariables || []).length, 0);
  assert.equal(idx.caixaEnviar.__endpoint.secretEnvironmentVariables.length, 2);
});

// ---------------------------------------------------------------------------
// Correções da revisão (A01–A36): travas de regressão
// ---------------------------------------------------------------------------

const fsNode = require("node:fs");
const MARCA_INSTALADA = fsNode.existsSync(config.ARQUIVO_MARCA_CAIXA);
const DEPS_FALSAS = {
  gerarCertificado: async () => new Uint8Array([37, 80, 68, 70, 45]),
  montarEmail: async ({ primeiroNome }) => ({ subject: "Assunto", text: `Olá, ${primeiroNome}!`, html: "<p>x</p>" }),
  nomeArquivo: (c) => `Certificado_CAIXA_${c}.pdf`,
};
const chamarComo = (uid, acao, dados) => adminMod.admin({ auth: { uid }, data: { acao, dados } });

function sessaoWorker(extra = {}) {
  return {
    ...sessaoDeTeste("aberta"),
    certificado: { ativo: true, titulo: "Palestra", dataTexto: "8 de dezembro de 2026", marcaAprovada: false, atrasoMinutos: 30 },
    email: { assunto: "Assunto" },
    ...extra,
  };
}

function envioBase(id, sessaoId, participanteId, extra = {}) {
  return {
    sessaoId,
    submissaoId: id,
    participanteId,
    codigo: "CX-AAAA-BBBB",
    status: "scheduled",
    tentativa: 1,
    cicloInicio: 1,
    reivindicacoes: 0,
    leaseAte: null,
    leaseId: null,
    mailDocId: null,
    erro: null,
    historico: [],
    ...extra,
  };
}

test("A01: landing em cache não gasta o limite por IP — sala inteira atrás do mesmo NAT", async () => {
  const sessao = {
    slug: "sala-cheia",
    titulo: "Sala cheia",
    status: "aberta",
    escolas: [{ id: "esc_aaaaaa", rotulo: "Escola 1", codigo: "A" }],
    versoes: { questionario: VERSAO_Q, pontuacao: "pont-v1" },
  };
  let leituras = 0;
  const base = fakeDb({ "caixa_slugs/sala-cheia": { sessaoId: "ses_salacheia1" }, "caixa_sessoes/ses_salacheia1": sessao });
  util.definirDb({ collection: (n) => (leituras++, base.collection(n)) });
  publico._cachePublico.clear();
  try {
    const req = { data: { slug: "sala-cheia" }, rawRequest: { headers: { "x-forwarded-for": "198.51.100.41" } } };
    // 300 pessoas × landing + diagnóstico no mesmo IP, em rajada.
    const r = await Promise.allSettled(Array.from({ length: 600 }, () => publico.sessaoPublica(req)));
    const bloqueadas = r.filter((x) => x.status === "rejected");
    assert.equal(bloqueadas.length, 0, `bloqueadas: ${bloqueadas.length}`);
    assert.ok(r.every((x) => x.value.disponivel === true));
    assert.ok(leituras <= 4, `leituras do banco: ${leituras}`);
  } finally {
    util.definirDb(null);
    publico._cachePublico.clear();
  }
});

test("A01: slugs variados (sempre fora do cache) continuam limitados por IP", async () => {
  util.definirDb(fakeDb({}));
  publico._cachePublico.clear();
  try {
    let bloqueadas = 0;
    for (let i = 0; i < 120; i++) {
      try {
        await publico.sessaoPublica({ data: { slug: `nao-existe-${i}x` }, rawRequest: { headers: { "x-forwarded-for": "198.51.100.42" } } });
      } catch (e) {
        assert.equal(e.code, "resource-exhausted");
        bloqueadas++;
      }
    }
    assert.ok(bloqueadas >= 120 - config.POLITICA.limiteIpPorMin, `bloqueadas: ${bloqueadas}`);
  } finally {
    util.definirDb(null);
    publico._cachePublico.clear();
  }
});

test("A01: 150 pessoas pelo mesmo IP no mesmo minuto (landing, diagnóstico, cadastro): 0 bloqueios", async () => {
  assert.equal(seg.limitadorIpCadastro.limite, config.POLITICA.limiteIpCadastroPorMin);
  assert.ok(config.POLITICA.limiteIpCadastroPorMin >= 300, "cadastro precisa caber numa sala cheia (PRD §17)");
  await comMemDb(
    {
      "caixa_slugs/sessao-aberta": { sessaoId: "ses_abertaaaaa" },
      "caixa_sessoes/ses_abertaaaaa": sessaoWorker(),
    },
    async (banco) => {
      publico._cachePublico.clear();
      const rawRequest = { headers: { "x-forwarded-for": "198.51.100.43" } };
      let bloqueios = 0;
      for (let i = 0; i < 150; i++) {
        try {
          await publico.sessaoPublica({ data: { slug: "sessao-aberta" }, rawRequest });
          await publico.sessaoPublica({ data: { slug: "sessao-aberta" }, rawRequest });
          await publico.rascunhoCriar({
            data: { sessaoId: "ses_abertaaaaa", nome: `Pessoa ${i}`, email: `p${i}@exemplo.com`, escolaId: "esc_aaaa1111", avisoVersao: "aviso-v2", ciencia: true },
            rawRequest,
          });
        } catch (e) {
          if (e.code === "resource-exhausted") bloqueios++;
          else throw e;
        }
      }
      assert.equal(bloqueios, 0);
      assert.equal(banco.listar("caixa_rascunhos").length, 150);
      publico._cachePublico.clear();
    }
  );
});

test("A31: e-mail recusa erros de digitação que não entregam; invisíveis saem antes", () => {
  for (const ok of ["joão@exemplo.com.br", "ana@exêmplo.com", "x@sub-dom.caixa.gov.br", "o'neil@x.com", "a@xn--80ak6aa92e.xn--p1ai", "ana@gmail.com​"]) {
    assert.equal(cripto.validarEmail(ok), true, ok);
  }
  for (const ruim of ["ana@gmail.com.", "ana@x.com,", "ana@gmail.com;", "ana@gmail,com.br", "ana@gmail..com", "ana..silva@x.com", ".ana@x.com", "ana.@x.com", "ana@-x.com", "ana@x-.com", "a@b@c.com", `${"a".repeat(65)}@x.com`]) {
    assert.equal(cripto.validarEmail(ruim), false, ruim);
  }
  // Caractere invisível colado não cria outra "pessoa" nem vai para o envio.
  assert.equal(cripto.hmacEmail("ana@gmail.com​"), cripto.hmacEmail("ana@gmail.com"));
  assert.equal(cripto.hmacEmail("﻿Ana@Gmail.com"), cripto.hmacEmail("ana@gmail.com"));
  assert.equal(cripto.limparEmail(" Ana@Gmail.com​ "), "Ana@Gmail.com");
});

test("A12: classificação — só é bounce o que é do destinatário; 4xx, cota e saudação repetem", () => {
  const trans = [
    "550 5.4.5 Daily user sending quota exceeded",
    "Error: Mail command failed: 550-5.4.5 Daily user sending limit exceeded.",
    "Error: Data command failed: 550-5.4.5 Daily user sending quota exceeded.",
    "Error: Invalid greeting. response=421 Service not available",
    "Invalid greeting. response=421 4.7.0 Try again later",
    "450 4.2.0 <a@b.com>: Recipient address rejected: Greylisted",
    "451 4.7.500 Server busy. Please try again later",
    "452 4.5.3 Too many recipients",
    "connect ECONNREFUSED 142.250.0.1:587",
    "Error: Connection timeout",
  ];
  const perm = [
    "550 5.1.1 <x@y.com>: Recipient address rejected: User unknown",
    "Error: Can't send mail - all recipients were rejected: 553-5.1.3 The recipient address <joao..silva@gmail.com> is not a valid RFC-5321 address.",
    "No recipients defined",
    "Invalid recipient",
    "553 mailbox name not allowed",
    "5.7.1 rejected",
  ];
  for (const m of trans) assert.equal(envios.classificarErro(m), "transitorio", m);
  for (const m of perm) assert.equal(envios.classificarErro(m), "permanente", m);
});

test("A10/A13: erro do SMTP guardado sem o endereço; lease expirado da extensão é entrega incerta", () => {
  const agora = 100 * MIN;
  const envio = { status: "sending", tentativa: 1, cicloInicio: 1, enviadoEm: agora - 2 * MIN };
  const d = envios.decidirConferencia({ envio, mail: { delivery: { state: "ERROR", error: "550 5.1.1 <a@b.com>: Recipient address rejected" } }, agoraMs: agora });
  assert.equal(d.para, "bounced");
  assert.equal(d.erro.includes("a@b.com"), false, d.erro);
  assert.match(d.erro, /\[e-mail omitido\]/);
  const t = envios.decidirConferencia({ envio, mail: { delivery: { state: "ERROR", error: "Message processing lease expired." } }, agoraMs: agora });
  assert.equal(t.para, "unknown_delivery", "não reenvia sozinho: poderia duplicar");
});

test("A11: motivo digitado vai para a auditoria e para os documentos sem e-mail em claro", async () => {
  const e = auditoria.entrada({ acao: "x", motivo: "pedido de ana@x.com; conferido com a•••@x.com" });
  assert.equal(e.motivo, "pedido de [e-mail omitido]; conferido com a•••@x.com");
  await comMemDb(
    {
      "caixa_sessoes/ses_abertaaaaa": sessaoWorker(),
      "caixa_envios/sub_cancela01": envioBase("sub_cancela01", "ses_abertaaaaa", "p1", { filaVence: util.ts(Date.now() + MIN) }),
    },
    async (banco) => {
      await chamarAdmin("envios.cancelar", { envioId: "sub_cancela01", motivo: "titular ana.souza@gmail.com pediu" });
      assert.equal(banco.ler("caixa_envios/sub_cancela01").canceladoMotivo, "titular [e-mail omitido] pediu");
      const aud = banco.listar("caixa_auditoria").find((a) => a.acao === "envios.cancelar");
      assert.equal(aud.motivo, "titular [e-mail omitido] pediu");
    }
  );
});

test("A10: titulares.excluir não deixa o e-mail no erro do envio; envios.resumo sai redigido", async () => {
  const email = "maria.souza@exemplo.com.br";
  const hmac = cripto.hmacEmail(email);
  await comMemDb(
    {
      "caixa_sessoes/ses_abertaaaaa": sessaoWorker(),
      [`caixa_sessoes/ses_abertaaaaa/participantes/${hmac}`]: { nome: cripto.cifrar("Maria Souza"), email: cripto.cifrar(email), submissaoId: "sub_bounce001" },
      "caixa_envios/sub_bounce001": envioBase("sub_bounce001", "ses_abertaaaaa", hmac, {
        status: "bounced",
        erro: `550 5.1.1 <${email}>: Recipient address rejected`, // texto cru legado
      }),
    },
    async (banco) => {
      const r = await chamarAdmin("envios.resumo", { sessaoId: "ses_abertaaaaa" });
      assert.equal(JSON.stringify(r).includes(email), false, "resumo redige o erro");
      const x = await chamarAdmin("titulares.excluir", { sessaoId: "ses_abertaaaaa", email, motivo: "pedido do titular" });
      assert.equal(x.excluido, true);
      const sobra = JSON.stringify([...banco._dados.entries()]);
      assert.equal(sobra.includes(email), false, "o endereço não sobrevive em lugar nenhum");
    }
  );
});

test("A09: docs de `mail` de bounced/failed/incerto têm prazo; reenvio não cancela; doc em curso fica", async () => {
  const T0 = Date.parse("2026-12-08T15:00:00Z");
  const sid = "ses_abertaaaaa";
  const mail = (envioId, t, delivery, criadoMs = T0 - 2 * MIN) => ({
    to: ["pessoa@exemplo.com"],
    message: { subject: "s", text: "Olá, Pessoa!", attachments: [{ content: "JVBERi0=", encoding: "base64" }] },
    origem: "caixa_certificado",
    sessaoId: sid,
    envioId,
    criadoEm: util.ts(criadoMs),
    ...(delivery ? { delivery } : {}),
  });
  const sending = (id, extra = {}) =>
    envioBase(id, sid, "p1", { status: "sending", mailDocId: `caixa_${id}_t1`, enviadoEm: util.ts(T0 - 2 * MIN), filaConferir: util.ts(T0 - MIN), ...extra });
  await comMemDb(
    {
      [`caixa_sessoes/${sid}`]: sessaoWorker(),
      "caixa_envios/sub_bounce001": sending("sub_bounce001"),
      "mail/caixa_sub_bounce001_t1": mail("sub_bounce001", 1, { state: "ERROR", error: "550 5.1.1 <pessoa@exemplo.com>: User unknown" }),
      "caixa_envios/sub_falhou001": sending("sub_falhou001", { tentativa: 5 }),
      "mail/caixa_sub_falhou001_t1": mail("sub_falhou001", 1, { state: "ERROR", error: "Error: Connection timeout" }),
      "caixa_envios/sub_incerto01": sending("sub_incerto01", { enviadoEm: util.ts(T0 - 31 * MIN) }),
      "mail/caixa_sub_incerto01_t1": mail("sub_incerto01", 1, { state: "PROCESSING" }),
      // Reenvio em curso: t1 (antigo, aceito) deve sumir; t2 (atual) fica.
      "caixa_envios/sub_emcurso1": envioBase("sub_emcurso1", sid, "p1", {
        status: "sending",
        tentativa: 2,
        mailDocId: "caixa_sub_emcurso1_t2",
        filaLimpeza: util.ts(T0 - MIN),
      }),
      "mail/caixa_sub_emcurso1_t1": mail("sub_emcurso1", 1, { state: "SUCCESS" }),
      "mail/caixa_sub_emcurso1_t2": mail("sub_emcurso1", 2, null, T0),
      // Sobra antiga sem fila de limpeza (ex.: cancelado no meio das retentativas).
      "mail/caixa_sub_sobra0001_t1": mail("sub_sobra0001", 1, { state: "ERROR", error: "x" }, T0 - 40 * 24 * 60 * MIN),
    },
    async (banco) => {
      await envios.processarFila({ agora: new Date(T0), deps: DEPS_FALSAS });
      const ler = (id) => banco.ler(`caixa_envios/${id}`);
      assert.equal(ler("sub_bounce001").status, "bounced");
      assert.equal(ler("sub_falhou001").status, "failed");
      assert.equal(ler("sub_incerto01").status, "unknown_delivery");
      for (const id of ["sub_bounce001", "sub_falhou001", "sub_incerto01"]) assert.ok(ler(id).filaLimpeza, `${id} sem fila de limpeza`);
      assert.equal(ler("sub_bounce001").erro.includes("pessoa@exemplo.com"), false);

      // Reenvio manual do devolvido mantém a fila de limpeza.
      await chamarAdmin("envios.reenviar", { envioId: "sub_bounce001", motivo: "endereço revisado", confirmacao: true });
      assert.ok(ler("sub_bounce001").filaLimpeza, "reenvio não apaga a limpeza");

      const D = 24 * 60 * MIN;
      const st = await envios.manutencao({ agora: new Date(T0 + 8 * D) });
      const existe = (id) => banco.ler(`mail/${id}`) !== undefined;
      assert.equal(existe("caixa_sub_falhou001_t1"), false);
      assert.equal(existe("caixa_sub_bounce001_t1"), false);
      assert.equal(existe("caixa_sub_incerto01_t1"), true, "incerto fica 30 dias para reconciliar");
      assert.equal(existe("caixa_sub_emcurso1_t1"), false, "tentativa antiga some");
      assert.equal(existe("caixa_sub_emcurso1_t2"), true, "tentativa em curso fica");
      assert.ok(ler("sub_emcurso1").filaLimpeza, "reagendado");
      assert.equal(existe("caixa_sub_sobra0001_t1"), false, "rede de segurança");
      assert.ok(st.mailsVelhosApagados >= 1);

      await envios.manutencao({ agora: new Date(T0 + 31 * D) });
      assert.equal(existe("caixa_sub_incerto01_t1"), false);
      assert.equal(existe("caixa_sub_emcurso1_t2"), true, "doc atual de envio em sending fica mesmo na rede de segurança");
    }
  );
});

test("A13: entrega incerta com lease vencido sai do beco: reenvio com segunda confirmação", async () => {
  const sid = "ses_abertaaaaa";
  const incerto = (id) => envioBase(id, sid, "p1", { status: "unknown_delivery", mailDocId: `caixa_${id}_t1` });
  await comMemDb(
    {
      [`caixa_sessoes/${sid}`]: sessaoWorker(),
      "caixa_envios/sub_lease0001": incerto("sub_lease0001"),
      "mail/caixa_sub_lease0001_t1": { envioId: "sub_lease0001", delivery: { state: "PROCESSING", leaseExpireTime: util.ts(Date.now() - 31 * MIN) } },
      "caixa_envios/sub_lease0002": incerto("sub_lease0002"),
      "mail/caixa_sub_lease0002_t1": { envioId: "sub_lease0002", delivery: { state: "PROCESSING", leaseExpireTime: util.ts(Date.now() + 30 * 1000) } },
      "caixa_envios/sub_lease0003": incerto("sub_lease0003"),
      "mail/caixa_sub_lease0003_t1": { envioId: "sub_lease0003", delivery: { state: "PROCESSING" } },
    },
    async (banco) => {
      const dados = { motivo: "conferido no provedor", confirmacao: true };
      await assert.rejects(chamarAdmin("envios.reenviar", { ...dados, envioId: "sub_lease0001" }), recusa("incerto"));
      await assert.rejects(chamarAdmin("envios.reenviar", { ...dados, envioId: "sub_lease0002" }), recusa("em_andamento"), "lease válido ainda pode concluir");
      await assert.rejects(chamarAdmin("envios.reenviar", { ...dados, envioId: "sub_lease0003" }), recusa("em_andamento"));
      const r = await chamarAdmin("envios.reenviar", { ...dados, envioId: "sub_lease0001", aceitarPossivelDuplicidade: true });
      assert.equal(r.status, "scheduled");
      assert.equal(r.tentativa, 2);
      const e = banco.ler("caixa_envios/sub_lease0001");
      assert.match(e.historico[e.historico.length - 1].nota, /incerta/);
      const aud = banco.listar("caixa_auditoria").find((a) => a.acao === "envios.reenviar" && a.entidade.id === "sub_lease0001");
      assert.equal(aud.detalhes.incerto, true);
    }
  );
});

test("A14: uma rodada do worker drena bem mais que 25 vencidos, com teto e concorrência", async () => {
  const T0 = Date.parse("2026-12-08T15:00:00Z");
  const sid = "ses_vazao0001";
  const inicial = { [`caixa_sessoes/${sid}`]: sessaoWorker() };
  for (let i = 0; i < 300; i++) {
    const id = `sub_v${String(i).padStart(6, "0")}`;
    inicial[`caixa_sessoes/${sid}/participantes/p${i}`] = { nome: cripto.cifrar(`Pessoa ${i}`), email: cripto.cifrar(`p${i}@exemplo.com`) };
    inicial[`caixa_envios/${id}`] = envioBase(id, sid, `p${i}`, { filaVence: util.ts(T0 + 30 * MIN + (i % 300) * 1000) });
  }
  await comMemDb(inicial, async (banco) => {
    const max = config.POLITICA.maxEnviosPorRodada;
    assert.ok(max >= 100, "teto por rodada acima do pico do PRD §17 (100/min)");
    let emVoo = 0;
    let picoEmVoo = 0;
    const deps = {
      ...DEPS_FALSAS,
      gerarCertificado: async () => {
        emVoo++;
        picoEmVoo = Math.max(picoEmVoo, emVoo);
        await new Promise((r) => setImmediate(r));
        emVoo--;
        return new Uint8Array([37, 80, 68, 70, 45]);
      },
    };
    const st1 = await envios.processarFila({ agora: new Date(T0 + 36 * MIN), deps });
    assert.equal(st1.reivindicados, max);
    assert.equal(st1.enviados, max);
    assert.ok(st1.lotes > 1);
    assert.equal(st1.sobraram, true);
    assert.ok(st1.atrasoMaxMin >= 5, `atraso medido: ${st1.atrasoMaxMin}`);
    assert.ok(picoEmVoo > 1 && picoEmVoo <= config.POLITICA.concorrenciaWorker, `PDFs em paralelo: ${picoEmVoo}`);
    const st2 = await envios.processarFila({ agora: new Date(T0 + 37 * MIN), deps: DEPS_FALSAS });
    assert.equal(st1.reivindicados + st2.reivindicados, 300);
    const st3 = await envios.processarFila({ agora: new Date(T0 + 38 * MIN), deps: DEPS_FALSAS });
    assert.equal(st3.reivindicados, 0);
    const lista = banco.listar("caixa_envios");
    assert.ok(lista.every((e) => e.status === "sending"), "todos foram para o provedor, sem duplicar");
    assert.equal(banco.listar("mail").length, 300);
  });
});

test("A32: saudação do e-mail normaliza nome em caixa alta (Olá, Maria!)", async () => {
  const { montarEmail } = require("../src/pdf/email");
  const deps = { ...DEPS_FALSAS, montarEmail };
  const sessao = sessaoWorker({ demo: true });
  const r = await envios.prepararMensagem({ sessao, nome: "MARIA JOSÉ DA SILVA", email: "m@x.com", codigo: "CX-A", deps });
  assert.match(r.mensagem.text, /Olá, Maria!/);
  const r2 = await envios.prepararMensagem({ sessao, nome: "McArthur Lima", email: "m@x.com", codigo: "CX-A", deps });
  assert.match(r2.mensagem.text, /Olá, McArthur!/);
});

test("A04: marca aprovada sem o arquivo oficial não abre sessão real nem gera PDF real", async () => {
  const real = sessaoWorker({ certificado: { ativo: true, titulo: "Palestra", dataTexto: "8 de dezembro de 2026", marcaAprovada: true, atrasoMinutos: 30 } });
  if (MARCA_INSTALADA) {
    await envios.prepararMensagem({ sessao: real, nome: "Ana", email: "a@x.com", codigo: "CX-A", deps: DEPS_FALSAS });
    return;
  }
  await assert.rejects(envios.prepararMensagem({ sessao: real, nome: "Ana", email: "a@x.com", codigo: "CX-A", deps: DEPS_FALSAS }), /caixa-oficial\.png/);
  // Demonstração pode usar o marcador.
  await envios.prepararMensagem({ sessao: { ...real, demo: true }, nome: "Ana", email: "a@x.com", codigo: "CX-A", deps: DEPS_FALSAS });

  const rascunho = (demo) => ({
    ...sessaoDeTeste("rascunho"),
    demo,
    certificado: { ativo: true, titulo: "Palestra", dataTexto: "8 de dezembro de 2026", marcaAprovada: true, testeEnviadoEm: util.ts(Date.now()) },
    email: { assunto: "Assunto" },
  });
  await comMemDb({ "caixa_sessoes/ses_reaaaaaaaa": rascunho(false), "caixa_sessoes/ses_demoaaaaaa": rascunho(true) }, async () => {
    const item = async (sid) => (await chamarAdmin("sessoes.checklist", { sessaoId: sid })).find((i) => i.item === "Certificado configurado e testado");
    const r = await item("ses_reaaaaaaaa");
    assert.equal(r.ok, false);
    assert.match(r.detalhe, /arquivo oficial da marca CAIXA/);
    const d = await item("ses_demoaaaaaa");
    assert.equal(d.ok, true, d.detalhe);
    await assert.rejects(chamarAdmin("envios.teste", { sessaoId: "ses_reaaaaaaaa", nome: "Pessoa Teste", email: "t@exemplo.com" }), recusa("marca_ausente"));
  });
});

test("A04: o envio de teste vale só para a configuração testada", async () => {
  const s = {
    ...sessaoDeTeste("rascunho"),
    certificado: { ativo: true, titulo: "Palestra", dataTexto: "8 de dezembro de 2026", signatario: "Guilherme", marcaAprovada: true, testeEnviadoEm: util.ts(Date.now()) },
    email: { assunto: "Assunto", assinatura: "Guilherme\nAlun Business", remetenteNome: "Alun Business", from: null, replyTo: null },
  };
  await comMemDb({ "caixa_sessoes/ses_reaaaaaaaa": s }, async (banco) => {
    const ler = () => banco.ler("caixa_sessoes/ses_reaaaaaaaa").certificado;
    // O formulário reenvia tudo; sem mudança de conteúdo o teste continua valendo.
    await chamarAdmin("sessoes.salvar", {
      sessaoId: "ses_reaaaaaaaa",
      alteracoes: { certificado: { ...s.certificado, testeEnviadoEm: undefined }, email: { ...s.email }, metaPublico: 120 },
    });
    assert.ok(ler().testeEnviadoEm, "salvar sem mudar o certificado não invalida o teste");
    await chamarAdmin("sessoes.salvar", { sessaoId: "ses_reaaaaaaaa", alteracoes: { certificado: { signatario: "Outra Pessoa" } } });
    assert.equal(ler().testeEnviadoEm, null, "signatário novo pede teste novo");
  });
});

test("A16: data por extenso acompanha a data em rascunho e na duplicação", async () => {
  await comMemDb({}, async (banco) => {
    await chamarAdmin("sementes.garantir", {});
    const s = await chamarAdmin("sessoes.criar", { titulo: "Edição dezembro", slug: "edicao-dezembro", data: "2026-12-08", demo: true });
    assert.equal(s.certificado.dataTexto, "8 de dezembro de 2026");
    // Como o formulário: manda a data nova e o texto antigo exibido.
    await chamarAdmin("sessoes.salvar", { sessaoId: s.id, alteracoes: { data: "2026-12-15", certificado: { dataTexto: "8 de dezembro de 2026", titulo: "Edição dezembro" } } });
    assert.equal(banco.ler(`caixa_sessoes/${s.id}`).certificado.dataTexto, "15 de dezembro de 2026");
    // Texto próprio digitado junto prevalece.
    await chamarAdmin("sessoes.salvar", { sessaoId: s.id, alteracoes: { data: "2026-12-16", certificado: { dataTexto: "16 de dezembro de 2026, das 9h às 12h" } } });
    assert.equal(banco.ler(`caixa_sessoes/${s.id}`).certificado.dataTexto, "16 de dezembro de 2026, das 9h às 12h");
    const ck = (await chamarAdmin("sessoes.checklist", { sessaoId: s.id })).find((i) => i.item === "Certificado configurado e testado");
    assert.doesNotMatch(ck.detalhe, /difere/, "texto que contém a data da sessão não gera aviso");

    const d = await chamarAdmin("sessoes.duplicar", { sessaoId: s.id, titulo: "Edição março 2027", data: "2027-03-15" });
    assert.equal(d.certificado.dataTexto, "15 de março de 2027");
    assert.equal(d.certificado.titulo, "Edição dezembro", "título da palestra fica");
    assert.equal(d.certificado.testeEnviadoEm, null);
    // Data herdada que não confere vira aviso (sem bloquear) no checklist.
    banco._dados.get(`caixa_sessoes/${d.id}`).certificado.dataTexto = "8 de dezembro de 2026";
    const ck2 = (await chamarAdmin("sessoes.checklist", { sessaoId: d.id })).find((i) => i.item === "Certificado configurado e testado");
    assert.match(ck2.detalhe, /difere da data da sessão/);
  });
});

test("A17: chave fora do formato barra a abertura pelo checklist, sem expor o valor", async () => {
  const original = process.env.CAIXA_CHAVE_DADOS;
  await comMemDb({ "caixa_sessoes/ses_rascunhoaa": sessaoDeTeste("rascunho") }, async () => {
    const item = async () => (await chamarAdmin("sessoes.checklist", { sessaoId: "ses_rascunhoaa" })).find((i) => i.item === "Chaves de criptografia válidas");
    assert.equal((await item()).ok, true);
    process.env.CAIXA_CHAVE_DADOS = "minha senha forte 2026";
    try {
      const r = await item();
      assert.equal(r.ok, false);
      assert.equal(r.detalhe.includes("minha senha"), false);
      assert.match(r.detalhe, /32 bytes em base64/);
    } finally {
      process.env.CAIXA_CHAVE_DADOS = original;
    }
  });
});

test("A08: sessoes.obter não entrega o mapa código→escola a palestrante nem a suporte", async () => {
  const s = sessaoDeTeste("aberta", {
    escolas: [
      { id: "esc_neg00001", rotulo: "Escola de Negócios", codigo: "B", ordem: 1 },
      { id: "esc_tec00001", rotulo: "Escola de Tecnologia", codigo: "A", ordem: 2 },
    ],
  });
  await comMemDb(
    {
      "caixa_sessoes/ses_abertaaaaa": s,
      "caixa_papeis/uid-pal": { papel: "palestrante", sessoes: ["ses_abertaaaaa"], ativo: true },
      "caixa_papeis/uid-sup": { papel: "suporte", sessoes: ["ses_abertaaaaa"], ativo: true },
    },
    async () => {
      for (const uid of ["uid-pal", "uid-sup"]) {
        const r = await chamarComo(uid, "sessoes.obter", { sessaoId: "ses_abertaaaaa" });
        assert.deepEqual(r.escolas, [
          { id: "esc_neg00001", rotulo: "Escola de Negócios" },
          { id: "esc_tec00001", rotulo: "Escola de Tecnologia" },
        ]);
        assert.equal(JSON.stringify(r).includes('"codigo"'), false, uid);
      }
      const a = await chamarAdmin("sessoes.obter", { sessaoId: "ses_abertaaaaa" });
      assert.deepEqual(a.escolas.map((e) => e.codigo), ["B", "A"], "admin segue com o mapa");
    }
  );
});

test("A27/A28: telão do admin sem 'em andamento'; troca de modo aparece mesmo com cache de outro processo", async () => {
  const s = sessaoDeTeste("aberta", { privacidade: { k: 5, modo: "nominal", nominalPermitido: true, amostraLimitadaAbaixoDe: 10 }, atualizadoEm: util.ts(Date.now() - 60000) });
  await comMemDb(
    {
      "caixa_sessoes/ses_abertaaaaa": s,
      "caixa_rascunhos/r1": { sessaoId: "ses_abertaaaaa", finalizado: false },
    },
    async (banco) => {
      await chamarAdmin("sementes.garantir", {});
      const pedir = (dados) => painel.painel({ auth: { uid: UID_ADMIN }, data: { sessaoId: "ses_abertaaaaa", ...dados } });
      assert.equal((await pedir({})).pulso.emAndamento, 1, "aba Painel do admin");
      assert.equal((await pedir({ projecao: true })).pulso.emAndamento, null, "projeção nunca leva o número");
      assert.equal((await pedir({ projecao: true })).sessao.modo, "nominal");
      // Outro serviço (caixaAdmin) grava o modo sem alcançar este cache.
      const doc = banco._dados.get("caixa_sessoes/ses_abertaaaaa");
      doc.privacidade.modo = "anonimo";
      doc.atualizadoEm = util.ts(Date.now());
      const v = await pedir({ projecao: true });
      assert.equal(v.sessao.modo, "anonimo", "a busca logo após a confirmação já vem no modo novo");
      assert.equal(JSON.stringify(v).includes("Escola 1"), false);
    }
  );
});

/**
 * Simula o arquivo oficial da marca CAIXA no deploy: marcaCaixaDisponivel()
 * dispensa o arquivo no emulador, e o arquivo real não está no repositório.
 */
async function comMarcaNoDeploy(fn) {
  const antes = process.env.FUNCTIONS_EMULATOR;
  process.env.FUNCTIONS_EMULATOR = "true";
  try {
    return await fn();
  } finally {
    if (antes === undefined) delete process.env.FUNCTIONS_EMULATOR;
    else process.env.FUNCTIONS_EMULATOR = antes;
  }
}

test("A15 (servidor): o motivo de sessoes.salvar vai para a auditoria, redigido, e registra o envio ligado", async () => {
  await comMemDb(
    { "caixa_sessoes/ses_abertaaaaa": sessaoWorker({ certificado: { ativo: false, titulo: "Palestra", dataTexto: "8 de dezembro de 2026", marcaAprovada: true, testeEnviadoEm: util.ts(Date.now()) } }) },
    (banco) => comMarcaNoDeploy(async () => {
      await chamarAdmin("sessoes.salvar", {
        sessaoId: "ses_abertaaaaa",
        alteracoes: { certificado: { ativo: true } },
        motivo: "[Envio do certificado ligado com a sessão aberta: 3 conclusão(ões) válida(s), 3 sem envio, não agendadas] pedido de ana@x.com",
      });
      assert.equal(banco.ler("caixa_sessoes/ses_abertaaaaa").certificado.ativo, true);
      const aud = banco.listar("caixa_auditoria").find((a) => a.acao === "sessoes.salvar");
      assert.ok(aud, "auditoria gravada");
      assert.match(aud.motivo, /^\[Envio do certificado ligado com a sessão aberta: 3 conclusão/);
      assert.ok(aud.motivo.endsWith("pedido de [e-mail omitido]"));
      assert.equal(aud.detalhes.envioCertificado, "ligado");
    })
  );
});

// A15 no servidor: fora do rascunho, o envio do certificado só fica ligado
// com o item "Certificado configurado e testado" cumprido (mesma regra do
// checklist de abertura) e com assunto de e-mail.
const SES_A15 = "caixa_sessoes/ses_abertaaaaa";
function certA15(extra = {}) {
  return {
    ativo: true,
    titulo: "Palestra",
    dataTexto: "8 de dezembro de 2026",
    signatario: "Guilherme",
    marcaAprovada: true,
    atrasoMinutos: 30,
    testeEnviadoEm: util.ts(Date.now()),
    suspensoMotivo: null,
    ...extra,
  };
}
function sessaoA15(status, cert, extra = {}) {
  return {
    ...sessaoDeTeste(status),
    certificado: certA15(cert),
    email: { assunto: "Assunto", assinatura: "Guilherme\nAlun Business", remetenteNome: "Alun Business", from: null, replyTo: null },
    ...extra,
  };
}
/** Predicado de assert.rejects: recusa 'certificado' com a lista exata do que falta. */
const recusaCertificado = (faltam, msg) => (e) => {
  assert.ok(recusa("certificado")(e), `recusa inesperada: ${e && e.code} ${e && e.message}`);
  assert.deepEqual(e.details.faltam, faltam);
  for (const f of faltam) assert.ok(e.message.includes(f), `a mensagem cita "${f}"`);
  if (msg) assert.match(e.message, msg);
  return true;
};
const salvarA15 = (alteracoes, extra = {}) => chamarAdmin("sessoes.salvar", { sessaoId: "ses_abertaaaaa", alteracoes, ...extra });
const auditoriasSalvar = (banco) => banco.listar("caixa_auditoria").filter((a) => a.acao === "sessoes.salvar");

test("A15 (servidor): ligar o envio em sessão aberta sem marca aprovada ou sem teste é recusado com motivo 'certificado'", async () => {
  const suspensa = sessaoA15("aberta", { ativo: false, marcaAprovada: false, testeEnviadoEm: null, suspensoMotivo: "Aguardando aprovação da marca" });
  await comMemDb({ [SES_A15]: suspensa }, (banco) =>
    comMarcaNoDeploy(async () => {
      await assert.rejects(
        salvarA15({ certificado: { ativo: true } }, { motivo: "aprovação chegou" }),
        recusaCertificado(["aprovação de uso das marcas", "envio de teste"], /Para ligar o envio com a sessão aberta/)
      );
      // Marcar a aprovação no mesmo salvar não basta: o teste ainda não existe.
      await assert.rejects(salvarA15({ certificado: { ativo: true, marcaAprovada: true } }), recusaCertificado(["envio de teste"]));
      const c = banco.ler(SES_A15).certificado;
      assert.equal(c.ativo, false, "nada gravado");
      assert.equal(c.marcaAprovada, false);
      assert.equal(auditoriasSalvar(banco).length, 0, "transação desfeita sem auditoria");

      // Teste com valor que não é data não conta.
      banco._dados.get(SES_A15).certificado.marcaAprovada = true;
      banco._dados.get(SES_A15).certificado.testeEnviadoEm = "ontem";
      await assert.rejects(salvarA15({ certificado: { ativo: true } }), recusaCertificado(["envio de teste"]));

      // Sem assunto do e-mail também não liga.
      banco._dados.get(SES_A15).certificado.testeEnviadoEm = util.ts(Date.now());
      banco._dados.get(SES_A15).email = {};
      await assert.rejects(salvarA15({ certificado: { ativo: true } }), recusaCertificado(["assunto do e-mail"]));
    })
  );

  // Encerrada segue a mesma regra (a reabertura não passa pelo checklist).
  const encerrada = sessaoA15("encerrada", { ativo: false, testeEnviadoEm: null });
  await comMemDb({ [SES_A15]: encerrada }, () =>
    comMarcaNoDeploy(() =>
      assert.rejects(salvarA15({ certificado: { ativo: true } }), recusaCertificado(["envio de teste"], /sessão encerrada/))
    )
  );

  // Sessão real sem o arquivo oficial da marca no deploy: recusa, como o checklist.
  if (!MARCA_INSTALADA) {
    await comMemDb({ [SES_A15]: sessaoA15("aberta", { ativo: false }) }, (banco) =>
      assert.rejects(salvarA15({ certificado: { ativo: true } }), (e) => {
        assert.ok(recusa("certificado")(e));
        assert.equal(e.details.faltam.length, 1);
        assert.match(e.details.faltam[0], /arquivo oficial da marca CAIXA/);
        assert.equal(banco.ler(SES_A15).certificado.ativo, false);
        return true;
      })
    );
  }

  // Uma regra só: a função usada pelo salvar é a mesma do item do checklist.
  const rascunho = sessaoA15("rascunho", { marcaAprovada: false, testeEnviadoEm: null });
  await comMemDb({ "caixa_sessoes/ses_reaaaaaaaa": rascunho }, async () => {
    const item = (await chamarAdmin("sessoes.checklist", { sessaoId: "ses_reaaaaaaaa" })).find((i) => i.item === "Certificado configurado e testado");
    assert.equal(item.ok, false);
    assert.equal(item.detalhe, `Falta: ${adminMod.pendenciasCertificado(rascunho, config.marcaCaixaDisponivel()).join(", ")}`);
  });
  assert.deepEqual(adminMod.pendenciasCertificado(sessaoA15("aberta", {}), true), []);
  assert.deepEqual(adminMod.pendenciasEnvioCertificado({ ...sessaoA15("aberta", {}), email: {} }, true), ["assunto do e-mail"]);
});

test("A15 (servidor): com o envio ligado, retirar a aprovação das marcas ou mudar o conteúdo testado é recusado; desligar passa", async () => {
  await comMemDb({ [SES_A15]: sessaoA15("aberta", {}) }, (banco) =>
    comMarcaNoDeploy(async () => {
      const cert = () => banco.ler(SES_A15).certificado;
      const testeAntes = cert().testeEnviadoEm;

      await assert.rejects(
        salvarA15({ certificado: { marcaAprovada: false } }),
        recusaCertificado(["aprovação de uso das marcas", "envio de teste"], /aprovação de uso das marcas não pode ser retirada/)
      );
      // A04 zeraria o teste; com o envio ligado a mudança é recusada inteira.
      await assert.rejects(salvarA15({ certificado: { signatario: "Outra Pessoa" } }), recusaCertificado(["envio de teste"], /já testados/));
      await assert.rejects(salvarA15({ email: { assunto: "Outro assunto" } }), recusaCertificado(["envio de teste"], /já testados/));
      assert.equal(cert().marcaAprovada, true);
      assert.equal(cert().signatario, "Guilherme");
      assert.equal(cert().testeEnviadoEm, testeAntes, "o teste segue valendo");
      assert.equal(banco.ler(SES_A15).email.assunto, "Assunto");
      assert.equal(auditoriasSalvar(banco).length, 0);

      // O formulário reenvia tudo (o atraso fica fora: congela na abertura);
      // sem mudar o conteúdo testado, salva.
      const s = banco.ler(SES_A15);
      const { testeEnviadoEm, atrasoMinutos, ...reenviado } = s.certificado;
      await salvarA15({ certificado: reenviado, email: { ...s.email }, metaPublico: 150 });
      assert.equal(banco.ler(SES_A15).metaPublico, 150);
      assert.equal(cert().testeEnviadoEm, testeAntes);

      // Caminho explícito: desligar, mudar, testar e religar.
      await salvarA15({ certificado: { ativo: false } }, { motivo: "trocar o signatário" });
      assert.equal(cert().ativo, false);
      assert.equal(auditoriasSalvar(banco).at(-1).detalhes.envioCertificado, "desligado");
      await salvarA15({ certificado: { signatario: "Outra Pessoa" } });
      assert.equal(cert().testeEnviadoEm, null, "mudança com o envio desligado zera o teste (A04)");
      await assert.rejects(salvarA15({ certificado: { ativo: true } }), recusaCertificado(["envio de teste"], /Para ligar o envio/));
      banco._dados.get(SES_A15).certificado.testeEnviadoEm = util.ts(Date.now()); // envios.teste
      await salvarA15({ certificado: { ativo: true } }, { motivo: "signatário trocado e testado" });
      assert.equal(cert().ativo, true);
      assert.equal(cert().signatario, "Outra Pessoa");
    })
  );
});

test("A15 (servidor): caminho feliz — certificado pronto liga o envio em sessão aberta ou encerrada; demo dispensa só o arquivo da marca", async () => {
  for (const status of ["aberta", "encerrada"]) {
    await comMemDb({ [SES_A15]: sessaoA15(status, { ativo: false, suspensoMotivo: "Aguardando aprovação da marca" }) }, (banco) =>
      comMarcaNoDeploy(async () => {
        await salvarA15({ certificado: { ativo: true } }, { motivo: "aprovação recebida" });
        assert.equal(banco.ler(SES_A15).certificado.ativo, true, status);
        assert.equal(auditoriasSalvar(banco).at(-1).detalhes.envioCertificado, "ligado");
        // Com tudo em ordem, salvar outra coisa com o envio ligado também passa.
        await salvarA15({ descricao: "Dinâmica da tarde" });
        assert.equal(banco.ler(SES_A15).descricao, "Dinâmica da tarde");
      })
    );
  }

  // Demonstração: sem exigir o arquivo oficial (o PDF pode sair com o
  // marcador), mas com marca aprovada e envio de teste, como no checklist.
  const demo = (cert) => sessaoA15("aberta", { ativo: false, ...cert }, { demo: true });
  await comMemDb({ [SES_A15]: demo({}) }, async (banco) => {
    await salvarA15({ certificado: { ativo: true } });
    assert.equal(banco.ler(SES_A15).certificado.ativo, true);
  });
  await comMemDb({ [SES_A15]: demo({ testeEnviadoEm: null }) }, () =>
    assert.rejects(salvarA15({ certificado: { ativo: true } }), recusaCertificado(["envio de teste"]))
  );

  // Rascunho: quem barra é o checklist de abertura, não o salvar.
  await comMemDb({ [SES_A15]: sessaoA15("rascunho", { ativo: false, marcaAprovada: false, testeEnviadoEm: null }) }, async (banco) => {
    await salvarA15({ certificado: { ativo: true } });
    assert.equal(banco.ler(SES_A15).certificado.ativo, true);
  });
});

test("A15/A04 (servidor): envio de teste feito em outra aba durante o salvar não vale para o conteúdo que este salvar muda", async () => {
  await comMemDb({ [SES_A15]: sessaoA15("aberta", { ativo: false, testeEnviadoEm: null }) }, (banco) =>
    comMarcaNoDeploy(async () => {
      // Entre a leitura de `pre` e a transação, a outra aba testa o signatário antigo.
      const original = banco.runTransaction;
      banco.runTransaction = (fn) => {
        banco.runTransaction = original;
        banco._dados.get(SES_A15).certificado.testeEnviadoEm = util.ts(Date.now());
        return original(fn);
      };
      await assert.rejects(salvarA15({ certificado: { ativo: true, signatario: "Outra Pessoa" } }), recusaCertificado(["envio de teste"]));
      assert.equal(banco.ler(SES_A15).certificado.ativo, false);
      // O mesmo teste concorrente vale quando o salvar não mexe no conteúdo testado.
      banco._dados.get(SES_A15).certificado.testeEnviadoEm = null;
      banco.runTransaction = (fn) => {
        banco.runTransaction = original;
        banco._dados.get(SES_A15).certificado.testeEnviadoEm = util.ts(Date.now());
        return original(fn);
      };
      await salvarA15({ certificado: { ativo: true } });
      assert.equal(banco.ler(SES_A15).certificado.ativo, true);
    })
  );
});

// ---------------------------------------------------------------------------
// Retenção de 90 dias, invalidação por janela e ritmo anômalo
// ---------------------------------------------------------------------------

const retencao = require("../src/retencao");
const DIA = 24 * 60 * MIN;

test("retenção: critério — só encerrada/arquivada, prazo desde encerradaEm, data da sessão como reserva", () => {
  const T = Date.parse("2027-03-20T06:00:00Z");
  const enc = (dias, extra = {}) => ({ status: "encerrada", data: "2026-12-08", encerradaEm: util.ts(T - dias * DIA), ...extra });
  assert.equal(config.POLITICA.retencaoPiiDias, 90);
  assert.equal(retencao.precisaExcluir(enc(89), T), false, "dentro do prazo");
  assert.equal(retencao.precisaExcluir(enc(91), T), true);
  assert.equal(retencao.precisaExcluir(enc(91, { status: "arquivada" }), T), true);
  for (const st of ["aberta", "rascunho"]) assert.equal(retencao.precisaExcluir(enc(400, { status: st }), T), false, st);
  assert.equal(retencao.precisaExcluir(enc(91, { piiExcluidaEm: util.ts(T - DIA) }), T), false, "já excluída");
  assert.deepEqual(retencao.referenciaEncerramento(enc(10)), { ms: T - 10 * DIA, campo: "encerradaEm" }, "encerradaEm vale mais que a data");
  // Sessão antiga sem encerradaEm: fim do dia da sessão em Brasília.
  const legado = { status: "encerrada", data: "2026-12-08" };
  assert.deepEqual(retencao.referenciaEncerramento(legado), { ms: Date.parse("2026-12-09T02:59:59.999Z"), campo: "data" });
  assert.equal(retencao.precisaExcluir(legado, Date.parse("2027-03-08T12:00:00Z")), false);
  assert.equal(retencao.precisaExcluir(legado, Date.parse("2027-03-09T12:00:00Z")), true);
  // Sem referência nenhuma, nada sai.
  assert.equal(retencao.precisaExcluir({ status: "arquivada" }, T), false);
  assert.equal(retencao.precisaExcluir({ status: "arquivada", arquivadaEm: util.ts(T - 100 * DIA) }, T), true);
  // Demonstração tem constante própria.
  const antes = config.POLITICA.retencaoPiiDemoDias;
  config.POLITICA.retencaoPiiDemoDias = 30;
  try {
    assert.equal(retencao.precisaExcluir(enc(31, { demo: true }), T), true);
    assert.equal(retencao.precisaExcluir(enc(31), T), false);
  } finally {
    config.POLITICA.retencaoPiiDemoDias = antes;
  }
});

test("retenção: apaga em lotes a PII da sessão vencida, mantém submissões e agregado, é idempotente e barra reabrir", async () => {
  const T = Date.parse("2027-03-20T06:00:00Z");
  const sid = "ses_velhaaaaa";
  const aberta = "ses_abertaaaaa";
  const recente = "ses_recente01";
  const inicial = {
    [`caixa_sessoes/${sid}`]: sessaoDeTeste("encerrada", {
      demo: true,
      encerradaEm: util.ts(T - 91 * DIA),
      teste: { destinatariosHmac: ["f".repeat(64)], destinatariosMascarados: ["e•••@exemplo.com"] },
    }),
    [`caixa_sessoes/${aberta}`]: sessaoDeTeste("aberta"),
    [`caixa_sessoes/${recente}`]: sessaoDeTeste("encerrada", { encerradaEm: util.ts(T - 10 * DIA) }),
    [`caixa_agregados/${sid}`]: { revisao: 4, porEscola: { esc_aaaa1111: { n: 3 } } },
    "caixa_rascunhos/rvelho": { sessaoId: sid, finalizado: true, expiraEm: util.ts(T + DIA) },
    "caixa_rascunhos/raberta": { sessaoId: aberta, finalizado: false, expiraEm: util.ts(T + DIA) },
    "mail/naoNosso": { sessaoId: sid, origem: "outra_area" },
    [`mail/caixa_teste_${sid}_abcdefgh`]: { sessaoId: sid, origem: "caixa_teste", to: ["equipe@exemplo.com"], criadoEm: util.ts(T - 2 * DIA) },
  };
  for (const [s, p] of [[sid, "v"], [aberta, "a"], [recente, "r"]]) {
    for (let i = 1; i <= 3; i++) {
      const sub = `sub_${p}${i}aaaaaa`;
      const hmac = `${p}${i}`.padEnd(64, "0");
      inicial[`caixa_sessoes/${s}/participantes/${hmac}`] = { nome: cripto.cifrar(`Pessoa ${i}`), email: cripto.cifrar(`p${i}@exemplo.com`), submissaoId: sub };
      inicial[`caixa_sessoes/${s}/submissoes/${sub}`] = { escolaId: "esc_aaaa1111", participanteId: hmac, valida: true, respostas: {}, nivel: 2 };
      inicial[`caixa_envios/${sub}`] = envioBase(sub, s, hmac, { status: "accepted" });
      inicial[`mail/caixa_${sub}_t1`] = { sessaoId: s, envioId: sub, origem: "caixa_certificado", to: [`p${i}@exemplo.com`], criadoEm: util.ts(T - DIA) };
    }
  }
  await comMemDb(inicial, async (banco) => {
    const daSessao = (base) => [...banco._dados.keys()].filter((k) => k.startsWith(base));
    const auditorias = () => banco.listar("caixa_auditoria").filter((a) => a.acao === "retencao.excluirPii");

    // 1ª execução com teto baixo: para no meio, sem marcar a sessão.
    const p = await retencao.excluirPiiVencida({ agora: new Date(T), limites: { lote: 2, maxDocs: 6 } });
    assert.deepEqual([p.sessoesVencidas, p.sessoesConcluidas, p.sessoesPendentes, p.mails, p.envios], [1, 0, 1, 4, 2]);
    assert.equal(banco.ler(`caixa_sessoes/${sid}`).piiExcluidaEm, undefined);
    assert.equal(daSessao(`caixa_sessoes/${sid}/participantes/`).length, 3, "ainda não chegou aos participantes");
    assert.equal(auditorias().length, 1);
    assert.equal(auditorias()[0].detalhes.concluida, false);

    // 2ª execução termina o trabalho.
    const c = await retencao.excluirPiiVencida({ agora: new Date(T) });
    assert.deepEqual([c.sessoesConcluidas, c.envios, c.participantes, c.submissoesDesvinculadas, c.rascunhos], [1, 1, 3, 3, 1]);
    assert.equal(daSessao(`caixa_sessoes/${sid}/participantes/`).length, 0);
    assert.equal(banco.listar("caixa_envios").filter((e) => e.sessaoId === sid).length, 0);
    assert.equal(banco.listar("mail").filter((m) => m.sessaoId === sid && m.id.startsWith("caixa_")).length, 0);
    assert.ok(banco.ler("mail/naoNosso"), "doc de outra área fica");
    assert.equal(banco.ler("caixa_rascunhos/rvelho"), undefined);
    const subs = banco.listar(`caixa_sessoes/${sid}/submissoes`);
    assert.equal(subs.length, 3, "respostas ficam");
    assert.ok(subs.every((s) => s.participanteId === null && s.valida === true), "sem o vínculo com a pessoa");
    assert.deepEqual(banco.ler(`caixa_agregados/${sid}`).porEscola, { esc_aaaa1111: { n: 3 } }, "agregado fica");
    const ses = banco.ler(`caixa_sessoes/${sid}`);
    assert.equal(util.ms(ses.piiExcluidaEm), T);
    assert.deepEqual(ses.teste, { destinatariosHmac: [], destinatariosMascarados: [] });
    assert.equal(ses.status, "encerrada");
    const sobra = JSON.stringify([...banco._dados.entries()].filter(([k]) => k.includes(sid) || k.includes("sub_v")));
    assert.equal(/exemplo\.com|Pessoa|v1000/.test(sobra), false, "nada da PII da sessão sobrevive");

    // Auditoria só com contagens.
    const fim = auditorias().find((a) => a.detalhes.concluida === true);
    assert.equal(fim.ator, "sistema");
    assert.equal(fim.entidade.id, sid);
    assert.deepEqual([fim.detalhes.participantes, fim.detalhes.prazoDias, fim.detalhes.referencia, fim.detalhes.demo], [3, 90, "encerradaEm", true]);
    assert.equal(/exemplo\.com|Pessoa/.test(JSON.stringify(auditorias())), false);

    // Sessão aberta e encerrada há pouco: intactas.
    for (const s of [aberta, recente]) {
      assert.equal(daSessao(`caixa_sessoes/${s}/participantes/`).length, 3, s);
      assert.equal(banco.listar("caixa_envios").filter((e) => e.sessaoId === s).length, 3, s);
      assert.equal(banco.listar("mail").filter((m) => m.sessaoId === s).length, 3, s);
      assert.ok(banco.listar(`caixa_sessoes/${s}/submissoes`).every((x) => x.participanteId), s);
      assert.equal(banco.ler(`caixa_sessoes/${s}`).piiExcluidaEm, undefined, s);
    }
    assert.ok(banco.ler("caixa_rascunhos/raberta"));

    // 3ª execução (pela manutenção diária): idempotente.
    const st = await envios.manutencao({ agora: new Date(T) });
    assert.deepEqual([st.retencao.sessoesVencidas, st.retencao.sessoesConcluidas], [0, 0]);
    assert.equal(auditorias().length, 2);
    assert.equal(util.ms(banco.ler(`caixa_sessoes/${sid}`).piiExcluidaEm), T);

    // Reabrir depois da exclusão (ou do prazo) é recusado.
    const reabrir = (sessaoId) => chamarAdmin("sessoes.transicionar", { sessaoId, transicao: "reabrir", motivo: "teste de reabertura" });
    await assert.rejects(reabrir(sid), recusa("retencao"));
    banco._dados.set("caixa_sessoes/ses_vencida01", sessaoDeTeste("encerrada", { encerradaEm: util.ts(Date.now() - 91 * DIA) }));
    await assert.rejects(reabrir("ses_vencida01"), recusa("retencao"), "vencida, mesmo antes da manutenção");
    banco._dados.set("caixa_sessoes/ses_ontem0001", sessaoDeTeste("encerrada", { encerradaEm: util.ts(Date.now() - DIA) }));
    assert.equal((await reabrir("ses_ontem0001")).status, "aberta");
  });
});

test("retenção: página cheia só com documentos de fora não marca a sessão como limpa nem trava os outros passos", async () => {
  const T = Date.parse("2027-03-20T06:00:00Z");
  const sid = "ses_velhaaaaa";
  const hmac = "x1".padEnd(64, "0");
  await comMemDb(
    {
      [`caixa_sessoes/${sid}`]: sessaoDeTeste("encerrada", { encerradaEm: util.ts(T - 100 * DIA) }),
      "mail/aaa_outra_area1": { sessaoId: sid },
      "mail/aaa_outra_area2": { sessaoId: sid },
      [`mail/caixa_sub_x1aaaaaa_t1`]: { sessaoId: sid, to: ["p@exemplo.com"] },
      [`caixa_sessoes/${sid}/participantes/${hmac}`]: { nome: cripto.cifrar("Pessoa"), email: cripto.cifrar("p@exemplo.com"), submissaoId: "sub_x1aaaaaa" },
      [`caixa_sessoes/${sid}/submissoes/sub_x1aaaaaa`]: { escolaId: "esc_aaaa1111", participanteId: hmac, valida: true },
    },
    async (banco) => {
      const r = await retencao.excluirPiiVencida({ agora: new Date(T), limites: { lote: 2 } });
      assert.equal(r.sessoesPendentes, 1);
      assert.equal(banco.ler(`caixa_sessoes/${sid}`).piiExcluidaEm, undefined, "não marca com cópia nossa ainda lá");
      assert.ok(banco.ler("mail/caixa_sub_x1aaaaaa_t1"));
      assert.equal(banco.ler(`caixa_sessoes/${sid}/participantes/${hmac}`), undefined, "os demais passos andam");
      assert.equal(banco.ler(`caixa_sessoes/${sid}/submissoes/sub_x1aaaaaa`).participanteId, null);
    }
  );
});

test("submissoes.invalidarJanela: simular conta, executar invalida só a janela, cancela envios pendentes e audita", async () => {
  const sid = "ses_abertaaaaa";
  const T0 = Date.parse("2026-12-08T14:00:00Z");
  const resp = Object.fromEntries(conteudoQ.CODIGOS.map((c) => [c, { opcao: "x", pontos: 3 }]));
  const sub = (escolaId, minutos, extra = {}) => ({
    escolaId,
    participanteId: null,
    respostas: resp,
    total: 30,
    nivel: 3,
    valida: true,
    motivoInvalidacao: null,
    enviadoEm: util.ts(T0 + minutos * MIN),
    atualizadoEm: util.ts(T0 + minutos * MIN),
    ...extra,
  });
  const escolas = [
    { id: "esc_aaaa1111", rotulo: "Escola 1", codigo: "B", ordem: 1 },
    { id: "esc_bbbb2222", rotulo: "Escola 2", codigo: "A", ordem: 2 },
  ];
  const base = `caixa_sessoes/${sid}/submissoes`;
  await comMemDb(
    {
      [`caixa_sessoes/${sid}`]: sessaoDeTeste("aberta", { escolas, escolaIds: escolas.map((e) => e.id) }),
      "caixa_papeis/uid-pal": { papel: "palestrante", sessoes: ["*"], ativo: true },
      [`${base}/sub_janela01`]: sub("esc_aaaa1111", 1),
      [`${base}/sub_janela02`]: sub("esc_aaaa1111", 2),
      [`${base}/sub_janela03`]: sub("esc_aaaa1111", 3),
      [`${base}/sub_janela04`]: sub("esc_bbbb2222", 4),
      [`${base}/sub_janela05`]: sub("esc_aaaa1111", 5, { valida: false, motivoInvalidacao: "invalidada antes" }),
      [`${base}/sub_fora00001`]: sub("esc_aaaa1111", -10),
      [`${base}/sub_fora00002`]: sub("esc_aaaa1111", 20),
      "caixa_envios/sub_janela01": envioBase("sub_janela01", sid, null, { filaVence: util.ts(T0 + 31 * MIN) }),
      "caixa_envios/sub_janela02": envioBase("sub_janela02", sid, null, { status: "accepted" }),
      "caixa_envios/sub_fora00001": envioBase("sub_fora00001", sid, null, { filaVence: util.ts(T0 + 20 * MIN) }),
    },
    async (banco) => {
      const ACAO = "submissoes.invalidarJanela";
      // de 14:00Z (com fuso de Brasília) até 14:10Z, inclusive.
      const janela = { sessaoId: sid, de: "2026-12-08T11:00:00-03:00", ate: "2026-12-08T14:10:00Z" };
      assert.deepEqual(seg.PERMISSOES[ACAO], ["admin"]);

      const sim = await chamarAdmin(ACAO, { ...janela, simular: true });
      assert.deepEqual([sim.simulacao, sim.total, sim.jaInvalidadas, sim.haMais], [true, 4, 1, false]);
      assert.deepEqual(sim.porEscola.map((e) => [e.escolaId, e.codigo, e.n]), [["esc_aaaa1111", "B", 3], ["esc_bbbb2222", "A", 1]]);
      assert.equal((await chamarAdmin(ACAO, { ...janela, escolaId: "esc_bbbb2222", simular: true })).total, 1);
      assert.equal(banco.ler(`${base}/sub_janela01`).valida, true, "simular não grava");

      const exec = { ...janela, motivo: "Lote falso de bot", confirmacao: true };
      await assert.rejects(chamarComo("uid-pal", ACAO, exec), recusa(null, "permission-denied"), "palestrante");
      await assert.rejects(chamarComo("uid-pal", ACAO, { ...janela, simular: true }), recusa(null, "permission-denied"), "palestrante nem simula");
      await assert.rejects(chamarAdmin(ACAO, { ...exec, confirmacao: undefined }), recusa("confirmacao"));
      await assert.rejects(chamarAdmin(ACAO, { ...exec, motivo: "bot" }), recusa(null, "invalid-argument"));
      const campo = (c) => (e) => e.code === "invalid-argument" && e.details && e.details.campo === c;
      await assert.rejects(chamarAdmin(ACAO, { ...exec, de: "2026-12-08T11:00" }), campo("de"), "sem fuso é ambíguo");
      await assert.rejects(chamarAdmin(ACAO, { ...exec, ate: janela.de }), campo("ate"));
      await assert.rejects(chamarAdmin(ACAO, { ...exec, ate: "2026-12-10T14:00:00Z" }), campo("ate"), "janela longa demais");
      await assert.rejects(chamarAdmin(ACAO, { ...exec, escolaId: "esc_outra999" }), campo("escolaId"));
      assert.equal(banco.ler(`${base}/sub_janela01`).valida, true, "recusas não gravam");
      assert.equal(banco.ler("caixa_envios/sub_janela01").status, "scheduled");

      const r = await chamarAdmin(ACAO, exec);
      assert.deepEqual([r.simulacao, r.invalidadas, r.enviosCancelados, r.restantes, r.haMais], [false, 4, 1, 0, false]);
      for (const id of ["sub_janela01", "sub_janela02", "sub_janela03", "sub_janela04"]) {
        const s = banco.ler(`${base}/${id}`);
        assert.deepEqual([s.valida, s.motivoInvalidacao, s.invalidadaPor, s.invalidadaEmLote], [false, "Lote falso de bot", UID_ADMIN, true], id);
      }
      assert.equal(banco.ler(`${base}/sub_janela05`).motivoInvalidacao, "invalidada antes", "já inválida não é regravada");
      assert.equal(banco.ler(`${base}/sub_fora00001`).valida, true);
      assert.equal(banco.ler(`${base}/sub_fora00002`).valida, true);
      const env1 = banco.ler("caixa_envios/sub_janela01");
      assert.deepEqual([env1.status, env1.filaVence, env1.canceladoMotivo], ["cancelled", undefined, "submissão invalidada"]);
      assert.equal(banco.ler("caixa_envios/sub_janela02").status, "accepted", "e-mail que já saiu não é cancelado");
      assert.equal(banco.ler("caixa_envios/sub_fora00001").status, "scheduled", "fora da janela");

      const aud = banco.listar("caixa_auditoria").filter((a) => a.acao === ACAO && a.resultado === "ok" && a.detalhes.invalidadas != null);
      assert.equal(aud.length, 1);
      assert.deepEqual([aud[0].motivo, aud[0].detalhes.invalidadas, aud[0].detalhes.enviosCancelados], ["Lote falso de bot", 4, 1]);
      // Agregado recalculado na hora: só as duas de fora seguem valendo.
      const ag = banco.ler(`caixa_agregados/${sid}`);
      assert.equal(ag.porEscola.esc_aaaa1111.n, 2);
      assert.equal(ag.porEscola.esc_bbbb2222, undefined);

      // Repetir não acha mais nada (e registra a tentativa).
      const de2 = await chamarAdmin(ACAO, exec);
      assert.deepEqual([de2.invalidadas, de2.haMais], [0, false]);
    }
  );
});

test("submissoes.invalidarJanela: teto por chamada, avisa que há mais e a chamada seguinte continua", async () => {
  const sid = "ses_abertaaaaa";
  const T0 = Date.parse("2026-12-08T14:00:00Z");
  const sub = (min) => ({ escolaId: "esc_aaaa1111", valida: true, respostas: {}, enviadoEm: util.ts(T0 + min * MIN), atualizadoEm: util.ts(T0 + min * MIN) });
  const antes = config.POLITICA.invalidarJanelaMax;
  config.POLITICA.invalidarJanelaMax = 2;
  try {
    await comMemDb(
      {
        [`caixa_sessoes/${sid}`]: sessaoDeTeste("aberta"),
        [`caixa_sessoes/${sid}/submissoes/sub_lote00001`]: sub(1),
        [`caixa_sessoes/${sid}/submissoes/sub_lote00002`]: sub(2),
        [`caixa_sessoes/${sid}/submissoes/sub_lote00003`]: sub(3),
      },
      async (banco) => {
        const j = { sessaoId: sid, de: "2026-12-08T14:00:00Z", ate: "2026-12-08T14:05:00Z", motivo: "Lote falso de bot", confirmacao: true };
        assert.equal((await chamarAdmin("submissoes.invalidarJanela", { ...j, simular: true })).haMais, true);
        const r1 = await chamarAdmin("submissoes.invalidarJanela", j);
        assert.deepEqual([r1.invalidadas, r1.restantes, r1.haMais], [2, 1, true]);
        assert.equal(banco.ler(`caixa_sessoes/${sid}/submissoes/sub_lote00003`).valida, true, "as mais antigas primeiro");
        const r2 = await chamarAdmin("submissoes.invalidarJanela", j);
        assert.deepEqual([r2.invalidadas, r2.restantes, r2.haMais], [1, 0, false]);
      }
    );
  } finally {
    config.POLITICA.invalidarJanelaMax = antes;
  }
});

test("ritmo anômalo: limite max(30, meta × 0,5); só no Pulso do admin, nunca na projeção", async () => {
  assert.deepEqual(painel.avaliarRitmo({ conclusoes: 30, metaPublico: null }), { ultimoMinuto: 30, limite: 30, anomalo: false });
  assert.deepEqual(painel.avaliarRitmo({ conclusoes: 31, metaPublico: null }), { ultimoMinuto: 31, limite: 30, anomalo: true });
  assert.equal(painel.avaliarRitmo({ conclusoes: 45, metaPublico: 100 }).limite, 50);
  assert.equal(painel.avaliarRitmo({ conclusoes: 45, metaPublico: 100 }).anomalo, false);
  assert.equal(painel.avaliarRitmo({ conclusoes: 0, metaPublico: 61 }).limite, 31, "arredonda para cima");
  assert.equal(painel.avaliarRitmo({ conclusoes: 10, metaPublico: 20 }).limite, 30, "nunca abaixo do mínimo");

  const sid = "ses_abertaaaaa";
  const agora = Date.now();
  const inicial = {
    [`caixa_sessoes/${sid}`]: sessaoDeTeste("aberta"),
    "caixa_papeis/uid-pal": { papel: "palestrante", sessoes: ["*"], ativo: true },
  };
  for (let i = 0; i < 31; i++) {
    inicial[`caixa_sessoes/${sid}/submissoes/sub_ritmo${String(i).padStart(3, "0")}`] = { escolaId: "esc_aaaa1111", valida: true, enviadoEm: util.ts(agora - 10 * 1000), atualizadoEm: util.ts(agora - 10 * 1000) };
  }
  for (let i = 0; i < 5; i++) {
    inicial[`caixa_sessoes/${sid}/submissoes/sub_antiga${i}0`] = { escolaId: "esc_aaaa1111", valida: true, enviadoEm: util.ts(agora - 5 * MIN), atualizadoEm: util.ts(agora - 5 * MIN) };
  }
  await comMemDb(inicial, async () => {
    const pedir = (uid, dados = {}) => painel.painel({ auth: { uid }, data: { sessaoId: sid, ...dados } });
    assert.deepEqual((await pedir(UID_ADMIN)).pulso.ritmo, { ultimoMinuto: 31, limite: 30, anomalo: true }, "aba Painel do admin");
    assert.equal((await pedir(UID_ADMIN, { projecao: true })).pulso.ritmo, null, "projeção do admin");
    assert.equal((await pedir("uid-pal")).pulso.ritmo, null, "palestrante");
    const csv = await chamarAdmin("exportar.csv", { sessaoId: sid });
    assert.equal(/ritmo|anômal/i.test(csv.conteudo), false, "exportação não leva o alerta");
  });
});
