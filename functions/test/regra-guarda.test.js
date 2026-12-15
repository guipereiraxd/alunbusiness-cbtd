"use strict";

// Guarda da regra de pontuação por sessão (14/12/2026).
//
// Desde a pont-v2, nível e arredondamento dependem da regra CONGELADA na
// sessão. As funções do motor ainda aceitam ser chamadas sem regra (aí vale
// a pont-v1, REGRA_LEGADA em src/motor/pontuacao.js), só para os testes de
// referência do q-caixa-v2 continuarem como estavam. Em functions/src isso
// seria um defeito silencioso: uma sessão pont-v2 classificada pelos cortes
// antigos, sem erro nenhum.
//
// Este teste lê o código de functions/ (index.js e src/, sem comentários) e
// falha se:
//   1. alguma chamada de nivelDaMedia, mediaExibicao, pontuar, agregar,
//      combinar, estatisticas, normalizarBloco, blocoVazio ou escalaDaRegra
//      vier sem o argumento da regra, ou recomendar({...}) sem "regra";
//   2. REGRA_LEGADA aparecer fora de pontuacao.js, a não ser como valor
//      padrão de parâmetro ("regra = REGRA_LEGADA") ou na linha do require;
//   3. CORTE_N4 (o corte 3,5 da pont-v1) for usado fora de recomendacoes.js;
//   4. um corte (1,5 · 2,5 · 3,5 · 1,75 · 2,75 · 3,75) estiver escrito como
//      número no motor, no servidor ou no gerador do relatório, fora do
//      registro de regras.
//
// PENDENTES lista o que ainda não foi convertido, com a quantidade de cada
// tipo. Quando o arquivo for corrigido, o teste das pendências falha pedindo
// para diminuir ou apagar a entrada: exceção esquecida esconderia a próxima
// regressão.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const RAIZ = path.join(__dirname, "..");
const rel = (p) => path.relative(RAIZ, p).split(path.sep).join("/");

function arquivosJs(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return arquivosJs(p);
    return e.name.endsWith(".js") ? [p] : [];
  });
}
const ARQUIVOS = [path.join(RAIZ, "index.js"), ...arquivosJs(path.join(RAIZ, "src"))].filter((p) => fs.existsSync(p));

// Posição mínima do argumento da regra em cada função (contando de 1).
const ARGUMENTO_DA_REGRA = {
  nivelDaMedia: 2,
  mediaExibicao: 2,
  pontuar: 3,
  agregar: 2,
  combinar: 2,
  estatisticas: 2,
  normalizarBloco: 2,
  blocoVazio: 1,
  escalaDaRegra: 1,
};

// O que ainda falta converter. Chave: caminho a partir de functions/.
// Valor: quantas ocorrências de cada tipo são aceitas nesse arquivo, nem
// uma a mais. Arquivo convertido: apague a entrada inteira.
// Hoje não falta nenhum: o relatório em PDF (o último) já lê VISAO.escala.
const PENDENTES = {};
const pendente = (a) => Object.prototype.hasOwnProperty.call(PENDENTES[a.arquivo] || {}, a.tipo);

// Onde um corte escrito como número é defeito. Ficam de fora src/pdf/ e
// src/relatorio/medicao.js, em que 1.5 e 2.5 são medidas de página.
const SEM_CORTE_LITERAL = (arquivo) =>
  arquivo !== "src/motor/pontuacao.js" &&
  (/^src\/motor\//.test(arquivo) || /^src\/[^/]+\.js$/.test(arquivo) || arquivo === "index.js" || arquivo === "src/relatorio/gerador.js");

// ---------------------------------------------------------------- leitura

// Troca comentários por espaços (mantendo as quebras de linha, para o número
// da linha continuar certo). Textos entre aspas ficam; em crase também, que
// é onde o gerador do relatório chama funções dentro de ${...}.
function semComentarios(texto) {
  let out = "";
  let i = 0;
  const n = texto.length;
  const branco = (trecho) => trecho.replace(/[^\n]/g, " ");
  // Pilha de contextos: "codigo" ou "crase" (texto de template literal).
  const pilha = ["codigo"];
  const chaves = [0];
  while (i < n) {
    const c = texto[i];
    const d = texto[i + 1];
    const ctx = pilha[pilha.length - 1];
    if (ctx === "crase") {
      if (c === "\\") {
        out += texto.slice(i, i + 2);
        i += 2;
      } else if (c === "`") {
        pilha.pop();
        chaves.pop();
        out += c;
        i++;
      } else if (c === "$" && d === "{") {
        pilha.push("codigo");
        chaves.push(0);
        out += "${";
        i += 2;
      } else {
        out += c;
        i++;
      }
      continue;
    }
    if (c === "/" && d === "/") {
      const fim = texto.indexOf("\n", i);
      const ate = fim === -1 ? n : fim;
      out += branco(texto.slice(i, ate));
      i = ate;
    } else if (c === "/" && d === "*") {
      const fim = texto.indexOf("*/", i + 2);
      const ate = fim === -1 ? n : fim + 2;
      out += branco(texto.slice(i, ate));
      i = ate;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && texto[j] !== c && texto[j] !== "\n") j += texto[j] === "\\" ? 2 : 1;
      out += texto.slice(i, j + 1);
      i = j + 1;
    } else if (c === "`") {
      pilha.push("crase");
      chaves.push(0);
      out += c;
      i++;
    } else if (c === "{") {
      chaves[chaves.length - 1]++;
      out += c;
      i++;
    } else if (c === "}") {
      if (chaves[chaves.length - 1] === 0 && pilha.length > 1) {
        // Fecha o ${...} e volta ao texto da crase.
        pilha.pop();
        chaves.pop();
      } else {
        chaves[chaves.length - 1]--;
      }
      out += c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

// Argumentos de uma chamada, a partir do "(" em `abre`: separa nas vírgulas
// de primeiro nível, respeitando parênteses, colchetes, chaves e textos.
function argumentos(codigo, abre) {
  const args = [];
  let nivel = 0;
  let inicio = abre + 1;
  for (let i = abre; i < codigo.length; i++) {
    const c = codigo[i];
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < codigo.length && codigo[j] !== c) j += codigo[j] === "\\" ? 2 : 1;
      i = j;
    } else if (c === "(" || c === "[" || c === "{") {
      nivel++;
    } else if (c === ")" || c === "]" || c === "}") {
      nivel--;
      if (nivel === 0) {
        const ultimo = codigo.slice(inicio, i).trim();
        if (ultimo) args.push(ultimo);
        return args;
      }
    } else if (c === "," && nivel === 1) {
      args.push(codigo.slice(inicio, i).trim());
      inicio = i + 1;
    }
  }
  return null; // chamada que não fecha: o chamador trata como problema
}

// Chaves de primeiro nível de um objeto literal "{ a, b: 1, ...c }".
function chavesDoLiteral(texto) {
  if (!texto.startsWith("{")) return null;
  const partes = argumentos(`(${texto.slice(1, texto.lastIndexOf("}"))})`, 0) || [];
  return partes.map((p) => (/^[A-Za-z_$][\w$]*/.exec(p) || [""])[0]);
}

const linhaDe = (codigo, indice) => codigo.slice(0, indice).split("\n").length;

function examinar(arquivo, bruto) {
  const codigo = semComentarios(bruto);
  const achados = [];
  const marcar = (tipo, indice, texto) => achados.push({ arquivo, tipo, linha: linhaDe(codigo, indice), texto });

  // 1. Chamadas sem a regra.
  const nomes = Object.keys(ARGUMENTO_DA_REGRA).join("|");
  const reChamada = new RegExp(`(?<![\\w$])(${nomes})\\s*\\(`, "g");
  for (let m; (m = reChamada.exec(codigo)); ) {
    const antes = codigo.slice(Math.max(0, m.index - 12), m.index);
    if (/function\s+$/.test(antes)) continue; // é a definição, não uma chamada
    const args = argumentos(codigo, m.index + m[0].length - 1);
    const minimo = ARGUMENTO_DA_REGRA[m[1]];
    if (!args || args.length < minimo || args.some((a) => a.startsWith("..."))) {
      marcar("sem_regra", m.index, `${m[1]}(${args ? args.join(", ") : "?"}) sem o argumento ${minimo} (a regra da sessão)`);
    }
  }
  const reRecomendar = /(?<![\w$])recomendar\s*\(/g;
  for (let m; (m = reRecomendar.exec(codigo)); ) {
    if (/function\s+$/.test(codigo.slice(Math.max(0, m.index - 12), m.index))) continue;
    const args = argumentos(codigo, m.index + m[0].length - 1);
    const chaves = args && args.length === 1 ? chavesDoLiteral(args[0]) : null;
    if (!chaves || !chaves.includes("regra")) marcar("sem_regra", m.index, 'recomendar({...}) sem a chave "regra" escrita na chamada');
  }

  // 2. REGRA_LEGADA só como padrão de parâmetro ou no require.
  if (arquivo !== "src/motor/pontuacao.js") {
    const semPermitidos = codigo
      .replace(/regra\s*=\s*REGRA_LEGADA/g, (t) => " ".repeat(t.length))
      .replace(/const\s*\{[^}]*\}\s*=\s*require\([^)]*\);?/g, (t) => t.replace(/[^\n]/g, " "));
    for (let m, re = /(?<![\w$])REGRA_LEGADA(?![\w$])/g; (m = re.exec(semPermitidos)); ) {
      marcar("regra_legada", m.index, "REGRA_LEGADA usada no código (só vale como padrão de parâmetro)");
    }
  }

  // 3. CORTE_N4 fora de recomendacoes.js.
  if (arquivo !== "src/motor/recomendacoes.js") {
    for (let m, re = /(?<![\w$])CORTE_N4(?![\w$])/g; (m = re.exec(codigo)); ) {
      marcar("corte_n4", m.index, "CORTE_N4 é o corte da pont-v1; use regra.cortes ou visao.escala.corteRecomendacao");
    }
  }

  // 4. Corte escrito como número.
  if (SEM_CORTE_LITERAL(arquivo)) {
    for (let m, re = /(?<![\w$.,])(1\.5|2\.5|3\.5|1\.75|2\.75|3\.75)(?![\w$.])/g; (m = re.exec(codigo)); ) {
      marcar("corte_literal", m.index, `corte ${m[1]} escrito como número (os cortes moram em REGRAS, em pontuacao.js)`);
    }
  }
  return achados;
}

const ACHADOS = ARQUIVOS.flatMap((p) => examinar(rel(p), fs.readFileSync(p, "utf8")));
const descrever = (lista) => lista.map((a) => `  ${a.arquivo}:${a.linha}  [${a.tipo}] ${a.texto}`).join("\n");

// ---------------------------------------------------------------- testes

test("o leitor encontra o código e sabe reconhecer cada tipo de problema", () => {
  assert.ok(ARQUIVOS.length >= 20, `arquivos lidos: ${ARQUIVOS.length}`);
  for (const obrigatorio of ["src/motor/pontuacao.js", "src/motor/agregacao.js", "src/motor/visao.js", "src/publico.js", "src/painel.js", "src/relatorio/gerador.js"]) {
    assert.ok(ARQUIVOS.some((p) => rel(p) === obrigatorio), obrigatorio);
  }
  const tipos = (codigo, arquivo = "src/motor/exemplo.js") => examinar(arquivo, codigo).map((a) => a.tipo);
  // Chamadas sem regra são pegas, inclusive por objeto e dentro de ${...}.
  assert.deepEqual(tipos("const n = nivelDaMedia(m);"), ["sem_regra"]);
  assert.deepEqual(tipos("const n = P.nivelDaMedia(a.b(c, d));"), ["sem_regra"]);
  assert.deepEqual(tipos("const t = `nível ${nivelDaMedia(m)} de ${x}`;"), ["sem_regra"]);
  assert.deepEqual(tipos("const p = pontuar(v, s);"), ["sem_regra"]);
  assert.deepEqual(tipos("agregar(lista); estatisticas(b); combinar([a, b]); normalizarBloco(b); blocoVazio(); mediaExibicao(m); escalaDaRegra();"), Array(7).fill("sem_regra"));
  assert.deepEqual(tipos("recomendar({ mediasQ, n });"), ["sem_regra"]);
  assert.deepEqual(tipos("recomendar(opcoes);"), ["sem_regra"]);
  assert.deepEqual(tipos("nivelDaMedia(...args);"), ["sem_regra"]);
  // Com a regra, passam.
  assert.deepEqual(tipos("nivelDaMedia(m, regra); mediaExibicao(f(a, b), regra); pontuar(v, s, regra); agregar(l, regra); blocoVazio(regra, codigos);"), []);
  assert.deepEqual(tipos("recomendar({ mediasQ, n, regra }); recomendar({ mediasQ: f(a, b), regra: prot.regra, n });"), []);
  assert.deepEqual(tipos("const decMedia = (m) => mediaExibicao(m, regra);\nconst p = pontuar(versoes.questionario, r.selecoes || {}, regra);"), []);
  // Definições, comentários e nomes parecidos não contam.
  assert.deepEqual(tipos("function nivelDaMedia(m, regra = REGRA_LEGADA) {}\nfunction agregar(submissoes, regra = REGRA_LEGADA, codigos = CODIGOS) {}"), []);
  assert.deepEqual(tipos("// nivelDaMedia(m) e pontuar(q, s)\n/* agregar(lista) */\nconst x = 1; // estatisticas(bloco)"), []);
  assert.deepEqual(tipos("minhaNivelDaMedia(m); recalcularAgregado(id); repontuar(x);"), []);
  // REGRA_LEGADA, CORTE_N4 e cortes como número.
  assert.deepEqual(tipos('const { REGRA_LEGADA, nivelDaMedia } = require("./pontuacao");'), []);
  assert.deepEqual(tipos("const r = regra || REGRA_LEGADA;"), ["regra_legada"]);
  assert.deepEqual(tipos("const corte = REC.CORTE_N4;"), ["corte_n4"]);
  assert.deepEqual(tipos("const CORTE_N4 = 1;", "src/motor/recomendacoes.js"), []);
  assert.deepEqual(tipos("if (m < 3.5) x(); const c = [1.75, 2.75, 3.75];"), ["corte_literal", "corte_literal", "corte_literal", "corte_literal"]);
  assert.deepEqual(tipos("const a = 13.5; const b = 3.55; const c = x.y3.z; // 2.5"), []);
  assert.deepEqual(tipos("const lh = t * 1.5;", "src/pdf/certificado.js"), [], "medida de página, fora do motor");
  assert.deepEqual(tipos("const c = [1.5, 2.5, 3.5];", "src/motor/pontuacao.js"), [], "o registro é o lugar dos cortes");
  // O número da linha sobrevive à retirada dos comentários.
  assert.equal(examinar("src/motor/exemplo.js", "/* a\n b */\n// c\nnivelDaMedia(m);")[0].linha, 4);
});

test("nenhuma chamada do motor fica sem a regra da sessão", () => {
  const fora = ACHADOS.filter((a) => !pendente(a));
  assert.equal(fora.length, 0, `Código classificando ou arredondando sem a regra congelada na sessão:\n${descrever(fora)}\n`);
});

test("pendências: nem uma a mais, e arquivo corrigido sai da lista", () => {
  for (const [arquivo, tipos] of Object.entries(PENDENTES)) {
    assert.ok(ARQUIVOS.some((p) => rel(p) === arquivo), `${arquivo} não existe mais: apague a entrada de PENDENTES em test/regra-guarda.test.js`);
    for (const [tipo, aceitas] of Object.entries(tipos)) {
      const restam = ACHADOS.filter((a) => a.arquivo === arquivo && a.tipo === tipo);
      assert.ok(restam.length <= aceitas, `${arquivo}: pendência nova do tipo "${tipo}" (${restam.length}, eram ${aceitas}):\n${descrever(restam)}\n`);
      assert.ok(
        restam.length === aceitas,
        `${arquivo}: restam ${restam.length} do tipo "${tipo}" (eram ${aceitas}). Atualize PENDENTES em test/regra-guarda.test.js` +
          (restam.length ? `:\n${descrever(restam)}\n` : ", apagando esse item (e a entrada, se ficar vazia).")
      );
    }
  }
});
