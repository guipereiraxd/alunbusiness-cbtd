"use strict";

/**
 * Utilidades compartilhadas do servidor: acesso ao Firestore, ids, erros
 * padronizados, datas e pequenos validadores de texto.
 *
 * Nada aqui conhece regra de negócio; por isso pode ser testado sem emulador.
 */

const crypto = require("node:crypto");
const { HttpsError } = require("firebase-functions/v2/https");

// ---------------------------------------------------------------------------
// Firestore (inicialização preguiçosa: o import de firebase-admin custa caro
// no cold start e nem toda função precisa dele no mesmo instante).
// ---------------------------------------------------------------------------

let _db = null;
let _fs = null;

function fs() {
  if (!_fs) _fs = require("firebase-admin/firestore");
  return _fs;
}

function db() {
  if (_db) return _db;
  const { getApps, initializeApp } = require("firebase-admin/app");
  // Confere o app PADRÃO, não "algum app": para validar o login das
  // chamadas autenticadas (admin, telão), o firebase-functions cria um app
  // nomeado ("__FIREBASE_FUNCTIONS_SDK__") quando o padrão ainda não existe,
  // e getFirestore() sem argumento exige o padrão. No emulador esse app
  // nomeado não aparece (ver test/app-padrao.test.js).
  if (!getApps().some((a) => a.name === "[DEFAULT]")) initializeApp();
  _db = fs().getFirestore();
  return _db;
}

// Permite que testes injetem um banco falso ou o do emulador.
function definirDb(novo) {
  _db = novo;
}

function Timestamp() {
  return fs().Timestamp;
}

function FieldValue() {
  return fs().FieldValue;
}

function ts(dataOuMs) {
  const ms = dataOuMs instanceof Date ? dataOuMs.getTime() : Number(dataOuMs);
  return Timestamp().fromMillis(ms);
}

function agoraTs(agora) {
  return ts(agora instanceof Date ? agora : agora ? new Date(agora) : new Date());
}

/** Converte Timestamp/Date/ms em milissegundos; null se não der. */
function ms(v) {
  if (v == null) return null;
  if (typeof v === "number") return v;
  if (v instanceof Date) return v.getTime();
  if (typeof v.toMillis === "function") return v.toMillis();
  if (typeof v._seconds === "number") return v._seconds * 1000 + Math.floor((v._nanoseconds || 0) / 1e6);
  return null;
}

function iso(v) {
  const m = ms(v);
  return m == null ? null : new Date(m).toISOString();
}

/**
 * Prepara um objeto do Firestore para sair por uma callable: Timestamps viram
 * ISO (senão chegam ao navegador como {_seconds,_nanoseconds}).
 */
function serializar(v) {
  if (v == null) return v;
  if (Array.isArray(v)) return v.map(serializar);
  if (typeof v === "object") {
    if (typeof v.toMillis === "function" && typeof v.toDate === "function") return iso(v);
    if (v instanceof Date) return v.toISOString();
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = serializar(val);
    return out;
  }
  return v;
}

// ---------------------------------------------------------------------------
// Ids e códigos aleatórios.
// Alfabeto base32 minúsculo sem caracteres ambíguos (sem i, l, o, 0, 1):
// ids aparecem em telas do admin e às vezes são ditados por telefone.
// ---------------------------------------------------------------------------

const ALFABETO = "abcdefghjkmnpqrstuvwxyz23456789";
const ALFABETO_MAIUSC = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function aleatorio(n, alfabeto = ALFABETO) {
  let s = "";
  for (let i = 0; i < n; i++) s += alfabeto[crypto.randomInt(alfabeto.length)];
  return s;
}

function novoId(prefixo, n = 10) {
  return `${prefixo}_${aleatorio(n)}`;
}

/** Código do certificado, legível e sem ambiguidade: CX-XXXX-XXXX. */
function codigoCertificado() {
  return `CX-${aleatorio(4, ALFABETO_MAIUSC)}-${aleatorio(4, ALFABETO_MAIUSC)}`;
}

/** Referência opaca devolvida ao participante (não revela nada). */
function refOpaca() {
  return aleatorio(8);
}

/** Fisher–Yates com crypto.randomInt (Math.random não serve para sorteio). */
function embaralhar(lista) {
  const a = lista.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Letras de código anônimo: A..Z, depois AA, AB… (sessões com +26 escolas). */
function letraCodigo(i) {
  let n = i;
  let s = "";
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

// ---------------------------------------------------------------------------
// Erros. Mensagens públicas são genéricas de propósito (PRD §14: não enumerar
// participantes, não revelar respostas).
// ---------------------------------------------------------------------------

const MSG = {
  invalido: "Dados inválidos. Revise as informações e tente novamente.",
  naoAutenticado: "Faça login para continuar.",
  semPermissao: "Você não tem permissão para esta ação.",
  duplicado: "Não foi possível concluir este envio. Procure o facilitador.",
  encerrada: "Esta edição do diagnóstico está encerrada.",
  indisponivel: "Este diagnóstico não está disponível no momento.",
  limite: "Muitas tentativas em pouco tempo. Aguarde alguns instantes e tente novamente.",
  servico: "Serviço temporariamente indisponível. Tente novamente em instantes.",
  naoEncontrado: "Não encontramos este diagnóstico em andamento. Comece novamente.",
  conflito: "Seu progresso foi atualizado em outra aba ou dispositivo.",
  interno: "Ocorreu um erro inesperado. Tente novamente.",
};

function erro(codigo, mensagem, detalhes) {
  return new HttpsError(codigo, mensagem || MSG.invalido, detalhes);
}

// ---------------------------------------------------------------------------
// Texto.
// ---------------------------------------------------------------------------

/** NFC + espaços colapsados + trim. Preserva acentos e nomes compostos. */
function normalizarEspacos(s) {
  return String(s == null ? "" : s)
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Chave de comparação: sem acento, sem caixa, espaços colapsados. */
function chaveComparacao(s) {
  return normalizarEspacos(s)
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

/** Texto opcional limitado (descrições, motivos, assinaturas). */
function textoLimpo(v, max = 500, { multilinha = false } = {}) {
  if (v == null) return "";
  let s = String(v).normalize("NFC");
  if (multilinha) {
    s = s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ");
    s = s
      .split("\n")
      .map((l) => l.replace(/[ \t]+/g, " ").trim())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  } else {
    s = normalizarEspacos(s);
  }
  return s.length > max ? s.slice(0, max) : s;
}

function primeiroNome(nome) {
  const n = normalizarEspacos(nome);
  return n ? n.split(" ")[0] : "";
}

// Endereço de e-mail solto num texto livre (motivo digitado, erro do SMTP).
const RE_EMAIL_SOLTO = /[^\s@<>()"',;:\[\]]+@[^\s@<>()"',;:\[\]]+\.[^\s@<>()"',;:\[\]]+/g;

/**
 * Troca e-mails inteiros por "[e-mail omitido]" e mantém as máscaras
 * ("a•••@x.com"). Usado onde texto livre fica guardado fora de
 * participantes/rascunhos: auditoria, motivos e erros de entrega.
 */
function redigirEmails(v, max = 500) {
  if (v == null) return v;
  return String(v)
    .replace(RE_EMAIL_SOLTO, (m) => (m.includes("•") ? m : "[e-mail omitido]"))
    .slice(0, max);
}

const RE_SLUG = /^[a-z0-9](?:[a-z0-9-]{1,58}[a-z0-9])$/;
function slugValido(s) {
  return typeof s === "string" && RE_SLUG.test(s) && !s.includes("--");
}

function slugDe(texto) {
  return chaveComparacao(texto)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50)
    .replace(/-+$/g, "");
}

/** "AAAA-MM-DD" válida de verdade (rejeita 2026-02-31). */
function dataValida(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [a, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(a, m - 1, d));
  return dt.getUTCFullYear() === a && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** "2026-12-08" → "8 de dezembro de 2026" (texto do certificado). */
function dataPorExtenso(s) {
  if (!dataValida(s)) return "";
  const [a, m, d] = s.split("-").map(Number);
  return new Intl.DateTimeFormat("pt-BR", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(a, m - 1, d)));
}

// ---------------------------------------------------------------------------
// CSV de importação de escolas (`;` ou `,`, aspas duplas opcionais).
// ---------------------------------------------------------------------------

function detectarSeparador(linha) {
  const pv = (linha.match(/;/g) || []).length;
  const vg = (linha.match(/,/g) || []).length;
  return pv >= vg && pv > 0 ? ";" : vg > 0 ? "," : ";";
}

function lerLinhaCsv(linha, sep) {
  const out = [];
  let atual = "";
  let aspas = false;
  for (let i = 0; i < linha.length; i++) {
    const c = linha[i];
    if (aspas) {
      if (c === '"' && linha[i + 1] === '"') {
        atual += '"';
        i++;
      } else if (c === '"') {
        aspas = false;
      } else {
        atual += c;
      }
    } else if (c === '"') {
      aspas = true;
    } else if (c === sep) {
      out.push(atual);
      atual = "";
    } else {
      atual += c;
    }
  }
  out.push(atual);
  return out;
}

/** → { separador, linhas: [[campo…]…] } sem linhas vazias, sem BOM. */
function lerCsv(texto) {
  const limpo = String(texto || "").replace(/^﻿/, "");
  const brutas = limpo.split(/\r\n|\n|\r/);
  const primeira = brutas.find((l) => l.trim()) || "";
  const sep = detectarSeparador(primeira);
  const linhas = [];
  brutas.forEach((l, i) => {
    if (!l.trim()) return;
    linhas.push({ numero: i + 1, campos: lerLinhaCsv(l, sep) });
  });
  return { separador: sep, linhas };
}

// ---------------------------------------------------------------------------
// Leituras comuns (usadas por público, painel, admin e worker).
// ---------------------------------------------------------------------------

const CONFIG_PADRAO = Object.freeze({ sessaoPadrao: null, pausaEnvios: false });

async function lerConfig(tx) {
  const { COL } = require("./config");
  const ref = db().collection(COL.config).doc("geral");
  const snap = tx ? await tx.get(ref) : await ref.get();
  return snap.exists ? { ...CONFIG_PADRAO, ...snap.data() } : { ...CONFIG_PADRAO };
}

/** → dados da sessão com `id`, ou null. */
async function lerSessao(sessaoId, tx) {
  const { COL } = require("./config");
  if (typeof sessaoId !== "string" || !/^ses_[a-z0-9]{6,20}$/.test(sessaoId)) return null;
  const ref = db().collection(COL.sessoes).doc(sessaoId);
  const snap = tx ? await tx.get(ref) : await ref.get();
  return snap.exists ? { id: snap.id, ...snap.data() } : null;
}

module.exports = {
  lerConfig,
  lerSessao,
  db,
  definirDb,
  fs,
  Timestamp,
  FieldValue,
  ts,
  agoraTs,
  ms,
  iso,
  serializar,
  ALFABETO,
  aleatorio,
  novoId,
  codigoCertificado,
  refOpaca,
  embaralhar,
  letraCodigo,
  MSG,
  erro,
  normalizarEspacos,
  chaveComparacao,
  textoLimpo,
  primeiroNome,
  RE_EMAIL_SOLTO,
  redigirEmails,
  slugValido,
  slugDe,
  dataValida,
  dataPorExtenso,
  lerCsv,
};
