# Cretli — instrukcje dla Claude Code

## Koszty kluczy API w czacie

Gdy użytkownik pyta o wydatki na klucze API w Cretli, pokaż aktualny raport przez
`widget_show({ type: "usage", props: {} })` i wklej zwróconą linię `cretli-widget id=`
w osobnym wierszu. Widok globalny obejmuje koszty kluczy, budżety z bieżącej
przeglądarki i historię tytułów oraz podpowiedzi. Wariant z `chat_id` pomija
raport kluczy. Suma zużycia z 7 dni w odpowiedzi tekstowej narzędzia obejmuje
inny zakres niż miesięczny koszt kluczy.

## Todo i zadania

**W tym projekcie todo tworzy się wyłącznie przez Cretli MCP, nie przez `TaskCreate`.**

Zamiast `TaskCreate` używaj:
```
mcp__cretli_bridge__mcp__cretli_builtincretl__todo_create
```

Zamiast `TaskList` / `TaskUpdate` używaj:
```
mcp__cretli_bridge__mcp__cretli_builtincretl__todo_list
mcp__cretli_bridge__mcp__cretli_builtincretl__todo_update
mcp__cretli_bridge__mcp__cretli_builtincretl__todo_show
mcp__cretli_bridge__mcp__cretli_builtincretl__todo_next_ready
```

Nazwy powyżej obowiązują w czatach uruchamianych przez Cretli (most `cretli_bridge`).
Zewnętrzny klient podłączony przez `.mcp.json` do `/mcp` widzi te same narzędzia jako
`mcp__cretli__<nazwa>` (np. `mcp__cretli__todo_create`), a w trybie `operator` także
`operator_*` (docs/mcp/SETUP.md).

Dlaczego: zadania tworzone przez `TaskCreate` są widoczne tylko w tym chacie. Cretli todo (`todo_create`) są widoczne w zakładce Todo aplikacji Cretli — dla wszystkich harnessów i użytkownika.

### Reguły tworzenia todo w Cretli

- Zawsze podaj `idempotency_key` — format: `{krótki-slug}-{YYYY-MM-DD}`
- Dla podzadań podaj `parent_id`
- Status: `idea` (szkic), `ready` (do zrobienia), `doing` (w toku), `done`
- Drzewo wykonuje się domyślnie sekwencyjnie według `sibling_index`; `parallel` wymaga jawnego ustawienia. Status rodzica jest wyliczany z dzieci na każdym poziomie: `done` dopiero po wszystkich potomkach. Nie oznaczaj rodzica jako wykonanego, żeby zamknąć nieukończone dzieci; cofnięcie dziecka ponownie otwiera jego przodków.
- `body` — opis co i jak, nie tylko tytuł
- Nie twórz todo dla trywialnych jednorazowych kroków

### Pole `review`

Todo ma pole `review` zapisywane wyłącznie przez serwer na podstawie delegacji
(odznaka review w panelu Todo); nie ustawia się go ręcznie przez `todo_update`,
`todo_create` ani REST. Kontrakt: `docs/todo-review-contract.md`. Narzędzia, klucze,
statusy (z `deferred`), CAS, drzewo i zakresy opisuje skill `cretli-todo`
(`.agents/skills/cretli-todo/SKILL.md`); recenzję planu prowadzi
`cretli-todo-refine-loop` (nigdy nie zapisuje `review` ani `approvedAt`).

### Kiedy tworzyć todo

- Gdy użytkownik prosi o plan lub listę zadań
- Gdy podczas pracy odkryjesz powiązane zadania do zrobienia później
- Po zakończeniu pętli multi-harness — opcjonalnie `todo_create` dla otwartych punktów

### Referencja do todo w innym chacie

Linia `cretli-ref todo=<uuid>` to wskaźnik, nie treść zadania. Gdy ją zobaczysz:

```
todo_show({ todo_id: "<uuid>" })
```

Odczyt nie zmienia statusu — status zmieniaj świadomie przez `todo_update`.
`todo_show` i `todo_update` przyjmują też prefiks ID (≥ 8 znaków) rozstrzygany
w workspace wywołującego chatu. Nie mieszaj tego z `cretli-ref chat=<uuid> seq=<n>`
(ten ładuje `chat_event`).

### Widget todo zamiast pytania tekstem

Gdy pytasz użytkownika, które todo wziąć dalej, albo potrzebna jest jego akcja
na todo (zatwierdzenie planu, start, potwierdzenie zamknięcia), pokaż widget:

```
widget_show({ type: "todo", props: { todo_ids: ["<id>", ...], mode: "list" } })
```

Linię `cretli-widget id=<id>` z wyniku wklej w odpowiedzi dosłownie, w osobnej
linii, poza blokiem kodu — UI wyrenderuje z niej kartę na żywo. `mode`: `card`
(jedno todo), `list`, `tree`. Narzędzie bywa odroczone: załaduj je przez
`ToolSearch` (`select:...widget_show`), zanim zapytasz tekstem.

## Decyzje człowieka w czacie

Gdy pracę blokuje decyzja człowieka, pokaż ją w czacie jako widżet, zamiast
tylko opisywać: utwórz kartę przez `decision_request` (albo weź `decision.id`
z wyniku `watcher_report` z `needs_human`) i wywołaj
`widget_show { type: "decision", props: { decision_id } }`. Człowiek rozstrzyga
ją w czacie; ta sama karta jest w panelu Decyzje. `todo_show` podaje kartę,
która trzyma liść, w polu `pending_decision` (`docs/decision-cards.md`).

## Cretli Admin — sudo i zatwierdzanie telefonem

Gdy zlecona operacja wymaga roota, sprawdź najpierw aktualną listę akcji
`admin_request`. Dla dokładnego dopasowania wywołaj `admin_request({ action })`.
Widżet `admin_run` pojawi się automatycznie. Sprawdzaj `admin_status({ id })`
z otrzymanym `id` tylko przy `pending` lub `running`. Sprawdź kod zakończenia.
Po odmowie, wygaśnięciu lub nieznanym wyniku nie ponawiaj żądania.

Tylko dla operacji spoza listy wywołaj `admin_shell({ command, cwd })` — utworzy
w czacie ten sam widżet `admin_run` z osadzoną ramką `/embed` (pełna treść,
katalog, SHA-256, przewinięcie do końca i podpis kluczem dostępu bez wychodzenia
z Cretli) i sprawdzaj wynik przez `admin_status({ id })`. Tylko gdy `admin_shell`
nie jest dostępne, sprawdź `cadmin` i przeczytaj `admin/README.md` (wtedy
uprzedź o osobnej karcie i pokaż polecenie, katalog, SHA-256 i jednorazowy link).
Nie umieszczaj linku we współdzielonych materiałach. Nie pytaj o hasło ani kod
parowania. Widżet decyzji nie zastępuje podpisu kluczem dostępu.

## Podgląd strony — wbudowana przeglądarka Cretli

Do otwarcia, obejrzenia, zrzutu albo debugowania strony (uruchomionej aplikacji
albo samego UI Cretli) używaj wbudowanej przeglądarki przez narzędzia MCP
`browser_*`. Użytkownik widzi tę samą kartę w panelu **Browser**.

```
mcp__cretli_bridge__mcp__cretli_builtincretl__browser_open        { url }
mcp__cretli_bridge__mcp__cretli_builtincretl__browser_screenshot  { browserSessionId, browserTabId }
mcp__cretli_bridge__mcp__cretli_builtincretl__browser_dom / browser_console / browser_network
```

- `browser_open` zwraca `browserSessionId` + `browserTabId` i przejmuje sesję,
  którą użytkownik już otworzył w panelu; `browser_screenshot` zwraca ścieżkę pliku.
- Nie uruchamiaj własnego Playwrighta/Chromium do podglądu i nie szukaj portu
  debugowania ani innego profilu przeglądarki.
- Własny UI Cretli: po prostu wywołaj `browser_open` na jego adresie
  (`deleg_settings` → `ui.url`). Gdy opcja `allowSelfOrigin` jest wyłączona,
  użytkownik dostaje w czacie kartę zgody (w tym czacie / zawsze w workspace /
  odmów) — nie odsyłaj go najpierw do Ustawień.
- Gdy strona pokazuje logowanie: własny origin Cretli (po zgodzie) loguje się
  sam przez logowanie lokalne bez hasła — nie pytaj użytkownika o dane Cretli; w każdym innym
  przypadku poproś użytkownika o zalogowanie się w panelu Browser tego chatu. Nie
  szukaj haseł, ciasteczek ani tokenów w `.env` i `data/`.
- Błąd `browser_*` mówi, co ma zrobić użytkownik (otworzyć chat w UI, zwolnić
  sesję, dopuścić origin) — przekaż go zamiast obchodzić.

Testy e2e nadal chodzą na projektowych konfiguracjach Playwright. Pełny opis:
skill `cretli-browser` (`.agents/skills/cretli-browser/SKILL.md`).

## Watcher projektu (autopilot; Workspace Watcher)

Watcher to **deterministyczny strażnik po stronie serwera, bez LLM**, jeden na
projekt (workspace; słownik: `docs/terminology-project.md`). W trybie `autopilot` sam decyduje i startuje **jeden krótkotrwały
chat-orkiestrator na cykl**; tryby `off` i `observe` nie startują żadnego
agenta. Domyślnie `maxParallel = 1`, więc cykle są sekwencyjne.

- **Watcher (serwer, bez LLM) startuje cykl.** Rezerwuje trwałą tożsamość cyklu
  (`cycleId` + `chatId`) i lease, dopisuje slot do `activeCycles` (slot 0
  lustrzany w `activeCycle` dla starszych serwerów), potem CAS-em zajmuje gotowy
  todo (`ready` → `doing` + `claimedByChatId`). Wiersz prowadzi równolegle do
  `policy.maxParallel` cykli (twardy limit 5); kolejny start jest odrzucany
  dopiero przy `activeCycles.length >= maxParallel`.
- **Rodzic cyklu (chat-orkiestrator) wykonuje pętlę plan / implement / review /
  fix** przez `model_pick` + `delegation_start`. To tani rodzic — sam nie
  implementuje pracy, tylko deleguje ją na inne harnessy. Kończy cykl
  wywołaniem **`watcher_report`** (`watcher_update` action `report`)
  z wynikiem `success | blocked | failure`; raport jest idempotentny i przyjmowany
  tylko od orkiestratora danego cyklu. Gdy żyją cykle, autoryzuje wyłącznie
  `chatId` z `activeCycles` — `orchestratorChatId` to tylko „ostatni znany”
  właściciel wiersza bez żywych cykli.
- **Rodzic cyklu nie commituje i nie pushuje** (ani nie robi merge). Po PASS liścia
  serwer może zapisać punkt kontrolny na gałęzi worktree (`todo.leafMaterial` /
  commit „Cretli leaf checkpoint…”) — to nie jest commit orkiestratora ani push.
  Nie edytuje workspace, gdy trwa review, i nie startuje drugiego implement/fix
  dopóki `slot_occupied=true`.
- **Domyślnie dzieci nie startują kolejnych delegacji** (`CRETLI_DELEGATION_MAX_DEPTH=1`,
  brak grantu → `nested_delegation_denied`). Wielopoziomowe drzewo wymaga jawnego
  `allow_child_delegations` na `delegation_start`, limitu głębokości oraz slotów/budżetu
  drzewa i `delegation_cancel` z `tree:true`. Orkiestrator cyklu Watchera nadal jest
  głównym planistą — zagnieżdżone delegacje nie są domyślną ścieżką autopilotu.
- **Bramka planu nigdy nie zatwierdza planu sama.** Cykl z niezatwierdzonym
  planem zapisuje szkic i kończy się; `plan.approvedAt` ustawia wyłącznie
  człowiek (w UI albo przez zewnętrznego klienta MCP w trybie `operator`,
  działającego w jego imieniu — agenci uruchamiani przez Cretli tych narzędzi nie widzą). Zatwierdzenie planu na przodku (w tym na korzeniu) odblokowuje
  całe poddrzewo — bliższy niezatwierdzony szkic nie trzyma liścia w bramce.
- Sterowanie i podgląd: `watcher_show` / `watcher_update`
  (MCP) oraz Settings → Watcher projektu (Project Watcher). Debugowanie decyzji: `GET
  /api/workspace-watcher/decisions` albo „Why?" w zakładce Todo — pełny opis w
  `docs/workspace-watcher.md`.
- Powiadomienia wynikają z faktycznego stanu w kodzie: `idle_with_work` raz na
  epizod (observe), `blocked` raz na todo, `stopped` raz na zmianę `stopReason`,
  `plan_approval` raz na todo; `observe`/`off` nie startują agentów.

## Todo plans and tracks

When the user says “save as a todo”, save a meaningful body and a draft through
`todo_update` with `patch.plan.markdown`. Propose `track` on creation:
`quick` for small work, `standard` by default, `sensitive` for approval/security
or other high-risk work. Effective track is the maximum along the ancestor chain;
feedback-derived work is always sensitive. Agents may raise it, but only humans
may lower it, including by moving a subtree.

Quick work gets a draft directly; standard work uses a planner. Sensitive work
uses plan refinement when the review phase is enabled and requires two independent
code review PASSes per leaf plus a final root code review. `review=false` disables
plan review only; code review belongs to `implement`.

Textual approval in chat never opens the plan gate. Show the todo tree widget
with its human approval action, and finish a saved-todo response with the returned
`cretli-widget id=` marker. Never set `plan.approvedAt` from an agent tool. Skill `cretli-todo`
(`.agents/skills/cretli-todo/SKILL.md`) holds the tool, status, CAS, tree and
widget detail; plan review and code review stay separate records.
