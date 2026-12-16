# Rozmiar store i odroczona kontrola — grudzień 2026

Analiza z 6 grudnia 2026 dotyczy zamkniętych kopii backupów, nie aktywnej bazy.
Najnowsza kopia zajmuje **13 394 276 352 B (12,474 GiB)**. Historia zdarzeń,
deduplikacja i receipts z ich indeksem zajmują łącznie **97,49%** pliku
(98,84% po doliczeniu indeksu zdarzeń). Nie ma wolnych stron na freelist.
Nie należy oczekiwać, że samo kompaktowanie usunie większość zajętego miejsca.

## Źródła i wiarygodność

Kopie odziedziczono po poprzednim przebiegu delegacji; zapis pochodzenia znajduje
się w jej historii (`811c2dcd-d449-4614-8460-4186bab43b06`, zdarzenie 55, args).
Źródłami były katalogi pod `data/backups/auto/`:

| Katalog źródłowy / storage/cretli-store.sqlite | Kopia robocza | Ocena |
| --- | --- | --- |
| `2026-12-05T19-43-29-757Z` | `2026-12-05.sqlite` | Zakończony backup zawierający SQLite; najnowszy taki wskazany w poprzednim przebiegu |
| `.2026-11-27T02-30-16-665Z.tmp` | `2026-11-27-incomplete.sqlite` | Niska pewność: niedokończony backup, nie punkt odtworzenia |
| `.2026-11-26T00-46-50-592Z.tmp` | `2026-11-26-incomplete.sqlite` | Niska pewność: niedokończony backup, nie punkt odtworzenia |

Nowsze katalogi backupów wskazane w poprzednim przebiegu nie zawierały SQLite.
Nie pobierano ponownie plików z produkcji. Wszystkie odczyty tego przebiegu
wykonano na kopiach w `/tmp/cretli-store-perf-d5541e71/` (katalog 0700, bazy 0400).
Najnowsza kopia ma pusty WAL; analizator używa połączenia read-only/immutable.
Dla `.tmp` nie potwierdzono kompletności źródłowego zestawu WAL ani spójności
całego backupu. Powodzenie SELECT/dbstat nie zmienia tej oceny. Nie wyliczano
sum SHA-256 źródeł. Przed operacją odtworzenia należy pozyskać zweryfikowany backup.

`analyze-size.mjs` wykonuje `dbstat` i `count(*)`, bez odczytu treści rekordów do
raportu. Rozmiary obejmują całe przydzielone strony obiektów; w tabelach
WITHOUT ROWID główny B-tree jest już częścią tabeli. Liczby wierszy podano dla
tabel; dla indeksów jest „—”, bez założenia, że indeks obejmuje każdy wiersz.
Poprzedni format artefaktu powtarzał dla indeksów liczbę wierszy tabeli; te pola
zostały pominięte w raporcie. Różnicę względem rozmiaru pliku stanowią m.in.
schemat SQLite i freelist. Surowy `sizes.jsonl` ma teraz trzy kompletne obiekty
JSON, po jednym na kopię; zgadzają się rozmiary pliku i page_count × page_size.

## Stan plików

| Kopia | Bajty | GiB | Strony 4096 B | Freelist | auto_vacuum |
| --- | ---: | ---: | ---: | ---: | ---: |
| `2026-11-26-incomplete.sqlite` | 9 721 704 448 | 9.0540 | 2 373 463 | 137 | 0 |
| `2026-11-27-incomplete.sqlite` | 10 311 598 080 | 9.6034 | 2 517 480 | 5 | 0 |
| `2026-12-05.sqlite` | 13 394 276 352 | 12.4744 | 3 270 087 | 0 | 0 |

W najnowszej kopii `dbstat.unused` wynosi 3 118 574 513 B (2,904 GiB), z czego
2 256 239 455 B przypada na `chat_history_events`. To wolne miejsce *wewnątrz*
przydzielonych stron, nie wolne strony freelist. Jest to wskaźnik potencjału
zagęszczenia, a nie zmierzony zysk z VACUUM. Nie uruchamiano kompaktowania.

## Przyrost — szacunek o niskiej pewności

Czas obliczono z nazw katalogów backupów, nie z dat plików kopii roboczych.
Niedokończone kopie i zmiana schematu (61 obiektów wcześniej, 94 obecnie)
ograniczają porównywalność. Wielkości poniżej nie są prognozą gwarantowaną.

| Okres UTC | Przyrost bajtów | Dni | MiB/dzień | GB/dzień (dziesiętne) |
| --- | ---: | ---: | ---: | ---: |
| 2026-11-26T00:46:50.592 → 2026-11-27T02:30:16.665 | 589 893 632 | 1.072 | 524.9 | 0.550 |
| 2026-11-27T02:30:16.665 → 2026-12-05T19:43:29.757 | 3 082 678 272 | 8.718 | 337.2 | 0.354 |
| 2026-11-26T00:46:50.592 → 2026-12-05T19:43:29.757 | 3 672 571 904 | 9.789 | 357.8 | 0.375 |

Dłuższe okna sugerują około 0,35–0,38 GB/dzień (około 10,6–11,3 GB na 30 dni
przy niezmienionym trendzie). Do potwierdzenia potrzeba kilku zakończonych
backupów ze stabilnym schematem. Najważniejsze zmiany od 27 XI do 5 XII:

| Obiekt | Wiersze 27 XI | Wiersze 5 XII | Przyrost wierszy | Przyrost bajtów |
| --- | ---: | ---: | ---: | ---: |
| `chat_history_events` | 1 864 990 | 2 234 005 | 369 015 | 1 592 393 728 |
| `chat_history_dedupe` | 4 764 336 | 5 737 352 | 973 016 | 391 995 392 |
| `command_receipts` | 2 114 476 | 4 455 337 | 2 340 861 | 814 600 192 |
| `command_receipts_created_at` | — | — | — | 228 753 408 |
| `chat_history_events_chat_seq` | — | — | — | 29 425 664 |
| `chat_history_meta` | 12 775 | 14 813 | 2 038 | 23 031 808 |

## Przyczyna wzrostu

- `chat_history_events`: 2 234 005 zdarzeń i 8 278 261 760 B. Payloady historii
  dominują nad indeksami. `trimEvents()` w `lib/storage/chat-history-store.js`
  ogranicza historię pojedynczego czatu (domyślnie 2000 rekordów), ale liczba
  czatów i ich łączna historia nie mają tu limitu globalnego ani wieku.
- `chat_history_dedupe`: 5 737 352 wpisy i 2 299 035 648 B. `appendInput()`
  zapisuje identyfikator każdego przyjętego wejścia także wtedy, gdy scala je
  z poprzednim zdarzeniem. `trimEvents()` usuwa zdarzenia i dodatkowe payloady,
  ale zachowuje dedupe. Jest to trwała ochrona ponowień przez życie czatu,
  nie automatycznie zbędny duplikat historii. Więcej dedupe niż zdarzeń jest
  zgodne z tym kontraktem. Przegląd kodu wskazuje przyczynę, bez analizy treści.
- `command_receipts`: 4 455 337 wierszy, 2 044 837 888 B plus 435 650 560 B
  indeksu `command_receipts_created_at`. To trwałe potwierdzenia poleceń.
  Istniejąca siedmiodniowa retencja jest podłączona w runtime decisions i
  initiatives, nie do skonsolidowanej historii. `lib/storage/receipts.md`
  zachowuje dla historii kontrakt czasu życia czatu. Sama obecność mechanizmu
  `receipts.prune` nie oznacza, że sprząta on ten plik.

Główna przyczyna wzrostu to przyrost danych historii i trwałych dowodów
idempotencji, przy braku retencji globalnej dla tego zbioru. `freelist=0`
wyklucza duży zapas całkowicie wolnych stron jako dominującą przyczynę rozmiaru.
Aktualizacje/scalanie payloadów mogą tłumaczyć część unused, ale tych kopii
nie użyto do dowiedzenia źródła fragmentacji.

## Zmiana kontroli startowej

Dla baz od 1 GiB automatyczny pełny skan zastępuje odroczony `quick_check`,
również przy brakującym lub starym znaczniku. Host storage przekazuje stan
`ready` serwera (`lib/storage/worker-host.js` — niezbędny wiring). Worker czeka
na gotowość i 30 sekund ciszy storage. Gotowość jest warunkiem koniecznym; cisza
tylko preferowanym: po 10 minutach od gotowości (`DEFERRED_CHECK_MAX_DEFER_MS`)
kontrola startuje także przy ciągłym ruchu, z dopiskiem w logu. Bez tego limitu
stały ruch tła mógłby odraczać kontrolę bez końca i ukryć uszkodzenie.
Zamknięcie anuluje oczekującą kontrolę.
Małe bazy zachowują pełny check według dotychczasowej polityki wieku, ale ich
kontrola w tle również czeka na gotowość. `fullCheck: true` i
`CRETLI_STORAGE_FULL_CHECK=1` nadal wymuszają pełną kontrolę w oknie obsługowym.

Sukces quick_check zapisuje `.quick-check` z `fullCheckRequired: true`, bez
odświeżania `.full-check`. Quick_check pomija m.in. porównanie tabel z indeksami;
nie jest zamiennikiem okresowej pełnej weryfikacji. Korupcja nadal zapisuje
`.check-failed` i blokuje kolejne zwykłe otwarcie; inne błędy są logowane i nie
przesuwają znacznika. Logi zachowują dotychczasowe miejsce zgłaszania błędów.
Gotowość i cisza ograniczają nakładanie na boot/obciążenie, ale quick_check nadal
czyta całą bazę. Po rozpoczęciu skanu nie ma pauzowania ani limitera I/O.
Pełny `integrity_check` dużej bazy operator wykonuje w oknie obsługowym zgodnie
z [runbookiem](../storage-compaction-runbook.md).

## Propozycja osobnego liścia: retencja historii i idempotencji

Retencji nie zmieniono zgodnie z poleceniem delegacji. Osobny liść musi objąć
kontrakt z `docs/storage-contract.md`, runtime historii i testy ponowień,
resetów, restartów, odtwarzania i `unknown_commit`. Nie wystarczy podłączyć
siedmiodniowego prune przeznaczonego dla innego zbioru.

| Tabela | Proponowana reguła do osobnego zatwierdzenia | Oczekiwany zysk po kompaktowaniu |
| --- | --- | --- |
| `chat_history_events` + indeks | Po 90 dniach nieaktywności zarchiwizowanego czatu przenosić historię do zweryfikowanego, bezstratnego archiwum z obsługą odczytu/odtworzenia; dopiero potem usuwać payloady z gorącej bazy | Pula obecnie 7,878 GiB; przy 50% kwalifikujących się bajtów około 3,94 GiB |
| `chat_history_dedupe` | Usuwać dopiero po trwałym zamknięciu tożsamości producenta/czatu i wygaśnięciu uzgodnionego okna ponowień, z trwałą odmową starych retry; sam wiek wpisu nie wystarcza | Pula 2,141 GiB; przy 50% kwalifikujących się bajtów około 1,07 GiB |
| `command_receipts` + indeks | Osobno uzgodnić koniec kontraktu chat-lifetime i rozliczenie unknown_commit; zachować trwałe odrzucanie wygasłych kluczy; użyć partii i istniejącego pre-receipts-prune przed usuwaniem | Pula 2,310 GiB; przy 50% kwalifikujących się bajtów około 1,16 GiB |

Nie mierzono wieku ani kwalifikacji rekordów. Podane 50% to scenariusz, nie
obietnica odzyskania miejsca; łączny scenariusz daje około 6,17 GiB gorącej bazy,
z kosztem osobnego archiwum. Najpierw należy policzyć same agregaty kwalifikacji
na zakończonej kopii. Utrata dowodów deduplikacji bez zmiany kontraktu mogłaby
ponownie zastosować stare polecenie. Duże usunięcie wymaga zweryfikowanej kopii,
a zwolnienie miejsca na dysku — osobnej procedury kompaktowania.

## Pełny rozkład tabel i indeksów

Każda lista zawiera wszystkie obiekty zwrócone przez sqlite_schema. Rozmiar
0 dla autoindeksu oznacza brak osobnego B-tree w dbstat (np. WITHOUT ROWID).
Dane z `.tmp` pozostają oznaczone niską pewnością.

### 2026-12-05.sqlite

| Obiekt | Typ | Wiersze | Bajty | Unused w stronach (B) |
| --- | --- | ---: | ---: | ---: |
| `chat_history_events` | tabela | 2 234 005 | 8 278 261 760 | 2 256 239 455 |
| `chat_history_dedupe` | tabela | 5 737 352 | 2 299 035 648 | 292 795 699 |
| `command_receipts` | tabela | 4 455 337 | 2 044 837 888 | 491 935 850 |
| `command_receipts_created_at` | indeks | — | 435 650 560 | 50 354 379 |
| `chat_history_events_chat_seq` | indeks | — | 180 723 712 | 24 875 775 |
| `chat_history_meta` | tabela | 14 813 | 142 999 552 | 298 512 |
| `chat_history_producers` | tabela | 27 310 | 6 217 728 | 1 047 602 |
| `chat_history_state` | tabela | 14 813 | 1 957 888 | 258 917 |
| `chat_history_epochs` | tabela | 14 824 | 1 810 432 | 240 579 |
| `legacy_import_chat` | tabela | 4 822 | 1 630 208 | 182 762 |
| `chat_history_stage_fragment` | tabela | 23 | 770 048 | 12 249 |
| `chat_details` | tabela | 0 | 4 096 | 4 088 |
| `chat_history_event_extra` | tabela | 0 | 4 096 | 4 088 |
| `chat_history_stage` | tabela | 5 | 4 096 | 2 813 |
| `chat_history_stage_chat` | indeks | — | 4 096 | 3 408 |
| `chat_scope_counts` | tabela | 0 | 4 096 | 4 088 |
| `chat_store_meta` | tabela | 1 | 4 096 | 4 078 |
| `chats` | tabela | 0 | 4 096 | 4 088 |
| `chats_by_cursor_session` | indeks | — | 4 096 | 4 088 |
| `chats_by_parent` | indeks | — | 4 096 | 4 088 |
| `chats_by_todo` | indeks | — | 4 096 | 4 088 |
| `chats_file_archived` | indeks | — | 4 096 | 4 088 |
| `chats_file_live` | indeks | — | 4 096 | 4 088 |
| `chats_folder_archived` | indeks | — | 4 096 | 4 088 |
| `chats_folder_live` | indeks | — | 4 096 | 4 088 |
| `chats_global_archived` | indeks | — | 4 096 | 4 088 |
| `chats_global_live` | indeks | — | 4 096 | 4 088 |
| `chats_widget_archived` | indeks | — | 4 096 | 4 088 |
| `chats_widget_live` | indeks | — | 4 096 | 4 088 |
| `decision_meta` | tabela | 1 | 4 096 | 4 081 |
| `decisions` | tabela | 0 | 4 096 | 4 088 |
| `decisions_by_dedupe` | indeks | — | 4 096 | 4 088 |
| `decisions_by_workspace` | indeks | — | 4 096 | 4 088 |
| `initiative_create_keys` | tabela | 0 | 4 096 | 4 088 |
| `initiative_events` | tabela | 0 | 4 096 | 4 088 |
| `initiative_events_by_initiative` | indeks | — | 4 096 | 4 088 |
| `initiative_links` | tabela | 0 | 4 096 | 4 088 |
| `initiative_meta` | tabela | 1 | 4 096 | 4 081 |
| `initiative_relations` | tabela | 0 | 4 096 | 4 088 |
| `initiative_relations_by_workspace` | indeks | — | 4 096 | 4 088 |
| `initiative_research` | tabela | 0 | 4 096 | 4 088 |
| `initiative_research_by_initiative` | indeks | — | 4 096 | 4 088 |
| `initiative_todo_intents` | tabela | 0 | 4 096 | 4 088 |
| `initiative_workspace_meta` | tabela | 0 | 4 096 | 4 088 |
| `initiatives` | tabela | 0 | 4 096 | 4 088 |
| `initiatives_by_seq` | indeks | — | 4 096 | 4 088 |
| `initiatives_by_workspace` | indeks | — | 4 096 | 4 088 |
| `legacy_import_event_extra` | tabela | 0 | 4 096 | 4 088 |
| `legacy_import_meta` | tabela | 1 | 4 096 | 3 945 |
| `schema_version` | tabela | 11 | 4 096 | 3 815 |
| `sqlite_autoindex_initiative_links_2` | indeks | — | 4 096 | 4 088 |
| `sqlite_autoindex_initiative_relations_2` | indeks | — | 4 096 | 4 088 |
| `sqlite_autoindex_initiative_research_2` | indeks | — | 4 096 | 4 088 |
| `sqlite_autoindex_todo_1` | indeks | — | 4 096 | 4 088 |
| `storage_dataset_binding` | tabela | 1 | 4 096 | 4 049 |
| `storage_fencing` | tabela | 1 | 4 096 | 4 079 |
| `todo` | tabela | 0 | 4 096 | 4 088 |
| `todo_blob` | tabela | 0 | 4 096 | 4 088 |
| `todo_bulk_job` | tabela | 0 | 4 096 | 4 088 |
| `todo_bulk_job_by_state` | indeks | — | 4 096 | 4 088 |
| `todo_by_archived` | indeks | — | 4 096 | 4 088 |
| `todo_by_claim` | indeks | — | 4 096 | 4 088 |
| `todo_by_integration` | indeks | — | 4 096 | 4 088 |
| `todo_by_open_status` | indeks | — | 4 096 | 4 088 |
| `todo_by_parent` | indeks | — | 4 096 | 4 088 |
| `todo_by_pending_move` | indeks | — | 4 096 | 4 088 |
| `todo_by_review_code` | indeks | — | 4 096 | 4 088 |
| `todo_by_review_plan` | indeks | — | 4 096 | 4 088 |
| `todo_by_source` | indeks | — | 4 096 | 4 088 |
| `todo_by_staged_job` | indeks | — | 4 096 | 4 088 |
| `todo_by_status` | indeks | — | 4 096 | 4 088 |
| `todo_by_updated` | indeks | — | 4 096 | 4 088 |
| `todo_chat_link` | tabela | 0 | 4 096 | 4 088 |
| `todo_chat_link_by_chat` | indeks | — | 4 096 | 4 088 |
| `todo_docs` | tabela | 0 | 4 096 | 4 088 |
| `todo_fts_config` | tabela | 1 | 4 096 | 4 074 |
| `todo_fts_data` | tabela | 2 | 4 096 | 4 063 |
| `todo_fts_docsize` | tabela | 0 | 4 096 | 4 088 |
| `todo_fts_idx` | tabela | 0 | 4 096 | 4 088 |
| `todo_idempotency` | tabela | 0 | 4 096 | 4 088 |
| `todo_int_target` | tabela | 0 | 4 096 | 4 088 |
| `todo_material_by_base` | indeks | — | 4 096 | 4 088 |
| `todo_material_ref` | tabela | 0 | 4 096 | 4 088 |
| `todo_open_siblings` | indeks | — | 4 096 | 4 088 |
| `todo_published_job` | tabela | 0 | 4 096 | 4 088 |
| `todo_ready_leaves` | indeks | — | 4 096 | 4 088 |
| `todos` | tabela | 0 | 4 096 | 4 088 |
| `todos_by_parent` | indeks | — | 4 096 | 4 088 |
| `todos_by_position` | indeks | — | 4 096 | 4 088 |
| `todos_by_status` | indeks | — | 4 096 | 4 088 |
| `todos_by_updated` | indeks | — | 4 096 | 4 088 |
| `workspace_counts` | tabela | 0 | 4 096 | 4 088 |
| `workspace_meta` | tabela | 0 | 4 096 | 4 088 |
| `todo_fts` | tabela | 0 | 0 | 0 |

### 2026-11-27-incomplete.sqlite

| Obiekt | Typ | Wiersze | Bajty | Unused w stronach (B) |
| --- | --- | ---: | ---: | ---: |
| `chat_history_events` | tabela | 1 864 990 | 6 685 868 032 | 1 811 423 273 |
| `chat_history_dedupe` | tabela | 4 764 336 | 1 907 040 256 | 239 094 158 |
| `command_receipts` | tabela | 2 114 476 | 1 230 237 696 | 314 504 835 |
| `command_receipts_created_at` | indeks | — | 206 897 152 | 23 873 454 |
| `chat_history_events_chat_seq` | indeks | — | 151 298 048 | 21 201 298 |
| `chat_history_meta` | tabela | 12 775 | 119 967 744 | 263 506 |
| `chat_history_producers` | tabela | 21 939 | 4 804 608 | 739 004 |
| `chat_history_state` | tabela | 12 775 | 1 650 688 | 203 094 |
| `legacy_import_chat` | tabela | 4 822 | 1 630 208 | 182 762 |
| `chat_history_epochs` | tabela | 12 786 | 1 540 096 | 203 371 |
| `chat_history_stage_fragment` | tabela | 12 | 405 504 | 10 121 |
| `chat_details` | tabela | 0 | 4 096 | 4 088 |
| `chat_history_event_extra` | tabela | 0 | 4 096 | 4 088 |
| `chat_history_stage` | tabela | 4 | 4 096 | 3 068 |
| `chat_history_stage_chat` | indeks | — | 4 096 | 3 544 |
| `chat_scope_counts` | tabela | 0 | 4 096 | 4 088 |
| `chat_store_meta` | tabela | 1 | 4 096 | 4 078 |
| `chats` | tabela | 0 | 4 096 | 4 088 |
| `chats_by_cursor_session` | indeks | — | 4 096 | 4 088 |
| `chats_by_parent` | indeks | — | 4 096 | 4 088 |
| `chats_by_todo` | indeks | — | 4 096 | 4 088 |
| `chats_file_archived` | indeks | — | 4 096 | 4 088 |
| `chats_file_live` | indeks | — | 4 096 | 4 088 |
| `chats_folder_archived` | indeks | — | 4 096 | 4 088 |
| `chats_folder_live` | indeks | — | 4 096 | 4 088 |
| `chats_global_archived` | indeks | — | 4 096 | 4 088 |
| `chats_global_live` | indeks | — | 4 096 | 4 088 |
| `chats_widget_archived` | indeks | — | 4 096 | 4 088 |
| `chats_widget_live` | indeks | — | 4 096 | 4 088 |
| `decision_meta` | tabela | 1 | 4 096 | 4 081 |
| `decisions` | tabela | 0 | 4 096 | 4 088 |
| `decisions_by_dedupe` | indeks | — | 4 096 | 4 088 |
| `decisions_by_workspace` | indeks | — | 4 096 | 4 088 |
| `initiative_create_keys` | tabela | 0 | 4 096 | 4 088 |
| `initiative_events` | tabela | 0 | 4 096 | 4 088 |
| `initiative_events_by_initiative` | indeks | — | 4 096 | 4 088 |
| `initiative_links` | tabela | 0 | 4 096 | 4 088 |
| `initiative_meta` | tabela | 1 | 4 096 | 4 081 |
| `initiative_relations` | tabela | 0 | 4 096 | 4 088 |
| `initiative_relations_by_workspace` | indeks | — | 4 096 | 4 088 |
| `initiative_research` | tabela | 0 | 4 096 | 4 088 |
| `initiative_research_by_initiative` | indeks | — | 4 096 | 4 088 |
| `initiative_todo_intents` | tabela | 0 | 4 096 | 4 088 |
| `initiative_workspace_meta` | tabela | 0 | 4 096 | 4 088 |
| `initiatives` | tabela | 0 | 4 096 | 4 088 |
| `initiatives_by_seq` | indeks | — | 4 096 | 4 088 |
| `initiatives_by_workspace` | indeks | — | 4 096 | 4 088 |
| `legacy_import_event_extra` | tabela | 0 | 4 096 | 4 088 |
| `legacy_import_meta` | tabela | 1 | 4 096 | 3 945 |
| `schema_version` | tabela | 10 | 4 096 | 3 838 |
| `sqlite_autoindex_initiative_links_2` | indeks | — | 4 096 | 4 088 |
| `sqlite_autoindex_initiative_relations_2` | indeks | — | 4 096 | 4 088 |
| `sqlite_autoindex_initiative_research_2` | indeks | — | 4 096 | 4 088 |
| `storage_dataset_binding` | tabela | 1 | 4 096 | 4 049 |
| `storage_fencing` | tabela | 1 | 4 096 | 4 079 |
| `todo_docs` | tabela | 0 | 4 096 | 4 088 |
| `todos` | tabela | 0 | 4 096 | 4 088 |
| `todos_by_parent` | indeks | — | 4 096 | 4 088 |
| `todos_by_position` | indeks | — | 4 096 | 4 088 |
| `todos_by_status` | indeks | — | 4 096 | 4 088 |
| `todos_by_updated` | indeks | — | 4 096 | 4 088 |

### 2026-11-26-incomplete.sqlite

| Obiekt | Typ | Wiersze | Bajty | Unused w stronach (B) |
| --- | --- | ---: | ---: | ---: |
| `chat_history_events` | tabela | 1 835 577 | 6 548 918 272 | 1 774 824 595 |
| `chat_history_dedupe` | tabela | 4 680 413 | 1 875 058 688 | 235 467 238 |
| `command_receipts` | tabela | 1 209 770 | 957 628 416 | 269 244 563 |
| `chat_history_events_chat_seq` | indeks | — | 148 901 888 | 20 863 577 |
| `command_receipts_created_at` | indeks | — | 118 325 248 | 13 690 061 |
| `chat_history_meta` | tabela | 12 694 | 62 484 480 | 218 785 |
| `chat_history_producers` | tabela | 21 704 | 4 771 840 | 755 599 |
| `chat_history_state` | tabela | 12 694 | 1 646 592 | 208 995 |
| `legacy_import_chat` | tabela | 4 822 | 1 630 208 | 182 762 |
| `chat_history_epochs` | tabela | 12 705 | 1 536 000 | 208 521 |
| `chat_details` | tabela | 0 | 4 096 | 4 088 |
| `chat_history_event_extra` | tabela | 0 | 4 096 | 4 088 |
| `chat_history_stage` | tabela | 0 | 4 096 | 4 088 |
| `chat_history_stage_chat` | indeks | — | 4 096 | 4 088 |
| `chat_history_stage_fragment` | tabela | 0 | 4 096 | 4 088 |
| `chat_scope_counts` | tabela | 0 | 4 096 | 4 088 |
| `chat_store_meta` | tabela | 1 | 4 096 | 4 078 |
| `chats` | tabela | 0 | 4 096 | 4 088 |
| `chats_by_cursor_session` | indeks | — | 4 096 | 4 088 |
| `chats_by_parent` | indeks | — | 4 096 | 4 088 |
| `chats_by_todo` | indeks | — | 4 096 | 4 088 |
| `chats_file_archived` | indeks | — | 4 096 | 4 088 |
| `chats_file_live` | indeks | — | 4 096 | 4 088 |
| `chats_folder_archived` | indeks | — | 4 096 | 4 088 |
| `chats_folder_live` | indeks | — | 4 096 | 4 088 |
| `chats_global_archived` | indeks | — | 4 096 | 4 088 |
| `chats_global_live` | indeks | — | 4 096 | 4 088 |
| `chats_widget_archived` | indeks | — | 4 096 | 4 088 |
| `chats_widget_live` | indeks | — | 4 096 | 4 088 |
| `decision_meta` | tabela | 1 | 4 096 | 4 081 |
| `decisions` | tabela | 0 | 4 096 | 4 088 |
| `decisions_by_dedupe` | indeks | — | 4 096 | 4 088 |
| `decisions_by_workspace` | indeks | — | 4 096 | 4 088 |
| `initiative_create_keys` | tabela | 0 | 4 096 | 4 088 |
| `initiative_events` | tabela | 0 | 4 096 | 4 088 |
| `initiative_events_by_initiative` | indeks | — | 4 096 | 4 088 |
| `initiative_links` | tabela | 0 | 4 096 | 4 088 |
| `initiative_meta` | tabela | 1 | 4 096 | 4 081 |
| `initiative_relations` | tabela | 0 | 4 096 | 4 088 |
| `initiative_relations_by_workspace` | indeks | — | 4 096 | 4 088 |
| `initiative_research` | tabela | 0 | 4 096 | 4 088 |
| `initiative_research_by_initiative` | indeks | — | 4 096 | 4 088 |
| `initiative_todo_intents` | tabela | 0 | 4 096 | 4 088 |
| `initiative_workspace_meta` | tabela | 0 | 4 096 | 4 088 |
| `initiatives` | tabela | 0 | 4 096 | 4 088 |
| `initiatives_by_seq` | indeks | — | 4 096 | 4 088 |
| `initiatives_by_workspace` | indeks | — | 4 096 | 4 088 |
| `legacy_import_event_extra` | tabela | 0 | 4 096 | 4 088 |
| `legacy_import_meta` | tabela | 1 | 4 096 | 3 945 |
| `schema_version` | tabela | 10 | 4 096 | 3 838 |
| `sqlite_autoindex_initiative_links_2` | indeks | — | 4 096 | 4 088 |
| `sqlite_autoindex_initiative_relations_2` | indeks | — | 4 096 | 4 088 |
| `sqlite_autoindex_initiative_research_2` | indeks | — | 4 096 | 4 088 |
| `storage_dataset_binding` | tabela | 1 | 4 096 | 4 049 |
| `storage_fencing` | tabela | 1 | 4 096 | 4 079 |
| `todo_docs` | tabela | 0 | 4 096 | 4 088 |
| `todos` | tabela | 0 | 4 096 | 4 088 |
| `todos_by_parent` | indeks | — | 4 096 | 4 088 |
| `todos_by_position` | indeks | — | 4 096 | 4 088 |
| `todos_by_status` | indeks | — | 4 096 | 4 088 |
| `todos_by_updated` | indeks | — | 4 096 | 4 088 |

## Pomiar opóźnień na pełnej kopii — metoda i ograniczenia

Środowisko: Node v22.23.4, SQLite 3.53.4, WSL2
`6.6.114.1-microsoft-standard-WSL2`. Wejście obu wariantów to ta sama zamknięta
kopia `2026-12-05.sqlite` (13 394 276 352 B). Uruchomienia są sekwencyjne,
bez równoległej analizy rozmiaru. Nie czyszczono systemowego cache ani nie
kontrolowano obciążenia innych procesów. Wariant „po” korzysta z cache
pozostawionego przez „przed”; porównanie czasów skanowania nie izoluje więc
wpływu samego rodzaju PRAGMA.

Harness `scripts/storage/check-latency.mjs` otwiera dwa połączenia read-only,
immutable, z cache SQLite 8 MiB: osobny worker skanu oraz osobny worker
odpowiadający na `SELECT count(*) FROM schema_version`. Główny wątek obsługuje
minimalny serwer HTTP na losowym porcie loopback. Jego syntetyczna ścieżka
`/api/health` czeka na odpowiedź workera storage. Nie ładuje Express, hosta
storage, kolejek priorytetów, rzeczywistego endpointu ani danych produkcyjnego
ruchu. Zapytanie jest małe i po rozgrzaniu mieści się w cache. Nie symuluje
nieczystego otwarcia/WAL recovery; odtwarza koszt odroczonego PRAGMA po otwarciu
kopii. Logika otwarcia i przekazania gotowości jest sprawdzana osobnymi testami.

„Przed” uruchamia pełny `integrity_check` bez bramki, zgodnie ze starym wyborem
odroczonej kontroli. „Po” korzysta ze wspólnej funkcji
`scheduleDeferredIntegrityCheck`: serwer syntetyczny jest już gotowy i storage
pozostaje bezczynne przez 30 sekund, po czym startuje `quick_check`. Sondy
ruszają wraz ze skanem; nie uniemożliwiają okna ciszy przed nim. To kontrolowane
wejścia bramki, nie pomiar rzeczywistej gotowości Cretli.

Próbki HTTP są planowane co 1000 ms od startu checku aż do wyniku checkera.
`httpMs` mierzy czas od wysłania żądania do końca odpowiedzi (wraz z zapytaniem
storage); `timerLagMs` mierzy spóźnienie początku sondy względem planowanego
terminu. W razie wolnej odpowiedzi sondy nie nakładają się i następne nadrabiają
terminy. p99 to element o indeksie ceil(0,99 × N) w posortowanym zbiorze.
Surowe próbki z offsetami są zapisane w JSON; oczekiwanie bramki nie wchodzi
do p99. Limit pojedynczej odpowiedzi wynosi 30 s; jego przekroczenie kończy
pomiar błędem zamiast raportowania niepełnej serii jako sukcesu.

Przerwano bardzo wczesny pierwszy start wariantu „przed”, który nałożył się
z analizatorem kopii; nie jest użyty jako wynik. Poniżej znajduje się dopiero
pełny pomiar bez tej konkurencji. Produkcyjny serwer nie był uruchamiany
ani restartowany.

## Wyniki pomiaru (6 grudnia 2026)

Oba warianty uruchomiono sekwencyjnie na tej samej kopii (13 394 276 352 B),
każdy do końca skanu. Pierwsze próby obu wariantów przerwał restart Cretli
(puste pliki wyników); poniżej są wyłącznie pełne, powtórzone przebiegi.
Między „przed” i „po” nastąpił restart Cretli, więc stan page cache dla „po”
nie jest kontrolowany (częściowo wypełniony przez „przed”, częściowo wyparty).

| Wariant | PRAGMA | Bramka gotowość+cisza | Czas skanu | Próbki co 1 s | p50 `httpMs` | p99 `httpMs` | max `httpMs` | p99 `timerLagMs` | Wynik checku |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| przed (stara polityka: pełny check od razu) | `integrity_check` | — | 494,7 s | 495 | 0,99 ms | 2,07 ms | 4,60 ms | 0,95 ms | ok |
| po (nowa polityka) | `quick_check` | 30,3 s | 530,5 s | 531 | 0,89 ms | 2,03 ms | 6,58 ms | 0,89 ms | ok |

Żadna próbka w żadnym wariancie nie przekroczyła 1 s; kryterium p99 < 1 s jest
spełnione w obu wariantach **dla tego proxy**. Wnioski:

- Proxy nie odtworzył blokady z incydentu: skan w osobnym wątku i osobnym
  połączeniu read-only nie zatrzymuje pętli zdarzeń ani małego zapytania
  w drugim połączeniu, nawet przy ciągłym odczycie ~25–27 MB/s całego pliku.
  Samo nasycenie I/O kopii na tym dysku nie wystarcza więc do wyjaśnienia
  6 minut bez odpowiedzi. Bardziej prawdopodobne jest nałożenie skanu na
  pracę startową (otwarcie, WAL recovery, rozgrzewanie cache i pierwsze
  zapytania głównego workera storage, kolejka `Storage request expired in queue`)
  na zimnym cache po restarcie. Ta hipoteza nie została zmierzona tym proxy.
- `quick_check` na tej bazie nie skraca skanu: czyta te same strony, a
  czas zależy od I/O (530,5 s vs 494,7 s; różnica w granicach niekontrolowanego
  cache). Zysk nowej polityki to przede wszystkim **kolejność**: skan nie startuje
  przed gotowością serwera ani podczas ruchu storage (test
  `tests/storage-deferred-integrity-check.test.js`), a nie mniejszy koszt I/O.
- Pomiaru na rzeczywistym serwerze po nieczystym starcie nie wykonano (wymagałby
  uruchomienia osobnej instancji Cretli na kopii 12 GB; produkcyjnego serwera
  nie dotykano). Weryfikację `/api/health` podczas realnego odroczonego checku
  należy powtórzyć przy następnym nieczystym restarcie albo w osobnym liściu
  z instancją testową.

Surowe próbki (`sampleValues`) były zapisane w JSON w katalogu tymczasowym
i zostały usunięte wraz z kopią; w raporcie pozostały agregaty.
