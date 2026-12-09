'use strict';

// Testes do certificado e do e-mail (DESIGN §8 e §10; PRD RF-09, RF-10, A20).
// Rodar: cd functions && node --test test/pdf.test.js
// As verificações de texto e posição usam o pdftotext (poppler). Sem ele
// instalado, esses casos são pulados e o resto roda normalmente.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const fontkit = require('@pdf-lib/fontkit');
const { PDFDocument, PDFDict, PDFName, PDFRawStream, decodePDFRawStream } = require('pdf-lib');

const {
  gerarCertificado, nomeArquivoCertificado, glifosAusentes, LIMITE_NOME, LIMITE_TITULO, _internos,
} = require('../src/pdf/certificado');
const { montarEmail, primeiroNome, ASSUNTO_PADRAO } = require('../src/pdf/email');

const LARGURA = 841.89;
const ALTURA = 595.28;
const MARGEM = 72;
const LIMITE_BYTES = 400 * 1024;
// Em coordenadas do pdftotext (origem no topo): fim do cabeçalho e filete do rodapé.
const FIM_CABECALHO = 64 + 46;
const FILETE_RODAPE = ALTURA - 116;

const BASE = {
  titulo: 'Qual é o próximo nível da educação corporativa da Caixa?',
  dataTexto: '1º de dezembro de 2026',
  codigo: 'CX-7K3M-Q9TP',
  signatario: 'Guilherme Pereira | Alun Business',
  marcaAprovada: false,
};
const NOME_LONGO = 'Maria da Conceição Albuquerque de Sá Figueiredo Nogueira Bittencourt Cavalcanti';
const NOME_ESPECIAL = "João D'Ávila-Çãé & <Ferreira> Müller";

const temPdftotext = spawnSync('pdftotext', ['-v']).error === undefined;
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

/**
 * Nada cortado nem fora do lugar: tudo dentro das margens laterais, e o que
 * não é cabeçalho nem rodapé fica entre os dois, sem encostar no filete.
 */
function conferirLimites(bytes, dados) {
  const ws = palavras(bytes);
  assert.ok(ws.length > 20, 'deveria haver texto extraível');
  const rodape = new Set(['REALIZAÇÃO', ...String(dados.signatario || '').split(/\s+|\|/)].filter(Boolean));
  const cabecalho = new Set(['Caixa', 'marca', 'oficial', 'pendente', 'CÓDIGO', dados.codigo]);
  for (const w of ws) {
    assert.ok(w.xMin >= MARGEM - 1 && w.xMax <= LARGURA - MARGEM + 1, `fora da margem: ${JSON.stringify(w)}`);
    assert.ok(w.yMin >= 0 && w.yMax <= ALTURA, `fora da página: ${JSON.stringify(w)}`);
    if (w.yMax <= FIM_CABECALHO && cabecalho.has(w.t)) continue;
    if (w.yMin >= FILETE_RODAPE && rodape.has(w.t)) continue;
    assert.ok(w.yMin > FIM_CABECALHO && w.yMax < FILETE_RODAPE - 8, `bloco central invadiu cabeçalho/rodapé: ${JSON.stringify(w)}`);
  }
  return ws;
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

  if (!temPdftotext) return;
  const texto = juntar(pdftotext(bytes));
  for (const trecho of [
    'Certificado de participação',
    'A Alun Business agradece a participação de Ana Lúcia na palestra',
    `${BASE.titulo}, realizada em ${BASE.dataTexto}, em conjunto com a Caixa, contribuindo para a reflexão`
      + ' sobre o futuro da educação corporativa e dos ecossistemas de aprendizagem.',
    'CX-7K3M-Q9TP',
    'Guilherme Pereira',
    'REALIZAÇÃO',
    'marca oficial pendente',
  ]) {
    assert.ok(texto.includes(trecho), `faltou: ${trecho}\n---\n${texto}`);
  }
  conferirLimites(bytes, dados);
});

test('nome longo: reduz a fonte e quebra em duas linhas, sem cortar', async () => {
  const { medidores } = _internos.carregarRecursos();
  const bold = _internos.criarFonte(null, medidores.bold);
  const largura = LARGURA - 2 * MARGEM;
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

  const curto = _internos.ajustarNome('Ana', bold, largura);
  assert.deepEqual([curto.tamanho, curto.linhas.length], [_internos.NOME_MAX, 1]);

  const dados = { ...BASE, nome: NOME_LONGO };
  const bytes = await gerarCertificado(dados);
  assert.ok(bytes.length < LIMITE_BYTES);
  if (!temPdftotext) return;
  assert.ok(juntar(pdftotext(bytes)).includes(`participação de ${NOME_LONGO} na palestra`));
  conferirLimites(bytes, dados);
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
  // Parênteses e barras não podem quebrar o PDF (o pdf-lib grava hex).
  await gerarCertificado({ ...BASE, nome: 'Ana (Teste) \\ ) ( /Fim', titulo: 'Título ) ( \\' });
  if (!temPdftotext) return;
  const texto = juntar(pdftotext(bytes));
  // Apóstrofo e aspas retas viram tipográficos de propósito.
  assert.ok(texto.includes('João D’Ávila-Çãé & <Ferreira> Müller'), texto);
  assert.ok(texto.includes('Educação & IA: o que muda? <Workshop> “ao vivo”, realizada em'), texto);
  assert.ok(!texto.includes('Guilherme Pereira'), 'sem signatário, não aparece assinatura');
  conferirLimites(bytes, dados);
});

test('pior caso permitido (nome de 150 e título de 180 caracteres) cabe na página', async () => {
  const nome = 'Wanderléia Gwendolyn Maximiliana Wolkmer Bragança Albuquerque Montenegro '
    .repeat(3).slice(0, LIMITE_NOME).trim();
  const titulo = 'Workshop de maturidade em educação corporativa com dinâmica ao vivo, '
    .repeat(4).slice(0, LIMITE_TITULO).trim();
  const dados = { ...BASE, nome, titulo };
  const bytes = await gerarCertificado(dados);
  assert.ok(bytes.length < LIMITE_BYTES);
  if (!temPdftotext) return;
  const texto = juntar(pdftotext(bytes));
  assert.ok(texto.includes(nome), 'nome inteiro presente');
  assert.ok(texto.includes(titulo), 'título inteiro presente');
  conferirLimites(bytes, dados);

  // Palavra única maior que a linha: fatiada, nunca para fora da margem.
  const semEspaco = { ...BASE, nome: 'A'.repeat(70) };
  const b2 = await gerarCertificado(semEspaco);
  assert.equal(juntar(pdftotext(b2)).replace(/ /g, '').includes('A'.repeat(70)), true);
  conferirLimites(b2, semEspaco);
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
  assert.ok(aprovada.length < LIMITE_BYTES);
  if (!temPdftotext) return;
  assert.ok(pdftotext(semAprovar).includes('marca oficial pendente'));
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
