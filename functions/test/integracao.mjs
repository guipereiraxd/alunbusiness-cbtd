/**
 * Teste de integração do servidor /caixa/ no Firebase Emulator Suite
 * (functions + firestore + auth), projeto demo-caixa. Roteiro do DESIGN §10.
 *
 * Preparação (uma vez; cria arquivos FORA do git com chaves de teste geradas
 * na hora):
 *   cd functions && node test/integracao.mjs --preparar
 * Execução (da pasta functions/ ou da raiz):
 *   firebase emulators:exec --project demo-caixa --only functions,firestore,auth "node test/integracao.mjs"
 *
 * As callables são chamadas por HTTP POST no emulador, como o navegador faria.
 * O worker de envios roda NESTE processo (processarFila com relógio
 * adiantado), ligado ao mesmo Firestore do emulador; a entrega SMTP é
 * simulada gravando `delivery` no doc de `mail`, como a extensão faria.
 */

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const AQUI = path.dirname(fileURLToPath(import.meta.url));
const RAIZ_FUNCOES = path.resolve(AQUI, "..");
const PROJETO = "demo-caixa";
const REGIAO = "southamerica-east1";
const ADMIN_UID_PADRAO = "admin-integracao";

// ---------------------------------------------------------------------------
// Modo --preparar: gera .secret.local e .env.local (ignorados pelo git).
// ---------------------------------------------------------------------------
if (process.argv.includes("--preparar")) {
  const segredo = path.join(RAIZ_FUNCOES, ".secret.local");
  const env = path.join(RAIZ_FUNCOES, ".env.local");
  const b64 = () => crypto.randomBytes(32).toString("base64");
  if (!fs.existsSync(segredo)) {
    fs.writeFileSync(segredo, `CAIXA_CHAVE_DADOS=${b64()}\nCAIXA_CHAVE_HMAC=${b64()}\n`, { mode: 0o600 });
    console.log("criado functions/.secret.local (chaves de teste)");
  } else console.log("functions/.secret.local já existe — mantido");
  if (!fs.existsSync(env)) {
    fs.writeFileSync(env, `CAIXA_ADMIN_UIDS=${ADMIN_UID_PADRAO}\n`, { mode: 0o600 });
    console.log("criado functions/.env.local (admin de teste do emulador)");
  } else console.log("functions/.env.local já existe — mantido");
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Ambiente
// ---------------------------------------------------------------------------
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST) {
  console.error("Rode dentro de: firebase emulators:exec --project demo-caixa --only functions,firestore,auth \"node test/integracao.mjs\"");
  process.exit(2);
}

function lerKv(arquivo) {
  const out = {};
  if (!fs.existsSync(arquivo)) return out;
  for (const l of fs.readFileSync(arquivo, "utf8").split(/\r?\n/)) {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}
const segredos = lerKv(path.join(RAIZ_FUNCOES, ".secret.local"));
if (!segredos.CAIXA_CHAVE_DADOS || !segredos.CAIXA_CHAVE_HMAC) {
  console.error("Faltam chaves em functions/.secret.local — rode: node test/integracao.mjs --preparar");
  process.exit(2);
}
Object.assign(process.env, segredos);
const envLocal = { ...lerKv(path.join(RAIZ_FUNCOES, ".env")), ...lerKv(path.join(RAIZ_FUNCOES, `.env.${PROJETO}`)), ...lerKv(path.join(RAIZ_FUNCOES, ".env.local")) };
const ADMIN_UID = (envLocal.CAIXA_ADMIN_UIDS || "").split(",")[0].trim();
if (!ADMIN_UID) {
  console.error("CAIXA_ADMIN_UIDS vazio em functions/.env.local — rode: node test/integracao.mjs --preparar");
  process.exit(2);
}
process.env.CAIXA_ADMIN_UIDS = envLocal.CAIXA_ADMIN_UIDS;
process.env.GCLOUD_PROJECT = PROJETO;

const HOST_FUNCOES = process.env.FUNCTIONS_EMULATOR_HOST || "127.0.0.1:5001";
const HOST_FS = process.env.FIRESTORE_EMULATOR_HOST;
const HOST_AUTH = process.env.FIREBASE_AUTH_EMULATOR_HOST;

const { initializeApp, getApps } = require("firebase-admin/app");
const { getFirestore, Timestamp, FieldValue } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");
if (!getApps().length) initializeApp({ projectId: PROJETO });
const fsdb = getFirestore();

// Módulos do próprio servidor, no MESMO Firestore do emulador.
const envios = require("../src/envios.js");
const cripto = require("../src/cripto.js");
const { QUESTIONARIOS, QUESTIONARIO_ATUAL } = require("../src/conteudo/questionario.js");
// Versão vigente do aviso: o cadastro recusa qualquer outra.
const AVISO_VERSAO = require("../src/conteudo/aviso.js").AVISO_PRIVACIDADE.versao;

// ---------------------------------------------------------------------------
// Utilidades do teste
// ---------------------------------------------------------------------------
let passos = 0;
const falhas = [];
async function passo(nome, fn) {
  passos++;
  const t0 = Date.now();
  try {
    await fn();
    console.log(`  ✔ ${nome} (${Date.now() - t0} ms)`);
  } catch (e) {
    falhas.push({ nome, e });
    console.log(`  ✖ ${nome}\n      ${String(e && e.stack ? e.stack : e).split("\n").slice(0, 6).join("\n      ")}`);
  }
}
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

async function chamar(nome, data, token) {
  const r = await fetch(`http://${HOST_FUNCOES}/${PROJETO}/${REGIAO}/${nome}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ data: data ?? {} }),
  });
  const corpo = await r.json().catch(() => ({}));
  if (corpo.error) return { ok: false, http: r.status, status: corpo.error.status, message: corpo.error.message, details: corpo.error.details };
  return { ok: true, http: r.status, result: corpo.result };
}
async function ok(nome, data, token) {
  const r = await chamar(nome, data, token);
  if (!r.ok) throw new Error(`${nome}(${JSON.stringify(data).slice(0, 120)}) falhou: ${r.status} ${r.message} ${JSON.stringify(r.details || "")}`);
  return r.result;
}
async function falha(nome, data, token, status) {
  const r = await chamar(nome, data, token);
  assert.equal(r.ok, false, `${nome} deveria falhar com ${status}`);
  assert.equal(r.status, status, `${nome}: esperado ${status}, veio ${r.status} (${r.message})`);
  return r;
}
const adm = (acao, dados, token) => ok("caixaAdmin", { acao, dados }, token);

async function limparEmuladores() {
  await fetch(`http://${HOST_FS}/emulator/v1/projects/${PROJETO}/databases/(default)/documents`, { method: "DELETE" });
  await fetch(`http://${HOST_AUTH}/emulator/v1/projects/${PROJETO}/accounts`, { method: "DELETE" });
}

async function criarUsuario(uid, email) {
  await getAuth().createUser({ uid, email, password: "senha-de-teste-123" });
  const r = await fetch(`http://${HOST_AUTH}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "senha-de-teste-123", returnSecureToken: true }),
  });
  const j = await r.json();
  if (!j.idToken) throw new Error(`login falhou para ${uid}: ${JSON.stringify(j)}`);
  return j.idToken;
}

// Seleções com pontuação conhecida: pontos[i] para Q01..Q10. O questionário
// é o atual, a não ser no passo da sessão em q-caixa-v2 (a regra anterior).
const Q = QUESTIONARIOS[QUESTIONARIO_ATUAL];
function selecoesPorPontos(pontos, questionario = Q) {
  const out = {};
  questionario.perguntas.forEach((p, i) => {
    out[p.codigo] = p.opcoes.find((o) => o.pontos === pontos[i]).id;
  });
  return out;
}
const unico = () => crypto.randomBytes(4).toString("hex");

/** Jornada completa de um participante; devolve { token, ref }. */
async function participar(sessaoId, escolaId, { nome, email, pontos, enviarAgora = true, questionario = Q }) {
  const r = await ok("caixaRascunhoCriar", { sessaoId, nome, email, escolaId, avisoVersao: AVISO_VERSAO, ciencia: true });
  const sel = selecoesPorPontos(pontos, questionario);
  const codigos = Object.keys(sel);
  // Salva em duas partes para exercitar a mescla e o controle de versão.
  const s1 = await ok("caixaRascunhoSalvar", { token: r.token, versao: r.versao, selecoes: Object.fromEntries(codigos.slice(0, 5).map((c) => [c, sel[c]])) });
  const s2 = await ok("caixaRascunhoSalvar", { token: r.token, versao: s1.versao, selecoes: Object.fromEntries(codigos.slice(5).map((c) => [c, sel[c]])) });
  if (!enviarAgora) return { token: r.token, versao: s2.versao };
  const e = await ok("caixaEnviar", { token: r.token, chave: `chave-${unico()}` });
  return { token: r.token, ref: e.ref };
}

const PALAVRAS_PROIBIDAS_PUBLICO = ["certificado", "certificate", "envio agendado", "pontos", "pontuação", "nível", "benchmark", "agradecimento especial"];

// ---------------------------------------------------------------------------
// Roteiro
// ---------------------------------------------------------------------------
const AGORA = Date.now();
const MIN = 60 * 1000;
const T = {}; // estado compartilhado entre passos

console.log(`Integração /caixa/ — functions ${HOST_FUNCOES}, firestore ${HOST_FS}, auth ${HOST_AUTH}`);
await limparEmuladores();

await passo("usuários no Auth emulador (admin pelo parâmetro, palestrante, sem papel)", async () => {
  T.admin = await criarUsuario(ADMIN_UID, "admin@teste.local");
  T.palestrante = await criarUsuario("uid-palestrante", "palestrante@teste.local");
  T.curioso = await criarUsuario("uid-curioso", "curioso@teste.local");
  const eu = await adm("eu", {}, T.admin);
  assert.equal(eu.papel, "admin");
  const eu2 = await adm("eu", {}, T.curioso);
  assert.equal(eu2.papel, null);
  assert.equal(eu2.uid, "uid-curioso");
});

await passo("acesso: sem login e sem papel são barrados (A23)", async () => {
  await falha("caixaAdmin", { acao: "sessoes.listar", dados: {} }, null, "UNAUTHENTICATED");
  await falha("caixaAdmin", { acao: "sessoes.listar", dados: {} }, T.curioso, "PERMISSION_DENIED");
  await falha("caixaAdmin", { acao: "acao.que.nao.existe", dados: {} }, T.admin, "INVALID_ARGUMENT");
});

await passo("sementes: benchmarks v1 e v2 (pesquisas de 2026), os dois modelos de ROI e a lista oficial de escolas (14 + Outras)", async () => {
  const r = await adm("sementes.garantir", {}, T.admin);
  assert.deepEqual([...r.benchmarks].sort(), ["br-alun-2026-v2", "br-educorp-v1", "eua-bersin-2026-v2", "eua-bersin-v1"]);
  assert.deepEqual([...r.roi].sort(), ["roi-calculadora-v1", "roi-v1"]);
  assert.deepEqual(r.benchmarksAtualizados, []);
  assert.equal(r.escolas, 15);
  const oficiais = await adm("escolas.listar", {}, T.admin);
  assert.deepEqual(
    oficiais.map((e) => e.nome),
    ["CORED", "DIAUD", "DIJUR", "VIART", "VICOR", "VIFIC", "VIGOV", "VIHAB", "VISOL", "VIMAR", "VINAT", "VIPES", "VISUC", "VIVAR", "Outras"]
  );
  assert.ok(oficiais.every((e) => e.ativo === true && e.ficticia === false));
  assert.equal(oficiais.find((e) => e.nome === "Outras").id, "esc_outras");
  const r2 = await adm("sementes.garantir", {}, T.admin);
  assert.equal(r2.escolas, 0, "idempotente");
  assert.deepEqual(r2.roi, []);
  assert.deepEqual(r2.benchmarksAtualizados, []);
  const bms = await adm("benchmarks.listar", {}, T.admin);
  for (const id of ["br-educorp-v1", "br-alun-2026-v2"]) {
    const b = bms.find((x) => x.id === id);
    assert.deepEqual(b.percentuais, [46, 32, 14, 8]);
    assert.equal(b.rotulo, "Brasil — pesquisa Alun Business, 2026");
  }
  for (const id of ["eua-bersin-v1", "eua-bersin-2026-v2"]) {
    const b = bms.find((x) => x.id === id);
    assert.deepEqual(b.percentuais, [15, 38, 35, 12]);
    assert.equal(b.rotulo, "EUA — The Josh Bersin Company, 2026");
  }
  for (const b of bms) {
    assert.equal(b.modeloOrigem, "Modelo atual (níveis de 2026)");
    assert.equal(b.verificacao, "verificado");
  }
  const modelos = await adm("roi.listar", {}, T.admin);
  assert.equal(modelos.find((m) => m.id === "roi-calculadora-v1").status, "validado", "só aparece depois de publicado");
  assert.equal(modelos.filter((m) => m.status === "publicado").length, 0);
  // Versão nova de benchmark com modelo de origem (em rascunho: não entra em sessão).
  const nb = await adm("benchmarks.criarVersao", { grupo: "br", rotulo: "Brasil — versão de teste", percentuais: [40, 30, 20, 10], modeloOrigem: "  Nomenclatura   2026 ", publicacao: "rascunho" }, T.admin);
  assert.equal(nb.modeloOrigem, "Nomenclatura 2026");
  const lista = await adm("benchmarks.listar", {}, T.admin);
  assert.equal(lista.find((b) => b.id === nb.id).modeloOrigem, "Nomenclatura 2026");
});

await passo("escolas: importação CSV com prévia (novas/duplicadas/inválidas) e confirmação", async () => {
  const csv = "nome;apelido\nEscola de Negócios Alfa;Alfa\nEscola de Tecnologia Beta\nEscola de Gestão Gama\nEscola de Varejo Delta\nEscola de Crédito Épsilon\nEscola de Habitação Zeta\nescola de negocios alfa\ncored\nX\n";
  const p = await adm("escolas.importarPrevia", { csv }, T.admin);
  assert.equal(p.novas.length, 6);
  assert.equal(p.duplicadas.length, 2, "repetida no arquivo + 'CORED' já existente");
  assert.equal(p.invalidas.length, 1);
  const c = await adm("escolas.importarConfirmar", { csv }, T.admin);
  assert.equal(c.criadas.length, 6);
  T.escolasReais = c.criadas; // [{id, nome}]
  const lista = await adm("escolas.listar", {}, T.admin);
  assert.equal(lista.length, 21);
  // As importadas entram depois das oficiais e antes de "Outras".
  assert.deepEqual(lista.slice(14).map((e) => e.nome), ["Escola de Negócios Alfa", "Escola de Tecnologia Beta", "Escola de Gestão Gama", "Escola de Varejo Delta", "Escola de Crédito Épsilon", "Escola de Habitação Zeta", "Outras"]);
  assert.deepEqual(lista.slice(14, 20).map((e) => e.ordem), [15, 16, 17, 18, 19, 20]);
});

await passo("sessão real: criar, checklist barra abertura sem marca/teste", async () => {
  const s = await adm("sessoes.criar", { titulo: "Integração — sessão real", slug: "integracao-real", data: "2026-12-08", demo: false, palestrante: "Guilherme" }, T.admin);
  T.sid = s.id;
  assert.match(s.id, /^ses_/);
  assert.equal(s.status, "rascunho");
  assert.equal(s.escolas.length, 21, "sessão real nasce com a lista oficial e as importadas");
  assert.ok(s.escolas.some((e) => e.id === "esc_outras"), "com a opção Outras");
  // Padrão de 1 min desde 10/12/2026 (antes, 30).
  assert.equal(s.certificado.atrasoMinutos, 1);
  // Sem número mínimo por escola (09/12/2026): a sessão nasce sem k.
  assert.equal("k" in s.privacidade, false);
  assert.equal(s.privacidade.modo, "anonimo");
  // Selo "amostra limitada" é regra fixa (09/12/2026): nada de limite gravado.
  assert.deepEqual(s.privacidade, { modo: "anonimo", nominalPermitido: false });
  // O admin.js antigo em cache ainda manda k e o limite do selo: o Salvar
  // passa e não grava nenhum dos dois.
  const salvo = await adm("sessoes.salvar", { sessaoId: T.sid, privacidade: { k: 6, amostraLimitadaAbaixoDe: 8, nominalPermitido: false } }, T.admin);
  assert.deepEqual(salvo.privacidade, { modo: "anonimo", nominalPermitido: false });
  assert.deepEqual((await fsdb.collection("caixa_sessoes").doc(T.sid).get()).get("privacidade"), { modo: "anonimo", nominalPermitido: false });
  const ck = await adm("sessoes.checklist", { sessaoId: T.sid }, T.admin);
  assert.ok(Array.isArray(ck));
  for (const i of ck) assert.doesNotMatch(i.item, /Proteção de grupos|\bk\b/, i.item);
  const cert = ck.find((i) => /Certificado/.test(i.item));
  assert.equal(cert.ok, false);
  const r = await chamar("caixaAdmin", { acao: "sessoes.transicionar", dados: { sessaoId: T.sid, transicao: "abrir" } }, T.admin);
  assert.equal(r.status, "FAILED_PRECONDITION");
  assert.equal(r.details.motivo, "checklist");
  await falha("caixaAdmin", { acao: "sessoes.criar", dados: { titulo: "Outra", slug: "integracao-real", data: "2026-12-08" } }, T.admin, "ALREADY_EXISTS");
});

await passo("envio de teste: gera PDF, grava mail/caixa_teste_* e marca testeEnviadoEm", async () => {
  // Como o formulário desde 10/12/2026: sem signatário (a assinatura vem na
  // arte) e com o atraso, que só o rascunho muda. Esta sessão fica com 30
  // min: os passos do worker abaixo contam com o envio dela vencendo depois
  // dos de outras sessões (que nascem com o padrão de 1 min).
  await adm("sessoes.salvar", { sessaoId: T.sid, certificado: { marcaAprovada: true, atrasoMinutos: 30 } }, T.admin);
  assert.equal((await adm("sessoes.obter", { sessaoId: T.sid }, T.admin)).certificado.atrasoMinutos, 30);
  const r = await adm("envios.teste", { sessaoId: T.sid, nome: "Pessoa de Teste Com Nome Bem Comprido Para Quebrar", email: "teste-integracao@example.com" }, T.admin);
  assert.match(r.mailDocId, /^caixa_teste_/);
  const m = (await fsdb.collection("mail").doc(r.mailDocId).get()).data();
  assert.deepEqual(m.to, ["teste-integracao@example.com"]);
  const anexo = m.message.attachments[0];
  assert.equal(anexo.contentType, "application/pdf");
  const pdf = Buffer.from(anexo.content, "base64");
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.ok(pdf.length < 400 * 1024, `PDF com ${pdf.length} bytes`);
  assert.match(anexo.filename, /^Certificado_CAIXA_CX-[A-Z0-9]{4}-[A-Z0-9]{4}\.pdf$/);
  assert.equal(m.message.subject, "Um agradecimento especial pela sua participação!");
  const st = await adm("envios.statusMail", { mailDocId: r.mailDocId }, T.admin);
  assert.equal(st.existe, true);
  assert.equal(st.state, null, "a extensão não roda no emulador");
  // A aba Envios do admin parte de sessoes.listar para mostrar "Último teste".
  const lista = await adm("sessoes.listar", {}, T.admin);
  const resumo = lista.find((s) => s.id === T.sid);
  assert.ok(resumo && resumo.certificado && resumo.certificado.testeEnviadoEm, "sessoes.listar sem certificado.testeEnviadoEm");
});

await passo("abrir: checklist ok, códigos sorteados, versões congeladas, sessão padrão", async () => {
  const ck = await adm("sessoes.checklist", { sessaoId: T.sid }, T.admin);
  assert.ok(ck.every((i) => i.ok), JSON.stringify(ck.filter((i) => !i.ok)));
  const r = await adm("sessoes.transicionar", { sessaoId: T.sid, transicao: "abrir" }, T.admin);
  assert.equal(r.status, "aberta");
  const s = r.sessao;
  assert.deepEqual(s.escolas.map((e) => e.codigo).sort(), "ABCDEFGHIJKLMNOPQRSTU".split(""));
  assert.equal(s.versoes.questionario, "q-caixa-v3");
  assert.equal(s.versoes.praticas, "prat-v3");
  assert.equal(s.versoes.pontuacao, "pont-v2");
  assert.deepEqual(s.versoes.benchmarks, { br: "br-alun-2026-v2", eua: "eua-bersin-2026-v2" }, "a maior versão publicada; a v3 em rascunho não entra");
  assert.equal(s.versoes.roi, "roi-v1", "sem modelo publicado, congela o qualitativo");
  T.escolas = s.escolas; // com rótulo e código
  await adm("config.salvar", { sessaoPadrao: T.sid }, T.admin);
  // Depois de aberta: escolas e privacidade congeladas. O ck.every acima é a
  // prova ponta a ponta de que sessão sem k abre.
  await falha("caixaAdmin", { acao: "sessoes.salvar", dados: { sessaoId: T.sid, escolas: [] } }, T.admin, "FAILED_PRECONDITION");
  await falha("caixaAdmin", { acao: "sessoes.salvar", dados: { sessaoId: T.sid, privacidade: { nominalPermitido: true } } }, T.admin, "FAILED_PRECONDITION");
});

await passo("público: landing da sessão padrão e por slug, sem pontos nem pós-envio (A01, A18)", async () => {
  const a = await ok("caixaSessaoPublica", {});
  const b = await ok("caixaSessaoPublica", { slug: "integracao-real" });
  for (const r of [a, b]) {
    assert.equal(r.disponivel, true);
    assert.equal(r.sessao.id, T.sid);
    assert.equal(r.escolas.length, 21);
    assert.deepEqual(
      r.escolas.map((e) => e.rotulo),
      ["CORED", "DIAUD", "DIJUR", "Escola de Crédito Épsilon", "Escola de Gestão Gama", "Escola de Habitação Zeta", "Escola de Negócios Alfa", "Escola de Tecnologia Beta", "Escola de Varejo Delta",
        "VIART", "VICOR", "VIFIC", "VIGOV", "VIHAB", "VIMAR", "VINAT", "VIPES", "VISOL", "VISUC", "VIVAR", "Outras"],
      "ordem alfabética, Outras por último"
    );
    assert.deepEqual(r.escolas[r.escolas.length - 1], { id: "esc_outras", rotulo: "Outras" });
    assert.equal(r.questionario.versao, "q-caixa-v3");
    assert.equal(r.questionario.instrucao, Q.instrucao, "instrução da versão congelada na sessão");
    assert.match(r.questionario.instrucao, /^Responda pelo que já é rotina/);
    assert.equal(r.questionario.perguntas.length, 10);
    for (const p of r.questionario.perguntas) for (const o of p.opcoes) assert.deepEqual(Object.keys(o).sort(), ["id", "texto"]);
    const json = JSON.stringify(r).toLowerCase();
    for (const w of PALAVRAS_PROIBIDAS_PUBLICO) assert.equal(json.includes(w), false, `contém "${w}"`);
  }
  const x = await ok("caixaSessaoPublica", { slug: "nao-existe-essa" });
  assert.deepEqual(x, { disponivel: false, motivo: "indisponivel" });
});

await passo("cadastro: validações (A03) e rascunho com ordem embaralhada (A04)", async () => {
  const esc = T.escolas[0].id;
  const base = { sessaoId: T.sid, nome: "Ana", email: "ana@x.com", escolaId: esc, avisoVersao: AVISO_VERSAO, ciencia: true };
  let r = await falha("caixaRascunhoCriar", { ...base, email: "ana@x" }, null, "INVALID_ARGUMENT");
  assert.equal(r.details.campo, "email");
  r = await falha("caixaRascunhoCriar", { ...base, escolaId: "esc_inexistente" }, null, "INVALID_ARGUMENT");
  assert.equal(r.details.campo, "escola");
  r = await falha("caixaRascunhoCriar", { ...base, nome: "A" }, null, "INVALID_ARGUMENT");
  assert.equal(r.details.campo, "nome");
  r = await falha("caixaRascunhoCriar", { ...base, ciencia: false }, null, "INVALID_ARGUMENT");
  assert.equal(r.details.campo, "ciencia");
  // Página carregada antes da troca do aviso: precisa recarregar.
  r = await falha("caixaRascunhoCriar", { ...base, avisoVersao: "aviso-v3" }, null, "INVALID_ARGUMENT");
  assert.equal(r.details.campo, "aviso");
  const c = await ok("caixaRascunhoCriar", { ...base, nome: "João Ção da Silva-Ñúñez", email: "Joao.Externo+evento@Gmail.com" });
  assert.equal(c.token.length, 43);
  assert.equal(c.versao, 1);
  assert.deepEqual(c.selecoes, {});
  assert.equal(Object.keys(c.ordem).length, 10);
  for (const ids of Object.values(c.ordem)) assert.equal(ids.length, 4);
  const json = JSON.stringify(c).toLowerCase();
  for (const w of PALAVRAS_PROIBIDAS_PUBLICO) assert.equal(json.includes(w), false);
  T.rascunhoJoao = c;
  // No banco: só o hash do token; contato cifrado.
  const doc = await fsdb.collection("caixa_rascunhos").doc(cripto.hashToken(c.token)).get();
  assert.ok(doc.exists);
  assert.ok(!JSON.stringify(doc.data()).includes("Gmail"), "contato cifrado em repouso");
  assert.ok(!(await fsdb.collection("caixa_rascunhos").doc(c.token).get()).exists);
});

await passo("rascunho: salvar, conflito de versão (aborted) e recuperação (A05)", async () => {
  const c = T.rascunhoJoao;
  const sel = selecoesPorPontos([2, 2, 3, 2, 3, 2, 1, 3, 2, 2]);
  const s1 = await ok("caixaRascunhoSalvar", { token: c.token, versao: 1, selecoes: { Q01: sel.Q01 } });
  assert.equal(s1.versao, 2);
  const conflito = await falha("caixaRascunhoSalvar", { token: c.token, versao: 1, selecoes: { Q02: sel.Q02 } }, null, "ABORTED");
  assert.equal(conflito.details.versao, 2);
  assert.deepEqual(conflito.details.selecoes, { Q01: sel.Q01 });
  await falha("caixaRascunhoSalvar", { token: c.token, versao: 2, selecoes: { Q01: sel.Q02 } }, null, "INVALID_ARGUMENT");
  const s2 = await ok("caixaRascunhoSalvar", { token: c.token, versao: 2, selecoes: sel });
  const o = await ok("caixaRascunhoObter", { token: c.token });
  assert.equal(o.versao, s2.versao);
  assert.deepEqual(o.selecoes, sel);
  assert.deepEqual(o.ordem, c.ordem, "ordem persistida");
  assert.equal(o.contato.nome, "João Ção da Silva-Ñúñez");
  assert.equal(o.slug, "integracao-real");
  assert.equal(o.finalizado, false);
  // Corrigir dados cadastrais antes do envio.
  const s3 = await ok("caixaRascunhoSalvar", { token: c.token, versao: o.versao, contato: { nome: "João Ção da Silva-Ñúñez", email: "Joao.Externo+evento@Gmail.com", escolaId: T.escolas[0].id } });
  T.versaoJoao = s3.versao;
  await falha("caixaRascunhoObter", { token: cripto.novoToken() }, null, "NOT_FOUND");
  await falha("caixaRascunhoObter", { token: "curto" }, null, "NOT_FOUND");
});

await passo("envio: incompleto não grava; completo é atômico; A19 venceEm = envio + 30 min", async () => {
  const inc = await participar(T.sid, T.escolas[1].id, { nome: "Incompleta", email: "inc@x.com", pontos: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1], enviarAgora: false });
  // Remove uma resposta → incompleto.
  await ok("caixaRascunhoSalvar", { token: inc.token, versao: inc.versao, selecoes: { Q10: null } });
  const r = await falha("caixaEnviar", { token: inc.token, chave: "k1" }, null, "INVALID_ARGUMENT");
  assert.equal(r.details.campo, "respostas");
  const subs0 = await fsdb.collection("caixa_sessoes").doc(T.sid).collection("submissoes").get();
  assert.equal(subs0.size, 0, "nada gravado");

  const e = await ok("caixaEnviar", { token: T.rascunhoJoao.token, chave: "chave-joao" });
  assert.equal(e.concluido, true);
  assert.match(e.ref, /^[a-z2-9]{8}$/);
  assert.deepEqual(Object.keys(e).sort(), ["concluido", "ref"], "sem nota, nível ou job");
  T.refJoao = e.ref;
  const subs = await fsdb.collection("caixa_sessoes").doc(T.sid).collection("submissoes").get();
  assert.equal(subs.size, 1);
  const sub = subs.docs[0].data();
  assert.equal(sub.total, 22);
  // pont-v2: Q10 peso 3; Q01, Q02, Q03, Q06 e Q07 peso 2; demais peso 1.
  assert.equal(sub.totalPesos, 36, "soma com pesos de 2,2,3,2,3,2,1,3,2,2");
  assert.equal(sub.pontuacaoVersao, "pont-v2");
  assert.equal(sub.nivel, 2, "36 ÷ 17 = 2,12 → N2 (de 1,75 a 2,74)");
  assert.equal(sub.valida, true);
  const hmac = cripto.hmacEmail("joao.externo+evento@gmail.com");
  assert.equal(sub.participanteId, hmac);
  const part = (await fsdb.collection("caixa_sessoes").doc(T.sid).collection("participantes").doc(hmac).get()).data();
  assert.ok(part.nome.startsWith("v1.") && part.email.startsWith("v1."), "PII cifrada");
  assert.equal(cripto.decifrar(part.email), "Joao.Externo+evento@Gmail.com");
  const job = (await fsdb.collection("caixa_envios").doc(subs.docs[0].id).get()).data();
  assert.equal(job.status, "scheduled");
  assert.equal(job.venceEm.toMillis() - sub.enviadoEm.toMillis(), 30 * MIN);
  assert.equal(job.filaVence.toMillis(), job.venceEm.toMillis());
  assert.match(job.codigo, /^CX-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  const rasc = (await fsdb.collection("caixa_rascunhos").doc(cripto.hashToken(T.rascunhoJoao.token)).get()).data();
  assert.equal(rasc.finalizado, true);
  assert.equal("contato" in rasc, false, "contato apagado do rascunho");
  assert.equal("selecoes" in rasc, false);
  T.subJoao = subs.docs[0].id;
});

await passo("idempotência: repetir o envio devolve a referência original sem nova contagem (A08)", async () => {
  const e = await ok("caixaEnviar", { token: T.rascunhoJoao.token, chave: "chave-joao" });
  assert.equal(e.ref, T.refJoao);
  const e2 = await ok("caixaEnviar", { token: T.rascunhoJoao.token, chave: "outra-chave" });
  assert.equal(e2.ref, T.refJoao);
  const subs = await fsdb.collection("caixa_sessoes").doc(T.sid).collection("submissoes").get();
  assert.equal(subs.size, 1);
  const jobs = await fsdb.collection("caixa_envios").where("sessaoId", "==", T.sid).get();
  assert.equal(jobs.size, 1);
  await falha("caixaRascunhoSalvar", { token: T.rascunhoJoao.token, versao: T.versaoJoao + 1, selecoes: {} }, null, "FAILED_PRECONDITION");
});

await passo("duplicidade concorrente: mesmo e-mail em dois rascunhos → 1 submissão e 1 job (A07)", async () => {
  const esc = T.escolas[0].id;
  const pts = [3, 3, 3, 3, 3, 3, 3, 3, 3, 3];
  const a = await participar(T.sid, esc, { nome: "Dupla Um", email: "dupla@x.com", pontos: pts, enviarAgora: false });
  const b = await participar(T.sid, esc, { nome: "Dupla Dois", email: "  DUPLA@X.COM ", pontos: pts, enviarAgora: false });
  const [ra, rb] = await Promise.all([chamar("caixaEnviar", { token: a.token, chave: "a" }), chamar("caixaEnviar", { token: b.token, chave: "b" })]);
  const oks = [ra, rb].filter((r) => r.ok);
  const erros = [ra, rb].filter((r) => !r.ok);
  assert.equal(oks.length, 1, JSON.stringify([ra, rb]));
  assert.equal(erros[0].status, "ALREADY_EXISTS");
  assert.equal(erros[0].message, "Não foi possível concluir este envio. Procure o facilitador.");
  const hmac = cripto.hmacEmail("dupla@x.com");
  const subs = await fsdb.collection("caixa_sessoes").doc(T.sid).collection("submissoes").where("participanteId", "==", hmac).get();
  assert.equal(subs.size, 1);
  const jobs = await fsdb.collection("caixa_envios").where("participanteId", "==", hmac).get();
  assert.equal(jobs.size, 1);
  T.subDupla = subs.docs[0].id;
});

await passo("carga do roteiro: escola A com 6, escola B com 4, escola C com 1", async () => {
  // T.escolas[0] já tem João (22 pts) e Dupla (30 pts) → mais 4 = 6.
  const [e0, e1, e2] = T.escolas;
  const lotes = [
    ...[[2, 2, 2, 2, 2, 2, 2, 2, 2, 2], [1, 2, 1, 2, 1, 2, 1, 2, 1, 2], [4, 4, 4, 4, 4, 4, 4, 4, 4, 4], [2, 3, 2, 3, 2, 3, 2, 3, 2, 3]].map((p, i) => [e0.id, `Pessoa A${i}`, `a${i}@x.com`, p]),
    ...[[1, 1, 1, 1, 1, 1, 1, 1, 1, 1], [1, 1, 1, 1, 1, 1, 1, 1, 1, 2], [1, 1, 2, 1, 1, 1, 1, 1, 1, 1], [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]].map((p, i) => [e1.id, `Pessoa B${i}`, `b${i}@x.com`, p]),
    [e2.id, "Pessoa C0", "c0@x.com", [3, 3, 3, 3, 3, 3, 3, 3, 3, 3]],
  ];
  await Promise.all(lotes.map(([esc, nome, email, pontos]) => participar(T.sid, esc, { nome, email, pontos })));
  const subs = await fsdb.collection("caixa_sessoes").doc(T.sid).collection("submissoes").get();
  assert.equal(subs.size, 11);
  T.subsA = subs.docs.filter((d) => d.get("escolaId") === e0.id).map((d) => d.id);
  assert.equal(T.subsA.length, 6);
  T.subC = subs.docs.find((d) => d.get("escolaId") === e2.id).id;
});

function semNomesReais(json) {
  // Todas as escolas da sessão real, inclusive as oficiais que recebem as
  // respostas do roteiro. "Outras" só pelo id: o texto aparece em avisos.
  const nomes = [...T.escolasReais.map((e) => e.nome), ...(T.escolas || []).filter((e) => e.id !== "esc_outras").map((e) => e.rotulo)];
  const ids = [...T.escolasReais, ...(T.escolas || [])].map((e) => e.id);
  assert.ok(ids.includes("esc_cored") && ids.includes("esc_outras"), "a guarda cobre as oficiais");
  for (const n of new Set(nomes)) assert.equal(json.includes(n), false, `nome real "${n}" exposto`);
  for (const id of new Set(ids)) assert.equal(json.includes(id), false, `escolaId real ${id} exposto`);
  for (const w of ["@x.com", "Pessoa A", "João", "Dupla"]) assert.equal(json.includes(w), false, `PII "${w}" exposta`);
}

// Escola da visão anônima pelo código sorteado na abertura.
const escolaDoCodigo = (v, i) => v.escolas.find((e) => e.chave === T.escolas[i].codigo);
const perto = (x, y, msg) => assert.ok(Math.abs(x - y) < 1e-9, `${msg}: ${x} ≠ ${y}`);

await passo("painel (admin): toda escola com respostas aparece, total Caixa com todas, modo anônimo sem nomes nem ids (A14)", async () => {
  const v = await ok("caixaPainel", { sessaoId: T.sid }, T.admin);
  const json = JSON.stringify(v);
  semNomesReais(json);
  assert.equal(v.sessao.modo, "anonimo");
  assert.equal("k" in v.sessao, false);
  assert.equal(v.escolas.length, 21);
  const porStatus = (s) => v.escolas.filter((e) => e.status === s);
  assert.equal(porStatus("elegivel").length, 3, "A com 6, B com 4 e C com 1");
  assert.equal(porStatus("aguardando").length, 0);
  assert.equal(porStatus("sem_respostas").length, 18);
  const [a, b, c] = [0, 1, 2].map((i) => escolaDoCodigo(v, i));
  assert.equal(a.n, 6);
  // Médias com pesos (pont-v2, soma dos pesos 17). Escola A: somas com
  // pesos 36 + 51 + 34 + 26 + 68 + 43 = 258, de 6 pessoas → 258/102.
  perto(a.media, 258 / 102, "média de A");
  assert.equal(b.n, 4);
  // Escola B: 17 + 20 + 19 + 17 = 73, de 4 pessoas → 73/68.
  perto(b.media, 73 / 68, "média de B");
  assert.equal(c.n, 1);
  assert.equal(c.media, 3);
  // Selo fixo: só 1 ou 2 respostas. B, com 4, levava o selo no padrão antigo (10).
  assert.equal(v.sessao.amostraLimitadaAbaixoDe, 3);
  assert.equal(c.amostraLimitada, true);
  assert.equal(b.amostraLimitada, false);
  assert.equal(a.amostraLimitada, false);
  assert.ok(c.dimensoes && c.distribuicao, "escola de uma pessoa aparece inteira");
  // A Caixa soma as três (6 + 4 + 1), sem supressão complementar.
  assert.equal(v.pulso.respostas, 11);
  assert.equal(v.pulso.rotuloRespostas, "respostas válidas");
  assert.deepEqual(v.pulso.cobertura, { n: 11, escolas: 3 });
  perto(v.pulso.media, 382 / 187, "média da Caixa");
  assert.equal(v.escala.pontuacao, "pont-v2");
  assert.deepEqual(v.escala.cortes, [1.75, 2.75, 3.75]);
  assert.deepEqual(v.dimensoes.colunas.map((c) => c.peso), [2, 2, 2, 1, 1, 2, 2, 1, 1, 3]);
  assert.equal(typeof v.pulso.emAndamento, "number", "admin vê em andamento");
  assert.ok(v.pulso.emAndamento >= 1, "o rascunho incompleto conta");
  assert.deepEqual(Object.keys(v.benchmark.porEscola).sort(), [a.chave, b.chave, c.chave].sort());
  assert.ok(!(T.escolas[1].id in v.benchmark.porEscola), "id real não é chave");
  for (const k of Object.keys(v.benchmark.porEscola || {})) assert.match(k, /^[A-Z]{1,2}$/);
});

await passo("painel: palestrante só com papel e escopo; sem 'em andamento'", async () => {
  await falha("caixaPainel", { sessaoId: T.sid }, T.palestrante, "PERMISSION_DENIED");
  await adm("papeis.salvar", { uid: "uid-palestrante", papel: "palestrante", sessoes: [T.sid], rotulo: "Palestrante" }, T.admin);
  const v = await ok("caixaPainel", { sessaoId: T.sid }, T.palestrante);
  assert.equal(v.pulso.emAndamento, null);
  await falha("caixaAdmin", { acao: "exportar.csv", dados: { sessaoId: T.sid } }, T.palestrante, "PERMISSION_DENIED");
  await falha("caixaAdmin", { acao: "envios.resumo", dados: { sessaoId: T.sid } }, T.palestrante, "PERMISSION_DENIED");
  const lista = await adm("sessoes.listar", {}, T.palestrante);
  assert.deepEqual(lista.map((s) => s.id), [T.sid]);
  await falha("caixaAdmin", { acao: "painel.modo", dados: { sessaoId: T.sid, modo: "nominal", confirmacao: true } }, T.palestrante, "FAILED_PRECONDITION");
  await falha("caixaAdmin", { acao: "painel.modo", dados: { sessaoId: T.sid, modo: "anonimo" } }, T.palestrante, "FAILED_PRECONDITION");
});

await passo("telão: link de projeção com token, expira/revoga (A23)", async () => {
  const r = await adm("apresentacao.criar", { sessaoId: T.sid, horas: 1 }, T.palestrante);
  assert.match(r.url, /^https:\/\/alunbusiness\.md\/caixa\/apresentacao\/\?sessao=ses_[a-z0-9]+#t=[A-Za-z0-9_-]{43}$/);
  const token = r.url.split("#t=")[1];
  const v = await ok("caixaPainel", { sessaoId: T.sid, token });
  assert.equal(v.pulso.emAndamento, null);
  semNomesReais(JSON.stringify(v));
  // O telão mostra a escola de uma pessoa como as demais.
  const c = escolaDoCodigo(v, 2);
  assert.equal(c.n, 1);
  assert.equal(c.media, 3);
  await falha("caixaPainel", { sessaoId: T.sid }, null, "UNAUTHENTICATED");
  await falha("caixaPainel", { sessaoId: T.sid, token: cripto.novoToken() }, null, "PERMISSION_DENIED");
  await falha("caixaPainel", { sessaoId: "ses_outraqualquer", token }, null, "PERMISSION_DENIED");
  const lista = await adm("apresentacao.listar", { sessaoId: T.sid }, T.admin);
  assert.equal(lista.length, 1);
  assert.equal(lista[0].ativo, true);
  await adm("apresentacao.revogar", { id: r.id }, T.admin);
  await falha("caixaPainel", { sessaoId: T.sid, token }, null, "PERMISSION_DENIED");
});

await passo("ROI: publicar a calculadora (confirmação, responsável, data, um só publicado); sessão aberta só muda com sessoes.atualizarRoi", async () => {
  await falha("caixaAdmin", { acao: "roi.publicar", dados: { id: "roi-calculadora-v1" } }, T.admin, "FAILED_PRECONDITION");
  await falha("caixaAdmin", { acao: "roi.publicar", dados: { id: "roi-calculadora-v1", confirmacao: true } }, T.palestrante, "PERMISSION_DENIED");
  const p = await adm("roi.publicar", { id: "roi-calculadora-v1", confirmacao: true, motivo: "Metodologia recebida do autor" }, T.admin);
  assert.equal(p.status, "publicado");
  let modelos = await adm("roi.listar", {}, T.admin);
  assert.deepEqual(modelos.filter((m) => m.status === "publicado").map((m) => m.id), ["roi-calculadora-v1"]);
  const calc = modelos.find((m) => m.id === "roi-calculadora-v1");
  assert.equal(calc.responsavel, ADMIN_UID);
  assert.equal(calc.publicadoPor, ADMIN_UID);
  assert.ok(calc.publicadoEm && calc.aprovadoEm, "data da publicação registrada");

  const subsAntes = (await fsdb.collection("caixa_sessoes").doc(T.sid).collection("submissoes").get()).size;
  await dormir(1700); // cache do painel: 1,5 s
  let v = await ok("caixaPainel", { sessaoId: T.sid }, T.admin);
  assert.equal(v.roi.modelo.id, "roi-v1", "a sessão aberta segue com o modelo congelado na abertura");
  assert.equal(v.roi.modelo.numerico, false);

  await falha("caixaAdmin", { acao: "sessoes.atualizarRoi", dados: { sessaoId: T.sid, roiId: "roi-calculadora-v1" } }, T.admin, "FAILED_PRECONDITION");
  await falha("caixaAdmin", { acao: "sessoes.atualizarRoi", dados: { sessaoId: T.sid, roiId: "roi-calculadora-v1", confirmacao: true } }, T.palestrante, "PERMISSION_DENIED");
  const r = await adm("sessoes.atualizarRoi", { sessaoId: T.sid, roiId: "roi-calculadora-v1", confirmacao: true, motivo: "publicado depois da abertura" }, T.admin);
  assert.equal(r.alterado, true);
  assert.equal(r.de, "roi-v1");
  assert.equal(r.sessao.status, "aberta");
  assert.equal(r.sessao.versoes.questionario, "q-caixa-v3", "demais versões intactas");
  assert.equal(r.sessao.versoes.pontuacao, "pont-v2", "demais versões intactas");
  await dormir(1700);
  v = await ok("caixaPainel", { sessaoId: T.sid }, T.admin);
  assert.equal(v.roi.modelo.id, "roi-calculadora-v1");
  assert.equal(v.roi.modelo.numerico, true);
  semNomesReais(JSON.stringify(v));
  assert.equal((await fsdb.collection("caixa_sessoes").doc(T.sid).collection("submissoes").get()).size, subsAntes, "respostas intocadas");

  // Publicar outro despublica o anterior.
  const q = await adm("roi.publicar", { id: "roi-v1", confirmacao: true }, T.admin);
  assert.deepEqual(q.despublicados, ["roi-calculadora-v1"]);
  modelos = await adm("roi.listar", {}, T.admin);
  assert.deepEqual(modelos.filter((m) => m.status === "publicado").map((m) => m.id), ["roi-v1"]);
  assert.equal(modelos.find((m) => m.id === "roi-calculadora-v1").status, "validado");
  // A calculadora volta a ser a publicada para os passos seguintes.
  await adm("roi.publicar", { id: "roi-calculadora-v1", confirmacao: true }, T.admin);
});

await passo("worker: nada antes de vencer; pausa geral segura a fila; cancelamento antes do envio", async () => {
  const jobs = await fsdb.collection("caixa_envios").where("sessaoId", "==", T.sid).get();
  T.nJobs = jobs.size;
  assert.equal(T.nJobs, 11);
  let st = await envios.processarFila({ agora: new Date(AGORA) });
  assert.equal(st.reivindicados, 0);
  await adm("envios.pausa", { pausa: true, motivo: "teste de pausa" }, T.admin);
  st = await envios.processarFila({ agora: new Date(AGORA + 31 * MIN) });
  assert.equal(st.pausado, true);
  assert.equal(st.reivindicados, 0);
  await adm("envios.pausa", { pausa: false }, T.admin);
  // Cancela o job da escola C (a única pessoa de lá).
  const c = jobs.docs.find((d) => d.id === T.subC);
  assert.equal(c.get("status"), "scheduled");
  T.jobCancelado = c.id;
  await falha("caixaAdmin", { acao: "envios.cancelar", dados: { envioId: c.id } }, T.admin, "INVALID_ARGUMENT");
  const r = await adm("envios.cancelar", { envioId: c.id, motivo: "pedido do titular" }, T.admin);
  assert.equal(r.status, "cancelled");
});

await passo("worker: relógio +31 min gera PDFs e grava mail/caixa_<sub>_t1 (sending)", async () => {
  const st = await envios.processarFila({ agora: new Date(AGORA + 31 * MIN) });
  assert.equal(st.reivindicados, T.nJobs - 1);
  assert.equal(st.enviados, T.nJobs - 1);
  const m = await fsdb.collection("mail").doc(`caixa_${T.subJoao}_t1`).get();
  assert.ok(m.exists);
  const d = m.data();
  assert.deepEqual(d.to, ["Joao.Externo+evento@Gmail.com"]);
  assert.equal(d.origem, "caixa_certificado");
  assert.equal(d.envioId, T.subJoao);
  assert.match(d.message.text, /Olá, João!/);
  const anexo = d.message.attachments[0];
  const pdf = Buffer.from(anexo.content, "base64");
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.ok(pdf.length < 400 * 1024);
  assert.ok(!(await fsdb.collection("mail").doc(`caixa_${T.jobCancelado}_t1`).get()).exists, "cancelado não envia");
  const j = (await fsdb.collection("caixa_envios").doc(T.subJoao).get()).data();
  assert.equal(j.status, "sending");
  assert.equal(j.mailDocId, `caixa_${T.subJoao}_t1`);
  assert.ok(j.filaConferir, "na fila de conferência");
  assert.equal(j.filaVence, undefined, "fora da fila de vencidos");
  assert.deepEqual(j.historico.map((h) => h.para), ["scheduled", "processing", "generated", "sending"]);
  // Segunda rodada no mesmo minuto não duplica nada.
  const st2 = await envios.processarFila({ agora: new Date(AGORA + 31 * MIN) });
  assert.equal(st2.reivindicados, 0);
});

await passo("worker: reconciliação SUCCESS → accepted, 5xx → bounced, transitório → retry_wait (A21)", async () => {
  const [ok1, bounce, trans] = T.subsA.filter((s) => s !== T.subJoao && s !== T.subDupla);
  T.ok1 = ok1;
  T.bounce = bounce;
  T.trans = trans;
  await fsdb.collection("mail").doc(`caixa_${ok1}_t1`).set({ delivery: { state: "SUCCESS", info: { messageId: "<m1@smtp.teste>" } } }, { merge: true });
  await fsdb.collection("mail").doc(`caixa_${bounce}_t1`).set({ delivery: { state: "ERROR", error: "550 5.1.1 <x>: Recipient address rejected: User unknown" } }, { merge: true });
  await fsdb.collection("mail").doc(`caixa_${trans}_t1`).set({ delivery: { state: "ERROR", error: "Error: Connection timeout" } }, { merge: true });
  await envios.processarFila({ agora: new Date(AGORA + 33 * MIN) });
  const ler = async (id) => (await fsdb.collection("caixa_envios").doc(id).get()).data();
  const a = await ler(ok1);
  assert.equal(a.status, "accepted");
  assert.equal(a.messageId, "<m1@smtp.teste>");
  assert.ok(a.filaLimpeza, "agenda limpeza do doc de mail");
  const b = await ler(bounce);
  assert.equal(b.status, "bounced");
  const t = await ler(trans);
  assert.equal(t.status, "retry_wait");
  assert.equal(t.tentativa, 2);
  const espera = t.filaVence.toMillis() - (AGORA + 33 * MIN);
  assert.ok(espera >= 2 * MIN && espera <= 3 * MIN, `retentativa em ${espera / MIN} min`);
  const outro = await ler(T.subJoao);
  assert.equal(outro.status, "sending", "pendente continua aguardando");
});

await passo("worker: retentativa vira mail/..._t2; 30 min sem retorno → unknown_delivery", async () => {
  await envios.processarFila({ agora: new Date(AGORA + 37 * MIN) });
  assert.ok((await fsdb.collection("mail").doc(`caixa_${T.trans}_t2`).get()).exists);
  await envios.processarFila({ agora: new Date(AGORA + 63 * MIN) });
  const j = (await fsdb.collection("caixa_envios").doc(T.subJoao).get()).data();
  assert.equal(j.status, "unknown_delivery");
  assert.equal(j.filaConferir, undefined);
  const t = (await fsdb.collection("caixa_envios").doc(T.trans).get()).data();
  assert.equal(t.status, "sending", "t2 enviado há 26 min ainda aguarda");
});

await passo("reenvio manual: só com confirmação e motivo; tentativa distinguível", async () => {
  await falha("caixaAdmin", { acao: "envios.reenviar", dados: { envioId: T.bounce, motivo: "e-mail corrigido" } }, T.admin, "FAILED_PRECONDITION");
  await falha("caixaAdmin", { acao: "envios.reenviar", dados: { envioId: T.trans, motivo: "teste", confirmacao: true } }, T.admin, "FAILED_PRECONDITION");
  const r = await adm("envios.reenviar", { envioId: T.bounce, motivo: "endereço revisado", confirmacao: true }, T.admin);
  assert.equal(r.tentativa, 2);
  await envios.processarFila({ agora: new Date(AGORA + 64 * MIN) });
  const j = (await fsdb.collection("caixa_envios").doc(T.bounce).get()).data();
  assert.equal(j.status, "sending");
  assert.equal(j.reenvioManual, true);
  assert.equal(j.mailDocId, `caixa_${T.bounce}_t2`);
  assert.ok((await fsdb.collection("mail").doc(`caixa_${T.bounce}_t1`).get()).exists, "o original continua lá");
  // unknown_delivery: reconcilia com o provedor antes de repetir.
  const mailJoao = fsdb.collection("mail").doc(`caixa_${T.subJoao}_t1`);
  await mailJoao.set({ delivery: { state: "PROCESSING" } }, { merge: true });
  const andamento = await falha("caixaAdmin", { acao: "envios.reenviar", dados: { envioId: T.subJoao, motivo: "sem confirmação", confirmacao: true } }, T.admin, "FAILED_PRECONDITION");
  assert.equal(andamento.details.motivo, "em_andamento");
  await mailJoao.set({ delivery: { state: "SUCCESS", info: { messageId: "<tardio@smtp>" } } }, { merge: true });
  const rec = await adm("envios.reenviar", { envioId: T.subJoao, motivo: "sem confirmação", confirmacao: true }, T.admin);
  assert.equal(rec.reconciliado, true);
  const jj = (await fsdb.collection("caixa_envios").doc(T.subJoao).get()).data();
  assert.equal(jj.status, "accepted");
  assert.equal(jj.messageId, "<tardio@smtp>");
  assert.equal(jj.tentativa, 1, "não criou nova tentativa");
});

await passo("lease vencido: volta para a fila sem duplicar e-mail", async () => {
  const ref = fsdb.collection("caixa_envios").doc(T.subDupla);
  await ref.update({ status: "processing", leaseAte: Timestamp.fromMillis(AGORA + 60 * MIN), leaseId: "perdido", filaConferir: FieldValue.delete() });
  // Já existe caixa_<sub>_t1 → recupera para "sending" em vez de recriar.
  await envios.processarFila({ agora: new Date(AGORA + 66 * MIN) });
  const j = (await ref.get()).data();
  assert.equal(j.status, "sending");
  assert.equal(j.leaseAte, null);
});

await passo("envios.resumo: contagem por status e lista só com dados mínimos", async () => {
  const r = await adm("envios.resumo", { sessaoId: T.sid }, T.admin);
  assert.equal(r.total, T.nJobs);
  assert.equal(r.contagem.cancelled, 1);
  assert.equal(r.contagem.accepted, 2, "ok1 + João reconciliado");
  assert.ok(r.contagem.unknown_delivery >= 1);
  const json = JSON.stringify(r);
  for (const w of ["a0@x.com", "a1@x.com", "b0@x.com", "c0@x.com", "Gmail.com", "Pessoa A0"]) assert.equal(json.includes(w), false, `"${w}" não pode sair`);
  assert.ok(r.lista.some((i) => i.emailMascarado === "a•••@x.com"));
  assert.ok(r.lista.every((i) => !("participanteId" in i)));
});

await passo("suporte: busca mascarada e correção de e-mail recriando a unicidade", async () => {
  const b = await adm("suporte.buscar", { sessaoId: T.sid, email: "C0@X.COM" }, T.admin);
  assert.equal(b.encontrado, true);
  assert.equal(b.nomeMascarado, "P•• C••");
  assert.equal(b.envio.status, "cancelled");
  const n = await adm("suporte.buscar", { sessaoId: T.sid, email: "ninguem@x.com" }, T.admin);
  assert.deepEqual(n, { encontrado: false });
  await adm("suporte.corrigirContato", { sessaoId: T.sid, email: "c0@x.com", novoEmail: "c0.novo@y.com", motivo: "digitou errado" }, T.admin);
  assert.equal((await adm("suporte.buscar", { sessaoId: T.sid, email: "c0@x.com" }, T.admin)).encontrado, false);
  const novo = await adm("suporte.buscar", { sessaoId: T.sid, email: "c0.novo@y.com" }, T.admin);
  assert.equal(novo.encontrado, true);
  const job = (await fsdb.collection("caixa_envios").doc(T.jobCancelado).get()).data();
  assert.equal(job.participanteId, cripto.hmacEmail("c0.novo@y.com"));
  await falha("caixaAdmin", { acao: "suporte.corrigirContato", dados: { sessaoId: T.sid, email: "c0.novo@y.com", novoEmail: "a0@x.com", motivo: "colisão" } }, T.admin, "ALREADY_EXISTS");
});

await passo("invalidação e exclusão de titular atualizam o painel (A10, LGPD)", async () => {
  await adm("submissoes.invalidar", { sessaoId: T.sid, submissaoId: T.subDupla, motivo: "erro comprovado de cadastro" }, T.admin);
  await falha("caixaAdmin", { acao: "submissoes.invalidar", dados: { sessaoId: T.sid, submissaoId: T.subDupla, motivo: "de novo" } }, T.admin, "FAILED_PRECONDITION");
  await dormir(1700); // cache do painel: 1,5 s
  let v = await ok("caixaPainel", { sessaoId: T.sid }, T.admin);
  assert.equal(escolaDoCodigo(v, 0).n, 5);
  assert.equal(v.pulso.respostas, 10);
  // Exclusão com respostas: escola A cai para 4 e continua com resultados.
  const r = await adm("titulares.excluir", { sessaoId: T.sid, email: "a0@x.com", motivo: "pedido do titular via canal oficial", excluirRespostas: true }, T.admin);
  assert.equal(r.excluido, true);
  await dormir(1700);
  v = await ok("caixaPainel", { sessaoId: T.sid }, T.admin);
  const a = escolaDoCodigo(v, 0);
  assert.equal(a.status, "elegivel");
  assert.equal(a.n, 4);
  // Saíram a Dupla (51) e a A0 (34): 258 − 85 = 173, de 4 pessoas.
  perto(a.media, 173 / 68, "média de A depois da exclusão");
  // A Caixa soma A 4 + B 4 + C 1 = 9.
  assert.equal(v.pulso.respostas, 9);
  assert.deepEqual(v.pulso.cobertura, { n: 9, escolas: 3 });
  perto(v.pulso.media, 297 / 153, "média da Caixa depois da exclusão");
  for (const e of v.escolas) assert.equal(e.media === null, e.status === "sem_respostas", e.chave);
  assert.equal((await fsdb.collection("mail").where("envioId", "in", T.subsA).get()).docs.filter((m) => m.get("to")[0] === "a0@x.com").length, 0, "mail do titular apagado");
});

await passo("exportação CSV agregada: anônima, sem PII, com a escola de uma resposta (A24)", async () => {
  const r = await adm("exportar.csv", { sessaoId: T.sid }, T.admin);
  assert.match(r.nomeArquivo, /\.csv$/);
  assert.ok(r.conteudo.length > 100);
  semNomesReais(r.conteudo);
  const cod = T.escolas[2].codigo;
  assert.ok(r.conteudo.includes(`\r\nEscola ${cod};${cod};Com respostas;1;3;`), "linha da escola C com 1 resposta");
  // Coluna "Amostra limitada": C (1 resposta) sim; B (4) não.
  const codB = T.escolas[1].codigo;
  assert.match(r.conteudo, new RegExp(`\r\nEscola ${cod};${cod};Com respostas;1;[^;]*;[^;]*;sim;`));
  assert.match(r.conteudo, new RegExp(`\r\nEscola ${codB};${codB};Com respostas;4;[^;]*;[^;]*;não;`));
  assert.ok(r.conteudo.includes("Selo de amostra limitada;escolas com menos de 3 respostas"));
  assert.ok(!/Aguardando respostas suficientes|Limiar de proteção|sem dados pessoais/.test(r.conteudo));
  assert.ok(r.conteudo.includes("sem nome nem e-mail de quem respondeu"));
  // Sessão pont-v2: o cabeçalho diz os pesos e os cortes, e a nota metodológica explica a média com pesos.
  assert.ok(
    r.conteudo.includes(
      '\r\nQuestionário;q-caixa-v3\r\nPontuação;pont-v2\r\nPesos na média geral;"Q10 peso 3; Q01, Q02, Q03, Q06 e Q07 peso 2; Q04, Q05, Q08 e Q09 peso 1 (média com pesos; soma dos pesos: 17)"\r\n' +
        'Cortes dos níveis;"nível 2 a partir de 1,75; nível 3 a partir de 2,75; nível 4 a partir de 3,75"\r\nPráticas;'
    )
  );
  assert.ok(r.conteudo.includes("A média de cada resposta é a média com pesos das dez dimensões"));
});

await passo("relatório PDF: só pela caixaRelatorio, só admin, Chrome de verdade, parcial com a sessão aberta (RF-07)", async () => {
  const dados = { sessaoId: T.sid, modo: "anonimo" };
  await falha("caixaAdmin", { acao: "exportar.pdf", dados }, T.admin, "INVALID_ARGUMENT");
  await falha("caixaRelatorio", { acao: "exportar.csv", dados: { sessaoId: T.sid } }, T.admin, "INVALID_ARGUMENT");
  await falha("caixaRelatorio", { acao: "exportar.pdf", dados }, null, "UNAUTHENTICATED");
  await falha("caixaRelatorio", { acao: "exportar.pdf", dados }, T.palestrante, "PERMISSION_DENIED");
  await falha("caixaRelatorio", { acao: "exportar.pdf", dados: { ...dados, modo: "nominal" } }, T.admin, "FAILED_PRECONDITION");
  const r = await ok("caixaRelatorio", { acao: "exportar.pdf", dados }, T.admin);
  const pdf = Buffer.from(r.pdfBase64, "base64");
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.equal(r.parcial, true);
  assert.match(r.nomeArquivo, /^caixa-relatorio-integracao-real-parcial-anonimo-\d{8}-\d{4}\.pdf$/);
  assert.deepEqual(r.avisos, [], "medição sem problemas");
  assert.ok(r.paginas >= 8, `${r.paginas} páginas`);
  const aud = (await fsdb.collection("caixa_auditoria").where("acao", "==", "exportar.pdf").get()).docs.map((d) => d.data()).filter((a) => a.detalhes && a.detalhes.exportacao === "pdf");
  assert.equal(aud.length, 1);
  assert.equal(aud[0].detalhes.modo, "anonimo");
});

await passo("encerrar: landing avisa, novas conclusões bloqueadas, jobs seguem (RF-11)", async () => {
  const pendente = await participar(T.sid, T.escolas[3].id, { nome: "Atrasada", email: "atrasada@x.com", pontos: [2, 2, 2, 2, 2, 2, 2, 2, 2, 2], enviarAgora: false });
  const antes = (await fsdb.collection("caixa_envios").where("sessaoId", "==", T.sid).get()).docs.map((d) => [d.id, d.get("status")]);
  await adm("sessoes.transicionar", { sessaoId: T.sid, transicao: "encerrar" }, T.admin);
  await dormir(3200); // cache da landing: 3 s
  const p = await ok("caixaSessaoPublica", { slug: "integracao-real" });
  assert.equal(p.disponivel, false);
  assert.equal(p.motivo, "encerrada");
  const e = await falha("caixaEnviar", { token: pendente.token, chave: "x" }, null, "FAILED_PRECONDITION");
  assert.equal(e.details.motivo, "encerrada");
  await falha("caixaRascunhoCriar", { sessaoId: T.sid, nome: "Nova", email: "nova@x.com", escolaId: T.escolas[0].id, avisoVersao: AVISO_VERSAO, ciencia: true }, null, "FAILED_PRECONDITION");
  const depois = (await fsdb.collection("caixa_envios").where("sessaoId", "==", T.sid).get()).docs.map((d) => [d.id, d.get("status")]);
  assert.deepEqual(depois, antes, "fechar a coleta não cancela jobs");
  await falha("caixaAdmin", { acao: "sessoes.transicionar", dados: { sessaoId: T.sid, transicao: "reabrir" } }, T.admin, "INVALID_ARGUMENT");
  await adm("sessoes.transicionar", { sessaoId: T.sid, transicao: "reabrir", motivo: "atraso combinado com o palestrante" }, T.admin);
  const ok2 = await ok("caixaEnviar", { token: pendente.token, chave: "x" });
  assert.equal(ok2.concluido, true);
});

await passo("sessão demo: só destinatários de teste geram envio; nominal com autorização", async () => {
  const s = await adm("sessoes.criar", { titulo: "Integração — demo", slug: "integracao-demo", data: "2026-12-09", demo: true }, T.admin);
  T.sidDemo = s.id;
  assert.equal(s.escolas.length, 21, "demo também nasce com a lista oficial e as importadas");
  await adm("sessoes.salvar", { sessaoId: s.id, privacidade: { nominalPermitido: true }, certificado: { marcaAprovada: true } }, T.admin);
  await adm("sessoes.testeDestinatarios", { sessaoId: s.id, emails: ["autorizado@example.com"] }, T.admin);
  await falha("caixaAdmin", { acao: "sessoes.testeDestinatarios", dados: { sessaoId: T.sid, emails: ["x@y.com"] } }, T.admin, "FAILED_PRECONDITION");
  await adm("envios.teste", { sessaoId: s.id, nome: "Teste Demo", email: "autorizado@example.com" }, T.admin);
  const previa = await ok("caixaPainel", { sessaoId: s.id }, T.admin);
  assert.equal(previa.roi.modelo.id, "roi-calculadora-v1", "rascunho pré-visualiza o ROI publicado atual");
  const aberta = await adm("sessoes.transicionar", { sessaoId: s.id, transicao: "abrir" }, T.admin);
  assert.equal(aberta.sessao.versoes.roi, "roi-calculadora-v1", "a abertura congela o publicado");
  const esc = (await adm("sessoes.obter", { sessaoId: s.id }, T.admin)).escolas[0].id;
  await participar(s.id, esc, { nome: "Autorizado", email: "Autorizado@Example.com", pontos: [2, 2, 2, 2, 2, 2, 2, 2, 2, 2] });
  await participar(s.id, esc, { nome: "Pessoa Real", email: "real@example.com", pontos: [2, 2, 2, 2, 2, 2, 2, 2, 2, 2] });
  const jobs = await fsdb.collection("caixa_envios").where("sessaoId", "==", s.id).get();
  assert.equal(jobs.size, 1, "só o destinatário autorizado");
  assert.equal(jobs.docs[0].get("participanteId"), cripto.hmacEmail("autorizado@example.com"));
  await falha("caixaAdmin", { acao: "painel.modo", dados: { sessaoId: s.id, modo: "nominal" } }, T.admin, "FAILED_PRECONDITION");
  await adm("painel.modo", { sessaoId: s.id, modo: "nominal", confirmacao: true }, T.admin);
  // A prévia acima deixou a visão anônima no cache do caixaPainel, que é
  // outro processo: o limparCacheVisao do caixaAdmin não chega lá. A chave
  // do cache inclui a versão da sessão (atualizadoEm/modo), então a busca
  // logo em seguida já vem no modo novo, sem esperar o prazo do cache.
  const v = await ok("caixaPainel", { sessaoId: s.id }, T.admin);
  assert.equal(v.sessao.modo, "nominal");
  assert.ok(v.escolas.some((e) => e.rotulo === "Escola de Negócios Alfa"), "nominal mostra rótulos reais");
  assert.equal(JSON.stringify(v).includes("@example.com"), false, "nenhum modo expõe PII");
});

await passo("demonstração sem a trava do certificado (09/12/2026): abre com o item pendente; sem envio até o item ser cumprido, nem para destinatário de teste", async () => {
  const SLUG = "integracao-demo-pendente";
  const pontos = [2, 2, 2, 2, 2, 2, 2, 2, 2, 2];
  const s = await adm("sessoes.criar", { titulo: "Integração — demo com certificado pendente", slug: SLUG, data: "2026-12-09", demo: true }, T.admin);
  await adm("sessoes.testeDestinatarios", { sessaoId: s.id, emails: ["demo-antes@example.com", "demo-depois@example.com"] }, T.admin);
  const jobs = async () => (await fsdb.collection("caixa_envios").where("sessaoId", "==", s.id).get()).docs;

  // Sem marca aprovada e sem envio de teste: o item aparece pendente, como
  // aviso (bloqueia: false), e a sessão abre.
  const ck = await adm("sessoes.checklist", { sessaoId: s.id }, T.admin);
  const cert = ck.find((i) => i.item === "Certificado configurado e testado");
  assert.deepEqual([cert.ok, cert.bloqueia], [false, false]);
  assert.match(cert.detalhe, /^Falta: aprovação de uso das marcas, envio de teste · Em demonstração, isso não impede abrir a sessão/);
  assert.deepEqual(ck.filter((i) => !i.ok).map((i) => i.item), [cert.item], "só o certificado pendente");
  const aberta = await adm("sessoes.transicionar", { sessaoId: s.id, transicao: "abrir" }, T.admin);
  assert.equal(aberta.status, "aberta");
  const esc = aberta.sessao.escolas[0].id;

  // Com pendência, a conclusão vale, mas o envio não nasce.
  await participar(s.id, esc, { nome: "Pessoa Demo Antes", email: "demo-antes@example.com", pontos });
  assert.equal((await fsdb.collection("caixa_sessoes").doc(s.id).collection("submissoes").get()).size, 1);
  assert.equal((await jobs()).length, 0, "destinatário de teste sem envio enquanto o item estiver pendente");

  // A A15 não recusa em demonstração: aprovar a marca com a sessão aberta e
  // o envio ligado passa. O envio de teste funciona como antes e cumpre o item.
  await adm("sessoes.salvar", { sessaoId: s.id, certificado: { marcaAprovada: true } }, T.admin);
  await adm("envios.teste", { sessaoId: s.id, nome: "Pessoa Demo Depois", email: "demo-depois@example.com" }, T.admin);
  await participar(s.id, esc, { nome: "Pessoa Demo Depois", email: "demo-depois@example.com", pontos });
  await participar(s.id, esc, { nome: "Pessoa Sem Autorizacao", email: "demo-real@example.com", pontos });
  const depois = await jobs();
  assert.equal(depois.length, 1, "só o destinatário de teste que concluiu com o item cumprido");
  assert.equal(depois[0].get("participanteId"), cripto.hmacEmail("demo-depois@example.com"));

  // Limpeza: os passos seguintes (retenção e exclusão) contam sessões.
  await adm("sessoes.transicionar", { sessaoId: s.id, transicao: "encerrar" }, T.admin);
  let ex;
  let voltas = 0;
  do {
    ex = await adm("sessoes.excluir", { sessaoId: s.id, confirmacao: true, motivo: "limpeza do passo da demonstração sem trava", confirmarSlug: SLUG }, T.admin);
    voltas++;
  } while (ex.haMais === true && voltas < 10);
  assert.equal(ex.concluida, true, JSON.stringify(ex));
  assert.equal((await jobs()).length, 0);
});

await passo("regra anterior: sessão em q-caixa-v2 e pont-v1 (como a que abriu antes de 14/12/2026) conclui, agrega e exporta pelos números de sempre", async () => {
  const SLUG = "integracao-regra-anterior";
  const QV2 = QUESTIONARIOS["q-caixa-v2"];
  const s = await adm("sessoes.criar", { titulo: "Integração — regra anterior", slug: SLUG, data: "2026-12-11", demo: true }, T.admin);
  const aberta = await adm("sessoes.transicionar", { sessaoId: s.id, transicao: "abrir" }, T.admin);
  assert.deepEqual([aberta.sessao.versoes.questionario, aberta.sessao.versoes.pontuacao], ["q-caixa-v3", "pont-v2"]);
  // Nenhuma sessão nova abre na regra anterior. Para ter no emulador uma
  // sessão como a de produção, as versões congeladas são regravadas logo
  // depois de abrir, antes de qualquer leitura pública ou resposta.
  const ref = fsdb.collection("caixa_sessoes").doc(s.id);
  await ref.update({ "versoes.questionario": "q-caixa-v2", "versoes.pontuacao": "pont-v1", atualizadoEm: FieldValue.serverTimestamp() });
  const [e0, e1, e2] = aberta.sessao.escolas;

  // Landing: instrução e alternativas do q-caixa-v2.
  const pub = await ok("caixaSessaoPublica", { slug: SLUG });
  assert.equal(pub.questionario.versao, "q-caixa-v2");
  assert.equal(pub.questionario.instrucao, QV2.instrucao);
  assert.notEqual(pub.questionario.instrucao, Q.instrucao);
  const idsPublicos = pub.questionario.perguntas.flatMap((p) => p.opcoes.map((o) => o.id));
  for (const id of ["ppntb", "axveh", "ieq3m", "fzu5t"]) assert.ok(idsPublicos.includes(id), `${id} (q-caixa-v2) na landing`);
  for (const id of ["2ijld", "u3uan", "fslak", "zp5m4"]) assert.ok(!idsPublicos.includes(id), `${id} (q-caixa-v3) fora da landing`);

  // As mesmas onze respostas do roteiro principal: A com 6, B com 4, C com 1.
  const lotes = [
    ...[[2, 2, 3, 2, 3, 2, 1, 3, 2, 2], [3, 3, 3, 3, 3, 3, 3, 3, 3, 3], [2, 2, 2, 2, 2, 2, 2, 2, 2, 2], [1, 2, 1, 2, 1, 2, 1, 2, 1, 2], [4, 4, 4, 4, 4, 4, 4, 4, 4, 4], [2, 3, 2, 3, 2, 3, 2, 3, 2, 3]].map((p, i) => [e0.id, `v1a${i}@x.com`, p]),
    ...[[1, 1, 1, 1, 1, 1, 1, 1, 1, 1], [1, 1, 1, 1, 1, 1, 1, 1, 1, 2], [1, 1, 2, 1, 1, 1, 1, 1, 1, 1], [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]].map((p, i) => [e1.id, `v1b${i}@x.com`, p]),
    [e2.id, "v1c0@x.com", [3, 3, 3, 3, 3, 3, 3, 3, 3, 3]],
  ];
  await Promise.all(lotes.map(([esc, email, pontos]) => participar(s.id, esc, { nome: "Pessoa Regra Anterior", email, pontos, questionario: QV2 })));
  const subs = (await ref.collection("submissoes").get()).docs.map((d) => d.data());
  assert.equal(subs.length, 11);
  const CAMPOS = ["atualizadoEm", "enviadoEm", "escolaId", "motivoInvalidacao", "nivel", "participanteId", "pontuacaoVersao", "questionarioVersao", "respostas", "total", "valida"];
  for (const sub of subs) {
    assert.deepEqual(Object.keys(sub).sort(), CAMPOS, "submissão com os campos de sempre, sem totalPesos");
    assert.deepEqual([sub.questionarioVersao, sub.pontuacaoVersao], ["q-caixa-v2", "pont-v1"]);
  }
  const doEmail = (email) => subs.find((x) => x.participanteId === cripto.hmacEmail(email));
  // Exemplo do PRD: 22 → M 2,2 → N2.
  assert.deepEqual([doEmail("v1a0@x.com").total, doEmail("v1a0@x.com").nivel], [22, 2]);
  assert.deepEqual(doEmail("v1a0@x.com").respostas.Q07, { opcao: QV2.perguntas[6].opcoes.find((o) => o.pontos === 1).id, pontos: 1 });
  // 2323232323: soma 25 → N3 pela pont-v1 (pela pont-v2 seria 43 ÷ 17 = 2,53 → N2).
  assert.deepEqual([doEmail("v1a5@x.com").total, doEmail("v1a5@x.com").nivel], [25, 3]);
  // Alternativa que só existe no q-caixa-v3 não vale nesta sessão.
  const fora = await participar(s.id, e2.id, { nome: "Pessoa Fora", email: "v1fora@x.com", pontos: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1], questionario: QV2, enviarAgora: false });
  await falha("caixaRascunhoSalvar", { token: fora.token, versao: fora.versao, selecoes: { Q10: "zp5m4" } }, null, "INVALID_ARGUMENT");

  // Painel: médias simples e cortes 1,5 · 2,5 · 3,5.
  const v = await ok("caixaPainel", { sessaoId: s.id }, T.admin);
  const escola = (e) => v.escolas.find((x) => x.chave === e.codigo);
  perto(escola(e0).media, 152 / 60, "média de A (pont-v1)");
  assert.equal(escola(e0).nivel, 3, "2,53 é nível 3 na pont-v1");
  assert.deepEqual(escola(e0).distribuicao.contagens, [0, 3, 2, 1]);
  perto(escola(e1).media, 42 / 40, "média de B (pont-v1)");
  assert.deepEqual(escola(e1).distribuicao.contagens, [4, 0, 0, 0]);
  assert.equal(escola(e2).media, 3);
  assert.equal(v.pulso.respostas, 11);
  perto(v.pulso.media, 224 / 110, "média da Caixa (pont-v1)");
  assert.equal(v.pulso.nivel, 2);
  assert.deepEqual([v.escala.pontuacao, v.escala.comPesos, v.escala.cortes, v.escala.cortesTexto], ["pont-v1", false, [1.5, 2.5, 3.5], "1,5 · 2,5 · 3,5"]);
  assert.ok(v.dimensoes.colunas.every((c) => c.peso === 1));
  assert.deepEqual([v.versoes.questionario, v.versoes.pontuacao], ["q-caixa-v2", "pont-v1"]);
  assert.ok(!v.notas.metodologia.some((t) => t.includes("média com pesos")));
  const blocos = (await fsdb.collection("caixa_agregados").doc(s.id).get()).get("porEscola");
  for (const b of Object.values(blocos)) assert.deepEqual(Object.keys(b).sort(), ["n", "niveis", "niveisQ", "soma", "somaQ", "somaQuadTotais"], "bloco sem o campo dos pesos");

  // CSV sem as linhas de pesos e de cortes; histórico com a régua antiga.
  const csv = (await adm("exportar.csv", { sessaoId: s.id }, T.admin)).conteudo;
  assert.ok(csv.includes("\r\nQuestionário;q-caixa-v2\r\nPontuação;pont-v1\r\nPráticas;"), "nenhuma linha entre Pontuação e Práticas");
  for (const proibido of ["Pesos na média geral", "Cortes dos níveis", "média com pesos"]) assert.ok(!csv.includes(proibido), proibido);
  assert.ok(csv.includes(`\r\nEscola ${e0.codigo};${e0.codigo};Com respostas;6;2,53;3 — `), "linha de A com a média simples");
  const resumo = (await adm("historico.listar", {}, T.admin)).find((x) => x.sessaoId === s.id);
  perto(resumo.caixa.media, 224 / 110, "histórico (pont-v1)");
  assert.deepEqual(resumo.escala, { pontuacao: "pont-v1", cortes: [1.5, 2.5, 3.5] });
  const lado = await adm("historico.comparar", { sessoes: [T.sid, s.id] }, T.admin);
  assert.deepEqual([lado.compativel, lado.motivo], [false, "versoes_diferentes"], "réguas diferentes: lado a lado, sem variação");

  // Limpeza: os passos seguintes (retenção e exclusão) contam sessões.
  await adm("sessoes.transicionar", { sessaoId: s.id, transicao: "encerrar" }, T.admin);
  let ex;
  let voltas = 0;
  do {
    ex = await adm("sessoes.excluir", { sessaoId: s.id, confirmacao: true, motivo: "limpeza do passo da regra anterior", confirmarSlug: SLUG }, T.admin);
    voltas++;
  } while (ex.haMais === true && voltas < 10);
  assert.equal(ex.concluida, true, JSON.stringify(ex));
});

await passo("escolas fictícias: retirar tira do catálogo as de demonstração, rascunho e real arquivada do rascunho, só desativa a de sessão real que abriu; a demonstração aberta segue no cadastro e no painel", async () => {
  const pontos = [2, 2, 2, 2, 2, 2, 2, 2, 2, 2];
  const MOTIVO_R = "limpeza das escolas de teste";
  const padraoAntes = (await adm("config.obter", {}, T.admin)).sessaoPadrao;
  const imp = await adm("escolas.importarConfirmar", { csv: "nome\nTeste Fictícia Um\nTeste Fictícia Dois\nTeste Fictícia Três\n", ficticia: true }, T.admin);
  assert.equal(imp.criadas.length, 3);
  const [f1, f2, f3] = imp.criadas.map((x) => x.id);

  // Demonstração aberta com f1 (uma resposta nela) e f3, que uma real segura.
  const SLUG_DEMO = "integracao-demo-ficticia";
  const demo = await adm("sessoes.criar", { titulo: "Integração — demo com fictícia", slug: SLUG_DEMO, data: "2026-12-12", demo: true }, T.admin);
  await adm("sessoes.salvar", { sessaoId: demo.id, escolas: [f1, f3, "esc_outras"] }, T.admin);
  await adm("sessoes.transicionar", { sessaoId: demo.id, transicao: "abrir" }, T.admin);
  await participar(demo.id, f1, { nome: "Pessoa Ficticia Um", email: "ficticia-um@example.com", pontos });
  // Rascunho real com f2 (o checklist barra abrir assim).
  const SLUG_RASC = "integracao-rascunho-ficticia";
  const rasc = await adm("sessoes.criar", { titulo: "Integração — rascunho com fictícia", slug: SLUG_RASC, data: "2026-12-12", demo: false }, T.admin);
  await adm("sessoes.salvar", { sessaoId: rasc.id, escolas: [f2, "esc_cored"] }, T.admin);
  // Sessão real que já saiu do rascunho com fictícia: o checklist impede
  // hoje, então entra direto no banco (sessão antiga).
  const SID_PRESA = "ses_inttestfic1";
  await fsdb.collection("caixa_sessoes").doc(SID_PRESA).set({
    titulo: "Integração — real antiga com fictícia", status: "encerrada", demo: false, slug: "integracao-real-antiga", abertaEm: new Date(),
    escolas: [{ id: f3, rotulo: "Teste Fictícia Três", codigo: "A", ordem: 3 }], escolaIds: [f3],
  });
  // Real arquivada direto do rascunho (nunca abriu) com f2: não segura.
  const SID_ARQ = "ses_inttestfic2";
  await fsdb.collection("caixa_sessoes").doc(SID_ARQ).set({
    titulo: "Integração — real arquivada do rascunho", status: "arquivada", demo: false, slug: "integracao-real-arquivada", abertaEm: null,
    escolas: [{ id: f2, rotulo: "Teste Fictícia Dois", codigo: null, ordem: 2 }], escolaIds: [f2],
  });

  // Remover do catálogo, uma a uma: a presa recusa.
  await falha("caixaAdmin", { acao: "escolas.salvar", dados: { escola: { id: f3 }, remover: true, motivo: MOTIVO_R } }, T.admin, "FAILED_PRECONDITION");
  // Retirar todas: exige confirmação.
  await falha("caixaAdmin", { acao: "escolas.retirarFicticias", dados: { motivo: MOTIVO_R } }, T.admin, "FAILED_PRECONDITION");
  const r = await adm("escolas.retirarFicticias", { confirmacao: true, motivo: MOTIVO_R }, T.admin);
  assert.deepEqual(r.removidas.map((x) => x.id).sort(), [f1, f2].sort());
  assert.deepEqual(r.desativadas, [{ id: f3, nome: "Teste Fictícia Três", presaPor: [{ id: SID_PRESA, titulo: "Integração — real antiga com fictícia" }] }]);
  assert.deepEqual(r.rascunhos, [{ id: rasc.id, titulo: "Integração — rascunho com fictícia" }]);
  assert.deepEqual(r.jaInativas, []);
  // De novo: nada muda, e a resposta diz quem segura a que ficou.
  const r2 = await adm("escolas.retirarFicticias", { confirmacao: true, motivo: MOTIVO_R }, T.admin);
  assert.deepEqual([r2.removidas, r2.desativadas], [[], []]);
  assert.deepEqual(r2.jaInativas, [{ id: f3, nome: "Teste Fictícia Três", presaPor: [{ id: SID_PRESA, titulo: "Integração — real antiga com fictícia" }] }]);
  const cat = await adm("escolas.listar", {}, T.admin);
  assert.equal(cat.some((e) => e.id === f1 || e.id === f2), false);
  assert.equal(cat.find((e) => e.id === f3).ativo, false);
  assert.equal(cat.filter((e) => e.ficticia === true).length, 1, "só a presa fica, inativa");

  // A demonstração aberta segue: o cadastro lista a escola congelada e aceita
  // resposta nela; o painel conta as duas.
  const pub = await ok("caixaSessaoPublica", { slug: SLUG_DEMO });
  assert.deepEqual(pub.escolas, [{ id: f3, rotulo: "Teste Fictícia Três" }, { id: f1, rotulo: "Teste Fictícia Um" }, { id: "esc_outras", rotulo: "Outras" }]);
  await participar(demo.id, f1, { nome: "Pessoa Ficticia Dois", email: "ficticia-dois@example.com", pontos });
  const v = await ok("caixaPainel", { sessaoId: demo.id }, T.admin);
  assert.equal(v.escolas.length, 3);
  assert.deepEqual(v.escolas.map((e) => e.n || 0).sort(), [0, 0, 2]);

  // Duplicar a demonstração não leva a escola retirada (f1); a desativada (f3) vai.
  const dup = await adm("sessoes.duplicar", { sessaoId: demo.id, slug: "integracao-demo-ficticia-copia" }, T.admin);
  assert.deepEqual(dup.escolas.map((e) => e.id), [f3, "esc_outras"]);

  // O rascunho perdeu a escola: o checklist mostra; salvar sem ela resolve.
  const item = async () => (await adm("sessoes.checklist", { sessaoId: rasc.id }, T.admin)).find((i) => i.item === "Escolas existentes e ativas");
  assert.equal((await item()).ok, false);
  await adm("sessoes.salvar", { sessaoId: rasc.id, escolas: ["esc_cored"] }, T.admin);
  assert.equal((await item()).ok, true);

  // Auditoria: uma entrada por escola, com o motivo.
  const aud = (await adm("auditoria.listar", { limite: 200 }, T.admin)).filter((x) => x.acao === "escolas.retirarFicticias");
  assert.deepEqual(aud.map((x) => x.entidade.id).sort(), [f1, f2, f3].sort());
  assert.ok(aud.every((x) => x.motivo === MOTIVO_R));

  // Limpeza: os passos acima não deixam nada para trás.
  await adm("sessoes.transicionar", { sessaoId: demo.id, transicao: "encerrar" }, T.admin);
  for (const [sid, slug] of [[demo.id, SLUG_DEMO], [rasc.id, SLUG_RASC], [dup.id, "integracao-demo-ficticia-copia"]]) {
    let ex;
    let voltas = 0;
    do {
      ex = await adm("sessoes.excluir", { sessaoId: sid, confirmacao: true, motivo: "limpeza do passo das fictícias", confirmarSlug: slug }, T.admin);
      voltas++;
    } while (ex.haMais === true && voltas < 10);
    assert.equal(ex.concluida, true, JSON.stringify(ex));
  }
  await fsdb.collection("caixa_sessoes").doc(SID_PRESA).delete();
  await fsdb.collection("caixa_sessoes").doc(SID_ARQ).delete();
  if (padraoAntes) await adm("config.salvar", { sessaoPadrao: padraoAntes }, T.admin);
});

await passo("duplicar e histórico entre sessões compatíveis (A22)", async () => {
  // Sessão criada antes de 09/12/2026 tem o limite do selo gravado (10 era o
  // padrão). Simula isso na origem: o CSV não muda e a cópia não o leva.
  await fsdb.collection("caixa_sessoes").doc(T.sid).update({ "privacidade.amostraLimitadaAbaixoDe": 10 });
  const csv = (await adm("exportar.csv", { sessaoId: T.sid }, T.admin)).conteudo;
  const codB = T.escolas[1].codigo;
  assert.match(csv, new RegExp(`\r\nEscola ${codB};${codB};Com respostas;4;[^;]*;[^;]*;não;`), "limite 10 gravado é ignorado");
  assert.ok(csv.includes("Selo de amostra limitada;escolas com menos de 3 respostas"));
  const d = await adm("sessoes.duplicar", { sessaoId: T.sid }, T.admin);
  assert.equal(d.status, "rascunho");
  assert.equal(d.teste.destinatariosMascarados.length, 0);
  assert.equal(d.certificado.testeEnviadoEm, null);
  assert.ok(d.escolas.every((e) => e.codigo === null));
  const subs = await fsdb.collection("caixa_sessoes").doc(d.id).collection("submissoes").get();
  assert.equal(subs.size, 0);
  const h = await adm("historico.listar", {}, T.admin);
  assert.ok(h.some((r) => r.sessaoId === T.sid) && h.some((r) => r.sessaoId === T.sidDemo));
  // Cada linha do histórico leva a régua da própria sessão (o admin arredonda por ela).
  assert.deepEqual(h.find((r) => r.sessaoId === T.sid).escala, { pontuacao: "pont-v2", cortes: [1.75, 2.75, 3.75] });
  assert.equal("k" in d.privacidade, false);
  assert.equal("amostraLimitadaAbaixoDe" in d.privacidade, false);
  assert.equal("amostraLimitadaAbaixoDe" in (await fsdb.collection("caixa_sessoes").doc(d.id).get()).get("privacidade"), false);
  const c = await adm("historico.comparar", { sessoes: [T.sid, T.sidDemo] }, T.admin);
  assert.equal(c.compativel, true);
  // Escola C (uma resposta) tem número no histórico: o filtro antigo por k saiu.
  const e = await adm("historico.comparar", { sessoes: [T.sid, T.sidDemo], escolaId: T.escolas[2].id }, T.admin);
  const ponto = e.pontos.find((p) => p.sessaoId === T.sid);
  assert.equal(ponto.escolaStatus, "elegivel");
  assert.equal(ponto.n, 1);
  assert.equal(ponto.media, 3);
});

await passo("lote falso: ritmo só no Pulso do admin; submissoes.invalidarJanela simula, recusa sem confirmação e invalida só a janela", async () => {
  // Ritmo: admin vê { ultimoMinuto, limite, anomalo }; projeção, palestrante
  // e telão recebem null.
  const va = await ok("caixaPainel", { sessaoId: T.sidDemo }, T.admin);
  assert.ok(va.pulso.ritmo && Number.isInteger(va.pulso.ritmo.ultimoMinuto) && va.pulso.ritmo.limite >= 30, `ritmo do admin: ${JSON.stringify(va.pulso.ritmo)}`);
  assert.equal(va.pulso.ritmo.anomalo, va.pulso.ritmo.ultimoMinuto > va.pulso.ritmo.limite);
  assert.equal((await ok("caixaPainel", { sessaoId: T.sidDemo, projecao: true }, T.admin)).pulso.ritmo, null, "projeção do admin sem ritmo");
  assert.equal((await ok("caixaPainel", { sessaoId: T.sid }, T.palestrante)).pulso.ritmo, null, "palestrante sem ritmo");

  const subsAntes = await fsdb.collection("caixa_sessoes").doc(T.sidDemo).collection("submissoes").get();
  assert.equal(subsAntes.size, 2);
  assert.ok(subsAntes.docs.every((d) => d.get("valida") === true));
  const job = await fsdb.collection("caixa_envios").where("sessaoId", "==", T.sidDemo).get();
  const pendentes = job.docs.filter((d) => envios.PENDENTES.includes(d.get("status"))).length;
  assert.ok(pendentes >= 1, "o envio do destinatário autorizado ainda está na fila");
  const escola = subsAntes.docs[0].get("escolaId");
  const de = new Date(Date.now() - 60 * MIN).toISOString();
  const ate = new Date(Date.now() + 5 * MIN).toISOString();
  const base = { sessaoId: T.sidDemo, de, ate };

  // Simular: só conta (por escola), nada é gravado.
  const sim = await adm("submissoes.invalidarJanela", { ...base, escolaId: null, motivo: null, confirmacao: true, simular: true }, T.admin);
  assert.equal(sim.simulacao, true);
  assert.equal(sim.total, 2);
  assert.equal(sim.jaInvalidadas, 0);
  assert.equal(sim.maxPorChamada, 500);
  assert.equal(sim.haMais, false);
  assert.deepEqual(sim.porEscola.map((e) => [e.escolaId, e.n]), [[escola, 2]]);
  assert.equal(typeof sim.porEscola[0].rotulo, "string");
  const fora = await adm("submissoes.invalidarJanela", { sessaoId: T.sidDemo, de: new Date(Date.now() - 5 * 60 * MIN).toISOString(), ate: new Date(Date.now() - 4 * 60 * MIN).toISOString(), simular: true }, T.admin);
  assert.equal(fora.total, 0, "janela sem respostas");

  // Recusas: papel, confirmação, motivo, ISO sem fuso, janela longa.
  await falha("caixaAdmin", { acao: "submissoes.invalidarJanela", dados: { ...base, simular: true } }, T.palestrante, "PERMISSION_DENIED");
  const semConf = await falha("caixaAdmin", { acao: "submissoes.invalidarJanela", dados: { ...base, motivo: "lote falso de teste" } }, T.admin, "FAILED_PRECONDITION");
  assert.equal(semConf.details.motivo, "confirmacao");
  await falha("caixaAdmin", { acao: "submissoes.invalidarJanela", dados: { ...base, motivo: "x", confirmacao: true } }, T.admin, "INVALID_ARGUMENT");
  const semFuso = await falha("caixaAdmin", { acao: "submissoes.invalidarJanela", dados: { ...base, de: "2026-12-09T10:00", simular: true } }, T.admin, "INVALID_ARGUMENT");
  assert.equal(semFuso.details.campo, "de");
  const longa = await falha("caixaAdmin", { acao: "submissoes.invalidarJanela", dados: { ...base, ate: new Date(Date.now() + 24 * 60 * MIN).toISOString(), simular: true } }, T.admin, "INVALID_ARGUMENT");
  assert.equal(longa.details.campo, "ate");
  assert.ok((await fsdb.collection("caixa_sessoes").doc(T.sidDemo).collection("submissoes").get()).docs.every((d) => d.get("valida") === true), "simulação e recusas não gravam");

  // Executar: invalida as duas, cancela o envio pendente, redige e-mail do motivo.
  const ex = await adm("submissoes.invalidarJanela", { ...base, escolaId: escola, motivo: "lote falso após o QR circular; relatado por alguem@example.org", confirmacao: true }, T.admin);
  assert.equal(ex.simulacao, false);
  assert.equal(ex.invalidadas, 2);
  assert.equal(ex.enviosCancelados, pendentes);
  assert.equal(ex.restantes, 0);
  assert.equal(ex.haMais, false);
  const subsDepois = await fsdb.collection("caixa_sessoes").doc(T.sidDemo).collection("submissoes").get();
  for (const d of subsDepois.docs) {
    assert.equal(d.get("valida"), false);
    assert.equal(d.get("invalidadaEmLote"), true);
    assert.equal(d.get("invalidadaPor"), ADMIN_UID);
    assert.equal(String(d.get("motivoInvalidacao")).includes("alguem@example.org"), false, "e-mail redigido no motivo");
  }
  const jobs = await fsdb.collection("caixa_envios").where("sessaoId", "==", T.sidDemo).get();
  assert.equal(jobs.docs.filter((d) => envios.PENDENTES.includes(d.get("status"))).length, 0, "nenhum envio pendente");
  const ag = (await fsdb.collection("caixa_agregados").doc(T.sidDemo).get()).data();
  assert.equal(Object.values(ag.porEscola || {}).reduce((s, b) => s + (b.n || 0), 0), 0, "agregado recalculado sem as invalidadas");
  const sim2 = await adm("submissoes.invalidarJanela", { ...base, simular: true }, T.admin);
  assert.equal(sim2.total, 0);
  assert.equal(sim2.jaInvalidadas, 2);

  const aud = (await adm("auditoria.listar", { limite: 50 }, T.admin)).filter((x) => x.acao === "submissoes.invalidarJanela");
  assert.ok(aud.some((x) => x.detalhes && x.detalhes.invalidadas === 2), "auditoria com a contagem");
  assert.ok(aud.some((x) => x.detalhes && x.detalhes.simulacao === true), "simulação auditada como leitura");
  assert.equal(JSON.stringify(aud).includes("alguem@example.org"), false, "auditoria sem e-mail");
});

await passo("auditoria registra ações sem PII em claro", async () => {
  const a = await adm("auditoria.listar", { limite: 200 }, T.admin);
  assert.ok(a.length > 20);
  const acoes = new Set(a.map((x) => x.acao));
  for (const x of ["sementes.garantir", "sessoes.criar", "sessoes.transicionar", "sessoes.atualizarRoi", "roi.publicar", "envios.cancelar", "envios.reenviar", "titulares.excluir", "suporte.corrigirContato", "exportar.csv"]) {
    assert.ok(acoes.has(x), `auditoria sem ${x}`);
  }
  assert.ok(a.some((x) => x.resultado === "negado"), "negações também são registradas");
  const json = JSON.stringify(a);
  for (const w of ["c0@x.com", "a0@x.com", "c0.novo@y.com", "Gmail.com", "teste-integracao@example.com"]) assert.equal(json.includes(w), false, `PII "${w}" na auditoria`);
});

await passo("manutenção: apaga rascunho expirado e mail de aceito após 7 dias", async () => {
  const c = await ok("caixaRascunhoCriar", { sessaoId: T.sid, nome: "Abandonou", email: "abandono@x.com", escolaId: T.escolas[0].id, avisoVersao: AVISO_VERSAO, ciencia: true });
  const ref = fsdb.collection("caixa_rascunhos").doc(cripto.hashToken(c.token));
  await ref.update({ expiraEm: Timestamp.fromMillis(AGORA - MIN) });
  const st = await envios.manutencao({ agora: new Date(AGORA) });
  assert.ok(st.rascunhosApagados >= 1);
  assert.equal((await ref.get()).exists, false);
  await falha("caixaRascunhoObter", { token: c.token }, null, "NOT_FOUND");
  const st2 = await envios.manutencao({ agora: new Date(AGORA + 33 * MIN + 7 * 24 * 60 * MIN + MIN) });
  assert.ok(st2.enviosLimpos >= 1);
  assert.equal((await fsdb.collection("mail").doc(`caixa_${T.ok1}_t1`).get()).exists, false);
  const j = (await fsdb.collection("caixa_envios").doc(T.ok1).get()).data();
  assert.equal(j.status, "accepted", "o job fica, só o anexo nominal some");
  assert.ok(j.mailApagadoEm);
});

await passo("rate limit público por IP: sala cheia no mesmo slug passa; slugs variados bloqueiam (A01)", async () => {
  // Mesmo slug repetido (a sala inteira atrás do NAT abrindo a landing) é
  // servido do cache e não gasta o limite por IP.
  for (let i = 0; i < 150; i++) {
    const r = await chamar("caixaSessaoPublica", { slug: "nao-existe-fixo" });
    assert.ok(r.ok, `chamada ${i} bloqueada: ${r.status}`);
  }
  // Slugs sempre diferentes (varredura) passam do cache e são limitados.
  let bloqueado = null;
  for (let i = 0; i < 120 && !bloqueado; i++) {
    const r = await chamar("caixaSessaoPublica", { slug: `nao-existe-${i}x` });
    if (!r.ok && r.status === "RESOURCE_EXHAUSTED") bloqueado = r;
  }
  assert.ok(bloqueado, "nenhuma chamada bloqueada em 120");
  assert.equal(bloqueado.message, "Muitas tentativas em pouco tempo. Aguarde alguns instantes e tente novamente.");
});

await passo("retenção: 90 dias depois do encerramento, a PII da sessão some; respostas ficam sem vínculo e a sessão não reabre", async () => {
  await adm("sessoes.transicionar", { sessaoId: T.sidDemo, transicao: "encerrar" }, T.admin);
  const sessaoRef = fsdb.collection("caixa_sessoes").doc(T.sidDemo);
  assert.ok((await sessaoRef.collection("participantes").get()).size >= 1);
  // Dentro do prazo: nada muda.
  const cedo = await envios.manutencao({ agora: new Date(AGORA + 89 * 24 * 60 * MIN) });
  assert.equal(cedo.retencao.sessoesVencidas, 0);
  assert.equal((await sessaoRef.get()).get("piiExcluidaEm") ?? null, null);
  const st = await envios.manutencao({ agora: new Date(AGORA + 92 * 24 * 60 * MIN) });
  assert.equal(st.retencao.sessoesVencidas, 1, "só a sessão encerrada (a real segue aberta)");
  assert.equal(st.retencao.sessoesConcluidas, 1);
  assert.ok(st.retencao.participantes >= 1);
  assert.equal((await sessaoRef.collection("participantes").get()).size, 0);
  assert.equal((await fsdb.collection("caixa_envios").where("sessaoId", "==", T.sidDemo).get()).size, 0);
  const subs = await sessaoRef.collection("submissoes").get();
  assert.equal(subs.size, 2, "as respostas ficam");
  assert.ok(subs.docs.every((d) => d.get("participanteId") === null), "sem vínculo com a pessoa");
  const s = await adm("sessoes.obter", { sessaoId: T.sidDemo }, T.admin);
  assert.ok(s.piiExcluidaEm, "piiExcluidaEm na sessão");
  assert.equal((s.teste && s.teste.destinatariosMascarados || []).length, 0);
  assert.ok((await adm("sessoes.listar", {}, T.admin)).some((x) => x.id === T.sidDemo && x.piiExcluidaEm));
  const r = await falha("caixaAdmin", { acao: "sessoes.transicionar", dados: { sessaoId: T.sidDemo, transicao: "reabrir", motivo: "tentativa depois da retenção" } }, T.admin, "FAILED_PRECONDITION");
  assert.equal(r.details.motivo, "retencao");
  const aberta = (await sessaoRef.get()).get("status");
  assert.equal(aberta, "encerrada");
  assert.equal((await fsdb.collection("caixa_sessoes").doc(T.sid).get()).get("piiExcluidaEm") ?? null, null, "sessão aberta intocada");
  const de2 = await envios.manutencao({ agora: new Date(AGORA + 93 * 24 * 60 * MIN) });
  assert.equal(de2.retencao.sessoesVencidas, 0, "idempotente");
  const aud = (await adm("auditoria.listar", { limite: 50 }, T.admin)).filter((x) => x.acao === "retencao.excluirPii");
  assert.equal(aud.length, 1);
  assert.equal(aud[0].ator, "sistema");
  assert.equal(aud[0].detalhes.concluida, true);
  assert.equal(/@|Autorizado|Pessoa Real/.test(JSON.stringify(aud)), false, "auditoria sem PII");
});

// ---------------------------------------------------------------------------
// Exclusão definitiva de sessão (sessoes.excluir). Fica por último e usa uma
// sessão PRÓPRIA: apaga dados de verdade e mexe na sessão padrão, então não
// pode tocar em T.sid nem em T.sidDemo, que os passos anteriores conferem.
// ---------------------------------------------------------------------------

/**
 * Landing pública. O passo do rate limit esgota o limite por IP desta
 * máquina (janela deslizante de 60 s); aqui só esperamos a janela andar em
 * vez de depender da duração dos passos do meio.
 */
async function landing(dados) {
  for (let i = 0; ; i++) {
    const r = await chamar("caixaSessaoPublica", dados);
    if (r.ok) return r.result;
    if (r.status !== "RESOURCE_EXHAUSTED" || i >= 40) throw new Error(`caixaSessaoPublica(${JSON.stringify(dados)}) falhou: ${r.status} ${r.message}`);
    await dormir(2500);
  }
}

/**
 * O que pertence à sessão, contado direto no Firestore (Admin SDK), sem
 * passar pelo código que está sendo testado. Mesmos nomes de
 * sessoes.excluir → simulação.contagens.
 */
async function contarDaSessao(sid) {
  const ref = fsdb.collection("caixa_sessoes").doc(sid);
  const por = (c) => fsdb.collection(c).where("sessaoId", "==", sid);
  const subs = await ref.collection("submissoes").get();
  const envs = await por("caixa_envios").get();
  // A coleção `mail` é compartilhada com o /bbts/: só contam os ids caixa_.
  const mails = (await por("mail").select("sessaoId").get()).docs.filter((m) => m.id.startsWith("caixa_"));
  const apres = await por("caixa_apresentacoes").get();
  const agora = Date.now();
  return {
    submissoes: subs.size,
    submissoesValidas: subs.docs.filter((d) => d.get("valida") === true).length,
    participantes: (await ref.collection("participantes").get()).size,
    rascunhos: (await por("caixa_rascunhos").get()).size,
    envios: envs.size,
    enviosNaFila: envs.docs.filter((d) => ["scheduled", "retry_wait"].includes(d.get("status"))).length,
    mails: mails.length,
    apresentacoes: apres.size,
    apresentacoesAtivas: apres.docs.filter((a) => a.get("revogado") !== true && a.get("expiraEm").toMillis() > agora).length,
    agregado: (await fsdb.collection("caixa_agregados").doc(sid).get()).exists ? 1 : 0,
    papeis: (await fsdb.collection("caixa_papeis").where("sessoes", "array-contains", sid).get()).size,
  };
}

/**
 * Retrato de tudo o que a exclusão NÃO pode tocar: as outras sessões (com
 * filhos, envios, e-mails, links, slugs e agregado) e os catálogos. Os
 * e-mails vêm sem o anexo (o PDF não muda nada na comparação).
 */
async function fotoForaDa(sidAlvo) {
  const out = {};
  const sessoes = (await fsdb.collection("caixa_sessoes").get()).docs.filter((d) => d.id !== sidAlvo);
  for (const d of sessoes) {
    const filhos = async (c) => (await d.ref.collection(c).get()).docs.map((x) => [x.id, x.data()]);
    const por = async (c, campos) => {
      let q = fsdb.collection(c).where("sessaoId", "==", d.id);
      if (campos) q = q.select(...campos);
      return (await q.get()).docs.map((x) => [x.id, x.data()]);
    };
    const ag = await fsdb.collection("caixa_agregados").doc(d.id).get();
    out[d.id] = JSON.stringify({
      sessao: d.data(),
      participantes: await filhos("participantes"),
      submissoes: await filhos("submissoes"),
      envios: await por("caixa_envios"),
      rascunhos: await por("caixa_rascunhos"),
      apresentacoes: await por("caixa_apresentacoes"),
      mail: await por("mail", ["sessaoId", "envioId", "origem", "delivery"]),
      slugs: await por("caixa_slugs"),
      agregado: ag.exists ? ag.data() : null,
    });
  }
  for (const c of ["caixa_escolas", "caixa_benchmarks", "caixa_roi"]) {
    out[c] = JSON.stringify((await fsdb.collection(c).get()).docs.map((x) => [x.id, x.data()]));
  }
  return out;
}

await passo("excluir sessão de teste: só admin; recusa aberta, envio e e-mail em curso; simula; apaga tudo da sessão e só dela; limpa o padrão; libera o slug; audita sem PII", async () => {
  const SLUG = "integracao-excluir";
  const TITULO = "Integração — excluir";
  const pontos = [2, 3, 2, 3, 2, 3, 2, 3, 2, 3];

  // --- Preparação: uma sessão demo com um pouco de tudo o que é dela. -----
  // Atraso de 1 min: o envio desta sessão vence antes do pendente de T.sid
  // (30 min), e o worker abaixo pega só o daqui.
  const s = await adm("sessoes.criar", { titulo: TITULO, slug: SLUG, data: "2026-12-10", demo: true, palestrante: "Pessoa Palestrante" }, T.admin);
  const sid = s.id;
  await adm("sessoes.salvar", { sessaoId: sid, certificado: { marcaAprovada: true, atrasoMinutos: 1 } }, T.admin);
  await adm("sessoes.testeDestinatarios", { sessaoId: sid, emails: ["excluir-ok@example.com", "excluir-fila@example.com"] }, T.admin);
  const teste = await adm("envios.teste", { sessaoId: sid, nome: "Pessoa Teste Exclusao", email: "excluir-ok@example.com" }, T.admin);
  await adm("sessoes.transicionar", { sessaoId: sid, transicao: "abrir" }, T.admin);
  const esc = (await adm("sessoes.obter", { sessaoId: sid }, T.admin)).escolas[0].id;
  await participar(sid, esc, { nome: "Pessoa Autorizada", email: "excluir-ok@example.com", pontos });
  await participar(sid, esc, { nome: "Pessoa Sem Envio", email: "excluir-real@example.com", pontos });
  const pendente = await participar(sid, esc, { nome: "Pessoa Pendente", email: "excluir-pendente@example.com", pontos, enviarAgora: false });
  await ok("caixaRascunhoCriar", { sessaoId: sid, nome: "Pessoa Solta", email: "excluir-solto@example.com", escolaId: esc, avisoVersao: AVISO_VERSAO, ciencia: true });
  // Dois links de projeção (um ativo e um revogado) e um palestrante cujo
  // escopo cita esta sessão e a real.
  const telao = await adm("apresentacao.criar", { sessaoId: sid, horas: 1 }, T.admin);
  const tokenTelao = telao.url.split("#t=")[1];
  const revogado = await adm("apresentacao.criar", { sessaoId: sid, horas: 1 }, T.admin);
  await adm("apresentacao.revogar", { id: revogado.id }, T.admin);
  await adm("papeis.salvar", { uid: "uid-palestrante", papel: "palestrante", sessoes: [T.sid, sid], rotulo: "Palestrante" }, T.admin);
  // O telão grava o agregado da sessão.
  await ok("caixaPainel", { sessaoId: sid, token: tokenTelao });
  await ok("caixaPainel", { sessaoId: sid }, T.palestrante);
  assert.ok((await fsdb.collection("caixa_agregados").doc(sid).get()).exists, "agregado gravado pelo painel");
  // Esta vira a sessão padrão da landing: a exclusão precisa limpar o padrão.
  await adm("config.salvar", { sessaoPadrao: sid }, T.admin);

  // Worker: o certificado do destinatário autorizado vai para "sending" e
  // ganha o doc mail/caixa_<sub>_t1 (sem delivery: a extensão não roda aqui).
  const jobs = await fsdb.collection("caixa_envios").where("sessaoId", "==", sid).get();
  assert.equal(jobs.size, 1, "só o destinatário autorizado gera envio");
  const job = jobs.docs[0];
  const vence = job.get("filaVence").toMillis() + 1000;
  const devidos = await fsdb.collection("caixa_envios").where("filaVence", "<=", Timestamp.fromMillis(vence)).get();
  assert.deepEqual(devidos.docs.map((d) => d.id), [job.id], "o worker só pode pegar o envio desta sessão");
  const st = await envios.processarFila({ agora: new Date(vence) });
  assert.equal(st.enviados, 1);
  const mailCert = `caixa_${job.id}_t1`;
  const emVoo = (await job.ref.get()).data();
  assert.equal(emVoo.status, "sending");
  assert.equal(emVoo.mailDocId, mailCert);
  // Um doc do /bbts/ (sem o prefixo caixa_) que por acaso tem o mesmo
  // sessaoId e está em entrega: nem bloqueia nem pode ser apagado.
  const mailBbts = `bbts_integracao_${unico()}`;
  await fsdb.collection("mail").doc(mailBbts).set({ to: ["alguem-bbts@example.com"], sessaoId: sid, delivery: { state: "PENDING" } });

  // --- Recusas com a sessão aberta e com o certificado em voo. ------------
  const exec = (extra) => ({ sessaoId: sid, confirmacao: true, motivo: "limpeza da sessão de teste", confirmarSlug: SLUG, ...extra });
  let sim = await adm("sessoes.excluir", { sessaoId: sid, simular: true }, T.admin);
  assert.equal(sim.podeExcluir, false);
  assert.deepEqual(sim.bloqueios.map((b) => b.motivo), ["status", "envios_em_curso"]);
  assert.equal(sim.bloqueios[0].mensagem, "Encerre a coleta antes de excluir a sessão.");
  let r = await falha("caixaAdmin", { acao: "sessoes.excluir", dados: exec() }, T.admin, "FAILED_PRECONDITION");
  assert.equal(r.details.motivo, "status");
  // A extensão pega o e-mail: agora ele também está "em entrega".
  await fsdb.collection("mail").doc(mailCert).set({ delivery: { state: "PROCESSING" } }, { merge: true });
  sim = await adm("sessoes.excluir", { sessaoId: sid, simular: true }, T.admin);
  assert.deepEqual(sim.bloqueios.map((b) => b.motivo), ["status", "envios_em_curso", "emails_em_curso"]);
  // O provedor aceita e a conferência do worker fecha o envio (accepted).
  await fsdb.collection("mail").doc(mailCert).set({ delivery: { state: "SUCCESS", info: { messageId: "<excluir@smtp.teste>" } } }, { merge: true });
  const conferir = emVoo.filaConferir.toMillis() + 1000;
  const aConferir = await fsdb.collection("caixa_envios").where("filaConferir", "<=", Timestamp.fromMillis(conferir)).get();
  assert.deepEqual(aConferir.docs.map((d) => d.id), [job.id], "a conferência só pode pegar o envio desta sessão");
  assert.equal((await fsdb.collection("caixa_envios").where("filaVence", "<=", Timestamp.fromMillis(conferir)).get()).size, 0);
  await envios.processarFila({ agora: new Date(conferir) });
  assert.equal((await job.ref.get()).get("status"), "accepted");
  // Mais um destinatário autorizado conclui: o envio dele fica agendado (na
  // fila), o que não bloqueia: a exclusão apaga e ele não sai mais.
  await participar(sid, esc, { nome: "Pessoa Na Fila", email: "excluir-fila@example.com", pontos });
  // O e-mail de teste entra em entrega no provedor.
  await fsdb.collection("mail").doc(teste.mailDocId).set({ delivery: { state: "PENDING" } }, { merge: true });

  // Uma cópia da sessão (duplicadaDe = sid) é outra sessão e fica.
  const dup = await adm("sessoes.duplicar", { sessaoId: sid }, T.admin);
  assert.equal(dup.duplicadaDe, sid);
  await adm("sessoes.transicionar", { sessaoId: sid, transicao: "encerrar" }, T.admin);
  sim = await adm("sessoes.excluir", { sessaoId: sid, simular: true }, T.admin);
  assert.deepEqual(sim.bloqueios.map((b) => b.motivo), ["emails_em_curso"]);
  assert.match(sim.bloqueios[0].mensagem, /Há 1 e-mail\(s\)/, "o doc do /bbts/ não conta");
  r = await falha("caixaAdmin", { acao: "sessoes.excluir", dados: exec() }, T.admin, "FAILED_PRECONDITION");
  assert.equal(r.details.motivo, "emails_em_curso");
  await fsdb.collection("mail").doc(teste.mailDocId).set({ delivery: { state: "SUCCESS", info: { messageId: "<teste@smtp.teste>" } } }, { merge: true });

  // --- Recusas de papel, confirmação, motivo e slug: nada é gravado. ------
  await falha("caixaAdmin", { acao: "sessoes.excluir", dados: { sessaoId: sid, simular: true } }, T.palestrante, "PERMISSION_DENIED");
  await falha("caixaAdmin", { acao: "sessoes.excluir", dados: exec() }, T.palestrante, "PERMISSION_DENIED");
  await falha("caixaAdmin", { acao: "sessoes.excluir", dados: exec() }, T.curioso, "PERMISSION_DENIED");
  r = await falha("caixaAdmin", { acao: "sessoes.excluir", dados: exec({ confirmacao: undefined }) }, T.admin, "FAILED_PRECONDITION");
  assert.equal(r.details.motivo, "confirmacao");
  r = await falha("caixaAdmin", { acao: "sessoes.excluir", dados: exec({ motivo: "x" }) }, T.admin, "INVALID_ARGUMENT");
  assert.equal(r.details.campo, "motivo");
  for (const errado of ["integracao-real", undefined]) {
    r = await falha("caixaAdmin", { acao: "sessoes.excluir", dados: exec({ confirmarSlug: errado }) }, T.admin, "FAILED_PRECONDITION");
    assert.equal(r.details.motivo, "confirmacao_slug");
    assert.equal(r.details.campo, "confirmarSlug");
  }
  await falha("caixaAdmin", { acao: "sessoes.excluir", dados: { sessaoId: "ses_naoexiste01", simular: true } }, T.admin, "NOT_FOUND");
  const aindaLa = (await fsdb.collection("caixa_sessoes").doc(sid).get()).data();
  assert.equal(aindaLa.status, "encerrada", "recusas não mudam a sessão");
  assert.equal(aindaLa.exclusao, undefined);

  // --- Simulação: confere com a contagem direta no Firestore. -------------
  sim = await adm("sessoes.excluir", { sessaoId: sid, simular: true }, T.admin);
  assert.equal(sim.simulacao, true);
  assert.deepEqual(sim.sessao, { id: sid, slug: SLUG, titulo: TITULO, status: "encerrada", demo: true, padrao: true });
  assert.equal(sim.emExclusao, false);
  assert.equal(sim.podeExcluir, true);
  assert.deepEqual(sim.bloqueios, []);
  assert.equal(sim.exigeAceitePerda, false, "sessão demo não pede o aceite da perda");
  assert.equal(sim.confirmarSlug, SLUG);
  const direto = await contarDaSessao(sid);
  assert.deepEqual(sim.contagens, direto);
  // 3 respostas e cadastros; 5 rascunhos (3 finalizados, 1 pendente, 1
  // solto); 2 envios (1 aceito, 1 na fila); 2 e-mails (teste e certificado).
  assert.deepEqual(direto, { submissoes: 3, submissoesValidas: 3, participantes: 3, rascunhos: 5, envios: 2, enviosNaFila: 1, mails: 2, apresentacoes: 2, apresentacoesAtivas: 1, agregado: 1, papeis: 1 });
  assert.equal(sim.total, 3 + 3 + 5 + 2 + 2 + 2 + 1);
  // Antes: a sessão aparece para todos os caminhos que depois não podem
  // mais achá-la (prova de que as conferências finais não passam à toa).
  const listaPal = await adm("sessoes.listar", {}, T.palestrante);
  assert.deepEqual(listaPal.map((x) => x.id).sort(), [T.sid, sid].sort());
  assert.ok((await adm("historico.listar", {}, T.admin)).some((x) => x.sessaoId === sid), "a encerrada entra no histórico");
  const antesSlug = await landing({ slug: SLUG });
  assert.equal(antesSlug.motivo, "encerrada");
  assert.equal(antesSlug.sessao.id, sid);
  assert.equal((await landing({})).sessao.id, sid, "a landing sem ?s= mostra a sessão padrão");

  // --- Foto do que não pode mudar. ----------------------------------------
  // Nada que recalcula agregado (painel, histórico) roda entre as duas fotos.
  const fotoAntes = await fotoForaDa(sid);
  assert.ok(fotoAntes[T.sid] && fotoAntes[T.sidDemo] && fotoAntes[dup.id], "a foto cobre a real, a demo e a cópia");
  const cfgAntes = (await fsdb.collection("caixa_config").doc("geral").get()).data();
  const auditoriaAntes = (await fsdb.collection("caixa_auditoria").select().get()).docs.map((d) => d.id);

  // --- Execução: repete enquanto o servidor disser que há mais. -----------
  // Slug com espaços e maiúsculas: a comparação é no servidor, com trim e
  // minúsculas. O motivo com e-mail sai redigido na auditoria.
  const motivo = "Limpeza da sessão de teste da integração, pedida por excluir-ok@example.com";
  const soma = { apresentacoes: 0, envios: 0, mails: 0, rascunhos: 0, participantes: 0, submissoes: 0, papeis: 0 };
  let ex;
  let voltas = 0;
  do {
    ex = await adm("sessoes.excluir", exec({ motivo, confirmarSlug: "  INTEGRACAO-EXCLUIR " }), T.admin);
    assert.equal(ex.simulacao, false);
    for (const k of Object.keys(soma)) soma[k] += ex.contagens[k] || 0;
    voltas++;
  } while (ex.haMais === true && voltas < 10);
  assert.equal(ex.concluida, true, `não concluiu em ${voltas} chamada(s): ${JSON.stringify(ex)}`);
  assert.equal(ex.excluida, true);
  assert.equal(ex.sessaoId, sid);
  assert.equal(ex.jaExcluida, undefined);
  assert.equal(ex.padraoLimpo, true);
  assert.equal(ex.papeisAjustados, 1);
  const c = sim.contagens;
  assert.deepEqual(soma, { apresentacoes: c.apresentacoes, envios: c.envios, mails: c.mails, rascunhos: c.rascunhos, participantes: c.participantes, submissoes: c.submissoes, papeis: c.papeis });
  assert.equal(ex.contagens.agregado, 1);
  assert.equal(ex.contagens.slugs, 1);

  // --- Nada da sessão sobrou. ---------------------------------------------
  const sref = fsdb.collection("caixa_sessoes").doc(sid);
  assert.equal((await sref.get()).exists, false, "doc da sessão apagado");
  // listCollections pega subcoleção órfã que o código nem conhece.
  assert.deepEqual((await sref.listCollections()).map((x) => x.id), [], "subcoleções órfãs");
  for (const col of ["caixa_rascunhos", "caixa_envios", "caixa_apresentacoes", "caixa_slugs"]) {
    assert.equal((await fsdb.collection(col).where("sessaoId", "==", sid).get()).size, 0, `sobrou em ${col}`);
  }
  const mailsResto = (await fsdb.collection("mail").where("sessaoId", "==", sid).select("sessaoId").get()).docs.map((d) => d.id);
  assert.deepEqual(mailsResto, [mailBbts], "só fica o e-mail de fora do /caixa/");
  assert.equal((await fsdb.collection("caixa_agregados").doc(sid).get()).exists, false, "agregado apagado");
  assert.equal((await fsdb.collection("caixa_slugs").doc(SLUG).get()).exists, false, "slug liberado");
  const papel = (await fsdb.collection("caixa_papeis").doc("uid-palestrante").get()).data();
  assert.deepEqual(papel.sessoes, [T.sid], "o papel perde só esta sessão");
  assert.equal(papel.papel, "palestrante");
  assert.equal(papel.ativo, true);
  const cfgDepois = (await fsdb.collection("caixa_config").doc("geral").get()).data();
  assert.equal(cfgDepois.sessaoPadrao, null, "sessão padrão limpa");
  const semPadrao = (x) => Object.fromEntries(Object.entries(x).filter(([k]) => !["sessaoPadrao", "atualizadoEm", "atualizadoPor"].includes(k)));
  assert.deepEqual(semPadrao(cfgDepois), semPadrao(cfgAntes), "o resto da configuração fica");

  // --- O resto ficou igual. -----------------------------------------------
  const fotoDepois = await fotoForaDa(sid);
  assert.deepEqual(Object.keys(fotoDepois).sort(), Object.keys(fotoAntes).sort());
  for (const k of Object.keys(fotoAntes)) assert.equal(fotoDepois[k], fotoAntes[k], `mudou: ${k}`);
  const auditoriaDepois = new Set((await fsdb.collection("caixa_auditoria").select().get()).docs.map((d) => d.id));
  assert.ok(auditoriaAntes.every((id) => auditoriaDepois.has(id)), "a trilha antiga fica");

  // --- A sessão sumiu para todos os caminhos. -----------------------------
  await falha("caixaPainel", { sessaoId: sid, token: tokenTelao }, null, "PERMISSION_DENIED");
  await falha("caixaPainel", { sessaoId: sid }, T.admin, "NOT_FOUND");
  await falha("caixaPainel", { sessaoId: sid }, T.palestrante, "PERMISSION_DENIED");
  await falha("caixaAdmin", { acao: "sessoes.obter", dados: { sessaoId: sid } }, T.admin, "NOT_FOUND");
  const lista = await adm("sessoes.listar", {}, T.admin);
  assert.ok(!lista.some((x) => x.id === sid), "fora da lista");
  assert.ok(lista.some((x) => x.id === dup.id), "a cópia fica na lista");
  assert.deepEqual((await adm("sessoes.listar", {}, T.palestrante)).map((x) => x.id), [T.sid]);
  assert.ok(!(await adm("historico.listar", {}, T.admin)).some((x) => x.sessaoId === sid), "fora do histórico");
  await falha("caixaRascunhoObter", { token: pendente.token }, null, "NOT_FOUND");
  await dormir(3200); // cache da landing: 3 s
  assert.deepEqual(await landing({ slug: SLUG }), { disponivel: false, motivo: "indisponivel" });
  assert.deepEqual(await landing({}), { disponivel: false, motivo: "indisponivel" }, "sem sessão padrão até outra ser escolhida");

  // --- Auditoria: início e conclusão, simulações e negações, sem PII. -----
  const aud = (await adm("auditoria.listar", { limite: 200 }, T.admin)).filter((x) => x.acao === "sessoes.excluir");
  const daSessao = aud.filter((x) => x.resultado === "ok" && x.entidade && x.entidade.id === sid);
  const inicio = daSessao.filter((x) => x.detalhes && x.detalhes.fase === "inicio");
  const concluida = daSessao.filter((x) => x.detalhes && x.detalhes.fase === "concluida");
  assert.equal(inicio.length, 1);
  assert.equal(concluida.length, 1);
  assert.deepEqual(inicio[0].detalhes.previstos, sim.contagens);
  assert.equal(inicio[0].detalhes.statusAnterior, "encerrada");
  assert.equal(inicio[0].detalhes.padrao, true);
  const fim = concluida[0];
  assert.equal(fim.detalhes.statusAnterior, "encerrada");
  assert.equal(fim.detalhes.slug, SLUG);
  assert.equal(fim.detalhes.titulo, TITULO);
  assert.equal(fim.detalhes.demo, true);
  assert.equal(fim.detalhes.padraoLimpo, true);
  if (voltas === 1) assert.deepEqual(fim.detalhes.contagens, ex.contagens);
  assert.match(fim.motivo, /\[e-mail omitido\]/);
  assert.ok(daSessao.some((x) => x.detalhes && x.detalhes.simulacao === true), "simulação auditada como leitura");
  assert.ok(aud.some((x) => x.resultado === "negado"), "negações registradas");
  const jsonAud = JSON.stringify(aud);
  const proibidos = ["@example.com", "Pessoa ", teste.mailDocId, mailCert, mailBbts, tokenTelao, job.get("codigo"), cripto.hmacEmail("excluir-ok@example.com")];
  for (const w of proibidos) assert.equal(jsonAud.includes(w), false, `"${w}" na auditoria da exclusão`);

  // --- O slug fica livre; repetir a exclusão não acha a sessão. -----------
  const novo = await adm("sessoes.criar", { titulo: "Integração — slug reaproveitado", slug: SLUG, data: "2026-12-11", demo: true }, T.admin);
  assert.notEqual(novo.id, sid);
  await falha("caixaAdmin", { acao: "sessoes.excluir", dados: exec({ motivo }) }, T.admin, "NOT_FOUND");
  await falha("caixaAdmin", { acao: "sessoes.excluir", dados: { sessaoId: sid, simular: true } }, T.admin, "NOT_FOUND");
  // Devolve a sessão padrão à real, como os passos anteriores a deixaram.
  await adm("config.salvar", { sessaoPadrao: T.sid }, T.admin);
  assert.equal((await adm("config.obter", {}, T.admin)).sessaoPadrao, T.sid);
});

console.log(`\n${passos - falhas.length}/${passos} passos ok`);
if (falhas.length) {
  console.log("Falhas:");
  for (const f of falhas) console.log(` - ${f.nome}: ${f.e && f.e.message}`);
  process.exit(1);
}
process.exit(0);
