'use strict';

// Relatórios em PDF: VISAO → HTML → Chrome headless (Puppeteer) → medição e
// ajuste das páginas (medicao.js) → PDF. O HTML sai de gerador.js (relatório
// consolidado da sessão) ou de escola.js (relatório de uma escola, quando a
// VISAO é a da escola: V.tipo === 'escola').
//
// Roda na função caixaRelatorio (index.js), separada do caixaAdmin porque o
// Chrome pede memória (2 GiB) e uma página por vez (concorrência 1). O
// navegador fica aberto entre chamadas na mesma instância.
//
// Segurança: o HTML não tem script e toda requisição da página é recusada
// (fontes e logos vão como data: URIs). O conteúdo digitado no admin passa
// por esc() no gerador. Assim o Chrome do servidor nunca busca nada na rede.

const fs = require('fs');
const path = require('path');
const { gerarHtml } = require('./gerador');
const { gerarHtmlEscola } = require('./escola');
const { medirPaginas, conferirFontes, proximosAjustes, descreverProblemas, MAX_VOLTAS } = require('./medicao');

const ASSETS = path.join(__dirname, '..', '..', 'assets');
const PESOS = [400, 500, 600, 700];
const ARQ_FONTE = { 400: 'FiraSans-Regular.ttf', 500: 'FiraSans-Medium.ttf', 600: 'FiraSans-SemiBold.ttf', 700: 'FiraSans-Bold.ttf' };
const TIMEOUT_MS = 90000;

let recursosCache = null;
function recursos() {
  if (recursosCache) return recursosCache;
  const dataUri = (arq, tipo) => `data:${tipo};base64,${fs.readFileSync(arq).toString('base64')}`;
  const fontes = {};
  for (const w of PESOS) fontes[w] = dataUri(path.join(ASSETS, 'fontes', ARQ_FONTE[w]), 'font/ttf');
  recursosCache = {
    fontes,
    logoAlun: dataUri(path.join(ASSETS, 'marca', 'alun-business-preto.png'), 'image/png'),
    logoCaixa: dataUri(path.join(ASSETS, 'marca', 'caixa-logotipo.svg'), 'image/svg+xml'),
  };
  return recursosCache;
}

/** Fontes e logos do documento; o da Caixa só com a marca aprovada na sessão. */
function recursosDoDocumento(logoCaixa) {
  const rec = recursos();
  return { fontes: rec.fontes, logoAlun: rec.logoAlun, logoCaixa: logoCaixa === true ? rec.logoCaixa : null };
}

// O Chrome baixado na instalação fica em node_modules/.puppeteer_cache
// (puppeteer.config.cjs). Fixar o caminho aqui não depende do diretório de
// trabalho do processo.
function ambientePuppeteer() {
  if (!process.env.PUPPETEER_CACHE_DIR) process.env.PUPPETEER_CACHE_DIR = path.join(__dirname, '..', '..', 'node_modules', '.puppeteer_cache');
}

let navegadorPromessa = null;

async function navegador() {
  if (navegadorPromessa) {
    const b = await navegadorPromessa.catch(() => null);
    if (b && b.connected) return b;
    navegadorPromessa = null;
  }
  ambientePuppeteer();
  navegadorPromessa = (async () => {
    // Puppeteer é ESM: import dinâmico a partir deste módulo CommonJS.
    const { default: puppeteer } = await import('puppeteer');
    const linux = process.platform === 'linux';
    const b = await puppeteer.launch({
      headless: true,
      timeout: 60000,
      args: [
        // No contêiner do Cloud Functions não há sandbox do Chrome. A página
        // não tem script nem rede (ver acima), e o conteúdo é escapado.
        ...(linux ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
        '--disable-dev-shm-usage',
        '--disable-gpu',
        // Métricas de texto sem hinting: no Linux o layout fica igual ao do
        // Chrome do Mac em que o mock-up foi calibrado.
        '--font-render-hinting=none',
      ],
    });
    b.on('disconnected', () => { navegadorPromessa = null; });
    return b;
  })();
  try {
    return await navegadorPromessa;
  } catch (e) {
    navegadorPromessa = null;
    throw e;
  }
}

async function fecharNavegador() {
  const p = navegadorPromessa;
  navegadorPromessa = null;
  if (!p) return;
  const b = await p.catch(() => null);
  if (b) await b.close().catch(() => {});
}

/**
 * gerarPdf(V, { logoCaixa, retratoEm, ajustesIniciais })
 * → { pdf: Buffer, paginas, voltas, ajustes, avisos: [texto], versao }
 *
 * logoCaixa: true para pôr o logo da Caixa (marca aprovada na sessão).
 * avisos: o que a medição ainda acusa depois do laço (o PDF sai mesmo assim,
 * e o admin vê a lista). Fonte que não carregou é erro: o layout foi
 * calibrado com a Fira Sans e sairia cortado.
 */
async function gerarPdf(V, { logoCaixa = false, retratoEm = null, ajustesIniciais = null } = {}) {
  const recursosDoc = recursosDoDocumento(logoCaixa);
  const gerar = V && V.tipo === 'escola' ? gerarHtmlEscola : gerarHtml;
  const b = await navegador();
  const contexto = await b.createBrowserContext();
  try {
    const page = await contexto.newPage();
    page.setDefaultTimeout(TIMEOUT_MS);
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (req.url().startsWith('data:')) req.continue().catch(() => {});
      else req.abort('blockedbyclient').catch(() => {});
    });
    await page.setViewport({ width: 1200, height: 900 });

    let ajustes = structuredClone(ajustesIniciais || { porPagina: {}, fichas: {} });
    ajustes.porPagina = ajustes.porPagina || {};
    ajustes.fichas = ajustes.fichas || {};
    let ult = null;
    for (let volta = 1; volta <= MAX_VOLTAS; volta += 1) {
      const r = gerar(V, { ajustes, recursos: recursosDoc, retratoEm });
      await page.setContent(r.html, { waitUntil: 'load', timeout: TIMEOUT_MS });
      const faltam = await page.evaluate(conferirFontes, PESOS);
      if (faltam.length) throw new Error(`Fonte do relatório não carregou (Fira Sans ${faltam.join(', ')}).`);
      const medida = await page.evaluate(medirPaginas);
      ult = { r, medida, ajustes, voltas: volta };
      const proximo = proximosAjustes(medida, r, ajustes);
      if (!proximo) break;
      ajustes = proximo;
    }
    const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true, tagged: true, timeout: TIMEOUT_MS });
    return {
      pdf: Buffer.from(pdf),
      paginas: ult.r.paginas,
      voltas: ult.voltas,
      ajustes: ult.ajustes,
      avisos: descreverProblemas(ult.medida),
      versao: ult.r.versao,
    };
  } finally {
    await contexto.close().catch(() => {});
  }
}

module.exports = { gerarPdf, fecharNavegador, recursos, recursosDoDocumento };
