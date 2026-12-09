"use strict";

// Regressão de 09/12/2026: o admin da /caixa/ usava o prefixo "ad-" em
// classes e ids. Bloqueadores de anúncio (EasyList, uBlock, AdGuard) têm
// regras cosméticas genéricas como ##.ad-main e ##.ad-bt, que escondiam o
// conteúdo inteiro e todos os botões (inclusive "Sair") para quem usa
// bloqueador — a tela ficava cinza e vazia, sem erro no console.
//
// Este teste varre o front-end da /caixa/ (HTML, CSS e JS, sem comentários)
// e falha se algum nome de classe/id voltar a ter cara de anúncio. A lista
// é curta de propósito: cobre os padrões que as listas mais usadas pegam.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const RAIZ = path.join(__dirname, "..", "..", "caixa");

function arquivos(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "caixa-repositorio" ? [] : arquivos(p);
    return /\.(html|css|js)$/.test(e.name) ? [p] : [];
  });
}

// Tira comentários para que explicações (como a do topo de admin.css, que
// cita .ad-main) não contem como uso real. Em JS, "//" só conta como
// comentário no começo da linha ou depois de espaço — assim URLs ficam.
function semComentarios(texto, ext) {
  let t = texto.replace(/\/\*[\s\S]*?\*\//g, " ");
  if (ext === ".html") t = t.replace(/<!--[\s\S]*?-->/g, " ");
  if (ext === ".js" || ext === ".html") t = t.replace(/(^|\s)\/\/[^\n]*/g, "$1");
  return t;
}

const PADROES = [
  { re: /(?<![\w-])ads?-[a-z0-9]/i, motivo: 'prefixo "ad-"/"ads-" (##.ad-main, ##.ad-bt…)' },
  { re: /(?<![\w])[a-z0-9]+-ads?-[a-z0-9]/i, motivo: 'trecho "-ad-" no meio do nome' },
  { re: /(?<![\w-])(advert|sponsor|banner)[\w-]*/i, motivo: "advert/sponsor/banner" },
];

test("front-end da /caixa/: nenhum nome de classe/id com cara de anúncio (bloqueadores escondem)", () => {
  const achados = [];
  for (const f of arquivos(RAIZ)) {
    const ext = path.extname(f);
    const linhas = semComentarios(fs.readFileSync(f, "utf8"), ext).split("\n");
    linhas.forEach((l, i) => {
      for (const p of PADROES) {
        const m = l.match(p.re);
        if (m) achados.push(`${path.relative(RAIZ, f)}:${i + 1} "${m[0]}" — ${p.motivo}`);
      }
    });
  }
  assert.deepEqual(achados, [], "Renomeie (o admin usa cxa-):\n" + achados.join("\n"));
});

test("admin usa o prefixo cxa- (sanidade do teste acima)", () => {
  const css = fs.readFileSync(path.join(RAIZ, "assets", "admin.css"), "utf8");
  assert.match(css, /\.cxa-main\b/);
  assert.match(css, /\.cxa-bt\b/);
});
