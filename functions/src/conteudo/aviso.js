"use strict";

// Aviso curto de privacidade exibido no cadastro (PRD §16, sugestão a
// validar institucionalmente). A versão é gravada junto com a ciência do
// participante e vale para o par aviso curto + aviso completo
// (/caixa/privacidade/, que mostra a mesma versão no subtítulo e no rodapé).
// Se qualquer um dos dois textos mudar, suba a versão (a próxima é
// "aviso-v5") nos três lugares — aqui, na página do aviso e no AVISO_PADRAO
// de /caixa/diagnostico/ (recalcule o hash da CSP) — para saber exatamente
// qual texto cada pessoa viu.
//
// aviso-v2: o aviso completo passou a citar o provedor de e-mail como
// suboperador e o prazo das cópias das comunicações enviadas por e-mail.
// aviso-v3: grafia da marca conforme a nova identidade ("Caixa"), sem
// mudança de conteúdo.
// aviso-v4 (09/12/2026): fim do número mínimo de respostas por escola. O
// aviso completo deixou de prometer esse mínimo e passou a informar que os
// resultados de cada escola aparecem a partir da primeira resposta válida e,
// em escolas com poucas respostas, podem refletir as percepções de uma única
// pessoa; os resultados guardados entre edições deixaram de ser chamados de
// "anonimizados". O aviso curto (e o "Em resumo" da página) ganhou a mesma
// ressalva. A seção 04 do aviso completo também passou a dizer que, com a
// escola exibida pelo nome, quem conhece o grupo pode reconhecer quem
// respondeu, e que os resultados são atualizados ao vivo durante a
// atividade, de modo que a diferença entre duas atualizações seguidas pode
// mostrar as percepções de quem acabou de responder. Esses dois acréscimos
// entraram antes da primeira publicação da v4, por isso não abriram a v5.
//
// Este texto vai para a página pública: ele explica as finalidades
// (inclusive comunicações e materiais relacionados à atividade) sem
// antecipar nada além disso.

const AVISO_PRIVACIDADE = Object.freeze({
  versao: "aviso-v4",
  curto:
    "Seus dados serão utilizados para registrar sua participação, consolidar percepções sobre educação corporativa e viabilizar comunicações e materiais relacionados à atividade. Os resultados apresentados serão agregados por escola; em escolas com poucas respostas, podem refletir as percepções de uma única pessoa. Consulte o aviso de privacidade.",
});

module.exports = { AVISO_PRIVACIDADE };
