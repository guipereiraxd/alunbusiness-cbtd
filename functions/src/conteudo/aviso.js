"use strict";

// Aviso curto de privacidade exibido no cadastro (PRD §16, sugestão a
// validar institucionalmente). A versão é gravada junto com a ciência do
// participante e vale para o par aviso curto + aviso completo
// (/caixa/privacidade/, que mostra a mesma versão no subtítulo e no rodapé).
// Se qualquer um dos dois textos mudar, suba a versão (a próxima é
// "aviso-v4") nos três lugares — aqui, na página do aviso e no AVISO_PADRAO
// de /caixa/diagnostico/ (recalcule o hash da CSP) — para saber exatamente
// qual texto cada pessoa viu.
//
// aviso-v2: o aviso completo passou a citar o provedor de e-mail como
// suboperador e o prazo das cópias das comunicações enviadas por e-mail.
// aviso-v3: grafia da marca conforme a nova identidade ("Caixa"), sem
// mudança de conteúdo.
//
// Este texto vai para a página pública: ele explica as finalidades
// (inclusive comunicações e materiais relacionados à atividade) sem
// antecipar nada além disso.

const AVISO_PRIVACIDADE = Object.freeze({
  versao: "aviso-v3",
  curto:
    "Seus dados serão utilizados para registrar sua participação, consolidar percepções sobre educação corporativa e viabilizar comunicações e materiais relacionados à atividade. Os resultados apresentados serão agregados. Consulte o aviso de privacidade.",
});

module.exports = { AVISO_PRIVACIDADE };
