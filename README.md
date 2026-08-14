MSCRobot
========

Vigia o Google Flights procurando uma passagem **ida e volta** cujo total fique dentro de
um alvo de preço, respeitando um período de viagem, e notifica no Telegram.

O fato central do domínio
-------------------------

Cada célula do calendário do Google Flights já contém o **total da viagem completa**
(ida + volta) para o par (data de ida selecionada, data daquela célula). O site nunca
expõe o preço de uma perna isolada.

Isso foi verificado ao vivo: com a ida fixada em `2026-09-07`, a célula de volta de
`2026-09-17` marcava `3599 Brazilian reals`, e a página de resultados desse par exato
dizia `From 3599 Brazilian reals round trip total`.

Portanto **os preços nunca são somados**. Somar duas células dobra o valor e torna
qualquer alvo realista inalcançável.

Como a busca funciona
---------------------

1. Monta a URL `/travel/flights/search?tfs=...` diretamente ([src/tfs.ts](src/tfs.ts)),
   sem preencher formulário. O `tfs` é um protobuf em base64url; o encoder reproduz
   byte a byte uma URL gerada pela própria interface do Google.
2. Abre o calendário de ida e o **rola para a direita** até cobrir o período pedido.
   O grid contém o ano inteiro (com a data pronta em `data-iso`), mas o Google só
   *precifica* os meses que já foram exibidos: 48 datas no início, e cada rolagem de uma
   largura de viewport renderiza ~2 meses a mais, acumulando. Medido em POA→MCO:

   | rolagens | datas com preço | alcance |
   |---|---|---|
   | 0 | 48 | 2026-09-30 |
   | 1 | 109 | 2026-11-30 |
   | 2 | 171 | 2027-01-31 |
   | 3 | 230 | 2027-03-31 |
   | 5 | 330 | 2027-07-09 (satura) |

   Esses valores são **apenas uma dica**: são calculados contra a volta que estiver
   selecionada no momento, então oscilam.
3. Para cada data de ida candidata, recarrega a página com aquele par e clica na ida.
   O calendário passa a mostrar, para cada data de volta, o total da viagem daquele par.
4. Filtra as voltas pela janela `período ± tolerância`.
5. **Confirma** os melhores candidatos abrindo a página de resultados do par concreto e
   lendo o rótulo `round trip total`. Só um total confirmado gera notificação.

O passo 5 existe porque os preços do calendário de ida realmente derivam — numa medição,
a célula de `09-07` indicava R$4.265 enquanto o par real `09-07 → 09-17` custava R$3.599.

Requisitos
----------

- Node.js 20+
- `npm install && npx playwright install chromium`
- `npm run build` (o projeto é TypeScript; o que roda é `dist/`)

Uso
---

```bash
npm start -- --origin GRU --destination MCO --start 2026-09-01 \
             --months 3 --period 10 --target 3800
```

O alvo é sempre o **total da ida e volta**. Para uma varredura de 6 meses:

```bash
npm start -- -o POA -d MCO -s 2026-09-01 -m 6 -p 10 -t 3800 --candidates 12
```

O Google precifica cerca de 11 meses à frente; além disso o calendário para de crescer.
Quando o período pedido não é totalmente precificado, a execução avisa
(`AVISO: o Google só precificou até ...`) em vez de silenciosamente varrer menos.

| Flag | Padrão | Descrição |
|---|---|---|
| `-o, --origin` | — | código IATA (`GRU`) ou id de entidade (`/m/017575`) |
| `-d, --destination` | — | idem |
| `-t, --target` | — | total máximo aceitável da viagem |
| `-s, --start` | amanhã | primeira data de ida considerada |
| `-m, --months` | 3 | quantos meses varrer a partir de `--start` (até 12) |
| `-p, --period` | 10 | duração da viagem em dias |
| `--tolerance` | 0 | ± dias em torno de `--period` |
| `--candidates` | 8 | quantas datas de ida abrir |
| `--confirm` | 5 | quantos pares verificar na página de resultados |
| `--currency` | BRL | moeda pedida ao Google |
| `--adults` | 1 | passageiros (1-9) |
| `--seat` | economy | `economy`, `premium_economy`, `business`, `first` |
| `--headful` | — | roda com janela visível |
| `--dry-run` | — | não envia Telegram, só imprime |
| `--notify-misses` | — | avisa também quando nada atinge o alvo |

Códigos de saída: `0` achou dentro do alvo, `1` não achou, `2` configuração inválida,
`3` falha na execução.

Notificações
------------

Crie um `.env` na raiz:

```
TELEGRAM_TOKEN=123:ABC
TELEGRAM_CHAT_ID=987654321
```

E confira a configuração antes de agendar qualquer coisa:

```bash
npm run test:telegram
```

Esse script valida o token (`getMe`), envia uma mensagem real e falha com mensagem
específica para cada erro comum: 401 (token errado), 400 (chat não encontrado — envie
`/start` ao bot) e 403 (bot bloqueado).

**Quando você recebe mensagem.** A [política de alerta](src/alertPolicy.ts) existe porque
notificar a cada execução que encontra um preço bom significa 24 mensagens idênticas por
dia — o alerta deixa de ser lido. As regras:

| Situação | Notifica? |
|---|---|
| Primeiro preço dentro do alvo | sim (`first-match`) |
| Novo mínimo, ao menos R$1 abaixo do último avisado | sim (`new-best`) |
| Mesmo preço, ou pior | não |
| Preço segue válido, mas faz 7 dias sem aviso | sim (`still-available`) |
| Nada dentro do alvo | não, a menos que use `--notify-misses` |
| Falha na execução | sim na primeira, depois silêncio de 6h |
| Volta a funcionar após falha avisada | sim |

O estado fica na tabela `notification_state`, com chave por rota + período + alvo — então
dois vigias da mesma rota com alvos diferentes não interferem um no outro.

**Detalhes de implementação.** As mensagens vão em texto puro: preços e datas contêm `_`,
`*` e `.`, que fazem a API rejeitar payloads Markdown com HTTP 400. O envio é `fetch`
direto na Bot API — `sendMessage` é um POST, não justificava carregar uma biblioteca e sua
árvore de dependências. O cliente respeita o `retry_after` do HTTP 429, tenta de novo em
erro 5xx e de rede, e **não** insiste em 400/401/403, que são erros de configuração e
falhariam igual para sempre. Mensagens acima de 4096 caracteres são quebradas em limites
de linha, para que nenhuma tabela seja cortada no meio.

Execução agendada
-----------------

As rotas vigiadas ficam em [watches.json](watches.json):

```json
{
  "schedule": "0 * * * *",
  "timezone": "America/Sao_Paulo",
  "jitterSeconds": 300,
  "defaults": { "months": 6, "period": 10, "candidates": 8, "confirm": 5 },
  "watches": [
    { "id": "poa-mco-10d", "origin": "POA", "destination": "MCO",
      "start": "+7d", "period": 10, "target": 3800, "enabled": true }
  ]
}
```

`start` aceita data absoluta (`2027-01-15`) ou relativa (`+7d`, `+2w`, `+3m`). Prefira a
relativa: um vigia que roda por meses com data fixa vira data no passado, e aí toda
execução morre na validação.

```bash
npm run schedule           # roda no cron do watches.json (processo fica aberto)
npm run schedule:once      # roda todos os vigias uma vez e sai
node dist/scheduler.js --watch poa-mco-10d --once
node dist/scheduler.js --cron "0 */4 * * *"
```

Comportamento:

- **Valida tudo na largada.** Cada vigia é convertido no argv exato do processo filho e
  passado pelo mesmo `loadConfig` que o filho usa. Um código de aeroporto errado falha ao
  iniciar o agendador, não às 3 da manhã.
- **Interpreta o código de saída** em vez de presumir. `0` achou, `1` não achou (não é
  erro), `2` configuração inválida (para o agendador), `3` falha na execução.
- **Sequencial, com jitter.** Vários browsers batendo no Google ao mesmo tempo é
  exatamente o padrão que rende verificação anti-bot. Há uma pausa entre vigias e um
  atraso aleatório antes de cada lote.
- **Não empilha execuções.** Uma busca leva minutos; se o disparo anterior ainda estiver
  rodando, o novo é pulado.
- **Grava log em `logs/scheduler-AAAA-MM-DD.log`**, porque o console de um agendador se perde.

Vale lembrar: com `npm run schedule` o processo precisa continuar aberto — fechou o
terminal ou reiniciou o PC, o vigia morre.

### Tarefa Agendada do Windows (recomendado)

`--once` torna o mesmo arquivo utilizável pelo Agendador de Tarefas, que prefere um
processo que inicia, trabalha e termina a um daemon residente. É o único modo que
sobrevive a fechar o terminal e a reiniciar o PC:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-task.ps1 -IntervalHours 4
```

O [instalador](scripts/install-task.ps1) registra a tarefa com:

- **`StartWhenAvailable`** — recupera a execução perdida enquanto o PC estava desligado.
- **`IgnoreNew`** — nunca empilha buscas se a anterior ainda estiver rodando.
- **Principal interativo** — roda na sua sessão, **sem armazenar senha**. Em troca, não
  roda se você fizer logoff completo.
- **Limite de 1h por execução** e 2 tentativas em caso de falha.
- `-WakeToRun` é opcional e está desligado: um notebook acordando de madrugada costuma
  incomodar mais do que as execuções perdidas, que o `StartWhenAvailable` recupera.

```powershell
Start-ScheduledTask -TaskName MSCRobot      # rodar agora
Get-ScheduledTaskInfo -TaskName MSCRobot    # ultimo resultado (0 = sucesso)
powershell -File scripts\install-task.ps1 -Remove
```

Neste modo quem manda no intervalo é a tarefa; o campo `schedule` do `watches.json` só
vale para `npm run schedule`. Passe os parâmetros de busca pelo `watches.json`, nunca pela
linha de comando da tarefa: uma data fixa em `--start` vira passado e quebra todas as
execuções seguintes.

Desenvolvimento
---------------

O projeto é TypeScript com `strict` e `noUncheckedIndexedAccess` — esse segundo obriga a
tratar todo acesso indexado, que é exatamente onde estavam os pontos frágeis do código
(`cells[0]`, `cells[cells.length - 1]`, `matches[0]`).

```bash
npm run typecheck   # src, test e scripts, sem emitir
npm run build       # src -> dist (o que a Tarefa Agendada executa)
npm test            # 71 testes, sem abrir browser
```

Os testes rodam direto dos `.ts` via `tsx`. O Node 20 não descobre `.ts` nem aceita glob
em `--test`, então [test/run.ts](test/run.ts) importa cada `*.test.ts` da pasta — um teste
novo é encontrado sem mexer em configuração.

**Depois de mudar o código, rode `npm run build`**: a Tarefa Agendada executa
`dist/scheduler.js`, não o fonte.

Dados
-----

SQLite em `data/flights.db` ([src/db.ts](src/db.ts)):

- `trips` — um registro por (rota, ida, volta) com o total confirmado. Tem
  `UNIQUE (origin, destination, depart_date, return_date)` e faz upsert, então reexecuções
  atualizam em vez de duplicar.
- `calendar_prices` — snapshots crus do calendário, com a data-âncora que estava fixa
  durante a leitura. Útil para histórico e depuração.

```bash
npm run report                   # 25 viagens mais baratas armazenadas
npm run report -- GRU MCO 3800   # viagens de uma rota dentro de um alvo
```

Testes
------

```bash
npm test
```

Cobrem o encoder `tfs` (incluindo a comparação byte a byte com a URL real do Google), o
parser de preços, a lógica de janela/candidatos e o fluxo completo de `findTrips` com um
cliente falso — sem abrir browser.

Estrutura
---------

| Arquivo | Responsabilidade |
|---|---|
| [src/index.ts](src/index.ts) | CLI, orquestração, log e notificação |
| [src/config.ts](src/config.ts) | flags nomeadas, env vars e validação |
| [src/tfs.ts](src/tfs.ts) | encoder protobuf e montagem da URL |
| [src/googleFlights.ts](src/googleFlights.ts) | page object Playwright, consent, retries, detecção de bloqueio |
| [src/calendarParser.ts](src/calendarParser.ts) | leitura de moeda/valor dos rótulos aria |
| [src/tripFinder.ts](src/tripFinder.ts) | lógica de busca (testável, sem browser) |
| [src/scheduler.ts](src/scheduler.ts) | execução agendada dos vigias |
| [src/watches.ts](src/watches.ts) | leitura e validação do watches.json |
| [src/db.ts](src/db.ts) | SQLite com upsert |
| [src/notifier.ts](src/notifier.ts) | Telegram via Bot API, com retry e corte de mensagem |
| [src/alertPolicy.ts](src/alertPolicy.ts) | decide o que merece notificação (puro, testável) |
| [scripts/test-telegram.ts](scripts/test-telegram.ts) | verificação da configuração do Telegram |
| [scripts/probe_calendar.ts](scripts/probe_calendar.ts) | sonda que valida a estrutura do DOM ao vivo |
| [scripts/probe_months.ts](scripts/probe_months.ts) | sonda que mede o ganho de meses por rolagem |
| [scripts/report.ts](scripts/report.ts) | relatórios do banco |
| [scripts/install-task.ps1](scripts/install-task.ps1) | registra/remove a Tarefa Agendada do Windows |
| [legacy/](legacy/) | versão anterior, preservada para referência |

Notas de robustez
-----------------

- Espera por condições (`waitForSelector`, `waitForFunction` até haver células com preço)
  em vez de `sleep` fixo. A rolagem de meses para quando duas tentativas seguidas não
  rendem novos preços, com teto de 12 rolagens.
- Reaproveita cookies em `data/browser-state.json` para não reencontrar o banner de
  consentimento a cada execução.
- Detecta verificação anti-bot e falha com `BlockedError` em vez de raspar uma página errada.
- O parser exige um símbolo ou nome de moeda no rótulo; sem isso retorna `null` em vez de
  adivinhar (na versão anterior, um rótulo sem moeda produzia o dia do mês como preço).
- `--currency` muda o valor pedido ao Google, mas o parser foi validado com `hl=en`.
  Outros idiomas exigem estender `CURRENCY_NAMES` em
  [src/calendarParser.ts](src/calendarParser.ts).

Próximos passos
---------------

- Agendador (cron / GitHub Actions) para rodar periodicamente e alertar só em mudanças.
- Alerta por variação de preço, comparando com o histórico em `trips`.
- Em produção, considerar APIs oficiais (Amadeus, Kiwi) para evitar problemas de ToS e
  quebras de layout.
