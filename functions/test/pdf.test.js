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
  gerarCertificado, nomeArquivoCertificado, glifosAusentes, LIMITE_NOME, LIMITE_TITULO, LIMITE_DATA,
  LIMITE_SIGNATARIO, _internos,
} = require('../src/pdf/certificado');
const { montarEmail, primeiroNome, ASSUNTO_PADRAO } = require('../src/pdf/email');

const LARGURA = 841.89;
const ALTURA = 595.28;
const LIMITE_BYTES = 400 * 1024;
const { INTERIOR, ZONAS } = _internos;
// Folga mínima entre texto e grafismo, fixada aqui e não lida do módulo: a
// conferência não pode depender do valor que ela confere (com FOLGA_ZONA
// zerada no módulo, os testes passavam com o texto colado nos X).
const FOLGA_MINIMA = 5;
// O nome largo não chega perto da moldura (com 640 pt sobram ~78 pt).
const MARGEM_NOME = 60;
// Corpo do título "Certificado de participação" e mínimo do nome (DESIGN §8):
// o nome não fica menor que o título em nomes comuns, nem abaixo do mínimo
// no pior caso permitido.
const T_TITULO = 26;
const NOME_MIN_DESIGN = 22;
// Critério de grafismo da medição das zonas: algum canal abaixo de 248
// (o papel é 254). Ver ZONAS em src/pdf/certificado.js.
const LIMIAR_GRAFISMO = 248;
// As zonas medidas à mão em 09/12/2026 neste fundo (SHA256_FUNDO), em pontos
// com a origem embaixo. Repetidas aqui para que, mesmo sem o poppler, ninguém
// encolha ZONAS no módulo sem o teste perceber; com o poppler, o teste do
// fundo renderizado confere que elas cobrem todo o grafismo.
const ZONAS_MEDIDAS = [
  { canto: 'superior esquerdo', x0: 22, y0: 445, x1: 143, y1: 573 },
  { canto: 'superior direito', x0: 664, y0: 335, x1: 820, y1: 564 },
  { canto: 'inferior esquerdo', x0: 22, y0: 22, x1: 157, y1: 188 },
  { canto: 'inferior direito', x0: 708, y0: 22, x1: 820, y1: 139 },
];
// Fundo do certificado (assets/certificado/fundo.jpg) cujas zonas de grafismo
// estão medidas em ZONAS. Se o arquivo mudar, este teste falha de propósito:
// meça as zonas de novo (README da área, Deploy, passo 4), atualize ZONAS em
// src/pdf/certificado.js e ZONAS_MEDIDAS aqui, e só então este hash.
const SHA256_FUNDO = '10a2d2f2e5849dc307f77e9d74cde12e0078fbcde6f7dcf74fd3bc20a2e1211b';
const FUNDO_PX = { largura: 1491, altura: 1055 };
// Respiro mínimo entre o bloco central e o cabeçalho ou o rodapé.
const RESPIRO_MINIMO = 30;
// Embaixo o respiro é menor desde o agradecimento (o signatário fecha o
// texto como numa carta): 24 pt, travado aqui com tolerância de centésimos,
// porque o código mede a base do bloco pela descendente, como caixaDaLinha.
const RESPIRO_MINIMO_RODAPE = 24 - 0.01;
// Corpo de referência do nome curto (DESIGN §8).
const NOME_REFERENCIA = 40;

const BASE = {
  titulo: 'Qual é o próximo nível da educação corporativa da Caixa?',
  dataTexto: '1º de dezembro de 2026',
  codigo: 'CX-7K3M-Q9TP',
  signatario: 'Guilherme Pereira | Alun Business',
  marcaAprovada: false,
};
const NOME_LONGO = 'Maria da Conceição Albuquerque de Sá Figueiredo Nogueira Bittencourt Cavalcanti';
// Nome comum de duas linhas cuja única divisão no maior corpo terminava em
// partícula ("... Albuquerque de / Sá ...").
const NOME_DUAS = 'Maria da Conceição Albuquerque de Sá Figueiredo Nogueira Bittencourt';
// Nome realista de 90 caracteres, para a hierarquia (nome não menor que o título).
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
function pdftotext(bytes, args = []) {
  const arq = path.join(dirTmp, `c${(seq += 1)}.pdf`);
  fs.writeFileSync(arq, bytes);
  const r = spawnSync('pdftotext', [...args, arq, '-'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

const juntar = (s) => s.replace(/\s+/g, ' ').trim();

/** Palavras com caixa delimitadora (pdftotext -bbox, origem no topo). */
function palavras(bytes) {
  const html = pdftotext(bytes, ['-bbox']);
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
 * nenhuma chega a menos de FOLGA_MINIMA de um grafismo de canto. É a prova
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
    assert.equal(z, null, `encosta no grafismo do canto ${z && z.canto}: ${desc}`);
  }
  return ws;
}

const CENTRAL = new Set(['titulo', 'abertura', 'nome', 'corpo', 'agradecimento']);
const RODAPE = new Set(['signatario', 'codigo']);

/**
 * Confere o layout planejado (o mesmo que gerarCertificado desenha): textos,
 * logos, separador, marcador e filete a pelo menos FOLGA_MINIMA das zonas e
 * dentro da moldura; o conjunto do cabeçalho centrado; o bloco central entre
 * cabeçalho e rodapé, com respiro, sem cair no último recurso; e só o nome
 * mais largo que a coluna livre (e, nesse caso, inteiro na faixa livre, o que
 * a verificação das zonas já garante, e longe da moldura).
 */
function conferirPlano(dados, opcoes) {
  const plano = _internos.planejar(dados, opcoes);
  const cab = plano.cabecalho;
  const caixas = plano.linhas.map((l) => ({ ...(_internos.caixaDaLinha(l)), papel: l.papel, l }));
  const ret = (b, papel) => ({ x0: b.x, x1: b.x + b.largura, y0: b.y, y1: b.y + b.altura, papel });
  const { FILETE } = _internos;
  const filete = {
    x0: plano.filete.x, x1: plano.filete.x + FILETE.azul + FILETE.laranja,
    y0: plano.filete.y, y1: plano.filete.y + FILETE.espessura, papel: 'filete',
  };
  const marca = cab.caixa || cab.marcador;
  const tudo = [...caixas, ret(marca, 'marca'), ret(cab.separador, 'separador'), ret(cab.alun, 'alun'), filete];
  for (const c of tudo) {
    const desc = `${c.papel} em x ${c.x0.toFixed(1)}–${c.x1.toFixed(1)}, y ${c.y0.toFixed(1)}–${c.y1.toFixed(1)}`;
    assert.ok(c.x0 >= INTERIOR.x0 && c.x1 <= INTERIOR.x1 && c.y0 >= INTERIOR.y0 && c.y1 <= INTERIOR.y1,
      `fora da moldura: ${desc}`);
    const z = zonaTocada(c, FOLGA_MINIMA);
    assert.equal(z, null, `a menos de ${FOLGA_MINIMA} pt do grafismo do canto ${z && z.canto}: ${desc}`);
  }
  assert.equal(plano.transbordou, false, 'o bloco central só coube no último recurso');
  // Conjunto "Caixa | Alun" centrado na página, com ou sem aprovação.
  assert.ok(Math.abs((marca.x + cab.alun.x + cab.alun.largura) / 2 - LARGURA / 2) < 0.01, 'cabeçalho fora do centro');
  // O separador tem a altura do lugar do Caixa (logo ou marcador): o topo
  // dele é o topo do cabeçalho, ~45 pt abaixo do topo da página.
  assert.ok(Math.abs(ALTURA - (cab.separador.y + cab.separador.altura) - 45) < 0.5, 'topo do cabeçalho fora de ~45 pt');
  assert.ok(marca.y >= cab.separador.y - 0.01 && marca.y + marca.altura <= cab.separador.y + cab.separador.altura + 0.01);

  const central = caixas.filter((c) => CENTRAL.has(c.papel));
  const rodape = caixas.filter((c) => RODAPE.has(c.papel));
  const topoCentral = filete.y1;
  const baseCentral = Math.min(...central.map((c) => c.y0));
  const baseCab = Math.min(cab.separador.y, marca.y, cab.alun.y);
  assert.ok(baseCab - topoCentral >= RESPIRO_MINIMO, `bloco central colado no cabeçalho (${(baseCab - topoCentral).toFixed(1)} pt)`);
  if (rodape.length) {
    const topoRodape = Math.max(...rodape.map((c) => c.y1));
    assert.ok(baseCentral - topoRodape >= RESPIRO_MINIMO_RODAPE, `bloco central colado no rodapé (${(baseCentral - topoRodape).toFixed(1)} pt)`);
  }
  // O agradecimento sai inteiro (nada cortado nem omitido fora do último
  // recurso), com só a despedida em SemiBold, na mesma fonte e cor do título.
  const titulo = plano.linhas.find((l) => l.papel === 'titulo');
  const agr = plano.linhas.filter((l) => l.papel === 'agradecimento');
  assert.equal(agr.map((l) => l.trechos.map((t) => t.t).join('')).join(' '), AGRADECIMENTO, 'agradecimento incompleto');
  const regular = plano.linhas.find((l) => l.papel === 'abertura').trechos[0].f;
  const trechosAgr = agr.flatMap((l) => l.trechos);
  assert.ok(trechosAgr.every((tr) => tr.f === regular || tr.f === titulo.trechos[0].f), 'agradecimento com fonte inesperada');
  const destaque = trechosAgr.filter((tr) => tr.f === titulo.trechos[0].f);
  assert.equal(destaque.map((tr) => tr.t.trim()).join(' '), AGRADECIMENTO_DESPEDIDA, 'só a despedida em SemiBold');
  for (const tr of destaque) assert.deepEqual(tr.cor, titulo.trechos[0].cor);
  // O título fica ao menos 2 pt abaixo do nome.
  assert.ok(plano.nome.tamanho - titulo.tamanho >= 2, `título em ${titulo.tamanho} pt e nome em ${plano.nome.tamanho}`);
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
    // Tudo centrado na página.
    assert.ok(Math.abs((c.x0 + c.x1) / 2 - LARGURA / 2) < 0.01 || c.papel === 'codigo' || c.papel === 'marcador',
      `${c.papel} não está centrado`);
    if (c.papel !== 'nome') {
      assert.ok(c.x1 - c.x0 <= _internos.LARGURA_COLUNA + 0.01, `${c.papel} mais largo que a coluna livre`);
    } else {
      assert.ok(c.x0 - INTERIOR.x0 >= MARGEM_NOME && INTERIOR.x1 - c.x1 >= MARGEM_NOME,
        `nome a menos de ${MARGEM_NOME} pt da moldura (x ${c.x0.toFixed(1)}–${c.x1.toFixed(1)})`);
    }
  }
  return plano;
}

/**
 * Imagens desenhadas na página, na ordem, com a posição e o tamanho de cada
 * uma (matriz do `cm` acumulada até o `Do`). O pdf-lib só usa translação e
 * escala aqui, então a imagem ocupa (e, f) a (e + a, f + d).
 */
async function imagensDesenhadas(bytes) {
  const doc = await PDFDocument.load(bytes);
  const pagina = doc.getPage(0).node;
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
  assert.equal(doc.getPageCount(), 1);
  const { width, height } = doc.getPage(0).getSize();
  assert.ok(Math.abs(width - LARGURA) < 0.01 && Math.abs(height - ALTURA) < 0.01);
  assert.equal(doc.getTitle(), 'Certificado de participação');
  assert.equal(doc.getAuthor(), 'Alun Business');
  assert.equal(doc.getSubject(), BASE.titulo);
  conferirPlano(dados);

  if (!temPdftotext) return;
  const texto = juntar(pdftotext(bytes));
  for (const trecho of [
    'Certificado de participação',
    'A Alun Business agradece a participação de Ana Lúcia na palestra',
    `${BASE.titulo}, realizada em ${BASE.dataTexto}, em conjunto com a Caixa, contribuindo para a reflexão`
      + ' sobre o futuro da educação corporativa e dos ecossistemas de aprendizagem.',
    `ecossistemas de aprendizagem. ${AGRADECIMENTO}`,
    'CX-7K3M-Q9TP',
    'Guilherme Pereira',
    'marca oficial pendente',
  ]) {
    assert.ok(texto.includes(trecho), `faltou: ${trecho}\n---\n${texto}`);
  }
  // O Alun está no cabeçalho; o rodapé não repete "REALIZAÇÃO" com o logo.
  assert.ok(!texto.includes('REALIZAÇÃO'), 'o rodapé não traz mais "REALIZAÇÃO"');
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
  // inclusive com o título mais longo (que empurra o nome para a coluna).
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

  // Hierarquia: o título fica sempre ao menos 2 pt abaixo do nome. Com o
  // título real da sessão (56 caracteres), nome comum de até ~90 caracteres
  // fica em 26 pt ou mais (o título, em 24 a 26). Com o título de sessão
  // mais longo e o signatário com cargo, o agradecimento não deixa altura
  // para isso: o nome fica no mínimo do DESIGN §8, e o título desce junto.
  const tamanhoTitulo = (plano) => plano.linhas.find((l) => l.papel === 'titulo').tamanho;
  for (const nome of [NOME_DUAS, NOME_LONGO, NOME_90]) {
    for (const titulo of [BASE.titulo, TITULO_180]) {
      const plano = conferirPlano({ ...BASE, nome, titulo });
      const desc = `nome de ${[...nome].length} com título de ${[...titulo].length} em ${plano.nome.tamanho} pt`;
      assert.ok(plano.nome.tamanho - tamanhoTitulo(plano) >= 2, `${desc}, título em ${tamanhoTitulo(plano)} pt`);
      assert.ok(plano.nome.tamanho >= (titulo === BASE.titulo ? T_TITULO : NOME_MIN_DESIGN), desc);
    }
  }
  const pior = conferirPlano({ ...BASE, nome: NOME_150, titulo: TITULO_180, marcaAprovada: true });
  assert.ok(pior.nome.tamanho >= NOME_MIN_DESIGN, `pior caso com o nome em ${pior.nome.tamanho} pt`);
  assert.ok(pior.nome.tamanho - tamanhoTitulo(pior) >= 2, 'pior caso com o título disputando com o nome');
  // Valores medidos em 09/12/2026 (nome em várias versões, ver comporCorpo):
  // com o título de 180 e signatário com cargo, o nome de duas linhas não
  // cai para a coluna sem antes tentar a medida larga num corpo menor; com
  // signatário de uma linha (o DESLOCAMENTO_MAX de 48 é por este caso), o
  // nome de 90 caracteres fica em duas linhas e 27 pt.
  for (const [nome, signatario, minimo, linhas] of [
    [NOME_DUAS, BASE.signatario, 30, 2],
    [NOME_LONGO, BASE.signatario, 25, 2],
    [NOME_LONGO, 'Carlos Eduardo Menezes', 28, 2],
    [NOME_90, 'Carlos Eduardo Menezes', 27, 2],
  ]) {
    const plano = conferirPlano({ ...BASE, nome, titulo: TITULO_180, signatario });
    const desc = `nome de ${[...nome].length}, título de 180, signatário "${signatario}"`;
    assert.ok(plano.nome.tamanho >= minimo, `${desc}: ${plano.nome.tamanho} pt`);
    assert.equal(plano.nome.linhas.length, linhas, desc);
    assert.equal(plano.nome.foraDoPadrao, false, desc);
  }
  // Uma linha de 30 pt para cima vem antes de duas linhas maiores (DESIGN
  // §8): este nome cabe numa linha em 31 pt e em duas em 34.
  const umaLinha = conferirPlano({ ...BASE, nome: 'Maria Aparecida da Conceição Albuquerque' });
  assert.deepEqual([umaLinha.nome.linhas.length, umaLinha.nome.tamanho >= 30], [1, true]);
  // Nome curto e título real: tudo no tamanho de referência.
  const comum = conferirPlano({ ...BASE, nome: 'Maria Aparecida dos Santos' });
  assert.deepEqual([comum.nome.tamanho, tamanhoTitulo(comum)], [NOME_REFERENCIA, T_TITULO]);
  // Passada confortável: com o título real, nomes de uma e de duas linhas
  // mantêm o texto da palestra em 12 pt e o agradecimento em 10,5.
  for (const nome of ['Maria Aparecida dos Santos', NOME_DUAS, NOME_LONGO]) {
    const plano = conferirPlano({ ...BASE, nome });
    assert.ok(plano.tCorpo >= 12 && plano.tAgradecimento >= 10.5,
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
    signatario: null,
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
  assert.ok(!texto.includes('Guilherme Pereira'), 'sem signatário, não aparece assinatura');
  conferirLimites(bytes);
});

test('pior caso permitido (nome de 150, título de 180, signatário em duas linhas) cabe sem cortar', async () => {
  const dados = { ...BASE, nome: NOME_150, titulo: TITULO_180, marcaAprovada: true };
  assert.equal([...NOME_150].length, LIMITE_NOME);
  assert.equal([...TITULO_180].length, LIMITE_TITULO);
  // Com a marca aprovada entra também o logo Caixa. (O maior PDF possível,
  // com o máximo de glifos distintos, tem teste próprio logo abaixo.)
  const bytes = await gerarCertificado(dados);
  assert.ok(bytes.length < LIMITE_BYTES, `PDF com ${bytes.length} bytes`);
  const plano = conferirPlano(dados);
  assert.equal(plano.linhas.filter((l) => l.papel === 'signatario').length, 2, 'signatário e cargo');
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
  assert.ok(extraido.includes('Guilherme Pereira Alun Business'), 'signatário e cargo presentes');
  conferirLimites(bytes);
  assert.equal(juntar(pdftotext(b2)).replace(/ /g, '').includes('A'.repeat(70)), true);
  conferirLimites(b2);
});

test('tamanho: o pior caso de glifos distintos fica abaixo de 400 KB, com folga para um fundo maior', async () => {
  // O subconjunto de fonte cresce com o número de glifos DISTINTOS, e não com
  // o comprimento do texto. O pior caso de tamanho é cada campo no limite com
  // os glifos mais complexos da Inter, todos diferentes (o nome é Unicode
  // livre; título, data e signatário vêm do admin). O pior caso em latim do
  // teste anterior repete letras e sai ~30 KB menor.
  const { medidores } = _internos.carregarRecursos();
  const pesados = (fk) => {
    const lista = [];
    for (const cp of fk.characterSet) {
      const ch = String.fromCodePoint(cp);
      // Fora: o que limparTexto/tipografia trocam ou removem (controles,
      // espaços e pontuação geral U+2000–206F, aspas retas, "|" que separa o
      // cargo do signatário, marcas combinantes, uso privado).
      if (cp < 0x21 || cp > 0xffff || (cp >= 0x7f && cp <= 0xa0) || (cp >= 0x2000 && cp <= 0x206f)) continue;
      if ('\'"|'.includes(ch) || ch.normalize('NFC') !== ch || /[\s\p{M}\p{C}]/u.test(ch)) continue;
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
    titulo: campo(semi.slice(0, 170), LIMITE_TITULO),
    dataTexto: campo(reg.slice(0, 55), LIMITE_DATA),
    signatario: `${campo(semi.slice(170), LIMITE_SIGNATARIO - 1)}\n${campo(reg.slice(55), LIMITE_SIGNATARIO - 1)}`,
    marcaAprovada: true,
  };
  assert.deepEqual(glifosAusentes(dados.nome + dados.titulo + dados.dataTexto), []);
  const bytes = await gerarCertificado(dados);
  assert.ok(bytes.length < LIMITE_BYTES, `PDF com ${bytes.length} bytes`);

  // Orçamento do fundo: o resto do PDF (fontes, logos, texto) no pior caso
  // fica em ~94 KB, então um fundo de até 250 KB ainda deixa ~55 KB de folga
  // até 400 KB. Um fundo novo maior que isso precisa de resolução ou
  // qualidade menor (receita e conta no README da área, Deploy, passo 4).
  const ORCAMENTO_FUNDO = 250 * 1024;
  const fundo = fs.statSync(_internos.ARQUIVO_FUNDO).size;
  assert.ok(fundo <= ORCAMENTO_FUNDO, `fundo.jpg com ${fundo} bytes, acima do orçamento`);
  const resto = bytes.length - fundo;
  assert.ok(resto + ORCAMENTO_FUNDO < LIMITE_BYTES, `resto do PDF com ${resto} bytes: um fundo no orçamento passaria de 400 KB`);
});

test('nenhum texto, logo ou filete invade os grafismos dos cantos, em qualquer combinação', () => {
  // Inclui entradas absurdas (só W, a letra mais larga, em todos os campos
  // no limite): mesmo fora do previsto, o layout encolhe e não invade.
  const sigLongo = `${'W'.repeat(LIMITE_SIGNATARIO - 1)}\n${'W'.repeat(LIMITE_SIGNATARIO - 1)}`;
  const casos = [
    { nome: 'Ana' },
    { nome: 'Maria Aparecida dos Santos', signatario: 'Carlos Eduardo Menezes' },
    { nome: NOME_LONGO },
    { nome: NOME_150, titulo: TITULO_180 },
    { nome: NOME_150, titulo: TITULO_180, signatario: null, codigo: '' },
    { nome: 'João Pedro Lima', signatario: null },
    { nome: 'João Pedro Lima', codigo: '' },
    { nome: 'W'.repeat(LIMITE_NOME), titulo: 'W'.repeat(LIMITE_TITULO) },
    {
      nome: 'WWWWWWWWW '.repeat(15).trim(),
      titulo: 'WWWWWWWWW '.repeat(18).trim(),
      dataTexto: 'W'.repeat(LIMITE_DATA),
      signatario: sigLongo,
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

  // Símbolos largos em todos os campos do admin, no limite (o participante só
  // controla o nome): fora da grade normal, mas ainda cabem, encolhendo mais.
  for (const ch of ['⟷', '‱']) {
    conferirPlano({
      ...BASE,
      nome: `A${ch.repeat(LIMITE_NOME - 1)}`,
      titulo: ch.repeat(LIMITE_TITULO),
      dataTexto: ch.repeat(LIMITE_DATA),
      signatario: null,
      marcaAprovada: true,
    });
  }
  // Glifo de uso privado com 2,66 em de largura em todos os campos: não há
  // como caber. O último recurso desenha assim mesmo, com o bloco logo
  // abaixo do cabeçalho (nunca sobre ele), e marca o plano como transbordado.
  const pua = '\uE1D4';
  const transbordado = _internos.planejar({
    ...BASE,
    nome: `A${pua.repeat(LIMITE_NOME - 1)}`,
    titulo: pua.repeat(LIMITE_TITULO),
    dataTexto: pua.repeat(LIMITE_DATA),
    signatario: `${pua.repeat(LIMITE_SIGNATARIO - 1)}\n${pua.repeat(LIMITE_SIGNATARIO - 1)}`,
    marcaAprovada: true,
  });
  assert.equal(transbordado.transbordou, true);
  const topoBloco = transbordado.filete.y + _internos.FILETE.espessura;
  assert.ok(transbordado.cabecalho.base - topoBloco >= RESPIRO_MINIMO, 'o último recurso não sobe no cabeçalho');
  // Nem desce para fora da moldura: se o agradecimento não cabe, ele sai
  // inteiro (nunca pela metade, nunca abaixo da página).
  for (const l of transbordado.linhas) {
    assert.ok(_internos.caixaDaLinha(l).y0 >= INTERIOR.y0, `${l.papel} abaixo da moldura no último recurso`);
  }
  const agrUltimo = transbordado.linhas.filter((l) => l.papel === 'agradecimento');
  assert.equal(transbordado.agradecimentoOmitido, agrUltimo.length === 0);
  if (agrUltimo.length) assert.equal(agrUltimo.map((l) => l.trechos.map((t) => t.t).join('')).join(' '), AGRADECIMENTO);

  // A folga do módulo não é menor que a combinada, e as zonas são as medidas
  // neste fundo (o hash dele é conferido no teste do fundo).
  assert.ok(_internos.FOLGA_ZONA >= FOLGA_MINIMA, `FOLGA_ZONA ${_internos.FOLGA_ZONA} < ${FOLGA_MINIMA}`);
  assert.deepEqual(ZONAS.map((z) => ({ ...z })), ZONAS_MEDIDAS);
  // As zonas deixam uma coluna livre de cima a baixo, e a medida das linhas
  // centradas cabe nela com a folga dos dois lados.
  const { COLUNA, LARGURA_COLUNA } = _internos;
  for (const z of ZONAS) {
    assert.ok(z.x1 + FOLGA_MINIMA <= COLUNA.x0 || z.x0 - FOLGA_MINIMA >= COLUNA.x1, `zona ${z.canto} dentro da coluna`);
  }
  assert.ok(LARGURA / 2 - LARGURA_COLUNA / 2 >= COLUNA.x0 - 0.01 && LARGURA / 2 + LARGURA_COLUNA / 2 <= COLUNA.x1 + 0.01);
});

test('fundo: JPEG A4 paisagem, travado pelo hash, incorporado como veio e cobrindo a página', async () => {
  const arquivo = path.join(__dirname, '..', 'assets', 'certificado', 'fundo.jpg');
  assert.equal(_internos.ARQUIVO_FUNDO, arquivo);
  const jpg = fs.readFileSync(arquivo);
  const { largura, altura, componentes } = dimensoesJpeg(jpg);
  assert.deepEqual({ largura, altura }, FUNDO_PX);
  assert.ok(Math.abs((largura / altura) / (LARGURA / ALTURA) - 1) < 0.005, `proporção ${largura}x${altura} não é A4 paisagem`);
  // INTERIOR é o que fica dentro da faixa de 40 px da moldura (a mesma que a
  // medição das zonas e o teste do fundo renderizado deixam de fora).
  const faixa = { x: (40 * LARGURA) / largura, y: (40 * ALTURA) / altura };
  for (const [v, esperado] of [[INTERIOR.x0, faixa.x], [INTERIOR.x1, LARGURA - faixa.x], [INTERIOR.y0, faixa.y], [INTERIOR.y1, ALTURA - faixa.y]]) {
    assert.ok(Math.abs(v - esperado) < 0.1, `INTERIOR ${JSON.stringify(INTERIOR)} fora da faixa de 40 px`);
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
  // LIMIAR_GRAFISMO (o papel do fundo é 254), o que inclui a franja clara do
  // degradê dos X. Cada pixel vira um retângulo em pontos.
  const kx = LARGURA / W;
  const ky = ALTURA / H;
  const tinta = new Map(ZONAS.map((z) => [z.canto, 0]));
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
      if (z) tinta.set(z.canto, tinta.get(z.canto) + 1);
      else if (fora.length < 5) fora.push(`(${x}, ${y}) px = (${x0.toFixed(1)}, ${y0.toFixed(1)}) pt`);
    }
  }
  assert.deepEqual(fora, [], 'grafismo fora das zonas medidas: meça as zonas de novo (README)');
  // E cada zona corresponde a um grafismo de verdade (o fundo não mudou de lado).
  for (const [canto, n] of tinta) assert.ok(n > 1000, `zona ${canto} sem grafismo (${n} px)`);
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
  const texto = pdftotext(bytes);
  for (const proibido of ['@', 'exemplo.com', 'Escola Secreta', 'Nível', 'horas']) {
    assert.ok(!texto.includes(proibido), `não deveria conter ${proibido}`);
  }
});

test('marca Caixa: marcador pendente sem aprovação; arquivo oficial só com aprovação', async () => {
  // Qualquer PNG serve de "arquivo oficial" para exercitar o caminho.
  const png = fs.readFileSync(path.join(__dirname, '..', 'assets', 'marca', 'alun-business-preto.png'));
  const semAprovar = await gerarCertificado({ ...BASE, nome: 'Ana' }, { marcaCaixaPng: png });
  const aprovada = await gerarCertificado({ ...BASE, nome: 'Ana', marcaAprovada: true }, { marcaCaixaPng: png });
  // marcaAprovada precisa ser exatamente true (um "sim" vindo de formulário não vale).
  const quaseAprovada = await gerarCertificado({ ...BASE, nome: 'Ana', marcaAprovada: 'true' }, { marcaCaixaPng: png });
  assert.ok(aprovada.length < LIMITE_BYTES);
  // Sem aprovação só entram o fundo e o Alun; com ela, também o logo.
  assert.equal((await imagensDesenhadas(semAprovar)).length, 2);
  assert.equal((await imagensDesenhadas(quaseAprovada)).length, 2);
  assert.equal((await imagensDesenhadas(aprovada)).length, 3);

  // O marcador ocupa o lugar e o tamanho do logo oficial, e o conjunto
  // "Caixa | Alun" fica centrado igual com e sem aprovação.
  const { CAB, PROPORCAO_CAIXA } = _internos;
  const marcador = conferirPlano({ ...BASE, nome: 'Ana' }).cabecalho;
  const oficial = conferirPlano({ ...BASE, nome: 'Ana', marcaAprovada: true }).cabecalho;
  assert.equal(marcador.caixa, null);
  assert.equal(oficial.marcador, null);
  assert.ok(Math.abs(marcador.marcador.altura - CAB.alturaCaixa) < 0.01);
  assert.ok(Math.abs(marcador.marcador.largura - CAB.alturaCaixa * PROPORCAO_CAIXA) < 0.01);
  for (const k of ['x', 'y', 'largura', 'altura']) {
    assert.ok(Math.abs(marcador.marcador[k] - oficial.caixa[k]) < 0.01, `marcador e logo diferem em ${k}`);
  }
  // PNG de outra proporção: reduzido sem esticar, dentro do teto de largura.
  const outro = conferirPlano({ ...BASE, nome: 'Ana', marcaAprovada: true }, { marcaCaixaPng: png }).cabecalho.caixa;
  assert.ok(Math.abs(outro.largura / outro.altura - 448 / 52) < 0.01);
  assert.ok(outro.largura <= CAB.larguraMaxCaixa + 0.01);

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
  // esticar para ocupar a largura do logo distorcido da primeira versão da
  // arte), com a altura do cabeçalho. O Alun também mantém a do arquivo.
  const desenhos = await imagensDesenhadas(bytes);
  const logo = desenhos.find((i) => i.largura === W && i.altura === H);
  assert.ok(logo, 'logo da Caixa não desenhado');
  assert.ok(Math.abs((logo.w / logo.h) / (W / H) - 1) < 0.001, `logo desenhado com ${logo.w}x${logo.h} pt`);
  assert.ok(Math.abs(logo.h - _internos.CAB.alturaCaixa) < 0.01);
  const alun = desenhos.find((i) => i.largura === 448 && i.altura === 52);
  assert.ok(alun, 'logo Alun não desenhado');
  assert.ok(Math.abs((alun.w / alun.h) / (448 / 52) - 1) < 0.001, `Alun desenhado com ${alun.w}x${alun.h} pt`);
  // Alun alinhado ao centro vertical do Caixa.
  assert.ok(Math.abs((alun.y + alun.h / 2) - (logo.y + logo.h / 2)) < 0.01);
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
});

test('controles e marcas bidi no nome são removidos; glifos ausentes são informados', async () => {
  const bytes = await gerarCertificado({ ...BASE, nome: 'Ana‮\u0000 \n Lúcia​' });
  if (temPdftotext) assert.ok(juntar(pdftotext(bytes)).includes('participação de Ana Lúcia na palestra'));
  assert.deepEqual(glifosAusentes('Ana Lúcia Çãé'), []);
  assert.deepEqual(glifosAusentes('李 Ana'), ['李']);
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
