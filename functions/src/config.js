"use strict";

/**
 * Configuração central do servidor do diagnóstico /caixa/.
 *
 * Tudo o que é "número de política" (limites, prazos, atrasos) mora aqui para
 * que uma mudança de regra seja uma linha só, revisável no git. Segredos e
 * parâmetros de implantação usam o mecanismo de params do Firebase: valores
 * reais NUNCA entram no repositório (que é público).
 */

const path = require("node:path");
const fs = require("node:fs");
const { defineSecret, defineString } = require("firebase-functions/params");

// Região de todas as funções. Fica perto dos participantes (Brasil) e é a
// mesma usada pelo front em firebase.app().functions("southamerica-east1").
const REGIAO = "southamerica-east1";
const FUSO = "America/Sao_Paulo";

// Segredos (Secret Manager em produção; functions/.secret.local no emulador).
// CAIXA_CHAVE_DADOS: 32 bytes em base64 para AES-256-GCM (nome e e-mail).
// CAIXA_CHAVE_HMAC: 32 bytes em base64 para a HMAC do e-mail (unicidade sem
// guardar o e-mail em claro e sem hash simples vulnerável a dicionário).
const CHAVE_DADOS = defineSecret("CAIXA_CHAVE_DADOS");
const CHAVE_HMAC = defineSecret("CAIXA_CHAVE_HMAC");
const SEGREDOS = [CHAVE_DADOS, CHAVE_HMAC];

// UIDs de administradores "de partida", separados por vírgula, definidos em
// functions/.env (fora do git). Evita o problema do ovo e da galinha: sem
// isso ninguém conseguiria criar o primeiro documento de papel.
const ADMIN_UIDS = defineString("CAIXA_ADMIN_UIDS", {
  default: "",
  description: "UIDs do Firebase Auth com papel admin no /caixa/ (separados por vírgula)",
});

function adminUids() {
  let bruto = "";
  try {
    bruto = ADMIN_UIDS.value();
  } catch (_) {
    // Durante a análise de deploy o valor não existe; o fallback evita quebrar.
    bruto = process.env.CAIXA_ADMIN_UIDS || "";
  }
  return String(bruto || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// Origens que podem chamar as callables pelo navegador. O site é estático no
// GitHub Pages; localhost fica liberado para testes com o emulador. Chamadas
// fora do navegador (curl) não passam por CORS — o rate limit cobre esse caso.
const CORS_ORIGENS = [
  /^https:\/\/(www\.)?alunbusiness\.md$/,
  /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/,
];

// URL pública do site (links de projeção e QR).
const URL_SITE = "https://alunbusiness.md";

// Coleções (só o servidor lê e grava; as regras do Firestore negam o resto).
const COL = {
  config: "caixa_config",
  sessoes: "caixa_sessoes",
  slugs: "caixa_slugs",
  rascunhos: "caixa_rascunhos",
  agregados: "caixa_agregados",
  envios: "caixa_envios",
  escolas: "caixa_escolas",
  benchmarks: "caixa_benchmarks",
  roi: "caixa_roi",
  papeis: "caixa_papeis",
  apresentacoes: "caixa_apresentacoes",
  auditoria: "caixa_auditoria",
  mail: "mail", // observada pela extensão Trigger Email
};

const POLITICA = {
  // Rascunho vive 7 dias (PRD §16: retenção proposta para rascunhos).
  rascunhoDias: 7,
  // Rate limit em memória por instância, janela deslizante de 60 s.
  // O limite por IP vale só para chamadas SEM token (landing e criação de
  // rascunho): numa sala com Wi-Fi coletivo ou proxy corporativo a sala
  // inteira (PRD §17: 300 pessoas, pico de 100 conclusões/min) sai pelo
  // mesmo IP. Por isso:
  // - a landing (caixaSessaoPublica) só conta o que NÃO vem do cache de 3 s
  //   (resposta pública e igual para todos); slugs variados, que nunca caem
  //   no cache, continuam limitados a limiteIpPorMin;
  // - a criação de rascunho tem limite próprio, do tamanho de uma sala cheia
  //   com folga. O abuso fica contido por maxInstances, pelo limite por token
  //   das chamadas seguintes e pela exigência de sessão aberta.
  limiteIpPorMin: 90,
  limiteIpCadastroPorMin: 600,
  limiteTokenPorMin: 180,
  janelaMs: 60 * 1000,
  // Worker de envios.
  leaseMin: 5,
  conferirAposMin: 1,
  // Atraso do certificado: minutos entre a conclusão e o envio. Padrão de
  // 1 min desde 10/12/2026 (pedido do responsável; antes, 30). Cada sessão
  // guarda o seu (certificado.atrasoMinutos), editável só em rascunho e
  // congelado na abertura. O padrão só vale para sessões novas: as criadas
  // antes, e as cópias delas (sessoes.duplicar herda), guardam 30. O worker roda a cada minuto, então o certificado
  // sai entre o atraso e o atraso + 1 min. Com atraso curto, a invalidação
  // de uma resposta quase nunca alcança o certificado antes de ele sair.
  atrasoCertificadoPadraoMin: 1,
  atrasoCertificadoMin: 1,
  atrasoCertificadoMax: 1440,
  semRespostaMin: 30, // em "sending" há mais que isso sem retorno → unknown_delivery
  retentativasMin: [2, 10, 30, 120], // PRD RF-08: +2, +10, +30, +120 min
  jitterMaxMs: 60 * 1000,
  // Vazão do worker: repete "reivindicar + processar" em lotes até esvaziar
  // a fila, até o teto por rodada ou até o orçamento de tempo (abaixo de
  // 60 s para a rodada não encavalar na próxima; maxInstances 1). Com
  // concorrência limitada (os leases e as transações impedem duplicata).
  // Teto de 150/min: acima do pico do PRD §17 (100 conclusões em 60 s) sem
  // despejar a fila inteira de uma vez no SMTP; calibrar com o remetente
  // institucional no teste de carga.
  loteReivindicar: 25,
  loteConferir: 50,
  maxEnviosPorRodada: 150,
  maxConferenciasPorRodada: 500,
  concorrenciaWorker: 5,
  orcamentoRodadaMs: 40 * 1000,
  historicoMax: 30,
  // Limpeza dos documentos de e-mail (o anexo tem o nome da pessoa).
  limparMailAposDias: 7,
  // Entrega incerta (unknown_delivery): o doc de `mail` serve para
  // reconciliar o status antes de um reenvio; fica um pouco mais.
  limparMailIncertoDias: 30,
  // Rede de segurança da manutenção: qualquer doc de `mail` de certificado
  // mais velho que isso some, qualquer que seja o estado (PRD §16: 90 dias).
  limparMailMaxDias: 30,
  // Retenção de dados pessoais (aviso de privacidade: "nome, e-mail e o
  // vínculo com a resposta: até 90 dias após a sessão"). Conta a partir do
  // encerramento (encerradaEm; sessão antiga sem o campo: fim do dia da
  // sessão). Sessão de demonstração tem constante própria, hoje igual: pode
  // ser reduzida sem mexer na regra das sessões reais.
  retencaoPiiDias: 90,
  retencaoPiiDemoDias: 90,
  // A manutenção apaga em lotes e para no teto da execução; o que sobrar
  // fica para o dia seguinte (a rotina é idempotente).
  retencaoLote: 400,
  retencaoMaxDocsPorExecucao: 5000,
  retencaoMaxSessoesPorExecucao: 10,
  // Invalidação em lote por janela de tempo (submissoes.invalidarJanela).
  invalidarJanelaMax: 500,
  invalidarJanelaMaxHoras: 24,
  // Exclusão definitiva de sessão (sessoes.excluir): apaga em lotes e para
  // no teto por chamada, porque o caixaAdmin tem 120 s e uma sessão de 300
  // pessoas passa de 1.500 documentos. A sessão fica "excluindo" e a chamada
  // seguinte, com as mesmas confirmações, retoma de onde parou.
  exclusaoSessaoLote: 400,
  exclusaoSessaoMaxDocs: 4000,
  // Alerta de ritmo anômalo no Pulso do admin: conclusões no último minuto
  // acima de max(30, meta de público × 0,5). Nunca vai para a projeção.
  ritmoJanelaMs: 60 * 1000,
  ritmoAnomaloMinimo: 30,
  ritmoAnomaloFracaoMeta: 0.5,
  // Painel: cache por instância para aguentar vários telões em polling.
  cachePainelMs: 1500,
  cachePublicoMs: 3000,
  // Apresentação (link de projeção): no máximo 12 h.
  apresentacaoMaxHoras: 12,
  // Sem número mínimo nem máximo de respostas por escola (decisão de
  // 09/12/2026): kMinimo/kMaximo saíram junto com o parâmetro k.
};

// Versão do template do certificado gravada no job (rastreabilidade). É a
// versão vigente quando a pessoa conclui (o job nasce aí); o worker gera o
// PDF com o código do momento do envio, então um envio criado antes de um
// deploy de template e enviado depois sai no template novo com a versão
// antiga. cert-v2 (10/12/2026): arte com a identidade da Alun Business, com
// a assinatura impressa e o signatário fora do PDF. cert-v2.1 (14/12/2026):
// a mesma arte, com "em conjunto com a Universidade Caixa" no texto e o
// verso (segunda página) com a palestra, os temas e a minibio do palestrante.
const TEMPLATE_CERTIFICADO = "cert-v2.1";

// Arquivo oficial da nova marca Caixa para o certificado: o SVG intacto da
// Central da Marca (caixa/assets/marca/caixa-logotipo.svg, uso autorizado em
// 09/12/2026) rasterizado em PNG, sem recolorir nem recortar (receita no
// README da área; o teste de PDF confere a fidelidade). Trocar o arquivo
// exige novo deploy das funções. Fica aqui (e não em src/pdf/certificado.js)
// para o checklist do admin conferir a presença sem carregar pdf-lib.
const ARQUIVO_MARCA_CAIXA = path.join(__dirname, "..", "assets", "marca", "caixa-oficial.png");

/** Emulador local (functions ou processo de teste ligado ao Firestore emulado). */
function emEmulador() {
  return process.env.FUNCTIONS_EMULATOR === "true" || !!process.env.FIRESTORE_EMULATOR_HOST;
}

/**
 * O PDF pode usar a marca oficial? Só se o arquivo estiver no deploy. No
 * emulador o arquivo é dispensado (o PDF de teste mostra o marcador) para o
 * roteiro de integração poder abrir uma sessão "real".
 */
function marcaCaixaDisponivel() {
  return fs.existsSync(ARQUIVO_MARCA_CAIXA) || emEmulador();
}

module.exports = {
  REGIAO,
  FUSO,
  CHAVE_DADOS,
  CHAVE_HMAC,
  SEGREDOS,
  ADMIN_UIDS,
  adminUids,
  CORS_ORIGENS,
  URL_SITE,
  COL,
  POLITICA,
  TEMPLATE_CERTIFICADO,
  ARQUIVO_MARCA_CAIXA,
  emEmulador,
  marcaCaixaDisponivel,
};
