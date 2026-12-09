'use strict';

/**
 * Mensagem que acompanha o certificado (PRD §RF-10, DESIGN §8).
 *
 * Gera assunto, texto simples e HTML. O HTML é de propósito mínimo: tabelas e
 * estilos inline (o que os clientes de e-mail entendem), sem imagens, sem
 * links, sem fontes externas e sem pixel — nada que faça o cliente buscar algo
 * em servidor de terceiros, o que também evita qualquer forma de rastreamento.
 * O certificado vai como anexo; quem monta o documento da coleção `mail` é o
 * worker de envios.
 */

const ASSUNTO_PADRAO = 'Um agradecimento especial pela sua participação!';
// Assinatura = o que vem DEPOIS de "Um abraço," (nome e organização). Se a
// configuração da sessão já trouxer o fecho completo, ele é respeitado.
const ASSINATURA_PADRAO = 'Guilherme\nAlun Business';
const FECHO = 'Um abraço,';

const PARAGRAFOS = [
  'Obrigado por participar da nossa reflexão sobre a evolução da educação corporativa na Caixa. '
    + 'A sua contribuição ajuda a transformar o diagnóstico em oportunidades concretas de '
    + 'desenvolvimento e geração de valor.',
  'Como forma de agradecimento, preparamos um certificado de participação personalizado, '
    + 'que segue anexo a este e-mail.',
  'Foi um prazer compartilhar esse momento com você.',
];

const MAPA_HTML = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escaparHtml(valor) {
  return String(valor).replace(/[&<>"']/g, (c) => MAPA_HTML[c]);
}

/** Uma linha: NFC, sem controles (CR/LF incluídos, contra injeção de cabeçalho), espaços colapsados. */
function linha(valor, limite) {
  if (valor === null || valor === undefined) return '';
  const limpo = String(valor)
    .normalize('NFC')
    .replace(/[\u0000-\u001F\u007F-\u009F​‎‏‪-‮⁦-⁩﻿]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return [...limpo].slice(0, limite).join('');
}

/**
 * Primeiro nome para a saudação, a partir do nome completo (ajuda para o
 * worker). Nome digitado todo em maiúsculas ou todo em minúsculas ganha só a
 * inicial maiúscula, para a saudação não soar como grito nem descuido; nomes
 * com caixa mista ficam como o participante escreveu.
 */
function primeiroNome(nomeCompleto) {
  const primeiro = linha(nomeCompleto, 150).split(' ')[0] || '';
  const tudoIgual = primeiro === primeiro.toLocaleUpperCase('pt-BR')
    || primeiro === primeiro.toLocaleLowerCase('pt-BR');
  if (!tudoIgual || primeiro.length < 2) return primeiro;
  // Respeita partes compostas: "MARIA-CLARA" → "Maria-Clara".
  return primeiro
    .toLocaleLowerCase('pt-BR')
    .replace(/(^|[-’'])(\p{L})/gu, (m, sep, letra) => sep + letra.toLocaleUpperCase('pt-BR'));
}

function linhasDaAssinatura(assinatura) {
  const bruto = assinatura === null || assinatura === undefined || String(assinatura).trim() === ''
    ? ASSINATURA_PADRAO
    : String(assinatura);
  const linhas = bruto
    .split(/\r?\n/)
    .map((l) => linha(l, 120))
    .filter(Boolean)
    .slice(0, 6);
  const normal = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  // Evita "Um abraço," duplicado quando o admin já escreveu o fecho.
  if (linhas.length && normal(linhas[0]).startsWith('um abraco')) return linhas;
  return [FECHO, ...linhas];
}

/**
 * @param {object} dados
 * @param {string} dados.primeiroNome   já extraído (ver primeiroNome())
 * @param {string} [dados.assunto]      padrão: texto do PRD
 * @param {string} [dados.assinatura]   linhas após "Um abraço," separadas por \n
 * @returns {{subject: string, text: string, html: string}}
 */
function montarEmail({ primeiroNome: nome, assunto, assinatura } = {}) {
  const subject = linha(assunto, 200) || ASSUNTO_PADRAO;
  const nomeLimpo = linha(nome, 60);
  const saudacao = nomeLimpo ? `Olá, ${nomeLimpo}!` : 'Olá!';
  const fecho = linhasDaAssinatura(assinatura);

  const text = [saudacao, ...PARAGRAFOS, fecho.join('\n')].join('\n\n') + '\n';

  const fonte = "'Caixa Text', 'Caixa Text Office', 'Fira Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
  const p = (conteudo, margem = '0 0 16px') => `<p style="margin:${margem};">${conteudo}</p>`;
  const corpo = [
    p(escaparHtml(saudacao)),
    ...PARAGRAFOS.map((t) => p(escaparHtml(t))),
    p(fecho.map(escaparHtml).join('<br>'), '24px 0 0'),
  ].join('\n');

  // Largura máxima de 560 px com tabela fluida: no celular ocupa a tela, no
  // desktop fica numa coluna confortável. O bloco condicional fixa a largura
  // no Outlook para Windows, que ignora max-width.
  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escaparHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#F4F5F7;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#F4F5F7;">
<tr>
<td align="center" style="padding:24px 12px;">
<!--[if mso]><table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;background-color:#FFFFFF;border:1px solid #E2E5EB;border-top:4px solid #0033FF;border-radius:12px;">
<tr>
<td style="padding:32px 28px;font-family:${fonte};font-size:16px;line-height:1.6;color:#001364;text-align:left;">
${corpo}
</td>
</tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td>
</tr>
</table>
</body>
</html>
`;

  return { subject, text, html };
}

module.exports = {
  montarEmail,
  primeiroNome,
  escaparHtml,
  ASSUNTO_PADRAO,
  ASSINATURA_PADRAO,
};
