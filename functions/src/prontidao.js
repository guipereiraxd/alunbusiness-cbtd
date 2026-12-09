"use strict";

/**
 * Prontidão do certificado: o que falta para o certificado poder sair.
 *
 * Uma regra só, em funções puras, para quatro lugares: o checklist de
 * abertura e a regra A15 de sessoes.salvar (admin.js), a criação do envio na
 * conclusão (publico.js) e o worker no momento do envio (envios.js). Fica
 * num módulo próprio porque admin.js já importa envios.js: se envios.js
 * importasse admin.js, a dependência seria circular.
 *
 * Nada aqui lê o banco nem o disco: quem chama informa se o arquivo oficial
 * da marca está no deploy (config.marcaCaixaDisponivel()).
 */

const { ms } = require("./util");

/** O envio de teste conta só com data de verdade; mudar o conteúdo testado o zera (A04). */
function testeValido(v) {
  return Number.isFinite(ms(v));
}

function assuntoDefinido(sessao) {
  return !!((sessao && sessao.email) || {}).assunto;
}

/**
 * O que falta no item "Certificado configurado e testado". `marcaDisponivel`
 * é o resultado de marcaCaixaDisponivel() (arquivo oficial da marca Caixa no
 * deploy). A sessão de demonstração dispensa o arquivo e pode sair com o
 * marcador, como no envio de teste; o resto vale para todas.
 */
function pendenciasCertificado(sessao, marcaDisponivel) {
  const c = (sessao && sessao.certificado) || {};
  const faltam = [];
  if (!c.titulo) faltam.push("título");
  if (!c.dataTexto) faltam.push("data por extenso");
  if (c.marcaAprovada !== true) faltam.push("aprovação de uso das marcas");
  // Aprovação sem o arquivo oficial no deploy faria o PDF sair com o
  // marcador "marca oficial pendente" (só admitido em demonstração).
  if ((sessao || {}).demo !== true && marcaDisponivel !== true) {
    faltam.push("arquivo oficial da marca Caixa no deploy (functions/assets/marca/caixa-oficial.png e novo deploy das funções)");
  }
  if (!testeValido(c.testeEnviadoEm)) faltam.push("envio de teste");
  return faltam;
}

/** Pendências para o certificado sair: o item do certificado e o assunto do e-mail. */
function pendenciasEnvioCertificado(sessao, marcaDisponivel) {
  const faltam = pendenciasCertificado(sessao, marcaDisponivel);
  if (!assuntoDefinido(sessao)) faltam.push("assunto do e-mail");
  return faltam;
}

/**
 * Sessão de demonstração com o certificado ainda pendente (decisão de
 * 09/12/2026: a demonstração abre sem o item cumprido, para dar para testar o
 * diagnóstico antes de aprovar marca e fazer o envio de teste). A trava sai
 * da abertura e passa para o envio: enquanto houver pendência, nenhum
 * certificado de demonstração sai, nem para destinatário de teste. Sessão
 * real devolve sempre [] aqui, porque nela quem barra continua sendo o
 * checklist e a A15.
 */
function pendenciasEnvioDemo(sessao, marcaDisponivel) {
  if (!sessao || sessao.demo !== true) return [];
  return pendenciasEnvioCertificado(sessao, marcaDisponivel);
}

/** Nota do histórico do envio cancelado pelo worker (envios.js). */
const NOTA_DEMO_PENDENTE = "certificado de demonstração sem configuração testada";

module.exports = {
  testeValido,
  assuntoDefinido,
  pendenciasCertificado,
  pendenciasEnvioCertificado,
  pendenciasEnvioDemo,
  NOTA_DEMO_PENDENTE,
};
