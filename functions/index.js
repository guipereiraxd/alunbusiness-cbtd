"use strict";

/**
 * Cloud Functions (2ª geração) do diagnóstico /caixa/ — alunbusiness.md.
 *
 * Tudo em southamerica-east1. Nenhuma trigger do Firestore (a região do banco
 * não é garantida e trigger Eventarc exige a mesma região): só callables e
 * funções agendadas.
 *
 * Os módulos de cada função são carregados sob demanda (require dentro do
 * handler). Assim a landing pública não paga, no cold start, o custo de
 * carregar pdf-lib e o admin inteiro — e um módulo opcional ausente não
 * derruba as demais funções.
 */

const { onCall } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const logger = require("firebase-functions/logger");
const { REGIAO, FUSO, SEGREDOS, CORS_ORIGENS } = require("./src/config");

// Opções comuns das callables públicas: o evento é concentrado no tempo
// (todos escaneiam o QR juntos), então limitamos instâncias para conter custo
// em caso de abuso sem estrangular a sala (concorrência padrão de 80/instância).
const PUBLICA = { region: REGIAO, cors: CORS_ORIGENS, memory: "256MiB", timeoutSeconds: 20, maxInstances: 20 };

exports.caixaSessaoPublica = onCall(PUBLICA, (req) => require("./src/publico").sessaoPublica(req));

exports.caixaRascunhoCriar = onCall({ ...PUBLICA, secrets: SEGREDOS }, (req) => require("./src/publico").rascunhoCriar(req));

exports.caixaRascunhoObter = onCall({ ...PUBLICA, secrets: SEGREDOS }, (req) => require("./src/publico").rascunhoObter(req));

exports.caixaRascunhoSalvar = onCall({ ...PUBLICA, secrets: SEGREDOS }, (req) => require("./src/publico").rascunhoSalvar(req));

exports.caixaEnviar = onCall({ ...PUBLICA, secrets: SEGREDOS, timeoutSeconds: 30 }, (req) => require("./src/publico").enviar(req));

exports.caixaPainel = onCall(
  { region: REGIAO, cors: CORS_ORIGENS, memory: "512MiB", timeoutSeconds: 30, maxInstances: 10 },
  (req) => require("./src/painel").painel(req)
);

exports.caixaAdmin = onCall(
  { region: REGIAO, cors: CORS_ORIGENS, memory: "512MiB", timeoutSeconds: 120, maxInstances: 5, secrets: SEGREDOS },
  (req) => require("./src/admin").admin(req)
);

// Relatório consolidado em PDF (ação exportar.pdf, só admin): o mesmo
// despacho do caixaAdmin, mas numa função com Chrome headless (Puppeteer),
// que pede 2 GiB e uma página por vez. Nenhuma outra ação passa por aqui, e
// o caixaAdmin recusa esta (admin.js, ACOES_RELATORIO).
exports.caixaRelatorio = onCall(
  { region: REGIAO, cors: CORS_ORIGENS, memory: "2GiB", cpu: 1, concurrency: 1, timeoutSeconds: 300, maxInstances: 3 },
  (req) => require("./src/admin").admin(req, { funcao: "relatorio" })
);

// Worker do certificado: a cada minuto reivindica os envios vencidos, gera o
// PDF e grava o documento em `mail` (a extensão Trigger Email faz o SMTP).
exports.caixaWorkerEnvios = onSchedule(
  {
    schedule: "every 1 minutes",
    region: REGIAO,
    timeZone: FUSO,
    timeoutSeconds: 120,
    memory: "512MiB",
    secrets: SEGREDOS,
    maxInstances: 1,
    retryCount: 0, // a próxima rodada (1 min) já é a nova tentativa
  },
  async () => {
    const st = await require("./src/envios").processarFila({ agora: new Date() });
    // Fila atrasada (item vencido há mais de 5 min) ou rodada que não deu
    // conta de tudo: aviso para monitorar jobs atrasados (PRD RF-08, §17).
    if (st.atrasoMaxMin > 5 || st.sobraram) logger.warn("caixaWorkerEnvios: fila atrasada", st);
    else if (st.reivindicados || st.conferidos || st.leases) logger.info("caixaWorkerEnvios", st);
  }
);

// Manutenção diária às 03:00 de Brasília: rascunhos expirados e documentos
// de `mail` com anexo nominal de envios encerrados (aceitos, devolvidos ou
// com falha) há mais de 7 dias, de entrega incerta há mais de 30, e qualquer
// doc de certificado com mais de 30 dias.
exports.caixaManutencao = onSchedule(
  { schedule: "0 3 * * *", region: REGIAO, timeZone: FUSO, timeoutSeconds: 540, memory: "256MiB", maxInstances: 1 },
  async () => {
    const st = await require("./src/envios").manutencao({ agora: new Date() });
    logger.info("caixaManutencao", st);
  }
);
