"use strict";

/**
 * Papéis, escopo de sessão e rate limit.
 *
 * Regra de ouro: o navegador nunca decide permissão. Toda callable de admin
 * chama papelDe() e confere a ação na tabela PERMISSOES; ninguém (nem admin)
 * recebe respostas individuais por aqui.
 */

const { adminUids, COL, POLITICA } = require("./config");
const { db, erro, MSG } = require("./util");

const PAPEIS = ["admin", "palestrante", "suporte"];

/**
 * → { papel, sessoes, origem } ou null.
 * Admin de partida vem do parâmetro CAIXA_ADMIN_UIDS e dispensa documento;
 * os demais vêm de caixa_papeis/{uid} ativo.
 */
async function papelDe(uid, opts = {}) {
  if (!uid || typeof uid !== "string") return null;
  const admins = opts.adminUids || adminUids();
  if (admins.includes(uid)) return { papel: "admin", sessoes: ["*"], origem: "parametro" };
  const banco = opts.db || db();
  const snap = await banco.collection(COL.papeis).doc(uid).get();
  if (!snap.exists) return null;
  const d = snap.data() || {};
  if (d.ativo !== true || !PAPEIS.includes(d.papel)) return null;
  const sessoes = Array.isArray(d.sessoes) ? d.sessoes.filter((s) => typeof s === "string") : [];
  return { papel: d.papel, sessoes, origem: "documento" };
}

/** Admin vê tudo; os demais só as sessões listadas (ou "*"). */
function temEscopo(info, sessaoId) {
  if (!info) return false;
  if (info.papel === "admin") return true;
  const s = info.sessoes || [];
  return s.includes("*") || (!!sessaoId && s.includes(sessaoId));
}

/**
 * Tabela de permissões do caixaAdmin (DESIGN §6.3). "*" = qualquer usuário
 * logado, mesmo sem papel (só a ação "eu", para a tela mostrar o UID).
 */
const PERMISSOES = {
  eu: ["*"],
  "sementes.garantir": ["admin"],
  "config.obter": ["admin"],
  "config.salvar": ["admin"],
  "sessoes.listar": ["admin", "palestrante", "suporte"],
  "sessoes.obter": ["admin", "palestrante", "suporte"],
  "sessoes.criar": ["admin"],
  "sessoes.salvar": ["admin"],
  "sessoes.checklist": ["admin"],
  "sessoes.transicionar": ["admin"],
  "sessoes.duplicar": ["admin"],
  "sessoes.testeDestinatarios": ["admin"],
  "sessoes.atualizarRoi": ["admin"],
  "sessoes.excluir": ["admin"],
  "escolas.listar": ["admin"],
  "escolas.salvar": ["admin"],
  "escolas.importarPrevia": ["admin"],
  "escolas.importarConfirmar": ["admin"],
  "escolas.retirarFicticias": ["admin"],
  "benchmarks.listar": ["admin"],
  "benchmarks.criarVersao": ["admin"],
  "roi.listar": ["admin"],
  "roi.criarVersao": ["admin"],
  "roi.alterarStatus": ["admin"],
  "roi.publicar": ["admin"],
  "papeis.listar": ["admin"],
  "papeis.salvar": ["admin"],
  "painel.modo": ["admin", "palestrante"],
  "apresentacao.criar": ["admin", "palestrante"],
  "apresentacao.listar": ["admin", "palestrante"],
  "apresentacao.revogar": ["admin", "palestrante"],
  "envios.resumo": ["admin", "suporte"],
  "envios.cancelar": ["admin", "suporte"],
  "envios.reenviar": ["admin", "suporte"],
  "envios.pausa": ["admin"],
  "envios.teste": ["admin"],
  "envios.statusMail": ["admin"],
  "suporte.buscar": ["admin", "suporte"],
  "suporte.corrigirContato": ["admin", "suporte"],
  "submissoes.invalidar": ["admin"],
  "submissoes.invalidarJanela": ["admin"],
  "titulares.excluir": ["admin"],
  "exportar.csv": ["admin"],
  // Relatório em PDF: atendido só pela função caixaRelatorio (admin.js,
  // ACOES_RELATORIO), com o mesmo papel do CSV.
  "exportar.pdf": ["admin"],
  "historico.listar": ["admin"],
  "historico.comparar": ["admin"],
  "auditoria.listar": ["admin"],
};

function acaoExiste(acao) {
  return typeof acao === "string" && Object.prototype.hasOwnProperty.call(PERMISSOES, acao);
}

function permitido(acao, papel) {
  if (!acaoExiste(acao)) return false;
  const lista = PERMISSOES[acao];
  if (lista.includes("*")) return true;
  return !!papel && lista.includes(papel);
}

// ---------------------------------------------------------------------------
// Rate limit: janela deslizante aproximada (contador da janela atual + parte
// proporcional da anterior). Memória O(1) por chave, o que importa quando um
// evento tem centenas de tokens ativos na mesma instância.
// ---------------------------------------------------------------------------

class LimitadorJanela {
  constructor({ limite, janelaMs = POLITICA.janelaMs, maxChaves = 50000 } = {}) {
    this.limite = limite;
    this.janelaMs = janelaMs;
    this.maxChaves = maxChaves;
    this.mapa = new Map();
  }

  /** true se a chamada pode seguir (e já a contabiliza). */
  permitir(chave, agora = Date.now()) {
    const janela = Math.floor(agora / this.janelaMs);
    let e = this.mapa.get(chave);
    if (!e || e.janela < janela - 1) {
      e = { janela, atual: 0, anterior: 0 };
    } else if (e.janela === janela - 1) {
      e = { janela, atual: 0, anterior: e.atual };
    }
    const decorrido = (agora % this.janelaMs) / this.janelaMs;
    const estimado = e.anterior * (1 - decorrido) + e.atual;
    if (estimado + 1 > this.limite) {
      this.mapa.set(chave, e);
      return false;
    }
    e.atual += 1;
    this.mapa.set(chave, e);
    if (this.mapa.size > this.maxChaves) this.varrer(agora);
    return true;
  }

  varrer(agora = Date.now()) {
    const janela = Math.floor(agora / this.janelaMs);
    for (const [k, e] of this.mapa) if (e.janela < janela - 1) this.mapa.delete(k);
    // Se ainda estiver cheio (ataque com chaves novas), descarta os mais antigos:
    // melhor perder contagem do que estourar a memória da instância.
    if (this.mapa.size > this.maxChaves) {
      const excesso = this.mapa.size - this.maxChaves;
      let i = 0;
      for (const k of this.mapa.keys()) {
        if (i++ >= excesso) break;
        this.mapa.delete(k);
      }
    }
  }
}

const limitadorIp = new LimitadorJanela({ limite: POLITICA.limiteIpPorMin });
// Criação de rascunho: limite próprio, do tamanho de uma sala cheia atrás do
// mesmo IP (Wi-Fi do evento, proxy corporativo). Ver POLITICA.
const limitadorIpCadastro = new LimitadorJanela({ limite: POLITICA.limiteIpCadastroPorMin });
const limitadorToken = new LimitadorJanela({ limite: POLITICA.limiteTokenPorMin });

/**
 * IP do cliente. No Cloud Run o front-end do Google ACRESCENTA o IP real ao
 * fim do X-Forwarded-For; o início do cabeçalho pode ter sido forjado pelo
 * cliente, por isso usamos o último item.
 */
function ipDe(rawRequest) {
  const h = rawRequest && rawRequest.headers ? rawRequest.headers["x-forwarded-for"] : null;
  if (h) {
    const partes = String(h)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (partes.length) return partes[partes.length - 1];
  }
  return (rawRequest && (rawRequest.ip || (rawRequest.socket && rawRequest.socket.remoteAddress))) || "desconhecido";
}

function exigirLimiteIp(request) {
  if (!limitadorIp.permitir(`ip:${ipDe(request && request.rawRequest)}`)) {
    throw erro("resource-exhausted", MSG.limite);
  }
}

function exigirLimiteIpCadastro(request) {
  if (!limitadorIpCadastro.permitir(`ipc:${ipDe(request && request.rawRequest)}`)) {
    throw erro("resource-exhausted", MSG.limite);
  }
}

/** Limite por token (recebe o hash, nunca o token em claro). */
function exigirLimiteToken(hash) {
  if (!limitadorToken.permitir(`tk:${hash}`)) throw erro("resource-exhausted", MSG.limite);
}

module.exports = {
  PAPEIS,
  papelDe,
  temEscopo,
  PERMISSOES,
  acaoExiste,
  permitido,
  LimitadorJanela,
  limitadorIp,
  limitadorIpCadastro,
  limitadorToken,
  ipDe,
  exigirLimiteIp,
  exigirLimiteIpCadastro,
  exigirLimiteToken,
};
