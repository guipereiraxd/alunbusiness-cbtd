'use strict';

// Gerador do relatório consolidado da sessão (PRD RF-07, "Exportação PDF de
// relatório consolidado com gráficos, notas e recomendações"). Recebe a
// VISAO (o mesmo objeto do painel e do telão) e devolve um HTML A4 paisagem
// pronto para imprimir. Não calcula nada por conta própria: números, níveis,
// destaques, recomendações e faixas vêm da VISAO; aqui só se escolhe o que
// mostrar e como escrever.
//
// A régua também vem da VISAO: cortes, faixas de média por nível, pesos das
// dimensões e o limite das recomendações saem de VISAO.escala (a regra de
// pontuação congelada na sessão) e de VISAO.dimensoes.colunas[].peso. O
// mesmo modelo de relatório descreve a pont-v1 e a pont-v2 conforme a
// sessão; nenhum corte fica escrito aqui.
//
// Nasceu do mock-up aprovado em 10/12/2026 (mesmo layout, mesmo CSS); a
// versão do modelo do relatório (VERSAO_RELATORIO) sai na página de notas e
// na auditoria, para um PDF já entregue poder ser reproduzido.
//
// opções:
//  ajustes   vem do laço de medição (medicao.js, proximosAjustes): se uma
//            página transborda, o laço reduz a capacidade da tabela por
//            página (porPagina.escolas / porPagina.mapa) ou adensa e, no
//            limite, divide a ficha da escola (fichas[chave] = 1 densa, 2+
//            dividida). O gerador continua puro.
//  recursos  { fontes: {400,500,600,700: url}, logoAlun: url, logoCaixa: url
//            ou null }. O renderizador (pdf.js) passa data: URIs; sem logo
//            da Caixa (marca não aprovada na sessão), o topo leva só a Alun.
//  retratoEm momento dos dados (ISO): o encerramento da coleta, ou a hora da
//            geração quando a sessão ainda está aberta. Padrão: V.atualizadoEm.
//
// Todo texto que vem de fora do código (títulos, nomes de escola, rótulos de
// benchmark, unidade, período e premissas do modelo de ROI, digitados no
// admin) passa por esc(): o HTML é renderizado num Chrome no servidor.

const { mediaExibicao, nivelDaMedia } = require('../motor/pontuacao');
const { ESCOLA_OUTRAS_ID } = require('../conteudo/escolas');
const {
  NBSP, esc, finito, dec, pctN, pct, juntarE, plural, dataExtenso, RAMPA, TINTA_SOBRE, SERIE, SERIE_CURTA,
  TRI_A, TRI_V, ESCOLAS_POR_PAGINA, MARCA_PAG_VALOR, faixaTxt, roiPctTxt, difPP, linhasTexto, paginar,
  POR_EXTENSO, pessoasAbaixoDe, quantas, kit, documentoHtml
} = require('./comum');

// rel-v2 (11/12/2026): fontes dos benchmarks nomeadas, sem o asterisco da
// referência EUA nem a menção ao modelo anterior.
const VERSAO_RELATORIO = 'rel-v2';

function gerarHtml(V, { ajustes = {}, recursos = {}, retratoEm = null } = {}) {
  // Régua, níveis, barras, chips e cartões: comum.js (kit), os mesmos do
  // relatório da escola.
  const {
    marcas, E, REGRA, med, ESC_MIN, ESC_MAX, COM_PESOS, pesoTxt, N, TITULO_Q, COLUNA_Q, CODIGOS, M, numerico,
    nominal, data, limiteAmostra, qTitulo, parcial, demo, dh, gerado, nQ, faixaQ, nivelChip, barraDistribuicao,
    barraMedia, reguaEscala, legendaNiveis, legMarcador, empates, empatesTexto, gruposEmpate,
    destaquesVisiveis, prioridadesEmTexto, valorEmTexto, PREMISSAS, retratoCurto, criarPagina, paginaModelo,
    salvaguardas, cartaoPrioridade, notaAlgoritmo
  } = kit(V, { recursos, retratoEm });
  const ESCOLAS = V.escolas.filter((e) => e.status === 'elegivel');
  const nEscolas = ESCOLAS.length;
  const P = V.pulso;
  const caixaRec = V.recomendacoes && V.recomendacoes.caixa;
  const caixaRoi = V.roi && V.roi.caixa;
  const serieCaixa = V.benchmark.series.find((s) => s.id === 'caixa');
  const seriesOk = V.benchmark.series.filter((s) => Array.isArray(s.percentuais));
  const ag = V.benchmark.agrupado;
  const temRef = (id) => seriesOk.some((s) => s.id === id) && ag && finito(ag.baixo[id]);
  const rotuloDe = Object.fromEntries(V.escolas.map((e) => [e.chave, e.rotulo]));
  const semDados = !P.respostas || !P.nivel || !serieCaixa || !Array.isArray(serieCaixa.percentuais) || !caixaRec || !caixaRoi;
  // "Outras" agrupa escolas diversas: no modo nominal fica nas tabelas e no
  // mapa, sem ficha própria. No anônimo nada a distingue (dar ou tirar a
  // ficha de um código revelaria qual código é o grupo), então todas as
  // escolas com respostas têm ficha.
  const ESCOLAS_FICHA = ESCOLAS.filter((e) => !(nominal && e.chave === ESCOLA_OUTRAS_ID));
  const porPagina = { escolas: (ajustes.porPagina || {}).escolas ?? ESCOLAS_POR_PAGINA, mapa: (ajustes.porPagina || {}).mapa ?? ESCOLAS_POR_PAGINA };
  const nivelFicha = (chave) => (ajustes.fichas || {})[chave] || 0;

  // Escolas em texto: no anônimo, "Escola A" / "Escolas A, C e F"; no
  // nominal, os nomes cadastrados separados por ponto e vírgula (os próprios
  // nomes já têm vírgula e "e").
  const nomesEscolas = (lista) => {
    if (!lista.length) return '';
    if (!nominal) return `${lista.length === 1 ? 'Escola' : 'Escolas'}${NBSP}${juntarE(lista.map((e) => esc(e.chave)))}`;
    return lista.map((e) => esc(e.rotulo)).join('; ');
  };
  const chipEscola = (chave) => `<span class="chip-esc">${esc(chave)}</span>`;

  // ------------------------------------------------------------ páginas
  // Cada página é uma função (número, total) → HTML; a numeração sai no fim,
  // quando já se sabe quantas páginas há.

  const rodapeTxt = [
    'Diagnóstico de Maturidade em Educação Corporativa · Relatório consolidado',
    data ? `Sessão de ${data}${retratoCurto ? `, ${retratoCurto}` : ''}` : retratoCurto,
    parcial ? 'resultados parciais' : null,
    demo ? 'sessão de demonstração' : null,
    nominal ? 'Escolas pelo nome (modo nominal)' : 'Escolas por código (modo anônimo)',
  ].filter(Boolean).join(' · ');

  const pagina = criarPagina(rodapeTxt);

  function capa() {
    const quando = data ? `${data}${retratoCurto ? `, ${retratoCurto}` : ''}` : retratoCurto;
    const meta = [
      quando,
      P.respostas ? plural(P.respostas, 'resposta válida', 'respostas válidas') : 'nenhuma resposta válida',
      nEscolas ? plural(nEscolas, 'escola temática', 'escolas temáticas') : null,
    ].filter(Boolean).join(' · ');
    const estados = [
      parcial ? '<p class="capa-estado"><b>Resultados parciais.</b> A sessão ainda não estava encerrada quando este relatório foi gerado.</p>' : '',
      demo ? '<p class="capa-estado"><b>Sessão de demonstração.</b> Os dados são fictícios.</p>' : '',
    ].join('');
    const f = () => `<section class="pag capa" data-tipo="capa">
  <div class="capa-planos"><i class="p1"></i><i class="p2"></i><i class="p3"></i></div>
  ${marcas('capa-marcas')}
  <div class="capa-texto">
    <p class="kicker">Relatório consolidado da sessão</p>
    <h1>Diagnóstico de Maturidade em Educação Corporativa</h1>
    <p class="capa-sessao">${esc(V.sessao.titulo || '')}</p>
    <p class="capa-meta">${meta}</p>
    ${estados}
  </div>
  <div></div>
  <p class="capa-real">Realização Alun Business · ${esc(V.modeloMaturidade.fonte)}</p>
</section>`;
    f.tipo = 'capa';
    return f;
  }

  // Sessão sem nenhuma resposta válida: o relatório diz isso e não inventa
  // médias, níveis nem recomendações.
  function semRespostas() {
    const conf = V.escolas.map((e) => `<li>${esc(e.rotulo)}</li>`).join('');
    const conteudo = `
  <div class="sem-dados">
    <p>Não há respostas válidas nesta sessão. Por isso o relatório não traz médias, níveis, comparações nem recomendações.</p>
    ${conf ? `<h3>Escolas configuradas</h3><ul class="notas">${conf}</ul>` : ''}
  </div>`;
    return pagina(conteudo, { secao: 'Resumo executivo', titulo: 'Sessão sem respostas válidas', subtitulo: 'Nada a consolidar até agora.', tipo: 'resumo' });
  }

  function resumo() {
    const d = V.dimensoes.destaquesCaixa;
    const dims = V.dimensoes.caixa;
    const dv = destaquesVisiveis(dims, d);
    const listaQ = (cs) => juntarE(cs.map((c) => `${qTitulo(c)} (${med(dims[c])})`));
    const porNivel = [4, 3, 2, 1].map((n) => ({ n, escolas: ESCOLAS.filter((e) => e.nivel === n) })).filter((x) => x.escolas.length);
    // Com muitas escolas ou nomes longos, só as contagens (lista na página 5).
    const listar = nominal ? nEscolas <= 6 && ESCOLAS.reduce((s, e) => s + String(e.rotulo).length, 0) <= 240 : nEscolas <= 10;
    const partesNivel = porNivel.map((x, i) => {
      const qtd = i === 0 ? plural(x.escolas.length, 'escola', 'escolas') : String(x.escolas.length);
      return `<b>${qtd} no nível ${x.n}</b>${listar ? ` (${nomesEscolas(x.escolas)})` : ''}`;
    });
    let amplitude = '';
    if (nEscolas >= 2) {
      const ms = ESCOLAS.map((e) => ({ e, m: mediaExibicao(e.media, REGRA) }));
      const min = Math.min(...ms.map((x) => x.m));
      const max = Math.max(...ms.map((x) => x.m));
      const todasLimitadas = ESCOLAS.every((e) => e.amostraLimitada);
      if (max - min < 1e-9) amplitude = ` Todas as escolas têm média ${dec(min)}.`;
      else {
        const quem = (lista) => (nominal && lista.length > 1 ? plural(lista.length, 'escola', 'escolas') : nomesEscolas(lista));
        const lo = ms.filter((x) => x.m - min < 1e-9).map((x) => x.e);
        const hi = ms.filter((x) => max - x.m < 1e-9).map((x) => x.e);
        amplitude = ` As médias das escolas vão de ${dec(min)} (${quem(lo)}) a ${dec(max)} (${quem(hi)}).`;
        const limLo = lo.some((e) => e.amostraLimitada);
        const limHi = hi.some((e) => e.amostraLimitada);
        if (!todasLimitadas && (limLo || limHi)) amplitude += ` Há escola com amostra limitada ${limLo && limHi ? 'nas duas pontas' : limLo ? 'na menor média' : 'na maior média'}.`;
      }
      if (todasLimitadas) amplitude += ` Todas as escolas têm amostra limitada (menos de ${limiteAmostra} respostas).`;
    }
    const leituras = [
      `<b>Na percepção dos participantes, a Caixa está no nível ${P.nivel}, ${esc(N[P.nivel].nome)}</b>: ${COM_PESOS ? 'média com pesos' : 'média'} ${med(P.media)} de ${ESC_MAX}, com ${plural(P.respostas, 'resposta', 'respostas')} de ${plural(nEscolas, 'escola', 'escolas')}. O nível descreve como as pessoas percebem a educação corporativa da Caixa hoje; não é auditoria.`,
    ];
    if (ag && finito(ag.baixo.caixa)) {
      const refs = [['br', 'na amostra Brasil'], ['eua', 'na referência EUA']]
        .filter(([id]) => temRef(id))
        .map(([id, r], i) => (i === 0 ? `${r} são ${pct(ag.baixo[id])}` : `${r}, ${pct(ag.baixo[id])}`));
      leituras.push(`<b>${pct(ag.baixo.caixa)} das pessoas ficaram nos níveis 1 e 2.</b>${refs.length ? ` ${juntarE(refs).replace(/^./, (c) => c.toUpperCase())} (comparação contextual; fontes na página 4).` : ''}`);
    }
    const partesD = [
      dv.fortes.length ? `<b>Mais fortes:</b> ${listaQ(dv.fortes)}.` : null,
      dv.frageis.length ? `<b>Mais frágeis:</b> ${listaQ(dv.frageis)}.` : null,
    ].filter(Boolean);
    if (!partesD.length) partesD.push('<b>Sem destaques:</b> as médias das dimensões estão empatadas.');
    const empC = empatesTexto(gruposEmpate(dims, d, caixaRec.prioridades));
    if (empC) partesD.push(`<span class="empate">Empate de médias: ${empC}; nos destaques e nas prioridades, o desempate segue a ordem dos códigos.</span>`);
    leituras.push(partesD.join(' '));
    leituras.push(`<span data-item="niveis">${juntarE(partesNivel)}${listar ? '' : ' (lista por escola na página 5)'}.${amplitude}</span>`);
    if (caixaRec.prioridades.length) leituras.push(`<b>Próximo passo sugerido:</b> ${prioridadesEmTexto(caixaRec.prioridades)}.`);
    leituras.push(`<b>Potencial de valor:</b> ${valorEmTexto(caixaRoi)}. ${numerico ? 'São referências do modelo de valor, não resultado da Caixa.' : `${esc(M.aviso)}.`}`);

    const mi = P.mediaIgualitaria;
    const limitadas = ESCOLAS.filter((e) => e.amostraLimitada).length;
    const kpi3 = mi
      ? `<div class="kpi"><p class="kpi-rot">Média das escolas com respostas</p><p class="kpi-num kpi-num--m">${med(mi.valor)}</p><p class="kpi-nota">Peso igual por escola, em ${plural(mi.escolas, 'escola', 'escolas')}, qualquer que seja o número de respostas.</p></div>`
      : `<div class="kpi"><p class="kpi-rot">Escolas com amostra limitada</p><p class="kpi-num kpi-num--m">${limitadas}</p><p class="kpi-nota">Menos de ${limiteAmostra} respostas.</p></div>`;
    const kpiVar = P.respostas >= 2 && finito(P.desvioPadrao)
      ? `<p class="kpi-num kpi-num--m">${dec(P.desvioPadrao)}</p><p class="kpi-nota">Desvio padrão das médias individuais, na escala de ${ESC_MIN} a ${ESC_MAX}.</p>`
      : '<p class="kpi-num kpi-num--m">—</p><p class="kpi-nota">Precisa de ao menos 2 respostas.</p>';
    const notasPe = [
      temRef('br') || temRef('eua')
        ? `Benchmarks: ${seriesOk.filter((s) => s.id !== 'caixa' && temRef(s.id)).map((s) => esc(s.rotulo)).join('; ')}. A comparação é contextual (página 4).`
        : null,
    ].filter(Boolean);
    const conteudo = `
  <div class="resumo">
    <div class="kpis">
      <div class="kpi kpi--destaque">
        <p class="kpi-rot">Maturidade média da Caixa</p>
        <p class="kpi-num">${med(P.media)}<small> de ${ESC_MAX}</small></p>
        ${nivelChip(P.nivel, ` · ${esc(N[P.nivel].nome)}`)}
        <div class="kpi-escala">${barraMedia(P.media, { neutro: true })}${reguaEscala()}</div>
        <p class="kpi-nota">${COM_PESOS ? 'Média com pesos de todas as respostas (cada pessoa conta uma vez). Pesos das dimensões na página 3.' : 'Média de todas as respostas (cada pessoa conta uma vez).'}</p>
      </div>
      <div class="kpi-grade">
        <div class="kpi"><p class="kpi-rot">Respostas válidas</p><p class="kpi-num kpi-num--m">${P.respostas}</p></div>
        <div class="kpi"><p class="kpi-rot">Escolas com respostas</p><p class="kpi-num kpi-num--m">${P.escolasComRespostas}<small> de ${P.escolasConfiguradas}</small></p></div>
        ${kpi3}
        <div class="kpi"><p class="kpi-rot">Variação entre as pessoas</p>${kpiVar}</div>
      </div>
    </div>
    <div class="leituras">
      <h2>Principais leituras</h2>
      <ol>${leituras.map((l) => `<li>${l}</li>`).join('')}</ol>
      <h3>Distribuição das pessoas por nível (Caixa)</h3>
      ${barraDistribuicao(serieCaixa.percentuais, { alta: true })}
      ${legendaNiveis(serieCaixa.percentuais)}
      <p class="nota">${P.respostas === 1 ? 'Nível da média da única pessoa que respondeu.' : `Percentual das ${P.respostas} pessoas, pelo nível da média de cada uma.`}</p>
      ${notasPe.length ? `<p class="nota nota--pe">${notasPe.join(' ')}</p>` : ''}
    </div>
  </div>`;
    return pagina(conteudo, { secao: 'Resumo executivo', titulo: 'Onde os participantes situam a Caixa hoje', subtitulo: 'Percepções dos representantes das escolas temáticas presentes na sessão.', tipo: 'resumo' });
  }

  const modelo = () => paginaModelo(pagina, 'A média de uma escola considera todas as respostas dela; a da Caixa, todas as respostas da sessão.');

  function benchmark() {
    const series = seriesOk;
    const refsOk = series.filter((s) => s.id !== 'caixa');
    const max = Math.max(...series.flatMap((s) => s.percentuais));
    // O teto é múltiplo do passo, para a última linha da grade ser o teto.
    const passo = max > 60 ? 20 : 10;
    const teto = Math.max(10, Math.ceil(max / passo) * passo);
    const grade = [];
    for (let v = 0; v <= teto; v += passo) grade.push(v);
    const grupos = [0, 1, 2, 3]
      .map(
        (i) => `<div class="cg">
      <div class="cg-cols">${series
        .map(
          (s) => `<div class="cg-col"><div class="cg-barra" data-pct="${s.percentuais[i]}" style="height:${(s.percentuais[i] / teto) * 100}%;background:${SERIE[s.id]}"><span class="cg-val">${pct(s.percentuais[i])}</span></div></div>`,
        )
        .join('')}</div>
      <div class="cg-rot"><b>Nível ${i + 1}</b><span>${esc(N[i + 1].nome)}</span></div>
    </div>`,
      )
      .join('');
    const gradeHtml = grade.map((v) => `<span class="cg-linha" style="bottom:${(v / teto) * 100}%"><span>${v}%</span></span>`).join('');
    const temAg = (s) => ag && finito(ag.baixo[s.id]) && finito(ag.alto[s.id]);
    const linhaAg = (s) =>
      `<div class="ag-linha"><span class="ag-rot"><i style="background:${SERIE[s.id]}"></i>${esc(s.rotulo)}</span>
      <div class="ag-barra">${ag.baixo[s.id] > 0 ? `<div class="ag-baixo" style="flex:${ag.baixo[s.id]} 1 0"><span>${pct(ag.baixo[s.id])}</span></div>` : ''}${ag.alto[s.id] > 0 ? `<div class="ag-alto" style="flex:${ag.alto[s.id]} 1 0"><span>${pct(ag.alto[s.id])}</span></div>` : ''}</div></div>`;
    const comp = [
      temRef('br') ? `${difPP(pctN(ag.alto.caixa) - pctN(ag.alto.br))} da amostra Brasil (${pct(ag.alto.br)})` : null,
      temRef('eua') ? `${difPP(pctN(ag.alto.caixa) - pctN(ag.alto.eua))} da referência EUA (${pct(ag.alto.eua)})` : null,
    ].filter(Boolean);
    const faltam = V.benchmark.series.filter((s) => !Array.isArray(s.percentuais)).map((s) => esc(s.rotulo));
    const conteudo = `
  <div class="bench">
    <div class="bench-graf">
      <div class="legenda legenda--series">${series.map((s) => `<span><i style="background:${SERIE[s.id]}"></i>${esc(s.rotulo)}${s.id === 'caixa' ? ` (${plural(s.n, 'pessoa', 'pessoas')})` : ''}</span>`).join('')}</div>
      <div class="cg-area" data-teto="${teto}"><div class="cg-grade">${gradeHtml}</div>${grupos}</div>
    </div>
    <div class="bench-lado">
      <h3>Níveis 1 e 2 × níveis 3 e 4</h3>
      <div class="ag-cab"><span><i class="ag-i ag-i--baixo"></i>Níveis 1 + 2</span><span><i class="ag-i ag-i--alto"></i>Níveis 3 + 4</span></div>
      ${series.filter(temAg).map(linhaAg).join('')}
      ${ag && finito(ag.alto.caixa) ? `<p class="leitura">A Caixa tem ${pct(ag.alto.caixa)} das pessoas nos níveis 3 e 4${comp.length ? `: ${juntarE(comp)}` : ''}.</p>` : ''}
      ${faltam.length ? `<p class="nota">Sem dados nesta sessão: ${juntarE(faltam)}.</p>` : ''}
      <h3>Como ler</h3>
      <ul class="notas">${V.benchmark.notas.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
    </div>
  </div>`;
    const titulo = refsOk.length ? series.map((s) => SERIE_CURTA[s.id] || s.rotulo).join(' × ') : 'Distribuição da Caixa por nível';
    const sub = refsOk.length
      ? `Distribuição das pessoas por nível, comparada com ${refsOk.length > 1 ? 'as referências do Brasil e dos EUA' : refsOk[0].id === 'br' ? 'a referência do Brasil' : 'a referência dos EUA'}.`
      : 'Distribuição das pessoas por nível. Não há referências nesta sessão.';
    return pagina(conteudo, { secao: 'Benchmark', titulo, subtitulo: sub, tipo: 'benchmark' });
  }

  const sufixoParte = (i, total) => (total > 1 ? ` (${i + 1}/${total})` : '');

  // Peso de cada escola nas tabelas, em linhas-padrão (medidas no Chrome:
  // 14,5 mm na tabela por escola, 10,1 mm no mapa, com nome de até 2 linhas).
  // Nomes que quebram em mais linhas pesam mais; cabem ~32 caracteres por
  // linha nas duas colunas do modo nominal. O laço de medição corrige o que
  // a estimativa errar.
  const pesoTabela = (e) => {
    if (!nominal) return 1;
    const alt = 5.5 + linhasTexto(e.rotulo, 32) * 3.94 + (e.amostraLimitada ? 4.4 : 0);
    return Math.max(1, alt / 14.5);
  };
  const pesoMapa = (e) => {
    if (!nominal) return 1;
    const alt = linhasTexto(`${e.rotulo}${e.amostraLimitada ? ' †' : ''}`, 32) * 3.36 + 4.1;
    return Math.max(1, alt / 10.1);
  };

  function escolas() {
    const destaquesTxt = (medias, d) => {
      const v = destaquesVisiveis(medias, d);
      if (!v.fortes.length && !v.frageis.length) return '<span>sem destaque (empate)</span>';
      return `${v.fortes.length ? `<span>${TRI_A} ${v.fortes.map(esc).join(' · ')}</span>` : ''}${v.frageis.length ? `<span>${TRI_V} ${v.frageis.map(esc).join(' · ')}</span>` : ''}`;
    };
    const linhaEscola = (e) => {
      if (e.status !== 'elegivel') return `<tr><td class="esc-nome">${esc(e.rotulo)}</td><td colspan="5" class="vazio">Sem respostas</td></tr>`;
      const selo = e.amostraLimitada ? '<span class="selo-amostra">amostra limitada</span>' : '';
      return `<tr>
        <td class="esc-nome">${esc(e.rotulo)}${selo}</td>
        <td class="num">${e.n}</td>
        <td class="esc-media"><div class="media-linha">${barraMedia(e.media, { marcador: P.media })}<b>${med(e.media)}</b></div></td>
        <td>${nivelChip(e.nivel)}<span class="nivel-nome">${esc(N[e.nivel].nome)}</span></td>
        <td class="esc-dist">${barraDistribuicao(e.distribuicao.percentuais)}</td>
        <td class="esc-dest">${destaquesTxt(e.dimensoes, e.destaques)}</td>
      </tr>`;
    };
    const linhaCaixa = `<tr class="linha-caixa"><td class="esc-nome">Caixa (todas as respostas)</td><td class="num">${P.respostas}</td>
        <td class="esc-media"><div class="media-linha">${barraMedia(P.media)}<b>${med(P.media)}</b></div></td>
        <td>${nivelChip(P.nivel)}<span class="nivel-nome">${esc(N[P.nivel].nome)}</span></td>
        <td class="esc-dist">${barraDistribuicao(serieCaixa.percentuais)}</td>
        <td class="esc-dest">${destaquesTxt(V.dimensoes.caixa, V.dimensoes.destaquesCaixa)}</td></tr>`;
    const mi = P.mediaIgualitaria;
    // O motor põe "Outras" sempre por último (outrasPorUltimo); no anônimo a
    // ordem é só a do código.
    const comOutras = nominal && V.escolas.some((e) => e.chave === ESCOLA_OUTRAS_ID);
    const nota = `Escolas em ordem de ${nominal ? `nome${comOutras ? ', com “Outras” por último' : ''}` : 'código'}.${mi ? ` Média das escolas com respostas, com peso igual por escola: ${med(mi.valor)}.` : ''} O selo “amostra limitada” marca escolas com menos de ${limiteAmostra} respostas: os números podem refletir a percepção de ${pessoasAbaixoDe(limiteAmostra)}. Diferenças pequenas entre médias não são evidência robusta; considere o número de respostas e a distribuição. ${COM_PESOS ? 'Nomes e pesos das dimensões' : 'Nomes das dimensões'} na página 3.`;
    const partes = paginar(V.escolas, pesoTabela, porPagina.escolas);
    return partes.map((parte, i) =>
      pagina(
        `
  <table class="tab-escolas${nominal ? ' tab-escolas--nominal' : ''}">
    <thead><tr><th>Escola</th><th class="num">Respostas</th><th class="esc-media">Média de ${ESC_MIN} a ${ESC_MAX} ${legMarcador(`média Caixa ${med(P.media)}`)}</th><th>Nível</th><th>Pessoas por nível</th><th>Mais fortes ${TRI_A} · mais frágeis ${TRI_V}</th></tr>
    <tr class="tr-regua"><th></th><th></th><th class="esc-media">${reguaEscala()}</th><th></th><th></th><th></th></tr></thead>
    <tbody>${parte.map(linhaEscola).join('')}${linhaCaixa}</tbody>
  </table>
  ${legendaNiveis()}
  <p class="nota">${nota}</p>`,
        { secao: 'Maturidade por escola', titulo: `Cada escola na mesma régua${sufixoParte(i, partes.length)}`, subtitulo: `Média de ${ESC_MIN} a ${ESC_MAX}, nível e distribuição das pessoas por nível.`, tipo: 'escolas', ajuste: 'escolas' },
      ),
    );
  }

  function dimensoes() {
    const dc = V.dimensoes.caixa;
    const celula = (m) => {
      const nivel = nivelDaMedia(m, REGRA);
      return `<td class="hm-cel" style="background:${RAMPA[nivel - 1]};color:${TINTA_SOBRE[nivel - 1]}">${med(m)}</td>`;
    };
    const linha = (e) =>
      `<tr><th class="hm-esc">${esc(e.rotulo)}${e.amostraLimitada ? `${NBSP}<span class="ast">†</span>` : ''}<small>${plural(e.n, 'resposta', 'respostas')}</small></th>${CODIGOS.map((c) => celula(e.dimensoes[c])).join('')}<td class="hm-media"><b>${med(e.media)}</b></td></tr>`;
    const d = V.dimensoes.destaquesCaixa;
    const dv = destaquesVisiveis(dc, d);
    const item = (c) => `<li><b>${esc(c)}</b> ${esc(TITULO_Q[c])}<span>${med(dc[c])}</span></li>`;
    const lista = (cs) => (cs.length ? cs.map(item).join('') : '<li class="vazio">Médias empatadas; sem destaque.</li>');
    const empC = empatesTexto(gruposEmpate(dc, d, caixaRec.prioridades));
    const partes = paginar(ESCOLAS, pesoMapa, porPagina.mapa);
    return partes.map((parte, i) =>
      pagina(
        `
  <table class="heatmap${nominal ? ' heatmap--nominal' : ''}">
    <thead><tr><th></th>${CODIGOS.map((c) => `<th class="hm-q"><b>${esc(c)}${COM_PESOS ? ` <i class="hm-peso">${pesoTxt(COLUNA_Q[c])}</i>` : ''}</b><span>${esc(TITULO_Q[c])}</span></th>`).join('')}<th class="hm-q hm-q--media"><b>Média</b><span>${COM_PESOS ? 'geral, com pesos' : 'geral'}</span></th></tr></thead>
    <tbody>${parte.map(linha).join('')}
      <tr class="hm-caixa"><th class="hm-esc">Caixa<small>${plural(P.respostas, 'resposta', 'respostas')}</small></th>${CODIGOS.map((c) => celula(dc[c])).join('')}<td class="hm-media"><b>${med(P.media)}</b></td></tr>
    </tbody>
  </table>
  ${legendaNiveis()}
  <div class="hm-pe">
    <div class="hm-lado"><h3>${TRI_A} Mais fortes na Caixa</h3><ul class="dest">${lista(dv.fortes)}</ul></div>
    <div class="hm-lado"><h3>${TRI_V} Mais frágeis na Caixa</h3><ul class="dest">${lista(dv.frageis)}</ul></div>
    <p class="nota">Cada célula é a média da dimensão naquela escola, colorida pelo nível correspondente.${COM_PESOS ? ` A média geral usa o peso indicado em cada dimensão; por isso não é a média simples das ${POR_EXTENSO[nQ] || nQ} células.` : ''} Destaques: as duas maiores e as três menores médias da Caixa; em empate, vale a ordem dos códigos (${faixaQ}).${empC ? ` Empate de médias na Caixa: ${empC}.` : ''} Diferenças de poucos centésimos não são evidência robusta. † Amostra limitada (menos de ${limiteAmostra} respostas).</p>
  </div>`,
        { secao: 'Dimensões', titulo: `Mapa de calor das ${nQ} dimensões${sufixoParte(i, partes.length)}`, subtitulo: 'Onde cada escola é mais forte e mais frágil.', tipo: 'mapa', ajuste: 'mapa' },
      ),
    );
  }

  function valor() {
    const est = V.roi.estagios;
    const ev = V.modeloMaturidade.evidenciasNivel4;
    // Escolas de cada nível: códigos em chips no anônimo; no nominal, os
    // nomes em linhas (ou a contagem, quando são muitos ou longos).
    const escolasDoNivel = (chaves) => {
      if (!chaves.length) return '<span class="sem">nenhuma escola</span>';
      if (!nominal) return chaves.map(chipEscola).join('');
      const nomes = chaves.map((c) => rotuloDe[c]);
      if (nomes.length <= 3 && nomes.join('').length <= 110) return nomes.map((n) => `<span class="vd-nome">${esc(n)}</span>`).join('');
      return `<span class="vd-nome">${plural(nomes.length, 'escola', 'escolas')}; nomes na página 5</span>`;
    };
    const cols = est
      .map((s) => {
        const aqui = s.nivel === P.nivel;
        const fx = numerico ? faixaTxt(s.faixa) : null;
        const par = s.faixa && finito(s.faixa.min) && finito(s.faixa.max);
        const roiPct = fx ? roiPctTxt(s.faixa) : '';
        const blocoFaixa = fx
          ? `<p class="vd-rot">${par ? 'Faixa de referência' : 'Valor de referência'}</p><p class="vd-faixa">${fx}${roiPct ? `<small>${roiPct}</small>` : ''}${s.faixa.rotuloCalculadora ? `<small class="vd-calc">Na calculadora: “${esc(s.faixa.rotuloCalculadora)}” (nome anterior do nível)</small>` : ''}</p>`
          : '';
        return `<div class="vd vd--${s.nivel}${aqui ? ' vd--aqui' : ''}">
        ${aqui ? '<div class="aqui">Média da Caixa nesta sessão</div>' : ''}
        <div class="vd-cab" style="background:${RAMPA[s.nivel - 1]};color:${TINTA_SOBRE[s.nivel - 1]}"><b>${s.nivel}</b> ${esc(s.nome)}</div>
        <div class="vd-corpo">
          <p class="vd-rot">Natureza do valor</p><p class="vd-pot">${esc(s.potencial)}</p>
          <p class="vd-rot">Evidências típicas</p><p class="vd-ev">${esc(s.evidencias)}</p>
          ${blocoFaixa}
          <div class="vd-base"><p class="vd-rot">Escolas neste nível</p><p class="vd-escolas">${escolasDoNivel(s.escolas)}</p></div>
        </div>
      </div>`;
      })
      .join('');
    const fa = numerico ? faixaTxt(caixaRoi.faixaAtual) : null;
    const prox =
      typeof caixaRoi.proximo === 'string'
        ? `<p>Próximo passo: <b>${esc(caixaRoi.proximo.toLowerCase())}</b>. O nível 4 é o último da escala: não há faixa acima dele.</p>`
        : `<p>No nível ${caixaRoi.proximo.nivel}: <b>${esc(caixaRoi.proximo.potencial)}</b>${numerico && faixaTxt(caixaRoi.faixaProxima) ? ` (${faixaTxt(caixaRoi.faixaProxima)})` : ''}.</p>`;
    const notas = numerico
      ? `<p><b>Fonte:</b> ${esc(M.fonte || M.rotulo || 'modelo de valor publicado')}.${M.modeloOrigem ? ` ${esc(M.modeloOrigem)}.` : ''}</p>
        <p><b>Aviso:</b> ${esc(M.aviso)}</p>
        ${PREMISSAS ? `<p><b>Premissas:</b> ${PREMISSAS}</p>` : ''}
        ${M.referencias && M.referencias.length ? '<p>Referências de retorno usadas pelo modelo: na última página.</p>' : ''}`
      : `<p class="aviso-quali"><b>${esc(M.aviso)}.</b> O modelo de valor desta sessão não tem faixas numéricas publicadas; por isso este relatório mostra só a natureza do valor de cada nível.</p>
        <p>A natureza do valor de cada nível é qualitativa e não é causal: descreve o tipo de resultado que organizações nesse nível costumam demonstrar.</p>`;
    const conteudo = `
  <div class="valor">
    <div class="vd-escada${numerico ? '' : ' vd-escada--quali'}${P.nivel === 4 ? ' vd-escada--n4' : ''}">${cols}</div>
    <div class="valor-pe">
      <div class="valor-caixa">
        <h3>Para a Caixa</h3>
        <p>Na percepção dos participantes, nível ${caixaRoi.nivel}: <b>${esc(caixaRoi.valorAtual)}</b>${fa ? ` (${fa})` : ''}.</p>
        ${prox}
      </div>
      <div class="ev4"><p class="ev4-tit">${esc(ev.titulo)}</p>${ev.itens.map((i) => `<p><b>${esc(i.mult)}</b> ${esc(i.texto)}</p>`).join('')}<p class="ev4-ctx">${esc(ev.contexto)} ${esc(ev.ressalva)}</p><p class="ev4-fonte">Fonte: ${esc(ev.fonte)}.</p></div>
      <div class="valor-notas">${notas}</div>
    </div>
  </div>`;
    const sub = numerico
      ? `Natureza do valor e referências de retorno por nível (${esc(M.rotulo || M.fonte || 'modelo de valor')}). São referências, não o ROI da Caixa.`
      : 'Natureza do valor por nível. Potencial qualitativo, sem estimativa financeira.';
    return pagina(conteudo, { secao: 'Potencial de valor', titulo: 'O que cada nível costuma gerar de valor', subtitulo: sub, tipo: 'valor' });
  }

  function proximosPassos() {
    const dc = V.dimensoes.caixa;
    const empP = empatesTexto([empates(dc, caixaRec.prioridades.map((p) => p.dimensao), (c) => dc[c] < E.corteRecomendacao)]);
    const conteudo = caixaRec.prioridades.length
      ? `
  <div class="prios prios--${caixaRec.prioridades.length}">${caixaRec.prioridades.map((p, i) => cartaoPrioridade(p, i)).join('')}</div>
  <div class="salva"><b>Salvaguardas.</b> ${salvaguardas(caixaRec)}</div>
  <p class="nota">${empP ? `Empate de médias: ${empP}; o desempate segue a ordem dos códigos. ` : ''}As recomendações são hipóteses a validar com as escolas e não provam que uma prática esteja ausente. ${notaAlgoritmo}</p>`
      : '<p class="vazio">Sem prioridades calculadas para esta sessão.</p>';
    return pagina(conteudo, {
      secao: 'Próximos passos',
      titulo: 'Prioridades para a Caixa',
      subtitulo: `Calculadas sobre ${P.respostas === 1 ? 'a única resposta' : `as ${P.respostas} respostas`} da sessão. Horizontes são sugestões, não prazos.`,
      tipo: 'prioridades',
    });
  }

  function fichaEscola(e) {
    const rec = V.recomendacoes.porEscola[e.chave];
    const roi = V.roi.porEscola[e.chave];
    const dc = V.dimensoes.caixa;
    const dv = destaquesVisiveis(e.dimensoes, e.destaques);
    const nivelAj = nivelFicha(e.chave);
    const linhasPerfil = CODIGOS.map((c) => {
      const forte = dv.fortes.includes(c);
      const fragil = dv.frageis.includes(c);
      return `<div class="perfil-linha${forte ? ' is-forte' : ''}${fragil ? ' is-fragil' : ''}">
      <span class="perfil-q"><b>${c}</b> ${esc(TITULO_Q[c])}${forte ? ` ${TRI_A}` : ''}${fragil ? ` ${TRI_V}` : ''}</span>${COM_PESOS ? `<span class="perfil-peso">${pesoTxt(COLUNA_Q[c])}</span>` : ''}
      ${barraMedia(e.dimensoes[c], { marcador: dc[c], fina: true })}
      <span class="perfil-v">${med(e.dimensoes[c])}</span>
    </div>`;
    }).join('');
    const empTxt = empatesTexto(gruposEmpate(e.dimensoes, e.destaques, rec.prioridades));
    const notaEmpate = empTxt ? `<p class="nota nota--empate">Empate de médias: ${empTxt}. Nos destaques e nas prioridades, o desempate segue a ordem dos códigos.</p>` : '';
    const selo = e.amostraLimitada
      ? `<p class="aviso-amostra"><b>Amostra limitada:</b> ${e.n === 1 ? '1 resposta. Os números são as respostas de uma única pessoa' : `${e.n} respostas. Os números podem refletir a percepção de ${pessoasAbaixoDe(limiteAmostra)}`}; use como ponto de partida para a conversa com a escola, não como retrato.</p>`
      : '';
    const fa = numerico ? faixaTxt(roi.faixaAtual) : null;
    const prox =
      typeof roi.proximo === 'string'
        ? `<p><span class="vd-rot">Próximo passo</span>${esc(roi.proximo)}. O nível 4 é o último da escala.</p>`
        : `<p><span class="vd-rot">Nível ${roi.proximo.nivel}</span>${esc(roi.proximo.potencial)}${numerico && faixaTxt(roi.faixaProxima) ? ` (${faixaTxt(roi.faixaProxima)})` : ''}</p>`;
    const avisoValor = numerico
      ? `Referências do modelo de valor, não ROI obtido pela escola. Fonte${PREMISSAS ? ', premissas' : ''} e ressalvas na página ${MARCA_PAG_VALOR}.`
      : `${esc(M.aviso)}.`;
    // Com ajuste 2 ou mais, os últimos cartões vão para uma página de
    // continuação (o laço de medição só chega aqui se a ficha não couber).
    const k = rec.prioridades.length;
    const naFicha = nivelAj >= 2 && k > 1 ? Math.max(1, k - (nivelAj - 1)) : k;
    const resto = rec.prioridades.slice(naFicha);
    const direita = k
      ? `${rec.prioridades.slice(0, naFicha).map((p, i) => cartaoPrioridade(p, i, { compacto: true })).join('')}
      ${resto.length ? '<p class="continua">Continua na próxima página.</p>' : `<p class="salva salva--ficha"><b>Salvaguardas.</b> ${salvaguardas(rec)}</p>`}`
      : '<p class="vazio">Sem prioridades calculadas para esta escola.</p>';
    const conteudo = `
  <div class="ficha">
    <div class="ficha-esq">
      <div class="ficha-kpis">
        <div><p class="kpi-rot">Média</p><p class="kpi-num kpi-num--m">${med(e.media)}</p></div>
        <div><p class="kpi-rot">Nível</p><p>${nivelChip(e.nivel)}</p><p class="nivel-nome nivel-nome--b">${esc(N[e.nivel].nome)}</p></div>
        <div><p class="kpi-rot">Respostas</p><p class="kpi-num kpi-num--m">${e.n}</p></div>
        <div class="ficha-dist"><p class="kpi-rot">Pessoas por nível</p>${barraDistribuicao(e.distribuicao.percentuais)}</div>
      </div>
      ${selo}
      <div class="perfil${COM_PESOS ? ' perfil--pesos' : ''}">
        <div class="perfil-cab"><span>${COM_PESOS ? 'Média por dimensão e peso na média geral' : 'Média por dimensão'}</span>${legMarcador('média Caixa')}</div>
        <div class="perfil-linha perfil-linha--regua"><span class="perfil-q"></span>${COM_PESOS ? '<span class="perfil-peso"></span>' : ''}${reguaEscala()}<span class="perfil-v"></span></div>
        ${linhasPerfil}
      </div>
      ${legendaNiveis(null, true)}
      ${notaEmpate}
      <div class="ficha-valor">
        <p class="fv-tit">${numerico ? 'Valor de referência do nível (não é o resultado da escola)' : 'Natureza do valor do nível (não é o resultado da escola)'}</p>
        <div class="fv-cols"><p><span class="vd-rot">Nível ${roi.nivel} · hoje</span>${esc(roi.valorAtual)}${fa ? ` (${fa})` : ''}</p>${prox}</div>
        <p class="fv-aviso">${avisoValor}</p>
      </div>
    </div>
    <div class="ficha-dir">
      <h3>Prioridades sugeridas para a conversa com a escola</h3>
      ${direita}
    </div>
  </div>`;
    const subtitulo = `Perfil nas ${nQ} dimensões (${TRI_A} mais fortes, ${TRI_V} mais frágeis) e prioridades sugeridas: hipóteses a validar com a escola; horizontes são sugestões, não prazos.`;
    const paginas = [pagina(conteudo, { secao: 'Ficha da escola', titulo: e.rotulo, subtitulo, classe: nivelAj >= 1 ? 'pag--densa' : '', tipo: 'ficha', ajuste: `ficha:${e.chave}` })];
    if (resto.length) {
      paginas.push(pagina(`
  <div class="prios prios--cont">${resto.map((p, j) => cartaoPrioridade(p, naFicha + j)).join('')}</div>
  <div class="salva"><b>Salvaguardas.</b> ${salvaguardas(rec)}</div>`, { secao: 'Ficha da escola', titulo: `${e.rotulo}: prioridades (continuação)`, subtitulo: 'Hipóteses a validar com a escola; horizontes são sugestões, não prazos.', tipo: 'ficha', ajuste: `ficha:${e.chave}` }));
    }
    return paginas;
  }

  function notas() {
    const v = V.versoes || {};
    const b = v.benchmarks || {};
    const itens = [['questionário', v.questionario], ['pontuação', v.pontuacao], ['catálogo de práticas', v.praticas], ['recomendação', v.recomendacao], ['benchmark Brasil', b.br], ['referência EUA', b.eua], ['modelo de valor', v.roi]];
    const presentes = itens.filter(([, x]) => x).map(([r, x]) => `${r} <code>${esc(x)}</code>`);
    const ausentes = itens.filter(([, x]) => !x).map(([r]) => r);
    // "Dados até" é o encerramento da coleta (ou a geração, com a sessão
    // aberta); a revisão do agregado e o modelo do relatório são do momento
    // da geração: um agregado recalculado depois do encerramento (invalidação,
    // exclusão de titular) aparece com a revisão de quando o PDF foi gerado.
    const retrato = dh ? ` <b>Dados até</b> ${dh.dia}, ${dh.hora}${parcial ? '; sessão ainda aberta, resultados parciais' : ''}.` : '';
    const geradoTxt = gerado ? ` <b>Relatório gerado em</b> ${gerado.dia}, ${gerado.hora}${V.revisao != null ? `, com o agregado na revisão ${esc(V.revisao)}` : ''} (modelo do relatório <code>${VERSAO_RELATORIO}</code>).` : '';
    const refs = numerico && M.referencias && M.referencias.length ? M.referencias : null;
    const privacidade = `<h3>Privacidade</h3>
      <ul class="notas"><li>O relatório traz só resultados agregados por escola e da Caixa, sem nome nem e-mail de quem respondeu. Em escolas com poucas respostas, os números podem refletir as percepções de uma única pessoa.</li></ul>
      <p class="versoes-linha"><b>Versões congeladas na sessão:</b> ${presentes.join(' · ')}${ausentes.length ? ` · sem ${juntarE(ausentes)}` : ''}.${retrato}${geradoTxt}</p>`;
    const metodologia = `<h3>Notas metodológicas</h3>
      <ul class="notas">${V.notas.metodologia.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
      <p class="interp">${esc(V.notas.interpretacao)}</p>`;
    // Com a tabela de referências do modelo de valor, ela ocupa a coluna da
    // direita; sem ela, privacidade e versões vão para a direita, para a
    // página não ficar com uma coluna vazia.
    const conteudo = refs
      ? `
  <div class="notas-pag">
    <div>${metodologia}${privacidade}</div>
    <div>
      <h3>Referências de retorno usadas pelo modelo</h3>
      <table class="refs"><thead><tr><th>Programa</th><th>Contexto</th><th>Retorno por R$${NBSP}1</th><th>Fonte</th></tr></thead>
      <tbody>${refs.map((r) => `<tr><td>${esc(r.programa)}</td><td>${esc(r.contexto)}</td><td>${esc(r.retorno)}</td><td>${esc(r.fonte)}</td></tr>`).join('')}</tbody></table>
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
  const paginas = semDados
    ? [capa(), semRespostas(), notas()]
    : [capa(), resumo(), modelo(), benchmark(), ...escolas(), ...dimensoes(), valor(), proximosPassos(), ...ESCOLAS_FICHA.flatMap(fichaEscola), notas()];
  const total = paginas.length;
  const pagValor = paginas.findIndex((f) => f.tipo === 'valor') + 1;
  const corpo = paginas.map((f, i) => f(i + 1, total)).join('\n').split(MARCA_PAG_VALOR).join(String(pagValor));
  const tituloDoc = ['Relatório consolidado', V.sessao.titulo, data].filter(Boolean).map((x) => esc(x)).join(' — ');
  return {
    paginas: total,
    porPagina,
    versao: VERSAO_RELATORIO,
    html: documentoHtml({ titulo: tituloDoc, corpo, recursos }),
  };
}


module.exports = { gerarHtml, faixaTxt, dataExtenso, paginar, linhasTexto, pessoasAbaixoDe, VERSAO_RELATORIO };
