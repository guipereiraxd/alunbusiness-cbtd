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
const prontidao = require("../src/prontidao");
const conteudoQ = require("../src/conteudo/questionario");
const { AVISO_PRIVACIDADE } = require("../src/conteudo/aviso");
const { ESCOLAS_OFICIAIS, SIGLAS, ESCOLA_OUTRAS_ID, proximaOrdem, outrasPorUltimo } = require("../src/conteudo/escolas");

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
// igualdade e intervalo (também no id, com FieldPath.documentId()), select
// que corta os campos como no Firestore, transações (todas as leituras antes
// das escritas, como o Firestore exige; escritas aplicadas juntas no fim) e
// lotes.
// ---------------------------------------------------------------------------
const DELETAR = Symbol("FieldValue.delete");

/** FieldPath.documentId() (o __name__ do Firestore): filtra e ordena pelo id. */
const ehDocumentId = (c) => c != null && typeof c === "object" && String(c) === "__name__";

function memDb(inicial = {}) {
  const dados = new Map();
  let auto = 0;
  // Gancho de teste: roda antes de cada gravação (doc, lote ou transação)
  // e permite simular outra instância mexendo no banco entre a leitura de
  // quem grava e o commit dele (ex.: a exclusão de sessão apagando um envio).
  let antesDeGravar = null;
  // Simula o projeto sem o índice que uma consulta com igualdade num campo e
  // intervalo no id pede: o Firestore recusa com FAILED_PRECONDITION (9).
  let semIndiceDeId = false;
  // Documentos devolvidos pelas consultas (get), por coleção: mostra o que
  // uma consulta chegou a ler, além do que ela devolveu a quem chamou.
  const lidos = new Map();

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

  // `campos` (select): como no Firestore, o snapshot traz só esses campos;
  // o resto vem undefined. Sem select, o documento inteiro.
  function snap(ref, campos = null) {
    let v = dados.get(ref.path);
    if (v !== undefined && campos) {
      const o = {};
      for (const c of campos) {
        const x = campo(v, c);
        if (x === undefined) continue;
        const partes = c.split(".");
        let alvo = o;
        for (const p of partes.slice(0, -1)) alvo = alvo[p] = alvo[p] || {};
        alvo[partes[partes.length - 1]] = x;
      }
      v = o;
    }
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
    if (antesDeGravar) antesDeGravar(ops);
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
      create: async (v) => aplicarTodas([{ tipo: "create", ref, v }]),
      set: async (v, op) => aplicarTodas([{ tipo: "set", ref, v, op }]),
      update: async (v) => aplicarTodas([{ tipo: "update", ref, v }]),
      delete: async () => aplicarTodas([{ tipo: "delete", ref }]),
      collection: (sub) => colecao(`${base}/${id}/${sub}`),
    };
    return ref;
  }

  function consulta(base, filtros = [], ordem = null, limite = null, campos = null) {
    // Filtro e ordem por FieldPath.documentId() usam o id do documento.
    const valorDe = (v, id, c) => (ehDocumentId(c) ? id : campo(v, c));
    const executar = () => {
      if (semIndiceDeId && filtros.length > 1 && filtros.some(([c]) => ehDocumentId(c))) {
        const e = new Error("FAILED_PRECONDITION: The query requires an index.");
        e.code = 9;
        throw e;
      }
      const achados = [];
      for (const path of [...dados.keys()].sort()) {
        if (!path.startsWith(`${base}/`)) continue;
        const id = path.slice(base.length + 1);
        if (id.includes("/")) continue;
        const v = dados.get(path);
        const passa = filtros.every(([c, op, val]) => {
          const x = valorDe(v, id, c);
          if (op === "==") return x === val;
          if (op === "array-contains") return (x || []).includes(val);
          if (op === "in") return val.includes(x);
          if (["<", "<=", ">", ">="].includes(op)) {
            // Como no Firestore: campo ausente/nulo não entra em desigualdade.
            if (x == null) return false;
            const a = chaveOrdem(x);
            const b = chaveOrdem(val);
            return op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : a >= b;
          }
          throw new Error(`operador ${op} não suportado no banco de teste`);
        });
        if (passa) achados.push({ id, v });
      }
      if (ordem) {
        const [c, dir] = ordem;
        achados.sort((a, b) => {
          const x = chaveOrdem(valorDe(a.v, a.id, c));
          const y = chaveOrdem(valorDe(b.v, b.id, c));
          return (x < y ? -1 : x > y ? 1 : 0) * (dir === "desc" ? -1 : 1);
        });
      }
      // A ordem e os filtros olham o documento inteiro; o select só corta o
      // que volta.
      return (limite == null ? achados : achados.slice(0, limite)).map(({ id }) => snap(docRef(base, id), campos));
    };
    return {
      _consulta: true,
      where: (c, op, val) => consulta(base, [...filtros, [c, op, val]], ordem, limite, campos),
      orderBy: (c, dir = "asc") => consulta(base, filtros, [c, dir], limite, campos),
      limit: (n) => consulta(base, filtros, ordem, n, campos),
      select: (...cs) => consulta(base, filtros, ordem, limite, cs),
      count: () => ({ get: async () => ({ data: () => ({ count: executar().length }) }) }),
      get: async () => {
        const docs = executar();
        lidos.set(base, (lidos.get(base) || 0) + docs.length);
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
    aoGravar: (fn) => {
      antesDeGravar = fn || null;
    },
    semIndiceDeId: (v) => {
      semIndiceDeId = v !== false;
    },
    lidos: (base) => lidos.get(base) || 0,
    ler: (path) => (dados.has(path) ? clonar(dados.get(path)) : undefined),
    listar: (base) => [...dados.entries()].filter(([p]) => p.startsWith(`${base}/`) && !p.slice(base.length + 1).includes("/")).map(([p, v]) => ({ id: p.slice(base.length + 1), ...clonar(v) })),
    collection: colecao,
    getAll: async (...refs) => refs.map((r) => snap(r)),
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

test("cripto: nome aceito é nome que o certificado aceita", () => {
  // Uma letra mais um invisível passava na validação e o gerador do PDF
  // recusava o nome no worker (quatro tentativas e falha). Os invisíveis não
  // contam para o mínimo nem para a letra obrigatória.
  const pdf = require("../src/pdf/certificado");
  const base = { titulo: "Palestra", dataTexto: "8 de dezembro de 2026", codigo: "CX-1" };
  const invisiveis = ["\u200B", "\u200C", "\u200D", "\u200E", "\u200F", "\u202A", "\u202E", "\u2060", "\u2066", "\u2069",
    "\uFEFF", "\uFE0F", "\u{E0100}", "\u0085", "\u0080", "\u009F"];
  for (const inv of invisiveis) {
    for (const nome of [`A${inv}`, `${inv}A`, `${inv}${inv}`, `A${inv}${inv}`, `${inv}1${inv}2`]) {
      assert.equal(cripto.validarNome(nome), false, JSON.stringify(nome));
    }
    assert.equal(cripto.validarNome(`A${inv}B`), true, JSON.stringify(`A${inv}B`));
  }
  const candidatos = [...invisiveis.flatMap((inv) => [`A${inv}`, `A${inv}B`, `${inv}Ana${inv}`, `${inv}${inv}Jo`]),
    "Jo", "李小龙", "Ana 😀", "A👍🏽", "Zé", "e\u0301", "A\u20DD", "王芳", "Ñandú", "A\u0000B", "A\tB", "  Ana  "];
  for (const nome of candidatos) {
    if (!cripto.validarNome(nome)) continue;
    assert.doesNotThrow(() => pdf._internos.planejar({ ...base, nome: util.normalizarEspacos(nome) }), JSON.stringify(nome));
  }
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
  for (const a of ["envios.resumo", "suporte.buscar", "exportar.csv", "exportar.pdf", "sessoes.transicionar", "titulares.excluir", "sessoes.excluir", "escolas.salvar", "escolas.retirarFicticias"]) {
    assert.equal(seg.permitido(a, "palestrante"), false, a);
  }
  // suporte: envios.* exceto pausa (e teste/statusMail, que são do admin), suporte.*
  for (const a of ["envios.resumo", "envios.cancelar", "envios.reenviar", "suporte.buscar", "suporte.corrigirContato"]) {
    assert.equal(seg.permitido(a, "suporte"), true, a);
  }
  for (const a of ["envios.pausa", "painel.modo", "exportar.csv", "exportar.pdf", "submissoes.invalidar", "sessoes.salvar", "sessoes.excluir", "escolas.salvar", "escolas.retirarFicticias"]) {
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

test("envios: dados do certificado vêm da sessão, sem nível/escola/e-mail nem signatário", () => {
  // O signatário vem impresso na arte do certificado (10/12/2026): um valor
  // antigo salvo na sessão não vai para o PDF.
  const d = envios.dadosCertificado(
    { titulo: "Palestra X", data: "2026-12-08", certificado: { titulo: "Título cert", dataTexto: "", signatario: "Guilherme", marcaAprovada: true } },
    { nome: "Ana", codigo: "CX-1" }
  );
  assert.deepEqual(Object.keys(d).sort(), ["codigo", "dataTexto", "marcaAprovada", "nome", "titulo"]);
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

test("painel: em regra com pesos, bloco com respostas e sem a soma dos quadrados com pesos é agregado velho", () => {
  const { obterRegra } = require("../src/motor/pontuacao");
  const V1 = obterRegra("pont-v1");
  const V2 = obterRegra("pont-v2");
  const bloco = (extra = {}) => ({ n: 2, soma: 60, somaQuadTotais: 1800, ...extra });
  const ag = (porEscola) => ({ baseAtualizadoEm: 1000, geracao: 0, porEscola });
  const velho = (agregado, regra) => painel.agregadoVelho({ agregado, ultimaAtualizacaoMs: 1000, geracaoSessao: 0, regra });
  // Gravado por função que não conhece a pont-v2 (publicação parcial): refaz.
  assert.equal(velho(ag({ esc_a: bloco() }), V2), true);
  assert.equal(velho(ag({ esc_a: bloco({ somaQuadTotaisPesos: 5202 }), esc_b: bloco() }), V2), true, "basta um bloco sem o campo");
  assert.equal(velho(ag({ esc_a: bloco({ somaQuadTotaisPesos: "5202" }) }), V2), true, "campo que não é inteiro não serve");
  // Completo, vazio ou sem blocos: nada a refazer.
  assert.equal(velho(ag({ esc_a: bloco({ somaQuadTotaisPesos: 5202 }) }), V2), false);
  assert.equal(velho(ag({ esc_a: { n: 0 } }), V2), false);
  assert.equal(velho(ag({}), V2), false);
  assert.equal(velho({ baseAtualizadoEm: 1000, geracao: 0 }, V2), false);
  // Sessão pont-v1 e chamada sem regra: como sempre, o campo não existe e não é exigido.
  assert.equal(velho(ag({ esc_a: bloco() }), V1), false);
  assert.equal(velho(ag({ esc_a: bloco() }), undefined), false);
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

// Por extenso: estes testes são a referência do q-caixa-v2 com a pont-v1 (a
// sessão aberta em produção), não da versão atual do código.
const VERSAO_Q = "q-caixa-v2";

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
      { id: "esc_outras", rotulo: "Outras", codigo: "C", ordem: 99 },
      { id: "esc_bbbbbb", rotulo: "Escola 10", codigo: "A", ordem: 2 },
      { id: "esc_viart", rotulo: "VIART", codigo: "D", ordem: 3 },
      { id: "esc_aaaaaa", rotulo: "Escola 2", codigo: "B", ordem: 1 },
    ],
    versoes: { questionario: VERSAO_Q, pontuacao: "pont-v1", praticas: "prat-v2", roi: "roi-calculadora-v1" },
    privacidade: { modo: "anonimo" },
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
    assert.deepEqual(r.escolas.map((e) => e.rotulo), ["Escola 2", "Escola 10", "VIART", "Outras"], "ordem alfabética natural, Outras por último");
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
    // Em exclusão (sessoes.excluir): o link já não abre o diagnóstico.
    ["excluindo", "indisponivel"],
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
  const aberta = { status: "aberta", privacidade: { modo: "anonimo" } };
  await assert.rejects(adminMod.montarAtualizacaoSessao(aberta, { escolas: [] }), (e) => e.code === "failed-precondition");
  // Privacidade (permissão do modo nominal) continua só de rascunho.
  await assert.rejects(adminMod.montarAtualizacaoSessao(aberta, { privacidade: { nominalPermitido: true } }), (e) => e.code === "failed-precondition");
  const upd = await adminMod.montarAtualizacaoSessao(aberta, { titulo: "Novo título", certificado: { marcaAprovada: true }, email: { from: "a@b.com" } });
  assert.deepEqual(upd, { titulo: "Novo título", "certificado.marcaAprovada": true, "email.from": "a@b.com" });
  await assert.rejects(adminMod.montarAtualizacaoSessao(aberta, { certificado: { atrasoMinutos: 5 } }), (e) => e.code === "failed-precondition");
  const rasc = { status: "rascunho", privacidade: { modo: "anonimo", nominalPermitido: false } };
  const p = await adminMod.montarAtualizacaoSessao(rasc, { privacidade: { modo: "nominal" } });
  assert.equal(p.privacidade.modo, "anonimo", "nominal sem autorização cai para anônimo");
  await assert.rejects(adminMod.montarAtualizacaoSessao(rasc, { privacidade: { modo: "aberto" } }), (e) => e.code === "invalid-argument");
});

test("admin: privacidade.k é ignorado ao salvar o rascunho, e o k legado do documento sai", async () => {
  // Sem número mínimo por escola desde 09/12/2026. O admin.js antigo em
  // cache ainda manda k: recusar quebraria o Salvar.
  const rasc = { status: "rascunho", privacidade: { modo: "anonimo", nominalPermitido: false } };
  for (const k of [4, 6, 0, "x", null]) {
    const upd = await adminMod.montarAtualizacaoSessao(rasc, { privacidade: { k } });
    assert.deepEqual(upd.privacidade, { modo: "anonimo", nominalPermitido: false }, `k = ${k}`);
  }
  const legado = { status: "rascunho", privacidade: { k: 5, modo: "anonimo", nominalPermitido: true, amostraLimitadaAbaixoDe: 12 } };
  const upd = await adminMod.montarAtualizacaoSessao(legado, { privacidade: { modo: "nominal" } });
  assert.deepEqual(upd.privacidade, { modo: "nominal", nominalPermitido: true });
});

test("admin: limite do selo de amostra limitada no pedido é ignorado sem erro, e o do documento sai", async () => {
  // O selo virou regra fixa do motor (09/12/2026). O admin.js antigo em
  // cache ainda manda privacidade.amostraLimitadaAbaixoDe, inclusive valores
  // que antes eram recusados: nada disso pode quebrar o Salvar nem ser gravado.
  const rasc = { status: "rascunho", privacidade: { modo: "anonimo", nominalPermitido: false, amostraLimitadaAbaixoDe: 10 } };
  for (const a of [10, 50, 0, "7", null, 3, -1, 1001, 2.5, "x", {}, undefined]) {
    const upd = await adminMod.montarAtualizacaoSessao(rasc, { privacidade: { amostraLimitadaAbaixoDe: a } });
    assert.deepEqual(upd.privacidade, { modo: "anonimo", nominalPermitido: false }, `limite = ${a}`);
    const comNominal = await adminMod.montarAtualizacaoSessao(rasc, { privacidade: { amostraLimitadaAbaixoDe: a, nominalPermitido: true } });
    assert.deepEqual(comNominal.privacidade, { modo: "anonimo", nominalPermitido: true }, `limite = ${a}, com nominal`);
  }
  // Como o admin.js antigo manda: os dois campos legados e a permissão.
  const antigo = await adminMod.montarAtualizacaoSessao(rasc, { privacidade: { k: 5, amostraLimitadaAbaixoDe: 8, nominalPermitido: false } });
  assert.deepEqual(antigo.privacidade, { modo: "anonimo", nominalPermitido: false });
  // Com a sessão aberta, a privacidade segue congelada, com ou sem o campo legado.
  const aberta = { status: "aberta", privacidade: { modo: "anonimo", nominalPermitido: false, amostraLimitadaAbaixoDe: 10 } };
  await assert.rejects(adminMod.montarAtualizacaoSessao(aberta, { privacidade: { amostraLimitadaAbaixoDe: 5 } }), (e) => e.code === "failed-precondition");
});

test("admin: limites do certificado iguais aos do gerador de PDF", async () => {
  // Valor aceito no admin e recusado pelo PDF faria o worker falhar o envio
  // de cada participante da sessão: os dois lados precisam do mesmo limite.
  const pdf = require("../src/pdf/certificado");
  assert.equal(adminMod.LIMITES_CERTIFICADO.titulo, pdf.LIMITE_TITULO);
  assert.equal(adminMod.LIMITES_CERTIFICADO.dataTexto, pdf.LIMITE_DATA);
  // Signatário: campo antigo, que o PDF não recebe mais (vem na arte).
  assert.equal("LIMITE_SIGNATARIO" in pdf, false);
  const aberta = { status: "aberta", privacidade: {} };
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

test("admin: sementes gravam os dois modelos de ROI e as v2 dos benchmarks e corrigem só os campos descritivos das v1", async () => {
  // Documentos v1 como estão gravados em produção antes da troca das fontes
  // (11/12/2026): mesmos números, descrição antiga.
  const brAntigo = {
    grupo: "br", versao: 1, rotulo: "Brasil — amostra EduCorp (modelo anterior)", percentuais: [46, 32, 14, 8],
    origem: "Participantes do curso EduCorp Alura + FIAP, conforme rodapé do slide", universo: "Participantes do curso EduCorp", ano: null,
    verificacao: "nao_verificado", nota: "Não é amostra nacional representativa de empresas.", modeloOrigem: "Nomenclatura anterior (2025)",
    publicacao: "publicado", criadoPor: "semente",
  };
  const euaAntigo = {
    grupo: "eua", versao: 1, rotulo: "Referência EUA* (modelo anterior)", percentuais: [15, 38, 35, 12],
    origem: "Josh Bersin Company, 2025 — conforme material fornecido pelo contratante", universo: null, ano: 2025,
    verificacao: "nao_verificado", nota: "Fonte primária, ano, universo e geografia não confirmados independentemente.",
    modeloOrigem: "Nomenclatura anterior (The Josh Bersin Company, 2025)", publicacao: "publicado", criadoPor: "semente",
  };
  const br = SEMENTES_BM.find((s) => s.id === "br-educorp-v1");
  await comMemDb(
    {
      "caixa_benchmarks/br-educorp-v1": brAntigo,
      // Documento que já não coincide com a semente (percentuais diferentes): intocável.
      "caixa_benchmarks/eua-bersin-v1": { ...euaAntigo, percentuais: [10, 40, 40, 10] },
    },
    async (banco) => {
      const r = await chamarAdmin("sementes.garantir", {});
      assert.deepEqual([...r.roi].sort(), conteudoRoi.SEMENTES_ROI.map((s) => s.id).sort());
      assert.deepEqual([...r.roi].sort(), ["roi-calculadora-v1", "roi-v1"]);
      assert.deepEqual(r.benchmarks, ["br-alun-2026-v2", "eua-bersin-2026-v2"]);
      assert.deepEqual(r.benchmarksAtualizados, ["br-educorp-v1"]);
      assert.deepEqual(r.benchmarksIgnorados, []);
      assert.equal(r.escolas, ESCOLAS_OFICIAIS.length);

      const docBr = banco.ler("caixa_benchmarks/br-educorp-v1");
      for (const campo of ["rotulo", "origem", "universo", "ano", "verificacao", "nota", "modeloOrigem"]) {
        assert.deepEqual(docBr[campo], br[campo], campo);
      }
      assert.equal(docBr.rotulo, "Brasil — pesquisa Alun Business, 2026");
      assert.equal(docBr.verificacao, "verificado");
      assert.equal(docBr.nota, null);
      assert.deepEqual(docBr.percentuais, [46, 32, 14, 8], "percentuais nunca mudam");
      assert.equal(docBr.versao, 1);
      assert.equal(docBr.criadoPor, "semente");
      assert.equal(docBr.atualizadoPor, "semente");
      const docEua = banco.ler("caixa_benchmarks/eua-bersin-v1");
      assert.equal(docEua.rotulo, "Referência EUA* (modelo anterior)");
      assert.equal(docEua.verificacao, "nao_verificado");
      assert.deepEqual(docEua.percentuais, [10, 40, 40, 10]);
      assert.equal("atualizadoPor" in docEua, false);
      for (const id of ["br-alun-2026-v2", "eua-bersin-2026-v2"]) {
        const d = banco.ler(`caixa_benchmarks/${id}`);
        const s = semId(SEMENTES_BM.find((x) => x.id === id));
        for (const [campo, valor] of Object.entries(s)) assert.deepEqual(d[campo], valor, `${id}.${campo}`);
        assert.equal(d.criadoPor, "semente");
      }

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

test("admin: semente v2 não nasce sobre versão de número igual ou maior criada na aba Referências", async () => {
  const brV1 = semId(SEMENTES_BM.find((s) => s.id === "br-educorp-v1"));
  const euaV1 = semId(SEMENTES_BM.find((s) => s.id === "eua-bersin-v1"));
  const doAdmin = { grupo: "br", versao: 2, rotulo: "Brasil — versão do admin", percentuais: [40, 30, 20, 10], publicacao: "publicado", criadoPor: "uid-admin" };
  await comMemDb(
    {
      "caixa_benchmarks/br-educorp-v1": { ...brV1, criadoPor: "semente" },
      "caixa_benchmarks/eua-bersin-v1": { ...euaV1, criadoPor: "semente" },
      "caixa_benchmarks/br-v2-abcd": doAdmin,
    },
    async (banco) => {
      const r = await chamarAdmin("sementes.garantir", {});
      assert.deepEqual(r.benchmarks, ["eua-bersin-2026-v2"]);
      assert.deepEqual(r.benchmarksIgnorados, ["br-alun-2026-v2"]);
      assert.equal(banco.ler("caixa_benchmarks/br-alun-2026-v2"), undefined);
      // A versão do admin continua a que as sessões congelam; nada some sem aviso.
      assert.deepEqual((await adminMod.versoesAtuais()).benchmarks, { br: "br-v2-abcd", eua: "eua-bersin-2026-v2" });
      const aud = auditoriaDe(banco).find((a) => a.acao === "sementes.garantir");
      assert.deepEqual(aud.detalhes.benchmarksIgnorados, ["br-alun-2026-v2"]);
      // A próxima versão do admin segue a numeração (v3), sem colidir.
      const nova = await chamarAdmin("benchmarks.criarVersao", { grupo: "eua", rotulo: "EUA — teste", percentuais: [25, 25, 25, 25], publicacao: "rascunho" });
      assert.equal(nova.versao, 3);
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
    privacidade: { modo: "anonimo", nominalPermitido: false },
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

// ---------------------------------------------------------------------------
// Sem número mínimo de respostas por escola (decisão de 09/12/2026): o k saiu
// do checklist, da criação, do salvar e da duplicação; o k legado gravado em
// sessões antigas é ignorado no painel, no telão, no CSV e no histórico.
// ---------------------------------------------------------------------------

/** Submissão completa e válida, montada pela pontuação real. */
// ---------------------------------------------------------------------------
// Relatório consolidado em PDF (exportar.pdf, função caixaRelatorio)
// ---------------------------------------------------------------------------

const chamarRelatorio = (acao, dados, uid = UID_ADMIN) => adminMod.admin({ auth: uid ? { uid } : null, data: { acao, dados } }, { funcao: "relatorio" });

/** Troca o gerarPdf (Chrome) por um registro das chamadas, durante fn. */
async function comPdfFalso(fn) {
  const mod = require("../src/relatorio/pdf");
  const original = mod.gerarPdf;
  const chamadas = [];
  // chamadas.proximoPdf: troca o conteúdo da próxima geração (ex.: PDF enorme).
  mod.gerarPdf = async (V, opcoes) => {
    chamadas.push({ V, opcoes });
    const pdf = chamadas.proximoPdf || Buffer.from("%PDF-1.7 teste");
    chamadas.proximoPdf = null;
    return { pdf, paginas: 24, voltas: 1, ajustes: {}, avisos: [], versao: "rel-v1" };
  };
  try {
    return await fn(chamadas);
  } finally {
    mod.gerarPdf = original;
  }
}

test("admin: exportar.pdf sai só pela caixaRelatorio, de sessão que abriu, no modo pedido e auditado", async () => {
  const agora = Date.now();
  const aberta = { abertaEm: util.ts(agora - 3600000) };
  const encerrada = { ...aberta, encerradaEm: util.ts(agora - 600000) };
  const subA = submissaoCompleta("esc_aaaa1111", [3, 3, 3, 3, 3, 3, 3, 3, 3, 3], agora - 5000);
  await comMemDb(
    {
      "caixa_sessoes/ses_abertaaaaa": sessaoDeTeste("aberta", aberta),
      "caixa_sessoes/ses_abertaaaaa/submissoes/sub_umaaaaaa": subA,
      "caixa_sessoes/ses_encerrada1": sessaoDeTeste("encerrada", {
        ...encerrada,
        privacidade: { modo: "anonimo", nominalPermitido: true },
        certificado: { marcaAprovada: true },
      }),
      "caixa_sessoes/ses_encerrada1/submissoes/sub_doisaaaa": submissaoCompleta("esc_aaaa1111", [2, 2, 2, 2, 2, 2, 2, 2, 2, 2], agora - 900000),
      "caixa_sessoes/ses_arquivada1": sessaoDeTeste("arquivada", { ...encerrada, arquivadaEm: util.ts(agora - 60000) }),
      // Reaberta: status aberta com o encerradaEm antigo guardado.
      "caixa_sessoes/ses_reaberta01": sessaoDeTeste("aberta", { ...encerrada, reabertaEm: util.ts(agora - 300000) }),
      "caixa_sessoes/ses_reaberta01/submissoes/sub_reabaaaa": submissaoCompleta("esc_aaaa1111", [3, 3, 3, 3, 3, 3, 3, 3, 3, 3], agora - 5000),
      // Arquivada direto do rascunho: nunca abriu, não há resultado.
      "caixa_sessoes/ses_arquivada2": sessaoDeTeste("arquivada", { arquivadaEm: util.ts(agora - 60000) }),
      "caixa_sessoes/ses_rascunhoaa": sessaoDeTeste("rascunho"),
      "caixa_papeis/uid-pal": { papel: "palestrante", sessoes: ["ses_abertaaaaa"], ativo: true },
      "caixa_papeis/uid-sup": { papel: "suporte", sessoes: ["*"], ativo: true },
    },
    async (banco) => {
      await chamarAdmin("sementes.garantir", {});
      await comPdfFalso(async (chamadas) => {
        // O caixaAdmin (512 MiB) não gera PDF, e a caixaRelatorio não faz mais nada.
        await assert.rejects(chamarAdmin("exportar.pdf", { sessaoId: "ses_abertaaaaa", modo: "anonimo" }), recusa(null, "invalid-argument"));
        await assert.rejects(chamarRelatorio("exportar.csv", { sessaoId: "ses_abertaaaaa" }), recusa(null, "invalid-argument"));
        await assert.rejects(chamarRelatorio("sessoes.listar", {}), recusa(null, "invalid-argument"));
        await assert.rejects(adminMod.ACOES["exportar.pdf"]({ funcao: "admin" }, { sessaoId: "ses_abertaaaaa", modo: "anonimo" }), recusa("funcao"));
        // Só admin.
        await assert.rejects(chamarRelatorio("exportar.pdf", { sessaoId: "ses_abertaaaaa", modo: "anonimo" }, null), recusa(null, "unauthenticated"));
        await assert.rejects(chamarRelatorio("exportar.pdf", { sessaoId: "ses_abertaaaaa", modo: "anonimo" }, "uid-pal"), recusa(null, "permission-denied"));
        await assert.rejects(chamarRelatorio("exportar.pdf", { sessaoId: "ses_abertaaaaa", modo: "anonimo" }, "uid-sup"), recusa(null, "permission-denied"));
        // Estados: rascunho e arquivada que nunca abriu ficam de fora.
        await assert.rejects(chamarRelatorio("exportar.pdf", { sessaoId: "ses_rascunhoaa", modo: "anonimo" }), recusa("status"));
        await assert.rejects(chamarRelatorio("exportar.pdf", { sessaoId: "ses_arquivada2", modo: "anonimo" }), recusa("status"));
        await assert.rejects(chamarRelatorio("exportar.pdf", { sessaoId: "ses_naoexiste1", modo: "anonimo" }), recusa(null, "not-found"));
        // Modo: obrigatório, e nominal só com nominalPermitido.
        await assert.rejects(chamarRelatorio("exportar.pdf", { sessaoId: "ses_abertaaaaa" }), recusa(null, "invalid-argument"));
        await assert.rejects(chamarRelatorio("exportar.pdf", { sessaoId: "ses_abertaaaaa", modo: "nominal" }), recusa("nominal"));
        assert.equal(chamadas.length, 0, "nenhuma recusa chega ao Chrome");

        // Aberta: resultados parciais, "dados até" = hora da geração, sem logo da Caixa.
        const r1 = await chamarRelatorio("exportar.pdf", { sessaoId: "ses_abertaaaaa", modo: "anonimo" });
        assert.equal(Buffer.from(r1.pdfBase64, "base64").toString(), "%PDF-1.7 teste");
        assert.equal(r1.parcial, true);
        assert.equal(r1.paginas, 24);
        assert.deepEqual(r1.avisos, []);
        assert.match(r1.nomeArquivo, /^caixa-relatorio-sessao-aberta-parcial-anonimo-\d{8}-\d{4}\.pdf$/);
        const c1 = chamadas.at(-1);
        assert.equal(c1.V.sessao.status, "aberta");
        assert.equal(c1.V.sessao.modo, "anonimo");
        assert.equal(c1.opcoes.retratoEm, null);
        assert.equal(c1.opcoes.logoCaixa, false);
        assert.ok(!("emAndamento" in c1.V.pulso) || c1.V.pulso.emAndamento == null, "exportação sem dado operacional");
        assert.equal(c1.V.escolas[0].chave, "A");
        assert.ok(!JSON.stringify(c1.V).includes("esc_aaaa1111"), "anônimo: sem id real da escola");

        // Encerrada, nominal permitido: modo nominal, "dados até" = encerramento, marca aprovada.
        const r2 = await chamarRelatorio("exportar.pdf", { sessaoId: "ses_encerrada1", modo: "nominal" });
        assert.equal(r2.parcial, false);
        assert.match(r2.nomeArquivo, /^caixa-relatorio-sessao-encerrada-nominal-\d{8}-\d{4}\.pdf$/);
        const c2 = chamadas.at(-1);
        assert.equal(c2.V.sessao.modo, "nominal");
        assert.equal(c2.V.escolas[0].chave, "esc_aaaa1111");
        assert.equal(c2.opcoes.retratoEm, new Date(agora - 600000).toISOString());
        assert.equal(c2.opcoes.logoCaixa, true);
        // O modo do relatório não muda o modo do painel.
        assert.equal(banco.ler("caixa_sessoes/ses_encerrada1").privacidade.modo, "anonimo");

        // Arquivada depois de encerrada: sai, com o encerramento como retrato.
        const r3 = await chamarRelatorio("exportar.pdf", { sessaoId: "ses_arquivada1", modo: "anonimo" });
        assert.equal(r3.parcial, false);
        assert.equal(chamadas.at(-1).opcoes.retratoEm, new Date(agora - 600000).toISOString());

        // Reaberta: parcial de novo, e "dados até" volta a ser a hora da geração.
        const r4 = await chamarRelatorio("exportar.pdf", { sessaoId: "ses_reaberta01", modo: "anonimo" });
        assert.equal(r4.parcial, true);
        assert.match(r4.nomeArquivo, /-parcial-anonimo-/);
        assert.equal(chamadas.at(-1).opcoes.retratoEm, null, "sessão reaberta não usa o encerramento antigo");

        // Acima do teto da resposta (32 MiB em base64 no Cloud Run): recusa
        // clara e nada na auditoria.
        const antes = auditoriaDe(banco).length;
        chamadas.proximoPdf = Buffer.alloc(adminMod.LIMITE_PDF_BYTES + 1);
        await assert.rejects(chamarRelatorio("exportar.pdf", { sessaoId: "ses_encerrada1", modo: "anonimo" }), (e) => recusa("tamanho", "resource-exhausted")(e) && /grande demais/.test(e.message));
        assert.equal(auditoriaDe(banco).length, antes, "exportação recusada não entra na auditoria");
        assert.ok(adminMod.LIMITE_PDF_BYTES * 4 / 3 < 32 * 1024 * 1024 - 64 * 1024, "base64 do teto cabe nos 32 MiB");

        const todas = auditoriaDe(banco).filter((a) => a.acao === "exportar.pdf");
        assert.deepEqual(todas.filter((a) => a.resultado === "negado").map((a) => a.ator).sort(), ["uid-pal", "uid-sup"], "negativas de papel ficam na auditoria");
        const aud = todas.filter((a) => a.detalhes && a.detalhes.exportacao);
        assert.equal(aud.length, 4);
        assert.deepEqual(
          aud.map((a) => [a.entidade.id, a.detalhes.exportacao, a.detalhes.modo, a.detalhes.status, a.detalhes.paginas, a.detalhes.versaoRelatorio]),
          [
            ["ses_abertaaaaa", "pdf", "anonimo", "aberta", 24, "rel-v1"],
            ["ses_encerrada1", "pdf", "nominal", "encerrada", 24, "rel-v1"],
            ["ses_arquivada1", "pdf", "anonimo", "arquivada", 24, "rel-v1"],
            ["ses_reaberta01", "pdf", "anonimo", "aberta", 24, "rel-v1"],
          ]
        );
        assert.ok(aud.every((a) => a.ator === UID_ADMIN && a.resultado !== "negado"));
      });
    }
  );
});

test("admin: exportar.pdf com escolaId sai só a escola e a média das demais juntas, com recusas claras e auditoria", async () => {
  const agora = Date.now();
  const escolas = [
    { id: "esc_aaaa1111", rotulo: "Escola Ária", codigo: "A", ordem: 1 },
    { id: "esc_bbbb2222", rotulo: "Escola Bê", codigo: "B", ordem: 2 },
    { id: "esc_cccc3333", rotulo: "Escola Cê", codigo: "C", ordem: 3 },
    { id: "esc_dddd4444", rotulo: "Escola Dê", codigo: "D", ordem: 4 },
  ];
  const sessao = (extra = {}) =>
    sessaoDeTeste("encerrada", {
      abertaEm: util.ts(agora - 3600000),
      encerradaEm: util.ts(agora - 600000),
      escolas,
      escolaIds: escolas.map((e) => e.id),
      privacidade: { modo: "anonimo", nominalPermitido: true },
      certificado: { marcaAprovada: true },
      ...extra,
    });
  const dez = (p) => Array(10).fill(p);
  await comMemDb(
    {
      "caixa_sessoes/ses_tresescola": sessao(),
      "caixa_sessoes/ses_tresescola/submissoes/sub_a1aaaaaa": submissaoCompleta("esc_aaaa1111", dez(3), agora - 900000),
      "caixa_sessoes/ses_tresescola/submissoes/sub_a2aaaaaa": submissaoCompleta("esc_aaaa1111", dez(4), agora - 900000),
      "caixa_sessoes/ses_tresescola/submissoes/sub_b1bbbbbb": submissaoCompleta("esc_bbbb2222", dez(2), agora - 900000),
      "caixa_sessoes/ses_tresescola/submissoes/sub_c1cccccc": submissaoCompleta("esc_cccc3333", dez(1), agora - 900000),
      "caixa_sessoes/ses_tresescola/submissoes/sub_c2cccccc": submissaoCompleta("esc_cccc3333", dez(1), agora - 900000),
      // Só uma outra escola respondeu: sem comparação (as "demais" seriam ela).
      "caixa_sessoes/ses_duasescola": sessao({ slug: "sessao-duas" }),
      "caixa_sessoes/ses_duasescola/submissoes/sub_a1aaaaaa": submissaoCompleta("esc_aaaa1111", dez(3), agora - 900000),
      "caixa_sessoes/ses_duasescola/submissoes/sub_b1bbbbbb": submissaoCompleta("esc_bbbb2222", dez(2), agora - 900000),
      // Nominal não permitido: o relatório da escola também só sai anônimo.
      "caixa_sessoes/ses_semnomina": sessao({ slug: "sessao-sem-nominal", privacidade: { modo: "anonimo", nominalPermitido: false } }),
      "caixa_sessoes/ses_semnomina/submissoes/sub_a1aaaaaa": submissaoCompleta("esc_aaaa1111", dez(3), agora - 900000),
      "caixa_papeis/uid-pal": { papel: "palestrante", sessoes: ["ses_tresescola"], ativo: true },
    },
    async (banco) => {
      await chamarAdmin("sementes.garantir", {});
      await comPdfFalso(async (chamadas) => {
        const pedir = (dados) => chamarRelatorio("exportar.pdf", { sessaoId: "ses_tresescola", modo: "nominal", ...dados });
        // Escola fora da sessão, id que não é texto e escola sem resposta.
        await assert.rejects(pedir({ escolaId: "esc_zzzz9999" }), (e) => recusa(null, "invalid-argument")(e) && /fora desta sessão/.test(e.message));
        await assert.rejects(pedir({ escolaId: 7 }), recusa(null, "invalid-argument"));
        await assert.rejects(pedir({ escolaId: ["esc_aaaa1111"] }), recusa(null, "invalid-argument"));
        await assert.rejects(pedir({ escolaId: "esc_dddd4444" }), (e) => recusa("sem_respostas")(e) && /não tem respostas válidas/.test(e.message));
        // As regras do consolidado continuam: só admin e nominal só se permitido.
        await assert.rejects(chamarRelatorio("exportar.pdf", { sessaoId: "ses_tresescola", modo: "nominal", escolaId: "esc_aaaa1111" }, null), recusa(null, "unauthenticated"));
        await assert.rejects(chamarRelatorio("exportar.pdf", { sessaoId: "ses_tresescola", modo: "anonimo", escolaId: "esc_aaaa1111" }, "uid-pal"), recusa(null, "permission-denied"));
        await assert.rejects(chamarRelatorio("exportar.pdf", { sessaoId: "ses_semnomina", modo: "nominal", escolaId: "esc_aaaa1111" }), recusa("nominal"));
        assert.equal(chamadas.length, 0, "nenhuma recusa chega ao Chrome");

        // Nominal: a escola pelo nome; das outras, só a média delas juntas.
        const r1 = await pedir({ escolaId: "esc_aaaa1111" });
        assert.equal(r1.parcial, false);
        assert.equal(r1.relatorio, "escola", "a tela confere o tipo antes de baixar");
        assert.match(r1.nomeArquivo, /^caixa-relatorio-sessao-encerrada-escola-escola-aria-nominal-\d{8}-\d{4}\.pdf$/);
        const V1 = chamadas.at(-1).V;
        assert.equal(V1.tipo, "escola");
        assert.equal(V1.sessao.modo, "nominal");
        assert.equal(V1.escola.rotulo, "Escola Ária");
        assert.equal(V1.escola.n, 2);
        assert.equal(V1.comparacao, "disponivel");
        assert.equal(V1.demais.n, 3, "as 3 respostas de B e C, juntas");
        assert.equal(V1.demais.escolas, 2);
        assert.ok(Math.abs(V1.demais.media - 4 / 3) < 1e-9, "cada pessoa conta uma vez: (2 + 1 + 1) / 3");
        assert.equal(chamadas.at(-1).opcoes.logoCaixa, true);
        const j1 = JSON.stringify(V1);
        for (const vazado of ["esc_bbbb2222", "esc_cccc3333", "esc_dddd4444", "Escola Bê", "Escola Cê", "Escola Dê"]) {
          assert.ok(!j1.includes(vazado), `a VISAO da escola não leva ${vazado}`);
        }
        assert.ok(!("escolas" in V1), "sem lista de escolas");

        // Anônimo: só o código, nem o id real nem o nome no arquivo.
        const r2 = await chamarRelatorio("exportar.pdf", { sessaoId: "ses_tresescola", modo: "anonimo", escolaId: "esc_cccc3333" });
        assert.match(r2.nomeArquivo, /^caixa-relatorio-sessao-encerrada-escola-c-anonimo-\d{8}-\d{4}\.pdf$/);
        const V2 = chamadas.at(-1).V;
        assert.equal(V2.escola.rotulo, "Escola C");
        assert.equal(V2.demais.n, 3);
        const j2 = JSON.stringify(V2);
        for (const vazado of ["esc_aaaa1111", "esc_bbbb2222", "esc_cccc3333", "Escola Ária", "Escola Bê", "Escola Cê"]) {
          assert.ok(!j2.includes(vazado), `anônimo: a VISAO não leva ${vazado}`);
        }
        // Nem o código de outra escola, em chave ou valor, em qualquer nível.
        const letras = new Set();
        JSON.parse(j2, (k, v) => {
          if (/^[A-Z]$/.test(k)) letras.add(k);
          if (typeof v === "string" && /^[A-Z]$/.test(v)) letras.add(v);
          return v;
        });
        assert.deepEqual([...letras], ["C"], "anônimo: só o código da própria escola");
        // Recomendações e ROI da própria escola, e as demais só como contagem.
        assert.equal(V2.recomendacoes.escola.n, V2.escola.n);
        assert.equal(V2.roi.escola.nivel, V2.escola.nivel);
        assert.ok(V2.roi.estagios.every((e) => !("escolas" in e)));
        assert.equal(typeof V2.demais.escolas, "number");

        // Uma outra escola só: relatório sai, sem a média das demais.
        const r3 = await chamarRelatorio("exportar.pdf", { sessaoId: "ses_duasescola", modo: "anonimo", escolaId: "esc_aaaa1111" });
        assert.match(r3.nomeArquivo, /^caixa-relatorio-sessao-duas-escola-a-anonimo-/);
        const V3 = chamadas.at(-1).V;
        assert.equal(V3.comparacao, "uma_escola");
        assert.equal(V3.demais, null);
        assert.equal(V3.benchmark.agrupado.alto.demais, null);

        // Sem escolaId (ou vazio), sai o consolidado de sempre.
        const r4 = await chamarRelatorio("exportar.pdf", { sessaoId: "ses_tresescola", modo: "anonimo", escolaId: "" });
        assert.equal(r4.relatorio, "consolidado");
        assert.ok(!("tipo" in chamadas.at(-1).V) && Array.isArray(chamadas.at(-1).V.escolas), "escolaId vazio = consolidado");

        const aud = auditoriaDe(banco).filter((a) => a.acao === "exportar.pdf" && a.detalhes && a.detalhes.exportacao);
        assert.deepEqual(
          aud.map((a) => [a.entidade.id, a.detalhes.exportacao, a.detalhes.escolaId || null, a.detalhes.comparacao || null, a.detalhes.modo]),
          [
            ["ses_tresescola", "pdf-escola", "esc_aaaa1111", "disponivel", "nominal"],
            ["ses_tresescola", "pdf-escola", "esc_cccc3333", "disponivel", "anonimo"],
            ["ses_duasescola", "pdf-escola", "esc_aaaa1111", "uma_escola", "anonimo"],
            ["ses_tresescola", "pdf", null, null, "anonimo"],
          ]
        );
      });
    }
  );
});

function submissaoCompleta(escolaId, pts, atualizadoEmMs) {
  const { pontuar } = require("../src/motor/pontuacao");
  const q = conteudoQ.QUESTIONARIOS[VERSAO_Q];
  const sel = {};
  q.perguntas.forEach((p, i) => {
    sel[p.codigo] = p.opcoes.find((o) => o.pontos === pts[i]).id;
  });
  const r = pontuar(VERSAO_Q, sel);
  assert.equal(r.ok, true);
  return { escolaId, respostas: r.respostas, total: r.total, nivel: r.nivel, valida: true, atualizadoEm: util.ts(atualizadoEmMs) };
}

test("admin: checklist sem item de k; sessão sem k, com privacidade vazia ou com k legado tem os mesmos itens", async () => {
  const { privacidade: _p, ...semPrivacidade } = sessaoDeTeste("rascunho");
  await comMemDb(
    {
      "caixa_sessoes/ses_semprivac1": semPrivacidade,
      "caixa_sessoes/ses_privvazia1": sessaoDeTeste("rascunho", { privacidade: {} }),
      "caixa_sessoes/ses_klegado001": sessaoDeTeste("rascunho", { privacidade: { k: 0, modo: "anonimo" } }),
      "caixa_sessoes/ses_klegado050": sessaoDeTeste("rascunho", { privacidade: { k: 50, modo: "anonimo" } }),
    },
    async () => {
      const itens = {};
      for (const sid of ["ses_semprivac1", "ses_privvazia1", "ses_klegado001", "ses_klegado050"]) {
        const ck = await chamarAdmin("sessoes.checklist", { sessaoId: sid });
        assert.ok(ck.length > 5, sid);
        for (const i of ck) assert.doesNotMatch(`${i.item} ${i.detalhe || ""}`, /Proteção de grupos|\bk\b|k ≥/, `${sid}: ${i.item}`);
        itens[sid] = ck.map((i) => [i.item, i.ok]);
      }
      assert.deepEqual(itens.ses_privvazia1, itens.ses_semprivac1);
      assert.deepEqual(itens.ses_klegado001, itens.ses_semprivac1);
      assert.deepEqual(itens.ses_klegado050, itens.ses_semprivac1);
    }
  );
});

// ---------------------------------------------------------------------------
// Escolas oficiais (lista recebida em 10/12/2026) e a opção "Outras"
// ---------------------------------------------------------------------------

const NOMES_OFICIAIS = ["CORED", "DIAUD", "DIJUR", "VIART", "VICOR", "VIFIC", "VIGOV", "VIHAB", "VISOL", "VIMAR", "VINAT", "VIPES", "VISUC", "VIVAR", "Outras"];

test("escolas oficiais: 14 siglas na ordem recebida, mais Outras por último, com ids fixos", () => {
  assert.deepEqual(ESCOLAS_OFICIAIS.map((e) => e.nome), NOMES_OFICIAIS);
  assert.equal(SIGLAS.length, 14);
  assert.deepEqual(ESCOLAS_OFICIAIS.map((e) => e.ordem), [...Array.from({ length: 14 }, (_, i) => i + 1), 99]);
  assert.equal(ESCOLAS_OFICIAIS[14].id, ESCOLA_OUTRAS_ID);
  assert.equal(ESCOLAS_OFICIAIS[0].id, "esc_cored");
  assert.equal(new Set(ESCOLAS_OFICIAIS.map((e) => e.id)).size, 15);
  // O id precisa passar na validação de escolas.salvar (corrigir nome, desativar).
  for (const e of ESCOLAS_OFICIAIS) assert.match(e.id, /^esc_[a-z0-9]{4,24}$/);
  assert.ok(Object.isFrozen(ESCOLAS_OFICIAIS) && Object.isFrozen(ESCOLAS_OFICIAIS[0]));
  assert.equal(proximaOrdem(ESCOLAS_OFICIAIS), 15, "Outras (99) não empurra as escolas novas");
  assert.equal(proximaOrdem([]), 1);
  assert.equal(proximaOrdem([{ id: ESCOLA_OUTRAS_ID, ordem: 99 }]), 1);
  assert.equal(outrasPorUltimo({ id: ESCOLA_OUTRAS_ID }, { id: "esc_cored" }), 1);
  assert.equal(outrasPorUltimo({ id: "esc_cored" }, { id: "esc_vivar" }), 0);
});

test("escolas oficiais: sessoes.criar grava a lista sozinha num banco vazio e a sessão nasce com ela", async () => {
  await comMemDb({}, async (banco) => {
    const real = await chamarAdmin("sessoes.criar", { titulo: "Edição real", slug: "edicao-real", data: "2026-12-10", demo: false });
    assert.deepEqual(real.escolas.map((e) => e.rotulo), NOMES_OFICIAIS, "ordem do catálogo, Outras por último");
    assert.equal(banco.listar("caixa_escolas").length, 15);
    const cored = banco.ler("caixa_escolas/esc_cored");
    assert.equal(cored.nome, "CORED");
    assert.equal(cored.ativo, true);
    assert.equal(cored.ficticia, false);
    assert.deepEqual(cored.aliases, []);
    assert.deepEqual(cored.historicoRotulos, []);
    const demo = await chamarAdmin("sessoes.criar", { titulo: "Edição demo", slug: "edicao-demo", data: "2026-12-10", demo: true });
    assert.deepEqual(demo.escolas.map((e) => e.id), real.escolas.map((e) => e.id), "a demonstração também nasce com a lista oficial");
    const ck = await chamarAdmin("sessoes.checklist", { sessaoId: real.id });
    for (const item of ["Ao menos uma escola", "Escolas existentes e ativas", "Sem escolas fictícias em sessão real"]) {
      assert.equal(ck.find((i) => i.item === item).ok, true, item);
    }
  });
});

test("escolas oficiais: a semente automática não altera escola gravada nem traz de volta a removida; o botão completa", async () => {
  await comMemDb({}, async (banco) => {
    const catalogo = await chamarAdmin("escolas.listar", {});
    assert.deepEqual(catalogo.map((e) => e.nome), NOMES_OFICIAIS, "a aba Escolas já mostra a lista");
    await chamarAdmin("escolas.salvar", { escola: { id: "esc_dijur", nome: "DIJUR — Jurídico" }, motivo: "Nome completo enviado pela Caixa" });
    await chamarAdmin("escolas.salvar", { escola: { id: "esc_vivar", ativo: false } });
    await chamarAdmin("escolas.salvar", { escola: { id: "esc_visuc" }, remover: true, motivo: "Escola que não participa" });
    assert.equal(banco.ler("caixa_escolas/esc_visuc"), undefined);

    const s = await chamarAdmin("sessoes.criar", { titulo: "Edição de dezembro", slug: "edicao-dezembro", data: "2026-12-10", demo: false });
    assert.equal(banco.ler("caixa_escolas/esc_visuc"), undefined, "removida não volta sozinha");
    assert.equal(banco.ler("caixa_escolas/esc_dijur").nome, "DIJUR — Jurídico", "nome corrigido fica");
    assert.equal(banco.ler("caixa_escolas/esc_vivar").ativo, false, "inativa fica inativa");
    const ids = s.escolas.map((e) => e.id);
    assert.equal(ids.includes("esc_visuc") || ids.includes("esc_vivar"), false);
    assert.equal(s.escolas.find((e) => e.id === "esc_dijur").rotulo, "DIJUR — Jurídico");

    const r = await chamarAdmin("sementes.garantir", {});
    assert.equal(r.escolas, 1, "o botão cria só a que falta");
    assert.equal(banco.ler("caixa_escolas/esc_visuc").nome, "VISUC");
    assert.equal(banco.ler("caixa_escolas/esc_dijur").nome, "DIJUR — Jurídico");
    assert.equal(banco.ler("caixa_escolas/esc_vivar").ativo, false);
    assert.equal((await chamarAdmin("sementes.garantir", {})).escolas, 0, "idempotente");
  });
});

test("escolas oficiais: banco com outras escolas ganha a lista; fictícias ficam fora do padrão, inclusive na demonstração", async () => {
  const fict = (i) => ({ nome: `Escola ${i}`, aliases: [], ativo: true, ordem: i, ficticia: true, historicoRotulos: [] });
  await comMemDb({ "caixa_escolas/esc_ficticia01": fict(1), "caixa_escolas/esc_ficticia02": fict(2) }, async (banco) => {
    const demo = await chamarAdmin("sessoes.criar", { titulo: "Demo com fictícias", slug: "demo-ficticias", data: "2026-12-10", demo: true });
    assert.deepEqual(demo.escolas.map((e) => e.rotulo), NOMES_OFICIAIS);
    assert.equal(banco.listar("caixa_escolas").length, 17, "as fictícias continuam no catálogo");
    const catalogo = await chamarAdmin("escolas.listar", {});
    assert.deepEqual(catalogo.map((e) => e.nome), [...NOMES_OFICIAIS, "Escola 1", "Escola 2"], "fictícias depois das reais, sem intercalar pela ordem");
    // Fictícias seguem disponíveis à mão no rascunho da demonstração.
    const salvo = await chamarAdmin("sessoes.salvar", { sessaoId: demo.id, escolas: ["esc_ficticia01", "esc_outras"] });
    assert.deepEqual(salvo.escolas.map((e) => e.id), ["esc_ficticia01", "esc_outras"]);
  });
  // Sem nenhuma escola ativa que não seja fictícia, a demonstração cai nas fictícias e a real fica vazia.
  const inativas = Object.fromEntries(ESCOLAS_OFICIAIS.map((e) => [`caixa_escolas/${e.id}`, { nome: e.nome, aliases: [], ativo: false, ordem: e.ordem, ficticia: false, historicoRotulos: [] }]));
  await comMemDb({ ...inativas, "caixa_escolas/esc_ficticia01": fict(1) }, async () => {
    const demo = await chamarAdmin("sessoes.criar", { titulo: "Demo só fictícias", slug: "demo-so-ficticias", data: "2026-12-10", demo: true });
    assert.deepEqual(demo.escolas.map((e) => e.id), ["esc_ficticia01"]);
    const real = await chamarAdmin("sessoes.criar", { titulo: "Real sem escolas", slug: "real-sem-escolas", data: "2026-12-10", demo: false });
    assert.deepEqual(real.escolas, []);
  });
});

test("escolas fictícias: só sessão real que chegou a abrir segura a fictícia; escola real continua presa a qualquer sessão", () => {
  const segura = adminMod.sessaoSeguraEscola;
  const fic = { ficticia: true };
  const real = { ficticia: false };
  const ABERTA_EM = { seconds: 1, nanoseconds: 0 };
  for (const status of ["rascunho", "aberta", "encerrada", "arquivada", "excluindo"]) {
    assert.equal(segura({ demo: true, status }, fic), false, `demo ${status}`);
    assert.equal(segura({ demo: true, status, abertaEm: ABERTA_EM }, fic), false, `demo aberta antes, ${status}`);
    assert.equal(segura({ demo: true, status }, real), true, `real em demo ${status}`);
    assert.equal(segura({ demo: false, status }, real), true, `real em real ${status}`);
    assert.equal(segura({ demo: false, status, abertaEm: ABERTA_EM }, fic), true, `real que abriu, ${status}`);
  }
  assert.equal(segura({ demo: false, status: "rascunho", abertaEm: null }, fic), false);
  assert.equal(segura({ demo: false, status: "arquivada", abertaEm: null }, fic), false, "arquivada direto do rascunho não segura");
  assert.equal(segura({ demo: false, status: "excluindo", abertaEm: null }, fic), false);
  for (const status of ["aberta", "encerrada"]) assert.equal(segura({ demo: false, status, abertaEm: null }, fic), true, `${status} sem abertaEm`);
  assert.equal(segura({ status: "aberta" }, fic), true, "sem o campo demo, conta como real");
  assert.equal(segura({ demo: true, status: "aberta" }, {}), true, "sem o campo ficticia, conta como real");
});

test("escolas fictícias: retirarFicticias remove as soltas e as de demonstração/rascunho, desativa as presas e lista os rascunhos", async () => {
  const fict = (i, extra = {}) => ({ nome: `Escola ${i}`, aliases: [], ativo: true, ordem: i, ficticia: true, historicoRotulos: [], ...extra });
  const usando = (ids, extra) => ({
    ...sessaoDeTeste(extra.status, extra),
    escolas: ids.map((id, i) => ({ id, rotulo: `Rótulo ${id}`, codigo: extra.status === "rascunho" ? null : String.fromCharCode(65 + i), ordem: i + 1 })),
    escolaIds: ids,
  });
  await comMemDb(
    {
      "caixa_escolas/esc_ficticia01": fict(1),
      "caixa_escolas/esc_ficticia02": fict(2),
      "caixa_escolas/esc_ficticia03": fict(3),
      "caixa_escolas/esc_ficticia04": fict(4),
      "caixa_escolas/esc_ficticia05": fict(5),
      "caixa_escolas/esc_ficticia06": fict(6, { ativo: false }),
      "caixa_escolas/esc_ficticia07": fict(7, { ativo: false }),
      "caixa_escolas/esc_ficticia08": fict(8),
      "caixa_escolas/esc_ficticia09": fict(9),
      "caixa_escolas/esc_cored": { nome: "CORED", aliases: [], ativo: true, ordem: 1, ficticia: false, historicoRotulos: [] },
      // A 08 está numa demonstração (id antes na ordem) E numa real que abriu: a real segura.
      "caixa_sessoes/ses_aaaademo01": usando(["esc_ficticia08"], { status: "encerrada", demo: true, titulo: "Demo antiga" }),
      "caixa_sessoes/ses_zzzzreal01": usando(["esc_ficticia08"], { status: "arquivada", demo: false, titulo: "Real arquivada depois de aberta", abertaEm: { seconds: 1, nanoseconds: 0 } }),
      // A 10 tem a ordem invertida: a real que abriu vem antes da demonstração.
      "caixa_escolas/esc_ficticia10": fict(10),
      "caixa_sessoes/ses_aaaareal02": usando(["esc_ficticia10"], { status: "encerrada", demo: false, titulo: "Real que abriu antes", abertaEm: { seconds: 1, nanoseconds: 0 } }),
      "caixa_sessoes/ses_zzzzdemo02": usando(["esc_ficticia10"], { status: "aberta", demo: true, titulo: "Demo depois" }),
      // A 09 só está numa real arquivada direto do rascunho (nunca abriu): não segura.
      "caixa_sessoes/ses_arqrasc01": usando(["esc_ficticia09"], { status: "arquivada", demo: false, titulo: "Real arquivada do rascunho", abertaEm: null }),
      "caixa_sessoes/ses_demoaberta": usando(["esc_ficticia01", "esc_cored"], { status: "aberta", demo: true, titulo: "Demo aberta" }),
      "caixa_sessoes/ses_rascdemo01": usando(["esc_ficticia02"], { status: "rascunho", demo: true, titulo: "Rascunho demo" }),
      "caixa_sessoes/ses_rascreal01": usando(["esc_ficticia03", "esc_cored"], { status: "rascunho", demo: false, titulo: "Rascunho real" }),
      "caixa_sessoes/ses_encerrada1": usando(["esc_ficticia04", "esc_ficticia07"], { status: "encerrada", demo: false, titulo: "Real encerrada" }),
    },
    async (banco) => {
      await assert.rejects(chamarAdmin("escolas.retirarFicticias", { motivo: "Limpeza das escolas de teste" }), recusa("confirmacao"));
      await assert.rejects(chamarAdmin("escolas.retirarFicticias", { confirmacao: true }), (e) => e.code === "invalid-argument");
      assert.equal(banco.listar("caixa_escolas").length, 11, "recusa não apaga nada");

      const r = await chamarAdmin("escolas.retirarFicticias", { confirmacao: true, motivo: "Limpeza das escolas de teste" });
      assert.deepEqual(r.removidas.map((x) => x.id).sort(), ["esc_ficticia01", "esc_ficticia02", "esc_ficticia03", "esc_ficticia05", "esc_ficticia06", "esc_ficticia09"]);
      assert.deepEqual(
        r.desativadas,
        [
          { id: "esc_ficticia04", nome: "Escola 4", presaPor: [{ id: "ses_encerrada1", titulo: "Real encerrada" }] },
          { id: "esc_ficticia08", nome: "Escola 8", presaPor: [{ id: "ses_zzzzreal01", titulo: "Real arquivada depois de aberta" }] },
          { id: "esc_ficticia10", nome: "Escola 10", presaPor: [{ id: "ses_aaaareal02", titulo: "Real que abriu antes" }] },
        ]
      );
      assert.deepEqual(r.jaInativas, [{ id: "esc_ficticia07", nome: "Escola 7", presaPor: [{ id: "ses_encerrada1", titulo: "Real encerrada" }] }], "a 07 já estava inativa: nada muda, mas a resposta diz quem a segura");
      assert.deepEqual(r.rascunhos.map((x) => x.id).sort(), ["ses_rascdemo01", "ses_rascreal01"]);
      assert.equal(r.rascunhos.find((x) => x.id === "ses_rascreal01").titulo, "Rascunho real");

      for (const id of ["01", "02", "03", "05", "06", "09"]) assert.equal(banco.ler(`caixa_escolas/esc_ficticia${id}`), undefined, id);
      assert.equal(banco.ler("caixa_escolas/esc_ficticia04").ativo, false);
      assert.equal(banco.ler("caixa_escolas/esc_ficticia08").ativo, false, "a demonstração não libera a que a real segura");
      assert.equal(banco.ler("caixa_escolas/esc_ficticia10").ativo, false, "nem com a ordem invertida");
      assert.deepEqual(banco.ler("caixa_escolas/esc_ficticia07"), fict(7, { ativo: false }), "inativa e presa: intocada");
      assert.equal(banco.ler("caixa_escolas/esc_cored").ativo, true, "escola real não é tocada");
      // As sessões guardam os rótulos congelados; nada nelas muda.
      assert.deepEqual(banco.ler("caixa_sessoes/ses_demoaberta").escolas[0], { id: "esc_ficticia01", rotulo: "Rótulo esc_ficticia01", codigo: "A", ordem: 1 });
      assert.deepEqual(banco.ler("caixa_sessoes/ses_rascreal01").escolaIds, ["esc_ficticia03", "esc_cored"]);

      const aud = auditoriaDe(banco).filter((a) => a.acao === "escolas.retirarFicticias");
      assert.equal(aud.length, 9, "uma entrada por escola que mudou");
      assert.ok(aud.every((a) => a.motivo === "Limpeza das escolas de teste" && a.entidade.tipo === "escola"));
      assert.equal(aud.filter((a) => a.detalhes.removida === true).length, 6);

      // O rascunho real perdeu a escola: o checklist mostra, e salvar sem ela resolve.
      const ck = await chamarAdmin("sessoes.checklist", { sessaoId: "ses_rascreal01" });
      assert.equal(ck.find((i) => i.item === "Escolas existentes e ativas").ok, false);

      const de_novo = await chamarAdmin("escolas.retirarFicticias", { confirmacao: true, motivo: "Limpeza das escolas de teste" });
      assert.deepEqual(de_novo.removidas, [], "idempotente");
      assert.deepEqual(de_novo.desativadas, []);
      assert.deepEqual(de_novo.rascunhos, []);
      assert.deepEqual(de_novo.jaInativas.map((x) => x.id), ["esc_ficticia04", "esc_ficticia07", "esc_ficticia08", "esc_ficticia10"], "a segunda vez diz quem segura as que ficaram");
      assert.equal(auditoriaDe(banco).filter((a) => a.acao === "escolas.retirarFicticias").length, 9);

      // Duplicar a demonstração não leva a escola que saiu do catálogo.
      const dup = await chamarAdmin("sessoes.duplicar", { sessaoId: "ses_demoaberta", slug: "demo-aberta-copia" });
      assert.deepEqual(banco.ler(`caixa_sessoes/${dup.id}`).escolaIds, ["esc_cored"]);
      assert.deepEqual(dup.escolas.map((e) => e.id), ["esc_cored"]);
    }
  );
});

test("escolas fictícias: retirarFicticias sem fictícias não grava nada; com muitas, passa de um lote", async () => {
  await comMemDb({ "caixa_escolas/esc_cored": { nome: "CORED", aliases: [], ativo: true, ordem: 1, ficticia: false, historicoRotulos: [] } }, async (banco) => {
    assert.deepEqual(await chamarAdmin("escolas.retirarFicticias", { confirmacao: true, motivo: "Nada a retirar" }), { removidas: [], desativadas: [], jaInativas: [], rascunhos: [] });
    assert.equal(auditoriaDe(banco).filter((a) => a.acao === "escolas.retirarFicticias").length, 0);
  });
  const muitas = {};
  for (let i = 1; i <= 160; i++) muitas[`caixa_escolas/esc_fic${String(i).padStart(4, "0")}`] = { nome: `Teste ${i}`, aliases: [], ativo: true, ordem: i, ficticia: true, historicoRotulos: [] };
  await comMemDb(muitas, async (banco) => {
    const orig = banco.runTransaction;
    let transacoes = 0;
    banco.runTransaction = (fn) => (transacoes++, orig(fn));
    const r = await chamarAdmin("escolas.retirarFicticias", { confirmacao: true, motivo: "Limpeza em massa" });
    assert.equal(r.removidas.length, 160);
    assert.equal(transacoes, 2, "lotes de 150: a transação do Firestore aceita 500 escritas");
    assert.equal(banco.listar("caixa_escolas").length, 0);
  });
  // Corrida: entre o plano e o 2º lote, outra chamada marca a 160 como real
  // e apaga a 159. A 160 fica; a 159 não conta como removida por esta chamada.
  await comMemDb(muitas, async (banco) => {
    banco.aoGravar(() => {
      banco.aoGravar(null);
      banco._dados.set("caixa_escolas/esc_fic0160", { ...banco.ler("caixa_escolas/esc_fic0160"), ficticia: false });
      banco._dados.delete("caixa_escolas/esc_fic0159");
    });
    const r = await chamarAdmin("escolas.retirarFicticias", { confirmacao: true, motivo: "Limpeza em massa" });
    assert.equal(r.removidas.length, 158);
    assert.equal(r.removidas.some((x) => x.id === "esc_fic0159" || x.id === "esc_fic0160"), false);
    assert.equal(banco.ler("caixa_escolas/esc_fic0160").nome, "Teste 160", "virou real: a regra das fictícias não vale mais para ela");
    assert.equal(auditoriaDe(banco).filter((a) => a.acao === "escolas.retirarFicticias").length, 158);
  });
});

test("escolas fictícias: Remover do catálogo aceita fictícia de demonstração ou rascunho, recusa a presa e mantém a regra da escola real", async () => {
  const fict = (i) => ({ nome: `Escola ${i}`, aliases: [], ativo: true, ordem: i, ficticia: true, historicoRotulos: [] });
  const usando = (id, extra) => ({ ...sessaoDeTeste(extra.status, extra), escolas: [{ id, rotulo: id, codigo: null, ordem: 1 }], escolaIds: [id] });
  await comMemDb(
    {
      "caixa_escolas/esc_ficticia01": fict(1),
      "caixa_escolas/esc_ficticia02": fict(2),
      "caixa_escolas/esc_ficticia03": fict(3),
      "caixa_escolas/esc_ficticia04": fict(4),
      "caixa_escolas/esc_ficticia05": fict(5),
      "caixa_escolas/esc_ficticia06": fict(6),
      "caixa_escolas/esc_cored": { nome: "CORED", aliases: [], ativo: true, ordem: 1, ficticia: false, historicoRotulos: [] },
      // 04: demonstração (id antes) E real que abriu; 05: real arquivada direto do rascunho.
      "caixa_sessoes/ses_aaaademo01": usando("esc_ficticia04", { status: "aberta", demo: true }),
      "caixa_sessoes/ses_zzzzreal01": usando("esc_ficticia04", { status: "arquivada", demo: false, abertaEm: { seconds: 1, nanoseconds: 0 } }),
      "caixa_sessoes/ses_arqrasc01": usando("esc_ficticia05", { status: "arquivada", demo: false, abertaEm: null }),
      "caixa_sessoes/ses_rascdemo06": usando("esc_ficticia06", { status: "rascunho", demo: true }),
      // 07: ordem invertida (a real que abriu vem antes da demonstração).
      "caixa_escolas/esc_ficticia07": fict(7),
      "caixa_sessoes/ses_aaaareal02": usando("esc_ficticia07", { status: "encerrada", demo: false, abertaEm: { seconds: 1, nanoseconds: 0 } }),
      "caixa_sessoes/ses_zzzzdemo02": usando("esc_ficticia07", { status: "aberta", demo: true }),
      "caixa_sessoes/ses_demoaberta": usando("esc_ficticia01", { status: "encerrada", demo: true }),
      "caixa_sessoes/ses_rascreal01": usando("esc_ficticia02", { status: "rascunho", demo: false }),
      "caixa_sessoes/ses_realabert1": usando("esc_ficticia03", { status: "aberta", demo: false }),
      "caixa_sessoes/ses_demoreal01": usando("esc_cored", { status: "rascunho", demo: true }),
    },
    async (banco) => {
      const rem = (id) => chamarAdmin("escolas.salvar", { escola: { id }, remover: true, motivo: "Limpeza das escolas de teste" });
      assert.deepEqual(await rem("esc_ficticia01"), { id: "esc_ficticia01", removida: true });
      assert.deepEqual(await rem("esc_ficticia02"), { id: "esc_ficticia02", removida: true });
      await assert.rejects(rem("esc_ficticia03"), recusa("em_uso"));
      await assert.rejects(rem("esc_ficticia04"), recusa("em_uso"), "a demonstração não libera a que a real segura");
      await assert.rejects(rem("esc_ficticia07"), recusa("em_uso"), "nem com a ordem invertida");
      assert.deepEqual(await rem("esc_ficticia05"), { id: "esc_ficticia05", removida: true }, "arquivada direto do rascunho não segura");
      await assert.rejects(rem("esc_cored"), recusa("em_uso"), "escola real em rascunho de demonstração continua presa");
      // Corrida: a escola deixa de ser fictícia entre a checagem de uso e a transação.
      const orig = banco.runTransaction;
      banco.runTransaction = (fn) => {
        banco.runTransaction = orig;
        banco._dados.set("caixa_escolas/esc_ficticia06", { ...banco.ler("caixa_escolas/esc_ficticia06"), ficticia: false });
        return orig(fn);
      };
      await assert.rejects(rem("esc_ficticia06"), (e) => e.code === "aborted" && e.details && e.details.motivo === "mudou");
      assert.ok(banco.ler("caixa_escolas/esc_ficticia06"), "nada apagado");
      await assert.rejects(rem("esc_naoexiste"), (e) => e.code === "not-found");
      assert.equal(banco.ler("caixa_escolas/esc_ficticia01"), undefined);
      assert.equal(banco.ler("caixa_escolas/esc_ficticia02"), undefined);
      assert.ok(banco.ler("caixa_escolas/esc_ficticia03"));
      assert.ok(banco.ler("caixa_escolas/esc_cored"));
      const aud = auditoriaDe(banco).filter((a) => a.acao === "escolas.salvar" && a.detalhes && a.detalhes.removida);
      assert.deepEqual(aud.map((a) => a.detalhes.ficticia), [true, true, true]);
    }
  );
});

test("escolas oficiais: escola criada ou importada sem ordem entra antes de Outras", async () => {
  await comMemDb({}, async () => {
    await chamarAdmin("sementes.garantir", {});
    const nova = await chamarAdmin("escolas.salvar", { escola: { nome: "Escola Nova" } });
    assert.equal(nova.ordem, 15);
    const imp = await chamarAdmin("escolas.importarConfirmar", { csv: "nome\nEscola Importada Um\nEscola Importada Dois\n" });
    assert.equal(imp.criadas.length, 2);
    const lista = await chamarAdmin("escolas.listar", {});
    assert.deepEqual(lista.slice(-4).map((e) => [e.nome, e.ordem]), [["Escola Nova", 15], ["Escola Importada Um", 16], ["Escola Importada Dois", 17], ["Outras", 99]]);
  });
});

test("escolas oficiais: outra chamada que grava a lista no meio do lote não vira erro, e o lote é tudo ou nada", async () => {
  await comMemDb({}, async (banco) => {
    banco.aoGravar((ops) => {
      // O marcador é a ÚLTIMA operação do lote: se ele falha, nenhuma das 15 escolas antes dele pode ficar.
      if (ops.length && ops[ops.length - 1].ref.path === "caixa_config/sementeEscolas") {
        banco.aoGravar(null);
        banco._dados.set("caixa_config/sementeEscolas", { lista: "escolas-2026-12-10", criadoPor: "outra chamada" });
      }
    });
    assert.deepEqual(await adminMod.garantirEscolasOficiais(), { criadas: 0, jaCadastradas: [] });
    assert.deepEqual(banco.listar("caixa_escolas"), [], "o lote é tudo ou nada");
    assert.equal(banco.ler("caixa_config/sementeEscolas").criadoPor, "outra chamada");
    assert.equal((await adminMod.garantirEscolasOficiais()).criadas, 0, "com o marcador gravado, a semente automática não age");
  });
});

test("escolas oficiais: removidas todas, nenhuma volta sozinha; o botão recria", async () => {
  await comMemDb({}, async (banco) => {
    assert.equal((await chamarAdmin("escolas.listar", {})).length, 15);
    assert.equal(banco.ler("caixa_config/sementeEscolas").lista, "escolas-2026-12-10");
    for (const e of ESCOLAS_OFICIAIS) await chamarAdmin("escolas.salvar", { escola: { id: e.id }, remover: true, motivo: "Troca por nomes completos" });
    assert.deepEqual(await chamarAdmin("escolas.listar", {}), [], "a recarga da aba Escolas não traz a lista de volta");
    await chamarAdmin("escolas.importarConfirmar", { csv: "nome\nEscola Completa A\n" });
    const s = await chamarAdmin("sessoes.criar", { titulo: "Só nomes completos", slug: "so-nomes-completos", data: "2026-12-10", demo: false });
    assert.deepEqual(s.escolas.map((e) => e.rotulo), ["Escola Completa A"]);
    assert.equal(banco.listar("caixa_escolas").length, 1);
    const r = await chamarAdmin("sementes.garantir", {});
    assert.equal(r.escolas, 15, "o botão recria as que faltam");
    assert.equal(banco.listar("caixa_escolas").length, 16);
  });
});

test("escolas oficiais: nome já cadastrado com outro id (nome ou apelido) não é duplicado", async () => {
  const manual = (nome, aliases = []) => ({ nome, aliases, ativo: true, ordem: 1, ficticia: false, historicoRotulos: [] });
  await comMemDb(
    { "caixa_escolas/esc_manual01": manual("cored"), "caixa_escolas/esc_manual02": manual("Escola de Outros Assuntos", ["Outras"]) },
    async (banco) => {
      const s = await chamarAdmin("sessoes.criar", { titulo: "Com manuais", slug: "com-manuais", data: "2026-12-10", demo: false });
      assert.equal(banco.ler("caixa_escolas/esc_cored"), undefined);
      assert.equal(banco.ler("caixa_escolas/esc_outras"), undefined);
      assert.equal(banco.listar("caixa_escolas").length, 15, "2 manuais + 13 oficiais");
      const rotulos = s.escolas.map((e) => e.rotulo.toUpperCase());
      assert.equal(rotulos.filter((r) => r === "CORED").length, 1, "um CORED só");
      const r = await chamarAdmin("sementes.garantir", {});
      assert.equal(r.escolas, 0);
      assert.deepEqual(r.escolasJaCadastradas, ["CORED", "Outras"], "o botão diz o que ficou de fora");
    }
  );
});

test("escolas oficiais: nome de escola inativa ou fictícia com outro id também não é duplicado", async () => {
  const m = (nome, extra) => ({ nome, aliases: [], ativo: true, ordem: 1, ficticia: false, historicoRotulos: [], ...extra });
  await comMemDb(
    { "caixa_escolas/esc_manual01": m("CORED", { ativo: false }), "caixa_escolas/esc_manual02": m("VIART", { ficticia: true }) },
    async (banco) => {
      await chamarAdmin("escolas.listar", {});
      assert.equal(banco.ler("caixa_escolas/esc_cored"), undefined, "inativa conta, como em escolas.salvar");
      assert.equal(banco.ler("caixa_escolas/esc_viart"), undefined, "fictícia conta, como em escolas.salvar");
      const r = await chamarAdmin("sementes.garantir", {});
      assert.deepEqual(r.escolasJaCadastradas, ["CORED", "VIART"]);
    }
  );
});

test("escolas oficiais: o botão não recria oficial cujo nome virou apelido de outra oficial", async () => {
  await comMemDb({}, async (banco) => {
    await chamarAdmin("escolas.listar", {});
    await chamarAdmin("escolas.salvar", { escola: { id: "esc_visol" }, remover: true, motivo: "Fundida na VIHAB" });
    await chamarAdmin("escolas.salvar", { escola: { id: "esc_vihab", aliases: ["VISOL"] } });
    await assert.rejects(chamarAdmin("escolas.salvar", { escola: { nome: "VISOL" } }), recusa(null, "already-exists"), "a regra de escolas.salvar");
    const r = await chamarAdmin("sementes.garantir", {});
    assert.equal(r.escolas, 0);
    assert.deepEqual(r.escolasJaCadastradas, ["VISOL"]);
    assert.equal(banco.ler("caixa_escolas/esc_visol"), undefined);
  });
});

test("escolas oficiais: o botão grava o marcador; removida depois dele não volta sozinha", async () => {
  await comMemDb({}, async (banco) => {
    await chamarAdmin("sementes.garantir", {});
    assert.equal(banco.ler("caixa_config/sementeEscolas").lista, "escolas-2026-12-10", "o botão grava o marcador");
    await chamarAdmin("escolas.salvar", { escola: { id: "esc_visuc" }, remover: true, motivo: "Escola que não participa" });
    await chamarAdmin("escolas.listar", {});
    assert.equal(banco.ler("caixa_escolas/esc_visuc"), undefined, "removida depois do botão não volta sozinha");
  });
});

test("escolas oficiais: falha ao gravar as escolas não deixa o marcador para trás", async () => {
  await comMemDb({}, async (banco) => {
    banco.aoGravar((ops) => {
      if (ops.some((o) => o.ref.path.startsWith("caixa_escolas/"))) {
        banco.aoGravar(null);
        const e = new Error("DEADLINE_EXCEEDED");
        e.code = 4;
        throw e;
      }
    });
    await assert.rejects(adminMod.garantirEscolasOficiais(), (e) => e.code === 4);
    assert.equal(banco.ler("caixa_config/sementeEscolas"), undefined, "sem marcador, a próxima chamada tenta de novo");
    assert.deepEqual(banco.listar("caixa_escolas"), []);
    assert.equal((await adminMod.garantirEscolasOficiais()).criadas, 15);
    assert.ok(banco.ler("caixa_config/sementeEscolas"));
  });
});

test("invalidarJanela (simulação): contagem por escola em ordem alfabética, com Outras por último", async () => {
  const sid = "ses_outrasaaaa";
  const T0 = Date.parse("2026-12-08T14:00:00Z");
  const resp = Object.fromEntries(conteudoQ.CODIGOS.map((c) => [c, { opcao: "x", pontos: 3 }]));
  const sub = (escolaId, minutos) => ({ escolaId, participanteId: null, respostas: resp, total: 30, nivel: 3, valida: true, motivoInvalidacao: null, enviadoEm: util.ts(T0 + minutos * MIN), atualizadoEm: util.ts(T0 + minutos * MIN) });
  const escolas = [
    { id: "esc_outras", rotulo: "Outras", codigo: "A", ordem: 99 },
    { id: "esc_viart", rotulo: "VIART", codigo: "B", ordem: 4 },
    { id: "esc_cored", rotulo: "CORED", codigo: "C", ordem: 1 },
  ];
  const base = `caixa_sessoes/${sid}/submissoes`;
  await comMemDb(
    {
      [`caixa_sessoes/${sid}`]: sessaoDeTeste("aberta", { escolas, escolaIds: escolas.map((e) => e.id) }),
      [`${base}/sub_outras001`]: sub("esc_outras", 1),
      [`${base}/sub_viart0001`]: sub("esc_viart", 2),
      [`${base}/sub_cored0001`]: sub("esc_cored", 3),
    },
    async () => {
      const sim = await chamarAdmin("submissoes.invalidarJanela", { sessaoId: sid, de: "2026-12-08T14:00:00Z", ate: "2026-12-08T14:10:00Z", simular: true });
      assert.deepEqual(sim.porEscola.map((e) => e.rotulo), ["CORED", "VIART", "Outras"]);
    }
  );
});

test("admin: sessoes.criar grava a privacidade sem k e sem limite do selo", async () => {
  await comMemDb({}, async (banco) => {
    await chamarAdmin("sementes.garantir", {});
    const s = await chamarAdmin("sessoes.criar", { titulo: "Edição sem k", slug: "edicao-sem-k", data: "2026-12-10", demo: true });
    const esperado = { modo: "anonimo", nominalPermitido: false };
    assert.deepEqual(s.privacidade, esperado);
    assert.deepEqual(banco.ler(`caixa_sessoes/${s.id}`).privacidade, esperado);
    assert.equal("amostraLimitadaAbaixoDe" in banco.ler(`caixa_sessoes/${s.id}`).privacidade, false);
  });
});

test("admin: sessoes.salvar aceita k e limite do selo em silêncio e tira os legados do documento; a leitura não os mostra", async () => {
  const sid = "ses_rascunhoaa";
  const legado = sessaoDeTeste("rascunho", { privacidade: { k: 5, modo: "anonimo", nominalPermitido: false, amostraLimitadaAbaixoDe: 10 } });
  await comMemDb({ [`caixa_sessoes/${sid}`]: legado }, async (banco) => {
    // A leitura do admin já não devolve o k nem o limite do selo legados.
    const lida = await chamarAdmin("sessoes.obter", { sessaoId: sid });
    assert.deepEqual(lida.privacidade, { modo: "anonimo", nominalPermitido: false });
    assert.equal(banco.ler(`caixa_sessoes/${sid}`).privacidade.k, 5, "ler não grava");
    assert.equal(banco.ler(`caixa_sessoes/${sid}`).privacidade.amostraLimitadaAbaixoDe, 10, "ler não grava");
    // Como o admin.js antigo em cache: k e o limite vão juntos e não podem
    // quebrar o Salvar, nem com um limite que antes era recusado.
    const r = await chamarAdmin("sessoes.salvar", { sessaoId: sid, alteracoes: { privacidade: { k: 6, amostraLimitadaAbaixoDe: 5000, nominalPermitido: true } } });
    assert.deepEqual(r.privacidade, { modo: "anonimo", nominalPermitido: true });
    assert.deepEqual(banco.ler(`caixa_sessoes/${sid}`).privacidade, { modo: "anonimo", nominalPermitido: true });
  });
});

test("admin: sessoes.salvar com o admin.js novo (só a permissão do nominal) não grava limite do selo", async () => {
  const sid = "ses_rascunhobb";
  await comMemDb({ [`caixa_sessoes/${sid}`]: sessaoDeTeste("rascunho") }, async (banco) => {
    const r = await chamarAdmin("sessoes.salvar", { sessaoId: sid, alteracoes: { privacidade: { nominalPermitido: true } } });
    assert.deepEqual(r.privacidade, { modo: "anonimo", nominalPermitido: true });
    assert.deepEqual(banco.ler(`caixa_sessoes/${sid}`).privacidade, { modo: "anonimo", nominalPermitido: true });
  });
});

test("admin: sessoes.duplicar descarta o k e o limite do selo legados e mantém o resto da privacidade", async () => {
  const sid = "ses_encerrada1";
  const orig = sessaoDeTeste("encerrada", { privacidade: { k: 7, amostraLimitadaAbaixoDe: 12, modo: "nominal", nominalPermitido: true } });
  await comMemDb({ [`caixa_sessoes/${sid}`]: orig }, async (banco) => {
    await chamarAdmin("sementes.garantir", {});
    const d = await chamarAdmin("sessoes.duplicar", { sessaoId: sid, titulo: "Edição seguinte", data: "2027-03-15" });
    const esperado = { modo: "anonimo", nominalPermitido: true };
    assert.deepEqual(d.privacidade, esperado);
    assert.deepEqual(banco.ler(`caixa_sessoes/${d.id}`).privacidade, esperado);
  });
});

test("painel, telão, CSV e histórico mostram escola com 1 resposta, com k legado na sessão", async () => {
  const agora = Date.now();
  const privLegada = { k: 50, modo: "anonimo", nominalPermitido: false, amostraLimitadaAbaixoDe: 10 };
  await comMemDb(
    {
      "caixa_sessoes/ses_abertaaaaa": sessaoDeTeste("aberta", { privacidade: privLegada }),
      "caixa_sessoes/ses_abertaaaaa/submissoes/sub_umaaaaaa": submissaoCompleta("esc_aaaa1111", [3, 3, 3, 3, 3, 3, 3, 3, 3, 3], agora - 5000),
      "caixa_sessoes/ses_encerrada1": sessaoDeTeste("encerrada", { privacidade: privLegada }),
      "caixa_sessoes/ses_encerrada1/submissoes/sub_doisaaaa": submissaoCompleta("esc_aaaa1111", [2, 2, 2, 2, 2, 2, 2, 2, 2, 2], agora - 9000),
      "caixa_sessoes/ses_encerrada1/submissoes/sub_tresaaaa": submissaoCompleta("esc_aaaa1111", [4, 4, 4, 4, 4, 4, 4, 4, 4, 4], agora - 8000),
    },
    async () => {
      await chamarAdmin("sementes.garantir", {});
      const confere = (v, rotulo) => {
        assert.equal(v.escolas.length, 1, rotulo);
        const e = v.escolas[0];
        assert.deepEqual([e.chave, e.status, e.n, e.media, e.nivel, e.amostraLimitada], ["A", "elegivel", 1, 3, 3, true], rotulo);
        assert.ok(e.dimensoes && e.distribuicao, rotulo);
        assert.equal(v.pulso.respostas, 1, rotulo);
        assert.equal(v.pulso.media, 3, rotulo);
        assert.equal(v.pulso.status, "disponivel", rotulo);
        assert.ok(!("k" in v.sessao), rotulo);
        // O limite 10 gravado na sessão não vale: o selo é fixo (menos de 3).
        assert.equal(v.sessao.amostraLimitadaAbaixoDe, 3, rotulo);
        assert.ok(v.recomendacoes.porEscola.A, rotulo);
        assert.ok(v.roi.porEscola.A, rotulo);
      };
      const pedir = (dados) => painel.painel({ auth: { uid: UID_ADMIN }, data: { sessaoId: "ses_abertaaaaa", ...dados } });
      confere(await pedir({}), "painel do admin");
      confere(await pedir({ projecao: true }), "projeção do admin");
      const link = await chamarAdmin("apresentacao.criar", { sessaoId: "ses_abertaaaaa", horas: 1 });
      const token = link.url.split("#t=")[1];
      painel.limparCacheVisao();
      confere(await painel.painel({ data: { sessaoId: "ses_abertaaaaa", token } }), "telão pelo link");

      const csv = (await chamarAdmin("exportar.csv", { sessaoId: "ses_abertaaaaa" })).conteudo;
      assert.match(csv, /\r\nEscola A;A;Com respostas;1;3;3 — [^;]+;sim;/, "linha da escola com 1 resposta, com o selo");
      assert.ok(csv.includes("Selo de amostra limitada;escolas com menos de 3 respostas"), "regra fixa no cabeçalho");
      assert.ok(!/Aguardando|Limiar de proteção|elegíve/i.test(csv));

      const c = await chamarAdmin("historico.comparar", { sessaoIds: ["ses_abertaaaaa", "ses_encerrada1"], escolaId: "esc_aaaa1111" });
      assert.equal(c.compativel, true);
      assert.deepEqual(c.pontos.map((p) => [p.sessaoId, p.escolaStatus, p.n, p.media]), [
        ["ses_abertaaaaa", "elegivel", 1, 3],
        ["ses_encerrada1", "elegivel", 2, 3],
      ]);
      assert.equal(c.variacoes[0].disponivel, true);
      const lista = await chamarAdmin("historico.listar", {});
      assert.ok(lista.every((r) => !("k" in r) && r.escolasComRespostas === 1 && r.escolasElegiveis === 1));
    }
  );
});

test("painel e CSV: selo de amostra limitada em 2 respostas e não em 3, mesmo com limite 10 gravado na sessão", async () => {
  const agora = Date.now();
  const escolas = [
    { id: "esc_aaaa1111", rotulo: "Escola 1", codigo: "A", ordem: 1 },
    { id: "esc_bbbb2222", rotulo: "Escola 2", codigo: "B", ordem: 2 },
  ];
  const sessao = sessaoDeTeste("aberta", {
    escolas,
    escolaIds: escolas.map((e) => e.id),
    privacidade: { modo: "anonimo", nominalPermitido: false, amostraLimitadaAbaixoDe: 10 },
  });
  const pts = (v) => Array(10).fill(v);
  await comMemDb(
    {
      "caixa_sessoes/ses_abertaaaaa": sessao,
      "caixa_sessoes/ses_abertaaaaa/submissoes/sub_a1aaaaaa": submissaoCompleta("esc_aaaa1111", pts(2), agora - 9000),
      "caixa_sessoes/ses_abertaaaaa/submissoes/sub_a2aaaaaa": submissaoCompleta("esc_aaaa1111", pts(3), agora - 8000),
      "caixa_sessoes/ses_abertaaaaa/submissoes/sub_b1aaaaaa": submissaoCompleta("esc_bbbb2222", pts(2), agora - 7000),
      "caixa_sessoes/ses_abertaaaaa/submissoes/sub_b2aaaaaa": submissaoCompleta("esc_bbbb2222", pts(3), agora - 6000),
      "caixa_sessoes/ses_abertaaaaa/submissoes/sub_b3aaaaaa": submissaoCompleta("esc_bbbb2222", pts(4), agora - 5000),
    },
    async () => {
      await chamarAdmin("sementes.garantir", {});
      painel.limparCacheVisao();
      const v = await painel.painel({ auth: { uid: UID_ADMIN }, data: { sessaoId: "ses_abertaaaaa" } });
      assert.equal(v.sessao.amostraLimitadaAbaixoDe, 3);
      assert.deepEqual(v.escolas.map((e) => [e.chave, e.n, e.amostraLimitada]), [["A", 2, true], ["B", 3, false]]);
      const csv = (await chamarAdmin("exportar.csv", { sessaoId: "ses_abertaaaaa" })).conteudo;
      assert.match(csv, /\r\nEscola A;A;Com respostas;2;[^;]*;[^;]*;sim;/);
      assert.match(csv, /\r\nEscola B;B;Com respostas;3;[^;]*;[^;]*;não;/);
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

test("admin: sessão nova congela q-caixa-v3, pont-v2 e prat-v3; sem publicado, o ROI é o qualitativo", async () => {
  await comMemDb({}, async () => {
    const v = await adminMod.versoesAtuais();
    assert.equal(v.questionario, "q-caixa-v3");
    assert.equal(v.pontuacao, "pont-v2");
    assert.equal(v.recomendacao, "rec-v1");
    assert.equal(v.praticas, "prat-v3");
    assert.equal(v.roi, conteudoRoi.SEMENTE_ROI.id, "nada publicado: hipótese qualitativa, nunca a calculadora em validação");
    assert.deepEqual(v.benchmarks, { br: "br-alun-2026-v2", eua: "eua-bersin-2026-v2" }, "a maior versão publicada de cada grupo");
    const s = await chamarAdmin("sessoes.criar", { titulo: "Sessão da revisão", data: "2026-12-08", demo: true });
    assert.equal(s.versoes.questionario, "q-caixa-v3");
    assert.equal(s.versoes.pontuacao, "pont-v2");
    assert.equal(s.versoes.praticas, "prat-v3");
    await chamarAdmin("roi.publicar", { id: "roi-calculadora-v1", confirmacao: true });
    assert.equal((await adminMod.versoesAtuais()).roi, "roi-calculadora-v1");
  });
});

test("rascunho criado com prat-v2 mostra as versões que a abertura congela; aberta com prat-v2 continua nela", async () => {
  await comMemDb(
    {
      "caixa_sessoes/ses_rascunhoaa": sessaoDeTeste("rascunho"),
      "caixa_sessoes/ses_abertaaaaa": sessaoDeTeste("aberta"),
    },
    async (banco) => {
      await chamarAdmin("sementes.garantir", {});
      const c02 = (v) => v.catalogo.find((p) => p.id === "C02").texto;
      // Rascunho gravado com prat-v2 (criado antes da prat-v3).
      assert.equal(banco.ler("caixa_sessoes/ses_rascunhoaa").versoes.praticas, "prat-v2");
      const lida = await chamarAdmin("sessoes.obter", { sessaoId: "ses_rascunhoaa" });
      assert.equal(lida.versoes.praticas, "prat-v3", "a configuração mostra a versão prevista");
      assert.deepEqual(lida.versoes.benchmarks, VERSOES_ABERTA.benchmarks, "benchmarks seguem como gravados");
      assert.equal(banco.ler("caixa_sessoes/ses_rascunhoaa").versoes.praticas, "prat-v2", "ler não grava");
      const vr = await painel.construirVisao(await util.lerSessao("ses_rascunhoaa"), { papel: "admin" });
      assert.equal(vr.versoes.praticas, "prat-v3");
      assert.equal(c02(vr), "Mapear competências do negócio principal e lacunas por processo.");
      const ck = await chamarAdmin("sessoes.checklist", { sessaoId: "ses_rascunhoaa" });
      assert.match(ck.find((i) => i.item === "Versão das práticas").detalhe, /prat-v3/);
      // Aberta: o congelado vale, mesmo sendo a versão anterior.
      assert.equal((await chamarAdmin("sessoes.obter", { sessaoId: "ses_abertaaaaa" })).versoes.praticas, "prat-v2");
      const va = await painel.construirVisao(await util.lerSessao("ses_abertaaaaa"), { papel: "admin" });
      assert.equal(va.versoes.praticas, "prat-v2");
      assert.equal(c02(va), "Mapear competências do core-business e lacunas por processo.");
    }
  );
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
  // Sem número mínimo nem máximo de respostas por escola (09/12/2026).
  assert.equal("kMinimo" in config.POLITICA, false);
  assert.equal("kMaximo" in config.POLITICA, false);
});

test("index: exporta as dez funções em southamerica-east1", () => {
  const idx = require("../index.js");
  const nomes = ["caixaSessaoPublica", "caixaRascunhoCriar", "caixaRascunhoObter", "caixaRascunhoSalvar", "caixaEnviar", "caixaPainel", "caixaAdmin", "caixaRelatorio", "caixaWorkerEnvios", "caixaManutencao"];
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
  // Relatório em PDF: Chrome headless com memória própria, uma página por
  // vez e sem os segredos (só lê o agregado).
  const rel = idx.caixaRelatorio.__endpoint;
  assert.ok(rel.callableTrigger, "callable");
  assert.equal(rel.availableMemoryMb, 2048);
  assert.equal(rel.concurrency, 1);
  assert.ok(rel.timeoutSeconds >= 120);
  assert.equal((rel.secretEnvironmentVariables || []).length, 0);
});

// ---------------------------------------------------------------------------
// Correções da revisão (A01–A36): travas de regressão
// ---------------------------------------------------------------------------

const fsNode = require("node:fs");
const path = require("node:path");

/**
 * Simula um deploy SEM o arquivo oficial da marca Caixa. O arquivo está no
 * repositório desde 09/12/2026; sem isto, as travas de "marca aprovada sem
 * arquivo" deixariam de ser exercitadas. Fora do emulador (variáveis limpas)
 * e com o existsSync do arquivo respondendo false, como num deploy que o
 * perdeu.
 */
async function semMarcaNoDeploy(fn) {
  const original = fsNode.existsSync;
  const envAntes = { FUNCTIONS_EMULATOR: process.env.FUNCTIONS_EMULATOR, FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST };
  delete process.env.FUNCTIONS_EMULATOR;
  delete process.env.FIRESTORE_EMULATOR_HOST;
  fsNode.existsSync = (p) => (path.resolve(String(p)) === path.resolve(config.ARQUIVO_MARCA_CAIXA) ? false : original(p));
  try {
    assert.equal(config.marcaCaixaDisponivel(), false, "a simulação precisa esconder o arquivo");
    return await fn();
  } finally {
    fsNode.existsSync = original;
    for (const [k, v] of Object.entries(envAntes)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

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
            data: { sessaoId: "ses_abertaaaaa", nome: `Pessoa ${i}`, email: `p${i}@exemplo.com`, escolaId: "esc_aaaa1111", avisoVersao: AVISO_PRIVACIDADE.versao, ciencia: true },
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
      // A regra do reenvio é a de sempre (envios.mailAbandonado sem criadoEm):
      // PENDING parado conta pelo startTime; sem ele, e em RETRY, espera.
      "caixa_envios/sub_lease0004": incerto("sub_lease0004"),
      "mail/caixa_sub_lease0004_t1": { envioId: "sub_lease0004", delivery: { state: "PENDING", startTime: util.ts(Date.now() - 31 * MIN) } },
      "caixa_envios/sub_lease0005": incerto("sub_lease0005"),
      "mail/caixa_sub_lease0005_t1": { envioId: "sub_lease0005", criadoEm: util.ts(Date.now() - 120 * MIN), delivery: { state: "PENDING" } },
      "caixa_envios/sub_lease0006": incerto("sub_lease0006"),
      "mail/caixa_sub_lease0006_t1": { envioId: "sub_lease0006", delivery: { state: "RETRY", startTime: util.ts(Date.now() - 120 * MIN) } },
      "caixa_envios/sub_lease0007": incerto("sub_lease0007"),
      "mail/caixa_sub_lease0007_t1": { envioId: "sub_lease0007", delivery: { state: "PROCESSING", leaseExpireTime: util.ts(Date.now() - 4 * MIN) } },
    },
    async (banco) => {
      const dados = { motivo: "conferido no provedor", confirmacao: true };
      await assert.rejects(chamarAdmin("envios.reenviar", { ...dados, envioId: "sub_lease0001" }), recusa("incerto"));
      await assert.rejects(chamarAdmin("envios.reenviar", { ...dados, envioId: "sub_lease0002" }), recusa("em_andamento"), "lease válido ainda pode concluir");
      await assert.rejects(chamarAdmin("envios.reenviar", { ...dados, envioId: "sub_lease0003" }), recusa("em_andamento"));
      await assert.rejects(chamarAdmin("envios.reenviar", { ...dados, envioId: "sub_lease0004" }), recusa("incerto"), "PENDING parado há mais de 30 min");
      await assert.rejects(chamarAdmin("envios.reenviar", { ...dados, envioId: "sub_lease0005" }), recusa("em_andamento"), "o reenvio não usa o criadoEm");
      await assert.rejects(chamarAdmin("envios.reenviar", { ...dados, envioId: "sub_lease0006" }), recusa("em_andamento"), "RETRY espera");
      await assert.rejects(chamarAdmin("envios.reenviar", { ...dados, envioId: "sub_lease0007" }), recusa("em_andamento"), "lease vencido há menos de 5 min");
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
  const rascunho = (demo) => ({
    ...sessaoDeTeste("rascunho"),
    demo,
    certificado: { ativo: true, titulo: "Palestra", dataTexto: "8 de dezembro de 2026", marcaAprovada: true, testeEnviadoEm: util.ts(Date.now()) },
    email: { assunto: "Assunto" },
  });
  const item = async (sid) => (await chamarAdmin("sessoes.checklist", { sessaoId: sid })).find((i) => i.item === "Certificado configurado e testado");

  // Deploy que perdeu o arquivo: sessão real não gera PDF, não passa no
  // checklist e não faz envio de teste; demonstração segue com o marcador.
  await semMarcaNoDeploy(async () => {
    await assert.rejects(envios.prepararMensagem({ sessao: real, nome: "Ana", email: "a@x.com", codigo: "CX-A", deps: DEPS_FALSAS }), /caixa-oficial\.png/);
    await envios.prepararMensagem({ sessao: { ...real, demo: true }, nome: "Ana", email: "a@x.com", codigo: "CX-A", deps: DEPS_FALSAS });
    await comMemDb({ "caixa_sessoes/ses_reaaaaaaaa": rascunho(false), "caixa_sessoes/ses_demoaaaaaa": rascunho(true) }, async () => {
      const r = await item("ses_reaaaaaaaa");
      assert.equal(r.ok, false);
      assert.match(r.detalhe, /arquivo oficial da marca Caixa/);
      const d = await item("ses_demoaaaaaa");
      assert.equal(d.ok, true, d.detalhe);
      await assert.rejects(chamarAdmin("envios.teste", { sessaoId: "ses_reaaaaaaaa", nome: "Pessoa Teste", email: "t@exemplo.com" }), recusa("marca_ausente"));
    });
  });

  // Com o arquivo do repositório (o que vai no deploy): sessão real gera o PDF
  // e o item do checklist fica cumprido.
  assert.ok(fsNode.existsSync(config.ARQUIVO_MARCA_CAIXA), "functions/assets/marca/caixa-oficial.png precisa estar no repositório");
  await envios.prepararMensagem({ sessao: real, nome: "Ana", email: "a@x.com", codigo: "CX-A", deps: DEPS_FALSAS });
  await comMemDb({ "caixa_sessoes/ses_reaaaaaaaa": rascunho(false) }, async () => {
    const r = await item("ses_reaaaaaaaa");
    assert.equal(r.ok, true, r.detalhe);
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
    // O formulário reenvia tudo o que mostra (o signatário saiu dele em
    // 10/12/2026); sem mudança de conteúdo o teste continua valendo, e o
    // signatário antigo salvo na sessão fica como estava.
    const { signatario, testeEnviadoEm, ...doFormulario } = s.certificado;
    await chamarAdmin("sessoes.salvar", {
      sessaoId: "ses_reaaaaaaaa",
      alteracoes: { certificado: doFormulario, email: { ...s.email }, metaPublico: 120 },
    });
    assert.ok(ler().testeEnviadoEm, "salvar sem mudar o certificado não invalida o teste");
    assert.equal(ler().signatario, signatario);
    // Cada campo que vai no PDF pede teste novo; o signatário, campo antigo
    // que o PDF não usa mais, também, quando mudado por chamada direta
    // (compatibilidade, ver LIMITES_CERTIFICADO em src/admin.js).
    for (const [campo, valor, desc] of [
      ["titulo", "Outra palestra", "título novo"],
      ["dataTexto", "9 de dezembro de 2026", "data por extenso nova"],
      ["signatario", "Outra Pessoa", "signatário novo"],
    ]) {
      banco._dados.get("caixa_sessoes/ses_reaaaaaaaa").certificado.testeEnviadoEm = util.ts(Date.now()); // envios.teste
      await chamarAdmin("sessoes.salvar", { sessaoId: "ses_reaaaaaaaa", alteracoes: { certificado: { [campo]: valor } } });
      assert.equal(ler().testeEnviadoEm, null, `${desc} pede teste novo`);
      assert.equal(ler()[campo], valor);
    }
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
    assert.equal("k" in d.privacidade, false);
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
  const s = sessaoDeTeste("aberta", { privacidade: { modo: "nominal", nominalPermitido: true, amostraLimitadaAbaixoDe: 10 }, atualizadoEm: util.ts(Date.now() - 60000) });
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
 * Garante marcaCaixaDisponivel() verdadeiro pelo caminho do emulador, que
 * dispensa o arquivo. Mantém estes testes independentes do arquivo real
 * (functions/assets/marca/caixa-oficial.png), que o A04 confere à parte.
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
  await semMarcaNoDeploy(() =>
    comMemDb({ [SES_A15]: sessaoA15("aberta", { ativo: false }) }, (banco) =>
      assert.rejects(salvarA15({ certificado: { ativo: true } }), (e) => {
        assert.ok(recusa("certificado")(e));
        assert.equal(e.details.faltam.length, 1);
        assert.match(e.details.faltam[0], /arquivo oficial da marca Caixa/);
        assert.equal(banco.ler(SES_A15).certificado.ativo, false);
        return true;
      })
    )
  );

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
      // A04 zeraria o teste; com o envio ligado a mudança é recusada inteira:
      // título, data por extenso, o signatário antigo (por chamada direta) e
      // os campos do e-mail.
      for (const certificado of [{ titulo: "Outra palestra" }, { dataTexto: "9 de dezembro de 2026" }, { signatario: "Outra Pessoa" }]) {
        await assert.rejects(salvarA15({ certificado }), recusaCertificado(["envio de teste"], /já testados/));
      }
      await assert.rejects(salvarA15({ email: { assunto: "Outro assunto" } }), recusaCertificado(["envio de teste"], /já testados/));
      assert.equal(cert().marcaAprovada, true);
      assert.deepEqual([cert().titulo, cert().dataTexto, cert().signatario], ["Palestra", "8 de dezembro de 2026", "Guilherme"]);
      assert.equal(cert().testeEnviadoEm, testeAntes, "o teste segue valendo");
      assert.equal(banco.ler(SES_A15).email.assunto, "Assunto");
      assert.equal(auditoriasSalvar(banco).length, 0);

      // O formulário reenvia tudo (o atraso fica fora: congela na abertura);
      // sem mudar o conteúdo testado, salva.
      const s = banco.ler(SES_A15);
      const { testeEnviadoEm, atrasoMinutos, signatario, ...reenviado } = s.certificado;
      await salvarA15({ certificado: reenviado, email: { ...s.email }, metaPublico: 150 });
      assert.equal(banco.ler(SES_A15).metaPublico, 150);
      assert.equal(cert().testeEnviadoEm, testeAntes);

      // Caminho explícito: desligar, mudar, testar e religar.
      await salvarA15({ certificado: { ativo: false } }, { motivo: "trocar a data por extenso" });
      assert.equal(cert().ativo, false);
      assert.equal(auditoriasSalvar(banco).at(-1).detalhes.envioCertificado, "desligado");
      await salvarA15({ certificado: { dataTexto: "9 de dezembro de 2026" } });
      assert.equal(cert().testeEnviadoEm, null, "mudança com o envio desligado zera o teste (A04)");
      await assert.rejects(salvarA15({ certificado: { ativo: true } }), recusaCertificado(["envio de teste"], /Para ligar o envio/));
      banco._dados.get(SES_A15).certificado.testeEnviadoEm = util.ts(Date.now()); // envios.teste
      await salvarA15({ certificado: { ativo: true } }, { motivo: "data trocada e testada" });
      assert.equal(cert().ativo, true);
      assert.equal(cert().dataTexto, "9 de dezembro de 2026");
    })
  );
});

test("A15 (servidor): caminho feliz — certificado pronto liga o envio em sessão aberta ou encerrada; demo não exige o arquivo da marca", async () => {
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

  // Demonstração com o item cumprido, num deploy sem o arquivo oficial (o
  // PDF pode sair com o marcador): liga e nada falta para o envio sair. Com
  // pendência, a A15 também não recusa em demonstração (teste próprio abaixo).
  const demo = (cert) => sessaoA15("aberta", { ativo: false, ...cert }, { demo: true });
  await semMarcaNoDeploy(() =>
    comMemDb({ [SES_A15]: demo({}) }, async (banco) => {
      await salvarA15({ certificado: { ativo: true } });
      assert.equal(banco.ler(SES_A15).certificado.ativo, true);
      assert.deepEqual(prontidao.pendenciasEnvioDemo(banco.ler(SES_A15), config.marcaCaixaDisponivel()), []);
    })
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
      // Entre a leitura de `pre` e a transação, a outra aba testa o título antigo.
      const original = banco.runTransaction;
      banco.runTransaction = (fn) => {
        banco.runTransaction = original;
        banco._dados.get(SES_A15).certificado.testeEnviadoEm = util.ts(Date.now());
        return original(fn);
      };
      await assert.rejects(salvarA15({ certificado: { ativo: true, titulo: "Outra palestra" } }), recusaCertificado(["envio de teste"]));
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
// Demonstração sem a trava do certificado (decisão de 09/12/2026: "tira a
// trava nas sessões de demonstração"). A demonstração abre com o certificado
// pendente; a trava passa para o envio (conclusão e worker). Sessão real
// continua com todas as travas.
// ---------------------------------------------------------------------------

const SID_RASC = "ses_rascunhoaa";
const SES_RASC = `caixa_sessoes/${SID_RASC}`;
const ESC_REAL = "esc_aaaa1111";
const BASE_ABRIR = { [`caixa_escolas/${ESC_REAL}`]: { nome: "Escola Real Um", ativo: true, ficticia: false, ordem: 1 } };
const ITENS_CERT = ["Certificado configurado e testado", "Assunto do e-mail", "Certificado suspenso com motivo registrado"];
/** Rascunho que cumpre tudo para abrir, menos o que `cert`/`extra` deixarem pendente. */
const rascunhoParaAbrir = (demo, cert = {}, extra = {}) => sessaoA15("rascunho", cert, { demo, ...extra });
const abrirRasc = () => chamarAdmin("sessoes.transicionar", { sessaoId: SID_RASC, transicao: "abrir" });

test("demonstração: abre com o certificado pendente (ligado ou desligado sem motivo); o item segue pendente, marcado como não bloqueante", async () => {
  const casos = [
    { nome: "envio ligado sem marca nem teste", cert: { marcaAprovada: false, testeEnviadoEm: null }, item: ITENS_CERT[0], falta: /^Falta: aprovação de uso das marcas, envio de teste · Em demonstração, isso não impede abrir a sessão, mas nenhum certificado sai \(nem para os destinatários de teste\) enquanto este item não estiver cumprido\.$/ },
    { nome: "envio ligado sem assunto", cert: {}, extra: { email: {} }, item: ITENS_CERT[1], falta: /^Defina o assunto\. · Em demonstração, isso não impede abrir a sessão, mas nenhum certificado sai enquanto faltar o assunto\.$/ },
    { nome: "envio desligado sem motivo", cert: { ativo: false, marcaAprovada: false, testeEnviadoEm: null }, item: ITENS_CERT[2], falta: /^Informe o motivo da suspensão\. · Em demonstração, a falta do motivo não impede abrir a sessão\./ },
  ];
  for (const c of casos) {
    await comMemDb({ ...BASE_ABRIR, [SES_RASC]: rascunhoParaAbrir(true, c.cert, c.extra) }, (banco) =>
      comMarcaNoDeploy(async () => {
        await chamarAdmin("sementes.garantir", {});
        const ck = await chamarAdmin("sessoes.checklist", { sessaoId: SID_RASC });
        const pend = ck.filter((i) => !i.ok);
        assert.deepEqual(pend.map((i) => i.item), [c.item], c.nome);
        // Pendente continua pendente (o admin mostra o que falta, não um
        // "cumprido" falso); só deixa de bloquear.
        assert.deepEqual([pend[0].ok, pend[0].bloqueia], [false, false], c.nome);
        assert.match(pend[0].detalhe, c.falta, c.nome);
        assert.ok(ck.filter((i) => !ITENS_CERT.includes(i.item)).every((i) => i.bloqueia === true), "os outros itens seguem bloqueantes");

        const r = await abrirRasc();
        assert.equal(r.status, "aberta", c.nome);
        assert.equal(banco.ler(SES_RASC).status, "aberta");
        const aud = banco.listar("caixa_auditoria").find((a) => a.acao === "sessoes.transicionar");
        assert.deepEqual(aud.detalhes.pendenciasNaoBloqueantes, [c.item], "a auditoria registra que abriu com pendência");
      })
    );
  }

  // Item cumprido em demonstração: ok, sem a nota, e a abertura não registra pendência.
  await comMemDb({ ...BASE_ABRIR, [SES_RASC]: rascunhoParaAbrir(true) }, (banco) =>
    comMarcaNoDeploy(async () => {
      await chamarAdmin("sementes.garantir", {});
      const ck = await chamarAdmin("sessoes.checklist", { sessaoId: SID_RASC });
      const item = ck.find((i) => i.item === ITENS_CERT[0]);
      assert.deepEqual([item.ok, item.bloqueia, item.detalhe], [true, false, "OK"]);
      assert.ok(ck.every((i) => i.ok), JSON.stringify(ck.filter((i) => !i.ok)));
      await abrirRasc();
      const aud = banco.listar("caixa_auditoria").find((a) => a.acao === "sessoes.transicionar");
      assert.equal("pendenciasNaoBloqueantes" in aud.detalhes, false);
    })
  );

  // Só os itens de certificado e e-mail deixam de bloquear: demonstração sem
  // escola continua sem abrir.
  await comMemDb({ ...BASE_ABRIR, [SES_RASC]: rascunhoParaAbrir(true, { marcaAprovada: false }, { escolas: [], escolaIds: [] }) }, (banco) =>
    comMarcaNoDeploy(async () => {
      await chamarAdmin("sementes.garantir", {});
      await assert.rejects(abrirRasc(), (e) => {
        assert.ok(recusa("checklist")(e));
        const pend = e.details.checklist.filter((i) => !i.ok).map((i) => [i.item, i.bloqueia]);
        assert.deepEqual(pend, [["Ao menos uma escola", true], [ITENS_CERT[0], false]]);
        return true;
      });
      assert.equal(banco.ler(SES_RASC).status, "rascunho");
    })
  );
});

test("sessão real: certificado pendente com o envio ligado, ou desligado sem motivo, continua impedindo a abertura", async () => {
  const casos = [
    [{ marcaAprovada: false, testeEnviadoEm: null }, {}, ITENS_CERT[0]],
    [{}, { email: {} }, ITENS_CERT[1]],
    [{ ativo: false, marcaAprovada: false, testeEnviadoEm: null }, {}, ITENS_CERT[2]],
  ];
  for (const [cert, extra, item] of casos) {
    await comMemDb({ ...BASE_ABRIR, [SES_RASC]: rascunhoParaAbrir(false, cert, extra) }, (banco) =>
      comMarcaNoDeploy(async () => {
        await chamarAdmin("sementes.garantir", {});
        const pend = (await chamarAdmin("sessoes.checklist", { sessaoId: SID_RASC })).filter((i) => !i.ok);
        assert.deepEqual(pend.map((i) => [i.item, i.bloqueia]), [[item, true]]);
        assert.doesNotMatch(pend[0].detalhe, /demonstração/);
        await assert.rejects(abrirRasc(), (e) => {
          assert.ok(recusa("checklist")(e), `${e.code} ${e.message}`);
          assert.deepEqual(e.details.checklist.filter((i) => !i.ok).map((i) => i.item), [item]);
          return true;
        });
        assert.equal(banco.ler(SES_RASC).status, "rascunho");
        assert.equal(banco.listar("caixa_auditoria").filter((a) => a.acao === "sessoes.transicionar").length, 0);
      })
    );
  }
});

test("A15 em demonstração: não recusa ligar com pendência, retirar a marca nem mudar o conteúdo testado; o envio de teste segue como antes; sessão real continua recusando", async () => {
  const demoAberta = sessaoA15("aberta", { ativo: false, marcaAprovada: false, testeEnviadoEm: null }, { demo: true });
  await comMemDb({ [SES_A15]: demoAberta }, (banco) =>
    comMarcaNoDeploy(async () => {
      const cert = () => banco.ler(SES_A15).certificado;
      const faltam = () => prontidao.pendenciasEnvioDemo(banco.ler(SES_A15), config.marcaCaixaDisponivel());
      await salvarA15({ certificado: { ativo: true } }, { motivo: "testar a demonstração" });
      assert.equal(cert().ativo, true, "liga com pendência");
      assert.equal(auditoriasSalvar(banco).at(-1).detalhes.envioCertificado, "ligado");
      assert.deepEqual(faltam(), ["aprovação de uso das marcas", "envio de teste"]);

      // Com o envio ligado: aprovar a marca e fazer o envio de teste cumpre o item.
      await salvarA15({ certificado: { marcaAprovada: true } });
      await chamarAdmin("envios.teste", { sessaoId: "ses_abertaaaaa", nome: "Pessoa Teste", email: "autorizado@example.com" });
      assert.ok(cert().testeEnviadoEm, "o envio de teste marca testeEnviadoEm, como antes");
      assert.equal(banco.listar("mail").filter((m) => m.origem === "caixa_teste").length, 1);
      assert.deepEqual(faltam(), []);

      // Mudar o conteúdo testado com o envio ligado passa e zera o teste (A04).
      await salvarA15({ certificado: { titulo: "Outra palestra" } });
      assert.deepEqual([cert().titulo, cert().testeEnviadoEm, cert().ativo], ["Outra palestra", null, true]);
      await salvarA15({ email: { assunto: "Outro assunto" } });
      assert.equal(banco.ler(SES_A15).email.assunto, "Outro assunto");
      // Retirar a aprovação das marcas com o envio ligado também passa.
      await salvarA15({ certificado: { marcaAprovada: false } });
      assert.deepEqual([cert().marcaAprovada, cert().ativo], [false, true]);
      assert.deepEqual(faltam(), ["aprovação de uso das marcas", "envio de teste"], "a proteção passa a ser o envio");
    })
  );

  // Sessão real, nos mesmos casos: recusa como sempre.
  await comMemDb({ [SES_A15]: sessaoA15("aberta", { ativo: false, marcaAprovada: false, testeEnviadoEm: null }) }, (banco) =>
    comMarcaNoDeploy(async () => {
      await assert.rejects(salvarA15({ certificado: { ativo: true } }), recusaCertificado(["aprovação de uso das marcas", "envio de teste"]));
      assert.equal(banco.ler(SES_A15).certificado.ativo, false);
    })
  );
  await comMemDb({ [SES_A15]: sessaoA15("aberta", {}) }, (banco) =>
    comMarcaNoDeploy(async () => {
      await assert.rejects(salvarA15({ certificado: { marcaAprovada: false } }), recusaCertificado(["aprovação de uso das marcas", "envio de teste"]));
      await assert.rejects(salvarA15({ certificado: { dataTexto: "9 de dezembro de 2026" } }), recusaCertificado(["envio de teste"]));
      assert.deepEqual([banco.ler(SES_A15).certificado.marcaAprovada, banco.ler(SES_A15).certificado.dataTexto], [true, "8 de dezembro de 2026"]);
    })
  );
});

/**
 * Roda `fn` com um "salvar em outra aba" (`durante`) disparado enquanto o
 * PDF do envio de teste é gerado: entre a leitura de envios.teste e a
 * transação que grava testeEnviadoEm.
 */
async function comSalvarDuranteOTeste(durante, fn) {
  const original = envios.prepararMensagem;
  envios.prepararMensagem = async (args) => {
    await durante();
    return original(args);
  };
  try {
    return await fn();
  } finally {
    envios.prepararMensagem = original;
  }
}

test("envio de teste: não fica registrado se o conteúdo testado mudou enquanto o PDF era gerado (demonstração aberta com o envio ligado e rascunho)", async () => {
  const testar = (sid) => chamarAdmin("envios.teste", { sessaoId: sid, nome: "Pessoa Teste", email: "autorizado@example.com" });
  const mailsDeTeste = (banco) => banco.listar("mail").filter((m) => m.origem === "caixa_teste").length;

  // Demonstração aberta, envio ligado, teste zerado: sem a A15, a aba 2 salva
  // o título C enquanto a aba 1 gera o PDF com o título B.
  await comMemDb({ [SES_A15]: sessaoA15("aberta", { titulo: "Título B", testeEnviadoEm: null }, { demo: true }) }, (banco) =>
    comMarcaNoDeploy(async () => {
      const cert = () => banco.ler(SES_A15).certificado;
      await comSalvarDuranteOTeste(
        () => salvarA15({ certificado: { titulo: "Título C" } }),
        () => assert.rejects(testar("ses_abertaaaaa"), recusa("teste_desatualizado", "aborted"))
      );
      assert.deepEqual([cert().titulo, cert().testeEnviadoEm, cert().ativo], ["Título C", null, true], "o teste não vale para o título C");
      assert.equal(mailsDeTeste(banco), 0, "nem o e-mail de teste (com o título B) sai");
      assert.deepEqual(prontidao.pendenciasEnvioDemo(banco.ler(SES_A15), config.marcaCaixaDisponivel()), ["envio de teste"]);

      // Mudança em campo que o teste não confere não atrapalha.
      await comSalvarDuranteOTeste(
        () => salvarA15({ palestrante: "Outra Pessoa" }),
        () => testar("ses_abertaaaaa")
      );
      assert.ok(cert().testeEnviadoEm);
      assert.equal(mailsDeTeste(banco), 1);
      assert.deepEqual(prontidao.pendenciasEnvioDemo(banco.ler(SES_A15), config.marcaCaixaDisponivel()), []);
    })
  );

  // Rascunho de sessão real: a mesma brecha (já existia) fica fechada, para
  // cada campo que vai no PDF ou no e-mail (camposTestadosDe em src/admin.js).
  for (const alteracoes of [
    { email: { assunto: "Assunto novo" } },
    { certificado: { titulo: "Título novo" } },
    { certificado: { dataTexto: "9 de dezembro de 2026" } },
    { certificado: { marcaAprovada: false } },
  ]) {
    await comMemDb({ [SES_A15]: sessaoA15("rascunho", { testeEnviadoEm: null }) }, (banco) =>
      comMarcaNoDeploy(async () => {
        await comSalvarDuranteOTeste(
          () => salvarA15(alteracoes),
          () => assert.rejects(testar("ses_abertaaaaa"), recusa("teste_desatualizado", "aborted"), JSON.stringify(alteracoes))
        );
        assert.equal(banco.ler(SES_A15).certificado.testeEnviadoEm, null, JSON.stringify(alteracoes));
        assert.equal(mailsDeTeste(banco), 0, JSON.stringify(alteracoes));
      })
    );
  }
});

/**
 * Conclusão pelo caminho público (rascunho com todas as respostas + envio),
 * na escola ESC_REAL. Devolve o HMAC do e-mail (id do participante).
 */
async function concluirPeloPublico(banco, sessaoId, email) {
  const rawRequest = { headers: { "x-forwarded-for": "198.51.100.77" } };
  const r = await publico.rascunhoCriar({
    data: { sessaoId, nome: "Pessoa Teste", email, escolaId: ESC_REAL, avisoVersao: AVISO_PRIVACIDADE.versao, ciencia: true },
    rawRequest,
  });
  const caminho = `caixa_rascunhos/${cripto.hashToken(r.token)}`;
  const opcoes = conteudoQ.opcoesPorPergunta(VERSOES_ABERTA.questionario);
  const selecoes = Object.fromEntries(Object.entries(opcoes).map(([codigo, ids]) => [codigo, ids[0]]));
  banco._dados.set(caminho, { ...banco._dados.get(caminho), selecoes });
  const e = await publico.enviar({ data: { token: r.token, chave: `chave-${email}` }, rawRequest });
  assert.equal(e.concluido, true);
  return cripto.hmacEmail(email);
}

test("conclusão em demonstração: só cria envio para destinatário de teste e com o item do certificado cumprido; sessão real como antes", async () => {
  const sid = "ses_abertaaaaa";
  const AUTORIZADO = "autorizado@example.com";
  const teste = { destinatariosHmac: [cripto.hmacEmail(AUTORIZADO)], destinatariosMascarados: ["a•••@example.com"] };
  const enviosDe = (banco, hmac) => banco.listar("caixa_envios").filter((x) => x.participanteId === hmac);
  const cenario = async (sessao, fn) =>
    comMemDb({ [`caixa_sessoes/${sid}`]: sessao }, (banco) => comMarcaNoDeploy(() => fn(banco)));

  // Pendente (sem marca e sem teste): nem o destinatário de teste ganha envio.
  await cenario(sessaoA15("aberta", { marcaAprovada: false, testeEnviadoEm: null }, { demo: true, teste }), async (banco) => {
    const h1 = await concluirPeloPublico(banco, sid, AUTORIZADO);
    const h2 = await concluirPeloPublico(banco, sid, "pessoa.real@example.com");
    assert.equal(enviosDe(banco, h1).length, 0, "destinatário de teste sem envio enquanto houver pendência");
    assert.equal(enviosDe(banco, h2).length, 0);
    assert.equal(banco.listar(`caixa_sessoes/${sid}/submissoes`).length, 2, "a conclusão vale; só o envio não nasce");
  });
  // Só o assunto do e-mail faltando também segura.
  await cenario(sessaoA15("aberta", {}, { demo: true, teste, email: {} }), async (banco) => {
    assert.equal(enviosDe(banco, await concluirPeloPublico(banco, sid, AUTORIZADO)).length, 0);
  });
  // Item cumprido: como hoje, só o destinatário de teste.
  await cenario(sessaoA15("aberta", {}, { demo: true, teste }), async (banco) => {
    const h1 = await concluirPeloPublico(banco, sid, AUTORIZADO);
    const h2 = await concluirPeloPublico(banco, sid, "pessoa.real@example.com");
    const e1 = enviosDe(banco, h1);
    assert.equal(e1.length, 1);
    assert.equal(e1[0].status, "scheduled");
    assert.equal(enviosDe(banco, h2).length, 0, "quem não é destinatário de teste nunca ganha envio em demonstração");
  });
  // Sessão real: a conclusão não confere a prontidão (quem barra é o
  // checklist e a A15), então segue criando o envio como antes.
  await cenario(sessaoA15("aberta", { marcaAprovada: false, testeEnviadoEm: null }), async (banco) => {
    assert.equal(enviosDe(banco, await concluirPeloPublico(banco, sid, "pessoa.real@example.com")).length, 1);
  });
});

test("certificado: atraso padrão de 1 min; só o rascunho muda, entre 1 e 1440; a conclusão agenda pelo atraso da sessão", async () => {
  // Padrão das sessões novas (pedido do responsável em 10/12/2026; antes, 30).
  assert.equal(config.POLITICA.atrasoCertificadoPadraoMin, 1);
  await comMemDb({}, async (banco) => {
    await chamarAdmin("sementes.garantir", {});
    for (const demo of [false, true]) {
      const s = await chamarAdmin("sessoes.criar", { titulo: "Edição com atraso", slug: `edicao-atraso-${demo}`, data: "2026-12-10", demo });
      assert.equal(s.certificado.atrasoMinutos, 1, `demo=${demo}`);
      assert.equal(banco.ler(`caixa_sessoes/${s.id}`).certificado.atrasoMinutos, 1, `gravado, demo=${demo}`);
    }
  });

  // Limites: inteiros de 1 a 1440, só em rascunho.
  const rasc = sessaoDeTeste("rascunho");
  for (const a of [1, 30, 1440]) {
    assert.deepEqual(await adminMod.montarAtualizacaoSessao(rasc, { certificado: { atrasoMinutos: a } }), { "certificado.atrasoMinutos": a });
  }
  for (const a of [0, -1, 1441, 1.5, "abc", null, NaN]) {
    await assert.rejects(adminMod.montarAtualizacaoSessao(rasc, { certificado: { atrasoMinutos: a } }), (e) => e.code === "invalid-argument", String(a));
  }
  for (const st of ["aberta", "encerrada"]) {
    await assert.rejects(adminMod.montarAtualizacaoSessao(sessaoDeTeste(st), { certificado: { atrasoMinutos: 1 } }), (e) => e.code === "failed-precondition", st);
  }

  // A conclusão agenda pelo atraso gravado na sessão; sem o campo, pelo padrão.
  const sid = "ses_abertaaaaa";
  for (const [atraso, esperadoMin] of [[undefined, 1], [1, 1], [7, 7], [30, 30]]) {
    const sessao = sessaoA15("aberta", { atrasoMinutos: atraso });
    if (atraso === undefined) delete sessao.certificado.atrasoMinutos; // sessão antiga, sem o campo
    await comMemDb({ [`caixa_sessoes/${sid}`]: sessao }, (banco) =>
      comMarcaNoDeploy(async () => {
        const h = await concluirPeloPublico(banco, sid, "pessoa.real@example.com");
        const [env] = banco.listar("caixa_envios").filter((x) => x.participanteId === h);
        assert.ok(env, `envio criado (atraso ${atraso})`);
        assert.equal(util.ms(env.venceEm) - util.ms(env.criadoEm), esperadoMin * 60 * 1000, `atraso ${atraso}`);
        assert.equal(util.ms(env.filaVence), util.ms(env.venceEm));
      })
    );
  }
});

test("worker: envio de demonstração sai com o item cumprido e é cancelado, sem PDF nem e-mail, quando a sessão passou a ter pendência (relida antes de cancelar pelo cache da rodada)", async () => {
  const T0 = Date.parse("2026-12-09T15:00:00Z");
  const D_OK = "ses_demookaaaa";
  const D_PEND = "ses_demopendaa";
  const D_MEIO = "ses_demomeioaa";
  const REAL = "ses_realpendaa";
  const pessoa = (sid, p) => ({ [`caixa_sessoes/${sid}/participantes/${p}`]: { nome: cripto.cifrar("Pessoa Teste"), email: cripto.cifrar("autorizado@example.com") } });
  const devido = (sub, sid, p) => ({ [`caixa_envios/${sub}`]: envioBase(sub, sid, p, { filaVence: util.ts(T0 - MIN) }) });
  await comMemDb(
    {
      [`caixa_sessoes/${D_OK}`]: sessaoA15("aberta", { titulo: "Demo ok" }, { demo: true }),
      ...pessoa(D_OK, "p1"),
      ...devido("sub_demook01", D_OK, "p1"),
      // Depois da conclusão, o signatário mudou com o envio ligado: a A15
      // aceitou (demonstração) e a A04 zerou o teste.
      [`caixa_sessoes/${D_PEND}`]: sessaoA15("aberta", { titulo: "Demo pendente", testeEnviadoEm: null }, { demo: true }),
      ...pessoa(D_PEND, "p2"),
      ...devido("sub_demopend1", D_PEND, "p2"),
      // A aprovação das marcas sai enquanto o PDF é gerado.
      [`caixa_sessoes/${D_MEIO}`]: sessaoA15("aberta", { titulo: "Demo meio" }, { demo: true }),
      ...pessoa(D_MEIO, "p3"),
      ...devido("sub_demomeio1", D_MEIO, "p3"),
      // Sessão real com a mesma pendência: segue como antes (quem barra é a A15).
      [`caixa_sessoes/${REAL}`]: sessaoA15("aberta", { titulo: "Real", testeEnviadoEm: null }),
      ...pessoa(REAL, "p4"),
      ...devido("sub_realpend1", REAL, "p4"),
    },
    (banco) =>
      comMarcaNoDeploy(async () => {
        const pdfs = [];
        const deps = {
          ...DEPS_FALSAS,
          gerarCertificado: async (d) => {
            pdfs.push(d.titulo);
            if (d.titulo === "Demo meio") banco._dados.get(`caixa_sessoes/${D_MEIO}`).certificado.marcaAprovada = false;
            return new Uint8Array([37, 80, 68, 70, 45]);
          },
        };
        const st = await envios.processarFila({ agora: new Date(T0), deps });
        assert.equal(st.reivindicados, 4);
        assert.equal(st.enviados, 2);
        const ler = (id) => banco.ler(`caixa_envios/${id}`);
        const ultimo = (id) => ler(id).historico.at(-1);
        const existeMail = (id) => banco.ler(`mail/caixa_${id}_t1`) !== undefined;

        assert.equal(ler("sub_demook01").status, "sending");
        assert.ok(existeMail("sub_demook01"));
        assert.equal(ler("sub_realpend1").status, "sending", "sessão real não passa pela trava da demonstração");
        assert.ok(existeMail("sub_realpend1"));

        // Pendência já na reivindicação: cancela antes do PDF e do e-mail.
        assert.equal(ler("sub_demopend1").status, "cancelled");
        assert.deepEqual([ultimo("sub_demopend1").de, ultimo("sub_demopend1").nota], ["processing", "certificado de demonstração sem configuração testada (falta: envio de teste)"]);
        assert.equal(existeMail("sub_demopend1"), false);
        assert.equal(pdfs.includes("Demo pendente"), false, "nem gera o PDF");
        assert.equal(ler("sub_demopend1").leaseId, null);

        // Pendência no meio: a releitura na transação do e-mail cancela.
        assert.equal(ler("sub_demomeio1").status, "cancelled");
        assert.deepEqual([ultimo("sub_demomeio1").de, ultimo("sub_demomeio1").nota], ["generated", "certificado de demonstração sem configuração testada (falta: aprovação de uso das marcas)"]);
        assert.equal(existeMail("sub_demomeio1"), false, "o PDF fica só na memória");
        assert.equal(banco.listar("mail").length, 2);

        // Cancelado é final: a rodada seguinte não pega de novo.
        const st2 = await envios.processarFila({ agora: new Date(T0 + MIN), deps });
        assert.equal(st2.reivindicados, 0);
      })
  );

  // O cache de sessões da rodada não cancela por pendência que já foi
  // resolvida: o envio 1 preenche o cache com a sessão pendente e é
  // cancelado; o admin refaz o envio de teste; o envio 2 da mesma sessão,
  // na mesma rodada, relê a sessão antes de cancelar e sai.
  const D_CACHE = "ses_democachea";
  await comMemDb(
    {
      [`caixa_sessoes/${D_CACHE}`]: sessaoA15("aberta", { titulo: "Demo cache", testeEnviadoEm: null }, { demo: true }),
      ...pessoa(D_CACHE, "p5"),
      ...pessoa(D_CACHE, "p6"),
      [`caixa_envios/sub_cache0001`]: envioBase("sub_cache0001", D_CACHE, "p5", { filaVence: util.ts(T0 - 2 * MIN) }),
      [`caixa_envios/sub_cache0002`]: envioBase("sub_cache0002", D_CACHE, "p6", { filaVence: util.ts(T0 - MIN) }),
    },
    (banco) =>
      comMarcaNoDeploy(async () => {
        banco.aoGravar((ops) => {
          const cancelou1 = ops.some((o) => o.ref.path === "caixa_envios/sub_cache0001" && o.v && o.v.status === "cancelled");
          if (cancelou1) banco._dados.get(`caixa_sessoes/${D_CACHE}`).certificado.testeEnviadoEm = util.ts(T0); // envios.teste
        });
        const st = await envios.processarFila({ agora: new Date(T0), deps: DEPS_FALSAS, limites: { concorrencia: 1 } });
        assert.equal(st.reivindicados, 2);
        assert.equal(banco.ler("caixa_envios/sub_cache0001").status, "cancelled", "pendente quando foi processado");
        assert.equal(banco.ler("caixa_envios/sub_cache0002").status, "sending", "o cache velho não cancela de vez um envio já liberado");
        assert.ok(banco.ler("mail/caixa_sub_cache0002_t1"));
      })
  );

  // Regra pura: sessão real nunca tem "pendência de demonstração".
  const vazia = { certificado: {}, email: {} };
  assert.deepEqual(prontidao.pendenciasEnvioDemo({ ...vazia, demo: false }, false), []);
  assert.deepEqual(prontidao.pendenciasEnvioDemo({ ...vazia, demo: true }, false), ["título", "data por extenso", "aprovação de uso das marcas", "envio de teste", "assunto do e-mail"]);
  assert.equal(adminMod.pendenciasCertificado, prontidao.pendenciasCertificado, "admin e worker usam a mesma função");
});

// ---------------------------------------------------------------------------
// Retenção de 90 dias, invalidação por janela e ritmo anômalo
// ---------------------------------------------------------------------------

const retencao = require("../src/retencao");
const DIA = 24 * 60 * MIN;

test("retenção: critério — só encerrada/arquivada/excluindo, prazo desde encerradaEm, data da sessão como reserva", () => {
  const T = Date.parse("2027-03-20T06:00:00Z");
  const enc = (dias, extra = {}) => ({ status: "encerrada", data: "2026-12-08", encerradaEm: util.ts(T - dias * DIA), ...extra });
  assert.equal(config.POLITICA.retencaoPiiDias, 90);
  assert.equal(retencao.precisaExcluir(enc(89), T), false, "dentro do prazo");
  assert.equal(retencao.precisaExcluir(enc(91), T), true);
  assert.equal(retencao.precisaExcluir(enc(91, { status: "arquivada" }), T), true);
  for (const st of ["aberta", "rascunho"]) assert.equal(retencao.precisaExcluir(enc(400, { status: st }), T), false, st);
  // Exclusão de sessão parada no meio: a PII que sobrou segue o mesmo prazo.
  assert.equal(retencao.precisaExcluir(enc(91, { status: "excluindo" }), T), true, "excluindo, vencida");
  assert.equal(retencao.precisaExcluir(enc(89, { status: "excluindo" }), T), false, "excluindo, dentro do prazo");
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

// ---------------------------------------------------------------------------
// Exclusão definitiva de sessão (sessoes.excluir)
// ---------------------------------------------------------------------------

const EXCLUIR = "sessoes.excluir";
const HORA = 60 * MIN;

/** Foto do banco fora da auditoria: "não gravou nada" = foto igual. */
function fotoSemAuditoria(banco, filtro = () => true) {
  return JSON.stringify(
    [...banco._dados.entries()].filter(([k, v]) => !k.startsWith("caixa_auditoria/") && filtro(k, v)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );
}

/**
 * Filhos de uma sessão em todas as coleções que a exclusão percorre: dois
 * participantes, três submissões (uma invalidada), um envio entregue (com o
 * doc de `mail`) e um agendado, um e-mail de teste sem retorno da extensão,
 * dois rascunhos, um link de projeção e o agregado.
 */
function filhosDaSessao(sid, p) {
  const out = {};
  for (const i of [1, 2]) {
    const sub = `sub_${p}${i}aaaaaa`;
    const hmac = `${p}${i}`.padEnd(64, "0");
    const email = `pessoa.${p}${i}@exemplo.com`;
    out[`caixa_sessoes/${sid}/participantes/${hmac}`] = { nome: cripto.cifrar(`Pessoa ${p}${i}`), email: cripto.cifrar(email), submissaoId: sub };
    out[`caixa_sessoes/${sid}/submissoes/${sub}`] = { escolaId: "esc_aaaa1111", participanteId: hmac, valida: true, respostas: {}, nivel: 2 };
    out[`caixa_envios/${sub}`] = envioBase(sub, sid, hmac, {
      codigo: `CX-${p.toUpperCase()}${i}QQ-WWWW`,
      ...(i === 1 ? { status: "accepted", mailDocId: `caixa_${sub}_t1` } : { status: "scheduled", filaVence: util.ts(Date.now() + 10 * MIN) }),
    });
    if (i === 1) {
      out[`mail/caixa_${sub}_t1`] = { sessaoId: sid, envioId: sub, origem: "caixa_certificado", to: [email], delivery: { state: "SUCCESS" } };
    }
    out[`caixa_rascunhos/r${p}${i}`] = { sessaoId: sid, escolaId: "esc_aaaa1111", finalizado: i === 1 };
  }
  out[`caixa_sessoes/${sid}/submissoes/sub_${p}3aaaaaa`] = { escolaId: "esc_aaaa1111", participanteId: null, valida: false, motivoInvalidacao: "teste", respostas: {}, nivel: 1 };
  out[`mail/caixa_teste_${sid}_abcdefgh`] = { sessaoId: sid, envioId: null, origem: "caixa_teste", to: ["equipe@exemplo.com"] };
  out[`caixa_apresentacoes/apr_${p}`] = { sessaoId: sid, expiraEm: util.ts(Date.now() + HORA), revogado: false };
  out[`caixa_agregados/${sid}`] = { revisao: 1, porEscola: {} };
  return out;
}

test("sessoes.excluir: só admin; simulação conta exatamente e não grava nada fora da auditoria", async () => {
  const S = "ses_alvoaaaaa";
  await comMemDb(
    {
      [`caixa_sessoes/${S}`]: sessaoDeTeste("encerrada", { slug: "sessao-alvo", titulo: "Sessão alvo" }),
      "caixa_slugs/sessao-alvo": { sessaoId: S },
      "caixa_config/geral": { sessaoPadrao: S, pausaEnvios: false },
      "caixa_papeis/uid-pal": { papel: "palestrante", sessoes: [S], ativo: true },
      "caixa_papeis/uid-sup": { papel: "suporte", sessoes: ["*"], ativo: true },
      "caixa_apresentacoes/apr_revogado": { sessaoId: S, expiraEm: util.ts(Date.now() + HORA), revogado: true },
      // Coleção compartilhada: sem o prefixo caixa_ não é do /caixa/ e não conta.
      "mail/bbtsOutraArea1": { sessaoId: S, origem: "bbts", delivery: { state: "PENDING" } },
      ...filhosDaSessao(S, "s"),
    },
    async (banco) => {
      assert.deepEqual(seg.PERMISSOES[EXCLUIR], ["admin"]);
      const foto = fotoSemAuditoria(banco);
      const dados = { sessaoId: S, confirmacao: true, motivo: "Sessão de teste", confirmarSlug: "sessao-alvo", aceitarPerdaRespostas: true };
      for (const uid of ["uid-pal", "uid-sup"]) {
        await assert.rejects(chamarComo(uid, EXCLUIR, { sessaoId: S, simular: true }), recusa(null, "permission-denied"), `${uid} nem simula`);
        await assert.rejects(chamarComo(uid, EXCLUIR, dados), recusa(null, "permission-denied"), uid);
      }

      const sim = await chamarAdmin(EXCLUIR, { sessaoId: S, simular: true });
      assert.deepEqual(sim, {
        simulacao: true,
        sessao: { id: S, slug: "sessao-alvo", titulo: "Sessão alvo", status: "encerrada", demo: false, padrao: true },
        emExclusao: false,
        podeExcluir: true,
        bloqueios: [],
        exigeAceitePerda: true,
        confirmarSlug: "sessao-alvo",
        contagens: {
          submissoes: 3,
          submissoesValidas: 2,
          participantes: 2,
          rascunhos: 2,
          envios: 2,
          enviosNaFila: 1,
          mails: 2,
          apresentacoes: 2,
          apresentacoesAtivas: 1,
          agregado: 1,
          papeis: 1,
        },
        total: 14,
        mailsAbandonados: 0,
      });
      assert.equal(fotoSemAuditoria(banco), foto, "simular não grava (nem a negação dos outros papéis)");
      const aud = banco.listar("caixa_auditoria").filter((a) => a.acao === EXCLUIR && a.resultado === "ok");
      assert.equal(aud.length, 1);
      assert.deepEqual(aud[0].detalhes, { leitura: EXCLUIR, simulacao: true, total: 14, bloqueios: [] });
      assert.equal(banco.listar("caixa_auditoria").filter((a) => a.acao === EXCLUIR && a.resultado === "negado").length, 4);
    }
  );
});

test("sessoes.excluir: bloqueios aparecem na simulação e as recusas não gravam nada", async () => {
  const sessao = (sid, status, extra = {}) => ({ [`caixa_sessoes/${sid}`]: sessaoDeTeste(status, { slug: `slug-${sid.slice(4)}`, ...extra }) });
  await comMemDb(
    {
      ...sessao("ses_abertaaaaa", "aberta"),
      ...sessao("ses_real00001", "encerrada"),
      "caixa_sessoes/ses_real00001/submissoes/sub_real0001": { escolaId: "esc_aaaa1111", valida: true, respostas: {} },
      // Certificado com o PDF sendo gerado agora: o e-mail ainda pode nascer.
      ...sessao("ses_gerando01", "encerrada", { demo: true }),
      "caixa_envios/sub_gerando1": envioBase("sub_gerando1", "ses_gerando01", "p1", { status: "processing" }),
      // E-mail de teste que a extensão ainda tenta entregar.
      ...sessao("ses_mailpend1", "rascunho", { demo: true }),
      "mail/caixa_teste_ses_mailpend1_abcdefgh": { sessaoId: "ses_mailpend1", origem: "caixa_teste", delivery: { state: "RETRY" } },
      // O mesmo estado num doc do /bbts/ (sem o prefixo) não bloqueia; doc sem
      // delivery também não; envio agendado também não (é apagado).
      ...sessao("ses_livre0001", "arquivada", { demo: true }),
      "mail/bbtsPendente1": { sessaoId: "ses_livre0001", delivery: { state: "PENDING" } },
      "mail/caixa_teste_ses_livre0001_abcdefgh": { sessaoId: "ses_livre0001", origem: "caixa_teste" },
      "caixa_envios/sub_agendad1": envioBase("sub_agendad1", "ses_livre0001", "p1", { status: "retry_wait" }),
    },
    async (banco) => {
      const foto = fotoSemAuditoria(banco);
      const simular = (sessaoId) => chamarAdmin(EXCLUIR, { sessaoId, simular: true });
      const excluir = (sessaoId, extra = {}) =>
        chamarAdmin(EXCLUIR, { sessaoId, confirmacao: true, motivo: "Limpeza de teste", confirmarSlug: `slug-${sessaoId.slice(4)}`, ...extra });

      const motivosDe = async (sid) => (await simular(sid)).bloqueios.map((b) => b.motivo);
      assert.deepEqual(await motivosDe("ses_abertaaaaa"), ["status"]);
      assert.equal((await simular("ses_abertaaaaa")).bloqueios[0].mensagem, "Encerre a coleta antes de excluir a sessão.");
      assert.equal((await simular("ses_abertaaaaa")).podeExcluir, false);
      assert.deepEqual(await motivosDe("ses_gerando01"), ["envios_em_curso"]);
      assert.deepEqual(await motivosDe("ses_mailpend1"), ["emails_em_curso"]);
      const livre = await simular("ses_livre0001");
      assert.deepEqual([livre.podeExcluir, livre.bloqueios, livre.contagens.mails, livre.contagens.enviosNaFila], [true, [], 1, 1]);
      assert.equal((await simular("ses_real00001")).exigeAceitePerda, true);
      assert.equal((await simular("ses_gerando01")).exigeAceitePerda, false, "demonstração dispensa o aceite");

      await assert.rejects(excluir("ses_abertaaaaa"), recusa("status"));
      await assert.rejects(excluir("ses_gerando01"), recusa("envios_em_curso"));
      await assert.rejects(excluir("ses_mailpend1"), recusa("emails_em_curso"));
      await assert.rejects(excluir("ses_real00001"), (e) => recusa("aceite_perda")(e) && e.details.submissoesValidas === 1);
      await assert.rejects(excluir("ses_real00001", { aceitarPerdaRespostas: "sim" }), recusa("aceite_perda"), "só true vale como aceite");
      await assert.rejects(excluir("ses_livre0001", { confirmacao: undefined }), recusa("confirmacao"));
      await assert.rejects(excluir("ses_livre0001", { motivo: "ok" }), (e) => e.code === "invalid-argument" && e.details.campo === "motivo");
      await assert.rejects(excluir("ses_livre0001", { confirmarSlug: "slug-real00001" }), (e) => recusa("confirmacao_slug")(e) && e.details.campo === "confirmarSlug");
      await assert.rejects(excluir("ses_livre0001", { confirmarSlug: undefined }), recusa("confirmacao_slug"), "sem o texto digitado");
      await assert.rejects(excluir("ses_naoexiste1"), (e) => e.code === "not-found" && e.message === "Sessão não encontrada.");
      await assert.rejects(chamarAdmin(EXCLUIR, { sessaoId: "ses_naoexiste1", simular: true }), recusa(null, "not-found"));
      assert.equal(fotoSemAuditoria(banco), foto, "recusas e simulações não gravam nada");
      assert.equal(banco.listar("caixa_auditoria").filter((a) => a.detalhes && a.detalhes.fase).length, 0, "nenhuma exclusão começou");
    }
  );
});

test("sessoes.excluir: apaga em cascata só a sessão alvo, libera o slug, ajusta papel e padrão e audita sem dados pessoais", async () => {
  const S = "ses_alvoaaaaa";
  const O1 = "ses_outraaaaa";
  const O2 = "ses_copiaaaaa";
  const inicial = {
    [`caixa_sessoes/${S}`]: sessaoDeTeste("encerrada", {
      slug: "sessao-alvo",
      titulo: "Sessão alvo",
      palestrante: "Fulana Palestrante",
      teste: { destinatariosHmac: ["f".repeat(64)], destinatariosMascarados: ["e•••@exemplo.com"] },
    }),
    [`caixa_sessoes/${O1}`]: sessaoDeTeste("aberta", { slug: "sessao-outra" }),
    [`caixa_sessoes/${O2}`]: sessaoDeTeste("rascunho", { slug: "sessao-copia", duplicadaDe: S }),
    "caixa_slugs/sessao-alvo": { sessaoId: S },
    "caixa_slugs/alvo-antigo": { sessaoId: S }, // sobra de uma troca de slug: sai junto
    "caixa_slugs/sessao-outra": { sessaoId: O1 },
    "caixa_slugs/sessao-copia": { sessaoId: O2 },
    "caixa_config/geral": { sessaoPadrao: S, pausaEnvios: true },
    "caixa_papeis/uid-pal": { papel: "palestrante", sessoes: [S, O1], ativo: true, rotulo: "Palestrante" },
    "caixa_papeis/uid-sup": { papel: "suporte", sessoes: ["*"], ativo: true, rotulo: "Suporte" },
    "caixa_escolas/esc_aaaa1111": { nome: "Escola 1", ativo: true, ordem: 1 },
    "caixa_auditoria/antiga00001": { acao: "sessoes.criar", entidade: { tipo: "sessao", id: S }, detalhes: {} },
    "mail/bbtsOutraArea1": { sessaoId: S, origem: "bbts", to: ["bbts@exemplo.com"] },
    ...filhosDaSessao(S, "s"),
    ...filhosDaSessao(O1, "o"),
    ...filhosDaSessao(O2, "c"),
  };
  await comMemDb(inicial, async (banco) => {
    // Controle positivo antes das fotos (o histórico recalcula agregados): a
    // encerrada está no histórico, então a conferência do fim não passa à toa.
    assert.ok((await chamarAdmin("historico.listar", {})).some((x) => x.sessaoId === S), "a encerrada entra no histórico");
    const deOutras = (k, v) => !k.startsWith("caixa_papeis/") && [O1, O2].some((id) => k.includes(id) || (v && v.sessaoId === id));
    const fotoOutras = fotoSemAuditoria(banco, deOutras);
    const fixos = ["mail/bbtsOutraArea1", "caixa_escolas/esc_aaaa1111", "caixa_auditoria/antiga00001", "caixa_papeis/uid-sup"].map((k) => [k, JSON.stringify(banco.ler(k))]);

    // Link de projeção vivo antes da exclusão.
    const link = await chamarAdmin("apresentacao.criar", { sessaoId: S, horas: 2 });
    const token = link.url.split("#t=")[1];
    const telao = () => painel.painel({ data: { sessaoId: S, token } });
    assert.ok((await telao()).sessao, "token vale antes");

    const motivo = "Sessão de teste criada por engano (pedido de fulano.silva@exemplo.com)";
    const r = await chamarAdmin(EXCLUIR, { sessaoId: S, confirmacao: true, motivo, confirmarSlug: "  SESSAO-Alvo ", aceitarPerdaRespostas: true });
    assert.deepEqual(r, {
      simulacao: false,
      sessaoId: S,
      concluida: true,
      excluida: true,
      contagens: { apresentacoes: 2, envios: 2, mails: 2, rascunhos: 2, participantes: 2, submissoes: 3, papeis: 1, agregado: 1, slugs: 2 },
      padraoLimpo: true,
      papeisAjustados: 1,
    });

    // Nada da sessão sobra fora da auditoria. Só a citam: a duplicada (o
    // `duplicadaDe` é só referência e a sessão copiada não é tocada) e o
    // e-mail do /bbts/ (coleção compartilhada, sem o prefixo caixa_).
    const comS = [...banco._dados.entries()].filter(([k, v]) => !k.startsWith("caixa_auditoria/") && (k.includes(S) || JSON.stringify(v).includes(S))).map(([k]) => k);
    assert.deepEqual(comS, [`caixa_sessoes/${O2}`, "mail/bbtsOutraArea1"]);
    assert.equal(banco.ler("caixa_slugs/sessao-alvo"), undefined);
    assert.equal(banco.ler("caixa_slugs/alvo-antigo"), undefined);
    assert.equal(fotoSemAuditoria(banco, deOutras), fotoOutras, "as outras sessões (inclusive a duplicada) ficam idênticas");
    for (const [k, antes] of fixos) assert.equal(JSON.stringify(banco.ler(k)), antes, k);
    const cfg = banco.ler("caixa_config/geral");
    assert.deepEqual([cfg.sessaoPadrao, cfg.pausaEnvios], [null, true], "padrão limpo, o resto da configuração fica");
    const pal = banco.ler("caixa_papeis/uid-pal");
    assert.deepEqual(pal, { papel: "palestrante", sessoes: [O1], ativo: true, rotulo: "Palestrante" }, "o papel perde só o id");

    // A sessão some de todos os caminhos de leitura.
    await assert.rejects(chamarAdmin("sessoes.obter", { sessaoId: S }), recusa(null, "not-found"));
    await assert.rejects(painel.painel({ auth: { uid: UID_ADMIN }, data: { sessaoId: S } }), recusa(null, "not-found"));
    await assert.rejects(telao(), recusa(null, "permission-denied"), "token de projeção deixa de valer");
    assert.equal((await chamarAdmin("sessoes.listar", {})).some((x) => x.id === S), false);
    assert.equal((await chamarAdmin("historico.listar", {})).some((x) => x.sessaoId === S), false);

    // Auditoria: início e conclusão, com contagens e sem dados pessoais.
    const auds = banco.listar("caixa_auditoria").filter((a) => a.acao === EXCLUIR);
    const fase = (f) => auds.filter((a) => a.detalhes.fase === f);
    assert.equal(fase("inicio").length, 1);
    assert.equal(fase("concluida").length, 1);
    assert.deepEqual(fase("inicio")[0].detalhes.previstos.submissoesValidas, 2);
    assert.equal(fase("inicio")[0].detalhes.aceitePerdaRespostas, true);
    const fim = fase("concluida")[0];
    assert.equal(fim.ator, UID_ADMIN);
    assert.deepEqual(fim.entidade, { tipo: "sessao", id: S });
    assert.deepEqual(fim.detalhes, {
      fase: "concluida",
      statusAnterior: "encerrada",
      slug: "sessao-alvo",
      titulo: "Sessão alvo",
      demo: false,
      padraoLimpo: true,
      contagens: r.contagens,
    });
    assert.equal(fim.motivo, "Sessão de teste criada por engano (pedido de [e-mail omitido])");
    const trilha = JSON.stringify(auds);
    for (const proibido of ["exemplo.com", "Pessoa", "Fulana", "s1".padEnd(64, "0"), "f".repeat(64), "CX-S", "caixa_sub_", "caixa_teste_"]) {
      assert.equal(trilha.includes(proibido), false, `auditoria contém "${proibido}"`);
    }

    // O slug está livre para outra sessão; a sessão excluída não volta.
    const nova = await chamarAdmin("sessoes.criar", { titulo: "Nova edição", slug: "sessao-alvo", data: "2026-12-10", demo: true });
    assert.equal(banco.ler("caixa_slugs/sessao-alvo").sessaoId, nova.id);
    await assert.rejects(chamarAdmin(EXCLUIR, { sessaoId: S, confirmacao: true, motivo, confirmarSlug: "sessao-alvo" }), recusa(null, "not-found"));
  });
});

test("sessoes.excluir: teto por chamada deixa a sessão 'excluindo' (recusada pelas outras ações) e a chamada seguinte retoma", async () => {
  const D = "ses_demoaaaaa";
  const O = "ses_outraaaaa";
  const hmac = "d1".padEnd(64, "0");
  const inicial = {
    [`caixa_sessoes/${D}`]: sessaoDeTeste("encerrada", { demo: true, slug: "slug-reusado", titulo: "Demo" }),
    [`caixa_sessoes/${O}`]: sessaoDeTeste("encerrada", { slug: "slug-reusado" }),
    // O slug foi liberado e reaproveitado por OUTRA sessão: não pode sair.
    "caixa_slugs/slug-reusado": { sessaoId: O },
    "caixa_papeis/uid-pal": { papel: "palestrante", sessoes: ["*"], ativo: true },
    [`caixa_sessoes/${D}/participantes/${hmac}`]: { nome: cripto.cifrar("Dora Demo"), email: cripto.cifrar("dora@exemplo.com"), submissaoId: "sub_d1aaaaaa" },
  };
  for (let i = 1; i <= 3; i++) inicial[`caixa_sessoes/${D}/submissoes/sub_d${i}aaaaaa`] = { escolaId: "esc_aaaa1111", valida: true, respostas: {}, nivel: 2 };
  for (let i = 1; i <= 2; i++) inicial[`caixa_rascunhos/rd${i}`] = { sessaoId: D, finalizado: false };
  inicial[`caixa_apresentacoes/apr_d1`] = { sessaoId: D, expiraEm: util.ts(Date.now() + HORA), revogado: false };
  inicial[`mail/caixa_teste_${D}_abcdefgh`] = { sessaoId: D, origem: "caixa_teste" };
  const antes = { lote: config.POLITICA.exclusaoSessaoLote, max: config.POLITICA.exclusaoSessaoMaxDocs };
  config.POLITICA.exclusaoSessaoLote = 2;
  config.POLITICA.exclusaoSessaoMaxDocs = 3;
  try {
    await comMemDb(inicial, async (banco) => {
      // Controle positivo: encerrada, D está no histórico. O histórico grava o
      // agregado dela; ele sai daqui para a conferência de que nada o recria
      // no meio da exclusão.
      assert.ok((await chamarAdmin("historico.listar", {})).some((x) => x.sessaoId === D), "a encerrada entra no histórico");
      banco._dados.delete(`caixa_agregados/${D}`);
      const dados = { sessaoId: D, confirmacao: true, motivo: "Demonstração encerrada", confirmarSlug: "slug-reusado" };
      const r1 = await chamarAdmin(EXCLUIR, dados);
      assert.deepEqual([r1.concluida, r1.haMais, r1.sessaoId], [false, true, D]);
      assert.equal(Object.values(r1.contagens).reduce((a, b) => a + b, 0), 3, "parou no teto");
      const s = banco.ler(`caixa_sessoes/${D}`);
      assert.equal(s.status, "excluindo");
      assert.deepEqual([s.exclusao.por, s.exclusao.statusAnterior], [UID_ADMIN, "encerrada"]);
      assert.ok(util.ms(s.exclusao.iniciadaEm) > 0);

      // Em exclusão: a tela acha a sessão para retomar...
      const obtida = await chamarAdmin("sessoes.obter", { sessaoId: D });
      assert.equal(obtida.status, "excluindo");
      assert.equal((await chamarAdmin("sessoes.listar", {})).find((x) => x.id === D).status, "excluindo");
      const sim = await chamarAdmin(EXCLUIR, { sessaoId: D, simular: true });
      assert.deepEqual([sim.emExclusao, sim.podeExcluir, sim.bloqueios, sim.exigeAceitePerda], [true, true, [], false]);
      // ...mas nenhuma outra ação cria nada para ela.
      const excluindo = recusa("excluindo");
      const outras = [
        ["envios.teste", { sessaoId: D, nome: "Equipe Teste", email: "equipe@exemplo.com" }],
        ["sessoes.salvar", { sessaoId: D, alteracoes: { titulo: "Outro título" } }],
        ["apresentacao.criar", { sessaoId: D, horas: 1 }],
        ["config.salvar", { sessaoPadrao: D }],
        ["sessoes.transicionar", { sessaoId: D, transicao: "arquivar" }],
        ["sessoes.duplicar", { sessaoId: D }],
        ["exportar.csv", { sessaoId: D }],
        ["suporte.corrigirContato", { sessaoId: D, email: "dora@exemplo.com", novoNome: "Dora", motivo: "nome digitado errado" }],
        ["titulares.excluir", { sessaoId: D, email: "dora@exemplo.com", motivo: "pedido do titular" }],
        ["painel.modo", { sessaoId: D, modo: "anonimo", confirmacao: true }],
      ];
      for (const [acao, d] of outras) await assert.rejects(chamarAdmin(acao, d), (e) => excluindo(e) && e.message === "Esta sessão está sendo excluída.", acao);
      await assert.rejects(painel.painel({ auth: { uid: "uid-pal" }, data: { sessaoId: D } }), recusa(null, "not-found"), "painel trata como inexistente");
      assert.equal((await chamarAdmin("historico.listar", {})).some((x) => x.sessaoId === D), false, "em exclusão, fora do histórico");
      assert.equal(banco.ler(`caixa_agregados/${D}`), undefined, "nenhum agregado recriado no meio");
      // Retomar pede as mesmas confirmações.
      await assert.rejects(chamarAdmin(EXCLUIR, { ...dados, confirmarSlug: "outra" }), recusa("confirmacao_slug"));

      let r = r1;
      for (let i = 0; i < 10 && !r.concluida; i++) r = await chamarAdmin(EXCLUIR, dados);
      assert.deepEqual([r.concluida, r.excluida, r.padraoLimpo], [true, true, false]);
      assert.equal(banco.ler(`caixa_sessoes/${D}`), undefined);
      assert.equal([...banco._dados.keys()].some((k) => k.includes(D) && !k.startsWith("caixa_auditoria/")), false);
      assert.equal(banco.listar("caixa_rascunhos").length, 0);
      assert.deepEqual(banco.ler("caixa_slugs/slug-reusado"), { sessaoId: O }, "slug de outra sessão fica");
      assert.ok(banco.ler(`caixa_sessoes/${O}`));
      const fases = banco.listar("caixa_auditoria").filter((a) => a.acao === EXCLUIR && a.detalhes.fase).map((a) => a.detalhes.fase);
      assert.equal(fases.filter((f) => f === "inicio").length, 1, "a marcação acontece uma vez só");
      assert.ok(fases.filter((f) => f === "parcial").length >= 2);
      assert.equal(fases.filter((f) => f === "concluida").length, 1);
      assert.equal(/exemplo\.com|Dora/.test(JSON.stringify(banco.listar("caixa_auditoria"))), false);
    });
  } finally {
    config.POLITICA.exclusaoSessaoLote = antes.lote;
    config.POLITICA.exclusaoSessaoMaxDocs = antes.max;
  }
});

test("sessoes.excluir (corridas): agregado não renasce e o worker não cria e-mail para sessão excluída ou em exclusão", async () => {
  const T0 = Date.parse("2026-12-08T15:00:00Z");
  const X = "ses_excluind1";
  const A = "ses_abertaaaaa";
  const parte = (sid, p) => ({
    [`caixa_sessoes/${sid}/participantes/${p}`]: { nome: cripto.cifrar("Pessoa Teste"), email: cripto.cifrar("pessoa@exemplo.com") },
  });
  await comMemDb(
    {
      [`caixa_sessoes/${X}`]: sessaoWorker({ status: "excluindo", exclusao: { statusAnterior: "encerrada" } }),
      [`caixa_sessoes/${X}/submissoes/sub_x1aaaaaa`]: { escolaId: "esc_aaaa1111", valida: true, respostas: {}, nivel: 2, atualizadoEm: util.ts(T0) },
      ...parte(X, "px1"),
      "caixa_envios/sub_x1aaaaaa": envioBase("sub_x1aaaaaa", X, "px1", { filaVence: util.ts(T0 - MIN) }),
      [`caixa_sessoes/${A}`]: sessaoWorker(),
      ...parte(A, "pa1"),
      "caixa_envios/sub_a1aaaaaa": envioBase("sub_a1aaaaaa", A, "pa1", { filaVence: util.ts(T0 - MIN) }),
    },
    async (banco) => {
      // Recálculo em voo (telão, histórico) não recria o agregado.
      assert.equal(await painel.recalcularAgregado("ses_jaexcluid1"), null);
      assert.equal(banco.ler("caixa_agregados/ses_jaexcluid1"), undefined, "sessão já apagada");
      await painel.recalcularAgregado(X);
      assert.equal(banco.ler(`caixa_agregados/${X}`), undefined, "sessão em exclusão");

      // A sessão aberta entra em exclusão enquanto o PDF é gerado: o cache da
      // rodada ainda a vê aberta, mas a transação que criaria o e-mail relê.
      let pdfs = 0;
      const deps = {
        ...DEPS_FALSAS,
        gerarCertificado: async () => {
          pdfs++;
          const s = banco._dados.get(`caixa_sessoes/${A}`);
          if (s.status !== "excluindo") banco._dados.set(`caixa_sessoes/${A}`, { ...s, status: "excluindo" });
          return new Uint8Array([37, 80, 68, 70, 45]);
        },
      };
      const st = await envios.processarFila({ agora: new Date(T0), deps });
      assert.equal(st.enviados, 0);
      assert.equal(banco.listar("mail").length, 0, "nenhum e-mail nasce");
      assert.equal(pdfs, 1, "sessão já em exclusão nem gera o PDF");
      // Já em exclusão: cancela ao reivindicar. Entrou em exclusão no meio:
      // cancela na transação que criaria o e-mail.
      for (const [id, de] of [["sub_x1aaaaaa", "processing"], ["sub_a1aaaaaa", "generated"]]) {
        const e = banco.ler(`caixa_envios/${id}`);
        assert.equal(e.status, "cancelled", id);
        assert.deepEqual([e.historico[e.historico.length - 1].de, e.historico[e.historico.length - 1].nota], [de, "sessão em exclusão"], id);
      }
    }
  );
});

test("sessoes.excluir (corridas): envio apagado no meio não derruba worker, manutenção, retenção nem cancelar/reenviar", async () => {
  const T = Date.parse("2027-03-20T06:00:00Z");
  const sid = "ses_abertaaaaa";
  const VA = "ses_vencidaaa";
  const VB = "ses_vencidabb";
  const vencida = (dias) => sessaoDeTeste("encerrada", { encerradaEm: util.ts(T - dias * DIA) });
  const comPessoa = (s, p) => ({
    [`caixa_sessoes/${s}/participantes/${p.padEnd(64, "0")}`]: { nome: cripto.cifrar("Pessoa"), email: cripto.cifrar("p@exemplo.com"), submissaoId: `sub_${p}aaaaaa` },
    [`caixa_sessoes/${s}/submissoes/sub_${p}aaaaaa`]: { escolaId: "esc_aaaa1111", participanteId: p.padEnd(64, "0"), valida: true },
  });
  await comMemDb(
    {
      [`caixa_sessoes/${sid}`]: sessaoWorker(),
      // Resto de fila de conferência (o envio já saiu de "sending").
      "caixa_envios/sub_conf0001": envioBase("sub_conf0001", sid, "p1", { status: "accepted", filaConferir: util.ts(T - MIN) }),
      // Fila de limpeza vencida, com o doc de `mail` da tentativa.
      "caixa_envios/sub_limp0001": envioBase("sub_limp0001", sid, "p1", { status: "accepted", filaLimpeza: util.ts(T - MIN) }),
      "mail/caixa_sub_limp0001_t1": { sessaoId: sid, envioId: "sub_limp0001", origem: "caixa_certificado", criadoEm: util.ts(T - 8 * DIA) },
      "caixa_envios/sub_canc0001": envioBase("sub_canc0001", sid, "p1"),
      "caixa_envios/sub_reen0001": envioBase("sub_reen0001", sid, "p1", { status: "failed" }),
      [`caixa_sessoes/${VA}`]: vencida(100),
      [`caixa_sessoes/${VB}`]: vencida(95),
      ...comPessoa(VA, "va"),
      ...comPessoa(VB, "vb"),
    },
    async (banco) => {
      // A exclusão apaga o doc entre a leitura de quem grava e o commit.
      const apagarAntesDe = (alvo, prefixo = false) =>
        banco.aoGravar((ops) => {
          const op = ops.find((o) => o.tipo === "update" && (prefixo ? o.ref.path.startsWith(alvo) : o.ref.path === alvo));
          if (!op) return;
          banco._dados.delete(op.ref.path);
          banco.aoGravar(null);
        });

      apagarAntesDe("caixa_envios/sub_conf0001");
      const st = await envios.processarFila({ agora: new Date(T), deps: DEPS_FALSAS });
      assert.equal(st.conferidos, 1, "a rodada segue");
      assert.equal(banco.ler("caixa_envios/sub_conf0001"), undefined);

      apagarAntesDe("caixa_envios/sub_limp0001");
      const m = await envios.manutencao({ agora: new Date(T) });
      assert.equal(banco.ler("mail/caixa_sub_limp0001_t1"), undefined, "o e-mail do envio apagado sai mesmo assim");
      assert.ok(m.retencao, "o resto da manutenção roda");

      // Retenção: a falha numa sessão (submissão apagada no meio) não aborta
      // as outras. VA e VB já saíram na manutenção acima.
      const C = "ses_vencidacc";
      const D2 = "ses_vencidadd";
      banco._dados.set(`caixa_sessoes/${C}`, vencida(100));
      banco._dados.set(`caixa_sessoes/${D2}`, vencida(95));
      for (const [k, v] of Object.entries({ ...comPessoa(C, "vc"), ...comPessoa(D2, "vd") })) banco._dados.set(k, v);
      apagarAntesDe(`caixa_sessoes/${C}/submissoes/`, true);
      const ret = await retencao.excluirPiiVencida({ agora: new Date(T) });
      assert.deepEqual([ret.sessoesComFalha, ret.sessoesConcluidas], [1, 1]);
      assert.equal(banco.ler(`caixa_sessoes/${C}`).piiExcluidaEm, undefined, "a que falhou fica para o dia seguinte");
      assert.equal(util.ms(banco.ler(`caixa_sessoes/${D2}`).piiExcluidaEm), T, "a seguinte é tratada");
      assert.ok(util.ms(banco.ler(`caixa_sessoes/${VA}`).piiExcluidaEm) > 0 && util.ms(banco.ler(`caixa_sessoes/${VB}`).piiExcluidaEm) > 0);

      // envios.cancelar / envios.reenviar: envio apagado depois da leitura de escopo.
      const naTransacao = (id) => {
        const original = banco.runTransaction;
        banco.runTransaction = async (fn) => {
          banco.runTransaction = original;
          banco._dados.delete(`caixa_envios/${id}`);
          return original(fn);
        };
      };
      const naoAchou = (e) => e.code === "not-found" && e.message === "Envio não encontrado.";
      naTransacao("sub_canc0001");
      await assert.rejects(chamarAdmin("envios.cancelar", { envioId: "sub_canc0001", motivo: "pedido do participante" }), naoAchou);
      naTransacao("sub_reen0001");
      await assert.rejects(chamarAdmin("envios.reenviar", { envioId: "sub_reen0001", motivo: "endereço revisado", confirmacao: true }), naoAchou);
    }
  );
});

test("envios.mailAbandonado: lease vencido há mais de 5 min ou PENDING parado além de semRespostaMin; RETRY e sem carimbo esperam", () => {
  const T = Date.parse("2026-12-09T12:00:00Z");
  const ha = (min) => util.ts(T - min * MIN);
  const ab = (delivery, criadoEm) => envios.mailAbandonado(delivery, T, criadoEm);
  assert.equal(config.POLITICA.semRespostaMin, 30);
  assert.equal(ab({ state: "PROCESSING", leaseExpireTime: ha(6) }), true);
  assert.equal(ab({ state: "PROCESSING", leaseExpireTime: ha(4) }), false, "lease vencido há pouco");
  assert.equal(ab({ state: "PROCESSING", leaseExpireTime: ha(-1) }), false, "lease válido");
  assert.equal(ab({ state: "PROCESSING" }, ha(600)), false, "PROCESSING sem lease espera");
  assert.equal(ab({ state: "PENDING", startTime: ha(31) }), true);
  assert.equal(ab({ state: "PENDING", startTime: ha(29) }), false);
  assert.equal(ab({ state: "PENDING" }), false, "sem carimbo espera");
  assert.equal(ab({ state: "PENDING" }, ha(31)), true, "criadoEm na falta do startTime");
  assert.equal(ab({ state: "PENDING" }, ha(29)), false);
  assert.equal(ab({ state: "PENDING", startTime: ha(5) }, ha(600)), false, "startTime vale mais que o criadoEm");
  assert.equal(ab({ state: "RETRY", startTime: ha(600) }, ha(600)), false, "RETRY espera");
  for (const st of ["SUCCESS", "ERROR"]) assert.equal(ab({ state: st, startTime: ha(600) }, ha(600)), false, st);
  assert.equal(ab(null, ha(600)), false);
});

test("sessoes.excluir: e-mail que a extensão abandonou não bloqueia e sai na cascata; tentativa recente continua bloqueando", async () => {
  const agora = Date.now();
  const ha = (min) => util.ts(agora - min * MIN);
  const AB = "ses_abandon01";
  const mail = (sid, extra) => ({ sessaoId: sid, origem: "caixa_teste", to: ["equipe@exemplo.com"], criadoEm: ha(1), ...extra });
  const inicial = {
    [`caixa_sessoes/${AB}`]: sessaoDeTeste("encerrada", { demo: true, slug: "slug-abandon01" }),
    // Certificado que a extensão abandonou: o envio virou unknown_delivery e
    // o doc ficou em PROCESSING com o lease vencido há horas (o /caixa/ não
    // regrava o doc, então ninguém o tira daí).
    "caixa_envios/sub_ab1aaaaa": envioBase("sub_ab1aaaaa", AB, "p1", { status: "unknown_delivery", mailDocId: "caixa_sub_ab1aaaaa_t1", filaLimpeza: util.ts(agora + 30 * DIA) }),
    "mail/caixa_sub_ab1aaaaa_t1": {
      ...mail(AB, { origem: "caixa_certificado", envioId: "sub_ab1aaaaa", to: ["pessoa.ab@exemplo.com"], criadoEm: ha(180) }),
      delivery: { state: "PROCESSING", startTime: ha(180), leaseExpireTime: ha(179) },
    },
    // Teste parado em PENDING há um dia; outro sem startTime, que conta pelo criadoEm.
    [`mail/caixa_teste_${AB}_aaaaaaaa`]: mail(AB, { criadoEm: ha(24 * 60), delivery: { state: "PENDING", startTime: ha(24 * 60) } }),
    [`mail/caixa_teste_${AB}_bbbbbbbb`]: mail(AB, { criadoEm: ha(120), delivery: { state: "PENDING" } }),
  };
  // Tentativas recentes: continuam bloqueando.
  const recentes = {
    ses_recente01: { delivery: { state: "PROCESSING", startTime: ha(1), leaseExpireTime: util.ts(agora + 30 * 1000) } },
    ses_recente02: { delivery: { state: "PROCESSING", startTime: ha(3), leaseExpireTime: ha(2) } },
    ses_recente03: { delivery: { state: "PENDING", startTime: ha(5) } },
    ses_recente04: { delivery: { state: "PENDING" } }, // sem startTime: criadoEm de 1 min
    // Criado há horas e pego pela extensão há pouco: vale o startTime.
    ses_recente05: { criadoEm: ha(120), delivery: { state: "PENDING", startTime: ha(5) } },
  };
  for (const [sid, extra] of Object.entries(recentes)) {
    inicial[`caixa_sessoes/${sid}`] = sessaoDeTeste("encerrada", { demo: true, slug: `slug-${sid.slice(4)}` });
    inicial[`mail/caixa_teste_${sid}_aaaaaaaa`] = mail(sid, extra);
  }
  await comMemDb(inicial, async (banco) => {
    const dados = (sid) => ({ sessaoId: sid, confirmacao: true, motivo: "Limpeza de teste", confirmarSlug: `slug-${sid.slice(4)}` });
    const foto = fotoSemAuditoria(banco, (k) => !k.includes(AB) && !k.startsWith("caixa_envios/"));
    for (const sid of Object.keys(recentes)) {
      const sim = await chamarAdmin(EXCLUIR, { sessaoId: sid, simular: true });
      assert.deepEqual([sim.podeExcluir, sim.bloqueios.map((b) => b.motivo), sim.mailsAbandonados], [false, ["emails_em_curso"], 0], sid);
      assert.match(sim.bloqueios[0].mensagem, /^Há 1 e-mail\(s\) desta sessão com entrega em andamento no provedor\./, sid);
      assert.equal(/alguns minutos/.test(sim.bloqueios[0].mensagem), false, "sem promessa de prazo");
      await assert.rejects(chamarAdmin(EXCLUIR, dados(sid)), recusa("emails_em_curso"), sid);
    }
    assert.equal(fotoSemAuditoria(banco, (k) => !k.includes(AB) && !k.startsWith("caixa_envios/")), foto, "as recusas não gravam nada");

    const sim = await chamarAdmin(EXCLUIR, { sessaoId: AB, simular: true });
    assert.deepEqual([sim.podeExcluir, sim.bloqueios, sim.contagens.mails, sim.mailsAbandonados], [true, [], 3, 3]);
    const r = await chamarAdmin(EXCLUIR, dados(AB));
    assert.deepEqual([r.concluida, r.contagens.mails, r.contagens.envios], [true, 3, 1]);
    assert.equal(banco.listar("mail").filter((m) => m.sessaoId === AB).length, 0, "os abandonados saem na cascata");
    assert.equal(banco.ler(`caixa_sessoes/${AB}`), undefined);
    assert.equal(/exemplo\.com/.test(JSON.stringify(banco.listar("caixa_auditoria"))), false);
  });
});

test("retenção: sessão parada em 'excluindo' além do prazo tem a PII limpa, e a exclusão retomada depois conclui", async () => {
  const X = "ses_paradaaaa";
  const N = "ses_paradabbb"; // também em exclusão, mas encerrada há pouco: fica
  const agora = Date.now();
  const inicial = {
    [`caixa_sessoes/${X}`]: sessaoDeTeste("encerrada", { demo: true, slug: "slug-parada", encerradaEm: util.ts(agora - 91 * DIA) }),
    "caixa_slugs/slug-parada": { sessaoId: X },
    [`caixa_sessoes/${N}`]: sessaoDeTeste("excluindo", {
      demo: true,
      slug: "slug-parada-b",
      encerradaEm: util.ts(agora - 10 * DIA),
      exclusao: { iniciadaEm: util.ts(agora - HORA), por: UID_ADMIN, statusAnterior: "encerrada" },
    }),
    ...filhosDaSessao(X, "x"),
    ...filhosDaSessao(N, "n"),
  };
  const antes = { lote: config.POLITICA.exclusaoSessaoLote, max: config.POLITICA.exclusaoSessaoMaxDocs };
  try {
    await comMemDb(inicial, async (banco) => {
      const daSessao = (sid, base) => [...banco._dados.keys()].filter((k) => k.startsWith(`caixa_sessoes/${sid}/${base}/`));
      const dados = { sessaoId: X, confirmacao: true, motivo: "Demonstração encerrada", confirmarSlug: "slug-parada" };
      // A exclusão para no teto e ninguém a retoma.
      config.POLITICA.exclusaoSessaoLote = 2;
      config.POLITICA.exclusaoSessaoMaxDocs = 3;
      const r1 = await chamarAdmin(EXCLUIR, dados);
      assert.deepEqual([r1.concluida, r1.haMais], [false, true]);
      config.POLITICA.exclusaoSessaoLote = antes.lote;
      config.POLITICA.exclusaoSessaoMaxDocs = antes.max;
      const s = banco.ler(`caixa_sessoes/${X}`);
      assert.equal(s.status, "excluindo");
      assert.ok(s.encerradaEm, "a marcação preserva a referência do prazo");
      assert.equal(daSessao(X, "participantes").length, 2, "parou antes dos participantes");
      assert.equal(banco.listar("mail").filter((m) => m.sessaoId === X).length, 2, "e antes dos e-mails");

      // A manutenção diária limpa a PII da parada; a de dentro do prazo fica.
      const ret = await retencao.excluirPiiVencida({ agora: new Date(agora) });
      assert.deepEqual([ret.sessoesVencidas, ret.sessoesConcluidas, ret.sessoesComFalha], [1, 1, 0]);
      assert.deepEqual([ret.mails, ret.participantes, ret.submissoesDesvinculadas], [2, 2, 2]);
      assert.equal(daSessao(X, "participantes").length, 0);
      assert.ok(banco.listar(`caixa_sessoes/${X}/submissoes`).every((x) => x.participanteId === null), "respostas sem vínculo");
      assert.equal(banco.listar("mail").filter((m) => m.sessaoId === X).length, 0);
      const limpa = banco.ler(`caixa_sessoes/${X}`);
      assert.deepEqual([limpa.status, util.ms(limpa.piiExcluidaEm)], ["excluindo", agora]);
      const sobra = JSON.stringify([...banco._dados.entries()].filter(([k, v]) => !k.startsWith("caixa_auditoria/") && (k.includes(X) || (v && v.sessaoId === X))));
      assert.equal(/exemplo\.com|Pessoa x|x1000/.test(sobra), false, "nada da PII da parada sobrevive");
      assert.equal(daSessao(N, "participantes").length, 2, "em exclusão, mas dentro do prazo");
      assert.equal(banco.ler(`caixa_sessoes/${N}`).piiExcluidaEm, undefined);

      // A exclusão retomada depois conclui normalmente e libera o slug.
      let r = await chamarAdmin(EXCLUIR, dados);
      for (let i = 0; i < 5 && !r.concluida; i++) r = await chamarAdmin(EXCLUIR, dados);
      assert.deepEqual([r.concluida, r.excluida], [true, true]);
      assert.equal(banco.ler(`caixa_sessoes/${X}`), undefined);
      assert.equal(banco.ler("caixa_slugs/slug-parada"), undefined);
      assert.equal([...banco._dados.keys()].some((k) => k.includes(X) && !k.startsWith("caixa_auditoria/")), false);
      assert.ok(banco.ler(`caixa_sessoes/${N}`));
    });
  } finally {
    config.POLITICA.exclusaoSessaoLote = antes.lote;
    config.POLITICA.exclusaoSessaoMaxDocs = antes.max;
  }
});

test("sessoes.excluir: página cheia de e-mails de fora com o mesmo sessaoId não esconde os caixa_, e a sessão só sai sem caixa_ restante", async () => {
  const S = "ses_plantada1";
  const inicial = {
    [`caixa_sessoes/${S}`]: sessaoDeTeste("encerrada", { demo: true, slug: "slug-plantada" }),
    ...filhosDaSessao(S, "p"),
  };
  // Qualquer conta logada pode criar docs em `mail`: 30 com o id da sessão e
  // ids que vêm antes de "caixa_" na ordem e 30 que vêm depois do intervalo
  // (alguns "em entrega").
  for (let i = 0; i < 30; i++) {
    const n = String(i).padStart(4, "0");
    const doc = { sessaoId: S, to: ["fora@exemplo.com"], ...(i % 2 ? { delivery: { state: "PENDING" } } : {}) };
    inicial[`mail/0fora${n}`] = doc;
    inicial[`mail/${i % 2 ? "caixab" : "zfora"}${n}`] = doc;
  }
  const antes = config.POLITICA.exclusaoSessaoLote;
  config.POLITICA.exclusaoSessaoLote = 2;
  try {
    await comMemDb(inicial, async (banco) => {
      const caixa = () => banco.listar("mail").filter((m) => m.sessaoId === S && m.id.startsWith("caixa_")).map((m) => m.id);
      const fora = () => banco.listar("mail").filter((m) => !m.id.startsWith("caixa_")).length;
      const sim = await chamarAdmin(EXCLUIR, { sessaoId: S, simular: true });
      assert.deepEqual([sim.podeExcluir, sim.contagens.mails], [true, 2], "os de fora não contam nem bloqueiam");

      // Um e-mail caixa_ da sessão aparece depois da cascata, logo antes da
      // transação final (a 2ª: a 1ª é a marcação): a sessão não pode sair.
      const original = banco.runTransaction;
      let vez = 0;
      banco.runTransaction = async (fn) => {
        if (++vez === 2) {
          banco.runTransaction = original;
          banco._dados.set(`mail/caixa_teste_${S}_tardio01`, { sessaoId: S, origem: "caixa_teste", to: ["tardio@exemplo.com"] });
        }
        return original(fn);
      };
      const dados = { sessaoId: S, confirmacao: true, motivo: "Limpeza de teste", confirmarSlug: "slug-plantada" };
      const r1 = await chamarAdmin(EXCLUIR, dados);
      assert.equal(vez, 2, "o gancho rodou na transação final");
      assert.deepEqual([r1.concluida, r1.haMais, r1.contagens.mails], [false, true, 2], "os caixa_ da página saíram");
      assert.equal(banco.ler(`caixa_sessoes/${S}`).status, "excluindo", "sobrou e-mail caixa_: a sessão fica");
      assert.deepEqual(caixa(), [`caixa_teste_${S}_tardio01`]);

      const r2 = await chamarAdmin(EXCLUIR, dados);
      assert.deepEqual([r2.concluida, r2.contagens.mails], [true, 1]);
      assert.equal(banco.ler(`caixa_sessoes/${S}`), undefined);
      assert.deepEqual(caixa(), [], "nenhum caixa_ órfão");
      assert.equal(fora(), 60, "os de fora não são tocados");
      // Os de fora nunca chegam a ser lidos (contagem, marcação, cascata e
      // conferência final consultam só o intervalo de ids caixa_*).
      assert.ok(banco.lidos("mail") < 30, `leu ${banco.lidos("mail")} docs de mail`);
    });
  } finally {
    config.POLITICA.exclusaoSessaoLote = antes;
  }
});

test("sessoes.excluir: sem o índice do intervalo de ids, volta à consulta só por sessaoId e avisa no log sem dados pessoais", async () => {
  const S = "ses_semindice";
  const logger = require("firebase-functions/logger");
  const avisos = [];
  const warnOriginal = logger.warn;
  logger.warn = (...a) => avisos.push(a);
  try {
    await comMemDb(
      {
        [`caixa_sessoes/${S}`]: sessaoDeTeste("encerrada", { demo: true, slug: "slug-semindice" }),
        ...filhosDaSessao(S, "q"),
        "mail/bbtsOutraArea1": { sessaoId: S, origem: "bbts", to: ["bbts@exemplo.com"], delivery: { state: "PENDING" } },
      },
      async (banco) => {
        banco.semIndiceDeId(true);
        const sim = await chamarAdmin(EXCLUIR, { sessaoId: S, simular: true });
        assert.deepEqual([sim.podeExcluir, sim.contagens.mails], [true, 2], "o prefixo continua conferido na memória");
        const r = await chamarAdmin(EXCLUIR, { sessaoId: S, confirmacao: true, motivo: "Limpeza de teste", confirmarSlug: "slug-semindice" });
        assert.deepEqual([r.concluida, r.contagens.mails], [true, 2]);
        assert.equal(banco.ler(`caixa_sessoes/${S}`), undefined);
        assert.deepEqual(banco.listar("mail").map((m) => m.id), ["bbtsOutraArea1"]);
      }
    );
  } finally {
    logger.warn = warnOriginal;
  }
  // Contagem, marcação, cascata e conferência final caíram na reserva.
  assert.ok(avisos.length >= 4, `${avisos.length} aviso(s)`);
  for (const [msg, extra] of avisos) {
    assert.match(msg, /índice ausente/);
    assert.equal(extra.sessaoId, S);
  }
  assert.equal(/exemplo\.com|Pessoa/.test(JSON.stringify(avisos)), false, "aviso sem dados pessoais");
});

test("sessoes.excluir (corridas): o que muda entre a leitura e a transação é barrado pela releitura no mesmo commit", async () => {
  const S = "ses_corridaaa";
  const R = "ses_corridarr"; // real: pede o aceite se tiver resposta válida
  const X = "ses_corridaxx"; // já em exclusão: só falta a transação final
  const hmac = cripto.hmacEmail("dora@exemplo.com");
  await comMemDb(
    {
      [`caixa_sessoes/${S}`]: sessaoDeTeste("encerrada", { demo: true, slug: "slug-corrida" }),
      [`caixa_sessoes/${S}/participantes/${hmac}`]: { nome: cripto.cifrar("Dora Demo"), email: cripto.cifrar("dora@exemplo.com") },
      [`caixa_sessoes/${R}`]: sessaoDeTeste("encerrada", { slug: "slug-corrida-r" }),
      [`caixa_sessoes/${R}/submissoes/sub_rinv0001`]: { escolaId: "esc_aaaa1111", valida: false, respostas: {} },
      [`caixa_sessoes/${X}`]: sessaoDeTeste("excluindo", { demo: true, slug: "slug-corrida-x", exclusao: { statusAnterior: "encerrada" } }),
      "caixa_slugs/slug-corrida-x": { sessaoId: X },
      // De fora, com o mesmo sessaoId e id antes de "caixa_" na ordem.
      "mail/0fora0001": { sessaoId: X },
    },
    async (banco) => {
      // Troca banco.runTransaction uma única vez: `alterar` roda logo antes
      // da próxima transação (a de quem leu antes e agora grava).
      let disparou = false;
      const antesDaTransacao = (alterar) => {
        disparou = false;
        const original = banco.runTransaction;
        banco.runTransaction = async (fn) => {
          banco.runTransaction = original;
          disparou = true;
          alterar();
          return original(fn);
        };
      };
      const caminho = (sid) => `caixa_sessoes/${sid}`;
      const porStatus = (sid, status) => () => banco._dados.set(caminho(sid), { ...banco._dados.get(caminho(sid)), status });
      const inicios = () => banco.listar("caixa_auditoria").filter((a) => a.detalhes && a.detalhes.fase === "inicio").length;

      // (a) A exclusão marca S enquanto a ação já tinha lido a sessão aberta
      // para uso: nada novo nasce para a cascata deixar órfão.
      const acoes = [
        ["envios.teste", { sessaoId: S, nome: "Equipe Teste", email: "equipe@exemplo.com" }],
        ["apresentacao.criar", { sessaoId: S, horas: 1 }],
        ["config.salvar", { sessaoPadrao: S }],
        ["suporte.corrigirContato", { sessaoId: S, email: "dora@exemplo.com", novoEmail: "dora.nova@exemplo.com", motivo: "e-mail digitado errado" }],
      ];
      for (const [acao, d] of acoes) {
        const foto = fotoSemAuditoria(banco, (k) => k !== caminho(S));
        antesDaTransacao(porStatus(S, "excluindo"));
        await assert.rejects(chamarAdmin(acao, d), recusa("excluindo"), acao);
        assert.ok(disparou, `${acao}: a recusa veio de dentro da transação`);
        assert.equal(fotoSemAuditoria(banco, (k) => k !== caminho(S)), foto, `${acao}: nada gravado`);
        porStatus(S, "encerrada")();
      }
      assert.ok(banco.ler(`caixa_sessoes/${S}/participantes/${hmac}`), "participante intacto");
      assert.deepEqual(banco.listar(`caixa_sessoes/${S}/participantes`).length, 1);
      assert.equal(banco.listar("mail").length, 1, "nenhum e-mail de teste");
      assert.equal(banco.listar("caixa_apresentacoes").length, 0);
      assert.equal(banco.ler("caixa_config/geral"), undefined);

      // (b) Entre a contagem e a marcação: envio em processamento, e-mail em
      // entrega e resposta válida sem o aceite. A marcação relê e recusa.
      const exec = (sid, slug) => chamarAdmin(EXCLUIR, { sessaoId: sid, confirmacao: true, motivo: "Limpeza de teste", confirmarSlug: slug });
      const corridas = [
        [S, "slug-corrida", "caixa_envios/sub_corr0001", envioBase("sub_corr0001", S, "p1", { status: "processing" }), "envios_em_curso"],
        [S, "slug-corrida", `mail/caixa_teste_${S}_corrida1`, { sessaoId: S, origem: "caixa_teste", criadoEm: util.ts(Date.now()), delivery: { state: "PENDING", startTime: util.ts(Date.now()) } }, "emails_em_curso"],
        [R, "slug-corrida-r", `caixa_sessoes/${R}/submissoes/sub_rval0001`, { escolaId: "esc_aaaa1111", valida: true, respostas: {} }, "aceite_perda"],
      ];
      for (const [sid, slug, path, doc, motivo] of corridas) {
        antesDaTransacao(() => banco._dados.set(path, doc));
        await assert.rejects(exec(sid, slug), recusa(motivo), motivo);
        assert.ok(disparou, `${motivo}: a recusa veio de dentro da transação`);
        assert.equal(banco.ler(caminho(sid)).status, "encerrada", `${motivo}: sem marcação`);
        assert.equal(banco.ler(caminho(sid)).exclusao, undefined);
        banco._dados.delete(path);
      }
      assert.equal(inicios(), 0, "nenhuma exclusão começou");
      // Controle: sem a corrida, as mesmas chamadas passam.
      assert.equal((await exec(S, "slug-corrida")).concluida, true);
      assert.equal((await exec(R, "slug-corrida-r")).concluida, true);

      // (c) Transação final: um participante, ou um e-mail caixa_ da sessão,
      // que aparece depois da cascata segura a sessão para a próxima chamada.
      for (const [path, doc] of [
        [`caixa_sessoes/${X}/participantes/${"z1".padEnd(64, "0")}`, { nome: cripto.cifrar("Pessoa Tardia"), email: cripto.cifrar("tardia@exemplo.com") }],
        [`mail/caixa_teste_${X}_tardio01`, { sessaoId: X, origem: "caixa_teste", to: ["tardia@exemplo.com"] }],
      ]) {
        antesDaTransacao(() => banco._dados.set(path, doc));
        const r = await exec(X, "slug-corrida-x");
        assert.ok(disparou);
        assert.deepEqual([r.concluida, r.haMais], [false, true], path);
        assert.equal(banco.ler(caminho(X)).status, "excluindo", path);
        assert.ok(banco.ler("caixa_slugs/slug-corrida-x"), "slug ainda reservado");
      }
      const fim = await exec(X, "slug-corrida-x");
      assert.deepEqual([fim.concluida, fim.contagens.participantes, fim.contagens.mails], [true, 0, 1]);
      assert.equal(banco.ler(caminho(X)), undefined);
      assert.equal(banco.ler("caixa_slugs/slug-corrida-x"), undefined);
      assert.deepEqual(banco.listar("mail").map((m) => m.id), ["0fora0001"], "só o de fora fica");
    }
  );
});

// ---------------------------------------------------------------------------
// Pontuação por versão (14/12/2026): a sessão conclui, agrega e exporta pela
// regra CONGELADA nela. A pont-v2 (média com pesos, cortes 1,75 / 2,75 /
// 3,75) e o q-caixa-v3 só entram em sessão nova; sessão aberta, encerrada ou
// reaberta em q-caixa-v2 e pont-v1 segue como sempre.
// ---------------------------------------------------------------------------

const VERSOES_NOVAS = Object.freeze({ ...VERSOES_ABERTA, questionario: "q-caixa-v3", pontuacao: "pont-v2", praticas: "prat-v3" });
const sessaoDaRegra = (versoes, extra = {}) => sessaoDeTeste("aberta", { versoes: JSON.parse(JSON.stringify(versoes)), ...extra });
const CAMPOS_SUBMISSAO_V1 = ["escolaId", "participanteId", "questionarioVersao", "pontuacaoVersao", "respostas", "total", "nivel", "enviadoEm", "atualizadoEm", "valida", "motivoInvalidacao"];

/**
 * Conclusão pelo caminho público com os pontos pedidos (texto de 10 dígitos,
 * Q01 a Q10), no questionário da sessão. Devolve a submissão gravada.
 */
async function concluirComPontos(banco, sessaoId, email, perfil, versaoQ) {
  const rawRequest = { headers: { "x-forwarded-for": "198.51.100.91" } };
  const r = await publico.rascunhoCriar({
    data: { sessaoId, nome: "Pessoa Teste", email, escolaId: ESC_REAL, avisoVersao: AVISO_PRIVACIDADE.versao, ciencia: true },
    rawRequest,
  });
  const caminho = `caixa_rascunhos/${cripto.hashToken(r.token)}`;
  const selecoes = {};
  conteudoQ.QUESTIONARIOS[versaoQ].perguntas.forEach((p, i) => {
    selecoes[p.codigo] = p.opcoes.find((o) => o.pontos === Number(perfil[i])).id;
  });
  banco._dados.set(caminho, { ...banco._dados.get(caminho), selecoes });
  const e = await publico.enviar({ data: { token: r.token, chave: `chave-${email}` }, rawRequest });
  assert.equal(e.concluido, true);
  const hmac = cripto.hmacEmail(email);
  return banco.listar(`caixa_sessoes/${sessaoId}/submissoes`).find((s) => s.participanteId === hmac);
}

test("conclusão: sessão pont-v1 grava como sempre; sessão pont-v2 grava total, total com pesos e nível da regra nova", async () => {
  const S1 = "ses_reguav1aaa";
  const S2 = "ses_reguav2aaa";
  await comMemDb(
    {
      [`caixa_sessoes/${S1}`]: sessaoDaRegra(VERSOES_ABERTA, { slug: "regua-v1" }),
      [`caixa_sessoes/${S2}`]: sessaoDaRegra(VERSOES_NOVAS, { slug: "regua-v2" }),
    },
    async (banco) => {
      // 3333333331: soma simples 28 (média 2,8 → N3 na pont-v1); com pesos 45 (45/17 = 2,65 → N2 na pont-v2).
      const a = await concluirComPontos(banco, S1, "um@example.com", "3333333331", "q-caixa-v2");
      const { id: _a, ...docA } = a;
      assert.deepEqual(Object.keys(docA).sort(), CAMPOS_SUBMISSAO_V1.slice().sort(), "sessão pont-v1: exatamente os campos de antes");
      assert.deepEqual([a.questionarioVersao, a.pontuacaoVersao, a.total, a.nivel], ["q-caixa-v2", "pont-v1", 28, 3]);
      assert.equal("totalPesos" in a, false);
      assert.deepEqual(a.respostas.Q10, { opcao: "fzu5t", pontos: 1 }, "alternativa de 1 ponto do q-caixa-v2");

      const b = await concluirComPontos(banco, S2, "um@example.com", "3333333331", "q-caixa-v3");
      const { id: _b, ...docB } = b;
      assert.deepEqual(Object.keys(docB).sort(), [...CAMPOS_SUBMISSAO_V1, "totalPesos"].sort());
      assert.deepEqual([b.questionarioVersao, b.pontuacaoVersao, b.total, b.totalPesos, b.nivel], ["q-caixa-v3", "pont-v2", 28, 45, 2]);
      assert.deepEqual(b.respostas.Q10, { opcao: "zp5m4", pontos: 1 }, "alternativa de 1 ponto reescrita no q-caixa-v3");

      // Fronteiras da soma com pesos na pont-v2 e perfis em que as réguas divergem.
      const casos = [
        ["2121212121", 15, 25, 2, 1],
        ["4343434343", 35, 59, 4, 3],
        ["4444344434", 38, 66, 4, 4],
        ["4441111144", 25, 47, 3, 3],
        ["1111111111", 10, 17, 1, 1],
      ];
      for (const [perfil, total, totalPesos, n1, n2] of casos) {
        const s1 = await concluirComPontos(banco, S1, `p${perfil}@example.com`, perfil, "q-caixa-v2");
        const s2 = await concluirComPontos(banco, S2, `p${perfil}@example.com`, perfil, "q-caixa-v3");
        assert.deepEqual([s1.total, s1.nivel, "totalPesos" in s1], [total, n1, false], `pont-v1 ${perfil}`);
        assert.deepEqual([s2.total, s2.totalPesos, s2.nivel], [total, totalPesos, n2], `pont-v2 ${perfil}`);
      }

      // Painel de cada sessão pela regra dela, com as mesmas seis pessoas.
      await chamarAdmin("sementes.garantir", {});
      const visao = async (sid) => {
        painel.limparCacheVisao();
        return painel.painel({ auth: { uid: UID_ADMIN }, data: { sessaoId: sid } });
      };
      const v1 = await visao(S1);
      const v2 = await visao(S2);
      // Soma simples: 28 + 15 + 35 + 38 + 25 + 10 = 151; com pesos: 45 + 25 + 59 + 66 + 47 + 17 = 259.
      assert.equal(v1.pulso.respostas, 6);
      assert.equal(v1.pulso.media, 151 / 60);
      assert.equal(v1.pulso.nivel, 3, "2,52 é nível 3 na pont-v1");
      assert.deepEqual(v1.escolas[0].distribuicao.contagens, [1, 1, 2, 2]);
      assert.deepEqual([v1.escala.pontuacao, v1.escala.comPesos, v1.escala.cortes], ["pont-v1", false, [1.5, 2.5, 3.5]]);
      assert.ok(v1.dimensoes.colunas.every((c) => c.peso === 1));
      assert.equal(v2.pulso.respostas, 6);
      assert.equal(v2.pulso.media, 259 / 102);
      assert.equal(v2.pulso.nivel, 2, "2,54 é nível 2 na pont-v2");
      assert.deepEqual(v2.escolas[0].distribuicao.contagens, [2, 1, 2, 1]);
      assert.deepEqual([v2.escala.pontuacao, v2.escala.comPesos, v2.escala.cortes, v2.escala.somaPesos], ["pont-v2", true, [1.75, 2.75, 3.75], 17]);
      assert.deepEqual(v2.dimensoes.colunas.map((c) => c.peso), [2, 2, 2, 1, 1, 2, 2, 1, 1, 3]);
      assert.deepEqual(v2.dimensoes.caixa, v1.dimensoes.caixa, "médias por dimensão iguais nas duas regras");

      // Bloco gravado: o da pont-v1 sem campo novo; o da pont-v2 com a soma dos quadrados com pesos.
      const bloco = (sid) => banco.ler(`caixa_agregados/${sid}`).porEscola[ESC_REAL];
      assert.deepEqual(Object.keys(bloco(S1)).sort(), ["n", "niveis", "niveisQ", "soma", "somaQ", "somaQuadTotais"]);
      assert.equal(bloco(S2).somaQuadTotaisPesos, 45 ** 2 + 25 ** 2 + 59 ** 2 + 66 ** 2 + 47 ** 2 + 17 ** 2);
      assert.equal(bloco(S2).soma, 151);

      // CSV: só a sessão pont-v2 ganha as linhas dos pesos e dos cortes.
      const csv1 = (await chamarAdmin("exportar.csv", { sessaoId: S1 })).conteudo;
      const csv2 = (await chamarAdmin("exportar.csv", { sessaoId: S2 })).conteudo;
      assert.ok(csv1.includes("\r\nPontuação;pont-v1\r\nPráticas;prat-v2\r\n"));
      assert.ok(!csv1.includes("Pesos na média geral") && !csv1.includes("Cortes dos níveis"));
      assert.match(csv1, /\r\nEscola A;A;Com respostas;6;2,52;3 — [^;]+;não;1;1;2;2;/);
      assert.ok(
        csv2.includes(
          '\r\nPontuação;pont-v2\r\nPesos na média geral;"Q10 peso 3; Q01, Q02, Q03, Q06 e Q07 peso 2; Q04, Q05, Q08 e Q09 peso 1 (média com pesos; soma dos pesos: 17)"\r\n' +
            'Cortes dos níveis;"nível 2 a partir de 1,75; nível 3 a partir de 2,75; nível 4 a partir de 3,75"\r\nPráticas;prat-v3\r\n'
        )
      );
      assert.match(csv2, /\r\nEscola A;A;Com respostas;6;2,54;2 — [^;]+;não;2;1;2;1;/);

      // Histórico: réguas diferentes aparecem lado a lado, sem variação.
      const c = await chamarAdmin("historico.comparar", { sessaoIds: [S1, S2], escolaId: ESC_REAL });
      assert.deepEqual([c.compativel, c.motivo], [false, "versoes_diferentes"]);
      // Cada linha do histórico e cada ponto da comparação levam a régua da própria sessão.
      const reguas = { [S1]: { pontuacao: "pont-v1", cortes: [1.5, 2.5, 3.5] }, [S2]: { pontuacao: "pont-v2", cortes: [1.75, 2.75, 3.75] } };
      const lista = await chamarAdmin("historico.listar", {});
      for (const sid of [S1, S2]) {
        assert.deepEqual(lista.find((x) => x.sessaoId === sid).escala, reguas[sid]);
        assert.deepEqual(c.lado.find((x) => x.sessaoId === sid).escala, reguas[sid]);
      }

      // Agregado da sessão pont-v2 regravado por função que não conhece a regra (publicação parcial):
      // sem a soma dos quadrados com pesos. A leitura seguinte refaz o bloco em vez de ficar sem desvio.
      const desvioAntes = v2.pulso.desvioPadrao;
      assert.ok(desvioAntes > 0);
      const caminhoAg = `caixa_agregados/${S2}`;
      const { somaQuadTotaisPesos: _q, ...blocoAntigo } = bloco(S2);
      banco._dados.set(caminhoAg, { ...banco.ler(caminhoAg), porEscola: { [ESC_REAL]: blocoAntigo } });
      assert.equal("somaQuadTotaisPesos" in bloco(S2), false);
      const refeita = await visao(S2);
      assert.equal(refeita.pulso.desvioPadrao, desvioAntes);
      assert.equal(refeita.pulso.media, 259 / 102);
      assert.equal(bloco(S2).somaQuadTotaisPesos, 45 ** 2 + 25 ** 2 + 59 ** 2 + 66 ** 2 + 47 ** 2 + 17 ** 2);
      // A sessão pont-v1 não tem o campo e não é recalculada por isso.
      const revisaoV1 = banco.ler(`caixa_agregados/${S1}`).revisao;
      await visao(S1);
      assert.equal(banco.ler(`caixa_agregados/${S1}`).revisao, revisaoV1);
    }
  );
});

test("conclusão: id de pontuação que o código não registra é recusado e nada é gravado", async () => {
  const { pontuacao: _p, ...semPontuacao } = VERSOES_ABERTA;
  for (const [rotulo, versoes] of [
    ["id desconhecido", { ...VERSOES_ABERTA, pontuacao: "pont-v9" }],
    ["sem id", semPontuacao],
    ["id que é nome de propriedade", { ...VERSOES_ABERTA, pontuacao: "constructor" }],
  ]) {
    const sid = "ses_regrafora1";
    await comMemDb({ [`caixa_sessoes/${sid}`]: sessaoDaRegra(versoes) }, async (banco) => {
      await assert.rejects(concluirComPontos(banco, sid, "pessoa@example.com", "3333333333", "q-caixa-v2"), (e) => e.code === "unavailable", rotulo);
      assert.equal(banco.listar(`caixa_sessoes/${sid}/submissoes`).length, 0, rotulo);
      assert.equal(banco.listar(`caixa_sessoes/${sid}/participantes`).length, 0, rotulo);
      assert.equal(banco.listar("caixa_envios").length, 0, rotulo);
      const rasc = banco.listar("caixa_rascunhos");
      assert.equal(rasc.length, 1, rotulo);
      assert.ok(!rasc[0].finalizado && rasc[0].selecoes, `${rotulo}: o rascunho segue vivo, com as respostas`);
    });
  }
});

test("público: a instrução e as alternativas são as da versão congelada na sessão", async () => {
  const INSTRUCAO_V2 =
    "Considere as práticas que efetivamente acontecem hoje na sua escola temática, e não apenas as que estão previstas. Escolha a alternativa que melhor representa a realidade predominante.";
  const INSTRUCAO_V3 =
    "Responda pelo que já é rotina na maior parte da sua escola temática. O que existe só em piloto ou em casos isolados conta como pontual; o que está só planejado não conta. Na dúvida entre duas alternativas, escolha a que afirma menos.";
  util.definirDb(
    fakeDb({
      "caixa_slugs/edicao-v2": { sessaoId: "ses_instrucaov2" },
      "caixa_slugs/edicao-v3": { sessaoId: "ses_instrucaov3" },
      "caixa_sessoes/ses_instrucaov2": sessaoDaRegra(VERSOES_ABERTA, { slug: "edicao-v2" }),
      "caixa_sessoes/ses_instrucaov3": sessaoDaRegra(VERSOES_NOVAS, { slug: "edicao-v3" }),
      "caixa_config/geral": { sessaoPadrao: "ses_instrucaov3", pausaEnvios: false },
    })
  );
  try {
    const pedir = async (slug) => {
      publico._cachePublico.clear();
      return publico.sessaoPublica({ data: slug ? { slug } : {}, rawRequest: { headers: { "x-forwarded-for": "203.0.113.19" } } });
    };
    const idsDe = (r) => r.questionario.perguntas.flatMap((p) => p.opcoes.map((o) => o.id));
    const textoDe = (r, id) => r.questionario.perguntas.flatMap((p) => p.opcoes).find((o) => o.id === id).texto;

    const v2 = await pedir("edicao-v2");
    assert.equal(v2.questionario.versao, "q-caixa-v2");
    assert.equal(v2.questionario.instrucao, INSTRUCAO_V2);
    for (const id of ["ppntb", "axveh", "ieq3m", "fzu5t"]) assert.ok(idsDe(v2).includes(id), id);
    for (const id of ["2ijld", "u3uan", "fslak", "zp5m4"]) assert.ok(!idsDe(v2).includes(id), id);
    assert.equal(textoDe(v2, "fzu5t"), "Acompanhamos principalmente oferta, presença, horas de treinamento, conclusão ou satisfação.");

    const v3 = await pedir("edicao-v3");
    assert.equal(v3.questionario.versao, "q-caixa-v3");
    assert.equal(v3.questionario.instrucao, INSTRUCAO_V3);
    for (const id of ["2ijld", "u3uan", "fslak", "zp5m4"]) assert.ok(idsDe(v3).includes(id), id);
    for (const id of ["ppntb", "axveh", "ieq3m", "fzu5t"]) assert.ok(!idsDe(v3).includes(id), id);
    assert.equal(textoDe(v3, "zp5m4"), "Não acompanhamos as iniciativas de forma regular, ou acompanhamos só oferta, presença, horas, conclusão ou satisfação.");
    assert.equal(idsDe(v3).length, 40);
    assert.equal(idsDe(v3).filter((id) => idsDe(v2).includes(id)).length, 36);
    assert.equal(v3.questionario.textoCadastro, v2.questionario.textoCadastro);
    assert.deepEqual(Object.keys(v3.questionario).sort(), Object.keys(v2.questionario).sort());
    // Nada de pontos, pesos, regra ou nível na resposta pública, nas duas versões.
    for (const r of [v2, v3]) {
      const json = JSON.stringify(r).toLowerCase();
      for (const proibido of ["pontos", "pontuação", "pont-v", "peso", "nível", "corte", "benchmark"]) {
        assert.equal(json.includes(proibido), false, `resposta pública contém "${proibido}"`);
      }
    }
    // A sessão padrão (sem slug) é a v3.
    assert.equal((await pedir("")).questionario.instrucao, INSTRUCAO_V3);
  } finally {
    util.definirDb(null);
    publico._cachePublico.clear();
  }
});

test("checklist: pontuação registrada passa (atual ou não); id desconhecido ou ausente não passa", async () => {
  const { pontuacao: _p, ...semPontuacao } = VERSOES_ABERTA;
  await comMemDb(
    {
      "caixa_sessoes/ses_ckpontv1aa": sessaoDaRegra(VERSOES_ABERTA),
      "caixa_sessoes/ses_ckpontv2aa": sessaoDaRegra(VERSOES_NOVAS),
      "caixa_sessoes/ses_ckpontv9aa": sessaoDaRegra({ ...VERSOES_ABERTA, pontuacao: "pont-v9" }),
      "caixa_sessoes/ses_ckpontsem1": sessaoDaRegra(semPontuacao),
      // Rascunho gravado quando a atual era a pont-v1: o checklist olha a atual.
      "caixa_sessoes/ses_ckrascunho": sessaoDeTeste("rascunho"),
    },
    async () => {
      await chamarAdmin("sementes.garantir", {});
      const item = async (sid, nome) => {
        const i = (await chamarAdmin("sessoes.checklist", { sessaoId: sid })).find((x) => x.item === nome);
        return [i.ok, i.detalhe];
      };
      assert.deepEqual(await item("ses_ckpontv1aa", "Versão da pontuação"), [true, "pont-v1"], "sessão antiga segue válida");
      assert.deepEqual(await item("ses_ckpontv1aa", "Versão do questionário"), [true, "q-caixa-v2"]);
      assert.deepEqual(await item("ses_ckpontv2aa", "Versão da pontuação"), [true, "pont-v2"]);
      assert.deepEqual(await item("ses_ckpontv2aa", "Versão do questionário"), [true, "q-caixa-v3"]);
      assert.deepEqual(await item("ses_ckpontv9aa", "Versão da pontuação"), [false, "pont-v9"]);
      assert.deepEqual(await item("ses_ckpontsem1", "Versão da pontuação"), [false, "ausente"]);
      assert.deepEqual(await item("ses_ckrascunho", "Versão da pontuação"), [true, "pont-v2"]);
      assert.deepEqual(await item("ses_ckrascunho", "Versão do questionário"), [true, "q-caixa-v3"]);
    }
  );
});

test("regra nova só por sessão nova: abrir e duplicar congelam q-caixa-v3 e pont-v2; a sessão de origem não muda", async () => {
  const ORIG = "ses_origemv1aa";
  await comMemDb(
    {
      ...BASE_ABRIR,
      // Rascunho criado antes da mudança (versões antigas gravadas na criação).
      [SES_RASC]: rascunhoParaAbrir(false),
      [`caixa_sessoes/${ORIG}`]: sessaoA15("encerrada", {}, { slug: "origem-v1", encerradaEm: util.ts(Date.now() - 60 * 1000) }),
    },
    (banco) =>
      comMarcaNoDeploy(async () => {
        await chamarAdmin("sementes.garantir", {});
        assert.deepEqual([banco.ler(SES_RASC).versoes.questionario, banco.ler(SES_RASC).versoes.pontuacao], ["q-caixa-v2", "pont-v1"]);
        // O rascunho já mostra a escala em que vai abrir.
        const previa = await painel.construirVisao(await util.lerSessao(SID_RASC), { papel: "admin" });
        assert.deepEqual([previa.versoes.questionario, previa.versoes.pontuacao, previa.escala.pontuacao], ["q-caixa-v3", "pont-v2", "pont-v2"]);

        assert.equal((await abrirRasc()).status, "aberta");
        const aberta = banco.ler(SES_RASC);
        assert.deepEqual([aberta.versoes.questionario, aberta.versoes.pontuacao, aberta.versoes.recomendacao], ["q-caixa-v3", "pont-v2", "rec-v1"]);
        const sub = await concluirComPontos(banco, SID_RASC, "nova@example.com", "4444444441", "q-caixa-v3");
        assert.deepEqual([sub.pontuacaoVersao, sub.total, sub.totalPesos, sub.nivel], ["pont-v2", 37, 59, 3]);

        const dup = await chamarAdmin("sessoes.duplicar", { sessaoId: ORIG, titulo: "Edição seguinte", data: "2027-03-15", slug: "edicao-seguinte" });
        const copia = banco.ler(`caixa_sessoes/${dup.id}`);
        assert.equal(copia.status, "rascunho");
        assert.deepEqual([copia.versoes.questionario, copia.versoes.pontuacao], ["q-caixa-v3", "pont-v2"]);
        const origem = banco.ler(`caixa_sessoes/${ORIG}`);
        assert.deepEqual([origem.versoes.questionario, origem.versoes.pontuacao, origem.status], ["q-caixa-v2", "pont-v1", "encerrada"]);
      })
  );
});

test("sessão pont-v1 aberta, encerrada e reaberta: conclui, agrega e exporta como antes da pont-v2", async () => {
  const sid = "ses_abertaaaaa";
  await comMemDb({ [`caixa_sessoes/${sid}`]: sessaoDaRegra(VERSOES_ABERTA) }, async (banco) => {
    await chamarAdmin("sementes.garantir", {});
    const visao = async () => {
      painel.limparCacheVisao();
      return painel.painel({ auth: { uid: UID_ADMIN }, data: { sessaoId: sid } });
    };
    const transicionar = (transicao, motivo) => chamarAdmin("sessoes.transicionar", { sessaoId: sid, transicao, ...(motivo ? { motivo } : {}) });
    const versoes = () => banco.ler(`caixa_sessoes/${sid}`).versoes;

    // Aberta: 3333333331 (28 → N3) e 4444444442 (38 → N4). Na pont-v2 seriam N2 e N3.
    const a = await concluirComPontos(banco, sid, "a@example.com", "3333333331", "q-caixa-v2");
    const b = await concluirComPontos(banco, sid, "b@example.com", "4444444442", "q-caixa-v2");
    assert.deepEqual([a.nivel, b.nivel, a.pontuacaoVersao, "totalPesos" in a], [3, 4, "pont-v1", false]);
    let v = await visao();
    assert.deepEqual([v.pulso.respostas, v.pulso.media, v.pulso.nivel], [2, 3.3, 3]);
    assert.deepEqual(v.escolas[0].distribuicao.contagens, [0, 0, 1, 1]);
    assert.equal(v.escala.pontuacao, "pont-v1");
    const csvAberta = (await chamarAdmin("exportar.csv", { sessaoId: sid })).conteudo;
    assert.match(csvAberta, /\r\nEscola A;A;Com respostas;2;3,3;3 — [^;]+;sim;0;0;1;1;/);

    // Encerrada: mesmos números; o histórico resume pela pont-v1.
    assert.equal((await transicionar("encerrar")).status, "encerrada");
    v = await visao();
    assert.deepEqual([v.pulso.media, v.pulso.nivel, v.escala.pontuacao], [3.3, 3, "pont-v1"]);
    const csvEncerrada = (await chamarAdmin("exportar.csv", { sessaoId: sid })).conteudo;
    assert.match(csvEncerrada, /\r\nEscola A;A;Com respostas;2;3,3;3 — [^;]+;sim;0;0;1;1;/);
    assert.ok(!csvEncerrada.includes("Pesos na média geral"));
    // Mesmas linhas de resultado (escolas e dimensões) antes e depois de encerrar.
    const resultados = (csv) => csv.split("\r\n").filter((l) => l.startsWith("Escola A;"));
    assert.ok(resultados(csvAberta).length >= 2);
    assert.deepEqual(resultados(csvEncerrada), resultados(csvAberta));
    const resumo = (await chamarAdmin("historico.listar", {})).find((x) => x.sessaoId === sid);
    assert.deepEqual([resumo.caixa.media, resumo.caixa.nivel, resumo.versoes.pontuacao], [3.3, 3, "pont-v1"]);
    assert.deepEqual(versoes(), JSON.parse(JSON.stringify(VERSOES_ABERTA)), "encerrar não mexe nas versões");

    // Reaberta: continua em q-caixa-v2 e pont-v1, e a conclusão nova entra pela regra antiga.
    assert.equal((await transicionar("reabrir", "teste de reabertura")).status, "aberta");
    assert.deepEqual(versoes(), JSON.parse(JSON.stringify(VERSOES_ABERTA)), "reabrir não troca a regra");
    const c = await concluirComPontos(banco, sid, "c@example.com", "2121212121", "q-caixa-v2");
    assert.deepEqual([c.total, c.nivel, c.pontuacaoVersao, "totalPesos" in c], [15, 2, "pont-v1", false]);
    v = await visao();
    assert.deepEqual([v.pulso.respostas, v.pulso.media, v.pulso.nivel], [3, 81 / 30, 3]);
    assert.deepEqual(v.escolas[0].distribuicao.contagens, [0, 1, 1, 1]);
    assert.deepEqual(Object.keys(banco.ler(`caixa_agregados/${sid}`).porEscola[ESC_REAL]).sort(), ["n", "niveis", "niveisQ", "soma", "somaQ", "somaQuadTotais"]);
    // Uma alternativa que só existe no q-caixa-v3 não vale nesta sessão: a conclusão é recusada.
    await assert.rejects(concluirComPontos(banco, sid, "d@example.com", "3333333331", "q-caixa-v3"), (e) => e.code === "invalid-argument");
    assert.equal(banco.listar(`caixa_sessoes/${sid}/submissoes`).length, 3);
  });
});
