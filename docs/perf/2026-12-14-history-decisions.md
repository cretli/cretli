# Odczyt historii i decyzji pod obciążeniem — etap 2 (2026-12-14)

Cel poniżej 200 ms p95 dla `POST /api/chats/history-batch` oraz `GET /api/decisions` został spełniony we wszystkich trzech próbach końcowych z dużym zapasem, przy zerowej liczbie błędów HTTP i zerowej liczbie regresji na wszystkich 13 trasach.

- `POST /api/chats/history-batch` (p95): mediana spadła z **318,7 ms** do **54,1 ms** (**-83,0%**, próby po zmianach: `54,1 / 59,9 / 54,0 ms`).
- `GET /api/decisions` (p95): mediana spadła z **537,3 ms** do **60,7 ms** (**-88,7%**, próby po zmianach: `60,7 / 64,8 / 57,2 ms`).
- Wszystkie 13 z 13 tras zmieściło się w progach SLO p95 w każdej z trzech prób końcowych (`sloViolations: 0 / 0 / 0`, wobec `13 / 15 / 13` w bazie przed zmianami).
- Wszystkie trzy porównania `node scripts/perf-bench.mjs --compare before-N.json after-N.json` zakończyły się wynikiem **`PASS`** (kod wyjścia `0`), z poprawą p95 na każdej trasie o **69–95%**.
- Opóźnienie pętli zdarzeń `load_loop_p99_ms` spadło z mediany **274,7 ms** do **84,5 ms** (**-69,2%**), szczytowe ELU pod obciążeniem z **0,804** do **0,378** (**-53,0%**), a łączna liczba blokad pętli >200 ms w trzech przebiegach z **45 (11 738 ms)** do **6 (1 546 ms)**.
- Przepustowość wzrosła z mediany **43,4** do **51,5 req/s** (**+18,7%**, łącznie **3 870** żądań wobec **3 292** w bazie). W każdej próbie rozstrzygnięto **50 z 50** kart decyzji, liczba błędów HTTP i zapisu strumieni wyniosła **0**, a liczba utrwalonych zdarzeń strumieni WebSocket wzrosła ze **168** do **408** (przy spadku pominiętych paczek z **22** do **19**).

Względem etapu z dnia poprzedniego (`docs/perf/2026-12-13-history-decisions.md`, mediany `375,0 ms` i `603,8 ms`) mediana p95 `history-batch` spadła o **85,6%**, a `GET /api/decisions` o **89,9%**.

## Diagnoza: profil CPU i korelacja pojedynczych żądań

Na izolowanym serwerze benchmarkowym (syntetyczny zbiór `quick --seed 1`, okno obciążenia 45,18 s, V8 Inspector CPU profiler + znaczniki cyklu życia pojedynczych żądań HTTP) ustalono główną przyczynę opóźnień:

1. **Nasycenie głównego wątku Node.js (33,26 s aktywnego CPU w oknie 45,18 s — 73,6%, ELU ~0,80).** Samo wykonanie zapytań w workerach SQLite było szybkie (`history.execute` ~0,15 ms, `decisions.execute` ~0,65 ms), lecz `worker-host.js` pompuje kolejne zadania w kolejce przez główny wątek (`onResponse -> pump()`). Długie synchroniczne bloki (200–400 ms) głodziły jednocześnie wejście nowych żądań HTTP i opróżnianie kolejek obu workerów.
2. **Korelacja czasów pojedynczych żądań (profil bazowy):**
   - `POST /api/chats/history-batch` (n=185): klient p95 `364,7 ms`, wewnątrz serwera p95 `282,8 ms` (`toHead` `237,3 ms`, `flush` `69,7 ms`) — ok. `82 ms` oczekiwania w kolejce pętli zdarzeń przed wejściem do procedury trasy oraz `~48 ms` średnio na kolejkę workera.
   - `GET /api/decisions` (n=234): klient p95 `368,9 ms`, wewnątrz serwera p95 `271,6 ms` (`toHead` `246,2 ms`, `flush` `58,9 ms`) — ok. `97 ms` przed wejściem do trasy plus `6` sekwencyjnych rund do workera decyzji na jedno odświeżenie.
3. **Główne źródła czasu CPU i blokad w profilu bazowym:**
   - `GET /api/chats/agent-states` (`~8,4 s` / ~25% CPU, 28 blokad >200 ms w 3 przebiegach bazowych, łącznie `7 063 ms`): na każde żądanie bez filtra `ids` iterowano po 20 tys. czatów i 10 tys. delegacji, budowano pełną mapę `wantedSet` i serializowano odpowiedź od nowa, nawet gdy stan nie uległ zmianie.
   - `lib/todo-plan-gate.js` + `lib/todo-track.js` (`~3,1 s` / 9,3% CPU): w `resolveTodoPlanGateApproval` wywołania `isFeedbackDerivedTodo` i `resolveTodoMode` odbudowywały mapę ID po całej liście zadań (O(N²)) przed użyciem przekazanego `TodoTreeIndex`.
   - `lib/persist/chats-legacy-store.js` (`~2,5 s` / 7,5% CPU): `readChatsSnapshot` czytał i haszował SHA-1 cały plik `chats.json` (~8 MB) przy każdym sprawdzeniu rewizji, a `addChat` wywoływał `loadChats()` (20 tys. obiektów Proxy) + `saveChats()`.
   - `lib/persist/chats-runtime.js` (`~1,24 s` / 3,7% CPU): jednoelementowa pamięć podręczna `indexedList` była wypierana przez przejściowe tablice zwracane przez `peekChatsByIdsAsync`, powodując ciągłą odbudowę indeksu 20 tys. czatów.
   - Watcher (`POST /api/workspace-watcher/tick` i `Watcher tick`, `~1,8 s` + 11 blokad >200 ms w 3 przebiegach): `observeWorkspaceTodoUnknownEscalations` i `classifyWorkspaceDoingTodos` skanowały wszystkie delegacje i pobierały ~15 tys. ID czatów także wtedy, gdy jedynymi zadaniami `doing` były kontenery-rodzice (zawsze klasyfikowane jako `dependency` bez badania czatu); `releaseStaleWorkspaceTodoClaimsUntimed` domyślnie czytał globalną listę delegacji zamiast delegacji danego workspace.
   - `lib/routes/delegations-routes.js` (`~0,79 s` / 2,4% CPU): źródło bramki `cancel_unconfirmed` skanowało wszystkie delegacje workspace zamiast aktywnych (`tick_relevant = 1`).
   - `lib/recovery/recovery-presence.ts` (`~0,48 s` / 1,4% CPU): `buildRecoveryPresenceMap` budował 20-tysięczny `Set` zanim sprawdził, czy rejestr `scanPresenceRuns` zawiera jakiekolwiek aktywne wpisy.
   - `GET /api/decisions` (`syncDecisionCards` + `evaluatePolicyUpgrades`): w stanie ustalonym wykonywało do 6 sekwencyjnych zapytań do workera (osobny skan `pending` i `deciding`, osobne wywołanie `reconcileDecisionContinuations` przy zerowej liczbie nierozliczonych kontynuacji oraz ponowne odczyty `pending` i `summary` mimo braku mutacji).

## Wprowadzone zmiany

1. **Indeks plan-gate i trybu Todo (`lib/todo-plan-gate.js`, `lib/todo-track.js`):**
   - Rozwiązywanie `TodoTreeIndex` w `resolveTodoPlanGateApproval` przed sprawdzeniem `isFeedbackDerivedTodo` i `resolveTodoModeIndexed(idx.byId, todo)`.
   - Pamięć podręczna `WeakMap` dla `resolveTodoMode` z bezpieczną walidacją zawartości tablicy (analogicznie do `lib/feedback-marker.js`).
2. **Indeks i migawka czatów JSON (`lib/persist/chats-runtime.js`, `lib/persist/chats-legacy-store.js`):**
   - Zamiana jednoelementowego slotu `indexedList` na `WeakMap<object, string>`, aby chwilowe tablice z `peekChatsByIdsAsync` nie wypierały indeksu 20 tys. czatów.
   - W `readChatsSnapshot` wprowadzono strażnik `statSync(..., { bigint: true })` (`dev:ino:size:mtimeNs:ctimeNs`) z oknem ochronnym typu *racy-git* (`50 ms`): dla niezmienionego pliku starszego niż 50 ms rewizja jest zwracana bez synchronicznego odczytu i SHA-1 8 MB pliku; nadpisania tej samej długości w tym samym takcie zegara oraz zewnętrzne atomowe zamiany pliku (`rename` zmienia `ino`/`ctimeNs`) zawsze wymuszają świeży odczyt.
   - Jednokrotne obliczanie `contentRevision` w `commitChatUpdate`; w `addChat` użycie płytkiej kopii tablicy + `commitChatUpdate` zamiast `loadChats()` (20 tys. Proxy) + `saveChats()`.
3. **Stany agentów (`lib/agent-run-state.js`, `lib/agent-presence-hooks.js`, `lib/recovery/recovery-presence.ts`, `lib/routes/chats-routes.js`):**
   - Indeks delegacji na czat (`WeakMap` przypięty do zamrożonej migawki `loadDelegationsReadonly()`, unieważnianej automatycznie przy zapisach lokalnych i zewnętrznych przez `PRAGMA data_version` / stat JSON).
   - Monotoniczny licznik `presenceHooksVersion` oraz szybkie predykaty `hasAnyBrowserConsentPending()` / `hasAnyChatPresenceActivity()`.
   - Sprawdzenie `scanPresenceRuns()` przed alokacją 20-tysięcznego `wantedSet` w `buildRecoveryPresenceMap`.
   - Pamięć podręczna zserializowanego bufora HTTP + słabego `ETag` (`buildUnscopedAgentStatesHttpBody`) dla niefiltrowanego `GET /api/chats/agent-states` z użyciem `sendNotModifiedIfFresh`, walidowana na żywo w każdym żądaniu względem tożsamości tablicy `chats`, zamrożonej migawki delegacji, `getRunsFingerprint()`, `presenceHooksVersion` oraz bieżących stanów uruchomień `getChatRunStateForChat`. Zapytania z `widgetAccess` lub jawnym parametrem `ids` omijają bufor i zachowują pełną izolację zakresu.
4. **Watcher i odzyskiwanie zadań (`lib/workspace-watcher-recovery.js`, `lib/workspace-watcher-todo-recover.js`, `lib/workspace-watcher.js`, `lib/workspace-watcher-pinned-chat.js`):**
   - Memoizacja `buildDelegationIndex` w `WeakMap` dla zamrożonych tablic delegacji; w `classifyWorkspaceDoingTodos` szybki powrót dla braku `doing` oraz indeks wyłącznie po `leafId`, gdy jedynymi wierszami `doing` są rodzice bez liści `doing`.
   - W `collectRecoveryChatIds` i `observeWorkspaceTodoUnknownEscalations` pomijanie zbiorczego ładowania czatów i klasyfikacji `unknown`, gdy w workspace nie ma ani jednego liścia `doing` (rodzice zawsze dostają `dependency`).
   - Domyślne użycie `listDelegationsForWorkspace` w `releaseStaleWorkspaceTodoClaimsUntimed` oraz `peekChatsAsync` w `workspace-watcher-pinned-chat.js`.
   - W `lib/routes/delegations-routes.js` bramka `cancel_unconfirmed` czyta `listActiveDelegations()` (indeks `tick_relevant = 1`) zamiast pełnej listy delegacji workspace.
5. **Ścieżka decyzji (`lib/storage/decisions-store.js`, `lib/decisions/decision-store.js`, `lib/decisions/decision-continuation.js`, `lib/decisions/decision-adapters.js`, `lib/decisions/decision-autonomy.js`, `lib/routes/decisions-routes.js`):**
   - Obsługa filtra wielu statusów `statuses` (`json_each(?)`) w `queryList` oraz `listDecisionsWithStatuses` — `listPendingDecisionsByTodo` wykonuje 1 zapytanie do workera zamiast 2 sekwencyjnych.
   - Zliczanie `unsettledContinuations` w `querySummary` podczas istniejącego skanu projekcji `decidedProjection`.
   - Równoległe wykonanie `syncGatesWithSnapshot` i `getDecisionHistorySummary` w `syncDecisionCards`, pomijanie `reconcileDecisionContinuations` przy `unsettledContinuations === 0`, usunięcie nadmiarowych ponownych odczytów `listPendingDecisions` przy braku mutacji oraz przekazanie podsumowania tej samej rewizji przez nieenumerowalny symbol `DECISION_SYNC_SUMMARY` (wykorzystywane w `evaluatePolicyUpgrades` i `GET /api/decisions` wyłącznie gdy `autoDecided.length === 0` i `streakResetAt` się zgadza).
   - Jedno-przelotowe (in-process single-flight) łączenie wywołań `applyDecisionContinuation` po `(dataDir, decisionId)`, zapobiegające obserwowaniu przejściowego stanu `applying` w wyścigu między tłem `reconcileDecisionContinuations` a `/continuation/retry` (przy zachowaniu pełnego CAS/fencing między procesami).

## Porównanie `--compare` (wszystkie 3 pary)

Każda z trzech par `node scripts/perf-bench.mjs --compare before-N.json after-N.json` zakończyła się wynikiem **`PASS`** (próg regresji: p95 +20% i +20 ms lub jakikolwiek wzrost błędów).

| Trasa | Para 1 (ms, zmiana) | Para 2 (ms, zmiana) | Para 3 (ms, zmiana) | Status |
|---|---:|---:|---:|---|
| `GET /api/health` | `346,1 -> 30,1` (-91,3%) | `203,2 -> 35,7` (-82,4%) | `226,1 -> 35,8` (-84,2%) | PASS |
| `GET /api/workspace-watcher` | `526,1 -> 44,5` (-91,5%) | `279,1 -> 67,3` (-75,9%) | `443,7 -> 42,4` (-90,4%) | PASS |
| `GET /api/workspace-watcher/blocked` | `469,4 -> 38,7` (-91,8%) | `177,5 -> 49,4` (-72,2%) | `294,4 -> 31,0` (-89,5%) | PASS |
| `POST /api/workspace-watcher/tick` | `931,2 -> 155,3` (-83,3%) | `967,7 -> 155,9` (-83,9%) | `940,9 -> 131,4` (-86,0%) | PASS |
| `GET /api/decisions` | `537,3 -> 60,7` (-88,7%) | `522,5 -> 64,8` (-87,6%) | `680,1 -> 57,2` (-91,6%) | PASS |
| `POST /api/decisions/:id` | `571,1 -> 138,0` (-75,8%) | `350,5 -> 89,6` (-74,4%) | `391,7 -> 119,8` (-69,4%) | PASS |
| `POST /api/chats/history-batch` | `318,7 -> 54,1` (-83,0%) | `412,1 -> 59,9` (-85,5%) | `272,8 -> 54,0` (-80,2%) | PASS |
| `GET /api/native-subagents/discovery` | `130,0 -> 24,2` (-81,4%) | `432,8 -> 22,7` (-94,8%) | `136,3 -> 28,6` (-79,0%) | PASS |
| `GET /api/chats/:parentId/native-subagents` | `123,6 -> 24,3` (-80,3%) | `173,3 -> 25,6` (-85,2%) | `125,0 -> 22,3` (-82,2%) | PASS |
| `GET /api/chats/agent-states` | `630,7 -> 109,7` (-82,6%) | `769,1 -> 116,5` (-84,9%) | `763,5 -> 108,5` (-85,8%) | PASS |
| `GET /api/todos` | `490,8 -> 117,5` (-76,1%) | `719,8 -> 111,3` (-84,5%) | `508,2 -> 110,4` (-78,3%) | PASS |
| `GET /api/chats` | `887,4 -> 158,2` (-82,2%) | `1282,5 -> 162,6` (-87,3%) | `1078,1 -> 144,2` (-86,6%) | PASS |
| `GET /api/notifications` | `164,9 -> 43,1` (-73,9%) | `180,3 -> 41,6` (-76,9%) | `192,4 -> 35,4` (-81,6%) | PASS |

## Pomiary pełne (3 próby przed i 3 próby po)

Warunki pomiaru identyczne dla obu serii: Node `v22.23.4`, baza robocza na rewizji bazowej `84b352c3da02` (z zachowanymi wcześniejszymi zmianami w drzewie roboczym), trzy kolejne niezależne uruchomienia `node scripts/perf-bench.mjs --mode quick --seed 1 --out <plik>` bez równoległych zadań obciążających CPU. Syntetyczny zbiór: 20 tys. czatów, 60 tys. zdarzeń historii (233 MiB tekstu), 10 tys. delegacji, 20 tys. decyzji (50 otwartych), 24 tys. zadań Todo w 12 projektach; 15 s spoczynku + 75 s obciążenia (12 torów UI, 24 strumienie WebSocket, 12 Watcherów w trybie `observe`).

### Opóźnienia p95 HTTP (ms) oraz metryki serwera

| Miara | Przed 1 | Przed 2 | Przed 3 | Po 1 | Po 2 | Po 3 | Mediana przed | Mediana po |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `GET /api/health` | 346,1 | 203,2 | 226,1 | 30,1 | 35,7 | 35,8 | 226,1 | 35,7 |
| `GET /api/workspace-watcher` | 526,1 | 279,1 | 443,7 | 44,5 | 67,3 | 42,4 | 443,7 | 44,5 |
| `GET /api/workspace-watcher/blocked` | 469,4 | 177,5 | 294,4 | 38,7 | 49,4 | 31,0 | 294,4 | 38,7 |
| `POST /api/workspace-watcher/tick` | 931,2 | 967,7 | 940,9 | 155,3 | 155,9 | 131,4 | 940,9 | 155,3 |
| `GET /api/decisions` | 537,3 | 522,5 | 680,1 | 60,7 | 64,8 | 57,2 | 537,3 | 60,7 |
| `POST /api/decisions/:id` | 571,1 | 350,5 | 391,7 | 138,0 | 89,6 | 119,8 | 391,7 | 119,8 |
| `POST /api/chats/history-batch` | 318,7 | 412,1 | 272,8 | 54,1 | 59,9 | 54,0 | 318,7 | 54,1 |
| `GET /api/native-subagents/discovery` | 130,0 | 432,8 | 136,3 | 24,2 | 22,7 | 28,6 | 136,3 | 24,2 |
| `GET /api/chats/:parentId/native-subagents` | 123,6 | 173,3 | 125,0 | 24,3 | 25,6 | 22,3 | 125,0 | 24,3 |
| `GET /api/chats/agent-states` | 630,7 | 769,1 | 763,5 | 109,7 | 116,5 | 108,5 | 763,5 | 109,7 |
| `GET /api/todos` | 490,8 | 719,8 | 508,2 | 117,5 | 111,3 | 110,4 | 508,2 | 111,3 |
| `GET /api/chats` | 887,4 | 1282,5 | 1078,1 | 158,2 | 162,6 | 144,2 | 1078,1 | 158,2 |
| `GET /api/notifications` | 164,9 | 180,3 | 192,4 | 43,1 | 41,6 | 35,4 | 180,3 | 41,6 |
| P99 pętli zdarzeń (obciążenie, ms) | 288,6 | 274,7 | 253,8 | 83,4 | 84,5 | 89,1 | 274,7 | 84,5 |
| Szczytowe ELU (obciążenie) | 0,799 | 0,819 | 0,804 | 0,378 | 0,383 | 0,378 | 0,804 | 0,378 |
| P99 pętli zdarzeń (spoczynek, ms) | 101,3 | 107,3 | 71,6 | 52,2 | 49,7 | 61,1 | 101,3 | 52,2 |
| ELU (spoczynek) | 0,191 | 0,181 | 0,179 | 0,167 | 0,165 | 0,161 | 0,181 | 0,165 |
| Czas startu (`boot_ms`, ms) | 2263 | 1781 | 1715 | 2029 | 1720 | 1719 | 1781 | 1720 |
| Przekroczenia progów SLO | 13 | 15 | 13 | 0 | 0 | 0 | 13 | 0 |
| Żądania na sekundę | 44,3 | 41,9 | 43,4 | 51,6 | 51,5 | 51,5 | 43,4 | 51,5 |
| Łącznie żądań HTTP | 3330 | 3206 | 3292 | 3870 | 3870 | 3871 | 3292 | 3870 |
| Błędy HTTP | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Utrwalone zdarzenia WS | 168 | 168 | 168 | 408 | 408 | 408 | 168 | 408 |
| Błędy zapisu strumieni WS | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Pominięte paczki zapisu strumieni | 22 | 22 | 22 | 19 | 19 | 19 | 22 | 19 |

### Blokady pętli zdarzeń (>200 ms, suma z 3 prób)

| Kontekst | Przed (liczba / ms) | Po (liczba / ms) |
|---|---:|---:|
| `GET /api/chats/agent-states` | 28 / 7062,9 ms | 0 / 0,0 ms |
| `POST /tick` | 6 / 1594,9 ms | 0 / 0,0 ms |
| `Watcher tick` | 5 / 1172,0 ms | 3 / 616,6 ms |
| `GET /api/chats` | 2 / 412,5 ms | 0 / 0,0 ms |
| `unknown` | 4 / 1496,1 ms | 3 / 929,4 ms |
| **Razem** | **45 / 11738,4 ms** | **6 / 1546,0 ms** |

### Liczba próbek na trasę

| Miara | Przed 1 | Przed 2 | Przed 3 | Po 1 | Po 2 | Po 3 | Mediana przed | Mediana po |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `GET /api/health` | 279 | 268 | 271 | 326 | 327 | 326 | 271 | 326 |
| `GET /api/workspace-watcher` | 277 | 269 | 272 | 327 | 327 | 327 | 272 | 327 |
| `GET /api/workspace-watcher/blocked` | 275 | 270 | 273 | 327 | 327 | 327 | 273 | 327 |
| `POST /api/workspace-watcher/tick` | 180 | 180 | 180 | 180 | 180 | 180 | 180 | 180 |
| `GET /api/decisions` | 326 | 321 | 324 | 377 | 377 | 376 | 324 | 377 |
| `POST /api/decisions/:id` | 50 | 50 | 50 | 50 | 50 | 50 | 50 | 50 |
| `POST /api/chats/history-batch` | 277 | 267 | 275 | 327 | 326 | 327 | 275 | 327 |
| `GET /api/native-subagents/discovery` | 278 | 261 | 276 | 326 | 326 | 327 | 276 | 326 |
| `GET /api/chats/:parentId/native-subagents` | 279 | 262 | 277 | 326 | 326 | 327 | 277 | 326 |
| `GET /api/chats/agent-states` | 280 | 263 | 278 | 326 | 326 | 326 | 278 | 326 |
| `GET /api/todos` | 276 | 264 | 279 | 326 | 326 | 326 | 276 | 326 |
| `GET /api/chats` | 276 | 265 | 268 | 326 | 326 | 326 | 268 | 326 |
| `GET /api/notifications` | 277 | 266 | 269 | 326 | 326 | 326 | 269 | 326 |

### Średni czas etapu (`readPhases`, ms) i rozmiar odpowiedzi (B)

| Miara | Przed 1 | Przed 2 | Przed 3 | Po 1 | Po 2 | Po 3 | Mediana przed | Mediana po |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `batch.access` | 0,250 | 0,186 | 0,090 | 0,135 | 0,150 | 0,140 | 0,186 | 0,140 |
| `batch.bytes` | 135647 | 135475 | 135558 | 136245 | 136230 | 136252 | 135558 | 136245 |
| `batch.json` | 0,230 | 0,250 | 0,247 | 0,270 | 0,284 | 0,263 | 0,247 | 0,270 |
| `batch.load` | 48,071 | 51,844 | 41,463 | 5,819 | 7,978 | 6,142 | 48,071 | 6,142 |
| `cards.access` | 0,084 | 0,091 | 0,081 | 0,096 | 0,095 | 0,096 | 0,084 | 0,096 |
| `cards.auto` | 0,057 | 0,044 | 0,045 | 0,046 | 0,046 | 0,045 | 0,045 | 0,046 |
| `cards.bytes` | 16758 | 16786 | 16809 | 16733 | 16730 | 16740 | 16786 | 16733 |
| `cards.json` | 0,056 | 0,056 | 0,054 | 0,060 | 0,065 | 0,060 | 0,056 | 0,060 |
| `cards.pending` | 3,732 | 1,500 | 1,391 | 0,002 | 0,002 | 0,001 | 1,500 | 0,002 |
| `cards.present` | 0,015 | 0,010 | 0,011 | 0,008 | 0,009 | 0,008 | 0,011 | 0,008 |
| `cards.summary` | 0,450 | 0,261 | 0,200 | 0,001 | 0,001 | 0,001 | 0,261 | 0,001 |
| `cards.sync` | 121,296 | 100,401 | 116,154 | 7,014 | 7,171 | 7,363 | 116,154 | 7,171 |
| `cards.upgrade` | 11,267 | 12,780 | 10,618 | 0,035 | 0,149 | 0,036 | 11,267 | 0,036 |
| `decisions.execute` | 0,682 | 0,643 | 0,634 | 0,895 | 0,851 | 0,886 | 0,643 | 0,886 |
| `decisions.queue` | 49,396 | 47,896 | 47,249 | 17,822 | 16,926 | 17,785 | 47,896 | 17,785 |
| `decisions.return` | 6,213 | 6,458 | 6,069 | 1,792 | 1,760 | 1,867 | 6,213 | 1,792 |
| `history.execute` | 0,147 | 0,158 | 0,148 | 0,112 | 0,117 | 0,114 | 0,148 | 0,114 |
| `history.queue` | 59,214 | 66,672 | 63,023 | 5,056 | 5,815 | 5,110 | 63,023 | 5,110 |
| `history.return` | 3,892 | 4,855 | 4,339 | 0,278 | 0,326 | 0,293 | 4,339 | 0,293 |

Liczba operacji w workerze decyzji spadła z mediany **5 362** do **3 620** (-32,5%) mimo wzrostu liczby żądań `GET /api/decisions` z **324** do **377** (+16,4%). W workerze historii liczba operacji wzrosła z **5 228** do **12 684** (głównie przez ponaddwukrotnie wyższą liczbę utrwalonych paczek strumieni WS: `408` wobec `168`), a mimo tego średni czas kolejkowania `history.queue` spadł z **63,02 ms** do **5,11 ms** (-91,9%).

## Weryfikacja i ograniczenia

- Przeszło **211/211** testów w 31 plikach regresyjnych (w tym wszystkie testy wymienione w planie: `tests/storage-history-adapter.test.js`, `tests/storage-history-2b-e2e.test.js`, `tests/chat-list-poll-http.test.js`, `tests/decisions-routes.test.js`, testy efektów i autonomii decyzji, testy odzyskiwania Watchera, plan-gate oraz świeżości migawki `chats.json`), a także wariant `CRETLI_CHATS_BACKEND=sqlite` dla `tests/chat-list-poll-http.test.js` i `tests/routes-etag-revisions.test.js` (2/2 PASS).
- **Ograniczenia:**
  - Pomiary dotyczą syntetycznego trybu `quick --seed 1` (12 Watcherów `observe`, 50 otwartych decyzji, brak rzeczywistych procesów LLM i wielogodzinnego narostu pamięci). Dłuższy profil `standard` lub praca z dużą liczbą aktywnych liści `doing` w trybie `autopilot` wymagają osobnego potwierdzenia.
  - Bufor HTTP dla `/api/chats/agent-states` dotyczy wyłącznie wywołań bez `widgetAccess` i bez parametru `ids`, a bufor `statSync` w `chats-legacy-store.js` działa dla starszego magazynu JSON (`chats.json`) i zawsze czyta plik ponownie w oknie 50 ms od modyfikacji (ochrona przed nadpisaniem tej samej długości w obrębie jednego taktu zegara systemu plików).
