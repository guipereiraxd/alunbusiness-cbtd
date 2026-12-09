'use strict';

/**
 * Certificado de participação (PRD §RF-09, DESIGN §8).
 *
 * Gera o PDF inteiro em memória: nada vai para disco nem para URL pública, e
 * quem chama decide o destino (anexo do e-mail). A página é A4 paisagem, fundo
 * claro, com as fontes Inter incorporadas em subconjunto (só os glifos usados
 * entram no arquivo, o que mantém o PDF bem abaixo de 400 KB).
 *
 * De propósito o certificado NÃO traz nível, respostas, e-mail, escola, carga
 * horária, assinatura desenhada nem selo: a conclusão do diagnóstico prova
 * participação na dinâmica, não presença integral nem avaliação individual.
 * A função nem recebe esses dados, para que ninguém os passe por engano.
 *
 * Fontes: Inter 4.001 (The Inter Project Authors), instâncias estáticas do
 * pacote oficial do Google Fonts, licença SIL OFL 1.1 em assets/fontes/OFL.txt.
 * Regular e SemiBold vêm da instância de texto (opsz 18) porque aparecem em
 * corpo pequeno; Bold vem da instância de título (opsz 28) porque só é usada
 * no nome, em 22–40 pt, onde o desenho de título fica mais fino e justo.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { PDFDocument, rgb } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');

const DIR_ASSETS = path.join(__dirname, '..', '..', 'assets');
const ARQUIVOS = {
  regular: path.join(DIR_ASSETS, 'fontes', 'Inter_18pt-Regular.ttf'),
  semibold: path.join(DIR_ASSETS, 'fontes', 'Inter_18pt-SemiBold.ttf'),
  bold: path.join(DIR_ASSETS, 'fontes', 'Inter_28pt-Bold.ttf'),
  alun: path.join(DIR_ASSETS, 'marca', 'alun-business-preto.png'),
  // Só existe quando os arquivos oficiais da nova marca Caixa chegarem e o uso
  // for aprovado (copiar o arquivo e refazer o deploy das funções). Até lá o
  // certificado mostra um marcador textual explícito. O caminho mora em
  // src/config.js para o checklist do admin conferir sem carregar pdf-lib.
  caixa: require('../config').ARQUIVO_MARCA_CAIXA,
};

// A4 paisagem em pontos (DESIGN §8).
const LARGURA = 841.89;
const ALTURA = 595.28;
const MARGEM = 72;
const LARGURA_UTIL = LARGURA - 2 * MARGEM;

// Cores da nova marca Caixa, dos tokens publicados pela Central da Marca
// (marca.caixa.gov.br; os mesmos de caixa/assets/caixa.css). A página fica
// clara para imprimir bem; o azul e o laranja entram no filete de destaque e
// nos planos diagonais do canto (grafismo genérico, sem desenhar o X do
// símbolo nem o logo). O logo continua pelo fluxo marcaAprovada.
const CORES = {
  fundo: rgb(1, 1, 1), //                #FFFFFF  background default
  moldura: rgb(0.784, 0.808, 0.847), // #C8CED8  gray-300
  linha: rgb(0.886, 0.898, 0.922), //   #E2E5EB  gray-200
  tinta: rgb(0, 0.075, 0.392), //       #001364  blue-900 (nome, título)
  texto: rgb(0, 0.075, 0.392), //       #001364  blue-900 (corpo)
  apoio: rgb(0.322, 0.345, 0.4), //     #525866  gray-600 (legendas; 7,1:1 sobre o fundo)
  marcador: rgb(0.478, 0.51, 0.569), // #7A8291  (marcador da marca pendente)
  azul: rgb(0, 0.2, 1), //              #0033FF  blue-500
  laranja: rgb(1, 0.541, 0.086), //     #FF8A16  orange-500
};

// Limites combinados com o restante do sistema: nome 2–150 caracteres
// (validação do servidor, DESIGN §4) e título de sessão curto o bastante para
// caber com folga mesmo com o nome mais longo (o teste cobre o pior caso).
const LIMITE_NOME = 150;
const LIMITE_TITULO = 180;
const LIMITE_DATA = 60;
const LIMITE_SIGNATARIO = 120;

// Faixas do nome (DESIGN §8): começa em 40 pt e desce até 22 pt, em até duas
// linhas. Uma linha só é preferida enquanto o corpo não cai abaixo de 30 pt;
// em duas linhas o teto é 34 pt para o nome não engolir a página.
const NOME_MAX = 40;
const NOME_MIN_UMA_LINHA = 30;
const NOME_MAX_DUAS_LINHAS = 34;
const NOME_MIN = 22;
// Partículas que soam mal no fim da primeira linha ("Albuquerque de / Sá").
const PARTICULAS = new Set([
  'de', 'da', 'do', 'das', 'dos', 'e', 'del', 'della', 'di', 'du', 'van', 'von',
  'der', 'den', 'la', 'le', 'y', "d'", 'd’',
]);

let cache = null;

// Lê fontes e logos uma vez por instância: o worker gera até 25 PDFs por
// rodada e reler ~1 MB de TTF a cada um seria desperdício.
function carregarRecursos() {
  if (cache) return cache;
  const bytes = {
    regular: fs.readFileSync(ARQUIVOS.regular),
    semibold: fs.readFileSync(ARQUIVOS.semibold),
    bold: fs.readFileSync(ARQUIVOS.bold),
    alun: fs.readFileSync(ARQUIVOS.alun),
    caixa: fs.existsSync(ARQUIVOS.caixa) ? fs.readFileSync(ARQUIVOS.caixa) : null,
  };
  // Instâncias fontkit próprias só para medir e obter o kerning; o pdf-lib
  // cria as dele ao incorporar (e é por elas que o subconjunto é montado).
  const medidores = {
    regular: fontkit.create(bytes.regular),
    semibold: fontkit.create(bytes.semibold),
    bold: fontkit.create(bytes.bold),
  };
  cache = { bytes, medidores };
  return cache;
}

/**
 * Normaliza texto vindo de dados do usuário ou da configuração: NFC (acentos
 * compostos, que a Inter desenha como um glifo só), sem caracteres de controle
 * nem marcas de direção bidi (que não têm glifo e poderiam embaralhar a leitura),
 * espaços colapsados.
 */
function limparTexto(valor) {
  if (valor === null || valor === undefined) return '';
  return String(valor)
    .normalize('NFC')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    .replace(/[​‎‏‪-‮⁠⁦-⁩﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Acabamento tipográfico de impressão: apóstrofo reto vira ’ ("D’Ávila",
 * "Sant’Anna") e aspas retas pareadas viram “ ”. Com número ímpar de aspas
 * não há como saber qual abre, então ficam como vieram.
 */
function tipografia(texto) {
  let s = texto.replace(/'/g, '’');
  if ((s.match(/"/g) || []).length % 2 === 0) {
    let abre = true;
    s = s.replace(/"/g, () => {
      const aspa = abre ? '“' : '”';
      abre = !abre;
      return aspa;
    });
  }
  return s;
}

/** Nome do anexo pedido pelo PRD, sem PII: Certificado_CAIXA_<codigo>.pdf */
function nomeArquivoCertificado(codigo) {
  const limpo = String(codigo || '').toUpperCase().replace(/[^A-Z0-9-]/g, '');
  return `Certificado_CAIXA_${limpo || 'sem-codigo'}.pdf`;
}

/**
 * Caracteres que a Inter não desenha (sairiam como caixinha vazia). O PDF é
 * gerado mesmo assim; o servidor pode usar isto para avisar no envio de teste
 * ou no suporte.
 */
function glifosAusentes(texto) {
  const { medidores } = carregarRecursos();
  const faltando = new Set();
  for (const ch of limparTexto(texto)) {
    if (ch === ' ') continue;
    const cp = ch.codePointAt(0);
    if (!medidores.bold.hasGlyphForCodePoint(cp) || !medidores.regular.hasGlyphForCodePoint(cp)) {
      faltando.add(ch);
    }
  }
  return [...faltando];
}

// ---------------------------------------------------------------------------
// Texto com kerning
//
// O pdf-lib escreve só os ids dos glifos e posiciona cada um pela largura
// bruta, descartando o kerning da fonte. Em 40 pt isso abre buracos visíveis
// ("Ta", "Vâ", "AV"). Aqui o texto é dividido nos pontos em que a fonte pede
// ajuste e cada trecho é desenhado na posição já corrigida. Medir e desenhar
// usam o mesmo cálculo, então alinhamento e quebra de linha batem.
// ---------------------------------------------------------------------------

function criarFonte(pdfFont, medidor) {
  return { pdf: pdfFont, fk: medidor, escala: 1 / medidor.unitsPerEm };
}

/**
 * Correção do subconjunto TrueType do fontkit 1.1.1 (usado pelo pdf-lib).
 *
 * O subsetter copia cada glifo do `glyf` com o tamanho original e, se o total
 * couber em 16 bits, grava o `loca` no formato curto, que guarda offset/2.
 * A Inter tem registros de glifo com tamanho ímpar, então os offsets perdem o
 * bit baixo e a maior parte das letras sai em branco no PDF (visto no poppler
 * e no Quartz do macOS; o texto extraído fica certo, só o desenho some).
 * Completar cada glifo com zeros até múltiplo de 4 é permitido pela
 * especificação TrueType e deixa todos os offsets pares.
 *
 * Depende de internos (embedder.subset, _addGlyph, glyf, offset). Se uma
 * atualização do pdf-lib/fontkit mudar isso, falhamos alto em vez de gerar
 * certificados com letras faltando; o teste de PDF também confere os glifos.
 */
function corrigirSubconjunto(pdfFont) {
  const subset = pdfFont && pdfFont.embedder && pdfFont.embedder.subset;
  if (!subset || typeof subset._addGlyph !== 'function') {
    throw new Error('pdf-lib/fontkit mudou: não foi possível ajustar o subconjunto da fonte.');
  }
  if (subset.__alinhado) return;
  const original = subset._addGlyph;
  subset._addGlyph = function adicionarGlifoAlinhado(gid) {
    const indice = original.call(this, gid);
    const dados = this.glyf[indice];
    const resto = dados.length % 4;
    if (resto) {
      const enchimento = 4 - resto;
      // Usa a mesma classe de Buffer do fontkit (ele embute um polyfill e o
      // stream interno recusa o Buffer nativo do Node).
      const Classe = dados.constructor;
      const novo = typeof Classe.alloc === 'function'
        ? Classe.alloc(dados.length + enchimento)
        : new Classe(dados.length + enchimento);
      novo.set(dados, 0);
      this.glyf[indice] = novo;
      this.offset += enchimento;
    }
    return indice;
  };
  subset.__alinhado = true;
}

/** Prefixo de subconjunto ("ABCDEF+") exigido pela especificação PDF. */
function nomeSubconjunto(nomeBase) {
  const letras = [...crypto.randomBytes(6)].map((b) => String.fromCharCode(65 + (b % 26))).join('');
  return `${letras}+${nomeBase}`;
}

async function incorporarFonte(doc, bytes, nomeBase, medidor) {
  const pdfFont = await doc.embedFont(bytes, { subset: true, customName: nomeSubconjunto(nomeBase) });
  corrigirSubconjunto(pdfFont);
  return criarFonte(pdfFont, medidor);
}

// A largura em unidades da fonte não depende do tamanho; guardá-la evita
// refazer o layout a cada tentativa de tamanho do nome e do corpo.
const larguras = new WeakMap();

function unidades(fk, texto) {
  let mapa = larguras.get(fk);
  if (!mapa || mapa.size > 5000) {
    mapa = new Map();
    larguras.set(fk, mapa);
  }
  let valor = mapa.get(texto);
  if (valor === undefined) {
    const run = fk.layout(texto);
    let soma = 0;
    for (const p of run.positions) soma += p.xAdvance;
    valor = { soma, glifos: run.glyphs.length };
    mapa.set(texto, valor);
  }
  return valor;
}

function medir(fonte, texto, tamanho, tracking = 0) {
  if (!texto) return 0;
  const { soma, glifos } = unidades(fonte.fk, texto);
  return soma * fonte.escala * tamanho + tracking * tamanho * Math.max(0, glifos - 1);
}

function desenhar(pagina, fonte, texto, x, y, tamanho, cor, tracking = 0) {
  if (!texto) return;
  const run = fonte.fk.layout(texto);
  const k = fonte.escala * tamanho;
  const trechos = [];
  let trecho = '';
  let inicio = 0;
  let cursor = 0;
  let reconstruido = '';
  for (let i = 0; i < run.glyphs.length; i += 1) {
    const g = run.glyphs[i];
    const p = run.positions[i];
    const chars = String.fromCodePoint(...(g.codePoints || []));
    trecho += chars;
    reconstruido += chars;
    cursor += p.xAdvance * k + (i < run.glyphs.length - 1 ? tracking * tamanho : 0);
    const ajustado = p.xAdvance !== g.advanceWidth || tracking !== 0;
    if (ajustado) {
      trechos.push({ t: trecho, x: inicio });
      trecho = '';
      inicio = cursor;
    }
  }
  if (trecho) trechos.push({ t: trecho, x: inicio });
  // Se a reconstrução não bater (ligadura ou sequência que a fonte remapeou),
  // desenhar o texto inteiro é mais seguro que arriscar trocar um caractere.
  if (reconstruido !== texto) {
    pagina.drawText(texto, { x, y, size: tamanho, font: fonte.pdf, color: cor });
    return;
  }
  for (const t of trechos) {
    pagina.drawText(t.t, { x: x + t.x, y, size: tamanho, font: fonte.pdf, color: cor });
  }
}

// ---------------------------------------------------------------------------
// Quebra de linha com fontes misturadas (corpo com o título em SemiBold)
// ---------------------------------------------------------------------------

/**
 * [{t, f, inteiro?}] → palavras [{pecas:[{t,f}], colado}] preservando a fonte
 * de cada pedaço. `inteiro` mantém o token numa linha só (a data não deve
 * quebrar em "1º de / dezembro").
 */
function paraPalavras(tokens) {
  const palavras = [];
  let atual = null;
  for (const { t, f, inteiro } of tokens) {
    const partes = inteiro ? [String(t)] : String(t).split(' ');
    partes.forEach((parte, i) => {
      if (i > 0) atual = null; // houve espaço antes desta parte
      if (!parte) return;
      if (!atual) {
        atual = { pecas: [], colado: false };
        palavras.push(atual);
      }
      atual.pecas.push({ t: parte, f });
    });
  }
  return palavras;
}

function larguraPalavra(palavra, tamanho) {
  return palavra.pecas.reduce((s, p) => s + medir(p.f, p.t, tamanho), 0);
}

/**
 * Palavra mais larga que a linha (URL, nome sem espaços) é fatiada por
 * caractere; as fatias seguintes ficam "coladas" (sem espaço antes). Melhor
 * quebrar no meio do que cortar ou vazar da página.
 */
function fatiarPalavra(palavra, tamanho, largura) {
  if (larguraPalavra(palavra, tamanho) <= largura) return [palavra];
  const fatias = [];
  let atual = { pecas: [], colado: palavra.colado };
  for (const peca of palavra.pecas) {
    for (const ch of peca.t) {
      // Mede a fatia inteira com o caractere novo, e não a soma de larguras
      // isoladas: o kerning pode ser positivo (na Inter Bold "AA" alarga).
      const ultima = atual.pecas[atual.pecas.length - 1];
      const tentativa = ultima && ultima.f === peca.f
        ? { ...atual, pecas: [...atual.pecas.slice(0, -1), { t: ultima.t + ch, f: peca.f }] }
        : { ...atual, pecas: [...atual.pecas, { t: ch, f: peca.f }] };
      if (atual.pecas.length && larguraPalavra(tentativa, tamanho) > largura) {
        fatias.push(atual);
        atual = { pecas: [{ t: ch, f: peca.f }], colado: true };
      } else {
        atual = tentativa;
      }
    }
  }
  if (atual.pecas.length) fatias.push(atual);
  return fatias;
}

/** Linha (lista de palavras) → trechos de mesma fonte, com os espaços dentro. */
function montarTrechos(palavras) {
  const trechos = [];
  palavras.forEach((palavra, i) => {
    palavra.pecas.forEach((peca, j) => {
      const espaco = i > 0 && j === 0 && !palavra.colado;
      const ultimo = trechos[trechos.length - 1];
      if (espaco && ultimo) ultimo.t += ' '; // o espaço fica com a fonte anterior
      if (ultimo && ultimo.f === peca.f) ultimo.t += peca.t;
      else trechos.push({ t: peca.t, f: peca.f });
    });
  });
  return trechos;
}

function larguraLinha(palavras, tamanho) {
  return montarTrechos(palavras).reduce((s, tr) => s + medir(tr.f, tr.t, tamanho), 0);
}

/** Quebra gulosa (texto corrido, alinhado à esquerda, sem hifenização). */
function quebrarGuloso(palavras, tamanho, largura) {
  const fatiadas = palavras.flatMap((p) => fatiarPalavra(p, tamanho, largura));
  const linhas = [];
  let atual = [];
  for (const palavra of fatiadas) {
    const teste = atual.concat(palavra);
    if (atual.length && larguraLinha(teste, tamanho) > largura) {
      linhas.push(atual);
      atual = [{ ...palavra, colado: false }];
    } else {
      atual = teste;
    }
  }
  if (atual.length) linhas.push(atual);
  return linhas;
}

/**
 * Melhor divisão do nome em duas linhas: a que deixa as duas com largura mais
 * parecida (fica mais equilibrado que a quebra gulosa), evitando terminar a
 * primeira linha numa partícula como "de" ou "da". null se não couber.
 */
function quebrarEmDuas(palavras, tamanho, largura) {
  let melhor = null;
  for (let i = 1; i < palavras.length; i += 1) {
    const a = palavras.slice(0, i);
    const b = palavras.slice(i).map((p, j) => (j === 0 ? { ...p, colado: false } : p));
    const wa = larguraLinha(a, tamanho);
    const wb = larguraLinha(b, tamanho);
    if (wa > largura || wb > largura) continue;
    const fim = a[a.length - 1].pecas.map((p) => p.t).join('').toLowerCase();
    const custo = Math.max(wa, wb) + (PARTICULAS.has(fim) ? largura * 0.2 : 0);
    if (!melhor || custo < melhor.custo) melhor = { custo, linhas: [a, b] };
  }
  return melhor ? melhor.linhas : null;
}

/**
 * Tamanho e linhas do nome. Ordem de preferência:
 * 1) uma linha de 40 a 30 pt; 2) duas linhas equilibradas de 34 a 22 pt;
 * 3) uma linha de 29 a 22 pt (nome sem espaços); 4) fora do previsto (só com
 * entradas extremas): três linhas a 22 pt, encolhendo até 14 pt se preciso.
 * Nunca corta: o último recurso ainda fatia palavras gigantes por caractere.
 */
function ajustarNome(nome, fonte, largura) {
  const palavras = paraPalavras([{ t: nome, f: fonte }]);
  const resultado = (tamanho, linhas, foraDoPadrao = false) => ({
    tamanho,
    linhas: linhas.map((l) => montarTrechos(l)),
    foraDoPadrao,
  });
  for (let s = NOME_MAX; s >= NOME_MIN_UMA_LINHA; s -= 1) {
    if (larguraLinha(palavras, s) <= largura) return resultado(s, [palavras]);
  }
  for (let s = NOME_MAX_DUAS_LINHAS; s >= NOME_MIN; s -= 1) {
    const duas = quebrarEmDuas(palavras, s, largura);
    if (duas) return resultado(s, duas);
  }
  for (let s = NOME_MIN_UMA_LINHA - 1; s >= NOME_MIN; s -= 1) {
    if (larguraLinha(palavras, s) <= largura) return resultado(s, [palavras]);
  }
  for (let s = NOME_MIN; s >= 14; s -= 1) {
    const linhas = quebrarGuloso(palavras, s, largura);
    if (linhas.length <= 3 || s === 14) return resultado(s, linhas, true);
  }
  // Inalcançável (o laço acima sempre retorna em 14 pt); fica só para o
  // contrato da função nunca devolver undefined se alguém mexer nos limites.
  return resultado(14, quebrarGuloso(palavras, 14, largura), true);
}

// ---------------------------------------------------------------------------
// Composição da página
// ---------------------------------------------------------------------------

function validarEntrada(dados) {
  const nome = limparTexto(dados.nome);
  const titulo = limparTexto(dados.titulo);
  const dataTexto = limparTexto(dados.dataTexto);
  const codigo = limparTexto(dados.codigo).toUpperCase();
  const signatario = dados.signatario == null ? '' : String(dados.signatario);
  const erros = [];
  if (nome.length < 2) erros.push('nome');
  if (!titulo) erros.push('titulo');
  if (!dataTexto) erros.push('dataTexto');
  if ([...nome].length > LIMITE_NOME) erros.push(`nome acima de ${LIMITE_NOME} caracteres`);
  if ([...titulo].length > LIMITE_TITULO) erros.push(`titulo acima de ${LIMITE_TITULO} caracteres`);
  if ([...dataTexto].length > LIMITE_DATA) erros.push(`dataTexto acima de ${LIMITE_DATA} caracteres`);
  if (codigo && !/^[A-Z0-9-]{1,32}$/.test(codigo)) erros.push('codigo');
  if (signatario.length > LIMITE_SIGNATARIO * 2) erros.push('signatario');
  if (erros.length) {
    const e = new TypeError(`Dados do certificado inválidos: ${erros.join(', ')}.`);
    e.campos = erros;
    throw e;
  }
  // Signatário aceita uma segunda linha opcional (cargo/organização) separada
  // por quebra de linha ou " | ": "Guilherme Pereira | Alun Business".
  const [sigNome = '', ...sigResto] = signatario.split(/\r?\n|\s\|\s/);
  return {
    nome: tipografia(nome),
    titulo: tipografia(titulo),
    dataTexto,
    codigo,
    signatario: tipografia(limparTexto(sigNome).slice(0, LIMITE_SIGNATARIO)),
    signatarioCargo: tipografia(limparTexto(sigResto.join(' · ')).slice(0, LIMITE_SIGNATARIO)),
  };
}

// Métricas verticais da Inter em em: altura das maiúsculas e descendente.
const CAP = 0.727;
const DESC = 0.242;

/**
 * Gera o certificado.
 * @param {object} dados
 * @param {string} dados.nome        nome completo como o participante digitou
 * @param {string} dados.titulo      título real da palestra/dinâmica
 * @param {string} dados.dataTexto   data já por extenso ("1º de dezembro de 2026")
 * @param {string} [dados.codigo]    código único "CX-XXXX-XXXX" (não é público)
 * @param {string|null} [dados.signatario] nome aprovado; 2ª linha opcional após "\n" ou " | "
 * @param {boolean} [dados.marcaAprovada] uso da marca Caixa aprovado para este certificado
 * @param {object} [opcoes] só para testes: { marcaCaixaPng: Uint8Array, agora: Date }
 * @returns {Promise<Uint8Array>}
 */
async function gerarCertificado(dados = {}, opcoes = {}) {
  const d = validarEntrada(dados);
  const { bytes, medidores } = carregarRecursos();
  const agora = opcoes.agora instanceof Date ? opcoes.agora : new Date();

  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  // Metadados: título e autor do DESIGN §8; assunto = título da palestra (sem
  // PII); produtor/criador sobrescritos para não anunciar a biblioteca.
  doc.setTitle('Certificado de participação', { showInWindowTitleBar: true });
  doc.setAuthor('Alun Business');
  doc.setSubject(d.titulo);
  doc.setCreator('Alun Business');
  doc.setProducer('Alun Business');
  doc.setLanguage('pt-BR');
  doc.setCreationDate(agora);
  doc.setModificationDate(agora);

  const f = {
    regular: await incorporarFonte(doc, bytes.regular, 'Inter-Regular', medidores.regular),
    semibold: await incorporarFonte(doc, bytes.semibold, 'Inter-SemiBold', medidores.semibold),
    bold: await incorporarFonte(doc, bytes.bold, 'Inter-Bold', medidores.bold),
  };

  const pagina = doc.addPage([LARGURA, ALTURA]);

  // Fundo branco e moldura fina: sóbrio e imprime bem.
  pagina.drawRectangle({ x: 0, y: 0, width: LARGURA, height: ALTURA, color: CORES.fundo });
  pagina.drawRectangle({
    x: 24, y: 24, width: LARGURA - 48, height: ALTURA - 48,
    borderColor: CORES.moldura, borderWidth: 0.75,
  });
  // Planos diagonais no canto superior direito (azul e, no vértice, laranja),
  // por cima do canto da moldura. Catetos de 104 pt: a hipotenusa passa a
  // ~27 pt do rótulo "CÓDIGO", que nunca fica coberto.
  const PLANO = 104;
  pagina.drawSvgPath(`M 0 0 L ${PLANO} 0 L ${PLANO} ${PLANO} Z`, { x: LARGURA - PLANO, y: ALTURA, color: CORES.azul });
  pagina.drawSvgPath(`M 0 0 L ${PLANO / 2} 0 L ${PLANO / 2} ${PLANO / 2} Z`, { x: LARGURA - PLANO / 2, y: ALTURA, color: CORES.laranja });

  // --- Cabeçalho: Caixa à esquerda (lidera a identidade), código à direita.
  const topoCab = ALTURA - 64;
  const marcaPng = opcoes.marcaCaixaPng || bytes.caixa;
  if (dados.marcaAprovada === true && marcaPng) {
    // Arquivo oficial: só reduz proporcionalmente, nunca recolore nem recorta.
    const img = await doc.embedPng(marcaPng);
    const escala = Math.min(40 / img.height, 170 / img.width);
    const w = img.width * escala;
    const h = img.height * escala;
    pagina.drawImage(img, { x: MARGEM, y: topoCab - h, width: w, height: h });
  } else {
    // Marcador explícito de pendência: texto neutro em moldura tracejada, sem
    // imitar o desenho do logo. Só serve para o envio de teste e para sessão
    // de demonstração. Em sessão real, o certificado só sai com o envio
    // ligado, e o envio só fica ligado com o item "Certificado configurado e
    // testado" cumprido (marcaAprovada, arquivo oficial no deploy e envio de
    // teste da configuração atual). O checklist confere isso ao abrir com o
    // envio ligado. Com a sessão aberta ou encerrada, sessoes.salvar recusa
    // ligar o envio sem o item, retirar a aprovação com ele ligado e mudar o
    // conteúdo testado com ele ligado (A15, admin.js). Com o envio suspenso,
    // a sessão real pode abrir sem marcaAprovada, e aí só o PDF de teste usa
    // o marcador. Se o deploy perder o arquivo depois da abertura, o worker
    // (envios.prepararMensagem) recusa gerar o PDF de sessão real com
    // marcaAprovada.
    const w = 150;
    const h = 46;
    pagina.drawRectangle({
      x: MARGEM, y: topoCab - h, width: w, height: h,
      borderColor: CORES.marcador, borderWidth: 0.8, borderDashArray: [3, 2.5],
    });
    const rotulo = 'Caixa';
    const tr = 18;
    desenhar(pagina, f.bold, rotulo, MARGEM + (w - medir(f.bold, rotulo, tr)) / 2, topoCab - 25, tr, CORES.marcador);
    const legenda = 'marca oficial pendente';
    const tl = 7;
    desenhar(pagina, f.regular, legenda, MARGEM + (w - medir(f.regular, legenda, tl)) / 2, topoCab - 37, tl, CORES.marcador);
  }

  if (d.codigo) {
    const direita = LARGURA - MARGEM;
    const rot = 'CÓDIGO';
    const tRot = 7;
    const trk = 0.08;
    desenhar(pagina, f.semibold, rot, direita - medir(f.semibold, rot, tRot, trk), topoCab - 12, tRot, CORES.apoio, trk);
    const tCod = 10;
    desenhar(pagina, f.semibold, d.codigo, direita - medir(f.semibold, d.codigo, tCod), topoCab - 27, tCod, CORES.texto);
  }

  // --- Rodapé: filete, signatário (se aprovado) e assinatura da realização.
  const yFilete = 116;
  pagina.drawLine({
    start: { x: MARGEM, y: yFilete }, end: { x: LARGURA - MARGEM, y: yFilete },
    thickness: 0.6, color: CORES.linha,
  });
  const baseRodape = 76;
  if (d.signatario) {
    const tN = 11;
    desenhar(pagina, f.semibold, d.signatario, MARGEM, baseRodape + (d.signatarioCargo ? 14 : 4), tN, CORES.tinta);
    if (d.signatarioCargo) {
      desenhar(pagina, f.regular, d.signatarioCargo, MARGEM, baseRodape, 9, CORES.apoio);
    }
  }
  const logo = await doc.embedPng(bytes.alun);
  const hLogo = 15;
  const wLogo = (logo.width / logo.height) * hLogo;
  const xLogo = LARGURA - MARGEM - wLogo;
  pagina.drawImage(logo, { x: xLogo, y: baseRodape, width: wLogo, height: hLogo });
  const realiz = 'REALIZAÇÃO';
  const tR = 7;
  const tkR = 0.08;
  desenhar(pagina, f.semibold, realiz, xLogo - 12 - medir(f.semibold, realiz, tR, tkR), baseRodape + 4, tR, CORES.apoio, tkR);

  // --- Bloco central: título, frase de abertura, nome e texto do PRD RF-09.
  const nome = ajustarNome(d.nome, f.bold, LARGURA_UTIL);
  // Texto do PRD RF-09, em sequência com a abertura e o nome acima.
  const tokensCorpo = [
    { t: 'na palestra ', f: f.regular },
    { t: d.titulo, f: f.semibold },
    { t: ', realizada em ', f: f.regular },
    { t: d.dataTexto, f: f.regular, inteiro: true },
    {
      t: ', em conjunto com a Caixa, contribuindo para a reflexão sobre o futuro '
        + 'da educação corporativa e dos ecossistemas de aprendizagem.',
      f: f.regular,
    },
  ];
  const palavrasCorpo = paraPalavras(tokensCorpo);
  const larguraCorpo = 600;

  const areaTopo = topoCab - 46 - 34; // abaixo do cabeçalho
  const areaBase = yFilete + 34; // acima do rodapé
  const areaAltura = areaTopo - areaBase;

  const tTitulo = 26;
  const tAbertura = 14;
  const entrelinhaNome = 1.14;

  // Mede o bloco para um tamanho de corpo e um fator de respiro; o laço abaixo
  // reduz primeiro o corpo e depois os respiros até caber, sem nunca cortar.
  const medirBloco = (tCorpo, respiro) => {
    const linhasCorpo = quebrarGuloso(palavrasCorpo, tCorpo, larguraCorpo);
    const g = {
      filete: 3,
      fileteTitulo: 20 * respiro,
      tituloAbertura: 26 * respiro,
      aberturaNome: 16 * respiro,
      nomeCorpo: 20 * respiro,
    };
    const lhCorpo = tCorpo * 1.55;
    const lhNome = nome.tamanho * entrelinhaNome;
    const altura = g.filete + g.fileteTitulo + CAP * tTitulo + DESC * tTitulo + g.tituloAbertura
      + CAP * tAbertura + DESC * tAbertura + g.aberturaNome
      + CAP * nome.tamanho + lhNome * (nome.linhas.length - 1) + DESC * nome.tamanho + g.nomeCorpo
      + CAP * tCorpo + lhCorpo * (linhasCorpo.length - 1) + DESC * tCorpo;
    return { altura, linhasCorpo, g, lhCorpo, lhNome, tCorpo };
  };

  let bloco = null;
  for (const respiro of [1, 0.85, 0.7, 0.55]) {
    for (const tCorpo of [14, 13.5, 13, 12.5, 12, 11.5, 11]) {
      const m = medirBloco(tCorpo, respiro);
      if (m.altura <= areaAltura) {
        bloco = m;
        break;
      }
    }
    if (bloco) break;
  }
  // Com os limites de LIMITE_NOME/LIMITE_TITULO o teste garante que sempre
  // cabe; se um dia não couber, desenha no menor tamanho em vez de falhar o
  // envio (o rodapé fica a 34 pt do bloco, que é a folga de segurança).
  if (!bloco) bloco = medirBloco(11, 0.55);

  // Centraliza no espaço livre com leve viés para cima (centro óptico).
  const sobra = areaAltura - bloco.altura;
  let y = areaTopo - sobra * 0.42;

  pagina.drawRectangle({ x: MARGEM, y: y - bloco.g.filete, width: 28, height: bloco.g.filete, color: CORES.azul });
  pagina.drawRectangle({ x: MARGEM + 28, y: y - bloco.g.filete, width: 12, height: bloco.g.filete, color: CORES.laranja });
  y -= bloco.g.filete + bloco.g.fileteTitulo + CAP * tTitulo;
  desenhar(pagina, f.semibold, 'Certificado de participação', MARGEM, y, tTitulo, CORES.tinta);

  y -= DESC * tTitulo + bloco.g.tituloAbertura + CAP * tAbertura;
  desenhar(pagina, f.regular, 'A Alun Business agradece a participação de', MARGEM, y, tAbertura, CORES.texto);

  y -= DESC * tAbertura + bloco.g.aberturaNome + CAP * nome.tamanho;
  nome.linhas.forEach((trechos, i) => {
    if (i > 0) y -= bloco.lhNome;
    let x = MARGEM;
    for (const tr of trechos) {
      desenhar(pagina, tr.f, tr.t, x, y, nome.tamanho, CORES.tinta);
      x += medir(tr.f, tr.t, nome.tamanho);
    }
  });

  y -= DESC * nome.tamanho + bloco.g.nomeCorpo + CAP * bloco.tCorpo;
  bloco.linhasCorpo.forEach((linha, i) => {
    if (i > 0) y -= bloco.lhCorpo;
    let x = MARGEM;
    for (const tr of montarTrechos(linha)) {
      desenhar(pagina, tr.f, tr.t, x, y, bloco.tCorpo, tr.f === f.semibold ? CORES.tinta : CORES.texto);
      x += medir(tr.f, tr.t, bloco.tCorpo);
    }
  });

  return doc.save({ useObjectStreams: true });
}

module.exports = {
  gerarCertificado,
  nomeArquivoCertificado,
  glifosAusentes,
  limparTexto,
  LIMITE_NOME,
  LIMITE_TITULO,
  // O admin valida os textos da sessão com os mesmos limites (teste em
  // servidor.test.js); sem isso o worker só descobriria o excesso no envio.
  LIMITE_DATA,
  LIMITE_SIGNATARIO,
  // Expostos só para os testes de layout (não fazem parte do contrato).
  _internos: { ajustarNome, carregarRecursos, medir, criarFonte, NOME_MIN, NOME_MAX },
};
