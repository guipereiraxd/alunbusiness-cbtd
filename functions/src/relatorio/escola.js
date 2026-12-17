'use strict';

// Relatório de UMA escola (A4 paisagem), irmão do relatório consolidado
// (gerador.js). Recebe a VISAO da escola (motor/visao.js, montarVisaoEscola)
// e devolve o HTML pronto para o Chrome imprimir (pdf.js).
//
// A escola vê os próprios números ao lado da média das DEMAIS escolas da
// sessão, juntas, e nunca o resultado de outra escola: a VISAO da escola não
// tem lista de escolas, rótulos, códigos nem contagens por escola, então
// nada daqui consegue mostrá-los. Sem comparação disponível (só uma outra
// escola respondeu, ou nenhuma), o relatório traz a escola sozinha e diz
// por quê.
//
// Régua, níveis, barras, chips, cartões de prioridade e a página do modelo
// vêm de comum.js (kit), os mesmos do consolidado. Como lá, todo texto que
// vem de fora do código passa por esc().
//
// opções: as de gerarHtml (ajustes, recursos, retratoEm). Nenhuma página
// daqui aceita ajuste do laço de medição: o que transbordar volta como aviso.

const { mediaExibicao } = require('../motor/pontuacao');
const {
  NBSP, MENOS, esc, finito, dec, pctN, pct, juntarE, plural, RAMPA, TINTA_SOBRE, SERIE, TRI_A, TRI_V, faixaTxt, roiPctTxt, difPP,
  kit, documentoHtml,
} = require('./comum');

// rel-escola-v1 (17/12/2026): primeira versão do relatório por escola.
const VERSAO_RELATORIO_ESCOLA = 'rel-escola-v1';

// Cores das séries. Escola no azul da Caixa do consolidado e referências
// iguais às de lá; "demais escolas" num verde-azulado validado com as outras
// três (contraste, separação para daltonismo e entre si).
const COR = { escola: SERIE.caixa, demais: '#00897B', br: SERIE.br, eua: SERIE.eua };
const ROTULO_CURTO = { escola: 'Esta escola', demais: 'Demais escolas' };

// Referência a outra página, trocada pelo número no fim (como no consolidado).
const REF = (tipo) => `\u0000PAG:${tipo}\u0000`;
const RE_REF = /\u0000PAG:([a-z-]+)\u0000/g;

function gerarHtmlEscola(V, { recursos = {}, retratoEm = null } = {}) {
  if (!V || V.tipo !== 'escola' || !V.escola) throw new TypeError('relatório da escola: VISAO da escola ausente (montarVisaoEscola)');
  const {
    marcas, REGRA, med, ESC_MIN, ESC_MAX, COM_PESOS, pesoTxt, N, TITULO_Q, COLUNA_Q, CODIGOS, M, numerico, data,
    limiteAmostra, qTitulo, parcial, demo, dh, gerado, nQ, nivelChip, barraDistribuicao, barraMedia, reguaEscala,
    legendaNiveis, legMarcador, empates, empatesTexto, gruposEmpate, destaquesVisiveis, prioridadesEmTexto,
    valorEmTexto, PREMISSAS, retratoCurto, criarPagina, paginaModelo, salvaguardas, cartaoPrioridade, notaAlgoritmo,
  } = kit(V, { recursos, retratoEm });
  const ES = V.escola;
  const D = V.demais;
  const rec = V.recomendacoes && V.recomendacoes.escola;
  const roi = V.roi && V.roi.escola;
  if (!rec || !roi || !ES.n || !ES.nivel) throw new TypeError('relatório da escola: escola sem respostas válidas');
  const ag = V.benchmark.agrupado;
  const refs = V.benchmark.series.filter((s) => Array.isArray(s.percentuais));
  const temRef = (id) => refs.some((s) => s.id === id) && finito(ag.baixo[id]);

  // Diferença entre duas médias como o leitor as vê (duas casas, sem
  // contradizer o nível): a diferença impressa bate com a conta de cabeça.
  const ex = (m) => mediaExibicao(m, REGRA);
  const dif = (a, b) => Math.round((ex(a) - ex(b)) * 100) / 100;
  const difTxt = (d) => (d > 0 ? `+${dec(d)}` : d < 0 ? `${MENOS}${dec(-d)}` : dec(0));
  const MOTIVO_SEM_COMPARACAO = {
    uma_escola: 'só uma outra escola respondeu nesta sessão, e a média das demais seria a dela',
    sem_demais: 'nenhuma outra escola respondeu nesta sessão',
  };
  const semComparacao = MOTIVO_SEM_COMPARACAO[V.comparacao] || 'não há outras escolas para comparar';

  // Diferenças por dimensão em relação às demais (médias de exibição), de
  // cada lado: `top`, as duas maiores (desempate pela ordem dos códigos, como
  // nos destaques); `empate`, quem tem a mesma diferença da última escolhida
  // e ficou de fora (declarado no texto, como o empate de médias); `maior`,
  // todas as dimensões com a maior diferença. Diferença de 0,00 não conta.
  const mesma = (a, b) => Math.abs(a - b) < 1e-9;
  const difsQ = D ? CODIGOS.map((c) => ({ c, d: dif(ES.dimensoes[c], D.dimensoes[c]) })) : [];
  function lado(sinal) {
    const todos = difsQ.filter((x) => sinal * x.d > 0).sort((a, b) => sinal * (b.d - a.d) || (a.c < b.c ? -1 : 1));
    const top = todos.slice(0, 2);
    const ult = top.length ? top[top.length - 1].d : null;
    const iguais = top.length ? todos.filter((x) => mesma(x.d, ult)) : [];
    return {
      todos,
      top,
      empate: iguais.length > top.filter((x) => mesma(x.d, ult)).length ? { d: ult, codigos: iguais.map((x) => x.c).sort() } : null,
      maior: todos.length ? todos.filter((x) => mesma(x.d, todos[0].d)) : [],
    };
  }
  const acima = lado(1);
  const abaixo = lado(-1);
  // Rodapé numa linha só (a capa leva o nome inteiro): o nome da escola fica
  // com a largura que sobra das outras partes (sessão aberta, demonstração e
  // "dados até" noutro dia encompridam o rodapé), e no máximo 60 caracteres.
  // Largura aproximada na Fira Sans 6,8pt, calibrada no Chrome em 17/12/2026:
  // a linha quebra por volta de 213 unidades.
  const ROTULO_RODAPE_MAX = 60;
  const LARGURA_RODAPE = 208;
  const largura = (t) => [...t].reduce((a, c) => a + (/[MWmw]/.test(c) ? 1.6 : /\p{Lu}/u.test(c) ? 1.15 : /[\s.,;:·\-–—()]/.test(c) ? 0.55 : 1), 0);
  const rotuloRodape = (t, resto) => {
    const s = String(t || '');
    const cabe = Math.max(16, LARGURA_RODAPE - largura(resto));
    if (s.length <= ROTULO_RODAPE_MAX && largura(s) <= cabe) return s;
    let corte = '';
    for (const c of s) {
      if (corte.length >= ROTULO_RODAPE_MAX - 1 || largura(corte + c) > cabe - 1) break;
      corte += c;
    }
    const espaco = corte.lastIndexOf(' ');
    return `${(espaco > corte.length / 2 ? corte.slice(0, espaco) : corte).replace(/[\s,;:.\-–—]+$/, '')}…`;
  };

  // Percentuais por nível em texto, só os diferentes de zero (como embaixo da
  // barra fina do kit), para a barra alta da escola no resumo.
  const distTxt = (pcts) =>
    `<p class="dist-txt">${pcts.map((p, i) => ({ p, i })).filter((x) => x.p > 0).map((x) => `<span>N${x.i + 1}${NBSP}${pct(x.p)}</span>`).join('')}</p>`;

  // ------------------------------------------------------------ páginas
  const partesRodape = (nome) => [
    'Diagnóstico de Maturidade em Educação Corporativa · Relatório da escola',
    nome,
    data ? `Sessão de ${data}${retratoCurto ? `, ${retratoCurto}` : ''}` : retratoCurto,
    parcial ? 'resultados parciais' : null,
    demo ? 'sessão de demonstração' : null,
  ].filter((x) => x != null).join(' · ');
  const rodapeTxt = partesRodape(rotuloRodape(ES.rotulo, partesRodape('')));
  const pagina = criarPagina(rodapeTxt);

  function capa() {
    const quando = data ? `${data}${retratoCurto ? `, ${retratoCurto}` : ''}` : retratoCurto;
    const meta = [quando, plural(ES.n, 'resposta válida da escola', 'respostas válidas da escola')].filter(Boolean).join(' · ');
    const estados = [
      parcial ? '<p class="capa-estado"><b>Resultados parciais.</b> A sessão ainda não estava encerrada quando este relatório foi gerado.</p>' : '',
      demo ? '<p class="capa-estado"><b>Sessão de demonstração.</b> Os dados são fictícios.</p>' : '',
    ].join('');
    const sobre = [
      ES.grupoOutras ? 'O grupo “Outras” reúne quem não encontrou a própria escola na lista.' : null,
      D
        ? 'Este relatório mostra os resultados desta escola ao lado da média das demais escolas da sessão, juntas, sem identificar nenhuma delas.'
        : 'Este relatório mostra os resultados desta escola, sem comparação com as demais escolas da sessão.',
    ].filter(Boolean).join(' ');
    const f = () => `<section class="pag capa" data-tipo="capa">
  <div class="capa-planos"><i class="p1"></i><i class="p2"></i><i class="p3"></i></div>
  ${marcas('capa-marcas')}
  <div class="capa-texto">
    <p class="kicker">Relatório da escola</p>
    <h1>Diagnóstico de Maturidade em Educação Corporativa</h1>
    <p class="capa-escola">${esc(ES.rotulo)}</p>
    <p class="capa-sessao capa-sessao--escola">${esc(V.sessao.titulo || '')}</p>
    <p class="capa-meta">${meta}</p>
    ${estados}
    <p class="capa-nota">${sobre}</p>
  </div>
  <div></div>
  <p class="capa-real">Realização Alun Business · ${esc(V.modeloMaturidade.fonte)}</p>
</section>`;
    f.tipo = 'capa';
    return f;
  }

  function resumo() {
    const d = ES.destaques;
    const dims = ES.dimensoes;
    const dv = destaquesVisiveis(dims, d);
    const listaQ = (cs) => juntarE(cs.map((c) => `${qTitulo(c)} (${med(dims[c])})`));
    const leituras = [
      `<b>Na percepção dos participantes, a escola está no nível ${ES.nivel}, ${esc(N[ES.nivel].nome)}</b>: ${COM_PESOS ? 'média com pesos' : 'média'} ${med(ES.media)} de ${ESC_MAX}, com ${plural(ES.n, 'resposta', 'respostas')}. O nível descreve como as pessoas percebem a educação corporativa da escola hoje; não é auditoria.`,
    ];
    if (D) {
      const dg = dif(ES.media, D.media);
      const pos = dg > 0 ? `${dec(dg)} acima da` : dg < 0 ? `${dec(-dg)} abaixo da` : 'igual à';
      const niveis = ES.nivel === D.nivel ? ` As duas ficam no nível ${D.nivel}.` : ` Juntas, as demais escolas ficam no nível ${D.nivel}, ${esc(N[D.nivel].nome)}.`;
      leituras.push(`<b>A média da escola fica ${pos} média das demais escolas</b> (${med(D.media)}, com ${plural(D.n, 'resposta', 'respostas')}).${niveis}`);
    } else {
      leituras.push(`<b>Sem comparação com as demais escolas:</b> ${semComparacao}.`);
    }
    if (finito(ag.baixo.escola)) {
      const outrasRefs = [
        D ? `nas demais escolas, ${pct(ag.baixo.demais)}` : null,
        temRef('br') ? `na amostra Brasil, ${pct(ag.baixo.br)}` : null,
        temRef('eua') ? `na referência EUA, ${pct(ag.baixo.eua)}` : null,
      ].filter(Boolean);
      leituras.push(`<b>${pct(ag.baixo.escola)} das pessoas da escola ficaram nos níveis 1 e 2</b>${outrasRefs.length ? `; ${juntarE(outrasRefs)}` : ''}${temRef('br') || temRef('eua') ? ` (as referências são contextuais; fontes na página ${REF('benchmark')})` : ''}.`);
    }
    const partesD = [
      dv.fortes.length ? `<b>Mais fortes:</b> ${listaQ(dv.fortes)}.` : null,
      dv.frageis.length ? `<b>Mais frágeis:</b> ${listaQ(dv.frageis)}.` : null,
    ].filter(Boolean);
    if (!partesD.length) partesD.push('<b>Sem destaques:</b> as médias das dimensões estão empatadas.');
    const empE = empatesTexto(gruposEmpate(dims, d, rec.prioridades));
    if (empE) partesD.push(`<span class="empate">Empate de médias: ${empE}; nos destaques e nas prioridades, o desempate segue a ordem dos códigos.</span>`);
    leituras.push(partesD.join(' '));
    if (D) {
      // Só a maior diferença de cada lado (a lista vai na página das
      // dimensões); empatadas na maior, todas aparecem, pelo código.
      const frase = (L, onde) => {
        if (!L.maior.length) return null;
        const v = difTxt(L.maior[0].d);
        if (L.maior.length === nQ) return `a diferença é a mesma em todas as dimensões (${v})`;
        if (L.maior.length === 1) return `a maior diferença ${onde} é em ${qTitulo(L.maior[0].c)} (${v})`;
        return `a maior diferença ${onde}, ${v}, é em ${juntarE(L.maior.map((x) => esc(x.c)))}`;
      };
      const partes = [frase(acima, 'acima'), frase(abaixo, 'abaixo')].filter(Boolean);
      leituras.push(partes.length
        ? `<b>Em relação às demais escolas</b>, ${partes.join('; ')} (todas as dimensões na página ${REF('dimensoes')}).`
        : '<b>Em relação às demais escolas</b>, as médias por dimensão são iguais.');
    }
    if (rec.prioridades.length) leituras.push(`<b>Próximo passo sugerido:</b> ${prioridadesEmTexto(rec.prioridades)}.`);

    const kpiDemais = D
      ? `<div class="kpi"><p class="kpi-rot">Média das demais escolas</p><p class="kpi-num kpi-num--m">${med(D.media)}</p><p class="kpi-nota">Nível ${D.nivel}, ${esc(N[D.nivel].nome)}. ${plural(D.n, 'resposta', 'respostas')} de outras escolas da sessão, juntas.</p></div>`
      : `<div class="kpi"><p class="kpi-rot">Média das demais escolas</p><p class="kpi-num kpi-num--m">—</p><p class="kpi-nota">Sem comparação: ${semComparacao}.</p></div>`;
    const kpiDif = D
      ? `<div class="kpi"><p class="kpi-rot">Diferença para as demais</p><p class="kpi-num kpi-num--m">${difTxt(dif(ES.media, D.media))}</p><p class="kpi-nota">Média da escola menos a das demais, na escala de ${ESC_MIN} a ${ESC_MAX}. Diferença pequena não é evidência robusta.</p></div>`
      : '<div class="kpi"><p class="kpi-rot">Diferença para as demais</p><p class="kpi-num kpi-num--m">—</p><p class="kpi-nota">Sem comparação nesta sessão.</p></div>';
    const kpiVar = ES.n >= 2 && finito(ES.desvioPadrao)
      ? `<p class="kpi-num kpi-num--m">${dec(ES.desvioPadrao)}</p><p class="kpi-nota">Desvio padrão das médias individuais da escola, na escala de ${ESC_MIN} a ${ESC_MAX}.</p>`
      : '<p class="kpi-num kpi-num--m">—</p><p class="kpi-nota">Precisa de ao menos 2 respostas.</p>';
    const notaRespostas = ES.amostraLimitada ? `<p class="kpi-nota kpi-nota--aviso">Amostra limitada: menos de ${limiteAmostra} respostas.</p>` : '';
    const conteudo = `
  <div class="resumo">
    <div class="kpis">
      <div class="kpi kpi--destaque">
        <p class="kpi-rot">Maturidade média da escola</p>
        <p class="kpi-num">${med(ES.media)}<small> de ${ESC_MAX}</small></p>
        ${nivelChip(ES.nivel, ` · ${esc(N[ES.nivel].nome)}`)}
        <div class="kpi-escala">${barraMedia(ES.media, { neutro: true })}${reguaEscala()}</div>
        <p class="kpi-nota">${COM_PESOS ? `Média com pesos das respostas da escola (cada pessoa conta uma vez). Pesos das dimensões na página ${REF('modelo')}.` : 'Média das respostas da escola (cada pessoa conta uma vez).'}</p>
      </div>
      <div class="kpi-grade">
        <div class="kpi"><p class="kpi-rot">Respostas da escola</p><p class="kpi-num kpi-num--m">${ES.n}</p>${notaRespostas}</div>
        ${kpiDemais}
        ${kpiDif}
        <div class="kpi"><p class="kpi-rot">Variação entre as pessoas</p>${kpiVar}</div>
      </div>
    </div>
    <div class="leituras">
      <h2>Principais leituras</h2>
      <ol>${leituras.map((l) => `<li>${l}</li>`).join('')}</ol>
      <h3>Distribuição das pessoas por nível</h3>
      ${D
        // Com as demais, as duas barras com os percentuais embaixo e uma
        // legenda de uma linha só: o resumo é a página mais cheia.
        ? `<p class="dist-rot">${ROTULO_CURTO.escola}</p>
      ${barraDistribuicao(ES.distribuicao.percentuais, { alta: true })}${distTxt(ES.distribuicao.percentuais)}
      <p class="dist-rot dist-rot--demais">${ROTULO_CURTO.demais}</p>
      ${barraDistribuicao(D.distribuicao.percentuais)}
      ${legendaNiveis(null, true)}
      <p class="nota">${ES.n === 1 ? 'Na escola, o nível da média da única pessoa que respondeu' : 'Percentual das pessoas pelo nível da média de cada uma'}; nas demais escolas, as respostas delas juntas.</p>`
        : `${barraDistribuicao(ES.distribuicao.percentuais, { alta: true })}
      ${legendaNiveis(ES.distribuicao.percentuais)}
      <p class="nota">${ES.n === 1 ? 'Nível da média da única pessoa da escola que respondeu.' : `Percentual das ${ES.n} pessoas da escola, pelo nível da média de cada uma.`}</p>`}
    </div>
  </div>`;
    return pagina(conteudo, { secao: 'Resumo da escola', titulo: 'Onde os participantes situam a escola hoje', subtitulo: 'Percepções dos representantes da escola presentes na sessão.', tipo: 'resumo' });
  }

  const modelo = () =>
    paginaModelo(
      pagina,
      D
        ? 'A média da escola considera todas as respostas dela; a das demais escolas, todas as outras respostas da sessão, juntas.'
        : 'A média da escola considera todas as respostas dela.',
    );

  function benchmark() {
    const series = [
      { id: 'escola', rotulo: `${ROTULO_CURTO.escola} (${plural(ES.n, 'pessoa', 'pessoas')})`, curto: ROTULO_CURTO.escola, percentuais: ES.distribuicao.percentuais },
      ...(D ? [{ id: 'demais', rotulo: `${ROTULO_CURTO.demais} (${plural(D.n, 'pessoa', 'pessoas')})`, curto: ROTULO_CURTO.demais, percentuais: D.distribuicao.percentuais }] : []),
      ...refs.map((s) => ({ id: s.id, rotulo: esc(s.rotulo), curto: esc(s.rotulo), percentuais: s.percentuais })),
    ];
    const max = Math.max(...series.flatMap((s) => s.percentuais));
    const passo = max > 60 ? 20 : 10;
    const teto = Math.max(10, Math.ceil(max / passo) * passo);
    const grade = [];
    for (let v = 0; v <= teto; v += passo) grade.push(v);
    const grupos = [0, 1, 2, 3]
      .map(
        (i) => `<div class="cg">
      <div class="cg-cols">${series
        .map(
          (s) => `<div class="cg-col"><div class="cg-barra" data-pct="${s.percentuais[i]}" style="height:${(s.percentuais[i] / teto) * 100}%;background:${COR[s.id]}"><span class="cg-val">${pct(s.percentuais[i])}</span></div></div>`,
        )
        .join('')}</div>
      <div class="cg-rot"><b>Nível ${i + 1}</b><span>${esc(N[i + 1].nome)}</span></div>
    </div>`,
      )
      .join('');
    const gradeHtml = grade.map((v) => `<span class="cg-linha" style="bottom:${(v / teto) * 100}%"><span>${v}%</span></span>`).join('');
    const temAg = (s) => finito(ag.baixo[s.id]) && finito(ag.alto[s.id]);
    const linhaAg = (s) =>
      `<div class="ag-linha"><span class="ag-rot"><i style="background:${COR[s.id]}"></i>${s.curto}</span>
      <div class="ag-barra">${ag.baixo[s.id] > 0 ? `<div class="ag-baixo" style="flex:${ag.baixo[s.id]} 1 0"><span>${pct(ag.baixo[s.id])}</span></div>` : ''}${ag.alto[s.id] > 0 ? `<div class="ag-alto" style="flex:${ag.alto[s.id]} 1 0"><span>${pct(ag.alto[s.id])}</span></div>` : ''}</div></div>`;
    const comp = [
      D ? `${difPP(pctN(ag.alto.escola) - pctN(ag.alto.demais))} das demais escolas (${pct(ag.alto.demais)})` : null,
      temRef('br') ? `${difPP(pctN(ag.alto.escola) - pctN(ag.alto.br))} da amostra Brasil (${pct(ag.alto.br)})` : null,
      temRef('eua') ? `${difPP(pctN(ag.alto.escola) - pctN(ag.alto.eua))} da referência EUA (${pct(ag.alto.eua)})` : null,
    ].filter(Boolean);
    const faltam = V.benchmark.series.filter((s) => !Array.isArray(s.percentuais)).map((s) => esc(s.rotulo));
    const conteudo = `
  <div class="bench">
    <div class="bench-graf">
      <div class="legenda legenda--series">${series.map((s) => `<span><i style="background:${COR[s.id]}"></i>${s.rotulo}</span>`).join('')}</div>
      <div class="cg-area" data-teto="${teto}"><div class="cg-grade">${gradeHtml}</div>${grupos}</div>
    </div>
    <div class="bench-lado">
      <h3>Níveis 1 e 2 × níveis 3 e 4</h3>
      <div class="ag-cab"><span><i class="ag-i ag-i--baixo"></i>Níveis 1 + 2</span><span><i class="ag-i ag-i--alto"></i>Níveis 3 + 4</span></div>
      ${series.filter(temAg).map(linhaAg).join('')}
      ${finito(ag.alto.escola) ? `<p class="leitura">A escola tem ${pct(ag.alto.escola)} das pessoas nos níveis 3 e 4${comp.length ? `: ${juntarE(comp)}` : ''}.</p>` : ''}
      ${D ? '' : `<p class="nota nota--sem-serie">Sem a série das demais escolas: ${semComparacao}.</p>`}
      ${faltam.length ? `<p class="nota">Sem dados nesta sessão: ${juntarE(faltam)}.</p>` : ''}
      <h3>Como ler</h3>
      <ul class="notas">${V.benchmark.notas.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
    </div>
  </div>`;
    const titulo = D ? (refs.length ? 'A escola, as demais escolas e as referências' : 'A escola e as demais escolas') : refs.length ? 'A escola e as referências' : 'Distribuição da escola por nível';
    const quem = [D ? 'com a das demais escolas da sessão (todas juntas)' : null, refs.length ? (refs.length > 1 ? 'com as referências do Brasil e dos EUA' : refs[0].id === 'br' ? 'com a referência do Brasil' : 'com a referência dos EUA') : null].filter(Boolean);
    const sub = `Distribuição das pessoas da escola por nível${quem.length ? `, comparada ${juntarE(quem)}` : ''}.`;
    return pagina(conteudo, { secao: 'Comparação', titulo, subtitulo: sub, tipo: 'benchmark' });
  }

  function dimensoes() {
    const dv = destaquesVisiveis(ES.dimensoes, ES.destaques);
    const linhas = CODIGOS.map((c) => {
      const forte = dv.fortes.includes(c);
      const fragil = dv.frageis.includes(c);
      const dq = D ? dif(ES.dimensoes[c], D.dimensoes[c]) : null;
      return `<div class="perfil-linha${forte ? ' is-forte' : ''}${fragil ? ' is-fragil' : ''}">
      <span class="perfil-q"><b>${c}</b> ${esc(TITULO_Q[c])}${forte ? ` ${TRI_A}` : ''}${fragil ? ` ${TRI_V}` : ''}</span>${COM_PESOS ? `<span class="perfil-peso">${pesoTxt(COLUNA_Q[c])}</span>` : ''}
      ${barraMedia(ES.dimensoes[c], { marcador: D ? D.dimensoes[c] : null, fina: true })}
      <span class="perfil-v">${med(ES.dimensoes[c])}</span>${D ? `<span class="perfil-v perfil-v--demais">${med(D.dimensoes[c])}</span><span class="perfil-v perfil-dif">${difTxt(dq)}</span>` : ''}
    </div>`;
    }).join('');
    const cabCols = D ? '<span class="perfil-v">Escola</span><span class="perfil-v">Demais</span><span class="perfil-v">Dif.</span>' : '<span class="perfil-v">Escola</span>';
    const item = (c, valor) => `<li><b>${esc(c)}</b> ${esc(TITULO_Q[c])}<span>${valor}</span></li>`;
    const lista = (cs) => (cs.length ? cs.map((c) => item(c, med(ES.dimensoes[c]))).join('') : '<li class="vazio">Médias empatadas; sem destaque.</li>');
    const listaDif = (xs) => xs.map((x) => item(x.c, difTxt(x.d))).join('');
    const blocoDif = (L, rot) => {
      if (!L.top.length) return '';
      if (L.maior.length === nQ) return `<p class="hm-sub">${rot}</p><ul class="dest"><li class="vazio">Mesma diferença em todas as dimensões (${difTxt(L.maior[0].d)}).</li></ul>`;
      const emp = L.empate ? `<p class="nota">Empate: ${juntarE(L.empate.codigos.map((c) => esc(c)))} (${difTxt(L.empate.d)}); vale a ordem dos códigos.</p>` : '';
      return `<p class="hm-sub">${rot}</p><ul class="dest">${listaDif(L.top)}</ul>${emp}`;
    };
    const empE = empatesTexto(gruposEmpate(ES.dimensoes, ES.destaques, rec.prioridades));
    const ladoDif = D
      ? `<div class="hm-lado"><h3>Maiores diferenças para as demais</h3>${
        acima.top.length || abaixo.top.length
          ? `${blocoDif(acima, 'Acima das demais')}${blocoDif(abaixo, 'Abaixo das demais')}`
          : '<ul class="dest"><li class="vazio">Médias por dimensão iguais às das demais escolas.</li></ul>'}</div>`
      : `<div class="hm-lado"><h3>Sem comparação</h3><p class="nota">Sem a média das demais escolas: ${semComparacao}.</p></div>`;
    const conteudo = `
  <div class="comp">
    <div class="perfil${COM_PESOS ? ' perfil--pesos' : ''}${D ? ' perfil--comp' : ' perfil--so'}">
      <div class="perfil-cab"><span>${COM_PESOS ? 'Média por dimensão e peso na média geral' : 'Média por dimensão'}</span>${D ? legMarcador('média das demais escolas') : ''}</div>
      <div class="perfil-linha perfil-linha--regua"><span class="perfil-q"></span>${COM_PESOS ? '<span class="perfil-peso"></span>' : ''}${reguaEscala()}${cabCols}</div>
      ${linhas}
      ${legendaNiveis(null, true)}
      <p class="nota">Cada barra é a média da escola na dimensão, colorida pelo nível correspondente${D ? '; o traço marca a média das demais escolas, e “Dif.” é a média da escola menos a das demais' : ''}.${COM_PESOS ? ' A média geral usa o peso indicado em cada dimensão.' : ''} Destaques da escola: as duas maiores e as três menores médias${D ? '; maiores diferenças: até duas acima e duas abaixo das demais' : ''}; em empate, vale a ordem dos códigos.${empE ? ` Empate de médias: ${empE}.` : ''} Diferenças de poucos centésimos não são evidência robusta.</p>
    </div>
    <div class="comp-lado">
      <div class="hm-lado"><h3>${TRI_A} Mais fortes na escola</h3><ul class="dest">${lista(dv.fortes)}</ul></div>
      <div class="hm-lado"><h3>${TRI_V} Mais frágeis na escola</h3><ul class="dest">${lista(dv.frageis)}</ul></div>
      ${ladoDif}
    </div>
  </div>`;
    return pagina(conteudo, {
      secao: 'Dimensões',
      titulo: `Perfil da escola nas ${nQ} dimensões`,
      subtitulo: D ? 'Média da escola em cada dimensão, com a média das demais escolas como referência.' : 'Média da escola em cada dimensão.',
      tipo: 'dimensoes',
    });
  }

  function valor() {
    const est = V.roi.estagios;
    const ev = V.modeloMaturidade.evidenciasNivel4;
    const cols = est
      .map((s) => {
        const aqui = s.nivel === ES.nivel;
        const fx = numerico ? faixaTxt(s.faixa) : null;
        const par = s.faixa && finito(s.faixa.min) && finito(s.faixa.max);
        const roiPct = fx ? roiPctTxt(s.faixa) : '';
        const blocoFaixa = fx
          ? `<p class="vd-rot">${par ? 'Faixa de referência' : 'Valor de referência'}</p><p class="vd-faixa">${fx}${roiPct ? `<small>${roiPct}</small>` : ''}${s.faixa.rotuloCalculadora ? `<small class="vd-calc">Na calculadora: “${esc(s.faixa.rotuloCalculadora)}” (nome anterior do nível)</small>` : ''}</p>`
          : '';
        return `<div class="vd vd--${s.nivel}${aqui ? ' vd--aqui' : ''}">
        ${aqui ? '<div class="aqui">Média da escola nesta sessão</div>' : ''}
        <div class="vd-cab" style="background:${RAMPA[s.nivel - 1]};color:${TINTA_SOBRE[s.nivel - 1]}"><b>${s.nivel}</b> ${esc(s.nome)}</div>
        <div class="vd-corpo">
          <p class="vd-rot">Natureza do valor</p><p class="vd-pot">${esc(s.potencial)}</p>
          <p class="vd-rot">Evidências típicas</p><p class="vd-ev">${esc(s.evidencias)}</p>
          ${blocoFaixa}
        </div>
      </div>`;
      })
      .join('');
    const fa = numerico ? faixaTxt(roi.faixaAtual) : null;
    const prox =
      typeof roi.proximo === 'string'
        ? `<p>Próximo passo: <b>${esc(roi.proximo.toLowerCase())}</b>. O nível 4 é o último da escala: não há faixa acima dele.</p>`
        : `<p>No nível ${roi.proximo.nivel}: <b>${esc(roi.proximo.potencial)}</b>${numerico && faixaTxt(roi.faixaProxima) ? ` (${faixaTxt(roi.faixaProxima)})` : ''}.</p>`;
    const notas = numerico
      ? `<p><b>Fonte:</b> ${esc(M.fonte || M.rotulo || 'modelo de valor publicado')}.${M.modeloOrigem ? ` ${esc(M.modeloOrigem)}.` : ''}</p>
        <p><b>Aviso:</b> ${esc(M.aviso)}</p>
        ${PREMISSAS ? `<p><b>Premissas:</b> ${PREMISSAS}</p>` : ''}
        ${M.referencias && M.referencias.length ? '<p>Referências de retorno usadas pelo modelo: na última página.</p>' : ''}`
      : `<p class="aviso-quali"><b>${esc(M.aviso)}.</b> O modelo de valor desta sessão não tem faixas numéricas publicadas; por isso este relatório mostra só a natureza do valor de cada nível.</p>
        <p>A natureza do valor de cada nível é qualitativa e não é causal: descreve o tipo de resultado que organizações nesse nível costumam demonstrar.</p>`;
    const conteudo = `
  <div class="valor">
    <div class="vd-escada${numerico ? '' : ' vd-escada--quali'}${ES.nivel === 4 ? ' vd-escada--n4' : ''}">${cols}</div>
    <div class="valor-pe">
      <div class="valor-caixa">
        <h3>Para a escola</h3>
        <p>Na percepção dos participantes, nível ${roi.nivel}: <b>${esc(roi.valorAtual)}</b>${fa ? ` (${fa})` : ''}.</p>
        ${prox}
      </div>
      <div class="ev4"><p class="ev4-tit">${esc(ev.titulo)}</p>${ev.itens.map((i) => `<p><b>${esc(i.mult)}</b> ${esc(i.texto)}</p>`).join('')}<p class="ev4-ctx">${esc(ev.contexto)} ${esc(ev.ressalva)}</p><p class="ev4-fonte">Fonte: ${esc(ev.fonte)}.</p></div>
      <div class="valor-notas">${notas}</div>
    </div>
  </div>`;
    const sub = numerico
      ? `Natureza do valor e referências de retorno por nível (${esc(M.rotulo || M.fonte || 'modelo de valor')}). São referências, não o ROI da escola.`
      : 'Natureza do valor por nível. Potencial qualitativo, sem estimativa financeira.';
    return pagina(conteudo, { secao: 'Potencial de valor', titulo: 'O que cada nível costuma gerar de valor', subtitulo: sub, tipo: 'valor' });
  }

  function prioridades() {
    const dc = ES.dimensoes;
    const empP = empatesTexto([empates(dc, rec.prioridades.map((p) => p.dimensao), (c) => dc[c] < V.escala.corteRecomendacao)]);
    const conteudo = rec.prioridades.length
      ? `
  <div class="prios prios--${rec.prioridades.length}">${rec.prioridades.map((p, i) => cartaoPrioridade(p, i)).join('')}</div>
  <div class="salva"><b>Salvaguardas.</b> ${salvaguardas(rec)}</div>
  <p class="nota">${empP ? `Empate de médias: ${empP}; o desempate segue a ordem dos códigos. ` : ''}As recomendações são hipóteses a validar com a escola e não provam que uma prática esteja ausente. ${notaAlgoritmo}</p>`
      : '<p class="vazio">Sem prioridades calculadas para esta escola.</p>';
    return pagina(conteudo, {
      secao: 'Próximos passos',
      titulo: 'Prioridades sugeridas para a escola',
      subtitulo: `Calculadas sobre ${ES.n === 1 ? 'a única resposta' : `as ${ES.n} respostas`} da escola. Horizontes são sugestões, não prazos.`,
      tipo: 'prioridades',
    });
  }

  function notas() {
    const v = V.versoes || {};
    const b = v.benchmarks || {};
    const itens = [['questionário', v.questionario], ['pontuação', v.pontuacao], ['catálogo de práticas', v.praticas], ['recomendação', v.recomendacao], ['benchmark Brasil', b.br], ['referência EUA', b.eua], ['modelo de valor', v.roi]];
    const presentes = itens.filter(([, x]) => x).map(([r, x]) => `${r} <code>${esc(x)}</code>`);
    const ausentes = itens.filter(([, x]) => !x).map(([r]) => r);
    const retrato = dh ? ` <b>Dados até</b> ${dh.dia}, ${dh.hora}${parcial ? '; sessão ainda aberta, resultados parciais' : ''}.` : '';
    // Sem a revisão do agregado (vai só para a auditoria): ela conta recálculos
    // da sessão inteira e, sem comparação, ajudaria a estimar o n de outra escola.
    const geradoTxt = gerado ? ` <b>Relatório gerado em</b> ${gerado.dia}, ${gerado.hora} (modelo do relatório <code>${VERSAO_RELATORIO_ESCOLA}</code>).` : '';
    const refsRoi = numerico && M.referencias && M.referencias.length ? M.referencias : null;
    const privacidade = `<h3>Privacidade</h3>
      <ul class="notas"><li>O relatório traz só os resultados desta escola${D ? ' e a média das demais escolas da sessão, juntas' : ''}. Nenhuma outra escola aparece por nome, código ou resultado próprio, e não há nome nem e-mail de quem respondeu. Em escola com poucas respostas, os números podem refletir as percepções de uma única pessoa.</li></ul>
      <p class="versoes-linha"><b>Versões congeladas na sessão:</b> ${presentes.join(' · ')}${ausentes.length ? ` · sem ${juntarE(ausentes)}` : ''}.${retrato}${geradoTxt}</p>`;
    const metodologia = `<h3>Notas metodológicas</h3>
      <ul class="notas">${V.notas.metodologia.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
      <p class="interp">${esc(V.notas.interpretacao)}</p>`;
    const conteudo = refsRoi
      ? `
  <div class="notas-pag">
    <div>${metodologia}${privacidade}</div>
    <div>
      <h3>Referências de retorno usadas pelo modelo</h3>
      <table class="refs"><thead><tr><th>Programa</th><th>Contexto</th><th>Retorno por R$${NBSP}1</th><th>Fonte</th></tr></thead>
      <tbody>${refsRoi.map((r) => `<tr><td>${esc(r.programa)}</td><td>${esc(r.contexto)}</td><td>${esc(r.retorno)}</td><td>${esc(r.fonte)}</td></tr>`).join('')}</tbody></table>
      <p class="nota">Estudos de outros programas e organizações, citados pelo modelo como referência; não são resultados da Caixa.</p>
    </div>
  </div>`
      : `
  <div class="notas-pag">
    <div>${metodologia}</div>
    <div>${privacidade}</div>
  </div>`;
    return pagina(conteudo, { secao: 'Notas', titulo: 'Como ler estes resultados', subtitulo: 'Limites do diagnóstico, privacidade, fontes e versões.', tipo: 'notas' });
  }

  // ------------------------------------------------------------ montagem
  const paginas = [capa(), resumo(), modelo(), benchmark(), dimensoes(), valor(), prioridades(), notas()];
  const total = paginas.length;
  const numeroDe = (tipo) => paginas.findIndex((f) => f.tipo === tipo) + 1;
  const corpo = paginas
    .map((f, i) => f(i + 1, total))
    .join('\n')
    .replace(RE_REF, (_, tipo) => String(numeroDe(tipo)));
  const tituloDoc = ['Relatório da escola', ES.rotulo, V.sessao.titulo, data].filter(Boolean).map((x) => esc(x)).join(' — ');
  return {
    paginas: total,
    porPagina: {},
    versao: VERSAO_RELATORIO_ESCOLA,
    html: documentoHtml({ titulo: tituloDoc, corpo, recursos }),
  };
}

module.exports = { gerarHtmlEscola, VERSAO_RELATORIO_ESCOLA };
