'use strict';

/**
 * Certificado de participação (PRD §RF-09, DESIGN §8).
 *
 * Gera o PDF inteiro em memória: nada vai para disco nem para URL pública, e
 * quem chama decide o destino (anexo do e-mail). A página é A4 paisagem, com
 * as fontes Inter incorporadas em subconjunto (só os glifos usados entram no
 * arquivo, o que mantém o PDF bem abaixo de 400 KB).
 *
 * Fundo (assets/certificado/fundo.jpg, obrigatório como as fontes): arte com
 * a identidade da Alun Business, desenhada para este certificado pelo
 * responsável do projeto em 10/12/2026 (A4 paisagem, 3508 × 2480 px, 300
 * dpi). Ela já traz quase tudo: moldura dourada de cantos arredondados,
 * grafismos em preto, azul e dourado nos cantos superior esquerdo e inferior
 * direito, a faixa de logos (Alun Business | Alura, FIAP, PM3, StartSe |
 * "Em parceria com a" e o logo Caixa), o título "CERTIFICADO" entre réguas
 * azul e dourada e, embaixo, o bloco de assinatura (Guilherme L. Pereira,
 * Diretor de Inovação, Programas & Experiências, Alun Business). O miolo fica
 * em branco para o texto. O logo Caixa da arte foi redesenhado um pouco fora
 * de proporção (razão 4,07 contra 4,205 do arquivo oficial). Por fidelidade
 * à marca, como na arte anterior, o fundo usado é a arte com esse logo
 * apagado, e o código desenha o arquivo oficial no mesmo lugar, só reduzido,
 * e só com o uso aprovado (ver MARCA). O resto da arte entra como veio.
 * Aqui só se escrevem a abertura, o nome, o texto da palestra e o
 * agradecimento, centrados no miolo, e o código, abaixo da assinatura.
 * Nenhuma linha encosta nos grafismos (ver ZONAS). Receita do fundo e o que
 * fazer se ele mudar: README da área (Deploy, passo 4).
 *
 * Verso (segunda página, desde 14/12/2026): a mesma arte, com o título e a
 * assinatura cobertos, e no lugar deles o título da palestra, os temas
 * abordados e a minibio do palestrante, texto fixo do responsável do projeto
 * (ver VERSO). O JPEG do fundo entra uma vez só e é desenhado nas duas
 * páginas, então o verso quase não pesa no arquivo.
 *
 * De propósito o certificado NÃO traz nível, respostas, e-mail, escola, carga
 * horária, assinatura manuscrita nem selo: a conclusão do diagnóstico prova
 * participação na dinâmica, não presença integral nem avaliação individual.
 * A função nem recebe esses dados, para que ninguém os passe por engano. O
 * signatário também não é mais um dado: ele vem impresso na arte.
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

// Cores tiradas da própria arte (10/12/2026): a tinta do título
// "CERTIFICADO" e do bloco de assinatura (#000012, quase preto azulado) para
// o nome e os destaques, e a de "Em parceria com a" (#151525) para o texto
// corrido. O azul e o dourado só aparecem nos grafismos da arte. O cinza do
// código e o do marcador são neutros, fora da arte, para ficarem discretos.
const CORES = {
  tinta: rgb(0, 0, 0.0706), //             #000012  (nome e destaques)
  texto: rgb(0.0824, 0.0824, 0.1451), //   #151525  (texto corrido)
  apoio: rgb(0.322, 0.345, 0.4), //        #525866  (código; 7,1:1 sobre o papel)
  marcador: rgb(0.478, 0.51, 0.569), //    #7A8291  (marcador da marca pendente)
  // Só no verso. Papel, azul e dourado medidos na própria arte em 14/12/2026:
  // o papel tem média 254 nos três canais (faixa 251–255), e o azul e o
  // dourado são a média das réguas do título "CERTIFICADO".
  papel: rgb(0.9961, 0.9961, 0.9961), //   #FEFEFE  (cobre o título e a assinatura)
  azul: rgb(0.0392, 0.2941, 0.9216), //    #0A4BEB  (marcadores e régua)
  dourado: rgb(0.9294, 0.6667, 0.0863), // #EDAA16  (régua)
  fio: rgb(0.835, 0.851, 0.878), //        #D5D9E0  (fio entre as colunas)
};

// ---------------------------------------------------------------------------
// Zonas do fundo
//
// Medidas em 10/12/2026 sobre o próprio fundo (3508 × 2480 px; 1 px =
// 841,89/3508 ≈ 0,24 pt), em pontos com a origem do pdf-lib. O papel da arte
// é quase branco (253–255). Cada zona é o retângulo que envolve um grupo de
// grafismo da arte, medido no JPEG e no PNG de origem (vale a união) e
// arredondado para fora: grafismo é pixel com algum canal abaixo de 248, o
// mesmo limiar da arte anterior (com 252 o ruído do JPEG já acende).
// INTERIOR é o que fica por dentro das linhas retas da moldura dourada, com
// ~1,5 pt de margem (px x 86–3419, y 90–2374); as curvas dos cantos da
// moldura que entram nele viraram zonas pequenas. O logo Caixa da arte não é
// zona: ele foi apagado do fundo, e o lugar é do logo oficial ou do marcador
// (ver MARCA).
//
// Entre o título e a assinatura sobra o miolo livre, de moldura a moldura
// (o grafismo do canto inferior direito só passa de y 85 depois de x 744). O
// texto é centrado e vai nesse miolo; o código vai abaixo da assinatura.
//
// O teste de PDF trava o arquivo pelo SHA-256 (se o fundo mudar, ele falha
// até as zonas serem medidas de novo; receita no README) e, com o poppler
// instalado, renderiza o fundo e confere que fora das zonas só há papel.
// ---------------------------------------------------------------------------
const INTERIOR = Object.freeze({ x0: 20.7, y0: 25.3, x1: 820.7, y1: 573.6 });
const ZONAS = Object.freeze([
  Object.freeze({ grafismo: 'canto superior esquerdo', x0: 20, y0: 497, x1: 223, y1: 574 }),
  Object.freeze({ grafismo: 'logos', x0: 72, y0: 487, x1: 613, y1: 530 }),
  Object.freeze({ grafismo: 'em parceria com a', x0: 656, y0: 524, x1: 755, y1: 538 }),
  Object.freeze({ grafismo: 'canto superior direito', x0: 809, y0: 562, x1: 821, y1: 574 }),
  Object.freeze({ grafismo: 'título', x0: 140, y0: 413, x1: 703, y1: 441 }),
  Object.freeze({ grafismo: 'assinatura', x0: 261, y0: 72, x1: 581, y1: 127 }),
  Object.freeze({ grafismo: 'canto inferior esquerdo', x0: 20, y0: 25, x1: 39, y1: 41 }),
  // A diagonal do canto inferior direito sobe da esquerda para a direita:
  // quatro degraus, e não um retângulo só, que tomaria do miolo tudo abaixo
  // de y 166 até x 624. Cada degrau vai até a tinta mais alta das colunas
  // dele (até x 744 ela não passa de y 84,5).
  Object.freeze({ grafismo: 'canto inferior direito 1', x0: 624, y0: 25, x1: 745, y1: 85 }),
  Object.freeze({ grafismo: 'canto inferior direito 2', x0: 744, y0: 25, x1: 769, y1: 109 }),
  Object.freeze({ grafismo: 'canto inferior direito 3', x0: 768, y0: 25, x1: 793, y1: 135 }),
  Object.freeze({ grafismo: 'canto inferior direito 4', x0: 792, y0: 25, x1: 821, y1: 166 }),
]);
const zona = (nome) => ZONAS.find((z) => z.grafismo === nome);
// Distância mínima entre qualquer texto e uma zona.
const FOLGA_ZONA = 6;

// Coluna do texto: a largura do título com as réguas (x 140–703), centrada
// na página (~562 pt, pelo lado mais apertado). É a medida de tudo, menos do
// nome (ver comporCorpo). Na faixa do bloco central ela não cruza zona
// nenhuma; mesmo assim cada arranjo é conferido linha a linha (ver livre).
const COLUNA = Object.freeze({ x0: zona('título').x0, x1: zona('título').x1 });
const LARGURA_COLUNA = 2 * Math.min(CENTRO_X - COLUNA.x0, COLUNA.x1 - CENTRO_X);
// O nome pode ir além da coluna, desde que cada linha fique livre das zonas
// (conferido linha a linha), mas não até a moldura: com 640 pt sobram ~80 pt
// até ela de cada lado, e um nome mais largo que isso viraria uma faixa
// desproporcional ao resto. Medido com esta arte e o título real: com 600,
// um nome de ~40 caracteres caía de 33 para 31 pt numa linha, e um de ~95
// de 27 para 25 pt em duas.
const LARGURA_NOME_LARGA = 640;

// Limites combinados com o restante do sistema: nome 2–150 caracteres
// (validação do servidor, DESIGN §4) e título de sessão curto o bastante para
// caber com folga mesmo com o nome mais longo (o teste cobre o pior caso).
const LIMITE_NOME = 150;
const LIMITE_TITULO = 180;
const LIMITE_DATA = 60;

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

// Lê fontes, logo e fundo uma vez por instância: o worker gera até 25 PDFs
// por rodada e reler ~1 MB de TTF a cada um seria desperdício.
function carregarRecursos() {
  if (cache) return cache;
  const bytes = {
    regular: fs.readFileSync(ARQUIVOS.regular),
    semibold: fs.readFileSync(ARQUIVOS.semibold),
    bold: fs.readFileSync(ARQUIVOS.bold),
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
    .replace(INVISIVEIS, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Sem glifo e sem largura: larguras zero (U+200B–200D), marcas bidi, U+2060,
// BOM e seletores de variação (U+FE00–FE0F, U+E0100–E01EF). Os seletores
// também envenenavam o cache de glifos do fontkit (o glifo ficava gravado com
// o seletor junto, e a linha seguinte com a mesma letra perdia o kerning).
// A validação do nome no servidor (cripto.validarNome) descarta o mesmo
// conjunto antes de contar; o teste "cripto: nome aceito é nome que o
// certificado aceita" confere.
const INVISIVEIS = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}]/gu;

// Caractere que a Inter não desenha (CJK, emoji, a maioria dos símbolos): o
// pdf-lib 1.17 desenha o .notdef com 1 em, mas o mede com 0 no /W do
// subconjunto (o glifo 0 fica fora da tabela), e o layout mede 0,656 em. O
// nome saía descentrado e, com ~16 caracteres assim, passava da moldura.
// Cada grafema que tenha algum caractere sem glifo vira um só □ (U+25A1, nas
// três instâncias), medido e desenhado com a mesma largura.
const SUBSTITUTO = '□';
const grafemas = new Intl.Segmenter('pt-BR', { granularity: 'grapheme' });
function trocarAusentes(texto, fk) {
  let saida = '';
  for (const { segment } of grafemas.segment(texto)) {
    const tem = [...segment].every((ch) => ch === ' ' || fk.hasGlyphForCodePoint(ch.codePointAt(0)));
    saida += tem ? segment : SUBSTITUTO;
  }
  return saida;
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
 * Caracteres que a Inter não desenha (saem como □ no PDF; ver trocarAusentes).
 * O PDF é gerado mesmo assim; o servidor pode usar isto para avisar no envio
 * de teste ou no suporte.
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
  const erros = [];
  if (nome.length < 2) erros.push('nome');
  if (!titulo) erros.push('titulo');
  if (!dataTexto) erros.push('dataTexto');
  if ([...nome].length > LIMITE_NOME) erros.push(`nome acima de ${LIMITE_NOME} caracteres`);
  if ([...titulo].length > LIMITE_TITULO) erros.push(`titulo acima de ${LIMITE_TITULO} caracteres`);
  if ([...dataTexto].length > LIMITE_DATA) erros.push(`dataTexto acima de ${LIMITE_DATA} caracteres`);
  if (codigo && !/^[A-Z0-9-]{1,32}$/.test(codigo)) erros.push('codigo');
  if (erros.length) {
    const e = new TypeError(`Dados do certificado inválidos: ${erros.join(', ')}.`);
    e.campos = erros;
    throw e;
  }
  // Cada campo na fonte em que é desenhado: nome em Bold, título em
  // SemiBold, data em Regular.
  const { medidores } = carregarRecursos();
  return {
    nome: trocarAusentes(tipografia(nome), medidores.bold),
    titulo: trocarAusentes(tipografia(titulo), medidores.semibold),
    dataTexto: trocarAusentes(dataTexto, medidores.regular),
    codigo,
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
 * menos de FOLGA_ZONA de um grafismo da arte (cantos, logos, título,
 * assinatura). Lista vazia = lugar livre.
 */
function invasoes(c, zonas = ZONAS) {
  const erros = [];
  if (c.x0 < INTERIOR.x0 || c.x1 > INTERIOR.x1 || c.y0 < INTERIOR.y0 || c.y1 > INTERIOR.y1) {
    erros.push('fora da moldura');
  }
  for (const z of zonas) {
    if (c.x0 < z.x1 + FOLGA_ZONA && c.x1 > z.x0 - FOLGA_ZONA
      && c.y0 < z.y1 + FOLGA_ZONA && c.y1 > z.y0 - FOLGA_ZONA) {
      erros.push(`zona ${z.grafismo}`);
    }
  }
  return erros;
}

const livre = (linhas, zonas = ZONAS) => linhas.every((l) => invasoes(caixaDaLinha(l), zonas).length === 0);

// ---------------------------------------------------------------------------
// Marca Caixa: no lugar do logo da arte, sob "Em parceria com a"
//
// Medido na arte em 10/12/2026: o logo redesenhado ocupava px x 2685–3189,
// y 311–434 (121,2 × 29,8 pt, base em y 490,9 pt), centrado sob "Em parceria
// com a" (x ≈ 705 pt). O arquivo oficial entra com a mesma altura e o mesmo
// centro, só reduzido: com a proporção oficial (4,205) ele fica ~4 pt mais
// largo que o da arte, e o vão até o separador da faixa de logos continua
// em ~30 pt.
// ---------------------------------------------------------------------------
const MARCA = Object.freeze({
  centroX: 705,
  base: 490.9,
  altura: 29.8,
  // Teto de largura só para PNG de outra proporção (os testes usam um); o
  // oficial dá ~125 pt com 29,8 de altura.
  larguraMax: 140,
});
// Proporção do arquivo oficial (1682 × 400 px; viewBox do SVG 105,12 × 25).
// O marcador de marca pendente ocupa o lugar que o logo ocuparia.
const PROPORCAO_CAIXA = 1682 / 400;

function comporMarca(f, dimCaixa) {
  const h = MARCA.altura;
  if (dimCaixa) {
    // Arquivo oficial: só reduz proporcionalmente, nunca recolore nem recorta.
    const escala = Math.min(h / dimCaixa.altura, MARCA.larguraMax / dimCaixa.largura);
    const largura = dimCaixa.largura * escala;
    const altura = dimCaixa.altura * escala;
    return {
      caixa: { x: MARCA.centroX - largura / 2, y: MARCA.base + (h - altura) / 2, largura, altura },
      marcador: null,
      linhas: [],
    };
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
  const w = h * PROPORCAO_CAIXA;
  const marcador = { x: MARCA.centroX - w / 2, y: MARCA.base, largura: w, altura: h };
  const tR = 13;
  const tL = 6.5;
  const vao = 4.5;
  const folga = (h - (CAP * tR + vao + CAP * tL)) / 2;
  const rotulo = linhaEm([{ t: 'Caixa', f: f.bold, cor: CORES.marcador }], 0, MARCA.base + h - folga - CAP * tR, tR, 'marcador');
  const legenda = linhaEm([{ t: 'marca oficial pendente', f: f.regular, cor: CORES.marcador }], 0, MARCA.base + folga, tL, 'marcador');
  for (const l of [rotulo, legenda]) l.x = MARCA.centroX - l.largura / 2;
  return { caixa: null, marcador, linhas: [rotulo, legenda] };
}

// ---------------------------------------------------------------------------
// Rodapé: só o código, centrado abaixo do bloco de assinatura da arte
//
// A assinatura termina em y 72 e a moldura começa em y 25: a base do código
// fica em 44, ~20 pt abaixo da assinatura e ~17 acima da moldura, entre os
// grafismos de baixo (x 39 e x 624), que ele nunca alcança.
// ---------------------------------------------------------------------------
const ROD = Object.freeze({ baseCodigo: 44 });

function comporRodape(d, f) {
  if (!d.codigo) return { linhas: [] };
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
  return {
    linhas: [
      linhaEm([{ t: rot, f: f.semibold, cor: CORES.apoio }], x0, ROD.baseCodigo, tR, 'codigo', trk),
      linhaEm([{ t: d.codigo, f: f.semibold, cor: CORES.apoio }], x0 + wR + vao, ROD.baseCodigo, tC, 'codigo'),
    ],
  };
}

// ---------------------------------------------------------------------------
// Bloco central: abertura, nome, texto do PRD RF-09 e agradecimento, cada
// linha centrada na página, no miolo entre o título e a assinatura da arte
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
// para não competir com ele, e nunca abaixo de 8 pt.
const corpoAgradecimento = (tCorpo) => Math.max(8, Math.round((tCorpo - 1.5) * 2) / 2);
// Medida do agradecimento: a linha mais larga do texto da palestra, mas
// nunca menos que isto. Equilibrado sozinho na coluna inteira, ele ficava
// mais largo que o texto da palestra logo acima sempre que o nome ia para
// duas linhas (4 linhas de ~550 pt, ~110 caracteres por linha em 10 pt,
// contra ~450 pt do texto): o parágrafo secundário, no menor corpo da
// página, alargava a silhueta do bloco embaixo. Com o título real ele fica
// em 5 linhas de ~90 caracteres, e o custo é 1 pt no nome de duas linhas.
const MEDIDA_AGRADECIMENTO = 474;

const T_ABERTURA = 14;
const ENTRELINHA_NOME = 1.14;
// Distância mínima do bloco ao título da arte (da altura de maiúscula da
// primeira linha) e ao bloco de assinatura (da descendente da última). O
// título "CERTIFICADO" é pesado (maiúsculas de ~27 pt, espacejadas) e pede
// um pouco mais de ar que a assinatura, que fecha o texto como numa carta.
// Com 28 embaixo, o caso comum (nome curto e o título real da sessão) fica
// nos tamanhos de referência: nome em 40 pt, texto da palestra em 12 e
// agradecimento em 10,5; com 24, a assinatura ficava colada no texto.
const RESPIRO_TITULO = 30;
const RESPIRO_ASSINATURA = 28;
// Faixa do bloco central: do título da arte (y 413) à assinatura (y 127),
// menos os respiros: y 155–383, ~228 pt de altura.
const AREA = Object.freeze({
  topo: zona('título').y0 - RESPIRO_TITULO,
  base: zona('assinatura').y1 + RESPIRO_ASSINATURA,
});
// Quanto o bloco pode sair do centro óptico para todas as linhas ficarem
// livres das zonas (o nome largo ou uma linha larga perto do grafismo do
// canto inferior direito). Mais que isso desequilibra a página; aí vale
// encolher.
const DESLOCAMENTO_MAX = 48;
// Primeira passada: nome de 28 pt para cima, texto da palestra de 12 pt para
// cima e respiro de pelo menos 0,7. Com esta arte ela só decide nomes de uma
// linha: com o título real, segura o texto da palestra em 12 pt (sem ela, o
// nome curto ficava em 40 com o texto em 11,5); com o título de 180, prefere
// o nome curto em 34 pt com o texto em 12 a 40 pt com o texto em 11,5.
// Nomes de duas linhas não mudam.
const NOME_CONFORTAVEL = 28;

function comporCorpo(d, f, areaTopo, areaBase) {
  // Texto do PRD RF-09, em sequência com a abertura e o nome acima. Desde
  // 14/12/2026 a parceira aparece como "Universidade Caixa" (pedido do
  // responsável do projeto), na grafia da marca usada no resto da página.
  const palavrasCorpo = paraPalavras([
    { t: 'na palestra ', f: f.regular },
    { t: d.titulo, f: f.semibold },
    { t: ', realizada em ', f: f.regular },
    { t: d.dataTexto, f: f.regular, inteiro: true },
    {
      t: ', em conjunto com a Universidade Caixa, contribuindo para a reflexão sobre o futuro '
        + 'da educação corporativa e dos ecossistemas de aprendizagem.',
      f: f.regular,
    },
  ]);
  const palavrasAgradecimento = paraPalavras([
    { t: `${AGRADECIMENTO.texto} `, f: f.regular },
    { t: AGRADECIMENTO.despedida, f: f.semibold },
  ]);
  const areaAltura = areaTopo - areaBase;
  // Versões do nome: na medida larga e na da coluna (as duas só valem com
  // cada linha livre das zonas), cada uma em todos os corpos de que ela é
  // capaz, de 40 a 14 pt. O miolo é baixo para tudo o que vai nele, e o nome
  // nem sempre cabe no maior corpo: antes de cair para a coluna (bem menor em
  // nomes longos), tenta o largo um pouco menor.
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

  // Quebras do texto da palestra e do agradecimento, já equilibradas (mesma
  // quantidade de linhas da gulosa, então servem para medir e para desenhar).
  // Só dependem do corpo, e as passadas repetem os mesmos corpos para cada
  // versão do nome: ficam guardadas.
  const quebras = new Map();
  const quebra = (palavras, tamanho, largura) => {
    const chave = `${palavras === palavrasCorpo ? 'c' : 'a'}|${tamanho}|${largura}`;
    if (!quebras.has(chave)) {
      const linhas = quebrarEquilibrado(palavras, tamanho, largura);
      quebras.set(chave, { linhas, largura: Math.max(0, ...linhas.map((l) => larguraLinha(l, tamanho))) });
    }
    return quebras.get(chave);
  };

  // Mede o bloco para um nome, um corpo e um fator de respiro. Sem o
  // agradecimento só no fim, quando nada coube com ele (ver o fim da função).
  const medirBloco = (nome, tCorpo, respiro, comAgradecimento = true) => {
    const tAgr = corpoAgradecimento(tCorpo);
    const corpo = quebra(palavrasCorpo, tCorpo, LARGURA_COLUNA);
    const linhasCorpo = corpo.linhas;
    const medidaAgr = Math.min(LARGURA_COLUNA, Math.max(MEDIDA_AGRADECIMENTO, corpo.largura));
    const linhasAgr = comAgradecimento ? quebra(palavrasAgradecimento, tAgr, medidaAgr).linhas : [];
    const g = {
      aberturaNome: 18 * respiro,
      nomeCorpo: 22 * respiro,
      corpoAgradecimento: 18 * respiro,
    };
    const lhCorpo = tCorpo * 1.55;
    const lhAgr = tAgr * 1.5;
    const lhNome = nome.tamanho * ENTRELINHA_NOME;
    const altura = CAP * T_ABERTURA + DESC * T_ABERTURA + g.aberturaNome
      + CAP * nome.tamanho + lhNome * (nome.linhas.length - 1) + DESC * nome.tamanho + g.nomeCorpo
      + CAP * tCorpo + lhCorpo * (linhasCorpo.length - 1) + DESC * tCorpo
      + (linhasAgr.length ? g.corpoAgradecimento + CAP * tAgr + lhAgr * (linhasAgr.length - 1) + DESC * tAgr : 0);
    return { nome, altura, linhasCorpo, linhasAgr, g, lhCorpo, lhAgr, lhNome, tCorpo, tAgr };
  };

  // Topo do bloco centrado no espaço livre com leve viés para cima (centro
  // óptico).
  const topoIdeal = (m) => areaTopo - (areaAltura - m.altura) * 0.42;
  const posicionar = (m, topo = topoIdeal(m)) => {
    const linhas = [];
    let y = topo - CAP * T_ABERTURA;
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
    return { linhas, topo, nome: m.nome, tCorpo: m.tCorpo, tAgr: m.tAgr };
  };

  // Primeiro arranjo livre das zonas: no centro óptico ou, se alguma linha
  // esbarrar numa zona, com o bloco deslocado até DESLOCAMENTO_MAX, sem sair
  // da faixa do bloco central (mais perto do centro primeiro). Com as zonas
  // desta arte o centro óptico já é livre; o deslocamento fica para um fundo
  // novo com grafismo no miolo. Sem arranjo livre, null.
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
  // ponto de corpo. Medido em 10/12/2026 com a arte nova e o título real da
  // sessão (56 caracteres): nome curto em 40 pt com o texto da palestra em 12
  // e o agradecimento em 10,5; nomes de 68 a 95 caracteres entre 33 e 27 pt,
  // em duas linhas, com o texto em 11–11,5 e o agradecimento em 9,5–10
  // (são os nomes do teste; nomes de largura parecida podem cair a ~24). Com
  // o título de 180 (texto em quatro linhas): nome curto em 34 pt, nomes de
  // duas linhas em 25; o pior caso (nome de 150) em 22 pt, três linhas, com
  // o texto em 10 e o agradecimento em 8,5 (na passada apertado).
  const tentar = (lista, respiros, corpos, comAgradecimento = true) => {
    for (const nome of lista) {
      for (const respiro of respiros) {
        for (const tCorpo of corpos) {
          const m = medirBloco(nome, tCorpo, respiro, comAgradecimento);
          if (m.altura > areaAltura) continue;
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
  // Fora do previsto. Aqui chegam o pior caso de texto comum (nome de 150 com
  // título de 180, inclusive em maiúsculas, que sai com o texto em 10 ou 9),
  // e os campos do admin no limite e cheios de símbolos largos ("⟷", "‱"),
  // que o envio de teste mostraria. Encolhe o corpo antes do nome: primeiro
  // as versões de 22 pt ou mais com o corpo até 9; só então as menores que
  // 22, por último até 12 pt na coluna.
  const apertado = tentar(noMinimo, [0.55, 0.4], [10.5, 10, 9.5, 9]);
  if (apertado) return apertado;
  const nomeMinimo = ajustarNome(d.nome, f.bold, LARGURA_COLUNA, 12);
  const pequeno = tentar([...abaixoDoMinimo, nomeMinimo], [0.7, 0.55, 0.4], [11, 10.5, 10, 9.5, 9]);
  if (pequeno) return pequeno;
  // Nada coube com o agradecimento. Só chegam aqui entradas fora do comum:
  // um nome feito de símbolos de ~2,7 em de largura (setas como U+1F852, que
  // a Inter desenha; o formulário aceita colá-los), sobretudo em palavras um
  // pouco mais largas que a coluna, que gastam duas linhas cada; ou campos do
  // admin no limite e cheios desses símbolos, que o envio de teste mostraria.
  // O agradecimento, texto fixo, sai, e o resto tenta de novo nas mesmas
  // versões do nome, com o texto até 9 pt e depois dois degraus abaixo (se o
  // gargalo é o texto, o nome não precisa encolher junto). Se nem assim
  // couber, nome e texto encolhem juntos, na coluna (o nome sempre acima do
  // texto), até caber: o bloco nunca sobe no título nem desce sobre a
  // assinatura.
  const versoes = [...noMinimo, ...abaixoDoMinimo, nomeMinimo];
  const semAgradecimento = tentar(versoes, [0.55, 0.4], [11, 10.5, 10, 9.5, 9], false);
  if (semAgradecimento) return { ...semAgradecimento, agradecimentoOmitido: true };
  for (const c of [8.5, 8]) {
    const r = tentar(versoes.filter((n) => n.tamanho > c + 1), [0.55, 0.4], [c], false);
    if (r) return { ...r, agradecimentoOmitido: true };
  }
  for (let s = 11; s >= 5; s -= 1) {
    const corpos = [];
    for (let c = s - 1; c >= Math.max(4, s - 4); c -= 0.5) corpos.push(c);
    const r = tentar([ajustarNome(d.nome, f.bold, LARGURA_COLUNA, s, s)], [0.4], corpos, false);
    if (r) return { ...r, agradecimentoOmitido: true };
  }
  // Inalcançável dentro dos limites de entrada: com nome de 5 pt e texto de
  // 4, o pior caso medido ocupa menos de dois terços da faixa. Fica para o
  // envio nunca falhar se alguém mexer nos limites ou nas zonas: desenha no
  // menor tamanho, com o topo no máximo no alto da faixa, e marca o plano.
  const m = medirBloco(ajustarNome(d.nome, f.bold, LARGURA_COLUNA, 5, 5), 4, 0.4, false);
  return { ...posicionar(m, Math.min(topoIdeal(m), areaTopo)), transbordou: true, agradecimentoOmitido: true };
}

// ---------------------------------------------------------------------------
// Verso: título da palestra, temas abordados e minibio do palestrante
//
// Texto fixo do responsável do projeto (14/12/2026), a pedido da Universidade
// Caixa. Não vem da sessão nem do participante: o verso é igual em todos os
// certificados. A página usa a mesma arte da frente (moldura, grafismos dos
// cantos, faixa de logos e marca Caixa); o título "CERTIFICADO" e o bloco de
// assinatura são cobertos com a cor do papel (COBERTURAS_VERSO), e o conteúdo
// vai no espaço que sobra, alinhado à esquerda pela faixa de logos.
//
// Desenho: rótulo e título da palestra no alto, régua azul e dourada (as
// cores das réguas do título da frente), e duas colunas: os temas à esquerda
// e a minibio à direita, acima do grafismo do canto inferior direito. O corpo
// é o maior da lista que cabe (ver CORPOS_VERSO); com este texto, 9,5 pt.
// ---------------------------------------------------------------------------
const VERSO = Object.freeze({
  rotuloPalestra: 'PALESTRA',
  palestra: 'Como a educação corporativa pode preparar as organizações para inflexões e cenários futuros?',
  rotuloTemas: 'TEMAS ABORDADOS',
  // [destaque, descrição]: o destaque sai em SemiBold, seguido de dois-pontos.
  temas: Object.freeze([
    ['Inovação e pensamento estratégico',
      'a importância de questionar paradigmas e fazer escolhas diante de cenários de transformação.'],
    ['Foresight estratégico e estudos de futuros',
      'identificação de sinais, tendências, incertezas e oportunidades para antecipar mudanças.'],
    ['Exponencialidade e novos modelos de negócio',
      'como a aceleração tecnológica redefine mercados, comportamentos e vantagens competitivas.'],
    ['Inteligência artificial e capacidades humanas',
      'os desafios da atrofia cognitiva, do pensamento crítico e da preservação das competências '
      + 'humanas na era da IA.'],
    ['O futuro do trabalho e das organizações',
      'o redesenho das estruturas organizacionais, dos modelos de gestão e das relações de trabalho '
      + 'diante da IA agêntica.'],
    ['O aprendizado ágil como competência estratégica',
      'a capacidade de aprender, desaprender e reaprender como diferencial de pessoas e organizações.'],
    ['A educação corporativa como regeneradora do negócio',
      'a conexão entre estratégia empresarial, desenvolvimento de competências e criação de valor.'],
    ['Maturidade dos ecossistemas de aprendizagem',
      'modelos, características e caminhos para a evolução da educação corporativa, integrando '
      + 'aprendizagem, desempenho e estratégia.'],
    ['Liderança e cultura de aprendizagem',
      'o papel dos líderes, dos mecanismos de incentivo e do mindset de crescimento na construção de '
      + 'organizações preparadas para o futuro.'],
  ].map((t) => Object.freeze(t))),
  rotuloBio: 'SOBRE O PALESTRANTE',
  // O nome abre a minibio em SemiBold; o resto segue em Regular.
  bioNome: 'Guilherme Pereira',
  bio: 'é Diretor de Inovação da Alun Business. É formado em Ciências Econômicas e pós-graduado em '
    + 'Inovação e Empreendedorismo pela Stanford University. Possui MBA em Gestão Estratégica de '
    + 'Negócios com extensão internacional na Babson College, especialização em Negócios em Mercados '
    + 'Emergentes pela Harvard University, e extensão em Aceleração de Negócios Digitais pela Hyper '
    + 'Island. Palestrante por 2 vezes no maior evento de tendências, criatividade e inovação do '
    + 'mundo, o SXSW.',
});

// Retângulos da cor do papel que apagam, no verso, o que a arte traz só para
// a frente: o título com as réguas e o bloco de assinatura. São as zonas
// medidas, com 4 pt de sobra de cada lado para a franja clara do JPEG (o
// teste do verso renderiza o fundo coberto e confere que não sobra tinta).
const SOBRA_COBERTURA = 4;
const COBERTURAS_VERSO = Object.freeze(['título', 'assinatura'].map((nome) => {
  const z = zona(nome);
  return Object.freeze({
    grafismo: nome,
    x0: z.x0 - SOBRA_COBERTURA,
    y0: z.y0 - SOBRA_COBERTURA,
    x1: z.x1 + SOBRA_COBERTURA,
    y1: z.y1 + SOBRA_COBERTURA,
  });
}));
// No verso só contam as zonas que continuam à vista.
const ZONAS_VERSO = Object.freeze(ZONAS.filter((z) => !['título', 'assinatura'].includes(z.grafismo)));

// Margens do conteúdo: da borda esquerda da tinta do logo Alun (x 74,4) à
// borda direita do logo Caixa (705 + 125,3/2 ≈ 767,7), do respiro abaixo da
// faixa de logos (que termina em y 487) até VERSO_BASE, ~29 pt acima da
// moldura (y 25). Com este texto os temas terminam em y ~82.
const VERSO_X0 = 74.5;
const VERSO_X1 = 767.5;
const VERSO_TOPO = zona('logos').y0 - 34;
const VERSO_BASE = 54;
// Colunas: temas à esquerda (com o recuo do marcador) e minibio à direita.
const VERSO_COLUNAS = Object.freeze({
  temas: Object.freeze({ x0: VERSO_X0, x1: 498 }),
  bio: Object.freeze({ x0: 534, x1: VERSO_X1 }),
  fio: 516,
});
const RECUO_TEMA = 13;
// Rótulos em maiúsculas espacejadas, como o "CÓDIGO" da frente. O
// espacejamento fica em 0,08 em: a partir de 0,1 o pdftotext (e quem copia o
// texto do PDF) passa a ler cada letra como uma palavra ("PAL EST RA").
const T_ROTULO_VERSO = 7.5;
const TRK_ROTULO_VERSO = 0.08;
// Título da palestra: o maior corpo que cabe em até duas linhas.
const CORPOS_TITULO_VERSO = Object.freeze([17, 16, 15, 14, 13, 12]);
const ENTRELINHA_TITULO_VERSO = 1.24;
// Corpo dos temas e da minibio, do maior para o menor.
const CORPOS_VERSO = Object.freeze([10, 9.5, 9, 8.5, 8, 7.5, 7]);
const ENTRELINHA_VERSO = 1.46;
// Espessura das réguas do título da frente, medida na arte.
const REGUA_VERSO = Object.freeze({ espessura: 1.2, azul: 44, vao: 6 });

function comporVerso(f) {
  const linhas = [];
  const retangulos = [];
  const largura = VERSO_X1 - VERSO_X0;
  // Rótulo com o topo das maiúsculas em `topo`; devolve a base da descendente.
  const rotulo = (lista, texto, x, topo) => {
    const l = linhaEm([{ t: texto, f: f.semibold, cor: CORES.apoio }], x, topo - CAP * T_ROTULO_VERSO,
      T_ROTULO_VERSO, 'verso-rotulo', TRK_ROTULO_VERSO);
    lista.push(l);
    return l.y - DESC * T_ROTULO_VERSO;
  };

  // Cabeçalho: rótulo, título da palestra e régua.
  let y = rotulo(linhas, VERSO.rotuloPalestra, VERSO_X0, VERSO_TOPO) - 8;
  const palavrasTitulo = paraPalavras([{ t: VERSO.palestra, f: f.semibold }]);
  let tTitulo = CORPOS_TITULO_VERSO[CORPOS_TITULO_VERSO.length - 1];
  let linhasTitulo = quebrarEquilibrado(palavrasTitulo, tTitulo, largura);
  for (const t of CORPOS_TITULO_VERSO) {
    const q = quebrarEquilibrado(palavrasTitulo, t, largura);
    if (q.length <= 2) {
      tTitulo = t;
      linhasTitulo = q;
      break;
    }
  }
  y -= CAP * tTitulo;
  linhasTitulo.forEach((linha, i) => {
    if (i > 0) y -= tTitulo * ENTRELINHA_TITULO_VERSO;
    linhas.push(linhaEm(pintar(montarTrechos(linha), CORES.tinta), VERSO_X0, y, tTitulo, 'verso-titulo'));
  });
  y -= DESC * tTitulo + 17;
  retangulos.push(
    { papel: 'regua', x: VERSO_X0, y: y - REGUA_VERSO.espessura, largura: REGUA_VERSO.azul, altura: REGUA_VERSO.espessura, cor: CORES.azul },
    {
      papel: 'regua',
      x: VERSO_X0 + REGUA_VERSO.azul + REGUA_VERSO.vao,
      y: y - REGUA_VERSO.espessura,
      largura: largura - REGUA_VERSO.azul - REGUA_VERSO.vao,
      altura: REGUA_VERSO.espessura,
      cor: CORES.dourado,
    },
  );
  const topoColunas = y - REGUA_VERSO.espessura - 24;

  // Colunas: o maior corpo em que temas e minibio cabem acima de VERSO_BASE,
  // com cada linha livre das zonas que continuam à vista no verso.
  const colTemas = VERSO_COLUNAS.temas;
  const colBio = VERSO_COLUNAS.bio;
  const palavrasBio = paraPalavras([
    { t: VERSO.bioNome, f: f.semibold },
    { t: ` ${VERSO.bio}`, f: f.regular },
  ]);
  const palavrasTemas = VERSO.temas.map(([destaque, descricao]) => paraPalavras([
    { t: `${destaque}:`, f: f.semibold },
    { t: ` ${descricao}`, f: f.regular },
  ]));
  const colorir = (linha) => montarTrechos(linha)
    .map((tr) => ({ ...tr, cor: tr.f === f.semibold ? CORES.tinta : CORES.texto }));
  const montar = (t) => {
    const lh = t * ENTRELINHA_VERSO;
    const vaoTema = t * 0.66;
    const ls = [];
    const rs = [];
    const lado = Math.round(t * 0.34 * 10) / 10;
    let yt = rotulo(ls, VERSO.rotuloTemas, colTemas.x0, topoColunas) - 11;
    palavrasTemas.forEach((palavrasTema, i) => {
      if (i > 0) yt -= vaoTema;
      yt -= CAP * t;
      rs.push({ papel: 'marcador', x: colTemas.x0, y: yt + (CAP * t - lado) / 2, largura: lado, altura: lado, cor: CORES.azul });
      quebrarGuloso(palavrasTema, t, colTemas.x1 - colTemas.x0 - RECUO_TEMA).forEach((linha, j) => {
        if (j > 0) yt -= lh;
        ls.push(linhaEm(colorir(linha), colTemas.x0 + RECUO_TEMA, yt, t, 'verso-tema'));
      });
      yt -= DESC * t;
    });
    let yb = rotulo(ls, VERSO.rotuloBio, colBio.x0, topoColunas) - 11;
    yb -= CAP * t;
    quebrarGuloso(palavrasBio, t, colBio.x1 - colBio.x0).forEach((linha, j) => {
      if (j > 0) yb -= lh;
      ls.push(linhaEm(colorir(linha), colBio.x0, yb, t, 'verso-bio'));
    });
    yb -= DESC * t;
    return { linhas: ls, retangulos: rs, baseTemas: yt, baseBio: yb, corpo: t };
  };
  const cabe = (m) => Math.min(m.baseTemas, m.baseBio) >= VERSO_BASE && livre([...linhas, ...m.linhas], ZONAS_VERSO);
  let colunas = null;
  for (const t of CORPOS_VERSO) {
    const m = montar(t);
    if (cabe(m)) {
      colunas = m;
      break;
    }
  }
  // Inalcançável com o texto de VERSO (o teste trava o corpo escolhido); fica
  // para o envio nunca falhar se alguém aumentar o texto: desenha no menor
  // corpo e marca o plano.
  const transbordou = !colunas;
  if (!colunas) colunas = montar(CORPOS_VERSO[CORPOS_VERSO.length - 1]);
  linhas.push(...colunas.linhas);
  retangulos.push(...colunas.retangulos);
  // Fio entre as colunas, do alto dos rótulos à base da coluna mais baixa.
  const baseFio = Math.max(VERSO_BASE, Math.min(colunas.baseTemas, colunas.baseBio));
  retangulos.push({ papel: 'fio', x: VERSO_COLUNAS.fio - 0.3, y: baseFio, largura: 0.6, altura: topoColunas - baseFio, cor: CORES.fio });
  return {
    linhas,
    retangulos,
    coberturas: COBERTURAS_VERSO,
    tTitulo,
    linhasTitulo: linhasTitulo.length,
    corpo: colunas.corpo,
    baseTemas: colunas.baseTemas,
    baseBio: colunas.baseBio,
    topoColunas,
    transbordou,
  };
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
  const marca = comporMarca(f, marcaPng ? dimensoesPng(marcaPng) : null);
  const rodape = comporRodape(d, f);
  const corpo = comporCorpo(d, f, AREA.topo, AREA.base);
  return {
    marca,
    topoBloco: corpo.topo,
    nome: corpo.nome,
    tCorpo: corpo.tCorpo,
    tAgradecimento: corpo.tAgr,
    transbordou: corpo.transbordou === true,
    agradecimentoOmitido: corpo.agradecimentoOmitido === true,
    linhas: [...marca.linhas, ...corpo.linhas, ...rodape.linhas],
    // Segunda página. A marca Caixa (logo ou marcador) se repete nela, no
    // mesmo lugar; as linhas do marcador entram de novo no desenho.
    verso: comporVerso(f),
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

  // Marca Caixa sob "Em parceria com a": arquivo oficial ou marcador. A
  // imagem entra uma vez no arquivo e é desenhada nas duas páginas.
  const { marca } = layout;
  const imgMarca = marca.caixa ? await doc.embedPng(marcaPng) : null;
  const desenharMarca = (pg) => {
    if (imgMarca) {
      pg.drawImage(imgMarca, { x: marca.caixa.x, y: marca.caixa.y, width: marca.caixa.largura, height: marca.caixa.altura });
    } else {
      pg.drawRectangle({
        x: marca.marcador.x, y: marca.marcador.y, width: marca.marcador.largura, height: marca.marcador.altura,
        borderColor: CORES.marcador, borderWidth: 0.8, borderDashArray: [3, 2.5],
      });
    }
  };
  const desenharLinhas = (pg, linhas) => {
    for (const l of linhas) {
      let x = l.x;
      for (const tr of l.trechos) {
        desenhar(pg, tr.f, tr.t, x, l.y, l.tamanho, tr.cor, l.tracking);
        x += medir(tr.f, tr.t, l.tamanho, l.tracking);
      }
    }
  };

  // Frente. Textos: marcador, bloco central e rodapé.
  desenharMarca(pagina);
  desenharLinhas(pagina, layout.linhas);

  // Verso: o mesmo fundo (o mesmo objeto de imagem, sem pesar de novo no
  // arquivo), as coberturas da cor do papel sobre o título e a assinatura da
  // arte, a marca Caixa e o conteúdo fixo.
  const { verso } = layout;
  const paginaVerso = doc.addPage([LARGURA, ALTURA]);
  paginaVerso.drawImage(fundo, { x: 0, y: 0, width: LARGURA, height: ALTURA });
  for (const c of verso.coberturas) {
    paginaVerso.drawRectangle({ x: c.x0, y: c.y0, width: c.x1 - c.x0, height: c.y1 - c.y0, color: CORES.papel });
  }
  desenharMarca(paginaVerso);
  for (const r of verso.retangulos) {
    paginaVerso.drawRectangle({ x: r.x, y: r.y, width: r.largura, height: r.altura, color: r.cor });
  }
  desenharLinhas(paginaVerso, [...marca.linhas, ...verso.linhas]);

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
  // Expostos só para os testes de layout (não fazem parte do contrato).
  _internos: {
    ajustarNome,
    carregarRecursos,
    medir,
    criarFonte,
    planejar,
    caixaDaLinha,
    invasoes,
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
    MEDIDA_AGRADECIMENTO,
    AREA,
    MARCA,
    ROD,
    PROPORCAO_CAIXA,
    VERSO,
    ZONAS_VERSO,
    COBERTURAS_VERSO,
    VERSO_X0,
    VERSO_X1,
    VERSO_TOPO,
    VERSO_BASE,
    VERSO_COLUNAS,
    COR_PAPEL: CORES.papel,
  },
};
