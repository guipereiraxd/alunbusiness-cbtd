# Diagnóstico de Maturidade em Educação Corporativa · Caixa

Área `/caixa/` do site, feita para uma palestra/dinâmica da Alun Business com
as escolas temáticas da Caixa. Representantes das escolas respondem dez
perguntas sobre a realidade da própria escola; o palestrante acompanha o
consolidado ao vivo no telão, compara com referências externas e conduz a
conversa sobre práticas e potencial de geração de valor. Cada edição é uma
sessão independente, reaproveitável em novos eventos.

O diagnóstico mede **percepção**, não audita a maturidade institucional. Os
resultados são sempre agregados por escola, sem nome nem e-mail. Não há
número mínimo de respostas por escola (decisão de 09/12/2026): uma escola com
uma só resposta mostra as percepções dessa pessoa.

Esta pasta fica fora do build do Jekyll (`exclude:` em `_config.yml`), mas o
repositório é público: nada aqui (nem no código) pode ter e-mail, UID, chave,
senha ou dado de participante.

## Rotas

| Rota | Para quem | Acesso |
|---|---|---|
| `/caixa/` e `/caixa/?s=<slug>` | participante | aberta; sem `?s=` abre a sessão padrão |
| `/caixa/diagnostico/?s=<slug>` | participante | cadastro, 10 perguntas, revisão e envio |
| `/caixa/obrigado/` | participante | agradecimento |
| `/caixa/privacidade/` | participante | aviso de privacidade |
| `/caixa/admin/` (SPA, `#/sessoes/<id>` etc.) | equipe | login do Firebase Auth + papel |
| `/caixa/apresentacao/?sessao=<id>` | palestrante, telão | login com papel, ou link de projeção `#t=<token>` |

Todas as páginas têm `noindex, nofollow` e ficam fora do `sitemap.xml`
(`sitemap: false` vem de um `defaults` com `path: "caixa"` no `_config.yml`;
página nova em `caixa/` herda sozinha). Não bloquear `/caixa/` com `Disallow`
num `robots.txt`: o buscador deixaria de ler o `noindex`. As páginas do
participante não mostram nível, pontuação, benchmark nem resultado individual.

## Arquitetura

- **Front estático** no GitHub Pages, sem bundler: Firebase compat SDK
  10.13.2 do gstatic, `assets/firebase-config.js` gerado no build pelo
  workflow `deploy.yml` e a ponte `caixa/assets/caixa-api.js`
  (`window.CAIXA_API`). O navegador nunca lê nem grava o Firestore
  diretamente: tudo passa por callables.
- **Cloud Functions 2ª geração** em `functions/` (Node 22, CommonJS,
  `firebase-functions` v7, `firebase-admin` v14), região
  **`southamerica-east1`**, codebase `caixa` no `firebase.json`, no mesmo
  projeto Firebase do `/bbts/` e da `/caldeira/`. Nenhuma trigger do
  Firestore: só callables e funções agendadas.
- **Coleções `caixa_*`**, lidas e gravadas só pelo Admin SDK. As regras do
  Firestore não mudam: sem regra, o padrão já nega o acesso do navegador.

| Coleção | Conteúdo |
|---|---|
| `caixa_config/geral` | sessão padrão e pausa geral da fila de envios |
| `caixa_sessoes/{id}` | sessão, versões congeladas, privacidade; subcoleções `participantes` (contato cifrado) e `submissoes` (respostas sem dado pessoal) |
| `caixa_slugs` | unicidade de slug |
| `caixa_rascunhos` | progresso do participante (chave = hash do token do navegador; expira em 7 dias) |
| `caixa_agregados` | consolidado por escola, derivado das submissões |
| `caixa_escolas` | catálogo de escolas, com histórico de rótulos |
| `caixa_benchmarks`, `caixa_roi` | referências versionadas (nunca editadas; mudança = versão nova) |
| `caixa_papeis` | papéis por UID (admin, palestrante, suporte) |
| `caixa_apresentacoes` | links de projeção (hash do token, expiração, revogação) |
| `caixa_envios` | fila de envios (ver Operação) |
| `caixa_auditoria` | trilha de ações administrativas, sem dado pessoal em claro |

| Função | Tipo | Uso |
|---|---|---|
| `caixaSessaoPublica` | callable pública | sessão, escolas e perguntas (sem pontos) |
| `caixaRascunhoCriar`, `caixaRascunhoObter`, `caixaRascunhoSalvar` | callables públicas | cadastro e progresso do participante |
| `caixaEnviar` | callable pública | conclusão idempotente, uma resposta por e-mail por sessão |
| `caixaPainel` | callable com login ou token de projeção | visão agregada (painel e telão) |
| `caixaAdmin` | callable com login | administração (`{ acao, dados }`, permissões por papel em `src/seguranca.js`) |
| `caixaRelatorio` | callable com login (admin) | relatórios em PDF (`exportar.pdf`): o consolidado da sessão ou o de uma escola (`escolaId`), impressos por um Chrome headless; 2 GiB, uma geração por vez (ver Operação) |
| `caixaWorkerEnvios` | agendada, a cada minuto | ver Operação |
| `caixaManutencao` | agendada, 03:00 de Brasília | limpa rascunhos expirados e cópias antigas em `mail` e exclui os dados pessoais das sessões encerradas há mais de 90 dias (ver Operação) |

Dados pessoais (nome e e-mail) ficam cifrados com AES-256-GCM; a
unicidade por e-mail usa HMAC-SHA256. As duas chaves são segredos do
Firebase (ver Deploy).

## Conteúdo versionado

Questionário, pontuação, práticas e algoritmo mudam só por release de
código, em `functions/src/conteudo/` e `functions/src/motor/`. Ao abrir, a
sessão congela os ids das versões em uso, e dali em diante é lida sempre
por elas: uma versão nova no código vale para as sessões que abrirem
depois, nunca para as que já abriram (ver "Instrumento e pontuação").

### Níveis (modelo 2026)

Adaptado do Corporate Learning Maturity Model — The Josh Bersin Company, 2026.
Nomes e focos são a nomenclatura consolidada pelo projeto em 09/12/2026; a
coluna "Original" é o nível correspondente no modelo da Bersin, mostrado no
telão como referência da fonte.

| Nível | Nome | Original | Foco |
|---|---|---|---|
| 1 | Treinamento Transacional | Static Training | Responder às demandas imediatas de capacitação |
| 2 | Aprendizagem em Escala | Scaled Learning | Democratizar o acesso e ampliar o alcance da aprendizagem |
| 3 | Desenvolvimento Integrado | Integrated Development | Conectar competências, aprendizagem, carreira e estratégia de negócio |
| 4 | Aprendizado Ágil | Dynamic Enablement | Antecipar necessidades e desenvolver continuamente as capacidades necessárias à evolução do negócio |

Fontes:
- The Josh Bersin Company, *The Definitive Guide to Corporate Learning*
  (fev/2026): https://joshbersin.com/learning2026/
- Josh Bersin, "New Research: How AI Transforms $400 Billion Of Corporate
  Learning" (11/02/2026):
  https://joshbersin.com/2026/02/new-research-how-ai-transforms-400-billion-of-corporate-learning/

As evidências do nível 4 (10×, 6× e 16×) aparecem no telão sempre com a
fonte e a ressalva de que são associações da pesquisa, não garantia de
retorno. Os nomes de 2025 só aparecem como rótulo de origem da calculadora de
ROI (os benchmarks são das pesquisas de 2026, no modelo atual).

### Instrumento e pontuação

Dez perguntas, uma por dimensão (Q01 a Q10), quatro alternativas de 1 a 4
pontos, ordem das alternativas embaralhada por participante. Não existe
quinta alternativa. O código registra duas versões do instrumento e duas da
pontuação, e cada sessão usa as que congelou ao abrir:

| | Instrumento | Pontuação | Sessões |
|---|---|---|---|
| Atual | `q-caixa-v3` | `pont-v2` | as que abrirem com este código publicado |
| Anterior, ainda suportada | `q-caixa-v2` | `pont-v1` | as que abriram antes |

**Uma versão por sessão.** `QUESTIONARIO_ATUAL` e `PONTUACAO_ATUAL` dizem só
o que a sessão nova congela. Conclusão, agregação, painel, telão, histórico,
CSV e relatório em PDF usam a regra congelada na sessão
(`regraDaSessao` em `functions/src/motor/pontuacao.js`), e o participante lê
a instrução e as alternativas da versão dela. Uma sessão que abriu em
`q-caixa-v2` e `pont-v1` continua assim, aberta ou encerrada, com os mesmos
números, níveis, textos e arquivos de antes. Não há escolha de versão por
sessão nem conversão de uma sessão para outra regra: metodologia nova entra
por sessão nova (ver Operação, "Publicar a metodologia nova e abrir a sessão
do evento"). Uma versão registrada não é editada nem sai do código enquanto
alguma sessão a usar; mudar texto, ponto, peso ou corte é criar um id novo.
Se uma sessão tiver um id de pontuação que o código não registra, nenhum
diagnóstico dela é concluído (o participante vê a mensagem de serviço
temporariamente indisponível e nada é gravado), e as leituras caem na
`pont-v1` com aviso no log.

**`q-caixa-v3`** (decisão de 14/12/2026). Tem os mesmos códigos, títulos,
enunciados e pontos do `q-caixa-v2`. Mudam duas coisas:

- *Quatro alternativas de 1 ponto* (Q03, Q05, Q06 e Q10) foram reescritas
  para descrever também quem ainda não tem a prática; o texto anterior
  supunha que ela já existia. As quatro ganharam ids novos (`REESCRITAS_V3`
  em `functions/src/conteudo/questionario.js`). As outras 36 alternativas
  mantêm o id e o texto.
- *A instrução* passou a ser: "Responda pelo que já é rotina na maior parte
  da sua escola temática. O que existe só em piloto ou em casos isolados
  conta como pontual; o que está só planejado não conta. Na dúvida entre
  duas alternativas, escolha a que afirma menos." A instrução mora dentro de
  cada versão (campo `instrucao`), então a sessão em `q-caixa-v2` continua
  mostrando a instrução antiga.

**`pont-v2`** (decisão de 14/12/2026).

- *Média com pesos.* Mensuração de impacto (Q10) tem peso 3; os cinco
  fundamentos (Q01, Q02, Q03, Q06 e Q07) têm peso 2; Q04, Q05, Q08 e Q09 têm
  peso 1. A soma dos pesos é 17. Para uma pessoa, a média é a soma dos
  pontos multiplicados pelos pesos (de 17 a 68) dividida por 17. Para um
  grupo, entram todas as respostas do grupo numa divisão só, nunca média de
  médias. A média continua entre 1 e 4.
- *Régua de três quartos.* O nível 2 começa em 1,75, o nível 3 em 2,75 e o
  nível 4 em 3,75, sobre a média sem arredondar. A média exatamente no corte
  já é o nível de cima. Para uma pessoa, na soma com pesos, 30 já é nível 2,
  47 já é nível 3 e 64 já é nível 4.
- *A mesma régua vale para cada dimensão.* O nível de uma dimensão (a cor no
  mapa de calor e o texto "a dimensão está no nível N") sai da média da
  dimensão pelos mesmos cortes. A média de uma dimensão não tem peso: o peso
  só entra na média geral.
- *Recomendações.* Continuam `rec-v1` (até três dimensões de menor média
  abaixo do nível 4), mas o nível de cada dimensão e o limite "abaixo do
  nível 4" saem da régua congelada na sessão: 3,75 em `pont-v2` e 3,5 em
  `pont-v1`.
- *Vocabulário.* No produto, "ponderada" quer dizer "pelo número de
  respondentes" (a média da Caixa). Os pesos entre perguntas são sempre
  "média com pesos", "peso 2" e "peso 3".
- *Dados gravados.* A submissão de uma sessão `pont-v2` guarda `total` (soma
  simples, de 10 a 40) e `totalPesos` (soma com pesos, de 17 a 68), e o
  bloco do agregado ganha `somaQuadTotaisPesos`, usado no desvio padrão. Nas
  sessões `pont-v1` os documentos ficam com os campos de sempre. Se o
  agregado de uma sessão `pont-v2` for regravado sem esse campo (função que
  ficou no código anterior numa publicação parcial), a leitura seguinte
  pelo código atual refaz o agregado das respostas.

Para dar a dimensão da mudança, esta é a conta sobre os 1.048.576 jeitos
possíveis de responder às dez perguntas. É combinatória, não a distribuição
de quem respondeu:

| Pontuação | Nível 1 | Nível 2 | Nível 3 | Nível 4 |
|---|---|---|---|---|
| `pont-v1` | 991 | 465.145 | 579.547 | 2.893 |
| `pont-v2` | 21.147 | 742.773 | 284.495 | 161 |

Da `pont-v1` para a `pont-v2`, 321.176 jeitos de responder descem um nível,
504 sobem um nível e nenhum desce dois.

**Onde as telas leem a regra.** A visão consolidada (a mesma do painel, do
telão, do CSV e do relatório) traz a chave `escala`, com o id da pontuação,
o mínimo e o máximo, os cortes, as faixas de média por nível, os pesos e o
limite das recomendações. Cada coluna de dimensão traz o `peso`. Telão,
admin, CSV e relatório em PDF mostram a régua que vem dali, sessão por
sessão. O teste `functions/test/regra-guarda.test.js` falha se algum módulo
de `functions/src` classificar ou arredondar uma média sem a regra da
sessão, e `functions/test/pontuacao-v2.test.js` guarda os casos de
referência da `pont-v2`. Os testes de referência do `q-caixa-v2` com
`pont-v1` continuam no lugar e não devem ser editados: são a prova de que a
regra antiga não mudou.

**`q-caixa-v2` com `pont-v1`** (versão anterior, ainda suportada). Em
relação à primeira versão (que nunca coletou dados), Q01, Q02, Q04, Q05,
Q07, Q08 e Q09 foram revisadas; a antiga Q09 (reflexão, confiança e
experimentação) passou para a Q05, e a nova Q09 trata de IA aplicada à
aprendizagem. Pontuação `pont-v1`: média simples das 10 respostas, todas
com peso 1, e nível pelos pontos médios (1,5 / 2,5 / 3,5). Os mesmos cortes
valem para o nível de cada dimensão, e o limite das recomendações é 3,5.

**Histórico entre edições.** A variação entre duas edições só é calculada
quando as duas têm o mesmo instrumento e a mesma pontuação. Uma edição em
`pont-v1` e outra em `pont-v2` saem lado a lado, sem variação, com o aviso
de versões diferentes.

**Práticas e recomendações.** Práticas `prat-v3` (inclui as complementares
C19–C28) e recomendações `rec-v1`, determinísticas, sem IA. A `prat-v3` só
revisa texto em relação à `prat-v2` (C02 e os indicadores percentuais, agora
"% de …"); sessões que congelaram a `prat-v2` continuam com os textos dela.

### Benchmarks

| Id | Série | N1 / N2 / N3 / N4 |
|---|---|---|
| `br-alun-2026-v2` | Brasil — pesquisa Alun Business, 2026 | 46 / 32 / 14 / 8 |
| `eua-bersin-2026-v2` | EUA — The Josh Bersin Company, 2026 | 15 / 38 / 35 / 12 |

Brasil: participantes da amostra da pesquisa Alun Business realizada em
2026 com cerca de 150 empresas. EUA: dados da pesquisa da The Josh Bersin
Company de 2026. As duas usam os quatro níveis do modelo atual, e a
comparação com o diagnóstico vem com a nota: "Benchmarks de pesquisas de
2026 (Alun Business no Brasil, The Josh Bersin Company nos EUA), com
instrumentos próprios; a comparação por nível é contextual."

As versões `br-educorp-v1` e `eua-bersin-v1` têm os mesmos números e,
desde 11/12/2026, a mesma descrição; ficam para as sessões que já as
congelaram. Sessões novas congelam a v2 ao abrir (maior versão publicada).
O código manda nos campos descritivos das sementes (rótulo, origem,
universo, ano, verificação, nota e modelo de origem): o painel já mostra o
texto corrigido, e "Preparar referências e escolas" regrava esses campos
nos documentos. Novas versões são criadas na aba **Referências** do admin
(com "Modelo de origem" opcional); os percentuais de uma versão nunca
mudam.

### ROI

| Modelo | Situação inicial | O que é |
|---|---|---|
| `roi-v1` | rascunho | hipótese qualitativa: potencial de valor por nível, sem números |
| `roi-calculadora-v1` | validado (não publicado) | Calculadora de ROI em T&D — Alun Business: faixa de retorno bruto por R$ 1 investido em cada nível |

Faixas do `roi-calculadora-v1` (benefício ÷ custo; ROI% = (razão − 1) × 100):

| Nível | Faixa | ROI % |
|---|---|---|
| 1 | R$ 0,80 a R$ 1,20 por R$ 1 investido | −20% a +20% |
| 2 | R$ 1,20 a R$ 2,00 por R$ 1 investido | +20% a +100% |
| 3 | R$ 2,00 a R$ 4,00 por R$ 1 investido | +100% a +300% |
| 4 | R$ 4,00 a R$ 8,00 por R$ 1 investido | +300% a +700% |

São faixas de referência do nível, não ROI obtido pela Caixa: não são
causais e não se somam entre escolas. A calculadora mede com outra régua
(score próprio, níveis com a nomenclatura anterior); a correspondência é só
pelo número do nível, e o índice do diagnóstico nunca aparece ao lado das
faixas. A metodologia detalhada da calculadora não está neste repositório.

**Como publicar.** Admin → **Referências** → Modelos de ROI → **Publicar**
no modelo desejado e confirmar. O servidor registra quem publicou e quando,
mantém um único modelo publicado (publicar outro despublica o anterior) e
audita tudo. Sem modelo publicado, painel e telão mostram só o potencial
qualitativo.

- Sessão em **rascunho** usa o modelo publicado no momento e o congela ao
  abrir.
- Sessão **aberta ou encerrada** mantém o modelo congelado. Se a publicação
  veio depois da abertura, use **Atualizar versão de ROI desta sessão** na
  página da sessão (ação `sessoes.atualizarRoi`, com confirmação e motivo).
  Muda só a apresentação do potencial de valor: nenhuma resposta, nível ou
  recomendação.
- Despublicar um modelo tira os números de toda sessão que o usa.
- **Relatório em PDF**: ele usa o modelo congelado na sessão. Para que as
  faixas numéricas apareçam, publique o modelo e aplique-o à sessão
  **antes de arquivar**: `sessoes.atualizarRoi` aceita sessão aberta ou
  encerrada, não arquivada.

## Testes

Unitários, sem emulador:

```sh
cd functions
node --test test/          # ou: npm test
```

Os testes do relatório em PDF (`test/relatorio.test.js`) conferem o HTML
sempre (sem script, sem rede, texto do admin escapado, regras de parcial e
de "Outras"; no relatório de uma escola, que nenhuma outra escola aparece
por nome, código ou id e que a média das demais é a das pessoas) e, com o
Chrome do Puppeteer instalado em
`functions/node_modules/.puppeteer_cache` (vem com o `npm install`), também
imprimem o PDF e conferem a medição das páginas e as fontes embutidas.

Os testes do certificado conferem o layout planejado sempre e, com o
poppler instalado (`pdftotext` e `pdftoppm`; no macOS, `brew install
poppler`), também o PDF pronto e o fundo renderizado. Sem o poppler, essas
conferências são puladas e o resto roda.

Integração no Firebase Emulator Suite (functions + firestore + auth, projeto
`demo-caixa`). Precisa do Firebase CLI e de Java. A preparação cria, fora do
git, `functions/.secret.local` (chaves de teste geradas na hora) e
`functions/.env.local` (admin de teste do emulador):

```sh
cd functions
node test/integracao.mjs --preparar
firebase emulators:exec --project demo-caixa --only functions,firestore,auth "node test/integracao.mjs"
# o mesmo: npm run test:integracao
```

Para abrir as páginas contra o emulador: `npm run emuladores` (em
`functions/`), sirva o site em `localhost` e acrescente `?emu=1` à URL (ou
`localStorage.caixa_emu = "1"`). Fora de `localhost` o pedido de emulador é
ignorado.

## Deploy

Nada disso roda sozinho: deploy e login são feitos à mão por quem administra
o projeto. Nos comandos, `<projectId>` é o id do projeto Firebase; ele não
fica no repositório (o `.firebaserc` é ignorado pelo git).

1. **Segredos** (Secret Manager). `CAIXA_CHAVE_DADOS` (AES-256-GCM de nome e
   e-mail) e `CAIXA_CHAVE_HMAC` (HMAC do e-mail) são, cada um, **32 bytes
   aleatórios em base64** (44 caracteres). Hexadecimal ou frase não servem:
   o servidor decodifica o valor como base64 e exige 32 bytes. Gere e grave
   sem que o valor apareça na tela nem no histórico do shell:
   ```sh
   openssl rand -base64 32 | tr -d '\n' | firebase functions:secrets:set CAIXA_CHAVE_DADOS --data-file - --project <projectId>
   openssl rand -base64 32 | tr -d '\n' | firebase functions:secrets:set CAIXA_CHAVE_HMAC --data-file - --project <projectId>
   ```
   (`--data-file -` lê o valor da entrada padrão.) O valor fica só no Secret
   Manager; não o copie para arquivo do projeto. Um valor fora do formato
   passa no deploy, mas o checklist de abertura acusa o item "Chaves de
   criptografia válidas", sem mostrar o valor. Rodar o comando de novo cria
   uma versão nova da chave: trocar `CAIXA_CHAVE_HMAC` depois de abrir uma
   sessão quebra a deduplicação por e-mail dela; trocar `CAIXA_CHAVE_DADOS`
   torna ilegíveis os contatos já gravados.
2. **Admins de partida**: crie `functions/.env.<projectId>` a partir de
   `functions/.env.example`, com a linha `CAIXA_ADMIN_UIDS=` seguida dos UIDs
   do Firebase Auth, separados por vírgula. O CLI lê esse arquivo no deploy
   daquele projeto. Ele fica fora do git (`functions/.env*` no `.gitignore`
   da raiz e `.env.*` no de `functions/`; só o `.env.example`, sem valores, é
   versionado): nunca o adicione com `git add -f`. Os demais papéis são
   concedidos na aba **Equipe** do admin.
3. **Funções**:
   ```sh
   firebase deploy --only functions:caixa --project <projectId>
   ```
   `caixa` é o codebase declarado no `firebase.json`. O CLI só planeja
   (criar, atualizar ou propor apagar) funções com o rótulo desse codebase.
   A função da extensão Trigger Email, que entrega os e-mails de todas as
   áreas do projeto (`/bbts/`, `/caldeira/` e esta), não tem esse rótulo:
   fica no codebase `default`, fora do plano, e o deploy daqui não a toca.
   Sem codebase próprio, as funções do `/caixa/` dividiriam o `default` com
   ela, e cada deploy a compararia com o código de `functions/`, onde ela não
   existe.

   O relatório em PDF usa o Chrome do Puppeteer (versão exata em
   `functions/package.json`). No deploy, o Cloud Build roda o `npm install`
   e o Puppeteer baixa o Chrome para `functions/node_modules/.puppeteer_cache`
   (caminho definido em `functions/puppeteer.config.cjs`, que precisa ir no
   deploy). Por isso o primeiro deploy depois desta mudança demora mais, e
   todas as funções do codebase passam a carregar o Chrome na imagem; só a
   `caixaRelatorio` o abre. Depois do deploy, gere o relatório de uma sessão
   de demonstração para conferir que o Chrome sobe no servidor.
4. **Marca oficial no certificado**: `functions/assets/marca/caixa-oficial.png`
   está no repositório desde 09/12/2026. É o SVG intacto da Central da Marca
   (`caixa/assets/marca/caixa-logotipo.svg`, o mesmo do cabeçalho, uso
   autorizado) rasterizado em 1682×400 px com fundo transparente, sem
   recolorir nem recortar. O PDF do envio só usa o arquivo que estiver no
   deploy: se ele mudar, repita o passo 3. Para refazer a partir do SVG
   (por exemplo, quando chegar outra versão da Central), basta um HTML com
   `<img src="caixa-logotipo.svg" style="display:block;width:1682px;height:400px">`
   e fundo transparente, fotografado pelo Chrome headless:
   ```bash
   "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new \
     --user-data-dir="$(mktemp -d)" --hide-scrollbars --force-color-profile=srgb \
     --default-background-color=00000000 --window-size=1682,400 \
     --force-device-scale-factor=1 --screenshot=caixa-oficial.png "file://$PWD/logo.html"
   ```
   A largura acompanha a proporção do `viewBox` (105,12 × 25). O teste
   `functions/test/pdf.test.js` recusa PNG com proporção, cores ou margens
   diferentes do SVG, ou com menos de 300 px de altura.

   **Fundo do certificado**: `functions/assets/certificado/fundo.jpg`
   (3508×2480 px, 300 dpi, JPEG RGB, ~223 KB), arquivo obrigatório como as
   fontes. É a arte com a identidade da Alun Business desenhada para este
   certificado pelo responsável do projeto em 10/12/2026 (substituiu a arte
   de 09/12, de moldura azul e laranja com X nos cantos). A arte já traz
   quase tudo: moldura dourada de cantos arredondados, grafismos em preto,
   azul e dourado nos cantos superior esquerdo e inferior direito, a faixa
   de logos (Alun Business | Alura, FIAP, PM3, StartSe | "Em parceria com a"
   e o logo Caixa), o título "CERTIFICADO" entre réguas azul e dourada e o
   bloco de assinatura (Guilherme L. Pereira, Diretor de Inovação, Programas
   & Experiências, Alun Business). O PDF escreve só o miolo, centrado entre
   o título e a assinatura ("A Alun Business agradece a participação de",
   o nome, o texto da palestra e o agradecimento), e o código, pequeno,
   abaixo da assinatura. As cores do texto saem da própria arte: #000012
   (a tinta do título) no nome e nos destaques, #151525 no texto corrido.
   **Verso** (14/12/2026, `cert-v2.1`, a pedido da Universidade Caixa): o
   PDF tem uma segunda página com o título da palestra, os temas abordados
   e a minibio do palestrante. É texto fixo do responsável do projeto, igual
   em todos os certificados: fica em `VERSO`
   (`functions/src/pdf/certificado.js`) e repetido letra por letra em
   `functions/test/pdf.test.js`, então mudar o texto é editar os dois e
   rodar `npm test` (o teste também trava o corpo de 9,5 pt: se o texto
   crescer a ponto de o corpo cair, ele avisa). O verso usa a mesma arte: o
   JPEG entra uma vez no arquivo e é desenhado nas duas páginas, com o
   título "CERTIFICADO" e o bloco de assinatura cobertos por retângulos da
   cor do papel (`COBERTURAS_VERSO`), e a marca Caixa no mesmo lugar e com
   a mesma regra da frente. Se o fundo mudar, as coberturas seguem as zonas
   `título` e `assinatura`, e o teste renderiza o verso para conferir que
   não sobra tinta da arte debaixo delas. Na frente, o texto da palestra
   passou a dizer "em conjunto com a Universidade Caixa".

   **Assinatura**: vem impressa na arte, igual em todas as sessões. O campo
   "Signatário" saiu do admin, e o PDF não recebe mais esse dado; um valor
   antigo salvo numa sessão é ignorado (o servidor ainda o aceita, por
   compatibilidade, e mudá-lo por chamada direta ainda vale como mudança do
   conteúdo testado).

   **Logo Caixa**: o da arte foi redesenhado um pouco fora de proporção
   (razão 4,07 contra 4,205 do arquivo oficial). Como na arte anterior, por
   fidelidade à marca, o fundo é a arte com esse logo apagado (retângulo
   em cor de papel), e o código desenha no mesmo lugar o arquivo oficial
   (`caixa-oficial.png`, acima), só reduzido: mesma altura (29,8 pt) e
   mesmo centro (x 705 pt, sob "Em parceria com a"; `MARCA` em
   `functions/src/pdf/certificado.js`), ~4 pt mais largo que o da arte. A
   regra da marca não muda: sem o uso aprovado, o marcador "marca oficial
   pendente" ocupa esse lugar. Os outros logos (Alun Business, Alura, FIAP,
   PM3, StartSe) ficam como vieram na arte, sem regra de aprovação no
   sistema.

   Preparação (Pillow 11.3 com libjpeg-turbo; reproduz o arquivo do
   repositório byte a byte a partir do PNG da arte, 3508×2480 RGB):
   ```python
   from PIL import Image, ImageDraw
   im = Image.open("arte.png").convert("RGB")
   ImageDraw.Draw(im).rectangle((2676, 302, 3198, 443), fill=(254, 254, 254))  # apaga o logo Caixa
   im.save("fundo.jpg", "JPEG", quality=80, subsampling=2, optimize=True)
   ```
   300 dpi cabe no limite de 400 KB do anexo: com qualidade 80 e croma
   4:2:0 a arte fica em ~223 KB, e o resto do PDF (fontes, logo Caixa,
   texto e verso) soma ~93 KB no pior caso de tamanho (cada campo no limite
   com glifos todos diferentes, marca aprovada), ~315 KB no total. O teste
   trava o fundo em até 250 KB, o que deixa ~57 KB de folga. O PDF embute
   o JPEG como veio, cobrindo a página toda.

   **Zonas de grafismo** (`ZONAS` em `functions/src/pdf/certificado.js`):
   medidas no JPEG e no PNG de origem (vale a união), por dentro das linhas
   retas da moldura (px x 86–3419, y 90–2374; é o `INTERIOR`). Grafismo é
   pixel com algum canal abaixo de 248 (o papel é 253–255; com 252 o ruído
   do JPEG já acende). As manchas conexas são agrupadas (canto superior
   esquerdo, logos, "Em parceria com a", título, assinatura e as curvas
   dos cantos da moldura), e cada grupo vira o retângulo que o envolve,
   convertido para pontos e arredondado para fora. A diagonal do canto
   inferior direito vira quatro degraus (até x 745 ela não passa de y 85),
   e não um retângulo só, que tomaria do miolo tudo abaixo de y 166 até
   x 624. O logo Caixa apagado não é zona: o lugar é da marca.

   **Miolo**: o bloco central vai de 30 pt abaixo do título (y 383) a 28 pt
   acima da assinatura (y 155), ~228 pt de altura, numa coluna da largura
   do título com as réguas (x 140–703, ~562 pt); só o nome pode ir além
   (até 640 pt). O caso comum (nome curto e o título real da sessão, de 56
   caracteres) sai com o nome em 40 pt, o texto da palestra em 12 e o
   agradecimento em 10,5. Nomes de duas linhas deixam menos altura: os de
   teste, de 68 a 90 caracteres, ficam entre 33 e 27 pt, com o texto em
   11–11,5 e o agradecimento em 9,5–10 (nomes de largura parecida podem
   cair a ~24). Com o título de 180 o texto da palestra vai a quatro
   linhas: o nome curto fica em 34 pt, nomes de duas linhas em 25, e o
   pior caso permitido (nome de 150) em 22 pt, três linhas. O agradecimento
   nunca passa de max(474 pt, linha mais larga do texto da palestra)
   (`MEDIDA_AGRADECIMENTO`); no caso comum fica alguns pontos mais largo
   que o texto (473 sob 468). Na coluna inteira ele chegava a ~550 pt sob
   um texto de ~450 nos nomes de duas linhas, e o bloco alargava embaixo.
   A troca custou 1 pt nesses nomes com o título real e até 7 pt com o
   título de 180 (de 27–32 para 25).

   **Caracteres sem glifo na Inter** (CJK, emoji, a maioria dos símbolos):
   cada grafema assim sai como um "□", em qualquer campo. O pdf-lib 1.17
   desenhava o glifo vazio (.notdef) com 1 em e o media com 0,656, e o nome
   saía descentrado; com ~16 caracteres CJK, passava da moldura. Larguras
   zero, marcas bidi e seletores de variação saem antes (`limparTexto`), e
   a validação do nome no servidor (`cripto.validarNome`) não conta esses
   invisíveis: "A" mais um invisível era aceito no formulário e recusado
   pelo gerador no worker.

   **Agradecimento** (09/12/2026, texto do responsável do projeto): fecha o
   bloco central, abaixo do texto da palestra, um degrau menor que ele,
   com a última frase ("Obrigado por fazer parte dessa construção!") em
   SemiBold. O texto está em `AGRADECIMENTO`
   (`functions/src/pdf/certificado.js`), com a grafia "Caixa" da nova
   identidade. A preferência do nome continua a do DESIGN §8: uma linha de
   30 pt para cima antes de duas linhas maiores, e o mínimo de 22 pt antes
   de encolher o nome mais (o texto da palestra e o agradecimento descem
   até 9 e 8 pt primeiro). Nomes inteiros de símbolos largos ("⟷", "‱")
   ainda cabem, com o nome abaixo de 22 pt. Com entradas fora do comum
   nada cabe com o agradecimento: todos os campos no limite com esses
   símbolos, glifos de uso privado, ou um nome colado de setas como U+1F852
   (2,66 em na Inter; o formulário aceita) em palavras que gastam duas
   linhas cada. Aí o agradecimento sai, e nome e texto encolhem juntos até
   caber na faixa: o bloco nunca sobe no título nem desce sobre a
   assinatura (antes da revisão de 10/12/2026, esse nome de setas descia).
   Mudar o texto é mudar a constante e o literal do teste
   (`AGRADECIMENTO` em `functions/test/pdf.test.js`); textos bem mais
   longos que este exigem rever o encaixe (o teste do pior caso falha
   antes).

   **Se o fundo mudar**: (1) peça a arte em A4 paisagem (√2 : 1, tolerância
   de 0,5%), em RGB, de preferência em 300 dpi (3508×2480 px); se ela
   trouxer o logo Caixa, apague-o como acima e acerte `MARCA` (centro, base
   e altura do logo da arte); (2) converta para JPEG como acima e rode o
   teste de tamanho (se passar de 250 KB, baixe a qualidade para 75 ou a
   resolução para 2480×1754); (3) meça as zonas de novo, por exemplo com
   Pillow (as janelas de `grupo` valem para esta arte; numa arte nova,
   ajuste-as ao desenho dela):
   ```python
   from PIL import Image
   im = Image.open("fundo.jpg").convert("RGB"); W, H = im.size; px = im.load()
   kx, ky = 841.89 / W, 595.28 / H
   X0, Y0, X1, Y1 = 86, 90, 3420, 2375              # por dentro das linhas retas da moldura
   def grupo(cx, cy):                               # pelo centro da mancha (px, origem no topo)
       if (cx < 1100 and cy < 260) or (cx < 300 and cy < 520): return "canto superior esquerdo"
       if 260 <= cy <= 460 and cx < 2600: return "logos"
       if 230 <= cy < 300 and 2600 < cx < 3300: return "em parceria com a"
       if cx > 3300 and cy < 200: return "canto superior direito"
       if 600 < cy < 800: return "título"
       if 1900 < cy < 2200 and 1000 < cx < 2500: return "assinatura"
       if cx < 300 and cy > 2200: return "canto inferior esquerdo"
       if cx > 2500 and cy > 1700: return "canto inferior direito"
   tinta = {(x, y) for y in range(Y0, Y1) for x in range(X0, X1) if min(px[x, y]) < 248}
   zonas, topo = {}, {}
   while tinta:                                     # manchas conexas (8 vizinhos)
       pilha = [tinta.pop()]; m = []
       while pilha:
           x, y = pilha.pop(); m.append((x, y))
           for v in ((x + a, y + b) for a in (-1, 0, 1) for b in (-1, 0, 1)):
               if v in tinta: tinta.remove(v); pilha.append(v)
       xs, ys = [p[0] for p in m], [p[1] for p in m]
       g = grupo((min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2)
       if g is None: print("mancha sem grupo:", min(xs), min(ys), max(xs), max(ys)); continue
       z = zonas.setdefault(g, [W, H, 0, 0])
       zonas[g] = [min(z[0], min(xs)), min(z[1], min(ys)), max(z[2], max(xs) + 1), max(z[3], max(ys) + 1)]
       if g == "canto inferior direito":
           for x, y in m: topo[x] = min(topo.get(x, H), y)
   for g, (a, b, c, d) in zonas.items():
       print("%-24s x %.2f-%.2f  y %.2f-%.2f" % (g, a * kx, c * kx, 595.28 - d * ky, 595.28 - b * ky))
   for limite in (3100, 3200, 3300, X1 - 1):        # degraus da diagonal
       print("diagonal até x %.2f: y até %.2f" % ((limite + 1) * kx, 595.28 - min(y for x, y in topo.items() if x <= limite) * ky))
   ```
   Rode também com 250: se as zonas explodirem já em 248 (o papel da arte
   nova é mais escuro), use o maior limiar que ainda separa grafismo de
   papel e troque `LIMIAR_GRAFISMO` no teste. Atualize `ZONAS`, `INTERIOR`
   (se a moldura mudar de lugar), `MARCA` e, se o título ou a assinatura
   mudarem de lugar, confira `RESPIRO_TITULO` e `RESPIRO_ASSINATURA`;
   (4) atualize `FUNDO_PX`, `INTERIOR_PX`, `ZONAS_MEDIDAS`, `LOGO_DA_ARTE`
   e `SHA256_FUNDO` em `functions/test/pdf.test.js`: o hash trava o arquivo
   de propósito, para ninguém trocar o fundo sem medir as zonas, e o teste
   renderiza o fundo com o `pdftoppm` e lista qualquer grafismo fora delas
   (e qualquer tinta no lugar do logo apagado); (5) rode `npm test`, gere
   certificados de nome curto, nome longo, pior caso e sem marca aprovada,
   olhe as páginas, suba `TEMPLATE_CERTIFICADO` em `functions/src/config.js`
   e refaça o deploy das funções (passo 3). O arquivo precisa entrar no
   commit: sem ele nenhum certificado sai (é obrigatório como as fontes).
   **Sessões em andamento**: o worker gera o PDF com o código do momento
   do envio, e o envio de teste já feito numa sessão continua valendo
   depois do deploy. Faça a troca sem sessão real aberta ou encerrada com
   o envio ligado e envios na fila; se houver, pause a fila na aba Envios
   antes do deploy, refaça o envio de teste depois e só então retome.
5. **Site**: push na `main`; o workflow do GitHub Pages gera
   `assets/firebase-config.js` a partir dos secrets do repositório.
6. **No console**: login por e-mail e senha habilitado no Authentication
   (contas criadas no console) e a extensão Trigger Email instalada,
   observando a coleção `mail`. Confira o limite diário da conta SMTP (ver
   Operação).
7. No admin, **Preparar referências e escolas** grava os benchmarks, os
   modelos de ROI e as escolas oficiais que faltarem. A lista oficial de
   escolas também é gravada sozinha, uma vez, na primeira vez que o admin
   lista o catálogo ou cria uma sessão (ver Operação, Escolas).
8. **No primeiro deploy**, abra `/caixa/` e `/caixa/diagnostico/` com o
   console do navegador aberto (Chrome, Safari no iOS e Android). As chamadas
   precisam ir para `https://southamerica-east1-<projectId>.cloudfunctions.net/…`
   sem redirecionamento para `*.run.app`, e o console não pode mostrar
   violação de CSP. Se houver redirecionamento, a CSP bloqueia a chamada:
   acrescente o host ao `connect-src` das duas páginas (ver a seção
   seguinte).

## CSP das páginas do participante

O GitHub Pages não permite cabeçalhos HTTP, então a Content-Security-Policy
vai num `<meta http-equiv>` no `<head>` de cada página do participante
(`frame-ancestors` e relatórios de violação não funcionam em meta).

- `/caixa/` e `/caixa/diagnostico/`: `script-src` libera o próprio site, o
  SDK em `https://www.gstatic.com/firebasejs/10.13.2/` e o script inline da
  página pelo hash `'sha256-…'`. `connect-src` libera
  `https://*.cloudfunctions.net` (o id do projeto fica fora do repositório) e
  `http://127.0.0.1:5001`, o emulador local, que só é usado com `?emu=1` em
  `localhost`.
- `/caixa/obrigado/` e `/caixa/privacidade/` não têm script:
  `default-src 'none'`, mais estilos e fontes.

**Mudou o script inline, nem que seja um espaço ou um comentário? Recalcule
o hash.** Com o hash velho o navegador bloqueia o script e a página fica
parada em "Carregando". O hash é o sha256, em base64, do texto entre
`<script>` e `</script>` exatamente como o Jekyll entrega, isto é, sem as
marcas `{% raw %}` e `{% endraw %}`. Na raiz do repositório:

```sh
perl -0777 -ne 's/\{% (end)?raw %\}//g; print $1 if /<script>(.*?)<\/script>/s' caixa/diagnostico/index.html \
  | openssl dgst -sha256 -binary | openssl base64 -A; echo
```

Troque o valor depois de `sha256-` no meta da mesma página pelo resultado (o
mesmo comando vale para `caixa/index.html`). O padrão `<script>` sem
atributos pega só o script inline: os demais têm `src`. Para conferir no HTML
gerado, rode o comando sobre `_site/caixa/diagnostico/index.html` depois de
`bundle exec jekyll build`; o resultado tem de ser o mesmo. Se escapar algum
hash velho, a mensagem de bloqueio no console do navegador mostra o hash
esperado. O teste unitário `functions/test/privacidade-paginas.test.js` refaz
o cálculo nas duas páginas e falha com hash velho; ele também confere que a
versão e o texto curto do aviso são os mesmos em `src/conteudo/aviso.js`, na
página do aviso e no `AVISO_PADRAO` do diagnóstico.

## Operação

- **Sessão**: rascunho → aberta → encerrada → arquivada. Abrir exige o
  checklist completo (título, data, escolas reais em sessão não-demo, versões,
  benchmarks publicados, chaves de criptografia válidas, configuração do
  envio pós-conclusão), sorteia os códigos anônimos das escolas e congela
  as versões e os minutos até o envio do certificado. Em sessão de demonstração, os itens de certificado e e-mail
  não impedem abrir (ver "Demonstração sem a trava do certificado"). Mudança
  de metodologia depois disso = duplicar a sessão.
  Reabrir uma sessão encerrada só vale dentro do prazo de retenção (90 dias
  após o encerramento, ver Retenção automática); depois disso o servidor
  recusa e o caminho é duplicar a sessão.
- **Publicar a metodologia nova e abrir a sessão do evento** (`q-caixa-v3`
  e `pont-v2`, decisão de 14/12/2026; ver "Instrumento e pontuação"). A
  publicação não muda nenhuma sessão que já abriu: ela continua em
  `q-caixa-v2` e `pont-v1`, com a mesma instrução, os mesmos níveis e os
  mesmos arquivos, e pode ficar aberta durante a publicação, porque cada
  sessão é lida pelas versões que congelou. A regra nova só entra por
  sessão nova. O aviso de privacidade não muda nesta publicação, então a
  regra "nunca com sessão aberta" do item Privacidade não se aplica; mesmo
  assim, prefira um horário sem ninguém respondendo.
  1. *Publicar o site e, logo em seguida, as funções.* Primeiro o site
     (Deploy, passo 5; espere o workflow do GitHub Pages terminar), depois
     as funções (Deploy, passo 3). Nessa ordem, o intervalo entre os dois
     se comporta como hoje: o telão e o admin novos, falando com o servidor
     anterior, não recebem a régua da sessão (`escala`) e usam a de sempre,
     1,5 · 2,5 · 3,5, que é a única que aquele servidor aplica. Na ordem
     inversa, uma sessão nova aberta no intervalo já seria classificada
     pela `pont-v2` no servidor e desenhada pelo site anterior com os
     cortes antigos, que ele tem fixos. Em qualquer ordem, só duplique ou
     abra a sessão nova depois de os dois estarem publicados. Confira que
     o `firebase deploy` terminou sem erro em TODAS as funções do codebase
     `caixa` (as dez, da `caixaSessaoPublica` à `caixaManutencao`; a saída
     lista uma linha por função). Uma função que fique no código anterior
     não dá erro: lê a sessão `pont-v2` pela régua antiga. É o caso da
     `caixaRelatorio`, que geraria o PDF da sessão nova com os cortes 1,5 ·
     2,5 · 3,5. Se alguma falhar, repita o deploy antes de abrir a sessão.
  2. *Recarregar com força* (Cmd+Shift+R ou Ctrl+Shift+R) toda aba aberta
     do telão e do admin. Os scripts do site não têm versão no endereço:
     uma aba aberta continua com o código anterior até ser recarregada.
  3. *Duplicar, conferir e abrir.*
     - Na página da sessão atual, **Duplicar configuração** pede título,
       slug e data. A cópia nasce em rascunho, sem pessoas, respostas,
       envios nem registros, no modo anônimo e sem o envio de teste do
       certificado.
     - No rascunho, o quadro **Versões (previstas; congeladas ao abrir)**
       tem de mostrar questionário `q-caixa-v3` e pontuação `pont-v2`. Se
       mostrar `q-caixa-v2` ou `pont-v1`, as funções novas ainda não estão
       no ar: não abra.
     - Link. O participante entra por `/caixa/?s=<slug>`, e `/caixa/` sem
       `?s=` abre a sessão padrão. O slug só pode ser trocado com a sessão
       em rascunho, e o slug de uma sessão que já abriu só fica livre
       quando ela é excluída. Por isso a sessão nova não herda o slug da
       antiga: ajuste o slug dela ainda no rascunho e use o link e o QR
       novos (seção "Link e QR do participante"). Se o material do evento
       aponta para `/caixa/` sem `?s=`, basta usar **Definir como sessão
       padrão** na sessão nova, depois de abrir: com uma sessão em rascunho
       como padrão, `/caixa/` diz que o diagnóstico não está disponível. A
       antiga continua acessível pelo `?s=` dela.
     - Com o envio do certificado ligado, refaça o envio de teste (aba
       **Envios**), que a cópia não herda. Complete o checklist e use
       **Abrir sessão**. É na abertura que a sessão congela `q-caixa-v3` e
       `pont-v2`.
     - Responda um diagnóstico de teste pelo link novo e confira: a
       instrução nova na tela das perguntas; no telão, na aba Escolas, a
       nota da regra com os cortes 1,75 · 2,75 · 3,75; no Painel do admin, em
       "Notas metodológicas e versões", `q-caixa-v3` e `pont-v2`; no CSV,
       as linhas "Pesos na média geral" e "Cortes dos níveis". Gere também
       o relatório em PDF da sessão nova (**Baixar relatório (PDF)**) e
       confira, na página 3, em "Como a nota é calculada", os pesos e a
       frase "O nível 2 começa em 1,75, o nível 3 em 2,75 e o nível 4 em
       3,75": o PDF sai de outra função (`caixaRelatorio`), que os itens
       anteriores não exercitam. Se o PDF falar em 1,5, 2,5 e 3,5, essa
       função ficou no código anterior: refaça o deploy das funções.
       Depois invalide a resposta de teste (aba **Envios**, Suporte ao
       titular, **Invalidar submissão**), para ela não entrar no
       consolidado.
     - Se o link da sessão antiga já circulou, use **Encerrar coleta** nela
       quando a nova estiver valendo. O link antigo passa a dizer que a
       edição está encerrada, e os resultados dela continuam no painel, no
       CSV, no relatório e no histórico, pela regra antiga.
  4. *Voltar atrás.* Não é preciso desfazer a publicação, porque as duas
     regras convivem no código. A sessão antiga em `pont-v1` continua
     válida: se foi encerrada, **Reabrir coleta** (com motivo, dentro do
     prazo de retenção) a devolve à coleta com as mesmas versões, e
     **Definir como sessão padrão** nela devolve o endereço `/caixa/`. Não
     a arquive enquanto quiser esse caminho, porque sessão arquivada não
     reabre. A sessão nova pode ser encerrada e arquivada, ou, se só tiver
     testes, excluída depois de encerrada (ver "Excluir sessão"). Duas
     coisas não existem: abrir sessão nova na regra antiga (toda sessão
     nova congela as versões atuais) e comparar a edição antiga com a nova
     com variação (o histórico mostra as duas lado a lado). Não volte as
     funções para um código anterior a esta mudança enquanto houver sessão
     em `q-caixa-v3` e `pont-v2` fora do rascunho: aquele código não
     conhece nenhum dos dois, mostraria a sessão como indisponível ao
     participante e leria os resultados dela pela régua antiga.
- **Escolas**: a lista oficial das Escolas de Negócios da Caixa (recebida
  em 10/12/2026) está em `functions/src/conteudo/escolas.js`: CORED, DIAUD,
  DIJUR, VIART, VICOR, VIFIC, VIGOV, VIHAB, VISOL, VIMAR, VINAT, VIPES,
  VISUC e VIVAR, mais a opção "Outras", com ids fixos (`esc_cored`…
  `esc_outras`). Ela é gravada sozinha UMA vez: na primeira vez que o admin
  lista o catálogo (aba Escolas, página da sessão, Histórico) ou cria uma
  sessão, junto com o marcador `caixa_config/sementeEscolas`. Com o marcador
  gravado, a gravação automática não roda mais, então escola oficial
  removida (mesmo todas) não volta sozinha; o botão "Preparar referências e
  escolas" recria as que faltarem. A semente nunca altera escola já gravada
  (nome corrigido, inativa, ordem) e não duplica nome: oficial cujo nome já
  está no catálogo com outro id, como nome ou apelido, fica de fora (o botão
  lista essas em `escolasJaCadastradas`). Sessão nova, real ou de
  demonstração, nasce com todas as escolas ativas que não são fictícias; a
  demonstração só cai nas fictícias se não houver outra ativa. "Outras" fica
  sempre por último no cadastro do participante e na visão nominal (as
  listas por nome); no modo anônimo recebe um código sorteado como qualquer
  escola, e quem a escolhe é contado junto, num grupo só. Com "Outras" na
  sessão, a dica do cadastro diz para escolhê-la em vez de procurar o
  facilitador. Rascunhos criados antes da lista mantêm as escolas que
  tinham: troque na página da sessão. As fictícias antigas ("Escola 1" a
  "Escola 10") não são mais criadas; se existirem, aparecem depois das reais
  no catálogo e no seletor da sessão. O botão "Retirar escolas fictícias"
  da aba Escolas (ação `escolas.retirarFicticias`, só admin, com motivo)
  tira todas de uma vez. Escola fictícia sai do catálogo mesmo se usada em
  sessão de demonstração, em rascunho ou em sessão real arquivada direto do
  rascunho, porque o checklist barra abrir sessão real com fictícia e a
  sessão aberta guarda os rótulos congelados. Só sessão real que chegou a
  abrir (`abertaEm`) segura a escola; nesse caso ela é apenas desativada, e
  a resposta diz quais sessões a seguram (`presaPor`, em `desativadas`; nas
  rodadas seguintes, em `jaInativas`). Para tirá-la de vez, exclua antes a
  sessão que a segura, se for de teste. A resposta também
  lista os rascunhos que usavam escola removida; na página do rascunho, um
  aviso nomeia as escolas que saíram do catálogo, e o próximo salvar as
  tira. Duplicar uma sessão não copia escola que saiu do catálogo. No
  Histórico, a escola retirada continua na comparação por escola, marcada
  "(fora do catálogo)". A mesma regra vale para "Remover do catálogo" de
  uma fictícia; escola real continua sem remoção quando alguma sessão a
  usa. "Outras" também fica por último na invalidação por período.
- **Excluir sessão** (para limpar sessões de teste): ação `sessoes.excluir`
  (só admin), no fim da página da sessão. A sessão precisa estar em rascunho,
  encerrada ou arquivada; aberta, o servidor recusa. Primeiro a simulação
  (`simular: true`) conta o que será apagado e lista os bloqueios, sem gravar
  nada além da auditoria de leitura. A execução exige `confirmacao: true`,
  motivo (ao menos 5 caracteres), o slug digitado (`confirmarSlug`) e, em
  sessão real com respostas válidas, `aceitarPerdaRespostas: true`.
  - *Bloqueios*: certificado sendo gerado ou entregue agora (envio em
    `processing`, `generated` ou `sending`) ou e-mail da sessão ainda em
    entrega (`delivery.state` PENDING, PROCESSING ou RETRY). Espere alguns
    minutos. Envios agendados não bloqueiam: são apagados e não saem.
  - *Como apaga*: marca a sessão como `excluindo` (todas as outras ações
    passam a recusá-la, e o worker cancela o que for dela) e apaga, nesta
    ordem, links de projeção, envios, e-mails `caixa_` da coleção `mail`,
    rascunhos, participantes, submissões e o id da sessão nos papéis da
    equipe. Por último, numa transação, saem o agregado, o slug (que fica
    livre) e o documento da sessão; se ela era a sessão padrão, o padrão vira
    nenhum. Cada chamada apaga até `POLITICA.exclusaoSessaoMaxDocs` docs;
    `haMais: true` pede outra chamada (a tela repete sozinha), e uma exclusão
    interrompida retoma de onde parou com "Continuar exclusão".
  - *O que fica*: a auditoria (quem, quando, motivo e contagens, sem dados
    pessoais), as escolas, os benchmarks, o ROI, as outras sessões (inclusive
    as duplicadas desta) e os e-mails de outras áreas na coleção `mail`.
    Para só tirar uma sessão real da lista, prefira arquivar.
- **Envio pós-conclusão no checklist**: com o envio ligado, o item exige o
  título e a data por extenso que vão no PDF, uso das marcas aprovado, envio
  de teste válido e assunto do e-mail; em sessão real, também o arquivo
  oficial da marca no deploy (Deploy, passo 4). Mudar título, data por extenso,
  aprovação das marcas ou os campos do e-mail (assunto, assinatura,
  remetente, `from`, `replyTo`) invalida o teste. (O signatário saiu do
  admin em 10/12/2026: a assinatura vem impressa na arte do certificado.) Com o envio desligado, o
  item pede só o motivo da suspensão. Cada item do checklist traz `ok`
  (cumprido) e `bloqueia` (impede abrir); a sessão abre com todos os itens
  bloqueantes cumpridos.
- **Demonstração sem a trava do certificado** (decisão de 09/12/2026): em
  sessão de demonstração, os itens "Certificado configurado e testado",
  "Assunto do e-mail" e "Certificado suspenso com motivo registrado"
  continuam no checklist com o que falta, mas chegam com `bloqueia: false`
  (o admin os mostra como aviso, nem erro nem cumprido) e não impedem
  abrir; a abertura com pendência fica na auditoria
  (`pendenciasNaoBloqueantes`). A trava passa para o envio, com a mesma
  regra do checklist (`functions/src/prontidao.js`): a conclusão não cria
  envio de demonstração enquanto o item ou o assunto estiver pendente, nem
  para destinatário de teste (e quem concluiu assim não recebe depois); e
  o worker, no momento do envio, cancela o envio de demonstração cuja
  sessão passou a ter pendência, sem gerar PDF nem doc de `mail`, com a
  nota "certificado de demonstração sem configuração testada (falta: …)".
  O cancelamento é definitivo, então o worker só cancela depois de reler a
  sessão: o cache da rodada pode ser de antes de o admin cumprir o item.
  A regra de `sessoes.salvar` do item abaixo não recusa nada em
  demonstração: lá, mudar o conteúdo testado com o envio ligado é aceito,
  anula o teste e segura os certificados até o novo teste. O envio de teste
  (`envios.teste`) funciona como antes, e é ele que cumpre o item. Ele
  confere, no mesmo commit que registra o teste, se o conteúdo testado
  mudou enquanto o PDF era gerado (um salvar em outra aba); se mudou, não
  registra nem envia o teste e pede para refazê-lo, porque senão o item
  ficaria cumprido para um conteúdo que ninguém testou (vale também no
  rascunho). Sessão real fica com todas as travas.
- **Envio com a sessão aberta ou encerrada** (sessão real): o checklist não
  roda mais, e quem barra é o servidor (`sessoes.salvar`). Ele recusa ligar o envio, ou
  salvar com o envio ligado, quando o resultado deixa de cumprir o item
  acima: sem marca aprovada, sem o arquivo oficial (sessão real), sem teste
  válido ou sem assunto. Desligar o envio sempre passa. Por isso, mudar no
  meio da coleta um campo que invalida o teste pede: pausar a fila na aba
  **Envios** se houver envios agendados (o worker gera cada PDF com a
  configuração do momento do envio, inclusive para quem já está na fila),
  desligar o envio, alterar, refazer o envio de teste e religar. Quem
  conclui com o envio desligado não recebe depois (o painel não agenda
  envios retroativos), então feche esses campos antes de abrir.
- **Privacidade**: não há número mínimo nem máximo de respostas por escola
  (decisão de 09/12/2026, que substituiu a proteção de grupos pequenos,
  o antigo `k`, do PRD §7.2). Toda escola com ao menos uma resposta
  válida aparece no painel, no telão, no CSV, no histórico, nas recomendações
  e no ROI, e o total da Caixa soma todas elas; escola sem resposta aparece
  como "Sem respostas". Com poucas respostas, os números da escola podem ser
  os de uma única pessoa, e a diferença entre dois retratos seguidos do telão
  pode isolar a resposta de quem acabou de responder, em escola de qualquer
  tamanho. Isso foi aceito. A seção 04 do aviso de privacidade (`aviso-v4`)
  diz ao participante que, com poucas respostas, os números da escola podem
  ser os de uma única pessoa; que, com a escola exibida pelo nome, quem
  conhece o grupo pode reconhecer quem respondeu; e que os resultados são
  atualizados ao vivo, de modo que a diferença entre duas atualizações
  seguidas pode mostrar as percepções de quem acabou de responder. Não
  reintroduza supressão sem nova decisão e nova versão do aviso. O selo
  "amostra limitada" aparece em escola com menos de 3 respostas (1 ou 2) e
  só alerta, não esconde nada. É regra fixa, igual em toda sessão (decisão
  de 09/12/2026): não há campo no admin, e o limite vive só em
  `functions/src/motor/protecao.js` (`AMOSTRA_LIMITADA_ABAIXO_DE`); a visão
  o repassa em `sessao.amostraLimitadaAbaixoDe` apenas para o painel, o
  telão e o CSV dizerem "menos de 3 respostas". Sessões antigas podem ter
  `privacidade.k` e `privacidade.amostraLimitadaAbaixoDe` gravados (o
  segundo com 10, o antigo padrão): o servidor ignora os dois valores, um
  pedido de salvar que ainda os mande (admin.js antigo em cache) não dá
  erro nem os grava, e salvar o rascunho ou duplicar a sessão os descarta.
  Modo anônimo (Escola A, B…) por padrão;
  nominal só se a sessão permitir, com confirmação. No nominal, uma escola
  com uma resposta expõe a percepção de quem respondeu pelo nome da escola:
  diante do público, prefira o anônimo. Ao publicar uma mudança como esta:
  - nunca com sessão aberta: o cadastro recusa a versão antiga do aviso
    ("O aviso de privacidade foi atualizado. Recarregue a página.");
  - primeiro o site (Deploy, passo 5; espere o workflow do GitHub Pages
    terminar) e logo em seguida as funções (passo 3). Nessa ordem, o
    intervalo entre os dois erra para o lado protetor: o telão e o admin
    novos, falando com o servidor anterior, mostram a escola com 1 a 4
    respostas sem números ("Sem dados" no telão, "aguardando" no admin). Na
    ordem inversa, o telão e o admin antigos passam a mostrar escolas com
    n = 1 ao lado de textos que ainda falam em "escolas elegíveis" e "com ao
    menos k = 5 respostas". Depois do deploy das funções, recarregue com
    força (Cmd+Shift+R ou Ctrl+Shift+R) toda aba aberta do telão e do admin;
  - não reabra, até 7 dias depois do deploy das funções (o prazo dos
    rascunhos), sessão encerrada que tinha rascunhos em andamento. A versão
    do aviso só é conferida quando o rascunho é criado: quem deu ciência do
    `aviso-v3`, que prometia o mínimo de 5 respostas por escola, concluiria
    sob a regra nova vendo "Ciência do aviso de privacidade já registrada",
    sem ler o `aviso-v4`.
- **Telão**: login com papel ou link de projeção com validade de até 12 h,
  revogável. CSV agregado na página da sessão, com o mesmo recorte do painel
  (inclusive o modo anônimo). Telão, admin e CSV mostram a régua da sessão
  que está na tela (ver "Instrumento e pontuação"): numa sessão `pont-v2`,
  os cortes 1,75 · 2,75 · 3,75 e o peso de cada dimensão; numa `pont-v1`,
  os cortes 1,5 · 2,5 · 3,5, como sempre. O CSV de sessão `pont-v2` traz,
  logo depois da linha "Pontuação", as linhas "Pesos na média geral" e
  "Cortes dos níveis", e, nas notas metodológicas (as mesmas do admin e do
  PDF), uma nota a mais dizendo que a média de cada resposta é a média com
  pesos; o de sessão `pont-v1` sai igual ao de antes. No Histórico e em
  "Comparar edições" do admin, cada linha é arredondada pela régua da
  própria sessão, que o servidor manda no resumo (`escala`, com o id da
  pontuação e os cortes).
- **Relatório consolidado em PDF** (só admin): botão **Baixar relatório
  (PDF)** na página da sessão e no Painel. Sai de sessão que chegou a abrir:
  aberta (marcado como resultados parciais, com os dados do momento),
  encerrada ou arquivada; rascunho não. O admin escolhe na hora as escolas
  pelo nome (modo nominal, padrão quando a sessão permite) ou por código;
  a escolha não muda o modo do painel. Mesmo recorte do CSV, sem "em
  andamento". "Dados até" é o encerramento da coleta (ou a hora da
  geração, com a sessão aberta). "Outras" entra na tabela e no mapa de
  calor; no modo nominal não ganha ficha própria (no anônimo ganha, para
  não revelar qual código é "Outras"). O logo da Caixa só entra com
  `certificado.marcaAprovada`, como no certificado. O arquivo é gerado no
  servidor pela `caixaRelatorio` (Chrome headless, `src/relatorio/`) a
  partir do layout aprovado em 10/12/2026, com a Fira Sans embutida
  (`functions/assets/fontes`, licença OFL), e baixado direto. Se a medição
  ainda acusar página estourada depois dos ajustes automáticos, o PDF sai
  mesmo assim e o admin vê o aviso com as páginas. O relatório descreve a
  régua da sessão: as faixas de média por nível, as marcas de corte, o
  texto "Como a nota é calculada" e a regra das recomendações saem da
  escala congelada nela (`pont-v1` ou `pont-v2`). Cada geração vai para a
  auditoria (`exportar.pdf`: modo, status, revisão, páginas, versão do
  modelo do relatório).
- **Relatório de uma escola em PDF** (só admin, desde 17/12/2026): no mesmo
  botão, o campo **Relatório** escolhe o consolidado, uma escola ou **Um PDF
  para cada escola** (um por vez, em sequência; o navegador pode pedir para
  permitir vários downloads; um lote por vez, com o progresso no botão, e
  escola que falhar não para as outras). Aberto pelo Painel, o diálogo
  busca a sessão (`sessoes.obter`) para listar as escolas, que a lista de
  sessões traz só como contagem. É o relatório para entregar à escola: os
  resultados dela (média, distribuição por nível, as 10 dimensões,
  destaques, potencial de valor e prioridades) ao lado da **média das
  demais escolas juntas** (todas as outras respostas válidas da sessão, cada
  pessoa contando uma vez) e das referências Brasil e EUA. Nenhuma outra
  escola aparece por nome, código, contagem ou resultado próprio, e a média
  da Caixa também não (seria outra conta). A garantia está na VISAO, não só
  no modelo: `montarVisaoEscola` (`src/motor/visao.js`) não leva lista de
  escolas, mapa, ranking nem quem está em cada nível do ROI, e
  `src/relatorio/escola.js` só desenha o que recebe. Se só **uma** outra
  escola respondeu, a média das demais seria a dela: o relatório sai sem a
  comparação e diz por quê. Escola sem resposta válida não tem relatório
  (`failed-precondition`, motivo `sem_respostas`; o lote pula e conta).
  Modo, estados da sessão, "dados até" e logo seguem as regras do
  consolidado. No anônimo a escola sai como "Escola X" e nada diz que é
  "Outras"; no nominal, o relatório de "Outras" explica que o grupo reúne
  quem não achou a própria escola na lista. As maiores diferenças para as
  demais seguem a regra dos destaques (até duas acima e duas abaixo, empate
  declarado). O texto não traz a revisão do agregado (ela conta recálculos
  da sessão inteira e fica só na auditoria), e o rodapé encurta nomes de
  escola longos (o nome inteiro vai na capa). O arquivo leva a escola no nome
  (`-escola-<nome>` no nominal, `-escola-<código>` no anônimo). A resposta
  traz `relatorio: "escola"`, e a tela não baixa nada se pediu o de uma
  escola e veio outro (servidor ainda sem esta versão). Na auditoria,
  `exportacao: "pdf-escola"`, com `escolaId` e `comparacao`. Versão do
  modelo: `rel-escola-v1`.
- **Lote falso no telão (robô, QR vazado)**: não há App Check; a defesa é
  operacional, em dois passos.
  - *Alerta*: na aba Painel do admin, o Pulso traz `ritmo`, com as
    conclusões do último minuto (`ultimoMinuto`), o `limite` e `anomalo`.
    O limite é max(30, meta de público × 0,5); acima dele, `anomalo` fica
    `true`. Só o admin vê: a projeção (mesmo aberta com conta admin), o
    palestrante e a exportação recebem `ritmo: null`. Números em `POLITICA`
    (`ritmoAnomaloMinimo`, `ritmoAnomaloFracaoMeta`).
  - *Correção*: ação `submissoes.invalidarJanela` (só admin), com
    `{ sessaoId, de, ate, escolaId?, motivo, confirmacao: true, simular? }`.
    `de` e `ate` são instantes ISO 8601 com fuso (por exemplo,
    `2026-12-08T14:30:00-03:00`); sem fuso, o servidor recusa, porque o
    horário seria lido em UTC. A janela inclui as pontas e tem até 24 h.
    Simule primeiro (`simular: true`): a resposta traz o total de
    submissões válidas na janela, quantas já estavam invalidadas e a
    contagem por escola (nome e código, que só o admin vê), sem gravar
    nada. Depois execute com motivo (ao menos 5 caracteres) e confirmação:
    o servidor invalida até 500 submissões por chamada, das mais antigas
    para as mais novas (`haMais: true` pede outra chamada), cancela os
    envios pós-conclusão que ainda não saíram (com o atraso de 1 min,
    quase todos já saíram: para segurar os próximos enquanto confere,
    pause os envios na aba Envios antes), recalcula o agregado e grava
    na auditoria a contagem e o motivo, sem e-mail em claro. Cada submissão
    fica como na invalidação individual (`valida: false`,
    `motivoInvalidacao`, `invalidadaEm`, `invalidadaPor`), mais
    `invalidadaEmLote: true`. Quem respondeu de verdade dentro da janela
    também é invalidado: filtre pela escola, use a janela mais estreita
    possível e confira a simulação antes de executar.
- **Envio pós-conclusão**: com o envio ativo na sessão, cada conclusão válida
  cria, na mesma transação, um item em `caixa_envios` que vence
  `certificado.atrasoMinutos` depois da conclusão. O valor é de cada sessão,
  de 1 a 1440, no campo "Minutos até o envio" da configuração do
  certificado: editável só em rascunho e congelado na abertura. O padrão é
  de 1 min para as sessões criadas desde 10/12/2026 (antes, 30); as criadas
  antes, e as cópias delas, guardam 30 até alguém mudar o campo. Como o
  worker roda a cada minuto, o certificado sai entre o atraso e o atraso
  + 1 min. O `caixaWorkerEnvios` reivindica os vencidos, gera o PDF
  nominal e grava o documento em `mail`; a extensão Trigger Email entrega por
  SMTP e o worker concilia o estado (aceito, nova tentativa com espera
  crescente, devolvido, falha ou entrega incerta). Em sessão de demonstração,
  só destinatários de teste recebem, e só com o item "Certificado
  configurado e testado" cumprido (na conclusão e no momento do envio). A
  aba **Envios** do admin mostra a fila
  com dados mascarados e permite cancelar, reenviar com motivo, pausar tudo,
  enviar um teste e buscar um participante para suporte.
- **Vazão do worker**: uma instância por vez, a cada minuto. Ela reivindica
  os vencidos em lotes de 25 e processa até 5 em paralelo, repetindo até
  esvaziar a fila, chegar a 150 envios na rodada ou gastar 40 s. Fila
  atrasada (item vencido há mais de 5 min, ou sobra no fim da rodada) gera
  `logger.warn` no log da função. O teto de 150 por minuto fica acima do pico
  previsto (100 conclusões em 60 s); números em `POLITICA`
  (`functions/src/config.js`), a calibrar com o SMTP real.
- **Limite diário do SMTP (gate)**: a extensão entrega pela conta SMTP
  configurada nela. Uma conta Gmail comum aceita cerca de 500 destinatários
  por dia (Google Workspace aceita mais), e essa cota é dividida com os
  envios de teste e com as outras áreas que usam a coleção `mail`. Passada a
  cota, o SMTP recusa; o worker trata como falha temporária e tenta de novo
  após 2, 10, 30 e 120 minutos; depois disso o item fica em falha e só sai
  com reenvio manual na aba **Envios**. Antes de abrir uma sessão real,
  confirme que o público esperado, somado aos testes e aos e-mails das
  outras áreas no mesmo dia, cabe na cota; se não couber, troque o
  remetente antes.
- **Rate limit tolerante a NAT**: numa sala com Wi-Fi do evento ou proxy
  corporativo, todo mundo sai pelo mesmo IP. Os contadores ficam em memória,
  por instância, numa janela deslizante de 60 s. O IP é o último item do
  `X-Forwarded-For`, o que o front-end do Google acrescenta (os anteriores
  podem vir forjados pelo cliente).
  - `caixaSessaoPublica`: a resposta pública fica 3 s em cache por slug, e
    leituras simultâneas do mesmo slug viram uma só. O cache é consultado
    antes do limite, então só a leitura do banco conta nas 90 chamadas por
    minuto por IP: a sala inteira abre a landing sem bloqueio, e quem varia
    o slug continua limitado.
  - `caixaRascunhoCriar` (cadastro): limite próprio de 600 por minuto por
    IP, o tamanho de uma sala cheia com folga.
  - Chamadas com token (`caixaRascunhoObter`, `caixaRascunhoSalvar`,
    `caixaEnviar` e o link de projeção no `caixaPainel`): 180 por minuto por
    token, sem limite por IP.
  - Acima do limite, a resposta é `resource-exhausted` com mensagem
    genérica. Como a contagem é por instância, o limite efetivo cresce com o
    número de instâncias (até 20 nas callables públicas).
- **Retenção automática** (`caixaManutencao`, todo dia às 03:00 de
  Brasília):
  - rascunhos: apagados 7 dias depois do início, concluídos ou não (ao
    concluir, o contato sai do rascunho na hora);
  - cópias em `mail` (e-mail em claro, nome e PDF): apagadas 7 dias depois
    de o envio terminar como aceito, devolvido ou em falha, e 30 dias depois
    quando a entrega fica incerta (a cópia serve para conferir o status
    antes de um reenvio). Como rede de segurança, qualquer cópia de envio
    desta área com mais de 30 dias sai, e as de teste saem em 7 dias;
  - dados pessoais da sessão, 90 dias após o encerramento (o aviso de
    privacidade promete "nome, e-mail e o vínculo com a resposta: até 90
    dias após a sessão"). Para cada sessão encerrada ou arquivada cujo
    encerramento passou do prazo, a rotina apaga `participantes` (nome e
    e-mail cifrados; o id é a HMAC do e-mail), os itens de `caixa_envios`,
    as cópias em `mail` ligadas à sessão (inclusive as de teste) e os
    rascunhos que restarem; tira o vínculo das submissões
    (`participanteId` vira `null`) e limpa os destinatários de teste da
    sessão demo. Submissões, já sem vínculo com pessoas, e agregados ficam:
    painel, CSV e histórico não mudam. No fim, a sessão ganha
    `piiExcluidaEm` (também na lista de sessões do admin) e a auditoria
    registra `retencao.excluirPii`, com ator `sistema` e só contagens;
  - o prazo conta de `encerradaEm`, gravado ao encerrar (ao reencerrar
    uma sessão reaberta, vale o novo). Sessão antiga sem esse campo conta
    do fim do dia da sessão, no horário de Brasília; sem nenhuma data,
    nada sai. Sessão aberta ou em rascunho nunca é tocada;
  - o trabalho anda em lotes de 400 documentos, com teto de 5.000
    documentos e 10 sessões por execução. O que sobrar fica para o dia
    seguinte: a rotina é idempotente e só marca a sessão quando todos os
    passos terminam. Execuções parciais também vão para a auditoria, com
    `concluida: false`;
  - os prazos ficam em `POLITICA` (`functions/src/config.js`):
    `retencaoPiiDias` (90) e `retencaoPiiDemoDias` (sessões de
    demonstração; hoje também 90, e pode ser reduzido sem mexer nas sessões
    reais). Mudar o prazo exige rever o aviso de privacidade;
  - antes do prazo, a exclusão é por pessoa, na ação de titular do admin
    (ver Limites). A trilha de auditoria não entra nesta rotina: ela não
    guarda dado pessoal em claro, só e-mails mascarados, e segue a política
    institucional de logs.

## Limites e pendências antes de publicar

- **Marca oficial Caixa**: cores, tipografia e forma seguem os tokens
  publicados pela Central da Marca (marca.caixa.gov.br), num lugar só
  (`caixa/assets/caixa.css`, com a origem de cada cor e a tabela de
  contraste). As fontes Caixa Display/Text são proprietárias e não vêm no
  repositório: a pilha usa as originais se estiverem instaladas e cai na
  Fira Sans (OFL). O PDF do certificado ainda usa a Inter incorporada. O
  grafismo das páginas é genérico (planos diagonais), sem o X do símbolo; os
  arquivos oficiais de grafismo exigem login na Central da Marca. O fundo do
  certificado é arte do projeto com a identidade da Alun Business, não
  grafismo oficial da Caixa (ver Deploy, passo 4). O logo oficial
  (`caixa/assets/marca/caixa-logotipo.svg`, arquivo intacto da Central da
  Marca, uso autorizado em 09/12/2026) está no cabeçalho de todas as
  páginas, inclusive admin e telão. O certificado segue o fluxo próprio: usa
  o mesmo logo rasterizado (`functions/assets/marca/caixa-oficial.png`, ver
  Deploy, passo 4), no lugar do logo da arte, que foi apagado do fundo,
  só quando o uso das marcas está aprovado na sessão. Sem
  aprovação, ou se o arquivo faltar no deploy, o PDF sai com o marcador
  "marca oficial pendente", aceito só em sessão de demonstração. O
  checklist cobra a marca só quando o envio está ligado: aí, sessão real não
  abre sem o uso das marcas aprovado, sem o arquivo oficial no deploy e sem
  envio de teste válido. Com o envio desligado, a sessão abre com o motivo
  da suspensão. Depois da abertura vale a regra do servidor descrita em
  Operação. Em sessão real com as marcas aprovadas e sem o arquivo, o envio
  de teste é recusado e o worker não gera o PDF.
- **Resolução do certificado impresso**: desde a arte de 10/12/2026 o fundo
  tem 300 dpi (3508×2480 px) e já traz os outros logos e a assinatura; o logo Caixa oficial (1682×400 px) sai a ~1.000 dpi com
  29,8 pt de altura. O texto é vetorial. A arte em si tem o texto da
  assinatura e os logos um pouco macios (vieram assim no PNG), o que só se
  nota de perto na impressão.
- **Remetente institucional**: domínio com SPF, DKIM e DMARC configurados,
  remetente autorizado, cota diária compatível com o público (ver Operação)
  e envio de teste aprovado antes do go-live.
- **Aviso LGPD (`aviso-v6`, 09/12/2026)**: sem trechos "a confirmar" desde
  a `aviso-v5`. O
  controlador (AOVS Sistemas de Informática S.A., do Grupo Alun, com CNPJ e
  sede) e o canal do titular e do encarregado (`privacidade@alura.com.br`)
  vêm da Política de Privacidade do Grupo Alun, v1.0 de 24/03/2026, que é o
  mesmo texto em `fiap.com.br/politica-de-privacidade` e
  `alura.com.br/politica-de-privacidade`. A política não nomeia o
  encarregado, e o aviso também não. Se o grupo mudar razão social, CNPJ,
  sede ou canal, atualize o aviso e suba a versão. Três pontos são decisões
  deste projeto, que a política do grupo não traz para este caso:
  - a base legal (legítimo interesse, art. 7º, IX). A ciência do cadastro
    continua não sendo consentimento;
  - a cláusula de que, no que divergirem, este aviso prevalece sobre a
    política geral, que também não amplia as finalidades nem o uso
    compartilhado. A política geral prevê marketing com consentimento e
    compartilhamento com parceiros para publicidade, e este aviso promete
    menos (seção 03);
  - a linha sobre o papel da Caixa, que acompanha os resultados como diz a
    seção 04.

  A `aviso-v6` corrigiu, logo depois da publicação da v5, o que uma
  revisão independente achou de promessa maior que o sistema: as respostas
  individuais sem vínculo ficam sem prazo (a retenção só tira o
  `participanteId`); as cópias no provedor de e-mail e os registros
  técnicos de acesso ficam fora da rotina e podem estar fora do país
  ("no Brasil" vale só para o banco); o GitHub Pages hospeda as páginas; e
  as cópias em `mail` guardam nome, e-mail e anexo em texto aberto até
  serem apagadas. O teste "aviso v6" em
  `functions/test/privacidade-paginas.test.js` amarra cada frase a esses
  fatos. Se a área jurídica do grupo ou a Caixa pedirem outra redação, ou
  se um desses fatos mudar (por exemplo, uma regra que apague os enviados
  da conta SMTP), mude a página e suba para `aviso-v7`. A região do banco
  foi conferida nos metadados do Firestore em 09/12/2026: `(default)` em
  `southamerica-east1`. O prazo de 90 dias para dados pessoais é aplicado
  pela manutenção diária (ver Operação); quem mudar `retencaoPiiDias` muda
  o aviso junto. Cópias em fornecedores (SMTP) continuam fora da rotina e
  precisam de política própria; o aviso diz isso ao titular. Backups do
  banco, se forem criados, também ficam fora da rotina e exigem rever o
  aviso. A regra de publicação vale para
  as próximas versões: nunca com sessão aberta, primeiro o site e logo
  depois as funções. Com sessão aberta, o cadastro recusa a versão antiga
  do aviso, e quem estiver com a página aberta precisa recarregar. Na v5 a
  ordem saiu invertida: as funções foram publicadas em 09/12/2026 antes do
  push do site, e nesse intervalo a ciência foi gravada como `aviso-v5`
  enquanto a página publicada ainda era a v4.
- **Sessões coletadas sob o `aviso-v3`** (verificar antes do deploy das
  funções que encerram o número mínimo): o `aviso-v3` prometia ao
  participante um mínimo de 5 respostas por escola antes de qualquer
  resultado. Com as funções novas, painel, telão, CSV e histórico passam a
  mostrar também, nas sessões já encerradas ou arquivadas, as escolas com 1
  a 4 respostas. O código não tem barreira para isso: a decisão foi não
  travar o sistema, o `privacidade.k` antigo é ignorado, e as submissões
  não guardam a versão do aviso (ela fica só em `participantes`, que a
  retenção apaga). Antes de publicar, confira em modo só leitura se existe
  sessão real (não demo), fora de rascunho, com alguma escola entre 1 e 4
  respostas válidas. Se existir, decida com o responsável antes do deploy:
  excluir a sessão (arquivar não basta, o histórico inclui sessões
  arquivadas), avisar quem respondeu ou manter o recorte antigo só para
  ela, com um campo congelado na abertura (por exemplo
  `privacidade.regra`), nunca inferido do `k`. Se não existir, registre a
  verificação e siga.
- **CSP do admin e do telão**: `/caixa/admin/` e `/caixa/apresentacao/`
  ainda não têm CSP. Ela precisa ser testada com login real (Auth, Safari no
  iPad) antes de publicar.
- **Piloto do instrumento**: nenhuma versão passou por piloto. Os textos do
  `q-caixa-v3` e os pesos e cortes da `pont-v2` são decisão de produto de
  14/12/2026 e precisam de validação antes de uso em escala. Ficaram para
  depois: reescrever as alternativas dos níveis 3 e 4 para dizerem em
  quanto da organização a prática acontece, o que pede teste prévio com
  poucas pessoas e uma versão nova do instrumento; uma pergunta opcional
  depois do envio, fora da nota, sobre perguntas em que nenhuma alternativa
  descrevia a realidade; e reler as respostas reais pela régua nova, fora
  do sistema, só para leitura e sem dado pessoal, para conferir pesos e
  cortes.
- **Referências externas**: fonte primária da série EUA a validar; metadados
  completos da amostra brasileira a receber.
