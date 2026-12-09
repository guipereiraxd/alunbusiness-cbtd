"use strict";

// Aviso curto de privacidade exibido no cadastro (PRD §16). A versão é
// gravada junto com a ciência do participante e vale para o par aviso curto
// + aviso completo (/caixa/privacidade/, que mostra a mesma versão no
// subtítulo e no rodapé).
// Se qualquer um dos dois textos mudar, suba a versão (a próxima é
// "aviso-v7") nos três lugares — aqui, na página do aviso e no AVISO_PADRAO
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
// aviso-v5 (09/12/2026): o aviso completo deixou de ter trechos "a
// confirmar" e a faixa "em validação". Os dados institucionais vêm da
// Política de Privacidade do Grupo Alun (v1.0, 24/03/2026, a mesma em
// fiap.com.br/politica-de-privacidade e alura.com.br/politica-de-privacidade):
// controlador AOVS Sistemas de Informática S.A. (CNPJ, sede) e o canal
// privacidade@alura.com.br, que a política usa para titular e encarregado
// (ela não nomeia o encarregado). Decisões deste projeto, que a política do
// grupo não traz para este caso: base legal (legítimo interesse, art. 7º,
// IX), a cláusula de que este aviso prevalece sobre a política geral no que
// divergirem e a linha sobre o papel da Caixa. Entraram ainda a região do
// banco (Firestore em southamerica-east1), a lista de operadores (o
// provedor de e-mail, antes chamado de suboperador, passou a operador, já
// que o controlador agora é o Grupo Alun), a transferência internacional,
// a retenção sem "prazos propostos", a oposição (art. 18, § 2º) e a
// petição à ANPD. O aviso curto não mudou.
// aviso-v6 (09/12/2026): correções de uma revisão independente feita logo
// depois da publicação da v5, para o aviso não prometer mais do que o
// sistema faz. Entraram: as respostas individuais sem vínculo, que a
// retenção mantém sem prazo (antes só se falava em agregados); as cópias
// guardadas pelo provedor de e-mail e os registros técnicos de acesso, fora
// da rotina de exclusão e possivelmente fora do país (a frase "os dados
// guardados ficam no Brasil" passou a valer só para o banco da atividade);
// o GitHub Pages como hospedagem das páginas; a exceção das cópias em
// `mail`, em texto aberto, na seção 07; e, na remissão à política do grupo,
// que ela não amplia as finalidades nem o uso compartilhado. O aviso curto
// não mudou.
//
// Este texto vai para a página pública: ele explica as finalidades
// (inclusive comunicações e materiais relacionados à atividade) sem
// antecipar nada além disso.

const AVISO_PRIVACIDADE = Object.freeze({
  versao: "aviso-v6",
  curto:
    "Seus dados serão utilizados para registrar sua participação, consolidar percepções sobre educação corporativa e viabilizar comunicações e materiais relacionados à atividade. Os resultados apresentados serão agregados por escola; em escolas com poucas respostas, podem refletir as percepções de uma única pessoa. Consulte o aviso de privacidade.",
});

module.exports = { AVISO_PRIVACIDADE };
