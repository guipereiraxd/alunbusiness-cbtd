'use strict';

// Testes do certificado e do e-mail (DESIGN §8 e §10; PRD RF-09, RF-10, A20).
// Rodar: cd functions && node --test test/pdf.test.js
// As verificações de texto e posição no PDF pronto usam o pdftotext, e a
// conferência das zonas contra o fundo renderizado usa o pdftoppm (os dois
// vêm no poppler). Sem eles instalados, esses casos são pulados e o resto
// roda normalmente: o layout planejado é conferido contra as zonas sempre.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const fontkit = require('@pdf-lib/fontkit');
const {
  PDFDocument, PDFArray, PDFDict, PDFName, PDFRawStream, decodePDFRawStream,
} = require('pdf-lib');

const {
  gerarCertificado, nomeArquivoCertificado, glifosAusentes, LIMITE_NOME, LIMITE_TITULO, LIMITE_DATA, _internos,
} = require('../src/pdf/certificado');
const { montarEmail, primeiroNome, ASSUNTO_PADRAO } = require('../src/pdf/email');

const LARGURA = 841.89;
const ALTURA = 595.28;
const LIMITE_BYTES = 400 * 1024;
const { INTERIOR, ZONAS } = _internos;
// Folga mínima entre texto e grafismo, fixada aqui e não lida do módulo: a
// conferência não pode depender do valor que ela confere (com FOLGA_ZONA
// zerada no módulo, os testes passavam com o texto colado nos grafismos).
const FOLGA_MINIMA = 5;
// O nome largo não chega perto da moldura (com 640 pt sobram ~80 pt).
const MARGEM_NOME = 60;
// Mínimo do nome (DESIGN §8) no pior caso permitido.
const NOME_MIN_DESIGN = 22;
// Medida do agradecimento: ele nunca passa de max(474 pt, linha mais larga
// do texto da palestra) (ver MEDIDA_AGRADECIMENTO no módulo). No caso comum
// pode ficar alguns pontos mais largo que o texto (473 sob 468); na coluna
// inteira, com nomes de duas linhas, chegava a ~550 pt sob um texto de ~450.
const MEDIDA_AGRADECIMENTO = 474;
// Critério de grafismo da medição das zonas: algum canal abaixo de 248
// (o papel é 253–255). Ver ZONAS em src/pdf/certificado.js.
const LIMIAR_GRAFISMO = 248;
// As zonas medidas à mão em 10/12/2026 neste fundo (SHA256_FUNDO), em pontos
// com a origem embaixo. Repetidas aqui para que, mesmo sem o poppler, ninguém
// encolha ZONAS no módulo sem o teste perceber; com o poppler, o teste do
// fundo renderizado confere que elas cobrem todo o grafismo.
const ZONAS_MEDIDAS = [
  { grafismo: 'canto superior esquerdo', x0: 20, y0: 497, x1: 223, y1: 574 },
  { grafismo: 'logos', x0: 72, y0: 487, x1: 613, y1: 530 },
  { grafismo: 'em parceria com a', x0: 656, y0: 524, x1: 755, y1: 538 },
  { grafismo: 'canto superior direito', x0: 809, y0: 562, x1: 821, y1: 574 },
  { grafismo: 'título', x0: 140, y0: 413, x1: 703, y1: 441 },
  { grafismo: 'assinatura', x0: 261, y0: 72, x1: 581, y1: 127 },
  { grafismo: 'canto inferior esquerdo', x0: 20, y0: 25, x1: 39, y1: 41 },
  { grafismo: 'canto inferior direito 1', x0: 624, y0: 25, x1: 745, y1: 85 },
  { grafismo: 'canto inferior direito 2', x0: 744, y0: 25, x1: 769, y1: 109 },
  { grafismo: 'canto inferior direito 3', x0: 768, y0: 25, x1: 793, y1: 135 },
  { grafismo: 'canto inferior direito 4', x0: 792, y0: 25, x1: 821, y1: 166 },
];
const zona = (nome) => ZONAS_MEDIDAS.find((z) => z.grafismo === nome);
// Fundo do certificado (assets/certificado/fundo.jpg) cujas zonas de grafismo
// estão medidas em ZONAS. Se o arquivo mudar, este teste falha de propósito:
// meça as zonas de novo (README da área, Deploy, passo 4), atualize ZONAS em
// src/pdf/certificado.js e ZONAS_MEDIDAS aqui, e só então este hash.
const SHA256_FUNDO = 'c2bf6827e589b958ea4dd53dc7970d31c1a7cbea0c6aef550158e1926e6c9788';
const FUNDO_PX = { largura: 3508, altura: 2480 };
// Por dentro das linhas retas da moldura dourada, em pixels do fundo
// (x 86–3419, y 90–2374, origem no topo).
const INTERIOR_PX = { x0: 86, y0: 90, x1: 3420, y1: 2375 };
// Respiro mínimo do bloco central até o título da arte (da altura de
// maiúscula da primeira linha) e até o bloco de assinatura (da descendente
// da última), travados aqui com tolerância de centésimos.
const RESPIRO_TITULO = 30 - 0.01;
const RESPIRO_ASSINATURA = 28 - 0.01;
// Corpo de referência do nome curto (DESIGN §8).
const NOME_REFERENCIA = 40;
// Logo Caixa da arte (apagado do fundo): base, altura e centro, em pontos.
const LOGO_DA_ARTE = { base: 490.87, altura: 29.76, centroX: 704.97 };
// Folga mínima da marca (logo ou marcador) até os grafismos da arte: a do
// logo da arte até "Em parceria com a", menos o arredondamento da zona.
const FOLGA_MARCA = 3;

const BASE = {
  titulo: 'Qual é o próximo nível da educação corporativa da Caixa?',
  dataTexto: '1º de dezembro de 2026',
  codigo: 'CX-7K3M-Q9TP',
  marcaAprovada: false,
};
const NOME_LONGO = 'Maria da Conceição Albuquerque de Sá Figueiredo Nogueira Bittencourt Cavalcanti';
// Nome comum de duas linhas cuja única divisão no maior corpo terminava em
// partícula ("... Albuquerque de / Sá ...").
const NOME_DUAS = 'Maria da Conceição Albuquerque de Sá Figueiredo Nogueira Bittencourt';
// Nome realista de 90 caracteres.
const NOME_90 = 'Maria da Conceição Albuquerque de Sá Figueiredo Nogueira Bittencourt Cavalcanti dos Santos';
// Agradecimento de fechamento (texto do responsável do projeto, 09/12/2026),
// escrito aqui por extenso para o teste não depender da constante do código.
const AGRADECIMENTO = 'O futuro da Caixa também é construído pela forma como suas pessoas aprendem, '
  + 'evoluem e se preparam para novos desafios. Sua participação neste momento de planejamento '
  + 'estratégico representa uma contribuição importante não apenas para o futuro das escolas '
  + 'temáticas e da Universidade Corporativa, mas para a própria transformação da Caixa e sua '
  + 'capacidade de continuar gerando valor para milhões de brasileiros. Obrigado por fazer parte '
  + 'dessa construção!';
// A última frase sai em SemiBold.
const AGRADECIMENTO_DESPEDIDA = 'Obrigado por fazer parte dessa construção!';
const NOME_ESPECIAL = "João D'Ávila-Çãé & <Ferreira> Müller";
// Pior caso permitido pelos limites, com palavras de verdade (DESIGN §4).
const NOME_150 = 'Wanderléia Gwendolyn Maximiliana Wolkmer Bragança Albuquerque Montenegro '
  .repeat(3).slice(0, LIMITE_NOME).trim();
const TITULO_180 = 'Workshop de maturidade em educação corporativa com dinâmica ao vivo, '
  .repeat(4).slice(0, LIMITE_TITULO).trim();

const temPdftotext = spawnSync('pdftotext', ['-v']).error === undefined;
const temPdftoppm = spawnSync('pdftoppm', ['-v']).error === undefined;
const dirTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cert-teste-'));
test.after(() => fs.rmSync(dirTmp, { recursive: true, force: true }));

let seq = 0;
// O certificado tem frente (página 1) e verso (página 2). Os testes da frente
// leem só a página 1, que é o padrão; `pagina: null` lê o arquivo inteiro.
function pdftotext(bytes, args = [], pagina = 1) {
  const arq = path.join(dirTmp, `c${(seq += 1)}.pdf`);
  fs.writeFileSync(arq, bytes);
  const faixa = pagina ? ['-f', String(pagina), '-l', String(pagina)] : [];
  const r = spawnSync('pdftotext', [...faixa, ...args, arq, '-'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

const juntar = (s) => s.replace(/\s+/g, ' ').trim();

/** Palavras com caixa delimitadora (pdftotext -bbox, origem no topo). */
function palavras(bytes, pagina = 1) {
  const html = pdftotext(bytes, ['-bbox'], pagina);
  const re = /<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)<\/word>/g;
  const lista = [];
  let m;
  while ((m = re.exec(html))) {
    lista.push({
      xMin: +m[1], yMin: +m[2], xMax: +m[3], yMax: +m[4],
      t: m[5].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&'),
    });
  }
  return lista;
}

/** Caixa a menos de `folga` de uma zona de grafismo, ou null. */
function zonaTocada(c, folga) {
  return ZONAS.find((z) => c.x0 < z.x1 + folga && c.x1 > z.x0 - folga
    && c.y0 < z.y1 + folga && c.y1 > z.y0 - folga) || null;
}

/**
 * Confere no PDF pronto (caixas do pdftotext, convertidas para a origem
 * embaixo do pdf-lib): nenhuma palavra sai da página nem da moldura, e
 * nenhuma chega a menos de FOLGA_MINIMA de um grafismo da arte. É a prova
 * independente do layout: mede o que foi desenhado, não o que foi planejado
 * (as duas medidas batem em centésimos de ponto; meio ponto de tolerância).
 */
function conferirLimites(bytes) {
  const ws = palavras(bytes);
  assert.ok(ws.length > 20, 'deveria haver texto extraível');
  for (const w of ws) {
    const c = { x0: w.xMin, x1: w.xMax, y0: ALTURA - w.yMax, y1: ALTURA - w.yMin };
    const desc = `"${w.t}" em x ${c.x0.toFixed(1)}–${c.x1.toFixed(1)}, y ${c.y0.toFixed(1)}–${c.y1.toFixed(1)}`;
    assert.ok(c.x0 >= 0 && c.x1 <= LARGURA && c.y0 >= 0 && c.y1 <= ALTURA, `fora da página: ${desc}`);
    assert.ok(c.x0 >= INTERIOR.x0 && c.x1 <= INTERIOR.x1 && c.y0 >= INTERIOR.y0 && c.y1 <= INTERIOR.y1,
      `sobre a moldura: ${desc}`);
    const z = zonaTocada(c, FOLGA_MINIMA - 0.5);
    assert.equal(z, null, `encosta no grafismo ${z && z.grafismo}: ${desc}`);
  }
  return ws;
}

const CENTRAL = new Set(['abertura', 'nome', 'corpo', 'agradecimento']);

/**
 * Confere o layout planejado (o mesmo que gerarCertificado desenha): textos e
 * a marca Caixa (logo ou marcador) a pelo menos FOLGA_MINIMA das zonas e
 * dentro da moldura; a marca no lugar do logo da arte; o bloco central entre
 * o título e a assinatura da arte, com respiro, sem cair no último recurso;
 * o código abaixo da assinatura; e só o nome mais largo que a coluna (e,
 * nesse caso, longe da moldura). O agradecimento sai inteiro; só com
 * `semAgradecimento: 'pode'` (entradas fora do comum) ou 'sempre' ele pode
 * ou precisa ficar fora, e aí todo o resto vale do mesmo jeito.
 */
function conferirPlano(dados, opcoes, { semAgradecimento = 'nunca' } = {}) {
  const plano = _internos.planejar(dados, opcoes);
  if (semAgradecimento === 'nunca') assert.equal(plano.agradecimentoOmitido, false, 'agradecimento omitido');
  if (semAgradecimento === 'sempre') assert.equal(plano.agradecimentoOmitido, true, 'agradecimento deveria ter saído');
  const caixas = plano.linhas.map((l) => ({ ...(_internos.caixaDaLinha(l)), papel: l.papel, l }));
  const ret = (b, papel) => ({ x0: b.x, x1: b.x + b.largura, y0: b.y, y1: b.y + b.altura, papel });
  const marca = plano.marca.caixa || plano.marca.marcador;
  // A marca ocupa o lugar do logo da arte, que ficava a ~3,8 pt da tinta de
  // "Em parceria com a" (a distância da própria arte; a zona, arredondada
  // para fora, come meio ponto disso). Por isso a folga dela é FOLGA_MARCA;
  // a do texto, inclusive o do marcador, é FOLGA_MINIMA.
  const tudo = [...caixas, { ...ret(marca, 'marca'), folga: FOLGA_MARCA }];
  for (const c of tudo) {
    const desc = `${c.papel} em x ${c.x0.toFixed(1)}–${c.x1.toFixed(1)}, y ${c.y0.toFixed(1)}–${c.y1.toFixed(1)}`;
    assert.ok(c.x0 >= INTERIOR.x0 && c.x1 <= INTERIOR.x1 && c.y0 >= INTERIOR.y0 && c.y1 <= INTERIOR.y1,
      `fora da moldura: ${desc}`);
    const folga = c.folga === undefined ? FOLGA_MINIMA : c.folga;
    const z = zonaTocada(c, folga);
    assert.equal(z, null, `a menos de ${folga} pt do grafismo ${z && z.grafismo}: ${desc}`);
  }
  assert.equal(plano.transbordou, false, 'o bloco central só coube no último recurso');
  // Todo caractere desenhado tem glifo na fonte do trecho: o .notdef é
  // medido com 0,656 em e desenhado com 1 em pelo pdf-lib, e a linha sairia
  // do lugar planejado (ver trocarAusentes).
  for (const l of plano.linhas) {
    for (const tr of l.trechos) {
      const fk = tr.f && tr.f.fk;
      if (!fk) continue;
      for (const ch of tr.t) {
        assert.ok(ch === ' ' || fk.hasGlyphForCodePoint(ch.codePointAt(0)), `${l.papel}: "${ch}" sem glifo`);
      }
    }
  }
  // A marca fica onde estava o logo da arte: mesma base e altura (ou menos,
  // num PNG de outra proporção, centrado nela), centrada sob "Em parceria
  // com a".
  const parceria = zona('em parceria com a');
  assert.ok(Math.abs(marca.x + marca.largura / 2 - LOGO_DA_ARTE.centroX) < 0.1, 'marca fora do centro do logo da arte');
  assert.ok(Math.abs(LOGO_DA_ARTE.centroX - (parceria.x0 + parceria.x1) / 2) < 1, 'logo da arte fora do centro de "Em parceria com a"');
  assert.ok(marca.y >= LOGO_DA_ARTE.base - 0.1 && marca.y + marca.altura <= LOGO_DA_ARTE.base + LOGO_DA_ARTE.altura + 0.1,
    `marca fora da faixa do logo da arte (y ${marca.y.toFixed(2)}–${(marca.y + marca.altura).toFixed(2)})`);
  assert.ok(Math.abs((marca.y + marca.altura / 2) - (LOGO_DA_ARTE.base + LOGO_DA_ARTE.altura / 2)) < 0.1, 'marca fora do meio da faixa');

  const central = caixas.filter((c) => CENTRAL.has(c.papel));
  const codigo = caixas.filter((c) => c.papel === 'codigo');
  const centrais = [...CENTRAL].filter((p) => p !== 'agradecimento' || !plano.agradecimentoOmitido);
  assert.deepEqual(new Set(caixas.map((c) => c.papel)), new Set([...centrais, ...(codigo.length ? ['codigo'] : []),
    ...(plano.marca.marcador ? ['marcador'] : [])]), 'papéis inesperados no plano');
  // Respiro até o título da arte, medido da altura de maiúscula da primeira
  // linha (topoBloco), e até a assinatura, da descendente da última.
  const respiroTitulo = zona('título').y0 - plano.topoBloco;
  assert.ok(respiroTitulo >= RESPIRO_TITULO, `bloco central colado no título (${respiroTitulo.toFixed(1)} pt)`);
  const abertura = plano.linhas.find((l) => l.papel === 'abertura');
  assert.ok(Math.abs(abertura.y + 0.727 * abertura.tamanho - plano.topoBloco) < 0.01, 'topoBloco não é a altura de maiúscula da abertura');
  const respiroAssinatura = Math.min(...central.map((c) => c.y0)) - zona('assinatura').y1;
  assert.ok(respiroAssinatura >= RESPIRO_ASSINATURA, `bloco central colado na assinatura (${respiroAssinatura.toFixed(1)} pt)`);
  // O código fica abaixo da assinatura (e acima da moldura, pela conferência
  // de zonas acima).
  for (const c of codigo) assert.ok(c.y1 <= zona('assinatura').y0 - FOLGA_MINIMA, 'código fora do lugar, abaixo da assinatura');
  // O agradecimento sai inteiro (nada cortado), com só a despedida em
  // SemiBold, na fonte e na cor do título da palestra no texto, e nunca mais
  // largo que o texto da palestra (ou que a medida mínima dele).
  const agr = plano.linhas.filter((l) => l.papel === 'agradecimento');
  const regular = abertura.trechos[0].f;
  const corpo = plano.linhas.filter((l) => l.papel === 'corpo');
  const tituloNoCorpo = corpo.flatMap((l) => l.trechos).find((tr) => tr.f !== regular);
  assert.ok(tituloNoCorpo, 'título da palestra em destaque no texto');
  if (plano.agradecimentoOmitido) {
    assert.equal(agr.length, 0, 'agradecimento omitido, mas desenhado');
  } else {
    assert.equal(agr.map((l) => l.trechos.map((t) => t.t).join('')).join(' '), AGRADECIMENTO, 'agradecimento incompleto');
    const trechosAgr = agr.flatMap((l) => l.trechos);
    assert.ok(trechosAgr.every((tr) => tr.f === regular || tr.f === tituloNoCorpo.f), 'agradecimento com fonte inesperada');
    const destaque = trechosAgr.filter((tr) => tr.f === tituloNoCorpo.f);
    assert.equal(destaque.map((tr) => tr.t.trim()).join(' '), AGRADECIMENTO_DESPEDIDA, 'só a despedida em SemiBold');
    for (const tr of destaque) assert.deepEqual(tr.cor, tituloNoCorpo.cor);
    const medida = Math.max(MEDIDA_AGRADECIMENTO, ...corpo.map((l) => l.largura));
    const maisLarga = Math.max(...agr.map((l) => l.largura));
    assert.ok(maisLarga <= medida + 0.01, `agradecimento com ${maisLarga.toFixed(1)} pt, mais largo que ${medida.toFixed(1)}`);
    assert.ok(plano.tCorpo > plano.tAgradecimento, `texto ${plano.tCorpo}, agradecimento ${plano.tAgradecimento}`);
  }
  // Hierarquia: nome maior que a abertura (quando está na faixa do DESIGN
  // §8; só nomes inteiros de símbolos largos descem abaixo de 22 pt), nome e
  // abertura nunca menores que o texto da palestra.
  if (plano.nome.tamanho >= NOME_MIN_DESIGN) assert.ok(plano.nome.tamanho > abertura.tamanho, `nome em ${plano.nome.tamanho} pt`);
  assert.ok(abertura.tamanho >= plano.tCorpo && plano.nome.tamanho > plano.tCorpo,
    `abertura ${abertura.tamanho}, nome ${plano.nome.tamanho}, texto ${plano.tCorpo}`);
  // Linhas do bloco central em sequência, sem encavalar. No mesmo papel,
  // entre bases, pelo menos 1,1 vez o corpo (o nome usa 1,14, o texto 1,5 e
  // 1,55); entre papéis, a descendente de cima não desce até a altura de
  // maiúscula de baixo (métricas da Inter: 0,242 e 0,727 em).
  const emOrdem = central.slice().sort((a, b) => b.l.y - a.l.y);
  for (let i = 1; i < emOrdem.length; i += 1) {
    const [a, b] = [emOrdem[i - 1].l, emOrdem[i].l];
    if (a.papel === b.papel) {
      assert.ok(a.y - b.y >= 1.1 * a.tamanho - 0.01, `linhas de ${a.papel} encavaladas (bases a ${(a.y - b.y).toFixed(1)} pt)`);
    } else {
      assert.ok(a.y - 0.242 * a.tamanho >= b.y + 0.727 * b.tamanho - 0.01, `${a.papel} encosta em ${b.papel}`);
    }
  }
  for (const c of caixas) {
    // Tudo centrado na página, menos o código (rótulo e valor numa linha) e o
    // marcador (centrado na marca).
    assert.ok(Math.abs((c.x0 + c.x1) / 2 - LARGURA / 2) < 0.01 || c.papel === 'codigo' || c.papel === 'marcador',
      `${c.papel} não está centrado`);
    if (c.papel !== 'nome') {
      assert.ok(c.x1 - c.x0 <= _internos.LARGURA_COLUNA + 0.01, `${c.papel} mais largo que a coluna`);
    } else {
      assert.ok(c.x0 - INTERIOR.x0 >= MARGEM_NOME && INTERIOR.x1 - c.x1 >= MARGEM_NOME,
        `nome a menos de ${MARGEM_NOME} pt da moldura (x ${c.x0.toFixed(1)}–${c.x1.toFixed(1)})`);
    }
  }
  if (codigo.length) {
    const ini = Math.min(...codigo.map((c) => c.x0));
    const fimCodigo = Math.max(...codigo.map((c) => c.x1));
    assert.ok(Math.abs((ini + fimCodigo) / 2 - LARGURA / 2) < 0.01, 'código fora do centro');
  }
  return plano;
}

/**
 * Imagens desenhadas na página, na ordem, com a posição e o tamanho de cada
 * uma (matriz do `cm` acumulada até o `Do`). O pdf-lib só usa translação e
 * escala aqui, então a imagem ocupa (e, f) a (e + a, f + d).
 */
async function imagensDesenhadas(bytes, indice = 0) {
  const doc = await PDFDocument.load(bytes);
  const pagina = doc.getPage(indice).node;
  const xobjs = pagina.Resources().lookup(PDFName.of('XObject'));
  const porNome = new Map();
  for (const [nome, ref] of xobjs.entries()) porNome.set(nome.toString(), doc.context.lookup(ref));
  const conteudo = pagina.Contents();
  const fluxos = conteudo instanceof PDFArray ? conteudo.asArray().map((r) => doc.context.lookup(r)) : [conteudo];
  const ops = fluxos.map((s) => Buffer.from(decodePDFRawStream(s).decode()).toString('latin1')).join('\n').split('\n');
  const vezes = (m, n) => [
    m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
  ];
  const pilha = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  let pintou = false;
  const imagens = [];
  for (const linha of ops) {
    const t = linha.trim().split(/\s+/);
    const op = t[t.length - 1];
    if (op === 'q') pilha.push(ctm);
    else if (op === 'Q') ctm = pilha.pop();
    else if (op === 'cm') ctm = vezes(t.slice(0, 6).map(Number), ctm);
    else if (op === 'Do') {
      const obj = porNome.get(t[0]);
      imagens.push({
        obj,
        primeira: !pintou,
        largura: Number(String(obj.dict.get(PDFName.of('Width')))),
        altura: Number(String(obj.dict.get(PDFName.of('Height')))),
        filtro: String(obj.dict.get(PDFName.of('Filter'))),
        x: ctm[4], y: ctm[5], w: ctm[0], h: ctm[3],
      });
      pintou = true;
    } else if (['f', 'S', 'B', 'Tj', 'TJ'].includes(op)) pintou = true;
  }
  return imagens;
}

/** Largura, altura e componentes de um JPEG, lidas do marcador SOF. */
function dimensoesJpeg(b) {
  assert.ok(b[0] === 0xff && b[1] === 0xd8, 'não é JPEG');
  let i = 2;
  while (i + 9 < b.length) {
    assert.equal(b[i], 0xff, 'JPEG malformado');
    const m = b[i + 1];
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) { i += 2; continue; }
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) {
      return { altura: b.readUInt16BE(i + 5), largura: b.readUInt16BE(i + 7), componentes: b[i + 9] };
    }
    i += 2 + b.readUInt16BE(i + 2);
  }
  throw new Error('JPEG sem marcador SOF');
}

/** Extrai os programas de fonte incorporados para conferir os glifos. */
async function fontesIncorporadas(bytes) {
  const doc = await PDFDocument.load(bytes);
  const fontes = [];
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict)) continue;
    if (obj.get(PDFName.of('Type')) !== PDFName.of('FontDescriptor')) continue;
    const arquivo = obj.lookup(PDFName.of('FontFile2'));
    assert.ok(arquivo instanceof PDFRawStream, 'fonte deve estar incorporada (FontFile2)');
    fontes.push({
      nome: obj.get(PDFName.of('FontName')).toString().slice(1),
      dados: Buffer.from(decodePDFRawStream(arquivo).decode()),
    });
  }
  return fontes;
}

test('nome curto: PDF A4 paisagem, metadados, texto do PRD e tamanho', async () => {
  const dados = { ...BASE, nome: 'Ana Lúcia' };
  const bytes = await gerarCertificado(dados);
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(Buffer.from(bytes.slice(0, 5)).toString(), '%PDF-');
  assert.ok(bytes.length < LIMITE_BYTES, `PDF com ${bytes.length} bytes`);

  const doc = await PDFDocument.load(bytes);
  // Frente e verso, as duas em A4 paisagem.
  assert.equal(doc.getPageCount(), 2);
  for (const pg of doc.getPages()) {
    const { width, height } = pg.getSize();
    assert.ok(Math.abs(width - LARGURA) < 0.01 && Math.abs(height - ALTURA) < 0.01);
  }
  assert.equal(doc.getTitle(), 'Certificado de participação');
  assert.equal(doc.getAuthor(), 'Alun Business');
  assert.equal(doc.getSubject(), BASE.titulo);
  conferirPlano(dados);

  if (!temPdftotext) return;
  const texto = juntar(pdftotext(bytes));
  for (const trecho of [
    'A Alun Business agradece a participação de Ana Lúcia na palestra',
    `${BASE.titulo}, realizada em ${BASE.dataTexto}, em conjunto com a Universidade Caixa, contribuindo para a reflexão`
      + ' sobre o futuro da educação corporativa e dos ecossistemas de aprendizagem.',
    `ecossistemas de aprendizagem. ${AGRADECIMENTO}`,
    'CX-7K3M-Q9TP',
    'marca oficial pendente',
  ]) {
    assert.ok(texto.includes(trecho), `faltou: ${trecho}\n---\n${texto}`);
  }
  // Título, logos e assinatura vêm desenhados na arte: na frente, o código
  // não repete nenhum deles em texto (nem a assinatura de antes, nem o
  // título). O nome do palestrante só aparece em texto no verso (minibio).
  for (const repetido of ['Guilherme', 'Pereira', 'CERTIFICADO', 'Certificado de participação', 'REALIZAÇÃO']) {
    assert.ok(!texto.includes(repetido), `não deveria repetir "${repetido}" em texto`);
  }
  conferirLimites(bytes);
});

test('nome longo: reduz a fonte e quebra em duas linhas, sem cortar', async () => {
  const { medidores } = _internos.carregarRecursos();
  const bold = _internos.criarFonte(null, medidores.bold);
  for (const largura of [_internos.LARGURA_NOME_LARGA, _internos.LARGURA_COLUNA]) {
    const r = _internos.ajustarNome(NOME_LONGO, bold, largura);
    assert.equal(r.linhas.length, 2);
    assert.ok(r.tamanho >= _internos.NOME_MIN && r.tamanho < _internos.NOME_MAX, `tamanho ${r.tamanho}`);
    assert.equal(r.foraDoPadrao, false);
    for (const linha of r.linhas) {
      const w = linha.reduce((s, tr) => s + _internos.medir(tr.f, tr.t, r.tamanho), 0);
      assert.ok(w <= largura, `linha com ${w} pt`);
    }
    // A primeira linha não termina numa partícula ("... de / Sá").
    const fim = r.linhas[0].map((tr) => tr.t).join('').trim().split(' ').pop();
    assert.ok(!['de', 'da', 'do', 'das', 'dos', 'e'].includes(fim), `primeira linha termina em "${fim}"`);
  }
  // A coluna livre é mais estreita que a medida larga do nome.
  assert.ok(_internos.LARGURA_COLUNA < _internos.LARGURA_NOME_LARGA);

  // Nome cuja única divisão no maior corpo termina em "de": troca um pouco
  // de corpo por uma quebra sem partícula, nas duas medidas e no layout,
  // inclusive com o título mais longo.
  const fimDaPrimeira = (linhas) => linhas[0].map((tr) => tr.t).join('').trim().split(' ').pop();
  for (const largura of [_internos.LARGURA_NOME_LARGA, _internos.LARGURA_COLUNA]) {
    const r = _internos.ajustarNome(NOME_DUAS, bold, largura);
    assert.equal(r.linhas.length, 2);
    assert.equal(fimDaPrimeira(r.linhas), 'Albuquerque', `largura ${largura}: quebra em "${fimDaPrimeira(r.linhas)}"`);
  }
  for (const titulo of [BASE.titulo, TITULO_180]) {
    const plano = conferirPlano({ ...BASE, nome: NOME_DUAS, titulo });
    const nome = plano.linhas.filter((l) => l.papel === 'nome').map((l) => l.trechos);
    assert.equal(fimDaPrimeira(nome), 'Albuquerque', `título de ${[...titulo].length}: quebra em "${fimDaPrimeira(nome)}"`);
  }

  // Valores medidos em 10/12/2026 com a arte nova. Com o título real da
  // sessão (56 caracteres), nomes comuns de duas linhas ficam de 33 a 27 pt;
  // com o título de 180 o texto da palestra vai a quatro linhas e o nome de
  // duas fica em 25 (com o agradecimento na coluna inteira ele ficava entre
  // 27 e 32, com o agradecimento a ~524 pt sob um texto de ~503; com o
  // título real, ~550 sob ~450). O pior caso fica no mínimo do DESIGN §8.
  for (const [nome, titulo, minimo] of [
    [NOME_DUAS, BASE.titulo, 33],
    [NOME_LONGO, BASE.titulo, 31],
    [NOME_90, BASE.titulo, 27],
    [NOME_DUAS, TITULO_180, 25],
    [NOME_LONGO, TITULO_180, 25],
    [NOME_90, TITULO_180, 25],
  ]) {
    const plano = conferirPlano({ ...BASE, nome, titulo });
    const desc = `nome de ${[...nome].length} com título de ${[...titulo].length}`;
    assert.ok(plano.nome.tamanho >= minimo, `${desc}: ${plano.nome.tamanho} pt`);
    assert.equal(plano.nome.linhas.length, 2, desc);
    assert.equal(plano.nome.foraDoPadrao, false, desc);
  }
  const pior = conferirPlano({ ...BASE, nome: NOME_150, titulo: TITULO_180, marcaAprovada: true });
  assert.ok(pior.nome.tamanho >= NOME_MIN_DESIGN, `pior caso com o nome em ${pior.nome.tamanho} pt`);
  // Uma linha de 30 pt para cima vem antes de duas linhas maiores (DESIGN
  // §8): este nome cabe numa linha em 31 pt e em duas em 34.
  const umaLinha = conferirPlano({ ...BASE, nome: 'Maria Aparecida da Conceição Albuquerque' });
  assert.deepEqual([umaLinha.nome.linhas.length, umaLinha.nome.tamanho >= 30], [1, true]);
  // Nome curto e título real: tudo no tamanho de referência (nome em 40,
  // texto da palestra em 12 e agradecimento em 10,5). Nomes de duas linhas
  // deixam menos altura no miolo: o texto desce até 11 e o agradecimento
  // até 9,5, nunca abaixo disso com o título real.
  const comum = conferirPlano({ ...BASE, nome: 'Maria Aparecida dos Santos' });
  assert.deepEqual([comum.nome.tamanho, comum.tCorpo, comum.tAgradecimento], [NOME_REFERENCIA, 12, 10.5]);
  for (const nome of [NOME_DUAS, NOME_LONGO, NOME_90]) {
    const plano = conferirPlano({ ...BASE, nome });
    assert.ok(plano.tCorpo >= 11 && plano.tAgradecimento >= 9.5,
      `nome de ${[...nome].length}: corpo ${plano.tCorpo}, agradecimento ${plano.tAgradecimento}`);
  }
  // Nome longo em maiúsculas perto do limite: fica no mínimo do DESIGN §8,
  // encolhendo o texto antes do nome.
  const maiusculas = 'MARIA DA CONCEIÇÃO ALBUQUERQUE DE SÁ FIGUEIREDO NOGUEIRA BITTENCOURT CAVALCANTI DOS '
    + 'SANTOS PEREIRA DE ALMEIDA MONTENEGRO BRAGANÇA WANDERLEY GWENDOLYN';
  for (const titulo of [BASE.titulo, TITULO_180]) {
    const plano = conferirPlano({ ...BASE, nome: maiusculas, titulo });
    assert.ok(plano.nome.tamanho >= NOME_MIN_DESIGN, `maiúsculas com título de ${[...titulo].length}: ${plano.nome.tamanho} pt`);
  }

  const curto = _internos.ajustarNome('Ana', bold, _internos.LARGURA_COLUNA);
  assert.deepEqual([curto.tamanho, curto.linhas.length], [NOME_REFERENCIA, 1]);
  // teto: a mesma regra, sem passar do corpo pedido.
  const comTeto = _internos.ajustarNome(NOME_DUAS, bold, _internos.LARGURA_NOME_LARGA, 14, 30);
  assert.deepEqual([comTeto.tamanho, comTeto.linhas.length, comTeto.foraDoPadrao], [30, 2, false]);
  assert.equal(fimDaPrimeira(comTeto.linhas), 'Albuquerque');
  const curtoComTeto = _internos.ajustarNome('Ana', bold, _internos.LARGURA_COLUNA, 14, 33);
  assert.deepEqual([curtoComTeto.tamanho, curtoComTeto.linhas.length], [33, 1]);

  const dados = { ...BASE, nome: NOME_LONGO };
  const bytes = await gerarCertificado(dados);
  assert.ok(bytes.length < LIMITE_BYTES);
  const plano = conferirPlano(dados);
  assert.equal(plano.nome.linhas.length, 2);
  if (!temPdftotext) return;
  assert.ok(juntar(pdftotext(bytes)).includes(`participação de ${NOME_LONGO} na palestra`));
  conferirLimites(bytes);
});

test('acentos e caracteres especiais (ç ã é \' - & <) saem certos e escapados', async () => {
  const dados = {
    ...BASE,
    nome: NOME_ESPECIAL,
    titulo: 'Educação & IA: o que muda? <Workshop> "ao vivo"',
  };
  const bytes = await gerarCertificado(dados);
  assert.ok(bytes.length < LIMITE_BYTES);
  conferirPlano(dados);
  // Parênteses e barras não podem quebrar o PDF (o pdf-lib grava hex).
  await gerarCertificado({ ...BASE, nome: 'Ana (Teste) \\ ) ( /Fim', titulo: 'Título ) ( \\' });
  if (!temPdftotext) return;
  const texto = juntar(pdftotext(bytes));
  // Apóstrofo e aspas retas viram tipográficos de propósito.
  assert.ok(texto.includes('João D’Ávila-Çãé & <Ferreira> Müller'), texto);
  assert.ok(texto.includes('Educação & IA: o que muda? <Workshop> “ao vivo”, realizada em'), texto);
  conferirLimites(bytes);
});

test('pior caso permitido (nome de 150, título de 180) cabe sem cortar', async () => {
  const dados = { ...BASE, nome: NOME_150, titulo: TITULO_180, marcaAprovada: true };
  assert.equal([...NOME_150].length, LIMITE_NOME);
  assert.equal([...TITULO_180].length, LIMITE_TITULO);
  // Com a marca aprovada entra também o logo Caixa. (O maior PDF possível,
  // com o máximo de glifos distintos, tem teste próprio logo abaixo.)
  const bytes = await gerarCertificado(dados);
  assert.ok(bytes.length < LIMITE_BYTES, `PDF com ${bytes.length} bytes`);
  const plano = conferirPlano(dados);
  // Nada cortado no plano: as linhas do nome e do corpo somam o texto todo.
  const texto = (papel) => plano.linhas.filter((l) => l.papel === papel)
    .map((l) => l.trechos.map((t) => t.t).join('')).join(' ');
  assert.equal(texto('nome'), NOME_150);
  assert.ok(texto('corpo').includes(TITULO_180), 'título inteiro no corpo');
  assert.equal(texto('agradecimento'), AGRADECIMENTO, 'agradecimento inteiro');

  // Palavra única maior que a linha: fatiada, nunca para fora da coluna.
  const semEspaco = { ...BASE, nome: 'A'.repeat(70) };
  conferirPlano(semEspaco);
  const b2 = await gerarCertificado(semEspaco);

  if (!temPdftotext) return;
  const extraido = juntar(pdftotext(bytes));
  assert.ok(extraido.includes(NOME_150), 'nome inteiro presente');
  assert.ok(extraido.includes(TITULO_180), 'título inteiro presente');
  assert.ok(extraido.includes(AGRADECIMENTO), 'agradecimento inteiro presente');
  conferirLimites(bytes);
  assert.equal(juntar(pdftotext(b2)).replace(/ /g, '').includes('A'.repeat(70)), true);
  conferirLimites(b2);
});

test('tamanho: o pior caso de glifos distintos fica abaixo de 400 KB, com folga para um fundo maior', async () => {
  // O subconjunto de fonte cresce com o número de glifos DISTINTOS, e não com
  // o comprimento do texto. O pior caso de tamanho é cada campo no limite com
  // os glifos mais complexos da Inter, todos diferentes (o nome é Unicode
  // livre; título e data vêm do admin). O pior caso em latim do teste
  // anterior repete letras e sai menor.
  const { medidores } = _internos.carregarRecursos();
  const pesados = (fk) => {
    const lista = [];
    for (const cp of fk.characterSet) {
      const ch = String.fromCodePoint(cp);
      // Fora: o que limparTexto/tipografia trocam ou removem (controles,
      // espaços e pontuação geral U+2000–206F, aspas retas, marcas
      // combinantes, uso privado).
      if (cp < 0x21 || cp > 0xffff || (cp >= 0x7f && cp <= 0xa0) || (cp >= 0x2000 && cp <= 0x206f)) continue;
      if ('\'"'.includes(ch) || ch.normalize('NFC') !== ch || /[\s\p{M}\p{C}]/u.test(ch)) continue;
      lista.push({ ch, n: fk.glyphForCodePoint(cp).path.commands.length });
    }
    return lista.sort((a, b) => b.n - a.n).map((x) => x.ch);
  };
  const bold = pesados(medidores.bold);
  const semi = pesados(medidores.semibold);
  const reg = pesados(medidores.regular);
  // Palavras de 10 glifos, para a quebra de linha funcionar normalmente.
  const campo = (glifos, limite) => glifos.map((c, i) => c + ((i + 1) % 10 === 0 ? ' ' : '')).join('')
    .slice(0, limite).trim();
  const dados = {
    ...BASE,
    nome: campo(bold, LIMITE_NOME),
    titulo: campo(semi, LIMITE_TITULO),
    dataTexto: campo(reg, LIMITE_DATA),
    marcaAprovada: true,
  };
  assert.deepEqual(glifosAusentes(dados.nome + dados.titulo + dados.dataTexto), []);
  const bytes = await gerarCertificado(dados);
  assert.ok(bytes.length < LIMITE_BYTES, `PDF com ${bytes.length} bytes`);

  // Orçamento do fundo: o resto do PDF (fontes, logo Caixa, texto) no pior
  // caso fica em ~93 KB (com o verso), então um fundo de até 250 KB (o atual
  // tem ~223 KB) ainda deixa ~57 KB de folga até 400 KB. Um fundo novo maior
  // que isso precisa de qualidade ou resolução menor (receita e conta no
  // README da área, Deploy, passo 4).
  const ORCAMENTO_FUNDO = 250 * 1024;
  const fundo = fs.statSync(_internos.ARQUIVO_FUNDO).size;
  assert.ok(fundo <= ORCAMENTO_FUNDO, `fundo.jpg com ${fundo} bytes, acima do orçamento`);
  const resto = bytes.length - fundo;
  assert.ok(resto + ORCAMENTO_FUNDO < LIMITE_BYTES, `resto do PDF com ${resto} bytes: um fundo no orçamento passaria de 400 KB`);
});

test('nenhum texto nem a marca invadem os grafismos da arte, em qualquer combinação', () => {
  // Inclui entradas absurdas (só W, a letra mais larga, em todos os campos
  // no limite): mesmo fora do previsto, o layout encolhe e não invade.
  const casos = [
    { nome: 'Ana' },
    { nome: 'Maria Aparecida dos Santos' },
    { nome: NOME_LONGO },
    { nome: NOME_150, titulo: TITULO_180 },
    { nome: NOME_150, titulo: TITULO_180, codigo: '' },
    { nome: 'João Pedro Lima', codigo: '' },
    { nome: 'W'.repeat(LIMITE_NOME), titulo: 'W'.repeat(LIMITE_TITULO) },
    {
      nome: 'WWWWWWWWW '.repeat(15).trim(),
      titulo: 'WWWWWWWWW '.repeat(18).trim(),
      dataTexto: 'W'.repeat(LIMITE_DATA),
    },
  ];
  for (const caso of casos) {
    for (const marcaAprovada of [false, true]) {
      const dados = { ...BASE, ...caso, marcaAprovada };
      try {
        conferirPlano(dados);
      } catch (e) {
        e.message = `${JSON.stringify(caso).slice(0, 80)} (marcaAprovada ${marcaAprovada}): ${e.message}`;
        throw e;
      }
    }
  }

  // Símbolos largos (o participante só controla o nome): um nome inteiro
  // deles, mesmo com o título de 180, ainda cabe, encolhendo mais; e cada
  // campo do admin cheio deles também, um de cada vez.
  for (const ch of ['⟷', '‱']) {
    conferirPlano({ ...BASE, nome: `A${ch.repeat(LIMITE_NOME - 1)}`, titulo: TITULO_180, marcaAprovada: true });
    conferirPlano({ ...BASE, nome: 'Maria Aparecida dos Santos', titulo: ch.repeat(LIMITE_TITULO) });
    conferirPlano({ ...BASE, nome: 'Maria Aparecida dos Santos', dataTexto: ch.repeat(LIMITE_DATA) });
  }
  // Entradas fora do comum, em que nada cabe com o agradecimento: todos os
  // campos no limite com símbolos largos; glifos de uso privado (2,66 em);
  // e, só com o que o participante digita, um nome de setas U+1F852 (2,66 em
  // na Inter, fora do uso privado) em palavras um pouco mais largas que a
  // coluna, que gastam duas linhas cada (achado da revisão de 10/12/2026:
  // antes desta regra o texto descia sobre a assinatura da arte). O
  // agradecimento sai e nome e texto encolhem até caber: o bloco nunca sobe
  // no título, nunca desce sobre a assinatura, nunca toca grafismo, e o
  // plano não transborda (tudo conferido por conferirPlano).
  const pua = '\uE1D4';
  const seta = '\u{1F852}';
  const palavrasDe = (ch, n) => {
    const glifos = [...'Ab'];
    while (glifos.length < LIMITE_NOME) glifos.push(...(glifos.length % (n + 1) === 2 ? [' '] : []), ch);
    return glifos.slice(0, LIMITE_NOME).join('').trim();
  };
  for (const ch of ['⟷', '‱', pua, seta]) {
    conferirPlano({
      ...BASE,
      nome: `A${ch.repeat(LIMITE_NOME - 1)}`,
      titulo: ch.repeat(LIMITE_TITULO),
      dataTexto: ch.repeat(LIMITE_DATA),
      marcaAprovada: true,
    }, undefined, { semAgradecimento: 'sempre' });
  }
  for (const n of [9, 17, 18, 19]) {
    for (const titulo of [BASE.titulo, TITULO_180.slice(0, 80), TITULO_180]) {
      const nome = palavrasDe(seta, n);
      assert.equal([...nome].length <= LIMITE_NOME, true);
      const plano = conferirPlano({ ...BASE, nome, titulo, marcaAprovada: true }, undefined, { semAgradecimento: 'pode' });
      // O gargalo aqui é o nome: o texto da palestra não desce junto com ele
      // mais que o necessário.
      if (titulo === BASE.titulo && (n === 9 || n === 18)) assert.ok(plano.tCorpo >= 9.5, `setas de ${n}: texto em ${plano.tCorpo} pt`);
    }
  }
  conferirPlano({ ...BASE, nome: palavrasDe(seta, 18), titulo: `${pua.repeat(12)} `.repeat(14).slice(0, LIMITE_TITULO).trim(), dataTexto: pua.repeat(LIMITE_DATA) },
    undefined, { semAgradecimento: 'sempre' });
  // Nome curto e campos do admin cheios de uso privado: sem o agradecimento,
  // o nome não fica no maior corpo à custa de descer sobre a assinatura, mas
  // também não encolhe junto com o texto antes de tentar as versões comuns
  // dele (fica no mínimo do DESIGN §8 ou acima).
  // Com o título em palavras (aí o gargalo é o texto, que precisa descer
  // abaixo de 9 pt), também. Um nome de duas linhas fica abaixo de 22 nesses
  // casos absurdos, mas nunca abaixo da abertura (14 pt).
  for (const titulo of [pua.repeat(LIMITE_TITULO), `${pua.repeat(12)} `.repeat(14).slice(0, LIMITE_TITULO).trim()]) {
    for (const [nome, minimo] of [['Ana', NOME_MIN_DESIGN], [NOME_DUAS, 15]]) {
      const plano = conferirPlano({ ...BASE, nome, titulo, dataTexto: pua.repeat(LIMITE_DATA) }, undefined, { semAgradecimento: 'sempre' });
      assert.ok(plano.nome.tamanho >= minimo, `${nome}: nome em ${plano.nome.tamanho} pt sem o agradecimento`);
    }
  }

  // A guarda do próprio módulo (o que o arranjo consulta linha a linha):
  // caixa sobre um grafismo ou fora da moldura é recusada, e o miolo é livre.
  const { invasoes } = _internos;
  assert.deepEqual(invasoes({ x0: 400, x1: 410, y0: 420, y1: 430 }), ['zona título']);
  assert.deepEqual(invasoes({ x0: 400, x1: 410, y0: 100, y1: 110 }), ['zona assinatura']);
  assert.deepEqual(invasoes({ x0: 300, x1: 540, y0: 160, y1: 380 }), []);
  assert.deepEqual(invasoes({ x0: 10, x1: 200, y0: 300, y1: 310 }), ['fora da moldura']);
  assert.deepEqual(invasoes({ x0: 800, x1: 810, y0: 100, y1: 110 }), ['zona canto inferior direito 4']);

  // A folga do módulo não é menor que a combinada, e as zonas são as medidas
  // neste fundo (o hash dele é conferido no teste do fundo).
  assert.ok(_internos.FOLGA_ZONA >= FOLGA_MINIMA, `FOLGA_ZONA ${_internos.FOLGA_ZONA} < ${FOLGA_MINIMA}`);
  assert.deepEqual(ZONAS.map((z) => ({ ...z })), ZONAS_MEDIDAS);
  // A faixa do bloco central vai do título à assinatura, com os respiros, e
  // nela nenhuma zona cruza a coluna (com a folga): cada zona fica acima,
  // abaixo ou fora dela.
  const { AREA, COLUNA, LARGURA_COLUNA } = _internos;
  assert.ok(Math.abs(AREA.topo - (zona('título').y0 - 30)) < 0.01 && Math.abs(AREA.base - (zona('assinatura').y1 + 28)) < 0.01,
    `faixa do bloco central ${JSON.stringify(AREA)}`);
  for (const z of ZONAS) {
    const acima = z.y0 - FOLGA_MINIMA >= AREA.topo;
    const abaixo = z.y1 + FOLGA_MINIMA <= AREA.base;
    const fora = z.x1 + FOLGA_MINIMA <= COLUNA.x0 || z.x0 - FOLGA_MINIMA >= COLUNA.x1;
    assert.ok(acima || abaixo || fora, `zona ${z.grafismo} dentro da coluna, na faixa do bloco central`);
  }
  // A coluna é a largura do título com as réguas, e a medida das linhas
  // centradas cabe nela.
  assert.deepEqual([COLUNA.x0, COLUNA.x1], [zona('título').x0, zona('título').x1]);
  assert.ok(LARGURA / 2 - LARGURA_COLUNA / 2 >= COLUNA.x0 - 0.01 && LARGURA / 2 + LARGURA_COLUNA / 2 <= COLUNA.x1 + 0.01);
});

test('fundo: JPEG A4 paisagem, travado pelo hash, incorporado como veio e cobrindo a página', async () => {
  const arquivo = path.join(__dirname, '..', 'assets', 'certificado', 'fundo.jpg');
  assert.equal(_internos.ARQUIVO_FUNDO, arquivo);
  const jpg = fs.readFileSync(arquivo);
  const { largura, altura, componentes } = dimensoesJpeg(jpg);
  assert.deepEqual({ largura, altura }, FUNDO_PX);
  assert.ok(Math.abs((largura / altura) / (LARGURA / ALTURA) - 1) < 0.005, `proporção ${largura}x${altura} não é A4 paisagem`);
  // INTERIOR é o que fica por dentro das linhas retas da moldura (o mesmo
  // recorte que a medição das zonas e o teste do fundo renderizado usam).
  const kx = LARGURA / largura;
  const ky = ALTURA / altura;
  for (const [v, esperado] of [[INTERIOR.x0, INTERIOR_PX.x0 * kx], [INTERIOR.x1, INTERIOR_PX.x1 * kx],
    [INTERIOR.y0, ALTURA - INTERIOR_PX.y1 * ky], [INTERIOR.y1, ALTURA - INTERIOR_PX.y0 * ky]]) {
    assert.ok(Math.abs(v - esperado) < 0.1, `INTERIOR ${JSON.stringify(INTERIOR)} fora do recorte ${JSON.stringify(INTERIOR_PX)}`);
  }
  // RGB: JPEG em CMYK sai com cores invertidas em alguns leitores de PDF.
  assert.equal(componentes, 3, 'fundo deveria ser JPEG RGB');
  assert.equal(crypto.createHash('sha256').update(jpg).digest('hex'), SHA256_FUNDO,
    'O fundo do certificado mudou: meça as zonas de novo (README da área, Deploy, passo 4), '
    + 'atualize ZONAS em src/pdf/certificado.js, ZONAS_MEDIDAS e FUNDO_PX neste teste e só então SHA256_FUNDO.');

  const bytes = await gerarCertificado({ ...BASE, nome: 'Ana', marcaAprovada: true });
  const imagens = await imagensDesenhadas(bytes);
  const fundos = imagens.filter((i) => i.filtro === '/DCTDecode');
  assert.equal(fundos.length, 1, 'um fundo JPEG');
  const [fundo] = fundos;
  assert.deepEqual([fundo.largura, fundo.altura], [FUNDO_PX.largura, FUNDO_PX.altura]);
  // DCTDecode com os bytes do arquivo: sem recompressão nem perda extra.
  assert.equal(Buffer.compare(Buffer.from(fundo.obj.contents), jpg), 0, 'JPEG incorporado diferente do arquivo');
  assert.ok(fundo.primeira, 'o fundo é a primeira coisa pintada (fica por baixo de tudo)');
  for (const [v, esperado] of [[fundo.x, 0], [fundo.y, 0], [fundo.w, LARGURA], [fundo.h, ALTURA]]) {
    assert.ok(Math.abs(v - esperado) < 0.01, `fundo em ${fundo.x},${fundo.y} ${fundo.w}x${fundo.h}`);
  }
});

test('fundo: fora das zonas de grafismo só há papel (fundo renderizado pelo pdftoppm)', { skip: !temPdftoppm && 'sem pdftoppm' }, async () => {
  // Não há decodificador de JPEG nas dependências: o poppler renderiza um PDF
  // só com o fundo, na resolução do próprio arquivo, em PPM (formato cru).
  const doc = await PDFDocument.create();
  const img = await doc.embedJpg(fs.readFileSync(_internos.ARQUIVO_FUNDO));
  doc.addPage([LARGURA, ALTURA]).drawImage(img, { x: 0, y: 0, width: LARGURA, height: ALTURA });
  const pdf = path.join(dirTmp, 'so-fundo.pdf');
  fs.writeFileSync(pdf, await doc.save());
  const W = FUNDO_PX.largura;
  const H = FUNDO_PX.altura;
  const r = spawnSync('pdftoppm', ['-scale-to-x', String(W), '-scale-to-y', String(H), '-singlefile', pdf, path.join(dirTmp, 'so-fundo')]);
  assert.equal(r.status, 0, String(r.stderr));
  const ppm = fs.readFileSync(path.join(dirTmp, 'so-fundo.ppm'));
  const cab = ppm.subarray(0, 32).toString('latin1').match(/^P6\s+(\d+)\s+(\d+)\s+255\s/);
  assert.ok(cab && +cab[1] === W && +cab[2] === H, 'PPM inesperado');
  const px = ppm.subarray(cab[0].length);

  // Mesmo critério da medição: grafismo é pixel com algum canal abaixo de
  // LIMIAR_GRAFISMO (o papel do fundo é 253–255), o que inclui a franja
  // clara do degradê dos grafismos. Cada pixel vira um retângulo em pontos.
  const kx = LARGURA / W;
  const ky = ALTURA / H;
  const tinta = new Map(ZONAS.map((z) => [z.grafismo, 0]));
  const fora = [];
  for (let y = 0; y < H; y += 1) {
    const y1 = ALTURA - y * ky;
    const y0 = y1 - ky;
    if (y0 < INTERIOR.y0 || y1 > INTERIOR.y1) continue; // moldura
    for (let x = 0; x < W; x += 1) {
      const x0 = x * kx;
      const x1 = x0 + kx;
      if (x0 < INTERIOR.x0 || x1 > INTERIOR.x1) continue;
      const i = (y * W + x) * 3;
      if (Math.min(px[i], px[i + 1], px[i + 2]) >= LIMIAR_GRAFISMO) continue;
      const z = zonaTocada({ x0, x1, y0, y1 }, 0);
      if (z) tinta.set(z.grafismo, tinta.get(z.grafismo) + 1);
      else if (fora.length < 5) fora.push(`(${x}, ${y}) px = (${x0.toFixed(1)}, ${y0.toFixed(1)}) pt`);
    }
  }
  assert.deepEqual(fora, [], 'grafismo fora das zonas medidas: meça as zonas de novo (README)');
  // E cada zona corresponde a um grafismo de verdade (o fundo não mudou de
  // lado). As curvas dos cantos da moldura são as menores, com ~600–800 px.
  for (const [nome, n] of tinta) assert.ok(n > 300, `zona ${nome} sem grafismo (${n} px)`);
  // O logo Caixa da arte foi apagado: no lugar dele, onde o PDF desenha o
  // logo oficial ou o marcador, só há papel (o "fora" acima já pegaria
  // tinta ali, mas a conta fica explícita).
  const logo = { x0: 2676, x1: 3199, y0: 302, y1: 444 };
  let tintaNoLogo = 0;
  for (let y = logo.y0; y < logo.y1; y += 1) {
    for (let x = logo.x0; x < logo.x1; x += 1) {
      const i = (y * W + x) * 3;
      if (Math.min(px[i], px[i + 1], px[i + 2]) < LIMIAR_GRAFISMO) tintaNoLogo += 1;
    }
  }
  assert.equal(tintaNoLogo, 0, 'o logo Caixa da arte ainda está no fundo');
});

// ---------------------------------------------------------------------------
// Verso (segunda página, desde 14/12/2026)
// ---------------------------------------------------------------------------
// Texto fixo do responsável do projeto, repetido aqui letra por letra para
// que uma troca no módulo não passe sem o teste perceber.
const VERSO_PALESTRA = 'Como a educação corporativa pode preparar as organizações para inflexões e cenários futuros?';
const VERSO_TEMAS = [
  'Inovação e pensamento estratégico: a importância de questionar paradigmas e fazer escolhas diante de cenários de transformação.',
  'Foresight estratégico e estudos de futuros: identificação de sinais, tendências, incertezas e oportunidades para antecipar mudanças.',
  'Exponencialidade e novos modelos de negócio: como a aceleração tecnológica redefine mercados, comportamentos e vantagens competitivas.',
  'Inteligência artificial e capacidades humanas: os desafios da atrofia cognitiva, do pensamento crítico e da preservação das competências humanas na era da IA.',
  'O futuro do trabalho e das organizações: o redesenho das estruturas organizacionais, dos modelos de gestão e das relações de trabalho diante da IA agêntica.',
  'O aprendizado ágil como competência estratégica: a capacidade de aprender, desaprender e reaprender como diferencial de pessoas e organizações.',
  'A educação corporativa como regeneradora do negócio: a conexão entre estratégia empresarial, desenvolvimento de competências e criação de valor.',
  'Maturidade dos ecossistemas de aprendizagem: modelos, características e caminhos para a evolução da educação corporativa, integrando aprendizagem, desempenho e estratégia.',
  'Liderança e cultura de aprendizagem: o papel dos líderes, dos mecanismos de incentivo e do mindset de crescimento na construção de organizações preparadas para o futuro.',
];
const VERSO_BIO = 'Guilherme Pereira é Diretor de Inovação da Alun Business. É formado em Ciências Econômicas e '
  + 'pós-graduado em Inovação e Empreendedorismo pela Stanford University. Possui MBA em Gestão Estratégica '
  + 'de Negócios com extensão internacional na Babson College, especialização em Negócios em Mercados '
  + 'Emergentes pela Harvard University, e extensão em Aceleração de Negócios Digitais pela Hyper Island. '
  + 'Palestrante por 2 vezes no maior evento de tendências, criatividade e inovação do mundo, o SXSW.';
// Zonas que continuam à vista no verso (o título e a assinatura da arte são
// cobertos), tiradas das medidas deste arquivo, e não das do módulo.
const ZONAS_VERSO_MEDIDAS = ZONAS_MEDIDAS.filter((z) => !['título', 'assinatura'].includes(z.grafismo));
// Margens do conteúdo do verso: do logo Alun ao logo Caixa, abaixo da faixa
// de logos e acima da moldura, com as duas colunas separadas.
const VERSO_MARGENS = { x0: 74, x1: 768, topo: 487 - 30, base: 54 };
const VERSO_COLUNA_TEMAS_X1 = 498;
const VERSO_COLUNA_BIO_X0 = 534;
// Corpo travado: com este texto, temas e minibio saem em 9,5 pt e o título
// da palestra em 17 pt, em duas linhas. Se o texto crescer e o corpo cair,
// o teste avisa antes de o certificado sair miúdo.
const VERSO_CORPO = 9.5;
const VERSO_TITULO = 17;

const caixaLinha = (l) => _internos.caixaDaLinha(l);
const tocaZonaVerso = (c, folga) => ZONAS_VERSO_MEDIDAS.find((z) => c.x0 < z.x1 + folga && c.x1 > z.x0 - folga
  && c.y0 < z.y1 + folga && c.y1 > z.y0 - folga) || null;

test('verso: layout planejado nas margens, livre dos grafismos à vista e igual para qualquer participante', () => {
  const { verso } = _internos.planejar({ ...BASE, nome: 'Ana Lúcia', marcaAprovada: true });
  assert.equal(verso.transbordou, false);
  assert.equal(verso.corpo, VERSO_CORPO);
  assert.equal(verso.tTitulo, VERSO_TITULO);
  assert.equal(verso.linhasTitulo, 2);
  const texto = (papel) => verso.linhas.filter((l) => l.papel === papel)
    .map((l) => l.trechos.map((tr) => tr.t).join('')).join(' ').replace(/\s+/g, ' ');
  assert.equal(texto('verso-titulo'), VERSO_PALESTRA);
  assert.equal(texto('verso-tema'), VERSO_TEMAS.join(' '));
  assert.equal(texto('verso-bio'), VERSO_BIO);
  assert.deepEqual(verso.linhas.filter((l) => l.papel === 'verso-rotulo').map((l) => l.trechos[0].t),
    ['PALESTRA', 'TEMAS ABORDADOS', 'SOBRE O PALESTRANTE']);

  for (const l of verso.linhas) {
    const c = caixaLinha(l);
    const desc = `"${l.trechos.map((tr) => tr.t).join('')}" (${l.papel}) em x ${c.x0.toFixed(1)}–${c.x1.toFixed(1)}, y ${c.y0.toFixed(1)}–${c.y1.toFixed(1)}`;
    assert.ok(c.x0 >= VERSO_MARGENS.x0 && c.x1 <= VERSO_MARGENS.x1, `fora das margens: ${desc}`);
    assert.ok(c.y1 <= VERSO_MARGENS.topo && c.y0 >= VERSO_MARGENS.base, `fora da faixa do verso: ${desc}`);
    assert.ok(c.x0 >= INTERIOR.x0 && c.x1 <= INTERIOR.x1 && c.y0 >= INTERIOR.y0 && c.y1 <= INTERIOR.y1, `sobre a moldura: ${desc}`);
    const z = tocaZonaVerso(c, FOLGA_MINIMA);
    assert.equal(z, null, `encosta no grafismo ${z && z.grafismo}: ${desc}`);
    if (l.papel === 'verso-tema') assert.ok(c.x1 <= VERSO_COLUNA_TEMAS_X1 + 0.01, `tema invade a coluna da minibio: ${desc}`);
    if (l.papel === 'verso-bio') assert.ok(c.x0 >= VERSO_COLUNA_BIO_X0 - 0.01, `minibio invade a coluna dos temas: ${desc}`);
  }
  // Nove temas, cada um com o seu marcador, alinhado com a primeira linha.
  const marcadores = verso.retangulos.filter((r) => r.papel === 'marcador');
  assert.equal(marcadores.length, VERSO_TEMAS.length);
  const linhasTema = verso.linhas.filter((l) => l.papel === 'verso-tema');
  VERSO_TEMAS.forEach((tema, i) => {
    const primeira = linhasTema.find((l) => tema.startsWith(l.trechos.map((tr) => tr.t).join('').trim()));
    assert.ok(primeira, `sem a primeira linha do tema ${i + 1}`);
    const m = marcadores[i];
    assert.ok(m.y >= primeira.y - 0.01 && m.y + m.altura <= primeira.y + 0.727 * primeira.tamanho + 0.01,
      `marcador do tema ${i + 1} fora da altura de maiúscula da primeira linha`);
    assert.ok(m.x + m.largura < primeira.x, `marcador do tema ${i + 1} sobre o texto`);
  });
  // Marcadores, réguas e fio também ficam nas margens e fora dos grafismos.
  for (const r of verso.retangulos) {
    const c = { x0: r.x, x1: r.x + r.largura, y0: r.y, y1: r.y + r.altura };
    assert.ok(r.largura > 0 && r.altura > 0, `retângulo vazio (${r.papel})`);
    assert.ok(c.x0 >= VERSO_MARGENS.x0 && c.x1 <= VERSO_MARGENS.x1 && c.y1 <= VERSO_MARGENS.topo && c.y0 >= VERSO_MARGENS.base,
      `${r.papel} fora da faixa do verso`);
    assert.equal(tocaZonaVerso(c, FOLGA_MINIMA), null, `${r.papel} encosta num grafismo`);
    for (const l of verso.linhas) {
      const cl = caixaLinha(l);
      assert.ok(!(c.x0 < cl.x1 && c.x1 > cl.x0 && c.y0 < cl.y1 && c.y1 > cl.y0),
        `${r.papel} cruza a linha "${l.trechos.map((tr) => tr.t).join('')}"`);
    }
  }
  // As coberturas tapam as duas zonas da arte que só servem à frente, com
  // sobra, e nenhuma outra (logos, cantos e "Em parceria com a" continuam).
  assert.deepEqual(verso.coberturas.map((c) => c.grafismo), ['título', 'assinatura']);
  for (const c of verso.coberturas) {
    const z = zona(c.grafismo);
    assert.ok(c.x0 <= z.x0 - 2 && c.x1 >= z.x1 + 2 && c.y0 <= z.y0 - 2 && c.y1 >= z.y1 + 2, `cobertura curta em ${c.grafismo}`);
    assert.equal(tocaZonaVerso(c, 0), null, `cobertura de ${c.grafismo} tapa outro grafismo`);
  }

  // O verso não depende de quem recebe: mesmo plano com nome e título no limite.
  const resumo = (v) => v.linhas.map((l) => [l.papel, l.x.toFixed(2), l.y.toFixed(2), l.tamanho, l.trechos.map((tr) => tr.t).join('')]);
  const outro = _internos.planejar({ ...BASE, nome: NOME_150, titulo: TITULO_180 }).verso;
  assert.deepEqual(resumo(outro), resumo(verso));
});

test('verso: no PDF pronto, só a página 2 traz a palestra, os temas e a minibio, sem dado do participante', { skip: !temPdftotext && 'sem pdftotext' }, async () => {
  const dados = { ...BASE, nome: 'Mariana Albuquerque', marcaAprovada: true };
  const bytes = await gerarCertificado(dados);
  const frente = juntar(pdftotext(bytes, [], 1));
  const verso = juntar(pdftotext(bytes, [], 2));
  for (const trecho of ['PALESTRA', VERSO_PALESTRA, 'TEMAS ABORDADOS', ...VERSO_TEMAS, 'SOBRE O PALESTRANTE', VERSO_BIO]) {
    assert.ok(verso.includes(trecho), `faltou no verso: ${trecho}\n---\n${verso}`);
    assert.ok(!frente.includes(trecho), `não deveria estar na frente: ${trecho}`);
  }
  for (const daFrente of ['Mariana', 'CX-7K3M-Q9TP', BASE.dataTexto, 'agradece', 'Obrigado por fazer parte']) {
    assert.ok(!verso.includes(daFrente), `não deveria estar no verso: ${daFrente}`);
  }
  // Medido no que foi desenhado: cada palavra do verso dentro da moldura e
  // longe dos grafismos que continuam à vista.
  const ws = palavras(bytes, 2);
  assert.ok(ws.length > 200, 'deveria haver o texto do verso');
  for (const w of ws) {
    const c = { x0: w.xMin, x1: w.xMax, y0: ALTURA - w.yMax, y1: ALTURA - w.yMin };
    const desc = `"${w.t}" em x ${c.x0.toFixed(1)}–${c.x1.toFixed(1)}, y ${c.y0.toFixed(1)}–${c.y1.toFixed(1)}`;
    assert.ok(c.x0 >= INTERIOR.x0 && c.x1 <= INTERIOR.x1 && c.y0 >= INTERIOR.y0 && c.y1 <= INTERIOR.y1, `sobre a moldura: ${desc}`);
    const z = tocaZonaVerso(c, FOLGA_MINIMA - 0.5);
    assert.equal(z, null, `encosta no grafismo ${z && z.grafismo}: ${desc}`);
  }
  // Sem a marca aprovada, o marcador aparece nas duas páginas.
  const semMarca = await gerarCertificado({ ...BASE, nome: 'Ana' });
  assert.ok(juntar(pdftotext(semMarca, [], 2)).includes('marca oficial pendente'));
});

test('verso: reusa o fundo e a marca da frente, e quase não pesa no arquivo', async () => {
  const bytes = await gerarCertificado({ ...BASE, nome: 'Ana', marcaAprovada: true });
  const frente = await imagensDesenhadas(bytes, 0);
  const verso = await imagensDesenhadas(bytes, 1);
  const fundoFrente = frente.find((i) => i.filtro === '/DCTDecode');
  const fundosVerso = verso.filter((i) => i.filtro === '/DCTDecode');
  assert.equal(fundosVerso.length, 1, 'um fundo JPEG no verso');
  const [fundoVerso] = fundosVerso;
  assert.ok(fundoVerso.primeira, 'o fundo é a primeira coisa pintada no verso');
  for (const [v, esperado] of [[fundoVerso.x, 0], [fundoVerso.y, 0], [fundoVerso.w, LARGURA], [fundoVerso.h, ALTURA]]) {
    assert.ok(Math.abs(v - esperado) < 0.01, 'fundo do verso não cobre a página');
  }
  assert.equal(Buffer.compare(Buffer.from(fundoVerso.obj.contents), Buffer.from(fundoFrente.obj.contents)), 0);
  // A marca Caixa no mesmo lugar e tamanho nas duas páginas.
  const marcaF = frente.find((i) => i.filtro !== '/DCTDecode');
  const marcaV = verso.find((i) => i.filtro !== '/DCTDecode');
  assert.ok(marcaF && marcaV, 'marca Caixa nas duas páginas');
  for (const k of ['x', 'y', 'w', 'h']) assert.ok(Math.abs(marcaF[k] - marcaV[k]) < 0.01, `marca em outro lugar no verso (${k})`);
  // O JPEG e o PNG entram uma vez só no arquivo.
  const doc = await PDFDocument.load(bytes);
  let jpegs = 0;
  let imagens = 0;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    if (obj.dict.get(PDFName.of('Subtype')) !== PDFName.of('Image')) continue;
    imagens += 1;
    if (String(obj.dict.get(PDFName.of('Filter'))) === '/DCTDecode') jpegs += 1;
  }
  assert.equal(jpegs, 1, 'o fundo deveria entrar uma vez só');
  // Fundo, logo Caixa e, se o PNG tiver transparência, a máscara dele.
  assert.ok(imagens <= 3, `${imagens} imagens no arquivo`);
  // O verso (texto fixo, com glifos quase todos já usados na frente) custa
  // poucos KB além do fundo.
  const fundo = fs.statSync(_internos.ARQUIVO_FUNDO).size;
  assert.ok(bytes.length - fundo < 90 * 1024, `resto do PDF com ${bytes.length - fundo} bytes`);
});

test('verso: as coberturas apagam o título e a assinatura da arte, e só o conteúdo do verso fica no lugar (pdftoppm)', { skip: !temPdftoppm && 'sem pdftoppm' }, async () => {
  const dados = { ...BASE, nome: 'Ana', marcaAprovada: true };
  const bytes = await gerarCertificado(dados);
  const { verso } = _internos.planejar(dados);
  const pdf = path.join(dirTmp, 'verso.pdf');
  fs.writeFileSync(pdf, bytes);
  // Metade da resolução do fundo: basta para achar tinta e é quatro vezes
  // mais leve que os 3508 × 2480 do teste do fundo.
  const W = FUNDO_PX.largura / 2;
  const H = FUNDO_PX.altura / 2;
  const r = spawnSync('pdftoppm', ['-f', '2', '-l', '2', '-scale-to-x', String(W), '-scale-to-y', String(H), '-singlefile', pdf, path.join(dirTmp, 'verso')]);
  assert.equal(r.status, 0, String(r.stderr));
  const ppm = fs.readFileSync(path.join(dirTmp, 'verso.ppm'));
  const cab = ppm.subarray(0, 32).toString('latin1').match(/^P6\s+(\d+)\s+(\d+)\s+255\s/);
  assert.ok(cab && +cab[1] === W && +cab[2] === H, 'PPM inesperado');
  const px = ppm.subarray(cab[0].length);
  const kx = LARGURA / W;
  const ky = ALTURA / H;
  // O que o verso desenha de propósito: linhas de texto, marcadores, réguas e
  // fio, com 1,5 pt de sobra para o contorno suavizado.
  const SOBRA = 1.5;
  const conteudo = [
    ...verso.linhas.map(caixaLinha),
    ...verso.retangulos.map((q) => ({ x0: q.x, x1: q.x + q.largura, y0: q.y, y1: q.y + q.altura })),
  ];
  const noConteudo = (x, y) => conteudo.some((c) => x >= c.x0 - SOBRA && x <= c.x1 + SOBRA && y >= c.y0 - SOBRA && y <= c.y1 + SOBRA);
  // Marcadores, réguas e fio do plano saem de fato na página.
  for (const q of verso.retangulos) {
    let n = 0;
    for (let y = Math.floor((ALTURA - q.y - q.altura) / ky); y < Math.ceil((ALTURA - q.y) / ky); y += 1) {
      for (let x = Math.floor(q.x / kx); x < Math.ceil((q.x + q.largura) / kx); x += 1) {
        const i = (y * W + x) * 3;
        if (Math.min(px[i], px[i + 1], px[i + 2]) < LIMIAR_GRAFISMO) n += 1;
      }
    }
    assert.ok(n > 0, `${q.papel} do plano não saiu no verso (x ${q.x.toFixed(1)}, y ${q.y.toFixed(1)})`);
  }
  // Dentro de cada cobertura, e numa faixa de 6 pt em volta dela, toda tinta
  // tem de ser conteúdo do verso: tinta fora dele seria resto da arte.
  const FAIXA = 6;
  for (const c of verso.coberturas) {
    const fora = [];
    let tintaDoVerso = 0;
    const xa = Math.max(0, Math.floor((c.x0 - FAIXA) / kx));
    const xb = Math.min(W, Math.ceil((c.x1 + FAIXA) / kx));
    const ya = Math.max(0, Math.floor((ALTURA - c.y1 - FAIXA) / ky));
    const yb = Math.min(H, Math.ceil((ALTURA - c.y0 + FAIXA) / ky));
    for (let y = ya; y < yb; y += 1) {
      for (let x = xa; x < xb; x += 1) {
        const i = (y * W + x) * 3;
        if (Math.min(px[i], px[i + 1], px[i + 2]) >= LIMIAR_GRAFISMO) continue;
        const xp = (x + 0.5) * kx;
        const yp = ALTURA - (y + 0.5) * ky;
        if (noConteudo(xp, yp)) {
          // Só a tinta dentro da cobertura prova que o conteúdo está por cima
          // dela; a da faixa em volta existiria mesmo com o texto tapado.
          if (xp > c.x0 && xp < c.x1 && yp > c.y0 && yp < c.y1) tintaDoVerso += 1;
        } else if (fora.length < 5) fora.push(`(${xp.toFixed(1)}, ${yp.toFixed(1)}) pt`);
      }
    }
    assert.deepEqual(fora, [], `sobrou tinta da arte na cobertura de ${c.grafismo}`);
    // O conteúdo do verso passa pelas duas áreas (título da palestra sobre a
    // do título; temas sobre a da assinatura): a conta acima não é vazia.
    assert.ok(tintaDoVerso > 200, `sem conteúdo do verso na área de ${c.grafismo} (${tintaDoVerso} px)`);
  }
});

test('frente: o título e a assinatura da arte continuam à vista no PDF pronto (pdftoppm)', { skip: !temPdftoppm && 'sem pdftoppm' }, async () => {
  // As coberturas do verso são o único código capaz de apagar a arte: se um
  // dia forem desenhadas também na frente, este teste acusa.
  const bytes = await gerarCertificado({ ...BASE, nome: 'Ana', marcaAprovada: true });
  const pdf = path.join(dirTmp, 'frente.pdf');
  fs.writeFileSync(pdf, bytes);
  const W = FUNDO_PX.largura / 2;
  const H = FUNDO_PX.altura / 2;
  const r = spawnSync('pdftoppm', ['-f', '1', '-l', '1', '-scale-to-x', String(W), '-scale-to-y', String(H), '-singlefile', pdf, path.join(dirTmp, 'frente')]);
  assert.equal(r.status, 0, String(r.stderr));
  const ppm = fs.readFileSync(path.join(dirTmp, 'frente.ppm'));
  const cab = ppm.subarray(0, 32).toString('latin1').match(/^P6\s+(\d+)\s+(\d+)\s+255\s/);
  assert.ok(cab && +cab[1] === W && +cab[2] === H, 'PPM inesperado');
  const px = ppm.subarray(cab[0].length);
  for (const nome of ['título', 'assinatura']) {
    const z = zona(nome);
    let tinta = 0;
    for (let y = Math.floor(((ALTURA - z.y1) * H) / ALTURA); y < Math.ceil(((ALTURA - z.y0) * H) / ALTURA); y += 1) {
      for (let x = Math.floor((z.x0 * W) / LARGURA); x < Math.ceil((z.x1 * W) / LARGURA); x += 1) {
        const i = (y * W + x) * 3;
        if (Math.min(px[i], px[i + 1], px[i + 2]) < LIMIAR_GRAFISMO) tinta += 1;
      }
    }
    assert.ok(tinta > 2000, `a arte de ${nome} sumiu da frente (${tinta} px)`);
  }
});

test('fontes incorporadas em subconjunto e com todos os glifos íntegros', async () => {
  const bytes = await gerarCertificado({ ...BASE, nome: NOME_ESPECIAL });
  const fontes = await fontesIncorporadas(bytes);
  assert.equal(fontes.length, 3);
  for (const { nome, dados } of fontes) {
    assert.match(nome, /^[A-Z]{6}\+Inter-(Regular|SemiBold|Bold)$/);
    assert.ok(dados.length < 60 * 1024, `${nome} deveria ser subconjunto (${dados.length} bytes)`);
    // Regressão do loca do fontkit: sem a correção, glifos saíam vazios ou
    // corrompidos (letras sumiam do PDF, embora o texto extraído parecesse certo).
    const f = fontkit.create(dados);
    let vazios = 0;
    for (let i = 0; i < f.numGlyphs; i += 1) {
      const g = f.getGlyph(i);
      assert.doesNotThrow(() => g.path, `${nome}: glifo ${i} corrompido`);
      if (g.path.commands.length === 0) vazios += 1;
    }
    // Só o espaço (e no máximo o .notdef) podem não ter contorno.
    assert.ok(vazios <= 2, `${nome}: ${vazios} glifos vazios de ${f.numGlyphs}`);
    assert.ok(f.numGlyphs > 10);
  }
});

test('não imprime dados que não pertencem ao certificado', async () => {
  const bytes = await gerarCertificado({
    ...BASE,
    nome: 'Ana Lúcia',
    email: 'ana.lucia@exemplo.com',
    escola: 'Escola Secreta',
    nivel: 'Nível 4',
    cargaHoraria: '8 horas',
  });
  if (!temPdftotext) return;
  const texto = pdftotext(bytes, [], null); // frente e verso
  for (const proibido of ['@', 'exemplo.com', 'Escola Secreta', 'Nível', 'horas']) {
    assert.ok(!texto.includes(proibido), `não deveria conter ${proibido}`);
  }
});

test('marca Caixa: marcador pendente sem aprovação; arquivo oficial só com aprovação', async () => {
  // Qualquer PNG serve de "arquivo oficial" para exercitar o caminho: aqui o
  // logo Alun do site (448 × 52 px, outra proporção).
  const png = fs.readFileSync(path.join(__dirname, '..', '..', 'caixa', 'assets', 'marca', 'alun-business-preto.png'));
  const semAprovar = await gerarCertificado({ ...BASE, nome: 'Ana' }, { marcaCaixaPng: png });
  const aprovada = await gerarCertificado({ ...BASE, nome: 'Ana', marcaAprovada: true }, { marcaCaixaPng: png });
  // marcaAprovada precisa ser exatamente true (um "sim" vindo de formulário não vale).
  const quaseAprovada = await gerarCertificado({ ...BASE, nome: 'Ana', marcaAprovada: 'true' }, { marcaCaixaPng: png });
  assert.ok(aprovada.length < LIMITE_BYTES);
  // Sem aprovação só entra o fundo (os outros logos já vêm na arte); com
  // ela, também o logo Caixa.
  assert.equal((await imagensDesenhadas(semAprovar)).length, 1);
  assert.equal((await imagensDesenhadas(quaseAprovada)).length, 1);
  assert.equal((await imagensDesenhadas(aprovada)).length, 2);

  // O marcador ocupa o lugar e o tamanho do logo oficial: a altura e o
  // centro do logo da arte.
  const { MARCA, PROPORCAO_CAIXA } = _internos;
  const marcador = conferirPlano({ ...BASE, nome: 'Ana' }).marca;
  const oficial = conferirPlano({ ...BASE, nome: 'Ana', marcaAprovada: true }).marca;
  assert.equal(marcador.caixa, null);
  assert.equal(oficial.marcador, null);
  assert.ok(Math.abs(marcador.marcador.altura - MARCA.altura) < 0.01);
  assert.ok(Math.abs(marcador.marcador.largura - MARCA.altura * PROPORCAO_CAIXA) < 0.01);
  for (const k of ['x', 'y', 'largura', 'altura']) {
    assert.ok(Math.abs(marcador.marcador[k] - oficial.caixa[k]) < 0.01, `marcador e logo diferem em ${k}`);
  }
  // PNG de outra proporção: reduzido sem esticar, dentro do teto de largura,
  // e ainda centrado no lugar do logo da arte (conferirPlano confere).
  const outro = conferirPlano({ ...BASE, nome: 'Ana', marcaAprovada: true }, { marcaCaixaPng: png }).marca.caixa;
  assert.ok(Math.abs(outro.largura / outro.altura - 448 / 52) < 0.01);
  assert.ok(outro.largura <= MARCA.larguraMax + 0.01);

  if (!temPdftotext) return;
  assert.ok(pdftotext(semAprovar).includes('marca oficial pendente'));
  assert.ok(pdftotext(quaseAprovada).includes('marca oficial pendente'));
  assert.ok(!pdftotext(aprovada).includes('marca oficial pendente'));
});

test('marca Caixa: o PNG do deploy é o SVG oficial rasterizado, sem recolorir nem recortar', async () => {
  // O PNG (functions/assets/marca/caixa-oficial.png) foi gerado em 09/12/2026
  // a partir de caixa/assets/marca/caixa-logotipo.svg, o arquivo intacto da
  // Central da Marca. Esta trava pega troca por arquivo recolorido, cortado,
  // com margem a mais ou em resolução baixa demais para impressão.
  const UPNG = require('@pdf-lib/upng').default || require('@pdf-lib/upng');
  const { ARQUIVO_MARCA_CAIXA } = require('../src/config');
  const svg = fs.readFileSync(path.join(__dirname, '..', '..', 'caixa', 'assets', 'marca', 'caixa-logotipo.svg'), 'utf8');
  const [, vbW, vbH] = svg.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/).map(Number);
  const coresSvg = new Set([...svg.matchAll(/<path\b[^>]*\bfill="#([0-9A-Fa-f]{6})"/g)].map((m) => m[1].toUpperCase()));
  assert.ok(coresSvg.size >= 2, 'o SVG oficial deveria ter o azul e o laranja');

  const img = UPNG.decode(fs.readFileSync(ARQUIVO_MARCA_CAIXA));
  const { width: W, height: H } = img;
  const rgba = new Uint8Array(UPNG.toRGBA8(img)[0]);
  assert.ok(Math.abs(W / H - vbW / vbH) / (vbW / vbH) < 0.002, `proporção ${W}x${H} difere do viewBox ${vbW}x${vbH}`);
  // Até 40 pt de altura no certificado: 300 px dão ~540 dpi.
  assert.ok(H >= 300, `resolução baixa para impressão: ${H} px de altura`);

  const hex = (i) => [rgba[i], rgba[i + 1], rgba[i + 2]].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();
  const coresPng = new Set();
  let minX = W; let maxX = -1; let minY = H; let maxY = -1;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 4;
      const a = rgba[i + 3];
      if (a === 0) continue;
      if (a === 255) coresPng.add(hex(i));
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  assert.deepEqual([...coresPng].sort(), [...coresSvg].sort(), 'cores opacas do PNG = cores do SVG oficial');
  assert.deepEqual([minX, minY, maxX, maxY], [0, 0, W - 1, H - 1], 'o desenho ocupa a área toda: sem corte e sem margem extra');
  assert.equal(rgba[3], 0, 'fundo transparente');

  // Sem marcaCaixaPng nas opções, o certificado aprovado usa este arquivo.
  const bytes = await gerarCertificado({ ...BASE, nome: 'Ana', marcaAprovada: true });
  assert.ok(bytes.length < LIMITE_BYTES);
  const doc = await PDFDocument.load(bytes);
  const imagens = [];
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFRawStream && String(obj.dict.get(PDFName.of('Subtype'))) === '/Image'
      && String(obj.dict.get(PDFName.of('ColorSpace'))) === '/DeviceRGB') {
      imagens.push(`${obj.dict.get(PDFName.of('Width'))}x${obj.dict.get(PDFName.of('Height'))}`);
    }
  }
  assert.ok(imagens.includes(`${W}x${H}`), `logo da Caixa não incorporado: ${imagens.join(', ')}`);
  if (temPdftotext) assert.ok(!pdftotext(bytes).includes('marca oficial pendente'));

  // Desenhado só reduzido: a proporção na página é a do arquivo (nada de
  // esticar para a largura do logo redesenhado da arte, de razão 4,07), com
  // a altura e o centro do logo da arte, sob "Em parceria com a".
  const desenhos = await imagensDesenhadas(bytes);
  assert.equal(desenhos.length, 2, 'só o fundo e o logo Caixa');
  const logo = desenhos.find((i) => i.largura === W && i.altura === H);
  assert.ok(logo, 'logo da Caixa não desenhado');
  assert.ok(Math.abs((logo.w / logo.h) / (W / H) - 1) < 0.001, `logo desenhado com ${logo.w}x${logo.h} pt`);
  assert.ok(Math.abs(logo.h - LOGO_DA_ARTE.altura) < 0.1, `logo com ${logo.h} pt de altura`);
  assert.ok(Math.abs(logo.y - LOGO_DA_ARTE.base) < 0.1, `logo com a base em ${logo.y}`);
  assert.ok(Math.abs(logo.x + logo.w / 2 - LOGO_DA_ARTE.centroX) < 0.1, `logo centrado em ${logo.x + logo.w / 2}`);
});

test('entrada inválida falha cedo com TypeError', async () => {
  await assert.rejects(gerarCertificado({ ...BASE, nome: ' ' }), TypeError);
  await assert.rejects(gerarCertificado({ ...BASE, nome: 'Ana', titulo: '' }), TypeError);
  await assert.rejects(gerarCertificado({ ...BASE, nome: 'Ana', dataTexto: null }), TypeError);
  await assert.rejects(gerarCertificado({ ...BASE, nome: 'x'.repeat(LIMITE_NOME + 1) }), TypeError);
  await assert.rejects(gerarCertificado({ ...BASE, nome: 'Ana', titulo: 't'.repeat(LIMITE_TITULO + 1) }), TypeError);
  await assert.rejects(gerarCertificado({ ...BASE, nome: 'Ana', codigo: 'CX/../x' }), TypeError);
  // Código é opcional no PRD.
  const semCodigo = await gerarCertificado({ ...BASE, nome: 'Ana', codigo: '' });
  if (temPdftotext) assert.ok(!pdftotext(semCodigo).includes('CÓDIGO'));
  // O signatário vem impresso na arte e não é mais um dado: um valor antigo
  // salvo na sessão (de qualquer tamanho) não aparece nem derruba o PDF.
  const comSignatario = await gerarCertificado({ ...BASE, nome: 'Ana', signatario: `Fulano de Tal | ${'x'.repeat(500)}` });
  assert.deepEqual(_internos.planejar({ ...BASE, nome: 'Ana', signatario: 'Fulano de Tal' }).linhas.map((l) => l.papel),
    _internos.planejar({ ...BASE, nome: 'Ana' }).linhas.map((l) => l.papel));
  if (temPdftotext) assert.ok(!pdftotext(comSignatario).includes('Fulano'));
});

test('controles e marcas bidi no nome são removidos; glifos ausentes são informados', async () => {
  const bytes = await gerarCertificado({ ...BASE, nome: 'Ana‮\u0000 \n Lúcia​' });
  if (temPdftotext) assert.ok(juntar(pdftotext(bytes)).includes('participação de Ana Lúcia na palestra'));
  assert.deepEqual(glifosAusentes('Ana Lúcia Çãé'), []);
  assert.deepEqual(glifosAusentes('李 Ana'), ['李']);
  // Seletores de variação e larguras zero de junção também saem.
  const textoDoNome = (dados) => _internos.planejar({ ...BASE, ...dados }).linhas
    .filter((l) => l.papel === 'nome').map((l) => l.trechos.map((t) => t.t).join('')).join(' ');
  assert.equal(textoDoNome({ nome: 'A\uFE0Fna\u200D Souza\u{E0100}' }), 'Ana Souza');
  // Sem glifo na Inter (CJK, emoji): um □ por grafema, medido e desenhado
  // com a mesma largura, em qualquer campo. Antes o .notdef saía com 1 em
  // contra 0,656 medidos, e 16 caracteres CJK passavam da moldura.
  assert.equal(textoDoNome({ nome: '王芳 Ana 👍🏽 😀' }), '□□ Ana □ □');
  for (const nome of ['王'.repeat(16), '张伟王芳李娜刘洋陈杰杨静赵磊黄敏周涛', '王'.repeat(LIMITE_NOME), `Ana ${'🌻'.repeat(10)}`]) {
    conferirPlano({ ...BASE, nome, titulo: TITULO_180 });
  }
  const outros = _internos.planejar({ ...BASE, nome: 'Ana', titulo: 'Palestra 王 😀', dataTexto: '1º de dezembro 😀' });
  const corpo = outros.linhas.filter((l) => l.papel === 'corpo').map((l) => l.trechos.map((t) => t.t).join('')).join(' ');
  assert.ok(corpo.includes('Palestra □ □') && corpo.includes('1º de dezembro □'), corpo);
  if (temPdftotext) {
    const cjk = await gerarCertificado({ ...BASE, nome: '王'.repeat(16) });
    conferirLimites(cjk);
  }
});

test('nome do arquivo do anexo segue o PRD e não carrega PII', () => {
  assert.equal(nomeArquivoCertificado('CX-7K3M-Q9TP'), 'Certificado_CAIXA_CX-7K3M-Q9TP.pdf');
  assert.equal(nomeArquivoCertificado('cx-ab12/../x y'), 'Certificado_CAIXA_CX-AB12XY.pdf');
  assert.equal(nomeArquivoCertificado(''), 'Certificado_CAIXA_sem-codigo.pdf');
});

// ---------------------------------------------------------------------------
// E-mail
// ---------------------------------------------------------------------------

test('e-mail: texto do PRD RF-10 em texto simples e HTML', () => {
  const { subject, text, html } = montarEmail({ primeiroNome: 'Ana' });
  assert.equal(subject, ASSUNTO_PADRAO);
  assert.equal(subject, 'Um agradecimento especial pela sua participação!');
  assert.equal(text, [
    'Olá, Ana!',
    '',
    'Obrigado por participar da nossa reflexão sobre a evolução da educação corporativa na Caixa. '
      + 'A sua contribuição ajuda a transformar o diagnóstico em oportunidades concretas de '
      + 'desenvolvimento e geração de valor.',
    '',
    'Como forma de agradecimento, preparamos um certificado de participação personalizado, '
      + 'que segue anexo a este e-mail.',
    '',
    'Foi um prazer compartilhar esse momento com você.',
    '',
    'Um abraço,',
    'Guilherme',
    'Alun Business',
    '',
  ].join('\n'));
  assert.match(html, /^<!DOCTYPE html>/);
  assert.ok(html.includes('lang="pt-BR"'));
  assert.ok(html.includes('Olá, Ana!'));
  assert.ok(html.includes('segue anexo a este e-mail.'));
  assert.ok(html.includes('Um abraço,<br>Guilherme<br>Alun Business'));
  assert.ok(html.includes('max-width:560px'), 'coluna responsiva');
});

test('e-mail: sem rastreamento, sem links, sem recursos externos', () => {
  const { html } = montarEmail({ primeiroNome: 'Ana' });
  assert.doesNotMatch(html, /https?:\/\//i);
  assert.doesNotMatch(html, /<(img|a|link|script|iframe)\b/i);
  assert.doesNotMatch(html, /\bsrc=|url\(|@import/i);
});

test('e-mail: nome com <script> e aspas é escapado no HTML', () => {
  const nome = '<script>alert("x")</script>&\'';
  const { html, text } = montarEmail({ primeiroNome: nome });
  assert.doesNotMatch(html, /<script/i);
  assert.ok(html.includes('Olá, &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;!'));
  // No texto simples não há o que escapar: vai literal.
  assert.ok(text.startsWith(`Olá, ${nome}!`));
});

test('e-mail: assunto e assinatura configuráveis, sem quebra de cabeçalho', () => {
  const r = montarEmail({
    primeiroNome: 'Bia',
    assunto: 'Obrigado!\r\nBcc: alguem@exemplo.com',
    assinatura: 'Guilherme Pereira\n<Alun Business>',
  });
  assert.doesNotMatch(r.subject, /[\r\n]/);
  assert.equal(r.subject, 'Obrigado! Bcc: alguem@exemplo.com');
  assert.ok(r.text.endsWith('Um abraço,\nGuilherme Pereira\n<Alun Business>\n'));
  assert.ok(r.html.includes('Um abraço,<br>Guilherme Pereira<br>&lt;Alun Business&gt;'));
  // Fecho já escrito pelo admin não duplica.
  const r2 = montarEmail({ primeiroNome: 'Bia', assinatura: 'Um abraço,\nEquipe Alun' });
  assert.equal((r2.text.match(/Um abraço/g) || []).length, 1);
  // Sem nome: saudação neutra.
  assert.ok(montarEmail({ primeiroNome: '  ' }).text.startsWith('Olá!\n'));
});

test('primeiroNome: primeira palavra, caixa ajustada só quando toda igual', () => {
  assert.equal(primeiroNome('  maria   da silva '), 'Maria');
  assert.equal(primeiroNome('MARIA-CLARA SOUZA'), 'Maria-Clara');
  assert.equal(primeiroNome('McArthur Lima'), 'McArthur');
  assert.equal(primeiroNome('ÉRICA'), 'Érica');
  assert.equal(primeiroNome(''), '');
});
