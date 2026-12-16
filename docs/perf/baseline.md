# Baseline wydajności przed fazą B

Pomiary wykonano na jednym hoście, kolejno, wyłącznie na danych syntetycznych w prywatnych katalogach tymczasowych. Parametry i środowisko są zapisane w JSON. Kod bazowy to commit wskazany w raportach wraz z niezatwierdzonymi zmianami tego liścia; identyfikator commita sam nie identyfikuje całego materiału.

Oba przebiegi zakończyły się kodem **1**: przekraczają budżety wydajności i SLO. To punkt odniesienia przed poprawkami, a nie potwierdzenie osiągnięcia SLO. Do porównania zmian fazy B należy używać dwóch własnych przebiegów na tym samym hoście; obciążenie innych procesów hosta nie było izolowane.

Pełny profil: 540 s obciążenia, około 3 GiB historii, retencja i backup w tle. Szybki profil: 75 s obciążenia, około 200 MiB historii. Małe liczby próbek, zwłaszcza resolve kart, ograniczają interpretację p99. Przy przeciążeniu serie kart kończą się wraz z oknem obciążenia; raport podaje faktyczną liczbę prób i rozstrzygnięć. Sterownik ma jedną aktywną partię zapisów WS, a pominięte interwały zapisuje jako skippedPersistBatches.

Pełny przebieg używał finalnego profilu obciążenia i sterownika WS. Po wygenerowaniu jego zbioru bezpośredni zapis listy czatów zastąpiono saveChats: rekordy i układ danych pozostały takie same, zmieniła się ścieżka zapisu i formatowanie JSON. Końcowy quick używa już tego adaptera; testy generatora i adapterów potwierdzają zgodność. Pola sloViolations przeliczono z zapisanych pomiarów po doprecyzowaniu progu health p99 do 100 ms.

Pierwsza wznowiona próba full została przerwana SIGKILL (kod 137, przyczyna niepotwierdzona); raport poniżej pochodzi z kolejnej, ukończonej próby. Nieudana próba nie jest mieszana z wynikami.

## quick

Mode `quick`, seed 1, revision `0ffaf75f2acd`, 2026-12-04T23:35:36.940Z.
Dataset: 20000 chats, 60000 history events (233 MiB text), 10000 delegations, 20000 decision cards (50 open), 24000 todos in 12 workspaces.
Load: 75 s, 12 UI lanes, 24 WebSocket streams, 12 observe Watchers; 270 requests, 5/50 cards resolved, 0 agent starts.

| Route | Count | p50 ms | p95 ms | p99 ms | Errors | SLO p95 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `GET /api/health` | 18 | 156.1 | 4599.0 | 4599.0 | 0 | < 100 ms **over** |
| `GET /api/workspace-watcher` | 19 | 8280.7 | 11686.8 | 11686.8 | 0 | < 200 ms **over** |
| `GET /api/workspace-watcher/blocked` | 19 | 6874.0 | 12738.1 | 12738.1 | 0 | < 200 ms **over** |
| `POST /api/workspace-watcher/tick` | 81 | 11960.0 | 14683.7 | 16085.0 | 0 | < 200 ms **over** |
| `GET /api/decisions` | 23 | 21761.8 | 38169.8 | 38609.7 | 5 | < 200 ms **over** |
| `POST /api/decisions/:id` | 5 | 310.6 | 42650.6 | 42650.6 | 0 | < 200 ms **over** |
| `POST /api/chats/history-batch` | 12 | 2281.8 | 4421.3 | 4421.3 | 0 | < 200 ms **over** |
| `GET /api/native-subagents/discovery` | 13 | 2731.6 | 8114.4 | 8114.4 | 0 | < 200 ms **over** |
| `GET /api/chats/:parentId/native-subagents` | 14 | 26.6 | 704.1 | 704.1 | 0 | < 200 ms **over** |
| `GET /api/chats/agent-states` | 15 | 810.8 | 6103.1 | 6103.1 | 0 | < 200 ms **over** |
| `GET /api/todos` | 16 | 431.3 | 5610.8 | 5610.8 | 0 | < 200 ms **over** |
| `GET /api/chats` | 17 | 2479.2 | 10277.6 | 10277.6 | 0 | < 200 ms **over** |
| `GET /api/notifications` | 18 | 676.6 | 3377.0 | 3377.0 | 0 | < 200 ms **over** |

| Server measurement | Value |
| --- | --- |
| Boot | 6073 ms |
| Event-loop delay p99 (1 min window, max) | 3961.5 ms |
| ELU (1 min window, max) | 0.994 |
| Heap used (max) | 765 MiB |
| RSS (last) | 1572 MiB |
| Storage queue depth (max per priority) | stop 0, claim 0, intent 0, final 0, normal 27 |
| Stream messages persisted / failed | 24 / 0 |
| Watcher tick decisions | observe_ready 72, snapshot_error 9 |
| Loop blocks (distinct, as recorded by the server) | 152 |
| Loop blocks: `POST /tick` | 81 blocks, total 72071.1 ms, max 3936.6 ms |
| Loop blocks: `Watcher tick` | 30 blocks, total 17836.9 ms, max 3110.3 ms |
| Loop blocks: `GET /blocked` | 15 blocks, total 11092.6 ms, max 2338.7 ms |
| Loop blocks: `GET /:panel,/:panel/:settingsTab` | 14 blocks, total 8263.5 ms, max 3128.1 ms |
| Loop blocks: `GET /api/chats/agent-states` | 3 blocks, total 1818.1 ms, max 980.9 ms |
| Loop blocks: `GET /api/chats` | 5 blocks, total 1697.9 ms, max 507.8 ms |
| Loop blocks: `unknown` | 3 blocks, total 889 ms, max 391.2 ms |
| Loop blocks: `GET /api/todos` | 1 blocks, total 241.7 ms, max 241.7 ms |

Budżety: idle_loop_p99_ms, idle_elu, load_latency_p99_ms, load_loop_p99_ms, load_error_rate. Błędy żądań: 5/270. Błędy sterownika obciążenia: 0.

## full

Mode `full`, seed 1, revision `0ffaf75f2acd`, 2026-12-04T23:32:15.329Z.
Dataset: 20000 chats, 780000 history events (3027 MiB text), 10000 delegations, 20000 decision cards (50 open), 24000 todos in 12 workspaces.
Load: 540 s, 16 UI lanes, 48 WebSocket streams, 12 observe Watchers; 2602 requests, 11/50 cards resolved, 0 agent starts.

| Route | Count | p50 ms | p95 ms | p99 ms | Errors | SLO p95 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `GET /api/health` | 165 | 675.8 | 5809.3 | 6984.1 | 1 | < 100 ms **over** |
| `GET /api/workspace-watcher` | 167 | 6743.2 | 9472.6 | 10458.2 | 2 | < 200 ms **over** |
| `GET /api/workspace-watcher/blocked` | 169 | 6904.5 | 10901.2 | 11599.5 | 0 | < 200 ms **over** |
| `POST /api/workspace-watcher/tick` | 728 | 8647.9 | 12049.1 | 13554.8 | 0 | < 200 ms **over** |
| `GET /api/decisions` | 186 | 21444.0 | 30571.1 | 37239.3 | 39 | < 200 ms **over** |
| `POST /api/decisions/:id` | 15 | 16975.1 | 33674.8 | 33674.8 | 4 | < 200 ms **over** |
| `POST /api/chats/history-batch` | 170 | 3322.1 | 7442.8 | 8938.1 | 25 | < 200 ms **over** |
| `GET /api/native-subagents/discovery` | 171 | 477.5 | 6986.6 | 16617.5 | 14 | < 200 ms **over** |
| `GET /api/chats/:parentId/native-subagents` | 172 | 412.4 | 6541.1 | 6981.9 | 10 | < 200 ms **over** |
| `GET /api/chats/agent-states` | 173 | 1431.4 | 6212.3 | 8045.6 | 2 | < 200 ms **over** |
| `GET /api/todos` | 161 | 1016.0 | 5884.1 | 6353.7 | 0 | < 200 ms **over** |
| `GET /api/chats` | 162 | 2124.5 | 8349.0 | 9242.2 | 4 | < 200 ms **over** |
| `GET /api/notifications` | 163 | 90.7 | 3675.7 | 6541.1 | 0 | < 200 ms **over** |

| Server measurement | Value |
| --- | --- |
| Boot | 5033 ms |
| Event-loop delay p99 (1 min window, max) | 5989.5 ms |
| ELU (1 min window, max) | 0.992 |
| Heap used (max) | 1364 MiB |
| RSS (last) | 2227 MiB |
| Storage queue depth (max per priority) | stop 0, claim 0, intent 0, final 0, normal 61 |
| Stream messages persisted / failed | 90 / 6 (`history_committed_readback_failed`) |
| Watcher tick decisions | observe_ready 683, snapshot_error 45 |
| Loop blocks (distinct, as recorded by the server) | 1109 |
| Loop blocks: `POST /tick` | 742 blocks, total 538791.4 ms, max 5900.7 ms |
| Loop blocks: `Watcher tick` | 122 blocks, total 77432.3 ms, max 6606.4 ms |
| Loop blocks: `GET /blocked` | 101 blocks, total 43809.3 ms, max 3580.8 ms |
| Loop blocks: `GET /:panel,/:panel/:settingsTab` | 84 blocks, total 35841.9 ms, max 4056.4 ms |
| Loop blocks: `GET /api/chats` | 33 blocks, total 17194.2 ms, max 1424.2 ms |
| Loop blocks: `GET /api/chats/agent-states` | 16 blocks, total 6664.4 ms, max 783.5 ms |
| Loop blocks: `GET /api/todos` | 7 blocks, total 3472.7 ms, max 1179.6 ms |
| Loop blocks: `unknown` | 3 blocks, total 1493.8 ms, max 590.8 ms |
| Background retention | ok, 104 ms |
| Background backup | ok, 34934 ms |

Budżety: idle_loop_p99_ms, idle_elu, load_latency_p99_ms, load_loop_p99_ms, load_error_rate. Błędy żądań: 101/2602. Błędy sterownika obciążenia: 0.
