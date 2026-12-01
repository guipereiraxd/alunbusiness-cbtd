# Diagnóstico de prontidão do workshop · AI Day Caldeira

Duas páginas, no mesmo Firebase do `/bbts/`, do `/cadastro/` e das enquetes:

| Página | Para quem | Acesso |
|---|---|---|
| `/caldeira/diagnostico/` | quem está no workshop | aberta, pede nome e e-mail |
| `/caldeira/ao-vivo/` | o facilitador, para projetar | login do Firebase, fora do Google (`noindex`) |

O QR para o slide está nesta pasta: `qr-diagnostico.png` (2000px) e
`qr-diagnostico.svg`. Ele abre `https://alunbusiness.md/caldeira/diagnostico/`.

## Antes do workshop: duas coisas no console do Firebase

### 1. Colar as regras

As regras estão em [`firestore.rules`](../../firestore.rules), na raiz do
repositório. Essa versão tem o bloco novo `caldeira_diagnosticos`, e a
aplicação é manual:

1. Console do Firebase → **Firestore Database → Regras**.
2. Apague tudo o que está lá, cole o arquivo **inteiro** e clique em **Publicar**.

Sem isso, o diagnóstico mostra o resultado para a pessoa, mas avisa que
não conseguiu registrar na turma, e o painel mostra "a base recusou a
leitura". As outras coleções continuam com as mesmas regras de antes.
Publicadas em 01/12/2026.

### 2. Ter uma conta para o painel

O painel aceita qualquer conta do Firebase Authentication deste projeto.
Se você já entra no painel da BBTS, a mesma conta serve. Para criar uma:
**Authentication → Users → Add user**. Nenhuma senha passa pelo site
nem por este repositório. O login dura enquanto a aba estiver aberta;
mesmo assim, clique em **Sair** ao final do workshop.

### 3. Fechar o cadastro aberto de contas

Com o login por e-mail e senha ligado, o Firebase deixa qualquer pessoa
criar uma conta pelo navegador, usando a chave pública do site. Uma conta
assim passa no `request.auth != null` e lê nome e e-mail de todo mundo.
Duas saídas, que se somam:

- **Authentication → Settings → User actions**: desmarque
  *Enable create (sign-up)*. Contas passam a nascer só no console. Isso
  protege também `bbts_assessments` e `bbdw_eventos`, que têm a mesma
  regra.
- **Travar a leitura pelo UID da conta do facilitador**, em
  `firestore.rules`: troque `request.auth != null` por
  `request.auth.uid in ['<UID>']` na linha de `read, delete` do bloco
  `caldeira_diagnosticos`. O UID fica em Authentication → Users.

## Como funciona

- **Dez perguntas, só sobre o indivíduo.** Nove vêm do assessment da
  BBTS. A décima, o degrau, liga o diagnóstico à primeira ideia do
  workshop. Instrumento e regra ficam em
  `caldeira/assets/diagnostico-dados.js`.
- **Os quatro níveis têm os nomes da BBTS** (Iniciante, Praticante,
  Autônomo, Construtor), com uma régua mais alta desde a v2:
  - o nível declarado é o menor entre "para que usa" (P2) e
    "autonomia" (P3), que descrevem os degraus 3 e 4 por comportamento
    observável ("colegas usam no dia a dia", "colegas me procuram");
  - o Autônomo só vale se a pessoa também souber pedir (T1) e conferir
    (T2) com pelo menos 2, como na BBTS;
  - o Construtor pede os dois com pelo menos 3: pedido com formato e
    critério, conferência de dados e vieses.
  Quem não sustenta na prática desce até o nível que sustenta, e o
  painel conta essa diferença entre percepção e prática.
- **v1 → v2 (01/12/2026).** No teste, muita gente saiu Autônomo ou
  Construtor, e a v2 apertou a régua de leve, sem mudar ids nem escalas
  (as regras do Firestore continuam as mesmas). O painel recalcula o
  nível a partir das respostas, então registros da v1 aparecem pela
  regra nova, mas com respostas dadas ao texto antigo: exclua os testes
  antes do workshop.
- **O e-mail identifica a pessoa.** O documento é o hash do e-mail, então
  quem refaz o diagnóstico atualiza o próprio registro.
- **Na tela vai só o agregado.** O painel abre com os nomes ocultos; o
  botão "Mostrar nomes" revela nome e e-mail só naquela tela. Excluir
  uma linha (para limpar testes) aparece com os nomes visíveis.
- **Exportar CSV** gera um arquivo com nome e e-mail. É dado pessoal,
  trate como tal. "Aceita contato" é o opt-in de marketing, que é
  opcional e vem desmarcado.

## Limites conhecidos

- **Formulário aberto.** Quem responde não faz login. Dá para digitar o
  e-mail de outra pessoa e sobrescrever o registro dela. É o mesmo limite
  do `/bbts/`, aceito pelo mesmo motivo: login antes do diagnóstico
  derruba a adesão no meio do workshop.
- **Qualquer conta lê**, enquanto as duas saídas do item 3 acima não
  forem aplicadas.
- **O id não amarra o e-mail.** Quem souber o id de um colega (hash
  público do e-mail) pode criar um registro ali com outro e-mail, e o
  colega deixa de conseguir gravar. Também dá para marcar "aceita
  contato" para um endereço que não é seu. Por isso, o opt-in não vale
  para marketing sem confirmação por e-mail.

## Mudar uma pergunta

As regras validam cada resposta: os ids e a faixa de cada uma. Mudou uma
pergunta em `diagnostico-dados.js`? Mude o bloco `caldeira_diagnosticos`
em `firestore.rules` e cole de novo no console. Sem isso, toda gravação
passa a ser recusada.
