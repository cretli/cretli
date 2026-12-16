# Diagnoza heapu 3 GB, presji GC i zgłoszeń „Event-loop stall” (2026-12)

Pomiar z 2026-12-06 (kod bazowy fazy B, commit `1d79d437b`). Zadanie diagnostyczne: zmieniono tylko
narzędzia w `scripts/perf/heap/`; kod serwera pozostał bez zmian.

## Jak odtworzyć pomiar

```bash
node scripts/perf/heap/run.mjs --data-dir <katalog-danych> --out-dir <katalog-wyników>
# opcje: --duration-min 10 --warmup-sec 120 --concurrency 8 --cpu-profile-sec 60
#        --heap-snapshot (pełny .heapsnapshot na końcu; wymaga dużo RAM) --dry-run (tylko plan kopii)
node scripts/perf/heap/triage.mjs <dowody>.jsonl... > triage.md   # tabela triage poniżej
```

Skrypt uruchamia się ręcznie (nie jest wpięty w CI). Robi kolejno:

1. **Kopia danych** do prywatnego katalogu `mkdtemp` (0700), usuwanego na końcu. Pliki pasujące do
   listy sekretów (`SECRET_PATTERNS` w `scripts/perf/heap/lib.mjs`: auth, tokeny, klucze, katalogi
   domowe harnessów, sesje, config) **nie są ani otwierane, ani kopiowane**. Żywe pliki SQLite są
   pomijane; każda baza pochodzi z najnowszej kopii w `<katalog-danych>/backups/auto/`. Pominięte są
   też logi, archiwa, kopie dzienne, rejestry PID/portów, kolejka zadań i wakeupy, żeby kopia
   niczego nie uruchomiła. W tym przebiegu skopiowano 30 165 plików (5,0 GB) i 14,6 GB SQLite z
   backupu; wykluczono 80 ścieżek z sekretami. Kopia zajęła 64 s.
2. **Druga instancja serwera** na tej kopii: `127.0.0.1`, wolny port, środowisko bez poświadczeń,
   wszystkie Watchery wyłączone i wstrzymane, janitor worktree wyłączony, `oom_score_adj=1000`.
   Uruchomienie idzie przez `entry.mjs`, który blokuje procesy potomne, sygnały do obcych PID-ów i
   zapisy poza katalogiem tymczasowym. Działający serwer produkcyjny nie był dotykany.
3. **Obciążenie**: profil odczytów UI z benchu `scripts/perf/bench/` (feb05d0d) bez tras zapisu.
   8 równoległych pasów, każda trasa co około 250 ms, rotacja po 21 workspace'ach kopii.
4. **Pomiar**: 120 s rozgrzewki, punkt „po rozgrzaniu” (sampling heap profile), 60 s CPU profile
   pod obciążeniem, 10 min pomiaru z odczytem co 30 s, punkt „po 10 min” (sampling heap profile).
   Liczby pochodzą z `/api/diagnostics/performance` (okna 1m/5m) i `v8.getHeapStatistics()`.

Artefakty (`summary.json`, `summary.md`, `*.heapprofile`, `cpu-load.cpuprofile`, oczyszczony
`server.log`) zapisują się w `--out-dir`. Nie trafiają do repozytorium, bo zawierają nazwy chatów i todo.

## Liczby: start i po 10 minutach

| Punkt | t od startu [s] | heap used [MB] | heap total [MB] | RSS [MB] | GC busy | p99 pętli [ms] | max pętli [ms] | ELU |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| po boocie (bez ruchu) | 498 | 1041 | 1084 | 1319 | 0,3% | 151 | 2858 | 0,08 |
| po rozgrzaniu (2 min ruchu) | 684 | 2473 | 2552 | 3497 | 12,1% | 8372 | 8372 | 0,86 |
| po 10 min ruchu (okno 5m) | 1284 | 1679 | 1747 | 3073 | 8,9% | 1079 | 1346 | 0,69 |

W 10-minutowym oknie było 18 odczytów co 30 s:

- **heap used** wahał się od 1161 do 2198 MB i miał piłokształtny przebieg. Szczyt całego przebiegu
  to 2473 MB.
- **GC busy** wynosił średnio 9,6%, maksymalnie 12,8%.
- **p99 pętli**: mediana 789 ms, maksimum 2403 ms, pojedynczy max 8338 ms.
- **Boot na pełnej kopii trwał 498 s.** W pierwszym oknie 1m po boocie p99 pętli wynosił 37,7 s.
  Potwierdza to obserwację operatora o „131 s w trakcie bootu”: start serwera blokuje pętlę.

Interpretacja:

- **Żywy (zachowany) heap** to 1,0–1,3 GB (sampling heap profiler: 1018 MB po rozgrzaniu, 1275 MB
  po 10 min).
- **Śmieci z churnu** to dodatkowe 0,5–1,2 GB. Taka jest różnica między heap used a żywym heapem.
  Każde odpytanie `/api/chats`, `/api/chats/agent-states` i `/api/todos` kopiuje i serializuje
  całe dokumenty.
- Produkcyjne 3 GB po kilku godzinach to ten sam obraz z większą liczbą odwiedzonych workspace'ów,
  rosnącymi cache'ami i dłuższymi okresami między pełnymi GC.
- GC busy 9–13% jest bliski produkcyjnym 15–17%. **p99 pętli ok. 0,8–1 s wynika jednak głównie z
  synchronicznej pracy CPU w trasach odczytu, a nie z pauz GC.** Szczegóły w sekcji o CPU profile.

## Top retainery (sampling heap profile po 10 min, żywe obiekty wg miejsca alokacji)

Łącznie żywych 1275 MB. „Miejsce” to najgłębsza ramka aplikacji w stosie alokacji.

| # | Miejsce alokacji (plik:linia funkcja) | MB po 10 min | MB po rozgrzaniu | Co trzyma |
|---:|---|---:|---:|---|
| 1 | `lib/todo-leaf-material.js:72 normalizeTodoLeafMaterial` | 344 | 208 | Znormalizowane kopie `leafMaterial` (w tym `baseManifest`: mapa ścieżka→hash całego repo dla każdego liścia). Przy wczytaniu dokumentu todo `lib/persist/todos-persist.js:1278` hydratuje każdy `$ref` z `todo-material/` (143 MB na dysku), więc w pamięci są wszystkie manifesty wszystkich liści. Rośnie z liczbą odwiedzonych workspace'ów. |
| 2 | `lib/persist/todos-persist.js:1101 parseDocument` | 213 | 155 | Sparsowane dokumenty todo każdego workspace'u (`todosCache`). |
| 3 | `lib/persist/delegation-sqlite.js:520 resolveCachedRows` | 205 | 205 | `parsedRowCache`: pełny JSON każdego wiersza delegacji (raporty, logi verify), bez limitu. |
| 4 | `(brak ramki aplikacji)` – `decode` | 95 | 95 | Natywne dekodowanie tekstu (SQLite/Buffer → string) przy boocie i w trasach. |
| 5 | `lib/persist/delegations-persist.js:773 cloneJsonValue` | 56 | 56 | Głębokie kopie rekordów delegacji zwracane wywołującym. |
| 6 | `lib/persist/chats-legacy-store.js:95 copyChats` | 36 | – | Kopia całej mapy chatów przy odczycie. |
| 7 | `lib/persist/todos-persist.js:186 copyTodoDoc` | 32 | – | Druga kopia dokumentu todo (`copy: true` i cache po zapisie, linia 1533). |
| 8 | `lib/persist/chats-legacy-store.js:482 serializeChatsFile` | 30 | 30 | String serializacji `chats.json` (17 MB pliku). |
| 9 | `lib/persist/chats-legacy-store.js:465 serializedRow` | 27 | 27 | Zserializowane wiersze chatów (cache serializacji). |
| 10 | `lib/persist/usage-persist.js:1373 readIndexFile` | 25 | 25 | Indeks usage ledger w pamięci. |
| 11 | `lib/persist/chats-legacy-store.js:344 readCachedChatRows` | 18 | – | Cache wierszy chatów. |
| 12 | `lib/persist/delegations-persist.js:360 withRecordDefaults` (+ :681, :825) | 34 | – | Rekordy delegacji z wartościami domyślnymi (kolejne kopie). |
| 13 | `lib/todo-tree.js:591 blockedSignature` | 13 | – | Sygnatury blokad drzewa todo. |

W sumie według plików:

| Plik | MB |
|---|---:|
| `todo-leaf-material.js` | 361 |
| `todos-persist.js` | 287 |
| `delegation-sqlite.js` | 215 |
| `chats-legacy-store.js` | 122 |
| `delegations-persist.js` | 108 |
| bez ramki aplikacji | 100 |
| `usage-persist.js` | 35 |
| `todo-tree.js` | 23 |

**Trop operatora (duże JSON-y):** sprawdzone w pierwszej kolejności.

- `context-send-manifests-persist.js` i `model-pick-decisions-persist.js` **nie występują w żywym
  heapie** pod profilem odczytów UI. Są wczytywane leniwie: przy wysyłce kontekstu do agenta i przy
  `model_pick`, czyli tylko przy działających agentach, a ich w izolowanej kopii nie było.
- `delegation-workflows-persist.js` zajmuje 6,6 MB, `notification-store.ts` 6,1 MB,
  `worktree-registry-persist.js` 4,9 MB.
- Plik `context-send-manifests.json` ma dziś 68 MB, choć `STORE_MAX_BYTES` w
  `lib/persist/context-send-manifests-persist.js` wynosi 8 MB. Limit nie jest więc egzekwowany na
  pliku. Na produkcji z agentami to osobny kandydat, ale ten pomiar nie potwierdza jego udziału w
  heapie (patrz „Czego brakuje”).
- `delegations.sqlite` (246 MB) trafia do heapu przez `parsedRowCache` (#3) i kopie (#5, #12):
  razem około 320 MB.

## CPU profile najwolniejszych tras

Najwolniejsze trasy pod obciążeniem (czasy klienta w ms, 10 min, około 1240 żądań na trasę):

| Trasa | p50 | p95 | p99 | max | błędy |
|---|---:|---:|---:|---:|---|
| GET /api/chats | 825 | 1480 | 7231 | 8788 | 0 |
| GET /api/chats/agent-states | 949 | 1361 | 1766 | 3511 | 0 |
| GET /api/todos | 216 | 961 | 1444 | 8906 | 192× 500, 64× 409 |
| GET /api/workspace-watcher | 52 | 758 | 1428 | 9933 | 64× 409 |
| GET /api/decisions | 21 | 502 | 1819 | 4687 | 64× 409 |
| GET /api/health | 8 | 463 | 1093 | 5409 | 0 |
| POST /api/chats/history-batch | 16 | 312 | 915 | 9752 | 0 |

Monitor bloków pętli (`loop_blocks`) przypisał wszystkie 31 incydentów z ostatniego okna (0,2–1,1 s
każdy) do `GET /api/chats/agent-states`, `GET /api/chats`, `GET /api/todos` oraz raz do „Watcher tick”.

CPU profile trwał 60 s, z czego 44,6 s to praca CPU, a GC zajął 10,4% tej pracy. Czasy inclusive:

| Funkcja | ms | % pracy | Trasa |
|---|---:|---:|---|
| `lib/agent-run-state.js:279 summarizeChatRunStatesAsync` → `:178 summarizeChatRunStates` | 9659 | 21,7% | agent-states |
| `lib/routes/chats-routes.js:459` (handler listy chatów) | 7067 | 15,9% | /api/chats |
| `lib/todo-review-sync-hooks.js:378 syncTodoReviewTarget` | 6695 | 15,0% | /api/todos (ponawiana synchronizacja review) |
| `lib/persist/delegations-persist.js:925 listDelegationsForChatIds` → `delegation-sqlite.js:476 queryDelegationsSqlite` | 5159 | 11,6% | agent-states, /api/chats |

Najdroższe funkcje według czasu własnego (self):

| Funkcja | ms |
|---|---:|
| `summarizeChatRunStates` | 2294 |
| `chat-list-payload.js:35 mapChatForClientList` | 1438 |
| `chats-legacy-store.js:108 copyChatOnWrite` | 1344 |
| `atomic-write.js:458 writeJsonAtomic` | 1186 |
| `chats-legacy-store.js:115 get` | 1034 |
| `operator-run-chat-registry.js:52 noteChatRowsForOperatorIndex` | 900 |
| `chats-runtime.js:33 seen` | 798 |
| `chat-row-index.js:28 noteChatRowsForRunIndex` | 789 |
| `todo-material-store.js:391 read` | 721 |
| `normalizeTodoLeafMaterial` | 701 |
| `parseDocument` | 614 |

Wnioski:

- Trasy listujące chaty przechodzą po wszystkich chatach workspace'u i dla każdego zapytania od nowa
  liczą stan, indeksy i kopie. To jest źródło p99 około 1 s i zarazem największy churn alokacji.
- `writeJsonAtomic` pracuje na głównym wątku nawet przy profilu „tylko odczyt”: zapisy pochodzą z
  housekeepingu i z prób naprawy review.

Uwagi do błędów:

- Błędy 500 na `/api/todos` (192) i ponawiane `syncTodoReviewTarget` wynikają z wykluczenia z kopii
  części plików `todo-material/`. Zgodnie z zasadą „nie czytać sekretów” ominięto pliki, których
  nazwa pasuje do listy sekretów. Log: `TODO_MATERIAL_MISSING`, 8 nieudanych prób.
  **Udział `syncTodoReviewTarget` (15% CPU) jest więc częściowo artefaktem kopii.** Na produkcji
  materiał istnieje.
- 409 na trasach Watchera (64 na trasę, ok. 1/20 żądań — rząd jednego z 21 workspace'ów) nie został rozłożony na przyczynę.
  Prawdopodobnie to skutek wymuszonego wyłączenia Watcherów w kopii (niezweryfikowane).
- 404 na `/api/chats/:parentId/native-subagents` to oczekiwany wynik dla chatów bez sub-agentów.

## Triage otwartych „Event-loop stall”

**Stan liczony.** Ustalono go przez `todo_list` z `query: "Event-loop stall:"` 2026-12-06 około 00:14
UTC: 351 trafień, z czego 45 to `done` i 3 todo, które nie są zgłoszeniami stall (ten liść, jego
korzeń i lista regresji). **Zostaje 303 otwarte zgłoszenia: 67 `idea`, 235 `deferred`, 1 `doing`.
Tabela ma 303 wiersze.** Liczba „ok. 27” z opisu zadania jest nieaktualna: dziś samych `idea` jest 67, a
reszta to starsze, odroczone zgłoszenia tego samego watchdoga. Statusów nie zmieniano.

**Dowód.** Dla każdego todo wzięto liczby, które watchdog zapisał w treści zgłoszenia:

- czas przestoju,
- okno CPU profile,
- self time najwyższej funkcji w `lib/`,
- udział `(garbage collector)`,
- najwyższą ramkę ogółem.

Treści odczytano tylko do odczytu, dowody są w JSONL. Klasyfikacja to `classifyStall` w
`scripts/perf/heap/lib.mjs`, progi `TRIAGE_THRESHOLDS`:

- **objaw GC/heapu**: GC ≥ 25% okna i GC ≥ top ramka aplikacji;
- **osobna przyczyna (CPU w kodzie)**: jedna funkcja `lib/` ≥ 40% okna;
- **osobna przyczyna (natywne I/O / serializacja)**: jedna ramka natywna lub zależności ≥ 40%
  (np. `rename`, `spawn`, `deserializePackageJSON`, `all` z SQLite);
- **objaw (brak dominującej ramki)**: żadna ramka nie przekracza 40%. Tytuł zgłoszenia to wtedy
  miejsce, w które trafiła próbka, a nie przyczyna. Przestój to suma ogólnego obciążenia pętli:
  churn alokacji, GC (mediana 9,7% okna, p90 15,4%) i wiele małych kroków.

Wynik: **186 to objawy bez dominującej ramki, 4 to objawy GC, 83 to osobne przyczyny w kodzie, 28 to
osobne przyczyny natywne, 2 nie mają danych.**

Osobne przyczyny skupiają się w kilku rodzinach. Liczby w nawiasach to liczba zgłoszeń z daną
najwyższą ramką `lib/`, licząc wszystkie werdykty:

- `lib/persist/atomic-write.js` (56; `writeJsonAtomic`, `elapsedMs`): synchroniczny zapis dużych
  JSON-ów;
- `lib/persist/delegations-persist.js` (31) i `delegation-sqlite.js` (24): `withRecordDefaults`,
  `cloneJsonValue`, `resolveCachedRows`;
- `lib/persist/workspace-watchers-persist.js` (28);
- `lib/persist/chats-persist.js` (24): `copyChats`, `get`, `getOwnPropertyDescriptor`.

Te same pliki są w top retainerach i w CPU profile. Rodziny duplikatów to m.in.
`writeJsonAtomic` ×41, `withRecordDefaults` ×14, `delegation-sqlite (anonymous)` ×13 i `copyChats` ×9.
Jedna poprawka na rodzinę zamyka wiele zgłoszeń naraz.

| # | Todo | Status | Funkcja (plik) | Stall [ms] | Top ramka lib [%] | GC [%] | Werdykt | Uzasadnienie |
|---:|---|---|---|---:|---:|---:|---|---|
| 1 | `19d8cffa` | idea | (anonymous) (lib/chat-archive-idle.js) | 10764 | cloneWatcherJson 2.4 | 13.6 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame (anonymous) 49.6% |
| 2 | `3cca327b` | deferred | (anonymous) (lib/child-process-registry.js) | 5307 | onResponse 1.4 | 13.2 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame get 43.3% |
| 3 | `e657f8b2` | idea | (anonymous) (lib/codex/codex-plan-limits.ts) | 17294 | withWorkspaceSections 12 | 0.8 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame spawn 83.6% |
| 4 | `af732aed` | deferred | (anonymous) (lib/delegation-service.js) | 6765 | execute 44.1 | 0.8 | osobna przyczyna (CPU w kodzie) | top app frame 44.1% |
| 5 | `858150d1` | idea | (anonymous) (lib/job-queue/job-queue.js) | 22531 | updateTodoUnlocked 28.8 | 4.1 | objaw (brak dominującej ramki) | no frame >= 40% (top app 28.8%, GC 4.1%) |
| 6 | `a57109f4` | deferred | (anonymous) (lib/mcp/builtin/chrome-tools.js) | 91440 | cloneWatcherJson 4.7 | 14.1 | objaw (brak dominującej ramki) | no frame >= 40% (top app 4.7%, GC 14.1%) |
| 7 | `64347dc9` | idea | (anonymous) (lib/net-env/index.js) | 25040 | cloneWatcherJson 1.7 | 13.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 1.7%, GC 13.3%) |
| 8 | `464e5eb3` | idea | (anonymous) (lib/persist/delegation-ratings-persist.js) | 4256 | normalizeDelegationRatingRecord 28.8 | 15 | objaw (brak dominującej ramki) | no frame >= 40% (top app 28.8%, GC 15%) |
| 9 | `3f0a7eda` | deferred | (anonymous) (lib/persist/delegation-sqlite.js) | 3011 | (anonymous) 58.7 | 13.4 | osobna przyczyna (CPU w kodzie) | top app frame 58.7% |
| 10 | `47fc3f69` | deferred | (anonymous) (lib/persist/delegation-sqlite.js) | 3016 | (anonymous) 46.9 | 8.1 | osobna przyczyna (CPU w kodzie) | top app frame 46.9% |
| 11 | `4b3d1018` | deferred | (anonymous) (lib/persist/delegation-sqlite.js) | 3007 | (anonymous) 38.6 | 20.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 38.6%, GC 20.8%) |
| 12 | `5b9fbb1d` | deferred | (anonymous) (lib/persist/delegation-sqlite.js) | 3011 | (anonymous) 50.4 | 11.6 | osobna przyczyna (CPU w kodzie) | top app frame 50.4% |
| 13 | `73e8e7e7` | deferred | (anonymous) (lib/persist/delegation-sqlite.js) | 3015 | (anonymous) 58.3 | 7.9 | osobna przyczyna (CPU w kodzie) | top app frame 58.3% |
| 14 | `7aad2acc` | deferred | (anonymous) (lib/persist/delegation-sqlite.js) | 3041 | (anonymous) 81.5 | 3.9 | osobna przyczyna (CPU w kodzie) | top app frame 81.5% |
| 15 | `7ef979c1` | deferred | (anonymous) (lib/persist/delegation-sqlite.js) | 3011 | (anonymous) 55 | 17.5 | osobna przyczyna (CPU w kodzie) | top app frame 55% |
| 16 | `89d50216` | deferred | (anonymous) (lib/persist/delegation-sqlite.js) | 3007 | (anonymous) 52.9 | 8.6 | osobna przyczyna (CPU w kodzie) | top app frame 52.9% |
| 17 | `bad7102c` | deferred | (anonymous) (lib/persist/delegation-sqlite.js) | 3228 | (anonymous) 40.8 | 0.7 | osobna przyczyna (CPU w kodzie) | top app frame 40.8% |
| 18 | `c05a3f3f` | deferred | (anonymous) (lib/persist/delegation-sqlite.js) | 3025 | (anonymous) 30.6 | 19.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 30.6%, GC 19.4%) |
| 19 | `e65a8a78` | deferred | (anonymous) (lib/persist/delegation-sqlite.js) | 3150 | (anonymous) 59 | 1.1 | osobna przyczyna (CPU w kodzie) | top app frame 59% |
| 20 | `e8c51a01` | deferred | (anonymous) (lib/persist/delegation-sqlite.js) | 3011 | (anonymous) 53.5 | 3 | osobna przyczyna (CPU w kodzie) | top app frame 53.5% |
| 21 | `f62b2cef` | deferred | (anonymous) (lib/persist/delegation-sqlite.js) | 3012 | (anonymous) 24.6 | 13.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 24.6%, GC 13.3%) |
| 22 | `a66599c4` | idea | (anonymous) (lib/persist/todos-persist.js) | 13268 | writeJsonAtomic 34.8 | 10.2 | objaw (brak dominującej ramki) | no frame >= 40% (top app 34.8%, GC 10.2%) |
| 23 | `6d091547` | idea | (anonymous) (lib/persist/usage-persist.js) | 4319 | writeLedgerIndexFile 41.6 | 12.6 | osobna przyczyna (CPU w kodzie) | top app frame 41.6% |
| 24 | `cb56ac37` | idea | (anonymous) (lib/persist/workspace-watchers-persist.js) | 62088 | normalizeStringList 1.4 | 0.2 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame rename 93.7% |
| 25 | `93482010` | idea | (anonymous) (lib/routes/delegations-routes.js) | 4260 | sqliteDefaultedRow 26 | 14.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 26%, GC 14.8%) |
| 26 | `b9fdcd68` | idea | (anonymous) (lib/self-check/mcp-process-invariants.js) | 40381 | scheduleAgentPresenceRefresh 16.4 | 4.9 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame spawn 56.2% |
| 27 | `f65281cb` | idea | (anonymous) (lib/storage/coordinator.js) | 18822 | findByFingerprint 9.4 | 1.1 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame fsync 81.6% |
| 28 | `6846643b` | deferred | (anonymous) (lib/todo-tree.js) | 3046 | (anonymous) 50.9 | 5.8 | osobna przyczyna (CPU w kodzie) | top app frame 50.9% |
| 29 | `7ebf060e` | deferred | (anonymous) (lib/todo-tree.js) | 3145 | (anonymous) 47.9 | 3.6 | osobna przyczyna (CPU w kodzie) | top app frame 47.9% |
| 30 | `8bafa3e9` | deferred | (anonymous) (lib/todo-tree.js) | 3005 | (anonymous) 44.1 | 6.5 | osobna przyczyna (CPU w kodzie) | top app frame 44.1% |
| 31 | `909cc977` | deferred | (anonymous) (lib/todo-tree.js) | 3016 | (anonymous) 46.5 | 8.5 | osobna przyczyna (CPU w kodzie) | top app frame 46.5% |
| 32 | `930841b6` | deferred | (anonymous) (lib/todo-tree.js) | 3013 | (anonymous) 77.3 | 2.9 | osobna przyczyna (CPU w kodzie) | top app frame 77.3% |
| 33 | `570857a2` | deferred | (anonymous) (lib/usage/harness-context-telemetry.ts) | 3004 | (anonymous) 52.6 | 1.8 | osobna przyczyna (CPU w kodzie) | top app frame 52.6% |
| 34 | `3077a0df` | idea | (anonymous) (lib/workspace-list.js) | 9016 | seen 2.2 | 8.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 2.2%, GC 8.4%) |
| 35 | `a8263c69` | idea | (anonymous) (lib/workspace-watcher-recovery.js) | 10151 | normalizeChatId 36 | 0.4 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame all 55.6% |
| 36 | `f6e2c8c9` | idea | (anonymous) (lib/workspace-watcher-worktree.js) | 4255 | prepareWorkspaceWatcherExecutionInner 28 | 10.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 28%, GC 10.4%) |
| 37 | `1e54d2f7` | deferred | (anonymous) (lib/worktree-manager.js) | 11015 | canonical 22.4 | 4.6 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame spawn 40.2% |
| 38 | `564ae58b` | deferred | addGroup (lib/usage/usage-ledger.ts) | 3003 | addGroup 69.8 | 3.4 | osobna przyczyna (CPU w kodzie) | top app frame 69.8% |
| 39 | `9800f67e` | deferred | addGroup (lib/usage/usage-ledger.ts) | 3004 | addGroup 8.7 | 5.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 8.7%, GC 5.3%) |
| 40 | `b6787c1a` | deferred | addGroup (lib/usage/usage-ledger.ts) | 3026 | addGroup 21.2 | 9.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 21.2%, GC 9.6%) |
| 41 | `90ac0767` | idea | adoptAdvancedTargetBase (lib/worktree-manager.js) | 4006 | canonical 3 | 20.2 | objaw (brak dominującej ramki) | no frame >= 40% (top app 3%, GC 20.2%) |
| 42 | `94bc9417` | idea | allowsChrome (lib/claude/claude-agent-ws.ts) | 11770 | resolveBrowserPolicy 17.5 | 9 | objaw (brak dominującej ramki) | no frame >= 40% (top app 17.5%, GC 9%) |
| 43 | `e6972f72` | idea | ancestorIds (lib/workspace-watcher-archive-sweep.js) | 6718 | (anonymous) 30.4 | 10.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 30.4%, GC 10.3%) |
| 44 | `375aab92` | idea | applyDelegationRetention (lib/delegation-retention.js) | 4005 | withRecordDefaults 34.7 | 22.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 34.7%, GC 22.3%) |
| 45 | `72af2746` | deferred | archiveIdleScoutChats (lib/workspace-watcher-scout.js) | 3004 | archiveIdleScoutChats 50.7 | 9.3 | osobna przyczyna (CPU w kodzie) | top app frame 50.7% |
| 46 | `bbe7f2a5` | deferred | areWorkspaceWatcherStartsEnabled (lib/workspace-watcher-runtim | 3016 | areWorkspaceWatcherStartsEnabled 31.5 | 2.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 31.5%, GC 2.6%) |
| 47 | `9a8f1509` | deferred | asString (lib/chat-archive-policy.js) | 3011 | asString 37.6 | 5.1 | objaw (brak dominującej ramki) | no frame >= 40% (top app 37.6%, GC 5.1%) |
| 48 | `ec5fec4b` | deferred | backend.<computed> (lib/persist/chats-backend-legacy.js) | 4006 | copyChats 54.4 | 5.6 | osobna przyczyna (CPU w kodzie) | top app frame 54.4% |
| 49 | `73e42057` | deferred | bootDelegationRuntime (lib/delegation-runtime-boot.js) | 3006 | classifyAndRecordOpenRuns 18.8 | 15.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 18.8%, GC 15.8%) |
| 50 | `f91e5260` | deferred | buildDelegationRuntimeHealthSnapshot (lib/delegation-health.js | 3006 | buildDelegationRuntimeHealthSnapshot 52.1 | 26.5 | osobna przyczyna (CPU w kodzie) | top app frame 52.1% |
| 51 | `e7ddad24` | deferred | buildRecoveryPresenceMap (lib/recovery/recovery-presence.ts) | 3012 | buildRecoveryPresenceMap 49.3 | 6 | osobna przyczyna (CPU w kodzie) | top app frame 49.3% |
| 52 | `6e6ed023` | idea | buildWorktreeReport (lib/worktree-deps.js) | 13779 | addGroup 0.9 | 2.3 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame readdir 47.8% |
| 53 | `0a1217e5` | deferred | canonicalJson (lib/persist/usage-persist.js) | 3027 | canonicalJson 21.9 | 11.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 21.9%, GC 11.8%) |
| 54 | `1b743b7b` | deferred | canonicalJson (lib/persist/usage-persist.js) | 3012 | canonicalJson 5.5 | 14.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 5.5%, GC 14.3%) |
| 55 | `1efa1358` | deferred | chatArchivable (lib/chat-archive-policy.js) | 3011 | currentFingerprint 37.7 | 4.1 | objaw (brak dominującej ramki) | no frame >= 40% (top app 37.7%, GC 4.1%) |
| 56 | `3fc9677b` | deferred | checkWorktreeContainedInWorkspace (lib/worktree-deps.js) | 11274 | cloneWatcherJson 2.8 | 6.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 2.8%, GC 6.6%) |
| 57 | `8baa51db` | deferred | classifyWorkspaceDoingTodos (lib/workspace-watcher-recovery.js | 3006 | classifyWorkspaceDoingTodos 50.4 | 5.8 | osobna przyczyna (CPU w kodzie) | top app frame 50.4% |
| 58 | `c52f2b2d` | deferred | classifyWorkspaceDoingTodos (lib/workspace-watcher-recovery.js | 3023 | classifyWorkspaceDoingTodos 48.4 | 6.7 | osobna przyczyna (CPU w kodzie) | top app frame 48.4% |
| 59 | `46301c25` | deferred | classifyWorkspaceDoingTodos (lib/workspace-watcher-recovery.js) | 3008 | classifyWorkspaceDoingTodos 54.5 | 12 | osobna przyczyna (CPU w kodzie) | top app frame 54.5% |
| 60 | `f50378e7` | deferred | classifyWorkspaceDoingTodos (lib/workspace-watcher-recovery.js) | 3004 | classifyWorkspaceDoingTodos 44.6 | 7.9 | osobna przyczyna (CPU w kodzie) | top app frame 44.6% |
| 61 | `9bd34b60` | idea | cleanupWorktrees (lib/worktree-deps.js) | 11274 | cleanupWorktrees 39.3 | 9.9 | objaw (brak dominującej ramki) | no frame >= 40% (top app 39.3%, GC 9.9%) |
| 62 | `3a0683a2` | deferred | cloneJsonValue (lib/persist/delegations-persist.js) | 3004 | cloneJsonValue 3.9 | 11.5 | objaw (brak dominującej ramki) | no frame >= 40% (top app 3.9%, GC 11.5%) |
| 63 | `585bf84c` | deferred | cloneJsonValue (lib/persist/delegations-persist.js) | 3003 | cloneJsonValue 4.8 | 12.8 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame realpathSync 45.3% |
| 64 | `cd348cf0` | deferred | cloneJsonValue (lib/persist/delegations-persist.js) | 3005 | cloneJsonValue 3.8 | 11.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 3.8%, GC 11.3%) |
| 65 | `b7aefda7` | idea | collectCycleUsageSources (lib/workspace-watcher-cycle-metrics.js) | 5757 | cloneJsonValue 28.8 | 7.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 28.8%, GC 7.8%) |
| 66 | `1963cb47` | deferred | collectDependencies (lib/job-queue/import-graph.js) | 3003 | collectDependencies 0.3 | 6.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 0.3%, GC 6.6%) |
| 67 | `2e347a0e` | idea | commitChatUpdate (lib/persist/chats-legacy-store.js) | 71946 | cloneWatcherJson 3.7 | 13.1 | objaw (brak dominującej ramki) | no frame >= 40% (top app 3.7%, GC 13.1%) |
| 68 | `e0606788` | deferred | computeGitInfo (lib/routes/git-routes.js) | 5255 | (anonymous) 21.7 | 2.7 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame spawn 66.2% |
| 69 | `8420f5b0` | idea | contentIdentity (lib/persist/todos-persist.js) | 5507 | writeJsonAtomic 7.4 | 12.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 7.4%, GC 12.4%) |
| 70 | `019f9cc3` | deferred | copyChatOnWrite (lib/persist/chats-persist.js) | 3004 | copyChatOnWrite 33.7 | 11.9 | objaw (brak dominującej ramki) | no frame >= 40% (top app 33.7%, GC 11.9%) |
| 71 | `dba5668f` | deferred | copyChatOnWrite (lib/persist/chats-persist.js) | 3004 | copyChatOnWrite 18.7 | 9.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 18.7%, GC 9.8%) |
| 72 | `07bfc6ac` | deferred | copyChats (lib/persist/chats-persist.js) | 3005 | copyChats 67.9 | 7.4 | osobna przyczyna (CPU w kodzie) | top app frame 67.9% |
| 73 | `49539237` | deferred | copyChats (lib/persist/chats-persist.js) | 3003 | copyChats 14.3 | 12.5 | objaw (brak dominującej ramki) | no frame >= 40% (top app 14.3%, GC 12.5%) |
| 74 | `508ba2da` | deferred | copyChats (lib/persist/chats-persist.js) | 3005 | copyChats 22.3 | 14.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 22.3%, GC 14.4%) |
| 75 | `6577a7f0` | deferred | copyChats (lib/persist/chats-persist.js) | 3007 | copyChats 27.3 | 11.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 27.3%, GC 11.6%) |
| 76 | `6b7bfcde` | deferred | copyChats (lib/persist/chats-persist.js) | 3003 | copyChats 48.4 | 3.3 | osobna przyczyna (CPU w kodzie) | top app frame 48.4% |
| 77 | `6f1f3918` | deferred | copyChats (lib/persist/chats-persist.js) | 3004 | copyChats 26.1 | 8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 26.1%, GC 8%) |
| 78 | `819de4d3` | deferred | copyChats (lib/persist/chats-persist.js) | 4255 | copyChats 30.8 | 10.9 | objaw (brak dominującej ramki) | no frame >= 40% (top app 30.8%, GC 10.9%) |
| 79 | `9c72f4cd` | deferred | copyChats (lib/persist/chats-persist.js) | 3004 | copyChats 62.5 | 11.2 | osobna przyczyna (CPU w kodzie) | top app frame 62.5% |
| 80 | `a12d375a` | deferred | copyChats (lib/persist/chats-persist.js) | 3004 | copyChats 26.3 | 11.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 26.3%, GC 11.6%) |
| 81 | `3f6e09e0` | deferred | countActiveDelegationRuns (lib/delegation-service.js) | 41071 | withRecordDefaults 5.6 | 9.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 5.6%, GC 9.6%) |
| 82 | `8ea432a1` | idea | createAutoBackup (lib/backup/auto-backup.js) | 13131 | (anonymous) 20.9 | 10 | objaw (brak dominującej ramki) | no frame >= 40% (top app 20.9%, GC 10%) |
| 83 | `bf9e4b1a` | idea | createClaudeStreamingSession (lib/claude/claude-session.ts) | 12269 | writeJsonAtomic 0.7 | 0.1 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame getReport 97.4% |
| 84 | `45b17409` | deferred | createFamilyCollector (lib/chat-archive-policy.js) | 3005 | createFamilyCollector 6 | 11.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 6%, GC 11.3%) |
| 85 | `50eff344` | deferred | createFamilyCollector (lib/chat-archive-policy.js) | 3046 | createFamilyCollector 38.8 | 8.1 | objaw (brak dominującej ramki) | no frame >= 40% (top app 38.8%, GC 8.1%) |
| 86 | `66795930` | deferred | createFamilyCollector (lib/chat-archive-policy.js) | 3005 | createFamilyCollector 4.1 | 11.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 4.1%, GC 11.6%) |
| 87 | `75d64aa9` | deferred | createFamilyCollector (lib/chat-archive-policy.js) | 3003 | createFamilyCollector 41.2 | 12.3 | osobna przyczyna (CPU w kodzie) | top app frame 41.2% |
| 88 | `4136e1df` | idea | createQueuedVerifyRunner (lib/job-queue/verify-runner.js) | 22555 | start 36.1 | 8.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 36.1%, GC 8.4%) |
| 89 | `58c37a4b` | deferred | currentFingerprint (lib/chat-archive-idle.js) | 6028 | getRunsFingerprint 79.8 | 2.6 | osobna przyczyna (CPU w kodzie) | top app frame 79.8% |
| 90 | `92e6912f` | deferred | delegationsOf (lib/chat-archive-policy.js) | 3154 | asObjectArray 71.5 | 5 | osobna przyczyna (CPU w kodzie) | top app frame 71.5% |
| 91 | `699e28de` | deferred | delegationWorkspaceMatchKey (lib/workspace-watcher.js) | 3754 | normalizeWorkspaceFolder 59.2 | 4 | osobna przyczyna (CPU w kodzie) | top app frame 59.2% |
| 92 | `924a1571` | deferred | descendants (lib/todo-integration-read.js) | 3016 | descendants 38.1 | 7.9 | objaw (brak dominującej ramki) | no frame >= 40% (top app 38.1%, GC 7.9%) |
| 93 | `87f188c8` | deferred | describeIncompleteDelegationReport (lib/delegation-verdict.js) | 3004 | describeIncompleteDelegationReport 28.2 | 11.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 28.2%, GC 11.3%) |
| 94 | `65fe1aa3` | deferred | digestOf (lib/persist/atomic-write.js) | 3003 | digestOf 26.1 | 10.7 | objaw (brak dominującej ramki) | no frame >= 40% (top app 26.1%, GC 10.7%) |
| 95 | `3ae4008b` | deferred | elapsedMs (lib/persist/atomic-write.js) | 3006 | elapsedMs 23.8 | 10.9 | objaw (brak dominującej ramki) | no frame >= 40% (top app 23.8%, GC 10.9%) |
| 96 | `42b742c2` | deferred | elapsedMs (lib/persist/atomic-write.js) | 3004 | elapsedMs 0.2 | 0 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame all 99.5% |
| 97 | `6b433c46` | deferred | elapsedMs (lib/persist/atomic-write.js) | 3014 | elapsedMs 62.8 | 5.2 | osobna przyczyna (CPU w kodzie) | top app frame 62.8% |
| 98 | `70c1140c` | deferred | elapsedMs (lib/persist/atomic-write.js) | 3017 | elapsedMs 28.8 | 9.7 | objaw (brak dominującej ramki) | no frame >= 40% (top app 28.8%, GC 9.7%) |
| 99 | `db7e39a5` | deferred | elapsedMs (lib/persist/atomic-write.js) | 3004 | elapsedMs 25.8 | 10 | objaw (brak dominującej ramki) | no frame >= 40% (top app 25.8%, GC 10%) |
| 100 | `e6f0c597` | deferred | elapsedMs (lib/persist/atomic-write.js) | 3004 | elapsedMs 20.3 | 13.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 20.3%, GC 13.4%) |
| 101 | `ebdbbf5e` | deferred | elapsedMs (lib/persist/atomic-write.js) | 3004 | elapsedMs 25 | 9.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 25%, GC 9.6%) |
| 102 | `5ce195fc` | deferred | enqueue (lib/job-queue/job-queue.js) | 3009 | enqueue 26.1 | 3.7 | objaw (brak dominującej ramki) | no frame >= 40% (top app 26.1%, GC 3.7%) |
| 103 | `ad8c5be8` | deferred | enqueue (lib/job-queue/job-queue.js) | 3004 | enqueue 21.9 | 1.2 | objaw (brak dominującej ramki) | no frame >= 40% (top app 21.9%, GC 1.2%) |
| 104 | `fa0ccf80` | deferred | enqueue (lib/job-queue/job-queue.js) | 3003 | enqueue 25.9 | 0.4 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame run 46.2% |
| 105 | `8cc517bd` | deferred | extractFrontmatterBlock (lib/skills/frontmatter.js) | 3004 | extractFrontmatterBlock 45.1 | 10.1 | osobna przyczyna (CPU w kodzie) | top app frame 45.1% |
| 106 | `f02ebeda` | deferred | flushPersistBuffer (lib/agent-harness/room-kernel.ts) | 3005 | takeUnit 28.6 | 9.2 | objaw (brak dominującej ramki) | no frame >= 40% (top app 28.6%, GC 9.2%) |
| 107 | `52f602f9` | deferred | gates (lib/decisions/gate-adapters.js) | 3753 | asString 25.1 | 16.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 25.1%, GC 16.4%) |
| 108 | `1a060241` | deferred | get (lib/persist/chats-persist.js) | 3003 | get 34.8 | 11.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 34.8%, GC 11.4%) |
| 109 | `295e95eb` | deferred | get (lib/persist/chats-persist.js) | 3003 | get 22.6 | 15.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 22.6%, GC 15.4%) |
| 110 | `ec080342` | deferred | get (lib/persist/chats-persist.js) | 3004 | get 32.4 | 13.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 32.4%, GC 13.3%) |
| 111 | `5f6d6565` | deferred | getClaudeAuthMode (lib/claude/claude-auth-mode.ts) | 4257 | loadSettings 25.5 | 12.7 | objaw (brak dominującej ramki) | no frame >= 40% (top app 25.5%, GC 12.7%) |
| 112 | `34859ac1` | idea | getDefaultVerifyRunner (lib/job-queue/default-queue.js) | 32805 | invalidateListMemo 7.4 | 0.2 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame run 83.3% |
| 113 | `0e8d4c54` | deferred | getDelegationById (lib/persist/delegations-persist.js) | 3021 | getDelegationById 27.3 | 14.5 | objaw (brak dominującej ramki) | no frame >= 40% (top app 27.3%, GC 14.5%) |
| 114 | `a4026aa8` | deferred | getDelegationById (lib/persist/delegations-persist.js) | 3004 | getDelegationById 22.8 | 12.2 | objaw (brak dominującej ramki) | no frame >= 40% (top app 22.8%, GC 12.2%) |
| 115 | `559721eb` | idea | getHarnessStatus (lib/harness-status.js) | 11766 | withWorkspaceSections 31.4 | 13.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 31.4%, GC 13.3%) |
| 116 | `0bc4aa4c` | deferred | getOwnPropertyDescriptor (lib/persist/chats-persist.js) | 4255 | getOwnPropertyDescriptor 48.7 | 10.2 | osobna przyczyna (CPU w kodzie) | top app frame 48.7% |
| 117 | `1ea4e93d` | deferred | getOwnPropertyDescriptor (lib/persist/chats-persist.js) | 3004 | getOwnPropertyDescriptor 80.5 | 6.9 | osobna przyczyna (CPU w kodzie) | top app frame 80.5% |
| 118 | `336657a2` | deferred | getOwnPropertyDescriptor (lib/persist/chats-persist.js) | 3004 | getOwnPropertyDescriptor 47.6 | 12.6 | osobna przyczyna (CPU w kodzie) | top app frame 47.6% |
| 119 | `631649e9` | deferred | getOwnPropertyDescriptor (lib/persist/chats-persist.js) | 3004 | getOwnPropertyDescriptor 56 | 10.9 | osobna przyczyna (CPU w kodzie) | top app frame 56% |
| 120 | `d5d1a193` | deferred | getOwnPropertyDescriptor (lib/persist/chats-persist.js) | 3003 | getOwnPropertyDescriptor 36.6 | 10.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 36.6%, GC 10.8%) |
| 121 | `6b4edab3` | deferred | getZoneParts (lib/usage/usage-window.ts) | 3004 | getZoneParts 37.5 | 12 | objaw (brak dominującej ramki) | no frame >= 40% (top app 37.5%, GC 12%) |
| 122 | `28660197` | doing | grupa (62 todo) — przyczyna: pełne przepisywanie dużych JSON-ó | – | – | – | brak danych | body has no profile |
| 123 | `db4dbf9a` | idea | hasWorkspaceWatcherLeafRestartEvidence (lib/workspace-watcher-restart-evidence.js) | 14310 | (anonymous) 45.6 | – | osobna przyczyna (CPU w kodzie) | top app frame 45.6% |
| 124 | `15efe567` | deferred | hostError (lib/storage/worker-host.js) | 19983 | sanitizeDetails 90.3 | 1.5 | osobna przyczyna (CPU w kodzie) | top app frame 90.3% |
| 125 | `535ddf1d` | deferred | isChatInWorkspace (lib/mcp/builtin/tool-context.js) | 3018 | isChatInWorkspace 72.8 | 4.7 | osobna przyczyna (CPU w kodzie) | top app frame 72.8% |
| 126 | `5b9b28b0` | idea | isInfraDelegationOutcome (lib/model-pick-history.js) | 4260 | parseDelegationVerdict 28.7 | 15.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 28.7%, GC 15.4%) |
| 127 | `d130d0b6` | deferred | isScoutReadOnlyRow (lib/scout-chat-registry.js) | 3004 | isScoutReadOnlyRow 49.6 | 12.4 | osobna przyczyna (CPU w kodzie) | top app frame 49.6% |
| 128 | `6cf1d018` | deferred | isUnderFeedbackRoot (lib/feedback-marker.js) | 3004 | isUnderFeedbackRoot 39.6 | 12.9 | objaw (brak dominującej ramki) | no frame >= 40% (top app 39.6%, GC 12.9%) |
| 129 | `39ce64cb` | deferred | isUsageLimitMessage (lib/harness-usage-limits.js) | 3004 | isUsageLimitMessage 20.5 | 15 | objaw (brak dominującej ramki) | no frame >= 40% (top app 20.5%, GC 15%) |
| 130 | `3b0d14a9` | deferred | list (lib/browser/navigation-consent.js) | 3004 | list 21.4 | 12.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 21.4%, GC 12.8%) |
| 131 | `0b1778e3` | deferred | listAllOpenRuns (lib/recovery/recovery-boot.ts) | 3032 | cloneWatcherJson 0.1 | 0.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 0.1%, GC 0.4%) |
| 132 | `9478e3fe` | idea | listDelegationsForChatIds (lib/persist/delegations-persist.js) | 12068 | resolveCachedRows 46.9 | 9.4 | osobna przyczyna (CPU w kodzie) | top app frame 46.9% |
| 133 | `71926545` | deferred | listDelegationsForController (lib/persist/delegations-persist.js) | 3007 | resolveCachedRows 55.5 | – | osobna przyczyna (CPU w kodzie) | top app frame 55.5% |
| 134 | `e8ddafab` | idea | listDelegationsForWorkspace (lib/persist/delegations-persist.js) | 14417 | cloneWatcherJson 1.4 | 11 | objaw (brak dominującej ramki) | no frame >= 40% (top app 1.4%, GC 11%) |
| 135 | `b304e91c` | idea | listHarnessUsageLimitsForWorkspace (lib/harness-usage-limits.js) | 4005 | resolveStartupLockoutWorkspaceKey 28.7 | 16.2 | objaw (brak dominującej ramki) | no frame >= 40% (top app 28.7%, GC 16.2%) |
| 136 | `7aeec124` | deferred | listHostDecisionGates (lib/decisions/host-gates.js) | 5007 | (anonymous) 30.5 | 9 | objaw (brak dominującej ramki) | no frame >= 40% (top app 30.5%, GC 9%) |
| 137 | `f916ce62` | idea | loadDelegationRows (lib/workspace-watcher.js) | 41326 | withRecordDefaults 9.2 | 10.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 9.2%, GC 10.3%) |
| 138 | `7c7a447f` | deferred | loadDelegations (lib/persist/delegations-persist.js) | 4756 | resolveCachedRows 13.6 | 19.7 | objaw (brak dominującej ramki) | no frame >= 40% (top app 13.6%, GC 19.7%) |
| 139 | `898cbce7` | deferred | loadMailboxSqlite (lib/persist/delegation-sqlite.js) | 3005 | loadMailboxSqlite 47.4 | 15.3 | osobna przyczyna (CPU w kodzie) | top app frame 47.4% |
| 140 | `27ebd7d9` | idea | loadPresenceMap (lib/agent-presence-bus.js) | 3754 | summarizeChatRunStates 26.9 | 13.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 26.9%, GC 13.6%) |
| 141 | `9ac91d14` | idea | loadRetentionCandidates (lib/delegation-retention.js) | 11263 | computeDelegationTime 11.9 | 7.5 | objaw (brak dominującej ramki) | no frame >= 40% (top app 11.9%, GC 7.5%) |
| 142 | `af706060` | deferred | loadStore (lib/persist/context-send-manifests-persist.js) | 3005 | loadStore 4.7 | 10 | objaw (brak dominującej ramki) | no frame >= 40% (top app 4.7%, GC 10%) |
| 143 | `cc43cea0` | deferred | loadStore (lib/persist/context-send-manifests-persist.js) | 3006 | loadStore 4.8 | 10.1 | objaw (brak dominującej ramki) | no frame >= 40% (top app 4.8%, GC 10.1%) |
| 144 | `ce95ff7d` | idea | loadTodosData (lib/persist/todos-legacy-adapter.js) | 14520 | queryDelegationsSqlite 0.2 | 0.9 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame normalize 83.8% |
| 145 | `f881a4d3` | idea | loadWatcherRow (lib/workspace-watcher-scout.js) | 4255 | parseWorkspaceWatchersDocument 23 | 15.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 23%, GC 15.3%) |
| 146 | `1ecd26d9` | deferred | loadWorkspaceTodoUsage (lib/usage/todo-usage-read.ts) | 3003 | text 28.5 | 6.5 | objaw (brak dominującej ramki) | no frame >= 40% (top app 28.5%, GC 6.5%) |
| 147 | `0de11dec` | deferred | loadWorkspaceWatcherPresence (lib/workspace-watcher-live.js) | 4129 | cloneWatcherJson 31.1 | 30.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 31.1%, GC 30.4%) |
| 148 | `8f8b7846` | deferred | markDelegationAutomaticController (lib/delegation-start-contex | 3005 | markDelegationAutomaticController 22.6 | 14.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 22.6%, GC 14.6%) |
| 149 | `42ab8b26` | deferred | maybeScheduleWorkspaceWatcherAfterTodosSave (lib/workspace-wat | 3002 | maybeScheduleWorkspaceWatcherAfterTodosSave 23.9 | 8.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 23.9%, GC 8.4%) |
| 150 | `4e9e05bd` | deferred | mutateWorkspaceWatcherRow.dataDir.dataDir (lib/workspace-watch | 3043 | mutateWorkspaceWatcherRow.dataDir.dataDir 82.8 | 3 | osobna przyczyna (CPU w kodzie) | top app frame 82.8% |
| 151 | `1ba1a7d1` | deferred | mutateWorkspaceWatcherRow.dataDir.dataDir (lib/workspace-watcher.js) | 3007 | mutateWorkspaceWatcherRow.dataDir.dataDir 58.5 | 7.4 | osobna przyczyna (CPU w kodzie) | top app frame 58.5% |
| 152 | `c48ce507` | deferred | normalizeCostProxy (lib/model-pick-cost-proxy-record.js) | 3103 | normalizeCostProxy 85.4 | 1.2 | osobna przyczyna (CPU w kodzie) | top app frame 85.4% |
| 153 | `7be6db8c` | deferred | normalizeTodoLeafMaterial (lib/todo-leaf-material.js) | 3005 | normalizeTodoLeafMaterial 5.7 | 8.9 | objaw (brak dominującej ramki) | no frame >= 40% (top app 5.7%, GC 8.9%) |
| 154 | `4f76700e` | deferred | normalizeTodoRefId (lib/todo-ref.js) | 3004 | normalizeTodoRefId 15.8 | 8.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 15.8%, GC 8.3%) |
| 155 | `1df59cee` | idea | normalizeTodoReview (lib/persist/todos-persist.js) | 7013 | cloneJsonValue 21.4 | 17.9 | objaw (brak dominującej ramki) | no frame >= 40% (top app 21.4%, GC 17.9%) |
| 156 | `7a5baba8` | deferred | normalizeVerifyResult (lib/persist/delegations-persist.js) | 3004 | normalizeVerifyResult 30 | 10.9 | objaw (brak dominującej ramki) | no frame >= 40% (top app 30%, GC 10.9%) |
| 157 | `0d13ed25` | deferred | normalizeWorkspaceFolder (lib/persist/workspace-watchers-persi | 3010 | normalizeWorkspaceFolder 38.2 | 19.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 38.2%, GC 19.6%) |
| 158 | `173814ab` | deferred | normalizeWorkspaceFolder (lib/persist/workspace-watchers-persi | 3011 | normalizeWorkspaceFolder 39.7 | 5.1 | objaw (brak dominującej ramki) | no frame >= 40% (top app 39.7%, GC 5.1%) |
| 159 | `1ff0eed9` | deferred | normalizeWorkspaceFolder (lib/persist/workspace-watchers-persi | 3023 | normalizeWorkspaceFolder 26.8 | 9.5 | objaw (brak dominującej ramki) | no frame >= 40% (top app 26.8%, GC 9.5%) |
| 160 | `3d268bea` | deferred | normalizeWorkspaceFolder (lib/persist/workspace-watchers-persi | 3004 | normalizeWorkspaceFolder 40.5 | 5.6 | osobna przyczyna (CPU w kodzie) | top app frame 40.5% |
| 161 | `4f945014` | deferred | normalizeWorkspaceFolder (lib/persist/workspace-watchers-persi | 3004 | normalizeWorkspaceFolder 39.3 | 13.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 39.3%, GC 13.6%) |
| 162 | `ed3403aa` | deferred | normalizeWorkspaceFolder (lib/persist/workspace-watchers-persi | 3007 | normalizeWorkspaceFolder 56.2 | 5.2 | osobna przyczyna (CPU w kodzie) | top app frame 56.2% |
| 163 | `4dba334c` | deferred | normalizeWorkspaceFolder (lib/persist/workspace-watchers-persist.js) | 3756 | withRecordDefaults 2.5 | 4.9 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame normalizeString 61.4% |
| 164 | `f6b9a1de` | deferred | normalizeWorktreeRecord (lib/worktree/worktree-record.ts) | 3003 | normalizeWorktreeRecord 30.8 | 6.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 30.8%, GC 6.8%) |
| 165 | `2dab93b7` | deferred | parseDelegationVerdict (lib/delegation-verdict.js) | 4514 | stripFindingsBlock 34 | 9.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 34%, GC 9.8%) |
| 166 | `e10bab1b` | deferred | parseDelegationVerdict (lib/delegation-verdict.js) | 3004 | parseDelegationVerdict 0.5 | 1.2 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame getReport 85% |
| 167 | `f908e9f6` | deferred | parseDelegationVerdict (lib/delegation-verdict.js) | 3004 | parseDelegationVerdict 33.2 | 8.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 33.2%, GC 8.3%) |
| 168 | `d837b16a` | deferred | parseDocument (lib/persist/todos-persist.js) | 3004 | parseDocument 5.3 | 6.7 | objaw (brak dominującej ramki) | no frame >= 40% (top app 5.3%, GC 6.7%) |
| 169 | `a85f994e` | deferred | partitionUsageTokens (lib/usage/usage-contract.js) | 3005 | partitionUsageTokens 56 | 6 | osobna przyczyna (CPU w kodzie) | top app frame 56% |
| 170 | `8dffa371` | idea | peekChatsByIdsAsync (lib/persist/chats-runtime.js) | 5006 | seen 22.6 | 7.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 22.6%, GC 7.4%) |
| 171 | `8ef73b7e` | deferred | persist (lib/persist/todos-persist.js) | 3005 | writeJsonAtomic 34 | 9.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 34%, GC 9.4%) |
| 172 | `8b10debe` | idea | pickModelForPurposeUnconstrained (lib/model-pick-service.js) | 11771 | onResponse 1.8 | 14.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 1.8%, GC 14.6%) |
| 173 | `424b92c3` | deferred | publishDelegationStatusExclusive (lib/delegation-service.js) | 3005 | getDelegationById 47.6 | 5.2 | osobna przyczyna (CPU w kodzie) | top app frame 47.6% |
| 174 | `1152f182` | deferred | query (lib/claude/claude-sdk.ts) | 3005 | query 17.3 | 8.9 | objaw (brak dominującej ramki) | no frame >= 40% (top app 17.3%, GC 8.9%) |
| 175 | `2eadca46` | deferred | query (lib/claude/claude-sdk.ts) | 3004 | writeJsonAtomic 2 | 10.1 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame nextTick 40.4% |
| 176 | `5532d451` | deferred | query (lib/claude/claude-sdk.ts) | 3004 | query 15.4 | 9.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 15.4%, GC 9.4%) |
| 177 | `682e9fd2` | deferred | query (lib/claude/claude-sdk.ts) | 3005 | query 16.4 | 10.7 | objaw (brak dominującej ramki) | no frame >= 40% (top app 16.4%, GC 10.7%) |
| 178 | `e18cf00e` | deferred | query (lib/claude/claude-sdk.ts) | 3005 | query 17.6 | 14.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 17.6%, GC 14.3%) |
| 179 | `94d59a09` | deferred | read (lib/oom-diagnostics.js) | 3008 | read 18.1 | 6.1 | objaw (brak dominującej ramki) | no frame >= 40% (top app 18.1%, GC 6.1%) |
| 180 | `9780985a` | deferred | read (lib/oom-diagnostics.js) | 3010 | read 40.4 | – | osobna przyczyna (CPU w kodzie) | top app frame 40.4% |
| 181 | `4bed641d` | deferred | readBounded (lib/persist/history-pending-buffer.js) | 3755 | summarizeChatRunStates 3.7 | 6.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 3.7%, GC 6.4%) |
| 182 | `44f47a98` | deferred | readBudgetSpend (lib/usage/usage-alerts.ts) | 3016 | readBudgetSpend 9.4 | 14.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 9.4%, GC 14.3%) |
| 183 | `53ddb6b8` | deferred | readBudgetSpend (lib/usage/usage-alerts.ts) | 3004 | readBudgetSpend 42.8 | 3.3 | osobna przyczyna (CPU w kodzie) | top app frame 42.8% |
| 184 | `595dc007` | deferred | readChildProcessRegistryRaw (lib/child-process-registry.js) | 3004 | readChildProcessRegistryRaw 32.4 | 13.2 | objaw (brak dominującej ramki) | no frame >= 40% (top app 32.4%, GC 13.2%) |
| 185 | `c5446505` | deferred | readEphemeralUsageLimits (lib/claude/claude-plan-limits.ts) | 112447 | persistLedgerIndex 2.7 | 9.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 2.7%, GC 9.6%) |
| 186 | `28745d4d` | deferred | readMeta (lib/persist/workspaces-store.js) | 3004 | readMeta 19.2 | 13.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 19.2%, GC 13.8%) |
| 187 | `8c239381` | idea | readModelPickMcpCapabilityDenial (lib/model-pick-hard-gates.js) | 4260 | (anonymous) 24.4 | 13.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 24.4%, GC 13.6%) |
| 188 | `9beaa6c8` | deferred | readSqliteChatIndex (lib/persist/delegations-persist.js) | 6760 | resolveCachedRows 27.3 | 41.8 | objaw GC/heapu | GC 41.8% of the stalled window |
| 189 | `6847cba1` | deferred | readSqliteWorkspaceIndex (lib/persist/delegations-persist.js) | 12704 | resolveCachedRows 48.1 | 16.9 | osobna przyczyna (CPU w kodzie) | top app frame 48.1% |
| 190 | `3c06a8a3` | deferred | readString (lib/worktree/worktree-record.ts) | 3018 | readString 38.5 | 6.1 | objaw (brak dominującej ramki) | no frame >= 40% (top app 38.5%, GC 6.1%) |
| 191 | `2f90a5f4` | deferred | readString (lib/worktree/worktree-result.ts) | 3015 | readString 70.2 | 6.6 | osobna przyczyna (CPU w kodzie) | top app frame 70.2% |
| 192 | `d9ac733e` | deferred | readString (lib/worktree/worktree-result.ts) | 3004 | readString 59 | 8.2 | osobna przyczyna (CPU w kodzie) | top app frame 59% |
| 193 | `bbdfc12a` | deferred | readUniqueStrings (lib/worktree/worktree-record.ts) | 3005 | readUniqueStrings 52.7 | 3.7 | osobna przyczyna (CPU w kodzie) | top app frame 52.7% |
| 194 | `e7053ff7` | deferred | readWorkspaceSettingsView (lib/persist/workspaces-store.js) | 3018 | readWorkspaceSettingsView 71.4 | 6.1 | osobna przyczyna (CPU w kodzie) | top app frame 71.4% |
| 195 | `d4dc18ec` | deferred | readWorktreeRegistry (lib/persist/worktree-registry-persist.js | 3005 | readWorktreeRegistry 2.9 | 7.2 | objaw (brak dominującej ramki) | no frame >= 40% (top app 2.9%, GC 7.2%) |
| 196 | `390f93cf` | deferred | reconcileFeedbackTriage (lib/feedback-triage.js) | 5007 | reconcileFeedbackTriage 58.3 | 8.7 | osobna przyczyna (CPU w kodzie) | top app frame 58.3% |
| 197 | `abb1c90a` | deferred | reconcileFeedbackTriage (lib/feedback-triage.js) | 3020 | reconcileFeedbackTriage 69.7 | 5.1 | osobna przyczyna (CPU w kodzie) | top app frame 69.7% |
| 198 | `b9994d78` | idea | recordContextSend (lib/context/context-send-manifest.ts) | 81626 | writeJsonAtomic 9.2 | 8.1 | objaw (brak dominującej ramki) | no frame >= 40% (top app 9.2%, GC 8.1%) |
| 199 | `c00f3739` | idea | recordUsage (lib/usage/usage-ledger.ts) | 9622 | (anonymous) 30.6 | 5.9 | objaw (brak dominującej ramki) | no frame >= 40% (top app 30.6%, GC 5.9%) |
| 200 | `0969e7c2` | idea | repairTodoReviewSnapshotsOnBoot (lib/todo-review-sync-hooks.js) | 41342 | normalizeFolderPath 17.5 | 12.1 | objaw (brak dominującej ramki) | no frame >= 40% (top app 17.5%, GC 12.1%) |
| 201 | `6e4ad44c` | deferred | resolveCachedRows (lib/persist/delegation-sqlite.js) | 3023 | resolveCachedRows 46.6 | 7.4 | osobna przyczyna (CPU w kodzie) | top app frame 46.6% |
| 202 | `9a2a665c` | deferred | resolveCachedRows (lib/persist/delegation-sqlite.js) | 3003 | resolveCachedRows 3.9 | 7.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 3.9%, GC 7.6%) |
| 203 | `af007dcf` | deferred | resolveCachedRows (lib/persist/delegation-sqlite.js) | 3004 | resolveCachedRows 27 | 12.9 | objaw (brak dominującej ramki) | no frame >= 40% (top app 27%, GC 12.9%) |
| 204 | `915393f1` | deferred | resolveRef (lib/persist/todos-persist.js) | 3003 | readCachedChatRows 15.2 | 8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 15.2%, GC 8%) |
| 205 | `860ca205` | idea | resolveWorkspaceWatcherCycleAttributionForClose (lib/workspace-watcher-cycle-close.js) | 5754 | cloneJsonValue 33.7 | 14.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 33.7%, GC 14.6%) |
| 206 | `6aac7418` | deferred | rowExecutor (lib/model-pick-history.js) | 3003 | rowExecutor 28.7 | 19.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 28.7%, GC 19.6%) |
| 207 | `731a8f8a` | deferred | run (lib/job-queue/verify-runner.js) | 4755 | enqueue 42.9 | 5.4 | osobna przyczyna (CPU w kodzie) | top app frame 42.9% |
| 208 | `82d86d55` | idea | runEphemeralUsageRead (lib/claude/claude-plan-limits.ts) | 18778 | cloneWatcherJson 1.5 | 35.1 | objaw GC/heapu | GC 35.1% of the stalled window |
| 209 | `02c36251` | idea | runSynchronousLockCallback (lib/persist/workspace-watchers-persist.js) | 28538 | updateTodoUnlocked 30.1 | 7.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 30.1%, GC 7.6%) |
| 210 | `d8ecac8e` | deferred | runWorkspaceWatcherAutopilot (lib/workspace-watcher-cycle.js) | 3754 | cloneWatcherJson 70 | 3.6 | osobna przyczyna (CPU w kodzie) | top app frame 70% |
| 211 | `30cc654d` | idea | runWorktreeJanitorPass (lib/worktree-janitor.js) | 11014 | cloneWatcherJson 2.5 | 12.1 | objaw (brak dominującej ramki) | no frame >= 40% (top app 2.5%, GC 12.1%) |
| 212 | `72d3d12c` | deferred | safeLoadDelegationRatings (lib/model-pick-history.js) | 5257 | readDelegationRatings 31 | 15.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 31%, GC 15.8%) |
| 213 | `ea94ca66` | deferred | safeLoadDelegations (lib/model-pick-history.js) | 4506 | (anonymous) 33.1 | 10.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 33.1%, GC 10.8%) |
| 214 | `1fc25be4` | deferred | sanitizeWorktreeRegistryDoc (lib/persist/worktree-registry-per | 3005 | sanitizeWorktreeRegistryDoc 2.3 | 0 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame readFileSync 97.6% |
| 215 | `d0f4ef0a` | deferred | sanitizeWorktreeRegistryDoc (lib/persist/worktree-registry-per | 14527 | normalizeWorktreeRecord 39.2 | 2.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 39.2%, GC 2.3%) |
| 216 | `f2867f79` | deferred | sanitizeWorktreeRegistryDoc (lib/persist/worktree-registry-per | 3245 | sanitizeWorktreeRegistryDoc 75.4 | 2.9 | osobna przyczyna (CPU w kodzie) | top app frame 75.4% |
| 217 | `89378ba3` | idea | saveChats (lib/persist/chats-legacy-store.js) | 15699 | writeJsonAtomic 73.4 | 0 | osobna przyczyna (CPU w kodzie) | top app frame 73.4% |
| 218 | `f980e6fd` | idea | saveTodosDataUnlocked (lib/persist/todos-persist.js) | 5007 | separateFeedbackReports 28.5 | 13.1 | objaw (brak dominującej ramki) | no frame >= 40% (top app 28.5%, GC 13.1%) |
| 219 | `0f20c254` | idea | seen (lib/persist/chats-runtime.js) | 11014 | isOperatorRunRow 29.6 | 12.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 29.6%, GC 12.6%) |
| 220 | `6e1b985c` | idea | selectMailbox (lib/persist/delegation-mailbox-persist.js) | 5006 | updateTodoUnlocked 37.4 | 2.8 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame all 44.4% |
| 221 | `1200a59f` | deferred | serializeChatsFile (lib/persist/chats-persist.js) | 3005 | serializeChatsFile 20.9 | 8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 20.9%, GC 8%) |
| 222 | `512e76fb` | deferred | serializedRow (lib/persist/chats-persist.js) | 3003 | serializedRow 40.2 | 10.8 | osobna przyczyna (CPU w kodzie) | top app frame 40.2% |
| 223 | `755fd3ba` | deferred | serializedRow (lib/persist/chats-persist.js) | 3013 | serializedRow 1.8 | 13.7 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame spawn 53.1% |
| 224 | `5a180b7d` | idea | snapshotWorkspaceWatcher (lib/workspace-watcher.js) | 10767 | snapshotWorkspaceWatcher 22.1 | 14.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 22.1%, GC 14.6%) |
| 225 | `f2003bc9` | idea | stampCycleOrchestratorOnTodoTree (lib/workspace-watcher-cycle.js) | 4505 | (anonymous) 28.1 | 11 | objaw (brak dominującej ramki) | no frame >= 40% (top app 28.1%, GC 11%) |
| 226 | `305c6e13` | idea | startWorkspaceWatcherCycle (lib/workspace-watcher-cycle.js) | 4757 | serializeWorkspaceWatcherValue 25.2 | 9.2 | objaw (brak dominującej ramki) | no frame >= 40% (top app 25.2%, GC 9.2%) |
| 227 | `6e0506aa` | deferred | stripFindingsBlock (lib/review-findings-parse.js) | 3013 | stripFindingsBlock 28.1 | 9.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 28.1%, GC 9.8%) |
| 228 | `ea37b719` | deferred | stripTitleJsonTrailer (lib/todo-changelog-text.js) | 3005 | stripTitleJsonTrailer 3.9 | 16.2 | objaw (brak dominującej ramki) | no frame >= 40% (top app 3.9%, GC 16.2%) |
| 229 | `4e2c9ae7` | idea | summarizeChatRunStates (lib/agent-run-state.js) | 5857 | listDelegationsForChatIds 41.7 | 6.5 | osobna przyczyna (CPU w kodzie) | top app frame 41.7% |
| 230 | `4a238980` | deferred | summarizeDelegationOutcomes (lib/model-pick-history.js) | 3004 | summarizeDelegationOutcomes 22.8 | 13.5 | objaw (brak dominującej ramki) | no frame >= 40% (top app 22.8%, GC 13.5%) |
| 231 | `592bf88a` | deferred | sweepClosedWorkspaceWatcherCycles (lib/workspace-watcher-archive-sweep.js) | 3005 | asString 63 | 14.2 | osobna przyczyna (CPU w kodzie) | top app frame 63% |
| 232 | `c259f7a7` | deferred | sweepHarnessUpdateChecks (lib/harness-updates.js) | 61884 | withWorkspaceSections 28.7 | 34.4 | objaw GC/heapu | GC 34.4% of the stalled window |
| 233 | `acb5ae76` | deferred | text (lib/workspace-watcher-recovery.js) | 3028 | text 81.5 | 4.4 | osobna przyczyna (CPU w kodzie) | top app frame 81.5% |
| 234 | `3499ec29` | idea | tick (lib/recovery/recovery-scheduler.ts) | 15182 | withLock 14 | – | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame all 85.8% |
| 235 | `7ffbef8b` | idea | tickWorkspaceWatcher (lib/workspace-watcher.js) | 47540 | cloneWatcherJson 66.4 | – | osobna przyczyna (CPU w kodzie) | top app frame 66.4% |
| 236 | `bc9400e9` | idea | updateTodo (lib/mcp/mcp-inprocess-client.js) | 7010 | cloneWatcherJson 2.9 | 16.7 | objaw (brak dominującej ramki) | no frame >= 40% (top app 2.9%, GC 16.7%) |
| 237 | `b60c002d` | idea | updateTodoUnlocked (lib/persist/todos-persist.js) | 5506 | blockedSignature 32.2 | 11.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 32.2%, GC 11.8%) |
| 238 | `a470c779` | idea | warn (lib/http-timing-log.js) | 8262 | append 78.4 | – | osobna przyczyna (CPU w kodzie) | top app frame 78.4% |
| 239 | `13e6b4b2` | deferred | withRecordDefaults (lib/persist/delegations-persist.js) | 3006 | withRecordDefaults 6.2 | 8.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 6.2%, GC 8.8%) |
| 240 | `25f6005c` | deferred | withRecordDefaults (lib/persist/delegations-persist.js) | 3005 | withRecordDefaults 3.4 | 13.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 3.4%, GC 13.6%) |
| 241 | `354a5a7c` | deferred | withRecordDefaults (lib/persist/delegations-persist.js) | 3004 | withRecordDefaults 5.1 | 9.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 5.1%, GC 9.4%) |
| 242 | `3a6175d1` | deferred | withRecordDefaults (lib/persist/delegations-persist.js) | 3003 | withRecordDefaults 5.2 | 7.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 5.2%, GC 7.4%) |
| 243 | `4bf58540` | deferred | withRecordDefaults (lib/persist/delegations-persist.js) | 3003 | withRecordDefaults 4.6 | 12.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 4.6%, GC 12.3%) |
| 244 | `61d82879` | deferred | withRecordDefaults (lib/persist/delegations-persist.js) | 3006 | withRecordDefaults 4 | 3.3 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame res.get 50.5% |
| 245 | `64ff3611` | deferred | withRecordDefaults (lib/persist/delegations-persist.js) | 3079 | withRecordDefaults 59.3 | 2.8 | osobna przyczyna (CPU w kodzie) | top app frame 59.3% |
| 246 | `8e982b77` | deferred | withRecordDefaults (lib/persist/delegations-persist.js) | 3004 | withRecordDefaults 3.5 | 10.7 | objaw (brak dominującej ramki) | no frame >= 40% (top app 3.5%, GC 10.7%) |
| 247 | `d2dcc017` | deferred | withRecordDefaults (lib/persist/delegations-persist.js) | 3002 | withRecordDefaults 2.2 | 8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 2.2%, GC 8%) |
| 248 | `dd6c6c16` | deferred | withRecordDefaults (lib/persist/delegations-persist.js) | 3005 | withRecordDefaults 4.3 | 18.2 | objaw (brak dominującej ramki) | no frame >= 40% (top app 4.3%, GC 18.2%) |
| 249 | `df200fe3` | deferred | withRecordDefaults (lib/persist/delegations-persist.js) | 3004 | withRecordDefaults 6.8 | 8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 6.8%, GC 8%) |
| 250 | `e2c59684` | deferred | withRecordDefaults (lib/persist/delegations-persist.js) | 3003 | withRecordDefaults 4.5 | 12.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 4.5%, GC 12.6%) |
| 251 | `ea3bd72e` | idea | withRecordDefaults (lib/persist/delegations-persist.js) | 8518 | resolveRecordTreeFields 18.8 | 33.2 | objaw GC/heapu | GC 33.2% of the stalled window |
| 252 | `ff97ffc5` | deferred | withRecordDefaults (lib/persist/delegations-persist.js) | 3004 | withRecordDefaults 3 | 11.9 | objaw (brak dominującej ramki) | no frame >= 40% (top app 3%, GC 11.9%) |
| 253 | `0b0c18b2` | idea | withWorkspaceSections (lib/persist/settings.js) | 4506 | readMeta 26 | 14.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 26%, GC 14.4%) |
| 254 | `85a7b23b` | deferred | withWorkspaceWatchersFileLock (lib/persist/workspace-watchers- | 3003 | withWorkspaceWatchersFileLock 26.6 | 16 | objaw (brak dominującej ramki) | no frame >= 40% (top app 26.6%, GC 16%) |
| 255 | `bb97e929` | deferred | withWorkspaceWatchersFileLock (lib/persist/workspace-watchers- | 3003 | withWorkspaceWatchersFileLock 34.8 | 6.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 34.8%, GC 6.8%) |
| 256 | `152ad41b` | deferred | withWorktreeRegistryLock (lib/persist/worktree-registry-persist.js) | 5007 | sleepWatcherLock 55.8 | 5.4 | osobna przyczyna (CPU w kodzie) | top app frame 55.8% |
| 257 | `b55e461a` | deferred | workspaceScoutFindingDedupeKey (lib/persist/workspace-watchers | 3026 | workspaceScoutFindingDedupeKey 39.9 | 1.8 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame all 49% |
| 258 | `591fb05a` | deferred | workspaceWatchersDocumentCasToken (lib/persist/workspace-watch | 3010 | workspaceWatchersDocumentCasToken 60.5 | 2.8 | osobna przyczyna (CPU w kodzie) | top app frame 60.5% |
| 259 | `d347b082` | idea | writeDocumentWithExternalMaterial (lib/persist/todos-persist.js) | 13018 | guardJsonShrink 16.8 | 13.7 | objaw (brak dominującej ramki) | no frame >= 40% (top app 16.8%, GC 13.7%) |
| 260 | `022a148b` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3004 | writeJsonAtomic 38.6 | 17.5 | objaw (brak dominującej ramki) | no frame >= 40% (top app 38.6%, GC 17.5%) |
| 261 | `0638dbe2` | idea | writeJsonAtomic (lib/persist/atomic-write.js) | 5011 | guardJsonShrink 29.3 | 13.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 29.3%, GC 13.6%) |
| 262 | `0c408f0f` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3003 | writeJsonAtomic 61.8 | 4 | osobna przyczyna (CPU w kodzie) | top app frame 61.8% |
| 263 | `106a6def` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3004 | writeJsonAtomic 36.1 | 10.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 36.1%, GC 10.8%) |
| 264 | `198c7f06` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3003 | writeJsonAtomic 8 | 10.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 8%, GC 10.4%) |
| 265 | `23ea9962` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3003 | writeJsonAtomic 35.9 | 11 | objaw (brak dominującej ramki) | no frame >= 40% (top app 35.9%, GC 11%) |
| 266 | `2edcb2d2` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3004 | writeJsonAtomic 39 | 11.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 39%, GC 11.8%) |
| 267 | `2fdee863` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3004 | writeJsonAtomic 17.8 | 9.5 | objaw (brak dominującej ramki) | no frame >= 40% (top app 17.8%, GC 9.5%) |
| 268 | `3559f8ed` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3003 | writeJsonAtomic 16.1 | 12.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 16.1%, GC 12.4%) |
| 269 | `3a958169` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3003 | writeJsonAtomic 19.6 | 7.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 19.6%, GC 7.8%) |
| 270 | `3b4ae5e2` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3005 | writeJsonAtomic 39.2 | 13.1 | objaw (brak dominującej ramki) | no frame >= 40% (top app 39.2%, GC 13.1%) |
| 271 | `5880eb71` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3007 | writeJsonAtomic 13.8 | 16.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 13.8%, GC 16.4%) |
| 272 | `5aa77020` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3002 | writeJsonAtomic 11.1 | 11.2 | objaw (brak dominującej ramki) | no frame >= 40% (top app 11.1%, GC 11.2%) |
| 273 | `67245249` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3006 | writeJsonAtomic 13.9 | 7.5 | objaw (brak dominującej ramki) | no frame >= 40% (top app 13.9%, GC 7.5%) |
| 274 | `6b518313` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3005 | writeJsonAtomic 6.3 | 10.2 | objaw (brak dominującej ramki) | no frame >= 40% (top app 6.3%, GC 10.2%) |
| 275 | `7bec9d92` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3005 | writeJsonAtomic 1.3 | 0.2 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame getReport 97.1% |
| 276 | `83e0876d` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3003 | writeJsonAtomic 37.4 | 8.7 | objaw (brak dominującej ramki) | no frame >= 40% (top app 37.4%, GC 8.7%) |
| 277 | `93333c33` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3004 | writeJsonAtomic 8.4 | 9.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 8.4%, GC 9.6%) |
| 278 | `93dd5f63` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3021 | writeJsonAtomic 46.4 | 5.8 | osobna przyczyna (CPU w kodzie) | top app frame 46.4% |
| 279 | `94c55dc3` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3005 | writeJsonAtomic 33 | 10.2 | objaw (brak dominującej ramki) | no frame >= 40% (top app 33%, GC 10.2%) |
| 280 | `9ba2ae31` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3005 | writeJsonAtomic 6.2 | 12.7 | objaw (brak dominującej ramki) | no frame >= 40% (top app 6.2%, GC 12.7%) |
| 281 | `9cb63b96` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3005 | writeJsonAtomic 5.6 | 2.5 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame getReport 81.3% |
| 282 | `a48bb1b6` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3004 | writeJsonAtomic 38.9 | 7.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 38.9%, GC 7.6%) |
| 283 | `a92a8751` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3004 | writeJsonAtomic 33.7 | 18.8 | objaw (brak dominującej ramki) | no frame >= 40% (top app 33.7%, GC 18.8%) |
| 284 | `ac43a074` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3005 | writeJsonAtomic 10.6 | 8.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 10.6%, GC 8.3%) |
| 285 | `b0412e19` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3005 | writeJsonAtomic 7.3 | 9.2 | objaw (brak dominującej ramki) | no frame >= 40% (top app 7.3%, GC 9.2%) |
| 286 | `b08ec393` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3004 | writeJsonAtomic 23.6 | 11.1 | objaw (brak dominującej ramki) | no frame >= 40% (top app 23.6%, GC 11.1%) |
| 287 | `b2cbc93b` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3003 | writeJsonAtomic 35.8 | 14.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 35.8%, GC 14.3%) |
| 288 | `bb558a2c` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3004 | writeJsonAtomic 5.2 | 9.7 | objaw (brak dominującej ramki) | no frame >= 40% (top app 5.2%, GC 9.7%) |
| 289 | `bf6b2267` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3004 | writeJsonAtomic 39.2 | 2.9 | objaw (brak dominującej ramki) | no frame >= 40% (top app 39.2%, GC 2.9%) |
| 290 | `c67ca970` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3004 | writeJsonAtomic 0.3 | 0.3 | osobna przyczyna (natywne I/O / serializacja) | native/dependency frame getReport 97.6% |
| 291 | `c829d229` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3004 | writeJsonAtomic 31.1 | 10.5 | objaw (brak dominującej ramki) | no frame >= 40% (top app 31.1%, GC 10.5%) |
| 292 | `cc4731ed` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3007 | writeJsonAtomic 7.8 | 13.4 | objaw (brak dominującej ramki) | no frame >= 40% (top app 7.8%, GC 13.4%) |
| 293 | `cc80c8c0` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3004 | writeJsonAtomic 10 | 10.5 | objaw (brak dominującej ramki) | no frame >= 40% (top app 10%, GC 10.5%) |
| 294 | `d2126a58` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3006 | writeJsonAtomic 6.5 | 11.6 | objaw (brak dominującej ramki) | no frame >= 40% (top app 6.5%, GC 11.6%) |
| 295 | `d455578f` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3004 | writeJsonAtomic 22.6 | 11.2 | objaw (brak dominującej ramki) | no frame >= 40% (top app 22.6%, GC 11.2%) |
| 296 | `d9c68284` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3004 | writeJsonAtomic 15.4 | 9.3 | objaw (brak dominującej ramki) | no frame >= 40% (top app 15.4%, GC 9.3%) |
| 297 | `dc2a62c6` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3009 | writeJsonAtomic 43.1 | 9.3 | osobna przyczyna (CPU w kodzie) | top app frame 43.1% |
| 298 | `df923335` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3005 | writeJsonAtomic 42.8 | 9.3 | osobna przyczyna (CPU w kodzie) | top app frame 42.8% |
| 299 | `eba90170` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3003 | writeJsonAtomic 40.4 | 11.2 | osobna przyczyna (CPU w kodzie) | top app frame 40.4% |
| 300 | `f79f944e` | deferred | writeJsonAtomic (lib/persist/atomic-write.js) | 3003 | writeJsonAtomic 8 | 12.5 | objaw (brak dominującej ramki) | no frame >= 40% (top app 8%, GC 12.5%) |
| 301 | `10f10882` | idea | writeLeafMaterialCheckpointUnshared (lib/todo-leaf-material.js) | 4253 | captureProjectLeafManifestWithMeta 43 | 11 | osobna przyczyna (CPU w kodzie) | top app frame 43% |
| 302 | `39839b89` | deferred | writeTextAtomic (lib/persist/atomic-write.js) | 3012 | writeTextAtomic 31.8 | 16 | objaw (brak dominującej ramki) | no frame >= 40% (top app 31.8%, GC 16%) |
| 303 | `19f64c48` | deferred | zbiorcza analiza 22 automatycznych todo po restarcie 2026-10-2 | – | – | – | brak danych | body has no profile |

Razem 303 wierszy — objaw (brak dominującej ramki): 186, osobna przyczyna (CPU w kodzie): 83, osobna przyczyna (natywne I/O / serializacja): 28, objaw GC/heapu: 4, brak danych: 2.

## Kandydaci na kolejne liście

Oczekiwany zysk liczony jest od żywego heapu z profilu po 10 min (1275 MB). Za każdym razem to
zachowawcza część zmierzonego miejsca.

| # | Tytuł liścia | Pliki | Zmierzone [MB] | Oczekiwany zysk żywego heapu [MB] |
|---:|---|---|---:|---:|
| 1 | Leniwa hydratacja `leafMaterial`: trzymać `$ref` w dokumencie, wczytywać manifest tylko dla liścia, którego dotyczy checkpoint lub verify; manifesty współdzielone per `baseCommit` | `lib/persist/todos-persist.js` (1278), `lib/todo-leaf-material.js`, `lib/todo-material-store.js` | 361 | 300 |
| 2 | Limit i odchudzenie `parsedRowCache` delegacji: LRU po liczbie lub bajtach, projekcja bez raportów i logów verify dla list | `lib/persist/delegation-sqlite.js` (520) | 215 | 150 |
| 3 | Jedna kopia dokumentu todo w cache: zamrożony dokument zamiast `copyTodoDoc` przy każdym odczycie i zapisie | `lib/persist/todos-persist.js` (186, 1184, 1533) | 287 | 120 |
| 4 | Rekordy delegacji bez głębokiego klonowania i powtórnych `withRecordDefaults` (zamrożone, współdzielone wiersze) | `lib/persist/delegations-persist.js` (360, 681, 773, 825) | 108 | 70 |
| 5 | Lista chatów i agent-states bez kopii całej mapy i bez serializacji całego `chats.json` przy odczycie; inkrementalne `summarizeChatRunStates` | `lib/persist/chats-legacy-store.js`, `lib/agent-run-state.js`, `lib/routes/chats-routes.js` | 122 | 60 |
| 6 | Indeks usage ledger na SQLite lub stronicowany zamiast pełnego indeksu w pamięci | `lib/persist/usage-persist.js` (1373) | 35 | 25 |
| 7 | Boot bez blokowania pętli: przyrostowe wczytywanie i dekodowanie (boot 498 s, p99 37,7 s w pierwszej minucie) | ścieżka bootu, `lib/delegation-runtime-boot.js` | 95 (bez ramki) | 40 |
| | **Razem** | | | **≈ 765** |

**Bilans.** Żywy heap spadłby z około 1275 do około 510 MB. Heap used na produkcji to żywy heap plus
nieposprzątany churn. W tym pomiarze szczyt wynosił 1,9× żywego heapu (2473 / 1275 MB). Przy tej
samej proporcji szczyt po zmianach wyniósłby około 0,97 GB, a więc **poniżej 1,5 GB**. Liście 1–3
dają razem około 570 MB żywego heapu i same powinny sprowadzić szczyt do około 1,35 GB.

Liście 5 i 7 nie zmniejszają heapu znacząco, ale usuwają **churn i p99 pętli**: agent-states i lista
chatów to około 38% czasu CPU pod obciążeniem. Bez nich p99 pozostanie w okolicy sekundy nawet przy
małym heapie.

### Czego brakuje do potwierdzenia (z liczbami)

- **Produkcyjne 3 GB po około 10 h nie zostały odtworzone 1:1.** Kopia działała 21 min. Doszła do
  2,47 GB szczytu przy 1,0–1,3 GB żywego heapu, ale bez agentów, Watcherów i zapisów. Leniwe store'y
  agentowe (`context-send-manifests.json` 68 MB, `model-pick-decisions.json` 23 MB) w tym profilu
  nie są wczytywane, więc ich udział w produkcyjnym heapie jest **niezmierzony**. Szacunek górny to
  2–4× rozmiar pliku po parsowaniu, czyli około 180–360 MB.
- Proporcja szczyt/żywy (1,9×) to obserwacja z jednego przebiegu. Po wdrożeniu liści 1–3 trzeba
  powtórzyć pomiar tą samą komendą i porównać `heapUsedMbMax`, `gcBusyMean` i `loopP99Median` w
  `summary.json`.
- Pełny `.heapsnapshot` (ścieżki retainerów od korzeni GC) nie był robiony. Przy 2,5 GB heapu zapis
  wymaga około 2× tyle RAM, a host miał 10–13 GB wolnej pamięci przy działającym serwerze
  produkcyjnym. Retainery powyżej opierają się na miejscach alokacji żywych obiektów z sampling heap
  profilera. Opcja `--heap-snapshot` jest dostępna, gdy RAM na to pozwala.
- **Filtr sekretów poprawiono po pomiarze (review R1A1-F1/F2).** Lista sekretów z wykonanego
  przebiegu przepuszczała `fleet-instances.json`, `widget-installations.json`,
  `esp32-ota/state.json`, `apk-releases.json`, `settings-recovery/`, `settings-snapshots/` oraz
  część pozycji `PROTECTED_TOP` z `lib/backup/offline/managed-files.js` (np. `native-homes`,
  `agent-transcripts`, `cursor-share`, `ssl`, `tls`, `certs`). Te pliki mogły zostać skopiowane do
  prywatnej kopii tymczasowej (0700), która po przebiegu została usunięta. Na wynik nie wpływają
  istotnie: według kodu to małe rejestry JSON (instancje floty, wydania APK, instalacje widgetów,
  stan OTA) albo katalogi, których serwer przy starcie i pod profilem odczytów nie wczytuje.
  `settings-recovery/` i `settings-snapshots/` (do 500 kopii konfiguracji) są czytane tylko przy
  przywracaniu ustawień. Katalogi domowe i transkrypty natywnych agentów są wczytywane leniwie. Szacunek
  wynika z kodu; plików w `data/` nie czytano. Teraz `SECRET_TOP_LEVEL` w `scripts/perf/heap/lib.mjs` obejmuje te pozycje, a test
  sprawdza, że każda pozycja `PROTECTED_TOP` i `CREDENTIAL_PATHS` daje `secret`.
- **Artefakt `todo-material/` (F2).** Wzorzec `/^ca$/` (katalog CA) był dopasowywany do każdego
  segmentu ścieżki, więc wycinał shard `todo-material/ca/` (nazwy shardów to dwa pierwsze znaki
  hex hasha). Ogólne słowa (`secret`, `token`, `cookie`…) dopasowywano jako podciągi. Teraz `ca` i
  inne nazwy katalogów z poświadczeniami są sprawdzane tylko na najwyższym poziomie, a ogólne słowa
  tylko jako całe słowa. Błędy 500 na `/api/todos` (192) i ponawiany `syncTodoReviewTarget` (ok. 15%
  CPU) przy kolejnym pomiarze znikną; ich udział w tym raporcie należy traktować jako artefakt kopii.
