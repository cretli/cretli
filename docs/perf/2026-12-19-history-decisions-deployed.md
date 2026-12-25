# Odczyt historii i decyzji po wdrożeniu — pomiar pod rzeczywistym obciążeniem (2026-12-19)

Punkt odniesienia: [`2026-12-14-history-decisions.md`](2026-12-14-history-decisions.md) (syntetyczny benchmark `quick --seed 1`: p95 `history-batch` 54,1 ms, `GET /api/decisions` 60,7 ms, cel < 200 ms). Zmiana jest w commicie `73be23220`.

**Liczb z obu dokumentów nie można porównywać wprost.** Tamten benchmark używał izolowanego serwera i stałego, syntetycznego obciążenia. Ten pomiar to mała próba z żywego serwera o zmiennym obciążeniu, mierzona po stronie przeglądarki na tym samym hoście (pełny czas żądania, bez opóźnień sieci LAN).

## Werdykt

| Cel | Wynik pod rzeczywistym obciążeniem | Ocena |
|---|---|---|
| `POST /api/chats/history-batch` p95 < 200 ms | p50 47 ms, **p95 3958 ms**, maks. 4370 ms (n=24; 8 próbek > 200 ms) | **niespełniony** |
| `GET /api/decisions` p95 < 200 ms | udane: 69, 71, 150, 3427 ms (n=4); dodatkowo 2 żądania zerwane po ok. 32–33 s i 2 niedokończone | **niespełniony** (próba za mała na wiarygodny percentyl, ale przekroczenia są jednoznaczne) |
| Czas do wyświetlenia widżetu czatu | 2,96 / 4,05 / 8,05 s (n=3, przybliżenie) | **bez oceny** — brak progu i pomiaru bazowego |

Zakładanych 30–50 próbek na trasę nie udało się zebrać (powody w sekcji „Czego nie zmierzono”).

## Potwierdzenie wdrożenia

- `73be23220` (15.12, 10:55) jest przodkiem `HEAD` głównego checkoutu (`3081771e1`, 19.12, 16:06).
- Proces serwera (PID 518925, port 3011, Node v22.23.4) wystartował 19.12 o **16:47:51** czasu lokalnego, czyli po tym commicie. Token instancji `8334ca19…` nie zmienił się w trakcie pomiaru, a `/api/health` zgłaszał `backendCodeStale: false`.
- Główny checkout ma niezacommitowane zmiany (112 wpisów w `git status`). Serwer działa więc na kodzie roboczym, nie na czystym commicie. Sprawdzone zmienione pliki w `lib/` mają daty modyfikacji sprzed startu procesu; dokładnej zawartości załadowanego kodu nie da się potwierdzić.
- Serwowana paczka to `public/dist/app` (przeglądarka pobrała `/dist/app/index.bundle.js`), zbudowana 19.12 ok. **13:05**, czyli po `73be23220`.
- Paczka jest **starsza niż część zmian w `app_front/`** (m.in. pliki statystyk Play, widżet zgód, `i18n`). Frontend nie odpowiada więc najnowszemu kodowi, choć zawiera zmianę wydajnościową.
- Wartości `CRETLI_FRONT_BUNDLE` nie odczytano (dostęp do `.env` jest zablokowany). Tryb `prod` wynika z opisu zadania i ze ścieżki serwowanych plików.
- 19.12 diagnostyka zapisała 11 startów serwera, więc liczniki tras w pamięci obejmują tylko czas od 16:47:51.

## Metoda i warunki

- Okno pomiaru: ok. **17:24–17:41** czasu lokalnego. Host: 28 wątków CPU.
- Czasy tras i widżetu: wbudowana przeglądarka Cretli (`browser_network`), widok mobilny 390×844, zwykłe ładowanie interfejsu i czatów. Percentyle metodą najbliższej rangi.
- Tło: dwie serie sekwencyjnych odczytów `GET /api/health` (50 i 30 próbek).
- Obciążenie zmieniało się w trakcie: load average (1 min) spadł z ok. 22 do ok. 4; procesy potomne serwera 39–69, w tym testowe 0–12 i Claude 0–20; 5 równoległych cykli Watchera na początku pomiaru.
- Pomiar sam dokładał obciążenie (przeładowania całego interfejsu).

### `/api/health` i pętla zdarzeń

| Seria | n | Czas odpowiedzi p50 / p95 / maks. | P99 opóźnienia pętli (okno 10 s) p50 / p95 / maks. |
|---|---:|---:|---:|
| 1 (ok. 17:25–17:30, load 13–18) | 50 | 1443 / 9942 / 17945 ms | 1516 / 2770 / 13480 ms |
| 2 (ok. 17:38–17:39, load 4–6) | 30 | 124 / 928 / 3125 ms | 346 / 475 / 475 ms |

Próg alarmu `eventLoopP99` to 200 ms, więc był przekroczony także w spokojniejszej serii (mediana).

### `history-batch` w podziale na okresy

| Okres | n | p50 | p95 | maks. |
|---|---:|---:|---:|---:|
| przed 17:35 | 15 | 65 ms | 4370 ms | 4370 ms |
| od 17:35 | 9 | 17 ms | 3958 ms | 3958 ms |

Typowe żądanie jest szybkie. O niespełnieniu celu decyduje ogon rozkładu (sekundy).

### Widżet czatu

Mierzono czas od żądania dokumentu do zakończenia `GET /api/chat-widgets`. To **przybliżenie od dołu**: nie obejmuje renderowania. Obecność elementu `cr-chat-widget` w DOM potwierdzono tylko raz i bez dokładnego czasu.

Przy pierwszym otwarciu (ok. 17:25, największe obciążenie) interfejs przez ponad 90 s pokazywał „Łączenie…” bez treści czatu. W jednym z kolejnych ładowań `index.bundle.js` zerwał się po ok. 33 s.

### Telemetria tras serwera

`/api/health` pokazuje tylko 5 najwolniejszych tras (p95 z ostatnich maks. 200 próbek od startu procesu). Widziane wartości: `GET /api/todos` 22,0–22,3 s, `GET /api/chats` 15,1–20,6 s, `GET /api/decisions/history` 13,6–15,8 s, `GET /api/decisions/metrics` 12,8 s, `POST /api/decisions/:id` 11,1 s. `history-batch` ani `GET /api/decisions` nie znalazły się w tej piątce, więc ich serwerowego p95 nie znamy.

## Najbardziej prawdopodobna przyczyna

**Długie blokady głównego wątku przez synchroniczne sprawdzanie dowodu integracji w Gicie.**

Dane z `data/server-diagnostics-2026-12-19.jsonl` (tylko odczyt), bieżąca instancja:

- **17 blokad pętli zdarzeń po 11,3–17,2 s** między 17:08 a 17:40, łącznie ok. 231 s (ok. 12% tego okresu);
- w próbkach **16 z 17** występuje `verifyTodoIntegrationProof`, a w 14 `todoRepositoryMatches` (`lib/todo-integration-proof.js`); w próbkach widać też czas w natywnym `spawn`.

W kodzie: `runGit` (`lib/worktree/git-worktree.ts`) używa `execFileSync`. Jedna z potwierdzonych ścieżek do niego prowadzi z synchronizacji kart decyzji (`lib/decisions/decision-adapters.js`): `syncDecisionCards` → `confirmBlocker` → `readOneClickConfirmBlocker` → `verifyConfirmRepoEntry` → `verifyTodoIntegrationProof`. Wynik jest pamiętany przez 60 s, co pasuje do powtarzających się blokad. Watcher również korzysta z tych funkcji; próbki nie pozwalają rozdzielić udziału obu wywołujących.

Syntetyczny benchmark najpewniej tej ścieżki nie obejmował: opis jego zbioru nie wymienia żywych worktree.

Czynniki dodatkowe (współwystępują, ich udziału nie zmierzono):

- wyczerpany swap: wolne miejsce spadło z ok. 13 GB (17:08) do 16 MB (17:24), później 0,4–1,3 GB;
- RSS serwera do ok. 9 GB, `jobQueue` pełna (28/28, 42 w kolejce, ok. 17:24);
- równoległe testy, emulator i procesy agentów na tym samym hoście.

**Proponowany następny krok** (poza zakresem tego zadania): przenieść sprawdzanie dowodu integracji w tych ścieżkach na `runGitAsync` lub do workera, zmierzyć liczbę wywołań na jedną synchronizację i powtórzyć pomiar.

## Czego nie zmierzono

- 30–50 próbek na trasę: API wymaga sesji, a żądania z niej wykonuje tylko sam interfejs (przeglądarka nie pozwala uruchomić własnej pętli żądań). `history-batch` i `decisions` zebrano więc tyle, ile wygenerował interfejs.
- Czas do faktycznego narysowania widżetu (tylko przybliżenie przez zakończenie żądania danych).
- Serwerowy p95 i podział na etapy (`readPhases`) dla obu tras.
- Wydajność na telefonie i przez LAN.
- Pomiar bez równoległych agentów i testów.
