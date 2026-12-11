"use strict";

/**
 * Worker de entrega do certificado e manutenção diária.
 *
 * Por que um worker agendado e não um timer: o atraso (por sessão, padrão de
 * 1 min; ver POLITICA.atrasoCertificadoPadraoMin) precisa sobreviver a abas
 * fechadas, quedas e reinícios (PRD RF-08). O job nasce na
 * MESMA transação da submissão (caixa_envios/{submissaoId}) e este worker,
 * a cada minuto, reivindica os vencidos com lease, gera o PDF em memória e
 * grava um documento em `mail` — a extensão Trigger Email faz o SMTP.
 *
 * Máquina de estados (DESIGN §6.4):
 *   scheduled|retry_wait → processing → generated → sending → accepted
 *   sending → bounced (erro permanente) | retry_wait (transitório) | failed
 *          | unknown_delivery (30 min sem retorno: para e espera decisão humana)
 *   qualquer pendente → cancelled (admin/suporte, titular excluído ou
 *          demonstração com o certificado pendente)
 *   failed|bounced|unknown_delivery|accepted → scheduled (reenvio manual)
 * `delivered` só existiria com webhook do provedor; com SMTP pela extensão o
 * fim do caminho feliz é `accepted` (aceito pelo servidor SMTP ≠ entregue).
 *
 * Filas sem índice composto: `filaVence` existe só enquanto o item está em
 * scheduled/retry_wait e `filaConferir` só enquanto está em sending; cada
 * consulta usa um campo só.
 */

const crypto = require("node:crypto");
const logger = require("firebase-functions/logger");
const { COL, POLITICA, marcaCaixaDisponivel } = require("./config");
const { db, ts, ms, agoraTs, aleatorio, lerConfig, lerSessao, dataPorExtenso, redigirEmails, FieldValue } = require("./util");
const cripto = require("./cripto");
// Saudação: a mesma regra testada em pdf/email.js ("MARIA" → "Maria"). O
// módulo não tem dependências, então não carrega pdf-lib.
const { primeiroNome } = require("./pdf/email");
const { pendenciasEnvioDemo, NOTA_DEMO_PENDENTE } = require("./prontidao");

const ESTADOS = [
  "scheduled",
  "processing",
  "generated",
  "sending",
  "accepted",
  "delivered",
  "retry_wait",
  "failed",
  "bounced",
  "cancelled",
  "unknown_delivery",
];

const TRANSICOES = {
  scheduled: ["processing", "cancelled"],
  retry_wait: ["processing", "cancelled"],
  processing: ["generated", "scheduled", "retry_wait", "failed", "cancelled"],
  generated: ["sending", "scheduled", "retry_wait", "failed", "cancelled"],
  sending: ["accepted", "bounced", "retry_wait", "failed", "unknown_delivery"],
  accepted: ["delivered", "scheduled"],
  failed: ["scheduled"],
  bounced: ["scheduled"],
  unknown_delivery: ["scheduled"],
  cancelled: [],
  delivered: [],
};

const PENDENTES = ["scheduled", "retry_wait", "processing", "generated"];
const REENVIAVEIS = ["failed", "bounced", "unknown_delivery", "accepted"];

const NAO_ENCONTRADO = 5; // código gRPC NOT_FOUND do Firestore

/** O documento sumiu entre a leitura e a escrita (ex.: sessão excluída no meio). */
function naoEncontrado(err) {
  return !!err && err.code === NAO_ENCONTRADO;
}

function podeTransicionar(de, para) {
  return Array.isArray(TRANSICOES[de]) && TRANSICOES[de].includes(para);
}

function nomeMailDoc(submissaoId, tentativa) {
  return `caixa_${submissaoId}_t${tentativa}`;
}

/** Acrescenta ao histórico mantendo só os últimos N itens (doc não cresce sem fim). */
function comHistorico(historico, item, max = POLITICA.historicoMax) {
  const h = Array.isArray(historico) ? historico.slice() : [];
  h.push(item);
  return h.length > max ? h.slice(h.length - max) : h;
}

/**
 * Primeiro código SMTP do texto: código de resposta (421, 550…) ou, na falta,
 * código estendido (4.7.0, 5.1.1…). Só a classe importa ("4" ou "5"). Exige
 * separador antes do número para não pegar o "500" de "4.7.500" nem pedaços
 * de IP ou porta.
 */
function classeSmtp(s) {
  const r = /(?:^|[\s:=(\[])([2-5])\d\d(?=[\s-]|$)/.exec(s);
  if (r) return r[1];
  const x = /(?:^|[\s:=(\[-])([245])\.\d{1,3}\.\d{1,3}(?![.\d])/.exec(s);
  return x ? x[1] : null;
}

/**
 * Erro da extensão → "permanente" (não repete) ou "transitorio" (repete com
 * backoff). Só é permanente o que é do DESTINATÁRIO (PRD RF-08):
 * - autenticação, cota/limite do remetente (5.4.5 do Gmail), excesso de
 *   conexões, saudação recusada e falhas de rede são problema nosso ou
 *   passageiro: transitórios, para não marcar todo mundo como bounce;
 * - código 4xx (ou 4.x.x) é falha temporária por definição do SMTP, mesmo
 *   que o texto diga "rejected" ou "invalid";
 * - 5xx (ou 5.x.x) e recusas explícitas do endereço são permanentes.
 */
function classificarErro(mensagem) {
  const s = String(mensagem || "");
  if (/EAUTH|auth|login|credential|\b53[045]\b/i.test(s)) return "transitorio";
  if (
    /\b5\.4\.5\b|daily user sending|sending (limit|quota)|limit exceeded|rate limit|too many|try again|greeting|EPROTOCOL|ECONNECTION|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ESOCKET|EDNS/i.test(s)
  ) {
    return "transitorio";
  }
  const classe = classeSmtp(s);
  if (classe === "4") return "transitorio";
  if (classe === "5") return "permanente";
  if (/no recipients|invalid (recipient|address|mailbox)|not a valid rfc|user unknown|no such user|mailbox unavailable|recipient address rejected/i.test(s)) {
    return "permanente";
  }
  return "transitorio";
}

/**
 * Índice da tentativa dentro do ciclo atual (0 = primeiro envio). O reenvio
 * manual abre um ciclo novo (cicloInicio = tentativa nova), então ganha de
 * novo as 4 retentativas automáticas.
 */
function indiceNoCiclo(envio) {
  const t = Number.isInteger(envio.tentativa) ? envio.tentativa : 1;
  const c = Number.isInteger(envio.cicloInicio) ? envio.cicloInicio : 1;
  return Math.max(0, t - c);
}

/** → { para:"retry_wait", atrasoMs } ou { para:"failed" } após a falha da tentativa atual. */
function decidirRetentativa(envio, jitterMs = 0) {
  const i = indiceNoCiclo(envio);
  const tabela = POLITICA.retentativasMin;
  if (i >= tabela.length) return { para: "failed" };
  return { para: "retry_wait", atrasoMs: tabela[i] * 60 * 1000 + Math.max(0, Math.min(jitterMs, POLITICA.jitterMaxMs)) };
}

function podeReivindicar(envio, agoraMs) {
  if (!envio || !["scheduled", "retry_wait"].includes(envio.status)) return false;
  const vence = ms(envio.filaVence);
  if (vence == null || vence > agoraMs) return false;
  const lease = ms(envio.leaseAte);
  return lease == null || lease < agoraMs;
}

/**
 * Decide o que fazer com um envio em "sending" olhando o doc de `mail`.
 * Função pura → { para: estado|null, ... } (para=null: continua esperando).
 */
function decidirConferencia({ envio, mail, agoraMs, jitterMs = 0 }) {
  const enviadoMs = ms(envio.enviadoEm);
  const estourou = enviadoMs != null && agoraMs - enviadoMs > POLITICA.semRespostaMin * 60 * 1000;
  const delivery = mail && mail.delivery;
  const estado = delivery && delivery.state;

  if (estado === "SUCCESS") {
    const info = delivery.info || {};
    return { para: "accepted", messageId: info.messageId || null, nota: "aceito pelo servidor SMTP" };
  }
  if (estado === "ERROR") {
    // Classifica pelo texto cru, mas guarda redigido: recusas SMTP costumam
    // repetir o endereço do destinatário, e o envio não guarda PII em claro.
    const cru = String(delivery.error || "erro sem descrição");
    const msg = redigirEmails(cru, 300);
    // A extensão abandonou a tentativa no meio (lease vencido): o e-mail pode
    // ou não ter saído. Repetir sozinho poderia duplicar; decisão humana.
    if (/lease expired/i.test(cru)) return { para: "unknown_delivery", erro: msg, nota: "provedor abandonou a tentativa: entrega incerta" };
    if (classificarErro(cru) === "permanente") return { para: "bounced", erro: msg, nota: "erro permanente" };
    const r = decidirRetentativa(envio, jitterMs);
    if (r.para === "failed") return { para: "failed", erro: msg, nota: "retentativas esgotadas" };
    return { para: "retry_wait", erro: msg, filaVenceMs: agoraMs + r.atrasoMs, nota: "erro transitório" };
  }
  // PENDING / PROCESSING / RETRY / sem delivery / doc ausente
  if (estourou) return { para: "unknown_delivery", nota: "sem confirmação do provedor em 30 min" };
  return { para: null, filaConferirMs: agoraMs + POLITICA.conferirAposMin * 60 * 1000 };
}

/**
 * Tentativa da extensão Trigger Email que ninguém vai concluir. Função pura.
 * A extensão marca PROCESSING com lease de 60 s e só grava o resultado no
 * fim; o doc só sai de PROCESSING com lease vencido se for gravado de novo,
 * e o /caixa/ nunca regrava um doc de `mail`. Abandonada:
 * - PROCESSING com lease vencido há mais de 5 min;
 * - PENDING parado há mais de POLITICA.semRespostaMin, contado de
 *   delivery.startTime ou, na falta dele, de `criadoEm` (quando informado).
 * RETRY e estado sem carimbo de tempo contam como em andamento: o RETRY é
 * pedido à mão (o /caixa/ nunca o grava), e nenhum campo de `delivery` diz
 * quando; o startTime é o da primeira tentativa.
 * Usada por envios.reenviar (sem criadoEm) e pela exclusão de sessão
 * (src/admin.js).
 */
function mailAbandonado(delivery, agoraMs, criadoEm = null) {
  const estado = delivery && delivery.state;
  if (estado === "PROCESSING") {
    const leaseMs = ms(delivery.leaseExpireTime);
    return leaseMs != null && agoraMs - leaseMs > 5 * 60 * 1000;
  }
  if (estado === "PENDING") {
    const inicioMs = ms(delivery.startTime) ?? ms(criadoEm);
    return inicioMs != null && agoraMs - inicioMs > POLITICA.semRespostaMin * 60 * 1000;
  }
  return false;
}

/** Dias até apagar os docs de `mail` de um envio que chegou a este estado (null: não agenda). */
function prazoLimpezaDias(estado) {
  if (estado === "accepted" || estado === "bounced" || estado === "failed") return POLITICA.limparMailAposDias;
  if (estado === "unknown_delivery") return POLITICA.limparMailIncertoDias;
  return null;
}

/** Lease vencido em processing/generated: o e-mail chegou a ser gravado? */
function decidirLeaseVencido({ mailExiste }) {
  return mailExiste ? { para: "sending" } : { para: "scheduled" };
}

/** Remove CR/LF e aspas de nome de remetente (evita injeção de cabeçalho). */
function nomeRemetenteSeguro(nome) {
  return String(nome || "")
    .replace(/[\r\n"<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

/** Documento para a extensão Trigger Email (DESIGN §8). */
function montarDocMail({ email, sessao, envio, mensagem, pdfBase64, nomeArquivo, agora }) {
  const cfg = (sessao && sessao.email) || {};
  const doc = {
    to: [email],
    message: {
      subject: mensagem.subject,
      text: mensagem.text,
      html: mensagem.html,
      attachments: [
        {
          filename: nomeArquivo || `Certificado_CAIXA_${envio.codigo}.pdf`,
          content: pdfBase64,
          encoding: "base64",
          contentType: "application/pdf",
        },
      ],
    },
    origem: "caixa_certificado",
    sessaoId: envio.sessaoId,
    envioId: envio.submissaoId || envio.id,
    criadoEm: agora,
  };
  if (cfg.from) {
    const nome = nomeRemetenteSeguro(cfg.remetenteNome);
    doc.from = nome ? `"${nome}" <${cfg.from}>` : cfg.from;
  }
  if (cfg.replyTo) doc.replyTo = cfg.replyTo;
  return doc;
}

// ---------------------------------------------------------------------------
// Dependências pesadas (pdf-lib) só quando necessárias e substituíveis em teste.
// ---------------------------------------------------------------------------

function depsPadrao() {
  return {
    gerarCertificado: (...a) => require("./pdf/certificado").gerarCertificado(...a),
    montarEmail: (...a) => require("./pdf/email").montarEmail(...a),
    nomeArquivo: (codigo) => {
      try {
        const f = require("./pdf/certificado").nomeArquivoCertificado;
        if (typeof f === "function") return f(codigo);
      } catch (_) {
        /* usa o padrão abaixo */
      }
      return `Certificado_CAIXA_${codigo}.pdf`;
    },
  };
}

/** Dados do certificado a partir da sessão (também usado no envio de teste). */
function dadosCertificado(sessao, { nome, codigo }) {
  const c = sessao.certificado || {};
  return {
    nome,
    titulo: c.titulo || sessao.titulo,
    dataTexto: c.dataTexto || dataPorExtenso(sessao.data),
    codigo,
    marcaAprovada: c.marcaAprovada === true,
  };
}

/**
 * Sessão real com uso das marcas aprovado, mas sem o arquivo oficial no
 * deploy: o PDF sairia com o marcador "marca oficial pendente" (PRD §15:
 * placeholder só em teste). O checklist barra a abertura; isto barra o envio
 * se a configuração mudar depois de aberta.
 */
function marcaPendenteEmSessaoReal(sessao) {
  const c = (sessao && sessao.certificado) || {};
  return sessao && sessao.demo !== true && c.marcaAprovada === true && !marcaCaixaDisponivel();
}

const MSG_MARCA_PENDENTE =
  "Arquivo oficial da marca Caixa ausente no deploy (functions/assets/marca/caixa-oficial.png): o certificado de sessão real não sai com o marcador.";

/**
 * Nota do cancelamento de um envio de demonstração com o certificado
 * pendente, ou null se nada falta (ou se a sessão é real). Sem dado pessoal:
 * só os nomes dos itens que faltam.
 */
function notaDemoPendente(sessao) {
  const faltam = pendenciasEnvioDemo(sessao, marcaCaixaDisponivel());
  return faltam.length ? `${NOTA_DEMO_PENDENTE} (falta: ${faltam.join(", ")})` : null;
}

/**
 * Gera PDF + mensagem para uma pessoa. Reutilizado pelo envio de teste, que
 * por isso não passa pela trava da demonstração: é o envio de teste que
 * cumpre o item "Certificado configurado e testado". A trava fica no worker
 * (processarReivindicado).
 */
async function prepararMensagem({ sessao, nome, email, codigo, deps }) {
  if (marcaPendenteEmSessaoReal(sessao)) throw new Error(MSG_MARCA_PENDENTE);
  const d = deps || depsPadrao();
  const bytes = await d.gerarCertificado(dadosCertificado(sessao, { nome, codigo }));
  const cfg = sessao.email || {};
  const mensagem = await d.montarEmail({
    primeiroNome: primeiroNome(nome),
    assunto: cfg.assunto,
    assinatura: cfg.assinatura,
  });
  return {
    mensagem,
    pdfBase64: Buffer.from(bytes).toString("base64"),
    nomeArquivo: d.nomeArquivo(codigo),
    tamanho: bytes.length,
  };
}

// ---------------------------------------------------------------------------
// Passos do worker
// ---------------------------------------------------------------------------

function itemHistorico(agoraMs, de, para, nota) {
  return { em: ts(agoraMs), de, para, nota: nota || null };
}

async function reivindicar(ref, agoraMs) {
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const e = snap.data();
    if (!podeReivindicar(e, agoraMs)) {
      // Resto de fila em estado que não se reivindica (inconsistência rara):
      // sai da fila para não ocupar para sempre as 25 vagas da consulta.
      if (e.filaVence != null && !["scheduled", "retry_wait"].includes(e.status)) {
        tx.update(ref, { filaVence: FieldValue().delete() });
      }
      return null;
    }
    const leaseId = aleatorio(12);
    tx.update(ref, {
      status: "processing",
      leaseAte: ts(agoraMs + POLITICA.leaseMin * 60 * 1000),
      leaseId,
      reivindicacoes: (e.reivindicacoes || 0) + 1,
      filaVence: FieldValue().delete(),
      historico: comHistorico(e.historico, itemHistorico(agoraMs, e.status, "processing", `tentativa ${e.tentativa}`)),
    });
    return { id: snap.id, ...e, status: "processing", leaseId };
  });
}

/** Falha antes de gravar o e-mail (PDF, decifra…): backoff como transitória. */
async function falharProcessamento(ref, leaseId, mensagem, agoraMs) {
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const e = snap.data();
    if (!["processing", "generated"].includes(e.status) || e.leaseId !== leaseId) return;
    const r = decidirRetentativa(e, crypto.randomInt(POLITICA.jitterMaxMs));
    const upd = {
      status: r.para,
      erro: redigirEmails(String(mensagem || ""), 300),
      leaseAte: null,
      leaseId: null,
      historico: comHistorico(e.historico, itemHistorico(agoraMs, e.status, r.para, "falha ao preparar a mensagem")),
    };
    if (r.para === "retry_wait") {
      upd.tentativa = (e.tentativa || 1) + 1;
      upd.filaVence = ts(agoraMs + r.atrasoMs);
    }
    tx.update(ref, upd);
  });
}

/**
 * Cancela um envio reivindicado por este worker (lease dele, ainda pendente)
 * antes de existir doc de `mail`: sessão ou titular ausente, ou certificado
 * de demonstração com pendência.
 */
async function cancelarReivindicado(ref, leaseId, agoraMs, nota) {
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const e = snap.data();
    if (e.leaseId !== leaseId || !PENDENTES.includes(e.status)) return;
    tx.update(ref, {
      status: "cancelled",
      leaseAte: null,
      leaseId: null,
      historico: comHistorico(e.historico, itemHistorico(agoraMs, e.status, "cancelled", nota)),
    });
  });
}

async function processarReivindicado(envio, agoraMs, deps, cacheSessoes) {
  const banco = db();
  const ref = banco.collection(COL.envios).doc(envio.id);
  try {
    let sessao = cacheSessoes.get(envio.sessaoId);
    const doCache = !!sessao;
    if (!sessao) {
      sessao = await lerSessao(envio.sessaoId);
      cacheSessoes.set(envio.sessaoId, sessao);
    }
    // Sessão em exclusão (sessoes.excluir) conta como inexistente: o envio
    // não sai e a cascata da exclusão apaga o item em seguida.
    if (!sessao || sessao.status === "excluindo") {
      return cancelarReivindicado(ref, envio.leaseId, agoraMs, sessao ? "sessão em exclusão" : "sessão inexistente");
    }
    // Demonstração (decisão de 09/12/2026): a sessão abre e a A15 aceita
    // salvar com o certificado pendente, e o worker gera o PDF com a
    // configuração do momento do envio. Se, desde a conclusão, a sessão
    // passou a ter pendência (teste zerado, marca desaprovada, assunto
    // apagado), o envio é cancelado aqui, antes de decifrar o contato e de
    // gerar o PDF. Sessão real não passa por isto: lá a A15 já recusa.
    let pendenteDemo = notaDemoPendente(sessao);
    if (pendenteDemo && doCache) {
      // O cancelamento é definitivo (cancelled não é reenviável), e o cache
      // é da rodada inteira: o admin pode ter cumprido o item (refeito o
      // envio de teste) depois que outro envio desta sessão o preencheu. Só
      // cancela se a pendência continuar numa leitura fresca. O sentido
      // contrário (cache sem pendência, banco com) a transação do e-mail
      // pega, porque relê a sessão.
      sessao = await lerSessao(envio.sessaoId);
      cacheSessoes.set(envio.sessaoId, sessao);
      if (!sessao || sessao.status === "excluindo") {
        return cancelarReivindicado(ref, envio.leaseId, agoraMs, sessao ? "sessão em exclusão" : "sessão inexistente");
      }
      pendenteDemo = notaDemoPendente(sessao);
    }
    if (pendenteDemo) return cancelarReivindicado(ref, envio.leaseId, agoraMs, pendenteDemo);
    const partSnap = envio.participanteId
      ? await banco.collection(COL.sessoes).doc(envio.sessaoId).collection("participantes").doc(envio.participanteId).get()
      : null;
    if (!partSnap || !partSnap.exists) return cancelarReivindicado(ref, envio.leaseId, agoraMs, "titular excluído ou ausente");
    const part = partSnap.data();
    const nome = cripto.decifrar(part.nome);
    const email = cripto.decifrar(part.email);

    const prep = await prepararMensagem({ sessao, nome, email, codigo: envio.codigo, deps });

    // processing → generated (o PDF existe em memória).
    const gerado = await banco.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      const e = s.exists ? s.data() : null;
      if (!e || e.status !== "processing" || e.leaseId !== envio.leaseId) return null;
      tx.update(ref, {
        status: "generated",
        historico: comHistorico(e.historico, itemHistorico(agoraMs, "processing", "generated", `${Math.round(prep.tamanho / 1024)} KB`)),
      });
      return e;
    });
    if (!gerado) return null; // cancelado ou lease perdido no meio do caminho

    // generated → sending, criando o doc de `mail` NA MESMA transação. Se o
    // doc já existe (queda depois de gravar), não recria: reenvio cego
    // duplicaria o e-mail.
    const mailId = nomeMailDoc(envio.submissaoId || envio.id, envio.tentativa);
    const mailRef = banco.collection(COL.mail).doc(mailId);
    const docMail = montarDocMail({
      email,
      sessao,
      envio: { ...envio, id: envio.id },
      mensagem: prep.mensagem,
      pdfBase64: prep.pdfBase64,
      nomeArquivo: prep.nomeArquivo,
      agora: ts(agoraMs),
    });
    return banco.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      const e = s.exists ? s.data() : null;
      if (!e || e.status !== "generated" || e.leaseId !== envio.leaseId) return null;
      // A sessão é relida no mesmo commit que cria o e-mail: o cache da
      // rodada pode ser de antes da marcação de exclusão (sessoes.excluir), e
      // um doc de `mail` criado depois dela escaparia da cascata, que já
      // passou pelos e-mails. Sessão apagada ou em exclusão: nada de e-mail.
      // A mesma releitura pega a demonstração que passou a ter pendência
      // enquanto o PDF era gerado: o PDF fica só na memória e some.
      const sSnap = await tx.get(banco.collection(COL.sessoes).doc(envio.sessaoId));
      const m = await tx.get(mailRef);
      const notaCancela = !sSnap.exists
        ? "sessão inexistente"
        : sSnap.get("status") === "excluindo"
          ? "sessão em exclusão"
          : notaDemoPendente(sSnap.data());
      if (notaCancela) {
        tx.update(ref, {
          status: "cancelled",
          leaseAte: null,
          leaseId: null,
          historico: comHistorico(e.historico, itemHistorico(agoraMs, "generated", "cancelled", notaCancela)),
        });
        return null;
      }
      if (!m.exists) tx.create(mailRef, docMail);
      tx.update(ref, {
        status: "sending",
        mailDocId: mailId,
        filaConferir: ts(agoraMs + POLITICA.conferirAposMin * 60 * 1000),
        enviadoEm: ts(agoraMs),
        leaseAte: null,
        leaseId: null,
        erro: null,
        historico: comHistorico(e.historico, itemHistorico(agoraMs, "generated", "sending", m.exists ? "doc de e-mail já existia" : mailId)),
      });
      return mailId;
    });
  } catch (err) {
    // Sem PII no log: a mensagem de erro vem do nosso código ou do pdf-lib.
    logger.error("Falha ao preparar envio", { envioId: envio.id, erro: err.message });
    await falharProcessamento(ref, envio.leaseId, err.message, agoraMs);
    return null;
  }
}

async function conferir(ref, agoraMs) {
  const banco = db();
  const snap = await ref.get();
  if (!snap.exists) return null;
  const e = snap.data();
  if (e.status !== "sending" || !e.mailDocId) {
    // Resto de fila de um estado antigo: só tira da fila. Se o envio sumiu
    // entre a leitura e o update (exclusão de sessão), não há o que tirar; o
    // NOT_FOUND não pode derrubar a rodada inteira do worker.
    try {
      await ref.update({ filaConferir: FieldValue().delete() });
    } catch (err) {
      if (!naoEncontrado(err)) throw err;
    }
    return null;
  }
  const mailSnap = await banco.collection(COL.mail).doc(e.mailDocId).get();
  const decisao = decidirConferencia({
    envio: e,
    mail: mailSnap.exists ? mailSnap.data() : null,
    agoraMs,
    jitterMs: crypto.randomInt(POLITICA.jitterMaxMs),
  });

  return banco.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const atual = s.exists ? s.data() : null;
    if (!atual || atual.status !== "sending" || atual.mailDocId !== e.mailDocId) return null;
    if (decisao.para === null) {
      tx.update(ref, { filaConferir: ts(decisao.filaConferirMs) });
      return null;
    }
    const upd = {
      status: decisao.para,
      filaConferir: FieldValue().delete(),
      historico: comHistorico(atual.historico, itemHistorico(agoraMs, "sending", decisao.para, decisao.nota)),
    };
    if (decisao.para === "accepted") {
      upd.messageId = decisao.messageId;
      upd.aceitoEm = ts(agoraMs);
      upd.erro = null;
    } else if (decisao.para === "retry_wait") {
      upd.erro = decisao.erro;
      upd.tentativa = (atual.tentativa || 1) + 1;
      upd.filaVence = ts(decisao.filaVenceMs);
    } else if (decisao.erro) {
      upd.erro = decisao.erro;
    }
    // Fila de limpeza em TODO estado final: o doc de `mail` tem e-mail em
    // claro, nome e PDF nominal, entregue ou não. Entrega incerta fica mais
    // tempo porque o reenvio reconcilia pelo doc antes de repetir.
    const dias = prazoLimpezaDias(decisao.para);
    if (dias != null) upd.filaLimpeza = ts(agoraMs + dias * 24 * 3600 * 1000);
    tx.update(ref, upd);
    return decisao.para;
  });
}

async function recuperarLease(ref, agoraMs) {
  const banco = db();
  return banco.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists) return null;
    const e = s.data();
    const lease = ms(e.leaseAte);
    if (lease == null || lease > agoraMs) return null;
    if (!["processing", "generated"].includes(e.status)) {
      tx.update(ref, { leaseAte: null, leaseId: null }); // lease esquecido em estado final
      return null;
    }
    const mailId = nomeMailDoc(e.submissaoId || s.id, e.tentativa);
    const m = await tx.get(banco.collection(COL.mail).doc(mailId));
    const d = decidirLeaseVencido({ mailExiste: m.exists });
    const upd = {
      status: d.para,
      leaseAte: null,
      leaseId: null,
      historico: comHistorico(e.historico, itemHistorico(agoraMs, e.status, d.para, "lease vencido")),
    };
    if (d.para === "sending") {
      upd.mailDocId = mailId;
      upd.filaConferir = ts(agoraMs + POLITICA.conferirAposMin * 60 * 1000);
      if (!e.enviadoEm) upd.enviadoEm = ts(agoraMs);
    } else {
      upd.filaVence = ts(agoraMs);
    }
    tx.update(ref, upd);
    return d.para;
  });
}

/** Executa `fn` sobre os itens com no máximo `n` em paralelo. */
async function emParalelo(itens, n, fn) {
  let i = 0;
  const trabalhadores = Array.from({ length: Math.max(1, Math.min(n, itens.length)) }, async () => {
    while (i < itens.length) {
      const item = itens[i++];
      await fn(item);
    }
  });
  await Promise.all(trabalhadores);
}

/**
 * Uma rodada do worker. `agora` e `deps` são injetáveis para teste (relógio
 * adiantado e gerador de PDF falso); `limites` sobrescreve, em teste, o teto
 * por rodada e o orçamento de tempo. Devolve contadores para o log.
 *
 * Vazão: repete "reivindicar um lote + processar com concorrência limitada"
 * até a fila esvaziar, até o teto por rodada ou até o orçamento de tempo
 * (relógio real, não o `agora` injetado). Com um lote só por minuto, 300
 * conclusões em 5 min passavam de 35 min de atraso (PRD §1 e §17).
 */
async function processarFila({ agora = new Date(), deps, limites } = {}) {
  const agoraMs = agora instanceof Date ? agora.getTime() : Number(agora);
  const inicioReal = Date.now();
  const lim = {
    maxEnvios: POLITICA.maxEnviosPorRodada,
    maxConferencias: POLITICA.maxConferenciasPorRodada,
    concorrencia: POLITICA.concorrenciaWorker,
    orcamentoMs: POLITICA.orcamentoRodadaMs,
    ...(limites || {}),
  };
  const noOrcamento = () => Date.now() - inicioReal < lim.orcamentoMs;
  const banco = db();
  const col = banco.collection(COL.envios);
  const dependencias = { ...depsPadrao(), ...(deps || {}) };
  const st = { pausado: false, reivindicados: 0, enviados: 0, conferidos: 0, finais: {}, leases: 0, lotes: 0, atrasoMaxMin: 0, sobraram: false };
  const cacheSessoes = new Map();

  const cfg = await lerConfig();
  st.pausado = cfg.pausaEnvios === true;

  // 1–3. Reivindicar e processar os vencidos (pausa: não pega novos, mas
  // continua conferindo os que já estão em voo).
  if (!st.pausado) {
    const vistos = new Set();
    while (st.reivindicados < lim.maxEnvios && noOrcamento()) {
      const lote = Math.min(POLITICA.loteReivindicar, lim.maxEnvios - st.reivindicados);
      const vencidos = await col.where("filaVence", "<=", ts(agoraMs)).orderBy("filaVence").limit(lote).get();
      if (st.lotes === 0 && vencidos.docs.length) {
        // Monitoramento de atraso (PRD RF-08/§17): idade do item vencido mais antigo.
        const maisAntigo = ms(vencidos.docs[0].get("filaVence"));
        if (maisAntigo != null) st.atrasoMaxMin = Math.round((agoraMs - maisAntigo) / 6000) / 10;
      }
      // Item que voltou na consulta sem poder ser reivindicado (lease ativo)
      // não é repetido; se só sobrou isso, a rodada termina.
      const novos = vencidos.docs.filter((d) => !vistos.has(d.id));
      if (!novos.length) break;
      novos.forEach((d) => vistos.add(d.id));
      st.lotes++;
      await emParalelo(novos, lim.concorrencia, async (doc) => {
        const envio = await reivindicar(doc.ref, agoraMs);
        if (!envio) return;
        st.reivindicados++;
        const r = await processarReivindicado(envio, agoraMs, dependencias, cacheSessoes);
        if (r) st.enviados++;
      });
      if (vencidos.docs.length < lote) break;
    }
    st.sobraram = st.reivindicados >= lim.maxEnvios || !noOrcamento();
  }

  // 4. Conferir os em voo (mesmo laço: registrar "accepted" não pode ficar
  // para trás da vazão de envio).
  const conferidos = new Set();
  while (st.conferidos < lim.maxConferencias && noOrcamento()) {
    const lote = Math.min(POLITICA.loteConferir, lim.maxConferencias - st.conferidos);
    const emVoo = await col.where("filaConferir", "<=", ts(agoraMs)).orderBy("filaConferir").limit(lote).get();
    const novos = emVoo.docs.filter((d) => !conferidos.has(d.id));
    if (!novos.length) break;
    novos.forEach((d) => conferidos.add(d.id));
    await emParalelo(novos, lim.concorrencia, async (doc) => {
      st.conferidos++;
      const para = await conferir(doc.ref, agoraMs);
      if (para) st.finais[para] = (st.finais[para] || 0) + 1;
    });
    if (emVoo.docs.length < lote) break;
  }

  // 5. Leases vencidos (instância caiu no meio do processamento).
  const presos = await col.where("leaseAte", "<=", ts(agoraMs)).limit(POLITICA.loteConferir).get();
  for (const doc of presos.docs) {
    if (await recuperarLease(doc.ref, agoraMs)) st.leases++;
  }
  return st;
}

// ---------------------------------------------------------------------------
// Manutenção diária
// ---------------------------------------------------------------------------

async function apagarEmLotes(consulta, maxLotes = 25) {
  let total = 0;
  for (let i = 0; i < maxLotes; i++) {
    const snap = await consulta.limit(400).get();
    if (snap.empty) break;
    const lote = db().batch();
    snap.docs.forEach((d) => lote.delete(d.ref));
    await lote.commit();
    total += snap.size;
    if (snap.size < 400) break;
  }
  return total;
}

async function manutencao({ agora = new Date(), limitesRetencao } = {}) {
  const agoraMs = agora instanceof Date ? agora.getTime() : Number(agora);
  const banco = db();
  const st = { rascunhosApagados: 0, mailsApagados: 0, mailsVelhosApagados: 0, enviosLimpos: 0, testesApagados: 0, retencao: null };

  // Rascunhos expirados (7 dias): contêm contato cifrado de quem não concluiu.
  st.rascunhosApagados = await apagarEmLotes(banco.collection(COL.rascunhos).where("expiraEm", "<=", ts(agoraMs)));

  // Docs de `mail` (e-mail em claro, nome e PDF) de envios que chegaram a um
  // estado final há mais que o prazo. Se um reenvio já está em curso, o doc
  // da tentativa atual fica (a extensão ainda o usa) e a limpeza é reagendada.
  for (let i = 0; i < 20; i++) {
    const snap = await banco.collection(COL.envios).where("filaLimpeza", "<=", ts(agoraMs)).limit(100).get();
    if (snap.empty) break;
    for (const d of snap.docs) {
      const e = d.data() || {};
      const emCurso = PENDENTES.includes(e.status) || e.status === "sending";
      // Fica só o doc da tentativa ATUAL (que o worker pode estar gravando ou
      // a extensão entregando). Num reenvio ainda agendado, `mailDocId` aponta
      // para a tentativa anterior, já encerrada: essa sai no prazo.
      const preservar = new Set(
        emCurso ? [nomeMailDoc(e.submissaoId || d.id, e.tentativa), e.status === "sending" ? e.mailDocId : null].filter(Boolean) : []
      );
      const mails = await banco.collection(COL.mail).where("envioId", "==", d.id).get();
      const apagar = mails.docs.filter((m) => m.id.startsWith("caixa_") && !preservar.has(m.id));
      const lote = banco.batch();
      apagar.forEach((m) => lote.delete(m.ref));
      lote.update(
        d.ref,
        emCurso
          ? { filaLimpeza: ts(agoraMs + 24 * 3600 * 1000) }
          : { filaLimpeza: FieldValue().delete(), mailApagadoEm: ts(agoraMs) }
      );
      try {
        await lote.commit();
      } catch (err) {
        if (!naoEncontrado(err)) throw err;
        // O envio foi apagado depois da consulta (exclusão de sessão em
        // curso): o lote inteiro caiu por causa do update. Os e-mails dele
        // saem mesmo assim, e o resto da manutenção (rede de segurança,
        // testes, retenção) não para por isso.
        if (apagar.length) {
          const soMails = banco.batch();
          apagar.forEach((m) => soMails.delete(m.ref));
          await soMails.commit();
        }
        st.mailsApagados += apagar.length;
        continue;
      }
      st.mailsApagados += apagar.length;
      st.enviosLimpos++;
    }
    if (snap.size < 100) break;
  }

  // Rede de segurança: qualquer doc de `mail` de certificado mais velho que o
  // prazo máximo some, qualquer que seja o estado (cancelado no meio de
  // retentativas, fila de limpeza perdida…). Lê só os campos de controle,
  // não o anexo. Nenhum doc tão antigo pode ser de tentativa em curso (o
  // worker desiste em 30 min); o doc atual de um envio em "sending" fica
  // por garantia.
  const limiteMax = agoraMs - POLITICA.limparMailMaxDias * 24 * 3600 * 1000;
  const certs = await banco.collection(COL.mail).where("origem", "==", "caixa_certificado").select("criadoEm", "envioId").get();
  const velhos = certs.docs.filter((m) => {
    const criado = ms(m.get("criadoEm"));
    return m.id.startsWith("caixa_") && criado != null && criado <= limiteMax;
  });
  let nVelhos = 0;
  for (let i = 0; i < velhos.length; i += 400) {
    const lote = banco.batch();
    let n = 0;
    for (const m of velhos.slice(i, i + 400)) {
      const envioId = m.get("envioId");
      if (envioId) {
        const ev = await banco.collection(COL.envios).doc(envioId).get();
        if (ev.exists && ev.get("status") === "sending" && ev.get("mailDocId") === m.id) continue;
      }
      lote.delete(m.ref);
      n++;
    }
    if (n) await lote.commit();
    nVelhos += n;
  }
  st.mailsApagados += nVelhos;
  st.mailsVelhosApagados = nVelhos;

  // E-mails de teste do admin com mais de 7 dias.
  const limite = agoraMs - POLITICA.limparMailAposDias * 24 * 3600 * 1000;
  const testes = await banco.collection(COL.mail).where("origem", "==", "caixa_teste").get();
  const loteT = banco.batch();
  let nT = 0;
  testes.docs.forEach((m) => {
    const criado = ms(m.get("criadoEm"));
    if (m.id.startsWith("caixa_teste_") && criado != null && criado <= limite) {
      loteT.delete(m.ref);
      nT++;
    }
  });
  if (nT) await loteT.commit();
  st.testesApagados = nT;

  // Por último, a retenção de dados pessoais por sessão (90 dias após o
  // encerramento; ver src/retencao.js). Fica no fim para que uma falha nela
  // não impeça as limpezas acima.
  st.retencao = await require("./retencao").excluirPiiVencida({ agora: new Date(agoraMs), limites: limitesRetencao });
  return st;
}

module.exports = {
  ESTADOS,
  TRANSICOES,
  PENDENTES,
  REENVIAVEIS,
  podeTransicionar,
  nomeMailDoc,
  comHistorico,
  classificarErro,
  indiceNoCiclo,
  decidirRetentativa,
  podeReivindicar,
  decidirConferencia,
  decidirLeaseVencido,
  mailAbandonado,
  prazoLimpezaDias,
  classeSmtp,
  nomeRemetenteSeguro,
  montarDocMail,
  dadosCertificado,
  prepararMensagem,
  processarFila,
  manutencao,
  itemHistorico,
  agoraTs,
};
