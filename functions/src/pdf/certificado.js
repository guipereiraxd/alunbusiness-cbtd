'use strict';

/**
 * Certificado de participação (PRD §RF-09, DESIGN §8).
 *
 * Gera o PDF inteiro em memória: nada vai para disco nem para URL pública, e
 * quem chama decide o destino (anexo do e-mail). A página é A4 paisagem, com
 * as fontes Inter incorporadas em subconjunto (só os glifos usados entram no
 * arquivo, o que mantém o PDF bem abaixo de 400 KB).
 *
 * Fundo (assets/certificado/fundo.jpg, obrigatório como as fontes): arte
 * desenhada para este certificado pelo responsável do projeto em 09/12/2026,
 * com moldura azul e laranja de cantos arredondados, um X forte nos cantos
 * superior esquerdo e inferior direito e X esmaecidos nos outros dois. É arte
 * do projeto, não grafismo oficial da Caixa. A primeira versão trazia
 * "Caixa | Alun Business" no topo, mas com os logos redesenhados fora de
 * proporção (o Caixa com razão 4,55 contra 4,205 do arquivo oficial; o Alun
 * com 8,37 contra 8,615). Por fidelidade às marcas, o fundo usado é a versão
 * do mesmo desenho exportada sem os logos, e o cabeçalho é desenhado aqui, no
 * lugar em que estava, com os arquivos oficiais só reduzidos. Como o fundo é
 * simétrico e o cabeçalho é centrado, todo o texto também é centrado, e
 * nenhuma linha encosta nos grafismos dos cantos (ver ZONAS). Receita do
 * fundo e o que fazer se ele mudar: README da área (Deploy, passo 4).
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
  // PNG do logo oficial (ver src/config.js). Só entra no PDF com
  // marcaAprovada; sem aprovação, ou num deploy que perdeu o arquivo, o
  // certificado mostra um marcador textual explícito. O caminho mora em
  // src/config.js para o checklist do admin conferir sem carregar pdf-lib.
  caixa: require('../config').ARQUIVO_MARCA_CAIXA,
  // Obrigatório, como as fontes: sem ele o certificado não sai (ver o topo).
  fundo: path.join(DIR_ASSETS, 'certificado', 'fundo.jpg'),
};

// A4 paisagem em pontos (DESIGN §8). Coordenadas do pdf-lib: origem embaixo
// à esquerda.
const LARGURA = 841.89;
const ALTURA = 595.28;
const CENTRO_X = LARGURA / 2;

// Cores da nova marca Caixa, dos tokens publicados pela Central da Marca
// (marca.caixa.gov.br; os mesmos de caixa/assets/caixa.css). O azul e o
// laranja da moldura e dos cantos já vêm pintados no fundo, que é desenho do
// responsável do projeto (09/12/2026, ver o topo), não arte da Central; aqui
// eles só reaparecem no filete curto acima do título. O resto é tinta escura
// sobre o papel quase branco do fundo, para ler e imprimir bem. O cinza do
// separador do cabeçalho é o da primeira versão da arte, que o trazia
// desenhado entre os logos.
const CORES = {
  tinta: rgb(0, 0.075, 0.392), //       #001364  blue-900 (nome, título)
  texto: rgb(0, 0.075, 0.392), //       #001364  blue-900 (corpo)
  apoio: rgb(0.322, 0.345, 0.4), //     #525866  gray-600 (legendas; 7,1:1 sobre o fundo)
  marcador: rgb(0.478, 0.51, 0.569), // #7A8291  (marcador da marca pendente)
  separador: rgb(0.463, 0.463, 0.463), // #767676 (separador do cabeçalho)
  azul: rgb(0, 0.2, 1), //              #0033FF  blue-500
  laranja: rgb(1, 0.541, 0.086), //     #FF8A16  orange-500
};

// ---------------------------------------------------------------------------
// Zonas do fundo
//
// Medidas em 09/12/2026 sobre o próprio fundo.jpg (1491 × 1055 px; 1 px =
// 841,89/1491 ≈ 0,565 pt), em pontos com a origem do pdf-lib. O papel do
// fundo é quase branco (254); cada zona é o retângulo que envolve todos os
// pixels de grafismo do canto, fora da faixa de 40 px da moldura, medido no
// JPEG e no PNG de origem e arredondado para fora: os X fortes nos cantos
// superior esquerdo e inferior direito e os X esmaecidos nos outros dois.
// Grafismo é pixel com algum canal abaixo de 248, e não de 238 como na
// primeira medição: os X se desfazem em degradê, e com 238 a ponta da perna
// de baixo do X esmaecido da direita ficava de fora (canal 241–246 até
// y ≈ 336, ainda visível no papel 254), então o nome largo encostava nela.
// 248 é o limiar mais alto que ainda separa grafismo de papel; com 252 o
// próprio papel já acende. INTERIOR é o que fica dentro daquela faixa (a
// linha da moldura passa a ~11–14 pt das bordas). Entre as zonas sobram uma
// coluna livre de cima a baixo (x 157–664) e uma faixa livre de ponta a ponta
// (y 188–335). A coluna não é simétrica (o X esmaecido da direita avança
// mais), então o que é centrado na página é medido pelo lado mais apertado.
//
// O teste de PDF trava o arquivo pelo SHA-256 (se o fundo mudar, ele falha
// até as zonas serem medidas de novo; receita no README) e, com o poppler
// instalado, renderiza o fundo e confere que fora das zonas só há papel.
// ---------------------------------------------------------------------------
const INTERIOR = Object.freeze({ x0: 22.6, y0: 22.6, x1: 819.3, y1: 572.7 });
const ZONAS = Object.freeze([
  Object.freeze({ canto: 'superior esquerdo', x0: 22, y0: 445, x1: 143, y1: 573 }),
  Object.freeze({ canto: 'superior direito', x0: 664, y0: 335, x1: 820, y1: 564 }),
  Object.freeze({ canto: 'inferior esquerdo', x0: 22, y0: 22, x1: 157, y1: 188 }),
  Object.freeze({ canto: 'inferior direito', x0: 708, y0: 22, x1: 820, y1: 139 }),
]);
// Distância mínima entre qualquer texto e uma zona. Como as zonas já incluem
// a franja clara do degradê e são retângulos em volta de diagonais, a folga
// real até a tinta visível costuma ser bem maior que esta.
const FOLGA_ZONA = 6;

// Coluna livre já com a folga (x 163–658), e a largura máxima de uma linha
// centrada na página que cabe nela (~474 pt, limitada pelo lado direito).
// Uma linha que cabe aqui nunca toca zona, em qualquer altura da página; é a
// medida de tudo, menos do nome (ver comporCorpo).
const COLUNA = Object.freeze({
  x0: Math.max(...ZONAS.filter((z) => z.x0 < CENTRO_X).map((z) => z.x1)) + FOLGA_ZONA,
  x1: Math.min(...ZONAS.filter((z) => z.x0 >= CENTRO_X).map((z) => z.x0)) - FOLGA_ZONA,
});
const LARGURA_COLUNA = 2 * Math.min(CENTRO_X - COLUNA.x0, COLUNA.x1 - CENTRO_X);
// O nome pode ir além da coluna, desde que cada linha fique inteira na faixa
// livre (conferido linha a linha), mas não até a moldura: nas prévias, um
// nome de ~690 pt quase encostava nos cantos e virava uma faixa mais larga
// que todo o resto. Com 640 pt sobram ~78 pt até a linha da moldura de cada
// lado; com 600 a hierarquia se invertia em nomes longos (um nome de ~94
// caracteres saía em 25 pt, abaixo do título de 26, e o pior caso em 20 pt,
// abaixo do mínimo de 22 do DESIGN §8).
const LARGURA_NOME_LARGA = 640;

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

// Lê fontes, logos e fundo uma vez por instância: o worker gera até 25 PDFs
// por rodada e reler ~1 MB de TTF a cada um seria desperdício.
function carregarRecursos() {
  if (cache) return cache;
  const bytes = {
    regular: fs.readFileSync(ARQUIVOS.regular),
    semibold: fs.readFileSync(ARQUIVOS.semibold),
    bold: fs.readFileSync(ARQUIVOS.bold),
    alun: fs.readFileSync(ARQUIVOS.alun),
    caixa: fs.existsSync(ARQUIVOS.caixa) ? fs.readFileSync(ARQUIVOS.caixa) : null,
    fundo: fs.readFileSync(ARQUIVOS.fundo),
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
 * Quebra equilibrada para texto centrado: o mesmo número de linhas da quebra
 * gulosa, na menor largura que ainda o mantém (como o text-wrap: balance do
 * CSS). Centrado, um parágrafo com a última linha curta parece um degrau;
 * equilibrado, as linhas ficam com larguras parecidas. A altura não muda,
 * então dá para medir o bloco com a gulosa e equilibrar só no fim.
 */
function quebrarEquilibrado(palavras, tamanho, largura) {
  let melhor = quebrarGuloso(palavras, tamanho, largura);
  if (melhor.length < 2) return melhor;
  let menor = largura * 0.5;
  let maior = largura;
  for (let i = 0; i < 12; i += 1) {
    const meio = (menor + maior) / 2;
    const linhas = quebrarGuloso(palavras, tamanho, meio);
    if (linhas.length <= melhor.length) {
      melhor = linhas;
      maior = meio;
    } else {
      menor = meio;
    }
  }
  return melhor;
}

/**
 * Melhor divisão do nome em duas linhas: a que deixa as duas com largura mais
 * parecida (fica mais equilibrado que a quebra gulosa), evitando terminar a
 * primeira linha numa partícula como "de" ou "da". Com aceitarParticula =
 * false, essas divisões nem entram. null se não couber.
 */
function quebrarEmDuas(palavras, tamanho, largura, aceitarParticula = true) {
  let melhor = null;
  for (let i = 1; i < palavras.length; i += 1) {
    const a = palavras.slice(0, i);
    const b = palavras.slice(i).map((p, j) => (j === 0 ? { ...p, colado: false } : p));
    const fim = a[a.length - 1].pecas.map((p) => p.t).join('').toLowerCase();
    const particula = PARTICULAS.has(fim);
    if (particula && !aceitarParticula) continue;
    const wa = larguraLinha(a, tamanho);
    const wb = larguraLinha(b, tamanho);
    if (wa > largura || wb > largura) continue;
    const custo = Math.max(wa, wb) + (particula ? largura * 0.2 : 0);
    if (!melhor || custo < melhor.custo) melhor = { custo, linhas: [a, b] };
  }
  return melhor ? melhor.linhas : null;
}

// Quantos pontos de corpo vale a pena perder para a primeira linha do nome
// não terminar numa partícula. A penalidade dentro de quebrarEmDuas só ordena
// as divisões de um mesmo corpo; sem esta, o primeiro corpo em que só uma
// divisão ruim cabe ganhava ("Albuquerque de / Sá" em 34 pt, quando
// "Albuquerque / de Sá" cabia em 33).
const PENALIDADE_PARTICULA = 3;

/**
 * Tamanho e linhas do nome. Ordem de preferência:
 * 1) uma linha de 40 a 30 pt; 2) duas linhas equilibradas de 34 a 22 pt, sem
 * terminar a primeira numa partícula se isso custar até PENALIDADE_PARTICULA
 * pt; 3) uma linha de 29 a 22 pt (nome sem espaços); 4) fora do previsto (só
 * com entradas extremas): até quatro linhas a 22 pt, encolhendo até `minimo`
 * (14 pt; menos só no aperto de comporCorpo) se preciso, em quebra
 * equilibrada (o nome é centrado; ver quebrarEquilibrado). Quatro linhas, e
 * não três, desde o agradecimento (09/12/2026): o nome de 150 caracteres só
 * cabe a 22 pt na coluna em quatro, e encolher o nome abaixo do mínimo do
 * DESIGN §8 seria pior que uma linha a mais.
 * `teto` limita o maior corpo tentado: comporCorpo pede versões cada vez
 * menores do mesmo nome até achar uma que caiba com o resto do bloco.
 * Nunca corta: o último recurso ainda fatia palavras gigantes por caractere.
 */
function ajustarNome(nome, fonte, largura, minimo = 14, teto = NOME_MAX) {
  const palavras = paraPalavras([{ t: nome, f: fonte }]);
  const resultado = (tamanho, linhas, foraDoPadrao = false) => ({
    tamanho,
    linhas: linhas.map((l) => montarTrechos(l)),
    foraDoPadrao,
  });
  for (let s = Math.min(teto, NOME_MAX); s >= NOME_MIN_UMA_LINHA; s -= 1) {
    if (larguraLinha(palavras, s) <= largura) return resultado(s, [palavras]);
  }
  // Maior corpo em que alguma divisão cabe (pode terminar em partícula). A
  // partir dele, desce até PENALIDADE_PARTICULA pt procurando uma divisão
  // sem partícula; se não houver, fica com a do maior corpo.
  let primeira = null;
  for (let s = Math.min(teto, NOME_MAX_DUAS_LINHAS); s >= NOME_MIN; s -= 1) {
    if (primeira && primeira.tamanho - s > PENALIDADE_PARTICULA) break;
    const semParticula = quebrarEmDuas(palavras, s, largura, false);
    if (semParticula) return resultado(s, semParticula);
    if (!primeira) {
      const qualquer = quebrarEmDuas(palavras, s, largura);
      if (qualquer) primeira = { tamanho: s, linhas: qualquer };
    }
  }
  if (primeira) return resultado(primeira.tamanho, primeira.linhas);
  for (let s = Math.min(teto, NOME_MIN_UMA_LINHA - 1); s >= NOME_MIN; s -= 1) {
    if (larguraLinha(palavras, s) <= largura) return resultado(s, [palavras]);
  }
  for (let s = Math.min(teto, NOME_MIN); s >= minimo; s -= 1) {
    const linhas = quebrarEquilibrado(palavras, s, largura);
    if (linhas.length <= 4 || s === minimo) return resultado(s, linhas, true);
  }
  // Inalcançável (o laço acima sempre retorna no mínimo); fica só para o
  // contrato da função nunca devolver undefined se alguém mexer nos limites.
  return resultado(minimo, quebrarEquilibrado(palavras, minimo, largura), true);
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

// Métricas verticais da Inter em em: altura das maiúsculas e descendente
// (ritmo do bloco) e ascendente (caixa de cada linha contra as zonas).
const CAP = 0.727;
const DESC = 0.242;
// Topo dos acentos sobre maiúsculas ("Á"); a cedilha fica dentro da DESC. É
// o Ascent que o PDF declara para a fonte, então a caixa calculada aqui é a
// mesma que os leitores de PDF usam para selecionar o texto.
const ASC = 0.969;

/** Largura e altura de um PNG pelo cabeçalho IHDR, sem decodificar a imagem. */
function dimensoesPng(bytes) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47 || b.toString('latin1', 12, 16) !== 'IHDR') {
    throw new Error('Logo do certificado não é um PNG válido.');
  }
  return { largura: b.readUInt32BE(16), altura: b.readUInt32BE(20) };
}

/** Linha pronta para desenhar: trechos [{t, f, cor}] com a base em (x, y). */
function linhaEm(trechos, x, y, tamanho, papel, tracking = 0) {
  const largura = trechos.reduce((s, tr) => s + medir(tr.f, tr.t, tamanho, tracking), 0);
  return { trechos, x, y, tamanho, tracking, largura, papel };
}

function linhaCentrada(trechos, y, tamanho, papel, tracking = 0) {
  const linha = linhaEm(trechos, 0, y, tamanho, papel, tracking);
  linha.x = CENTRO_X - linha.largura / 2;
  return linha;
}

const pintar = (trechos, cor) => trechos.map((tr) => ({ ...tr, cor }));

/** Caixa ocupada por uma linha: da descendente ao topo dos acentos. */
function caixaDaLinha(l) {
  return { x0: l.x, x1: l.x + l.largura, y0: l.y - DESC * l.tamanho, y1: l.y + ASC * l.tamanho };
}

/**
 * Problemas de uma caixa contra o fundo: fora do interior da moldura ou a
 * menos de FOLGA_ZONA de um grafismo de canto. Lista vazia = lugar livre.
 */
function invasoes(c) {
  const erros = [];
  if (c.x0 < INTERIOR.x0 || c.x1 > INTERIOR.x1 || c.y0 < INTERIOR.y0 || c.y1 > INTERIOR.y1) {
    erros.push('fora da moldura');
  }
  for (const z of ZONAS) {
    if (c.x0 < z.x1 + FOLGA_ZONA && c.x1 > z.x0 - FOLGA_ZONA
      && c.y0 < z.y1 + FOLGA_ZONA && c.y1 > z.y0 - FOLGA_ZONA) {
      erros.push(`zona ${z.canto}`);
    }
  }
  return erros;
}

const livre = (linhas) => linhas.every((l) => invasoes(caixaDaLinha(l)).length === 0);

// ---------------------------------------------------------------------------
// Cabeçalho: "Caixa | Alun Business"
//
// No lugar e no tamanho do conjunto que a primeira versão da arte trazia
// (medido nela, com k = 841,89/1491): topo do Caixa a 45 pt do topo da
// página, Caixa com 35 pt de altura, separador cinza fino da altura do Caixa
// com ~29–31 pt de cada lado, Alun com 19,8 pt alinhado ao centro vertical do
// Caixa, e o conjunto inteiro centrado na página. Com as proporções oficiais
// o Caixa fica ~12 pt mais estreito e o Alun ~5 pt mais largo que na arte; o
// conjunto continua centrado. O fundo deixa essa faixa toda em branco.
// ---------------------------------------------------------------------------
const CAB = Object.freeze({
  topo: ALTURA - 45,
  alturaCaixa: 35,
  // Teto de largura só para PNG de outra proporção (os testes usam um); o
  // oficial dá 147 pt com 35 de altura. O logo da arte ocupava 159 pt.
  larguraMaxCaixa: 160,
  respiro: 30,
  espessuraSeparador: 1.2,
  alturaAlun: 19.8,
});
// Proporção do arquivo oficial (1682 × 400 px; viewBox do SVG 105,12 × 25).
// O marcador de marca pendente ocupa o lugar que o logo ocuparia, para o
// conjunto ficar centrado igual com e sem aprovação.
const PROPORCAO_CAIXA = 1682 / 400;

function comporCabecalho(f, dimCaixa, dimAlun) {
  const hC = CAB.alturaCaixa;
  let wC = hC * PROPORCAO_CAIXA;
  let hImg = hC;
  if (dimCaixa) {
    // Arquivo oficial: só reduz proporcionalmente, nunca recolore nem recorta.
    const escala = Math.min(hC / dimCaixa.altura, CAB.larguraMaxCaixa / dimCaixa.largura);
    wC = dimCaixa.largura * escala;
    hImg = dimCaixa.altura * escala;
  }
  const wA = (dimAlun.largura / dimAlun.altura) * CAB.alturaAlun;
  const x0 = CENTRO_X - (wC + 2 * CAB.respiro + CAB.espessuraSeparador + wA) / 2;
  const meioY = CAB.topo - hC / 2;
  const separador = { x: x0 + wC + CAB.respiro, y: CAB.topo - hC, largura: CAB.espessuraSeparador, altura: hC };
  const alun = {
    x: separador.x + separador.largura + CAB.respiro,
    y: meioY - CAB.alturaAlun / 2,
    largura: wA,
    altura: CAB.alturaAlun,
  };
  const cab = { caixa: null, marcador: null, separador, alun, linhas: [], base: CAB.topo - hC };
  if (dimCaixa) {
    cab.caixa = { x: x0, y: meioY - hImg / 2, largura: wC, altura: hImg };
    return cab;
  }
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
  cab.marcador = { x: x0, y: CAB.topo - hC, largura: wC, altura: hC };
  const tR = 15;
  const tL = 6.5;
  const vao = 5;
  const folga = (hC - (CAP * tR + vao + CAP * tL)) / 2;
  const centro = x0 + wC / 2;
  const rotulo = linhaEm([{ t: 'Caixa', f: f.bold, cor: CORES.marcador }], 0, CAB.topo - folga - CAP * tR, tR, 'marcador');
  const legenda = linhaEm([{ t: 'marca oficial pendente', f: f.regular, cor: CORES.marcador }], 0, cab.marcador.y + folga, tL, 'marcador');
  for (const l of [rotulo, legenda]) {
    l.x = centro - l.largura / 2;
    cab.linhas.push(l);
  }
  return cab;
}

// ---------------------------------------------------------------------------
// Rodapé: signatário (se aprovado) e código, centrados na coluna livre
//
// Sem filete, sem "REALIZAÇÃO" e sem o logo Alun do layout anterior: a
// moldura do fundo já fecha a página embaixo, e o Alun está no cabeçalho.
// Os dois X de baixo ficam fora da coluna, então o rodapé centrado nunca os
// alcança, nem com o signatário em duas linhas.
// ---------------------------------------------------------------------------
const ROD = Object.freeze({
  // Base do código: ~17 pt acima da linha da moldura de baixo.
  baseCodigo: 30,
  // Base da última linha do signatário; o resto empilha para cima.
  baseSignatario: 60,
  tNome: 11,
  tCargo: 9,
  tMinimo: 7,
});

/**
 * Texto curto numa linha só, centrado na coluna: reduz o corpo até caber e,
 * se nem no mínimo couber (só com entrada extrema), quebra em mais linhas.
 */
function ajustarNaColuna(texto, fonte, tMax, tMin) {
  const palavras = paraPalavras([{ t: texto, f: fonte }]);
  for (let t = tMax; t >= tMin; t -= 0.5) {
    if (larguraLinha(palavras, t) <= LARGURA_COLUNA) return { tamanho: t, linhas: [montarTrechos(palavras)] };
  }
  return { tamanho: tMin, linhas: quebrarEquilibrado(palavras, tMin, LARGURA_COLUNA).map(montarTrechos) };
}

function comporRodape(d, f) {
  const linhas = [];
  let topo = INTERIOR.y0;
  if (d.codigo) {
    // Rótulo e código numa linha só, pequena e discreta: o código serve ao
    // suporte, não é informação para o participante ler de cara.
    const rot = 'CÓDIGO';
    const tR = 6.5;
    const trk = 0.1;
    const tC = 8;
    const vao = 6;
    const wR = medir(f.semibold, rot, tR, trk);
    const wC = medir(f.semibold, d.codigo, tC);
    const x0 = CENTRO_X - (wR + vao + wC) / 2;
    linhas.push(linhaEm([{ t: rot, f: f.semibold, cor: CORES.apoio }], x0, ROD.baseCodigo, tR, 'codigo', trk));
    linhas.push(linhaEm([{ t: d.codigo, f: f.semibold, cor: CORES.apoio }], x0 + wR + vao, ROD.baseCodigo, tC, 'codigo'));
    topo = ROD.baseCodigo + ASC * tC;
  }
  if (d.signatario) {
    const nome = ajustarNaColuna(d.signatario, f.semibold, ROD.tNome, ROD.tMinimo);
    const cargo = d.signatarioCargo ? ajustarNaColuna(d.signatarioCargo, f.regular, ROD.tCargo, ROD.tMinimo) : null;
    // Empilha de baixo para cima: a base do conjunto fica fixa e o código
    // não muda de lugar com uma ou duas linhas.
    const pilha = [];
    let y = ROD.baseSignatario;
    if (cargo) {
      cargo.linhas.slice().reverse().forEach((trechos, i) => {
        if (i > 0) y += cargo.tamanho * 1.3;
        pilha.push(linhaCentrada(pintar(trechos, CORES.apoio), y, cargo.tamanho, 'signatario'));
      });
      y += CAP * nome.tamanho + 6; // da base do cargo à base do nome
    }
    nome.linhas.slice().reverse().forEach((trechos, i) => {
      if (i > 0) y += nome.tamanho * 1.3;
      pilha.push(linhaCentrada(pintar(trechos, CORES.tinta), y, nome.tamanho, 'signatario'));
    });
    linhas.push(...pilha.reverse());
    topo = y + ASC * nome.tamanho;
  }
  return { linhas, topo };
}

// ---------------------------------------------------------------------------
// Bloco central: filete, título, abertura, nome, texto do PRD RF-09 e
// agradecimento, cada linha centrada na página
// ---------------------------------------------------------------------------
// Agradecimento de fechamento, texto do responsável do projeto (09/12/2026),
// com a grafia da marca da nova identidade ("Caixa", como no resto do
// certificado e no aviso-v3). A última frase sai em SemiBold, como despedida.
const AGRADECIMENTO = Object.freeze({
  texto: 'O futuro da Caixa também é construído pela forma como suas pessoas aprendem, evoluem e se '
    + 'preparam para novos desafios. Sua participação neste momento de planejamento estratégico '
    + 'representa uma contribuição importante não apenas para o futuro das escolas temáticas e da '
    + 'Universidade Corporativa, mas para a própria transformação da Caixa e sua capacidade de '
    + 'continuar gerando valor para milhões de brasileiros.',
  despedida: 'Obrigado por fazer parte dessa construção!',
});
// Corpo do agradecimento em relação ao texto da palestra: um degrau abaixo,
// para não competir com ele, e nunca abaixo de 8 pt (só no último recurso).
const corpoAgradecimento = (tCorpo) => Math.max(8, Math.round((tCorpo - 1.5) * 2) / 2);

const T_TITULO = 26;
// O título nunca disputa com o nome: fica sempre ao menos 2 pt abaixo dele.
// Só muda quando o nome desce abaixo de 28 pt, o que acontece com nomes de
// ~80 caracteres ou mais (com o título real da sessão, de 56 caracteres, o
// de 90 sai em 27 pt e o título em 25), com nomes longos em maiúsculas e com
// títulos de sessão perto de 180 caracteres. Por isso o tamanho do título
// pode variar entre certificados da mesma sessão. O piso (10) fica abaixo
// do menor nome possível (12, no último recurso), para a regra valer sempre.
const T_TITULO_MIN = 10;
const tamanhoTitulo = (tNome) => Math.max(T_TITULO_MIN, Math.min(T_TITULO, tNome - 2));
const T_ABERTURA = 14;
const ENTRELINHA_NOME = 1.14;
// Distância mínima do bloco ao cabeçalho e ao rodapé. Embaixo era 36 até o
// agradecimento entrar: o signatário fecha o texto como numa carta, e os
// 12 pt a menos são o que deixa um nome largo de duas linhas na faixa livre
// com o agradecimento abaixo dele.
const RESPIRO_CAB = 40;
const RESPIRO_ROD = 24;
// Filete azul e laranja acima do título, curto e centrado.
const FILETE = Object.freeze({ azul: 28, laranja: 12, espessura: 3 });
// Quanto o bloco pode sair do centro óptico para o nome largo caber na faixa
// livre. Mais que isso desequilibra a página; aí vale o nome na coluna. Era
// 36; com o agradecimento o bloco ocupa quase toda a altura livre, então o
// desvio pesa menos na página. Com signatário de uma linha, 48 mantém um
// nome de 90 caracteres com o título de 180 em 27 pt e duas linhas (em 36,
// ele caía para 23). Com signatário e cargo o rodapé sobe e esse caso fica
// em 22 pt, três linhas, com 36 ou com 48.
const DESLOCAMENTO_MAX = 48;
// Primeira passada: nome de 28 pt para cima, texto da palestra de 12 pt para
// cima e respiro de pelo menos 0,7. É uma troca consciente: sem ela, um nome
// de 69 caracteres com o título real ficava até 4 pt maior (34 contra 30), à
// custa do texto da palestra em 11 pt e do agradecimento em 9,5.
const NOME_CONFORTAVEL = 28;

function comporCorpo(d, f, areaTopo, areaBase) {
  // Texto do PRD RF-09, em sequência com a abertura e o nome acima.
  const palavrasCorpo = paraPalavras([
    { t: 'na palestra ', f: f.regular },
    { t: d.titulo, f: f.semibold },
    { t: ', realizada em ', f: f.regular },
    { t: d.dataTexto, f: f.regular, inteiro: true },
    {
      t: ', em conjunto com a Caixa, contribuindo para a reflexão sobre o futuro '
        + 'da educação corporativa e dos ecossistemas de aprendizagem.',
      f: f.regular,
    },
  ]);
  const palavrasAgradecimento = paraPalavras([
    { t: `${AGRADECIMENTO.texto} `, f: f.regular },
    { t: AGRADECIMENTO.despedida, f: f.semibold },
  ]);
  const areaAltura = areaTopo - areaBase;
  // Versões do nome: na medida larga (vale só se cada linha ficar livre das
  // zonas, o que na prática quer dizer dentro da faixa livre) e na da coluna
  // (sempre livre), cada uma em todos os corpos de que ela é capaz, de 40 a
  // 14 pt. Com o agradecimento, o que fica abaixo do nome cresceu e o nome
  // largo, preso à faixa livre, nem sempre cabe no maior corpo: antes de cair
  // para a coluna (bem menor em nomes longos), tenta o largo um pouco menor.
  // Ordem de preferência, a mesma de ajustarNome: (0) uma linha de 30 pt para
  // cima; (1) o restante do padrão (duas linhas de 34 a 22, uma linha de 29 a
  // 22); (2) fora do padrão, mas no mínimo de 22 do DESIGN §8 (três ou quatro
  // linhas); (3) abaixo de 22, só se nada acima couber nem com o corpo no
  // mínimo (ver as passadas). Dentro de cada grupo, corpo maior primeiro,
  // depois menos linhas, depois a medida larga. Versões iguais entram uma vez.
  const texto = (n) => `${n.tamanho}|${n.linhas.map((l) => l.map((tr) => tr.t).join('')).join('\n')}`;
  const grupo = (n) => {
    if (n.tamanho < NOME_MIN) return 3;
    if (n.foraDoPadrao) return 2;
    return n.linhas.length === 1 && n.tamanho >= NOME_MIN_UMA_LINHA ? 0 : 1;
  };
  const vistos = new Set();
  const nomes = [];
  for (let teto = NOME_MAX; teto >= 14; teto -= 1) {
    for (const largura of [LARGURA_NOME_LARGA, LARGURA_COLUNA]) {
      const n = ajustarNome(d.nome, f.bold, largura, 14, teto);
      if (n.tamanho > teto || vistos.has(texto(n))) continue;
      vistos.add(texto(n));
      nomes.push({ ...n, larga: largura === LARGURA_NOME_LARGA });
    }
  }
  nomes.sort((a, b) => grupo(a) - grupo(b) || b.tamanho - a.tamanho
    || a.linhas.length - b.linhas.length || Number(b.larga) - Number(a.larga));
  const noMinimo = nomes.filter((n) => n.tamanho >= NOME_MIN);
  const abaixoDoMinimo = nomes.filter((n) => n.tamanho < NOME_MIN);

  // Mede o bloco para um nome, um corpo e um fator de respiro. Sem o
  // agradecimento só no último recurso (ver o fim da função).
  const medirBloco = (nome, tCorpo, respiro, comAgradecimento = true) => {
    const tAgr = corpoAgradecimento(tCorpo);
    const linhasCorpo = quebrarGuloso(palavrasCorpo, tCorpo, LARGURA_COLUNA);
    const linhasAgr = comAgradecimento ? quebrarGuloso(palavrasAgradecimento, tAgr, LARGURA_COLUNA) : [];
    const g = {
      fileteTitulo: 20 * respiro,
      tituloAbertura: 24 * respiro,
      aberturaNome: 18 * respiro,
      nomeCorpo: 22 * respiro,
      corpoAgradecimento: 18 * respiro,
    };
    const lhCorpo = tCorpo * 1.55;
    const lhAgr = tAgr * 1.5;
    const lhNome = nome.tamanho * ENTRELINHA_NOME;
    const tTitulo = tamanhoTitulo(nome.tamanho);
    const altura = FILETE.espessura + g.fileteTitulo + CAP * tTitulo + DESC * tTitulo + g.tituloAbertura
      + CAP * T_ABERTURA + DESC * T_ABERTURA + g.aberturaNome
      + CAP * nome.tamanho + lhNome * (nome.linhas.length - 1) + DESC * nome.tamanho + g.nomeCorpo
      + CAP * tCorpo + lhCorpo * (linhasCorpo.length - 1) + DESC * tCorpo
      + (linhasAgr.length ? g.corpoAgradecimento + CAP * tAgr + lhAgr * (linhasAgr.length - 1) + DESC * tAgr : 0);
    return { nome, altura, linhasCorpo, linhasAgr, g, lhCorpo, lhAgr, lhNome, tCorpo, tAgr, tTitulo };
  };

  // Topo do bloco centrado no espaço livre com leve viés para cima (centro
  // óptico).
  const topoIdeal = (m) => areaTopo - (areaAltura - m.altura) * 0.42;
  const posicionar = (m, topo = topoIdeal(m)) => {
    const linhas = [];
    let y = topo;
    const filete = { x: CENTRO_X - (FILETE.azul + FILETE.laranja) / 2, y: y - FILETE.espessura };
    y -= FILETE.espessura + m.g.fileteTitulo + CAP * m.tTitulo;
    linhas.push(linhaCentrada([{ t: 'Certificado de participação', f: f.semibold, cor: CORES.tinta }], y, m.tTitulo, 'titulo'));
    y -= DESC * m.tTitulo + m.g.tituloAbertura + CAP * T_ABERTURA;
    linhas.push(linhaCentrada([{ t: 'A Alun Business agradece a participação de', f: f.regular, cor: CORES.texto }], y, T_ABERTURA, 'abertura'));
    y -= DESC * T_ABERTURA + m.g.aberturaNome + CAP * m.nome.tamanho;
    m.nome.linhas.forEach((trechos, i) => {
      if (i > 0) y -= m.lhNome;
      linhas.push(linhaCentrada(pintar(trechos, CORES.tinta), y, m.nome.tamanho, 'nome'));
    });
    y -= DESC * m.nome.tamanho + m.g.nomeCorpo + CAP * m.tCorpo;
    m.linhasCorpo.forEach((linha, i) => {
      if (i > 0) y -= m.lhCorpo;
      const trechos = montarTrechos(linha).map((tr) => ({ ...tr, cor: tr.f === f.semibold ? CORES.tinta : CORES.texto }));
      linhas.push(linhaCentrada(trechos, y, m.tCorpo, 'corpo'));
    });
    y -= DESC * m.tCorpo + m.g.corpoAgradecimento + CAP * m.tAgr;
    m.linhasAgr.forEach((linha, i) => {
      if (i > 0) y -= m.lhAgr;
      const trechos = montarTrechos(linha).map((tr) => ({ ...tr, cor: tr.f === f.semibold ? CORES.tinta : CORES.texto }));
      linhas.push(linhaCentrada(trechos, y, m.tAgr, 'agradecimento'));
    });
    return { linhas, filete, nome: m.nome, tCorpo: m.tCorpo, tAgr: m.tAgr };
  };

  // Primeiro arranjo livre das zonas: no centro óptico ou, se o nome largo
  // esbarrar numa zona, com o bloco deslocado até DESLOCAMENTO_MAX para o
  // nome assentar na faixa livre (mais perto do centro primeiro). Sem
  // arranjo livre, null.
  const arranjar = (m) => {
    const ideal = topoIdeal(m);
    const alto = Math.min(areaTopo, ideal + DESLOCAMENTO_MAX);
    const baixo = Math.max(areaBase + m.altura, ideal - DESLOCAMENTO_MAX);
    for (let passo = 0; passo <= DESLOCAMENTO_MAX; passo += 1) {
      for (const topo of passo ? [ideal - passo, ideal + passo] : [ideal]) {
        if (topo > alto || topo < baixo) continue;
        const r = posicionar(m, topo);
        if (livre(r.linhas)) return r;
      }
    }
    return null;
  };

  // Para cada versão do nome (na ordem de preferência acima), reduz primeiro
  // o corpo e depois os respiros até caber, sem nunca cortar, e só aceita o
  // arranjo em que nenhuma linha toca uma zona: a hierarquia pesa mais que um
  // ponto de corpo. Com o agradecimento (medido em 09/12/2026), com o título
  // real da sessão (56 caracteres): nome curto em 40 pt com o texto da
  // palestra em 12 e o agradecimento em 10,5; nomes de 69 a 90 caracteres
  // entre 34 e 27 pt (30 a 27 com signatário e cargo). Com o título de 180 e
  // signatário e cargo: 69 caracteres em 30, 79 em 25, 90 em 22 (três
  // linhas); o pior caso (nome de 150) em 22 pt, quatro linhas.
  const tentar = (lista, respiros, corpos) => {
    for (const nome of lista) {
      for (const respiro of respiros) {
        for (const tCorpo of corpos) {
          const m = medirBloco(nome, tCorpo, respiro);
          if (m.altura > areaAltura) continue;
          // Mesma quantidade de linhas, então a altura medida continua valendo.
          m.linhasCorpo = quebrarEquilibrado(palavrasCorpo, tCorpo, LARGURA_COLUNA);
          m.linhasAgr = quebrarEquilibrado(palavrasAgradecimento, m.tAgr, LARGURA_COLUNA);
          const r = arranjar(m);
          if (r) return r;
        }
      }
    }
    return null;
  };
  const confortavel = tentar(noMinimo.filter((n) => n.tamanho >= NOME_CONFORTAVEL), [1, 0.85, 0.7], [14, 13.5, 13, 12.5, 12]);
  if (confortavel) return confortavel;
  const normal = tentar(noMinimo, [1, 0.85, 0.7, 0.55], [14, 13.5, 13, 12.5, 12, 11.5, 11]);
  if (normal) return normal;
  // Fora do previsto. Texto comum dentro dos limites (inclusive o pior caso,
  // nome de 150 e título de 180) cabe acima; aqui chegam nomes longos em
  // maiúsculas perto do limite e campos do admin no limite e cheios de
  // símbolos largos ("⟷", "‱"), que o envio de teste mostraria. Encolhe o
  // corpo antes do nome: primeiro as versões de 22 pt ou mais com o corpo
  // até 9; só então as menores que 22, por último até 12 pt na coluna.
  const apertado = tentar(noMinimo, [0.55, 0.4], [10.5, 10, 9.5, 9]);
  if (apertado) return apertado;
  const nomeMinimo = ajustarNome(d.nome, f.bold, LARGURA_COLUNA, 12);
  const pequeno = tentar([...abaixoDoMinimo, nomeMinimo], [0.7, 0.55, 0.4], [11, 10.5, 10, 9.5, 9]);
  if (pequeno) return pequeno;
  // Último recurso, para não falhar o envio: tudo no menor tamanho, na coluna
  // (que nunca toca zona), com o topo logo abaixo do cabeçalho para o título
  // nunca subir sobre ele. O bloco pode descer sobre o rodapé; transbordou
  // marca isso no plano. Só entradas absurdas chegam aqui (glifo de uso
  // privado de 2,66 em em todos os campos, ou símbolos largos também nas
  // duas linhas do signatário); o teste de zonas exercita a primeira. Se nem
  // assim o bloco termina dentro da moldura, o agradecimento (texto fixo)
  // sai, em vez de descer para fora da página ou por cima do código.
  const topoUltimo = (m) => Math.min(topoIdeal(m), areaTopo);
  let m = medirBloco(nomeMinimo, 9, 0.4);
  const semAgradecimento = topoUltimo(m) - m.altura < INTERIOR.y0;
  if (semAgradecimento) m = medirBloco(nomeMinimo, 9, 0.4, false);
  return { ...posicionar(m, topoUltimo(m)), transbordou: true, agradecimentoOmitido: semAgradecimento };
}

// ---------------------------------------------------------------------------
// Página
// ---------------------------------------------------------------------------

/**
 * Logo Caixa a usar, ou null para o marcador. A regra da marca: o arquivo
 * oficial só entra com dados.marcaAprovada === true e o arquivo disponível.
 */
function marcaDoCertificado(dados, opcoes, bytes) {
  if (dados.marcaAprovada !== true) return null;
  return opcoes.marcaCaixaPng || bytes.caixa || null;
}

/** Layout completo (posições de tudo), sem desenhar. */
function comporLayout(d, f, marcaPng) {
  const { bytes } = carregarRecursos();
  const cabecalho = comporCabecalho(f, marcaPng ? dimensoesPng(marcaPng) : null, dimensoesPng(bytes.alun));
  const rodape = comporRodape(d, f);
  const corpo = comporCorpo(d, f, cabecalho.base - RESPIRO_CAB, rodape.topo + RESPIRO_ROD);
  return {
    cabecalho,
    filete: corpo.filete,
    nome: corpo.nome,
    tCorpo: corpo.tCorpo,
    tAgradecimento: corpo.tAgr,
    transbordou: corpo.transbordou === true,
    agradecimentoOmitido: corpo.agradecimentoOmitido === true,
    linhas: [...cabecalho.linhas, ...corpo.linhas, ...rodape.linhas],
  };
}

/**
 * Só para os testes: o mesmo layout de gerarCertificado, com as fontes de
 * medida no lugar das incorporadas (as posições não mudam).
 */
function planejar(dados = {}, opcoes = {}) {
  const d = validarEntrada(dados);
  const { bytes, medidores } = carregarRecursos();
  const f = {
    regular: criarFonte(null, medidores.regular),
    semibold: criarFonte(null, medidores.semibold),
    bold: criarFonte(null, medidores.bold),
  };
  return comporLayout(d, f, marcaDoCertificado(dados, opcoes, bytes));
}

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
  const marcaPng = marcaDoCertificado(dados, opcoes, bytes);
  const layout = comporLayout(d, f, marcaPng);

  const pagina = doc.addPage([LARGURA, ALTURA]);

  // Fundo cobrindo a página inteira, por baixo de tudo. O JPEG entra como
  // veio (DCTDecode), sem recompressão.
  const fundo = await doc.embedJpg(bytes.fundo);
  pagina.drawImage(fundo, { x: 0, y: 0, width: LARGURA, height: ALTURA });

  // Cabeçalho: logo Caixa (ou marcador), separador e logo Alun.
  const cab = layout.cabecalho;
  if (cab.caixa) {
    const img = await doc.embedPng(marcaPng);
    pagina.drawImage(img, { x: cab.caixa.x, y: cab.caixa.y, width: cab.caixa.largura, height: cab.caixa.altura });
  } else {
    pagina.drawRectangle({
      x: cab.marcador.x, y: cab.marcador.y, width: cab.marcador.largura, height: cab.marcador.altura,
      borderColor: CORES.marcador, borderWidth: 0.8, borderDashArray: [3, 2.5],
    });
  }
  pagina.drawRectangle({
    x: cab.separador.x, y: cab.separador.y, width: cab.separador.largura, height: cab.separador.altura,
    color: CORES.separador,
  });
  const alun = await doc.embedPng(bytes.alun);
  pagina.drawImage(alun, { x: cab.alun.x, y: cab.alun.y, width: cab.alun.largura, height: cab.alun.altura });

  // Filete acima do título.
  const { x: xf, y: yf } = layout.filete;
  pagina.drawRectangle({ x: xf, y: yf, width: FILETE.azul, height: FILETE.espessura, color: CORES.azul });
  pagina.drawRectangle({ x: xf + FILETE.azul, y: yf, width: FILETE.laranja, height: FILETE.espessura, color: CORES.laranja });

  // Textos: marcador, bloco central e rodapé.
  for (const l of layout.linhas) {
    let x = l.x;
    for (const tr of l.trechos) {
      desenhar(pagina, tr.f, tr.t, x, l.y, l.tamanho, tr.cor, l.tracking);
      x += medir(tr.f, tr.t, l.tamanho, l.tracking);
    }
  }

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
  _internos: {
    ajustarNome,
    carregarRecursos,
    medir,
    criarFonte,
    planejar,
    caixaDaLinha,
    NOME_MIN,
    NOME_MAX,
    LARGURA,
    ALTURA,
    ARQUIVO_FUNDO: ARQUIVOS.fundo,
    INTERIOR,
    ZONAS,
    FOLGA_ZONA,
    COLUNA,
    LARGURA_COLUNA,
    LARGURA_NOME_LARGA,
    CAB,
    ROD,
    FILETE,
    PROPORCAO_CAIXA,
  },
};
