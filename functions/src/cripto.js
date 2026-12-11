"use strict";

/**
 * Criptografia dos dados pessoais do /caixa/.
 *
 * - Nome e e-mail ficam cifrados em repouso (AES-256-GCM, autenticado: um
 *   texto adulterado não decifra em silêncio, falha).
 * - A unicidade "um envio por e-mail por sessão" usa HMAC-SHA256 com chave
 *   secreta do e-mail normalizado. Um hash simples (sha256 do e-mail) seria
 *   revertido por dicionário; a HMAC sem a chave não.
 * - Tokens de rascunho e de projeção só existem no navegador; o banco guarda
 *   o sha256 deles, então um vazamento do banco não abre rascunhos.
 */

const crypto = require("node:crypto");
const { CHAVE_DADOS, CHAVE_HMAC } = require("./config");
const { normalizarEspacos } = require("./util");

// Cache das chaves decodificadas, indexado pelo texto bruto: se o segredo
// mudar entre execuções (rotação), a chave nova é carregada.
const _cache = new Map();

function chaveDe(param, nome) {
  let bruto = "";
  try {
    bruto = param.value();
  } catch (_) {
    bruto = process.env[nome] || "";
  }
  bruto = String(bruto || "").trim();
  if (_cache.has(bruto)) return _cache.get(bruto);
  const buf = Buffer.from(bruto, "base64");
  if (buf.length !== 32) {
    // Mensagem sem o valor: logs não podem conter segredo.
    throw new Error(`Segredo ${nome} ausente ou com tamanho inválido (esperado 32 bytes em base64).`);
  }
  _cache.set(bruto, buf);
  return buf;
}

const chaveDados = () => chaveDe(CHAVE_DADOS, "CAIXA_CHAVE_DADOS");
const chaveHmac = () => chaveDe(CHAVE_HMAC, "CAIXA_CHAVE_HMAC");

// ---------------------------------------------------------------------------
// E-mail
// ---------------------------------------------------------------------------

// Caracteres invisíveis de formato (U+200B, U+200C, U+200D, U+2060, U+FEFF,
// hífen suave…): chegam ao colar o endereço de outro app e não entregam.
const RE_FORMATO = /\p{Cf}/gu;

/**
 * E-mail como será guardado e usado no envio: sem caracteres invisíveis de
 * formato e sem espaços nas pontas; mantém a caixa digitada.
 */
function limparEmail(e) {
  return String(e == null ? "" : e).replace(RE_FORMATO, "").trim();
}

/** limparEmail + minúsculas. Não remove pontos nem sufixo "+" (PRD RF-02). */
function normalizarEmail(e) {
  return limparEmail(e).toLowerCase();
}

// Validação sintática (PRD RF-02, A03), sem pretender cobrir toda a RFC:
// recusa os erros de digitação que não entregam — ponto inicial, final ou
// duplo; vírgula ou ponto e vírgula; rótulo de domínio vazio ou com hífen
// na ponta. Pontos internos, sufixo "+", acentos e domínios IDN passam.
const RE_LOCAL = /^[^\s@".,;:<>()[\]\\]+(?:\.[^\s@".,;:<>()[\]\\]+)*$/u;
const RE_ROTULO = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;
const RE_TLD = /^(?:\p{L}{2,}|xn--[a-z0-9-]{2,59})$/u;

function validarEmail(e) {
  const n = normalizarEmail(e);
  if (!n || n.length > 254) return false;
  const at = n.indexOf("@");
  if (at < 1 || at !== n.lastIndexOf("@")) return false;
  const local = n.slice(0, at);
  const rotulos = n.slice(at + 1).split(".");
  if (local.length > 64 || !RE_LOCAL.test(local)) return false;
  if (rotulos.length < 2 || !rotulos.every((r) => RE_ROTULO.test(r))) return false;
  return RE_TLD.test(rotulos[rotulos.length - 1]);
}

// Invisíveis que o certificado descarta (INVISIVEIS e limparTexto em
// src/pdf/certificado.js, que não é importado aqui para não carregar o
// pdf-lib nas funções públicas): larguras zero, marcas bidi, U+2060, BOM e
// seletores de variação; os controles C1 viram espaço.
const INVISIVEIS = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}]/gu;

/**
 * Nome: 2–150 caracteres após normalizar espaços; Unicode; sem exigir
 * sobrenome. O mínimo e a letra obrigatória contam só o que é visível: "A"
 * mais um invisível passava aqui e o gerador do certificado recusava o nome
 * no worker, depois de quatro tentativas (o teste "cripto: nome aceito é
 * nome que o certificado aceita" confere os dois lados).
 */
function validarNome(nome) {
  const n = normalizarEspacos(nome);
  if (Array.from(n).length > 150) return false; // conta caracteres, não unidades UTF-16
  const visivel = normalizarEspacos(n.replace(/[\u0080-\u009f]/g, " ").replace(INVISIVEIS, ""));
  if (Array.from(visivel).length < 2) return false;
  // Precisa ter ao menos uma letra (de qualquer alfabeto).
  return /\p{L}/u.test(visivel);
}

function hmacEmail(email) {
  return crypto.createHmac("sha256", chaveHmac()).update(normalizarEmail(email), "utf8").digest("hex");
}

/** "ana.silva@x.com" → "a•••@x.com" (para telas de suporte, nunca o e-mail inteiro). */
function mascararEmail(email) {
  const n = normalizarEmail(email);
  const at = n.lastIndexOf("@");
  if (at < 1) return "•••";
  return `${Array.from(n)[0]}•••${n.slice(at)}`;
}

/** "Ana Maria Silva" → "A•• M•• S••" (confirma a pessoa sem expor o nome). */
function mascararNome(nome) {
  const n = normalizarEspacos(nome);
  if (!n) return "";
  return n
    .split(" ")
    .map((p) => `${Array.from(p)[0]}••`)
    .join(" ");
}

// ---------------------------------------------------------------------------
// AES-256-GCM
// ---------------------------------------------------------------------------

/** → "v1.<iv b64>.<tag b64>.<ct b64>" (o prefixo de versão permite rotação). */
function cifrar(texto) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", chaveDados(), iv);
  const ct = Buffer.concat([c.update(String(texto), "utf8"), c.final()]);
  const tag = c.getAuthTag();
  return `v1.${iv.toString("base64")}.${tag.toString("base64")}.${ct.toString("base64")}`;
}

function decifrar(str) {
  const partes = String(str || "").split(".");
  if (partes.length !== 4 || partes[0] !== "v1") throw new Error("Cifra em formato desconhecido.");
  const [, ivB, tagB, ctB] = partes;
  const d = crypto.createDecipheriv("aes-256-gcm", chaveDados(), Buffer.from(ivB, "base64"));
  d.setAuthTag(Buffer.from(tagB, "base64"));
  return Buffer.concat([d.update(Buffer.from(ctB, "base64")), d.final()]).toString("utf8");
}

function cifrarJson(obj) {
  return cifrar(JSON.stringify(obj));
}

function decifrarJson(str) {
  return JSON.parse(decifrar(str));
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

/** 32 bytes aleatórios em base64url (43 caracteres). */
function novoToken() {
  return crypto.randomBytes(32).toString("base64url");
}

const RE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
function tokenValido(t) {
  return typeof t === "string" && RE_TOKEN.test(t);
}

function hashToken(t) {
  return crypto.createHash("sha256").update(String(t), "utf8").digest("hex");
}

/** Gera um par de chaves de teste (base64 de 32 bytes) — usado só em testes. */
function gerarChaveBase64() {
  return crypto.randomBytes(32).toString("base64");
}

module.exports = {
  limparEmail,
  normalizarEmail,
  validarEmail,
  validarNome,
  hmacEmail,
  mascararEmail,
  mascararNome,
  cifrar,
  decifrar,
  cifrarJson,
  decifrarJson,
  novoToken,
  tokenValido,
  hashToken,
  gerarChaveBase64,
};
