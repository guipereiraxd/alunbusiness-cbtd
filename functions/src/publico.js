"use strict";

/**
 * Callables públicas (sem login) da jornada do participante.
 *
 * Contrato de silêncio: nada que sai daqui pode mencionar o que acontece
 * depois do envio. As respostas trazem só o necessário para a tela atual
 * (sessão, escolas, perguntas sem pontos, rascunho) e, ao concluir, uma
 * referência opaca. Pontos, nível e qualquer etapa posterior ficam no banco.
 *
 * Todas as mensagens de erro são genéricas: não confirmam se um e-mail já
 * respondeu nem revelam respostas de ninguém (PRD RF-04 e §14).
 */

const logger = require("firebase-functions/logger");
const { COL, POLITICA, marcaCaixaDisponivel } = require("./config");
const { outrasPorUltimo } = require("./conteudo/escolas");
const {
  db,
  erro,
  MSG,
  agoraTs,
  ms,
  ts,
  refOpaca,
  novoId,
  codigoCertificado,
  embaralhar,
  normalizarEspacos,
  slugValido,
  lerConfig,
  lerSessao,
  FieldValue,
} = require("./util");
const cripto = require("./cripto");
const { exigirLimiteIp, exigirLimiteIpCadastro, exigirLimiteToken } = require("./seguranca");
const { TEMPLATE_CERTIFICADO } = require("./config");
const { pendenciasEnvioDemo } = require("./prontidao");

const conteudoQ = require("./conteudo/questionario");
const { AVISO_PRIVACIDADE } = require("./conteudo/aviso");
const { pontuar, obterRegra } = require("./motor/pontuacao");

// ---------------------------------------------------------------------------
// Auxiliares puros (testáveis sem banco).
// ---------------------------------------------------------------------------

/** Ordem embaralhada por pergunta e por tentativa (PRD RF-03). */
function montarOrdem(questionarioVersao) {
  const base = conteudoQ.opcoesPorPergunta(questionarioVersao);
  if (!base) return null;
  const ordem = {};
  for (const [codigo, ids] of Object.entries(base)) ordem[codigo] = embaralhar(ids);
  return ordem;
}

/**
 * Valida seleções PARCIAIS (rascunho): cada chave é pergunta da versão e cada
 * valor é opção daquela pergunta (ou null para limpar). Rejeita o objeto todo
 * se algo não bater — entrada adulterada não é "meio aceita".
 */
function validarSelecoesParciais(questionarioVersao, selecoes) {
  if (selecoes == null) return { ok: true, valor: null };
  if (typeof selecoes !== "object" || Array.isArray(selecoes)) return { ok: false };
  const base = conteudoQ.opcoesPorPergunta(questionarioVersao);
  if (!base) return { ok: false };
  const out = {};
  for (const chave of Object.keys(selecoes)) {
    if (!Object.prototype.hasOwnProperty.call(base, chave)) return { ok: false };
    const v = selecoes[chave];
    if (v === null) {
      out[chave] = null;
      continue;
    }
    if (typeof v !== "string" || !base[chave].includes(v)) return { ok: false };
    out[chave] = v;
  }
  return { ok: true, valor: out };
}

function escolaDaSessao(sessao, escolaId) {
  if (typeof escolaId !== "string") return null;
  return (sessao.escolas || []).find((e) => e && e.id === escolaId) || null;
}

function motivoIndisponivel(sessao) {
  return sessao && sessao.status === "encerrada" ? "encerrada" : "indisponivel";
}

function erroSessaoFechada(sessao) {
  const motivo = motivoIndisponivel(sessao);
  return erro("failed-precondition", motivo === "encerrada" ? MSG.encerrada : MSG.indisponivel, { motivo });
}

function validarContato({ nome, email, escolaId }, sessao) {
  if (!cripto.validarNome(nome)) throw erro("invalid-argument", "Informe seu nome completo (2 a 150 caracteres).", { campo: "nome" });
  if (!cripto.validarEmail(email)) throw erro("invalid-argument", "Informe um e-mail válido.", { campo: "email" });
  if (!escolaDaSessao(sessao, escolaId)) throw erro("invalid-argument", "Selecione sua escola na lista.", { campo: "escola" });
  return {
    nome: normalizarEspacos(nome),
    // Guarda como digitado, sem espaços nas pontas nem caracteres invisíveis
    // de formato (que não entregam); a unicidade usa a forma normalizada.
    email: cripto.limparEmail(email),
    escolaId,
  };
}

function lerToken(dados) {
  const token = dados && dados.token;
  if (!cripto.tokenValido(token)) throw erro("not-found", MSG.naoEncontrado);
  const hash = cripto.hashToken(token);
  exigirLimiteToken(hash);
  return hash;
}

function rascunhoVivo(r, agoraMs) {
  return !!r && ms(r.expiraEm) != null && ms(r.expiraEm) > agoraMs;
}

// Cache curto da resposta pública: quando o QR aparece no telão, centenas de
// celulares abrem a landing no mesmo minuto.
const cachePublico = new Map();
const CACHE_PUBLICO_MAX = 500;
// Leitura em curso por chave: quem chega enquanto o banco é lido espera a
// mesma resposta, sem nova leitura e sem gastar o limite por IP.
const leiturasPublicas = new Map();

// ---------------------------------------------------------------------------
// caixaSessaoPublica({ slug? })
// ---------------------------------------------------------------------------

async function sessaoPublica(request) {
  const dados = request.data || {};
  const slug = typeof dados.slug === "string" ? dados.slug.trim().toLowerCase() : "";
  const indisponivel = { disponivel: false, motivo: "indisponivel" };
  if (slug && !slugValido(slug)) return indisponivel;

  // O cache vem ANTES do rate limit: a resposta é pública e igual para todos,
  // e a sala inteira (atrás do mesmo IP no Wi-Fi do evento) abre a landing e
  // o diagnóstico no mesmo minuto. Só a falta de cache, que lê o banco,
  // conta no limite por IP; slugs variados nunca caem no cache e seguem
  // limitados.
  const chave = slug || "__padrao__";
  const emCache = cachePublico.get(chave);
  if (emCache && Date.now() - emCache.em < POLITICA.cachePublicoMs) return emCache.valor;
  const emCurso = leiturasPublicas.get(chave);
  if (emCurso) return emCurso;
  exigirLimiteIp(request);

  const leitura = lerSessaoPublica(slug, chave).finally(() => leiturasPublicas.delete(chave));
  leiturasPublicas.set(chave, leitura);
  return leitura;
}

async function lerSessaoPublica(slug, chave) {
  const indisponivel = { disponivel: false, motivo: "indisponivel" };
  let sessaoId = null;
  if (slug) {
    const s = await db().collection(COL.slugs).doc(slug).get();
    sessaoId = s.exists ? s.get("sessaoId") : null;
  } else {
    sessaoId = (await lerConfig()).sessaoPadrao || null;
  }
  const sessao = sessaoId ? await lerSessao(sessaoId) : null;

  let valor;
  if (!sessao) {
    valor = indisponivel;
  } else if (sessao.status === "encerrada") {
    valor = { disponivel: false, motivo: "encerrada", sessao: { id: sessao.id, slug: sessao.slug, titulo: sessao.titulo } };
  } else if (sessao.status !== "aberta") {
    valor = indisponivel;
  } else {
    const versao = sessao.versoes && sessao.versoes.questionario;
    const q = conteudoQ.paraPublico(versao);
    if (!q) {
      logger.error("Sessão aberta com questionário desconhecido", { sessaoId: sessao.id, versao });
      valor = indisponivel;
    } else {
      // Ordem alfabética, com "Outras" sempre por último.
      const escolas = (sessao.escolas || [])
        .map((e) => ({ id: e.id, rotulo: e.rotulo }))
        .sort((a, b) => outrasPorUltimo(a, b) || a.rotulo.localeCompare(b.rotulo, "pt-BR", { sensitivity: "base", numeric: true }));
      valor = {
        disponivel: true,
        sessao: { id: sessao.id, slug: sessao.slug, titulo: sessao.titulo },
        escolas,
        questionario: {
          versao: q.id,
          // A instrução é a da versão congelada na sessão, não a da versão
          // atual: quem responde a uma sessão aberta antes de um instrumento
          // novo continua lendo o texto que valia quando ela abriu.
          instrucao: q.instrucao,
          textoCadastro: conteudoQ.TEXTO_CADASTRO,
          // Remapeia campo a campo: garante que nada além de id/texto saia,
          // mesmo que o conteúdo ganhe campos internos no futuro.
          perguntas: q.perguntas.map((p) => ({
            codigo: p.codigo,
            titulo: p.titulo,
            enunciado: p.enunciado,
            opcoes: p.opcoes.map((o) => ({ id: o.id, texto: o.texto })),
          })),
        },
        aviso: { versao: AVISO_PRIVACIDADE.versao, curto: AVISO_PRIVACIDADE.curto },
      };
    }
  }
  if (cachePublico.size >= CACHE_PUBLICO_MAX) {
    // Slugs inexistentes também entram no cache: sem varrer, um curioso
    // girando slugs faria o mapa crescer sem fim.
    const agora = Date.now();
    for (const [k, v] of cachePublico) if (agora - v.em >= POLITICA.cachePublicoMs) cachePublico.delete(k);
    if (cachePublico.size >= CACHE_PUBLICO_MAX) cachePublico.clear();
  }
  cachePublico.set(chave, { em: Date.now(), valor });
  return valor;
}

// ---------------------------------------------------------------------------
// caixaRascunhoCriar({ sessaoId, nome, email, escolaId, avisoVersao, ciencia })
// ---------------------------------------------------------------------------

async function rascunhoCriar(request) {
  exigirLimiteIpCadastro(request);
  const d = request.data || {};
  const sessao = await lerSessao(d.sessaoId);
  if (!sessao || sessao.status !== "aberta") throw erroSessaoFechada(sessao);

  const contato = validarContato({ nome: d.nome, email: d.email, escolaId: d.escolaId }, sessao);
  if (d.avisoVersao !== AVISO_PRIVACIDADE.versao) {
    throw erro("invalid-argument", "O aviso de privacidade foi atualizado. Recarregue a página.", { campo: "aviso" });
  }
  if (d.ciencia !== true) {
    throw erro("invalid-argument", "Confirme a ciência do aviso de privacidade.", { campo: "ciencia" });
  }

  const ordem = montarOrdem(sessao.versoes && sessao.versoes.questionario);
  if (!ordem) throw erro("unavailable", MSG.servico);

  // Não consultamos se o e-mail já respondeu: isso permitiria enumerar quem
  // participou. A unicidade é decidida só no envio final, em transação.
  const token = cripto.novoToken();
  const agora = agoraTs();
  await db()
    .collection(COL.rascunhos)
    .doc(cripto.hashToken(token))
    .create({
      sessaoId: sessao.id,
      escolaId: contato.escolaId,
      contato: cripto.cifrarJson({ nome: contato.nome, email: contato.email }),
      avisoVersao: AVISO_PRIVACIDADE.versao,
      cienciaEm: agora,
      ordem,
      selecoes: {},
      versao: 1,
      finalizado: false,
      submissaoId: null,
      criadoEm: agora,
      atualizadoEm: agora,
      expiraEm: ts(ms(agora) + POLITICA.rascunhoDias * 24 * 3600 * 1000),
    });
  return { token, ordem, selecoes: {}, versao: 1 };
}

// ---------------------------------------------------------------------------
// caixaRascunhoObter({ token })
// ---------------------------------------------------------------------------

async function rascunhoObter(request) {
  const hash = lerToken(request.data);
  const snap = await db().collection(COL.rascunhos).doc(hash).get();
  const r = snap.exists ? snap.data() : null;
  if (!rascunhoVivo(r, Date.now())) throw erro("not-found", MSG.naoEncontrado);
  const sessao = await lerSessao(r.sessaoId);
  let contato = null;
  if (r.contato) {
    try {
      contato = cripto.decifrarJson(r.contato);
    } catch (e) {
      logger.error("Falha ao decifrar contato do rascunho", { erro: e.message });
      throw erro("unavailable", MSG.servico);
    }
  }
  return {
    sessaoId: r.sessaoId,
    slug: sessao ? sessao.slug : null,
    contato,
    escolaId: r.escolaId,
    ordem: r.ordem || {},
    selecoes: r.selecoes || {},
    versao: r.versao,
    finalizado: !!r.finalizado,
  };
}

// ---------------------------------------------------------------------------
// caixaRascunhoSalvar({ token, versao, selecoes?, contato?:{nome,email,escolaId} })
// ---------------------------------------------------------------------------

async function rascunhoSalvar(request) {
  const d = request.data || {};
  const hash = lerToken(d);
  const versaoCliente = Number(d.versao);
  if (!Number.isInteger(versaoCliente) || versaoCliente < 1) throw erro("invalid-argument", MSG.invalido, { campo: "versao" });

  const ref = db().collection(COL.rascunhos).doc(hash);
  const resultado = await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const r = snap.exists ? snap.data() : null;
    if (!rascunhoVivo(r, Date.now())) return { erro: "nao_encontrado" };
    if (r.finalizado) return { erro: "finalizado" };

    // Sessão lida fora do lock da transação: salvar rascunho não precisa
    // serializar com o admin; o envio final é que confere o status de novo.
    const sessao = await lerSessao(r.sessaoId);
    if (!sessao || sessao.status !== "aberta") return { erro: "fechada", sessao };

    if (r.versao !== versaoCliente) {
      return { erro: "conflito", versao: r.versao, selecoes: r.selecoes || {} };
    }

    const versaoQ = sessao.versoes && sessao.versoes.questionario;
    const sel = validarSelecoesParciais(versaoQ, d.selecoes);
    if (!sel.ok) return { erro: "selecoes" };

    const atualizacao = { versao: r.versao + 1, atualizadoEm: agoraTs() };
    if (sel.valor) {
      // Mescla: o cliente pode mandar só a pergunta que mudou ou o mapa todo.
      const novas = { ...(r.selecoes || {}) };
      for (const [k, v] of Object.entries(sel.valor)) {
        if (v === null) delete novas[k];
        else novas[k] = v;
      }
      atualizacao.selecoes = novas;
    }
    if (d.contato != null) {
      if (typeof d.contato !== "object") return { erro: "contato" };
      const c = validarContato(d.contato, sessao); // lança invalid-argument específico
      atualizacao.contato = cripto.cifrarJson({ nome: c.nome, email: c.email });
      atualizacao.escolaId = c.escolaId;
    }
    tx.update(ref, atualizacao);
    return { versao: atualizacao.versao };
  });

  if (resultado.erro === "nao_encontrado") throw erro("not-found", MSG.naoEncontrado);
  if (resultado.erro === "finalizado") {
    throw erro("failed-precondition", "Este diagnóstico já foi concluído.", { motivo: "finalizado" });
  }
  if (resultado.erro === "fechada") throw erroSessaoFechada(resultado.sessao);
  if (resultado.erro === "conflito") {
    throw erro("aborted", MSG.conflito, { versao: resultado.versao, selecoes: resultado.selecoes });
  }
  if (resultado.erro) throw erro("invalid-argument", MSG.invalido, { campo: resultado.erro === "contato" ? "contato" : "respostas" });
  return { versao: resultado.versao };
}

// ---------------------------------------------------------------------------
// caixaEnviar({ token, chave })
// Transação única: participante (unicidade) + submissão + job de entrega +
// fechamento do rascunho. Ou tudo, ou nada (PRD §13).
// ---------------------------------------------------------------------------

async function enviar(request) {
  const d = request.data || {};
  const hash = lerToken(d);
  const chave = d.chave == null ? null : d.chave;
  if (chave !== null && (typeof chave !== "string" || chave.length < 1 || chave.length > 128)) {
    throw erro("invalid-argument", MSG.invalido, { campo: "chave" });
  }

  const banco = db();
  const rascRef = banco.collection(COL.rascunhos).doc(hash);

  const resultado = await banco.runTransaction(async (tx) => {
    const rSnap = await tx.get(rascRef);
    const r = rSnap.exists ? rSnap.data() : null;
    if (!r) return { erro: "nao_encontrado" };
    // Idempotência: o token identifica a tentativa; repetir devolve o original.
    if (r.finalizado) return { ref: r.ref };
    if (!rascunhoVivo(r, Date.now())) return { erro: "nao_encontrado" };

    const sessao = await lerSessao(r.sessaoId, tx);
    if (!sessao || sessao.status !== "aberta") return { erro: "fechada", sessao };
    if (!escolaDaSessao(sessao, r.escolaId)) return { erro: "escola" };
    const versoes = sessao.versoes || {};
    // Pontua com a regra CONGELADA na sessão, seja ou não a atual: uma
    // sessão aberta em pont-v1 conclui em pont-v1 depois que a pont-v2
    // passa a ser a das sessões novas. Só um id que o código não registra é
    // recusado: nunca pontuar com regra diferente da congelada.
    const regra = obterRegra(versoes.pontuacao);
    if (!regra) return { erro: "versao" };

    const p = pontuar(versoes.questionario, r.selecoes || {}, regra);
    if (!p.ok) return { erro: p.erro };

    let contato;
    try {
      contato = cripto.decifrarJson(r.contato);
    } catch (e) {
      return { erro: "contato" };
    }
    const hmac = cripto.hmacEmail(contato.email);
    const sessaoRef = banco.collection(COL.sessoes).doc(sessao.id);
    const partRef = sessaoRef.collection("participantes").doc(hmac);
    const pSnap = await tx.get(partRef);
    if (pSnap.exists) return { erro: "duplicado" };

    // --- só escritas daqui para baixo (regra das transações do Firestore) ---
    const agora = agoraTs();
    const subId = novoId("sub");
    const ref = refOpaca();

    tx.create(partRef, {
      nome: cripto.cifrar(contato.nome),
      email: cripto.cifrar(contato.email),
      avisoVersao: r.avisoVersao || null,
      cienciaEm: r.cienciaEm || null,
      submissaoId: subId,
      criadoEm: agora,
    });
    tx.create(sessaoRef.collection("submissoes").doc(subId), {
      escolaId: r.escolaId,
      participanteId: hmac,
      questionarioVersao: versoes.questionario,
      pontuacaoVersao: versoes.pontuacao,
      respostas: p.respostas,
      // total: soma simples dos pontos (10 a 40), em toda sessão.
      // totalPesos: soma com os pesos da regra (17 a 68 na pont-v2); só
      // existe quando a regra tem pesos, para a submissão de uma sessão
      // pont-v1 continuar com exatamente os campos de sempre (nela, a soma
      // com pesos é o próprio total).
      // nivel: o da regra congelada; a agregação o respeita.
      total: p.total,
      ...(regra.comPesos ? { totalPesos: p.totalPesos } : {}),
      nivel: p.nivel,
      enviadoEm: agora,
      // Hora de COMMIT (não do relógio da instância): o painel usa o maior
      // atualizadoEm para saber se o snapshot está velho, e só a hora de
      // commit garante que uma submissão ainda não vista terá hora maior.
      atualizadoEm: FieldValue().serverTimestamp(),
      valida: true,
      motivoInvalidacao: null,
    });

    const cert = sessao.certificado || {};
    const teste = (sessao.teste && sessao.teste.destinatariosHmac) || [];
    // Sessão demo só gera entrega para destinatários de teste autorizados:
    // dado de teste nunca chega a uma pessoa real por acidente. E só com o
    // item "Certificado configurado e testado" (e o assunto) cumprido: desde
    // 09/12/2026 a demonstração abre sem ele, e a trava fica aqui e no
    // worker (mesma regra do checklist, em src/prontidao.js). Sem envio
    // criado, quem concluiu não recebe depois, como com o envio desligado.
    const demoLiberada = teste.includes(hmac) && pendenciasEnvioDemo(sessao, marcaCaixaDisponivel()).length === 0;
    const geraEnvio = cert.ativo === true && (sessao.demo !== true || demoLiberada);
    if (geraEnvio) {
      const atraso = Number.isFinite(cert.atrasoMinutos) ? cert.atrasoMinutos : POLITICA.atrasoCertificadoPadraoMin;
      const vence = ts(ms(agora) + atraso * 60 * 1000);
      tx.create(banco.collection(COL.envios).doc(subId), {
        sessaoId: sessao.id,
        submissaoId: subId,
        participanteId: hmac,
        codigo: codigoCertificado(),
        status: "scheduled",
        venceEm: vence,
        tentativa: 1,
        cicloInicio: 1,
        reivindicacoes: 0,
        leaseAte: null,
        leaseId: null,
        filaVence: vence,
        mailDocId: null,
        messageId: null,
        erro: null,
        templateVersao: TEMPLATE_CERTIFICADO,
        reenvioManual: false,
        criadoEm: agora,
        enviadoEm: null,
        aceitoEm: null,
        historico: [{ em: agora, de: null, para: "scheduled", nota: "criado na submissão" }],
      });
    }

    tx.update(rascRef, {
      finalizado: true,
      submissaoId: subId,
      ref,
      chaveEnvio: chave,
      contato: FieldValue().delete(),
      selecoes: FieldValue().delete(),
      atualizadoEm: agora,
    });
    return { ref };
  });

  switch (resultado.erro) {
    case undefined:
      return { concluido: true, ref: resultado.ref };
    case "nao_encontrado":
      throw erro("not-found", MSG.naoEncontrado);
    case "fechada":
      throw erroSessaoFechada(resultado.sessao);
    case "escola":
      throw erro("invalid-argument", "Selecione sua escola na lista.", { campo: "escola" });
    case "incompleto":
      throw erro("invalid-argument", "Responda todas as perguntas antes de enviar.", { campo: "respostas" });
    case "opcao_invalida":
      throw erro("invalid-argument", MSG.invalido, { campo: "respostas" });
    case "duplicado":
      throw erro("already-exists", MSG.duplicado);
    default:
      // versao / contato / versao_desconhecida: problema nosso, não do participante.
      logger.error("Envio recusado por inconsistência interna", { motivo: resultado.erro });
      throw erro("unavailable", MSG.servico);
  }
}

module.exports = {
  sessaoPublica,
  rascunhoCriar,
  rascunhoObter,
  rascunhoSalvar,
  enviar,
  // para testes
  montarOrdem,
  validarSelecoesParciais,
  _cachePublico: cachePublico,
};
