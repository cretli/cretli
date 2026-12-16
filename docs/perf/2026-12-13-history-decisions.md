# Odczyt historii i decyzji pod obciążeniem

Mediana p95 historii spadła z 850,5 do 375 ms (56%), a listy decyzji z 1307,7 do 603,8 ms (54%). Cel poniżej 200 ms pozostaje otwarty. W najgorszym przebiegu brakuje ponad 202,1 ms dla historii i 458,5 ms dla decyzji. Liczba żądań na sekundę wzrosła o 14%, a p99 opóźnienia pętli zdarzeń spadło o 18%.

Po zmianach w kolejnych próbach 12, 11 i 10 z 13 tras przekraczało próg p95. Wszystkie sześć prób porównania końcowego zakończyło się bez błędów HTTP (0%) i błędów zapisu strumieni. W każdej rozstrzygnięto 50 z 50 kart. Generator pomijał kolejne zaplanowane zapisy, gdy poprzednia paczka nadal trwała. Mediana liczby pominiętych paczek wzrosła z 22 do 23, a mediana liczby zapisanych zdarzeń z 144 do 168.

## Regresje

Wszystkie trzy porównania `node scripts/perf-bench.mjs --compare before-N.json final-N.json` zwróciły `FAIL`. Narzędzie oznacza wzrost p95 o 20% i 20 ms lub wzrost odsetka błędów.

| Para | Trasy z regresją p95 |
|---|---|
| 1 | Zapis decyzji, lista czatów |
| 2 | Wykrywanie podagentów, stany agentów, Todo |
| 3 | Stan serwera, widok Watchera |

Żadna z tych regresji nie powtórzyła się we wszystkich parach. Mediany dla listy czatów, Todo i wykrywania podagentów wzrosły, ale pozostały w przedziale bazowym. P99 pętli w drugiej próbie przekroczyło maksimum bazowe o 4,8 ms. Klienci ponawiają żądania po zakończeniu poprzednich, więc przy krótszych odpowiedziach wzrasta też liczba obsłużonych żądań.

Przed serią końcową zbadano też wariant z dodatkową pamięcią podręczną stanów delegacji i zmianą filtrowania przy odzyskiwaniu sesji. W trzech próbach mediana p95 stanów agentów wyniosła 849,3 ms, a historii 588,2 ms. Wycofano te zmiany. Wyniki tej serii pośredniej (`after-N.json`) są oddzielone od wyników końcowych (`final-N.json`). Pozostawiono ponowne wykorzystanie odpowiedzi domyślnej listy czatów dla tej samej wersji danych. Widżety i lokalne transporty omijają tę pamięć podręczną.

## Jak czytać pomiary

Bazą była kopia robocza przy `84b352c3d` z wcześniejszymi zmianami wydajności i identycznym zbieraniem statystyk w obu wariantach. Oba warianty uruchomiono w kopiach bez metadanych Git, dlatego pole `materialRevision` w JSON jest puste. Node 22.23.4. Dla każdej wersji wykonano kolejno trzy niezależne uruchomienia `node scripts/perf-bench.mjs --mode quick --seed 1 --out <plik>`. Każde tworzy świeżą syntetyczną bazę. Obciążenie obejmuje 20 tys. czatów, 200 MiB historii, 10 tys. delegacji, 20 tys. decyzji i 24 tys. zadań w 12 projektach. Po 15 sekundach spoczynku przez 75 sekund działało 12 klientów, 24 strumienie WebSocket i 12 Watcherów w trybie obserwacji. Maszyna była współdzielona, podczas części prób działały też testy i kontrola typów. Przepustowość uwzględnia czas dokończenia wysłanych żądań. Mediany liczone są z trzech wyników, bez łączenia próbek.

Pierwsza tabela podaje p95 HTTP w ms. Cel dla `/api/health` wynosi poniżej 100 ms, dla pozostałych tras poniżej 200 ms. Wynik ogólny `PASS` narzędzia sprawdza osobny zestaw warunków.

| Miara | Przed 1 | Przed 2 | Przed 3 | Po 1 | Po 2 | Po 3 | Mediana przed | Mediana po |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `GET /api/health` | 300,5 | 315,7 | 265,1 | 204,7 | 266,9 | 326,1 | 300,5 | 266,9 |
| `GET /api/workspace-watcher` | 429,2 | 444,2 | 438,3 | 396,9 | 366,4 | 568,3 | 438,3 | 396,9 |
| `GET /api/workspace-watcher/blocked` | 377,6 | 422,2 | 383,2 | 314,9 | 303,2 | 353,7 | 383,2 | 314,9 |
| `POST /api/workspace-watcher/tick` | 939,8 | 1049,6 | 1324,3 | 907,1 | 1040,5 | 972,8 | 1049,6 | 972,8 |
| `GET /api/decisions` | 1335,2 | 1307,7 | 1258,8 | 658,5 | 603,8 | 515,0 | 1307,7 | 603,8 |
| `POST /api/decisions/:id` | 383,8 | 885,4 | 528,9 | 591,7 | 478,2 | 518,9 | 528,9 | 518,9 |
| `POST /api/chats/history-batch` | 850,5 | 1296,3 | 838,1 | 402,1 | 375,0 | 288,9 | 850,5 | 375,0 |
| `GET /api/native-subagents/discovery` | 249,7 | 290,9 | 236,7 | 276,8 | 540,6 | 154,9 | 249,7 | 276,8 |
| `GET /api/chats/:parentId/native-subagents` | 111,1 | 193,2 | 128,5 | 115,3 | 134,5 | 121,7 | 128,5 | 121,7 |
| `GET /api/chats/agent-states` | 535,1 | 692,0 | 850,7 | 539,0 | 945,2 | 610,2 | 692,0 | 610,2 |
| `GET /api/todos` | 478,9 | 487,1 | 560,5 | 528,1 | 723,6 | 513,6 | 487,1 | 528,1 |
| `GET /api/chats` | 1050,6 | 1526,5 | 1185,6 | 1338,4 | 1278,5 | 818,5 | 1185,6 | 1278,5 |
| `GET /api/notifications` | 206,7 | 208,2 | 209,1 | 213,0 | 164,0 | 169,6 | 208,2 | 169,6 |
| P99 pętli zdarzeń w ms | 333,4 | 329,8 | 296,0 | 271,3 | 338,2 | 256,1 | 329,8 | 271,3 |
| Żądania na sekundę | 38,4 | 38,1 | 37,7 | 43,6 | 42,7 | 44,6 | 38,1 | 43,6 |
| Łącznie żądań | 2989 | 2865 | 2889 | 3335 | 3235 | 3399 | 2889 | 3335 |
| Błędy HTTP | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Pominięte paczki zapisu strumieni | 22 | 22 | 21 | 22 | 23 | 23 | 22 | 23 |

### Liczba próbek na trasę

| Miara | Przed 1 | Przed 2 | Przed 3 | Po 1 | Po 2 | Po 3 | Mediana przed | Mediana po |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `GET /api/health` | 245 | 235 | 238 | 279 | 267 | 285 | 238 | 279 |
| `GET /api/workspace-watcher` | 246 | 231 | 239 | 280 | 268 | 286 | 239 | 280 |
| `GET /api/workspace-watcher/blocked` | 247 | 232 | 240 | 279 | 269 | 281 | 240 | 279 |
| `POST /api/workspace-watcher/tick` | 180 | 181 | 182 | 180 | 180 | 180 | 181 | 180 |
| `GET /api/decisions` | 298 | 283 | 290 | 326 | 320 | 332 | 290 | 326 |
| `POST /api/decisions/:id` | 50 | 50 | 50 | 50 | 50 | 50 | 50 | 50 |
| `POST /api/chats/history-batch` | 249 | 234 | 241 | 277 | 271 | 283 | 241 | 277 |
| `GET /api/native-subagents/discovery` | 244 | 235 | 238 | 278 | 272 | 284 | 238 | 278 |
| `GET /api/chats/:parentId/native-subagents` | 245 | 236 | 233 | 279 | 273 | 285 | 236 | 279 |
| `GET /api/chats/agent-states` | 246 | 237 | 233 | 279 | 273 | 286 | 237 | 279 |
| `GET /api/todos` | 247 | 236 | 234 | 275 | 263 | 282 | 236 | 275 |
| `GET /api/chats` | 248 | 237 | 235 | 276 | 264 | 282 | 237 | 276 |
| `GET /api/notifications` | 244 | 238 | 236 | 277 | 265 | 283 | 238 | 277 |

### Średni czas etapu w ms i rozmiar odpowiedzi w bajtach

| Miara | Przed 1 | Przed 2 | Przed 3 | Po 1 | Po 2 | Po 3 | Mediana przed | Mediana po |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `batch.access` | 0,276 | 0,087 | 0,273 | 0,162 | 0,095 | 0,163 | 0,273 | 0,162 |
| `batch.bytes` | 135513 | 135492 | 135819 | 135788 | 135921 | 135796 | 135513 | 135796 |
| `batch.json` | 0,242 | 0,248 | 0,245 | 0,232 | 0,237 | 0,233 | 0,245 | 0,233 |
| `batch.load` | 164,706 | 236,687 | 183,456 | 75,624 | 43,144 | 32,728 | 183,456 | 43,144 |
| `cards.access` | 0,084 | 0,114 | 0,086 | 0,098 | 0,085 | 0,105 | 0,086 | 0,098 |
| `cards.auto` | 0,050 | 0,052 | 0,052 | 0,050 | 0,050 | 0,047 | 0,052 | 0,050 |
| `cards.bytes` | 16826 | 16932 | 16856 | 16808 | 16792 | 16800 | 16856 | 16800 |
| `cards.json` | 0,058 | 0,058 | 0,057 | 0,062 | 0,057 | 0,055 | 0,058 | 0,057 |
| `cards.pending` | 0,002 | 0,002 | 0,002 | 3,643 | 3,053 | 3,751 | 0,002 | 3,643 |
| `cards.present` | 0,013 | 0,015 | 0,013 | 0,011 | 0,012 | 0,012 | 0,013 | 0,012 |
| `cards.summary` | 17,107 | 16,780 | 15,637 | 0,353 | 1,261 | 0,096 | 16,780 | 0,353 |
| `cards.sync` | 321,276 | 323,992 | 269,515 | 121,648 | 109,624 | 110,884 | 321,276 | 110,884 |
| `cards.upgrade` | 15,453 | 11,607 | 12,763 | 13,458 | 9,305 | 9,205 | 12,763 | 9,305 |
| `decisions.execute` | 0,587 | 0,624 | 0,582 | 0,715 | 0,632 | 0,648 | 0,587 | 0,648 |
| `decisions.queue` | 48,235 | 53,584 | 46,255 | 52,244 | 50,094 | 50,636 | 48,235 | 50,636 |
| `decisions.return` | 6,966 | 7,183 | 6,862 | 7,089 | 6,298 | 6,469 | 6,966 | 6,469 |
| `history.execute` | 0,158 | 0,152 | 0,152 | 0,163 | 0,152 | 0,152 | 0,152 | 0,152 |
| `history.queue` | 71,126 | 68,123 | 68,156 | 65,595 | 71,470 | 57,085 | 68,156 | 65,595 |
| `history.return` | 6,260 | 5,565 | 5,418 | 4,864 | 4,644 | 4,327 | 5,565 | 4,644 |

## Wnioski z pomiaru etapów

Wyniki są dostępne w `workload.websocket.driver.readPhases`. Miernik przechowuje tylko liczbę, sumę i maksimum dla stałych nazw. Etapy `batch` i `cards` obejmują odpowiednie żądania HTTP. Pomiar dostępu zaczyna się w procedurze obsługi trasy, po wcześniejszych filtrach Express. `batch.load` obejmuje też przygotowanie zdarzeń do odpowiedzi. `cards.sync` zawiera oczekiwanie na współdzieloną synchronizację. `history` i `decisions` obejmują wszystkie udane operacje danego magazynu, również w tle. `queue` mierzy czas od dodania do kolejki do startu w workerze, `execute` obejmuje wykonanie procedury SQLite wraz z kodowaniem wyniku, a `return` czas do obsługi odpowiedzi na głównym wątku przed parsowaniem. Średnich z różnych populacji nie należy dodawać ani porównywać bezpośrednio z p95 HTTP.

Odpowiedź mierzona jest podczas standardowej serializacji Express. Próba z odpowiedzią o rozmiarze 135 kB dała medianę 0,266 ms bez pomiaru i 0,261 ms z nim (11 serii po 200 wywołań). Różnica mieści się w szumie. Próba nie wyznacza narzutu całej diagnostyki serwera.

## Dodatkowe próby izolowane

Dla pięciu niezmienionych planów cztery kolejne odświeżenia po rozgrzaniu wykonały po 6 operacji magazynu decyzji, wcześniej po 14. Pierwsze otwarcie wymagało odpowiednio 13 i 16 operacji. Po zmianie rewizji, automatycznej decyzji lub utworzeniu propozycji serwer odświeża listę. Zachowano mechanizm przejmowania karty przez jednego wykonawcę.

Dla historii zmierzono p95 w 50 próbach po pięciu rozgrzewkach, z jednym rekordem 16 kB na czat i jednoczesnym odczytem oraz zapisem w innym czacie. Czasy w ms.

| Wariant | Czaty | Zadania na paczkę (p95) | Paczka | Inny odczyt | Zapis |
|---|---:|---:|---:|---:|---:|
| Pętla | 8 | 8 | 2,73 | 0,98 | 82,90 |
| Grupowanie | 8 | 1 | 1,45 | 1,93 | 78,15 |
| Pętla | 32 | 32 | 15,52 | 1,71 | 87,86 |
| Jedna paczka | 32 | 1 | 3,17 | 3,86 | 75,04 |
| Podział po 8 | 32 | 4 | 4,73 | 2,28 | 71,71 |

Wybrano maksymalnie osiem stron na operację. Dodatkowe warunki przerwania to budżet bajtów i 8 ms sprawdzane między stronami. Pojedyncza strona może trwać dłużej. Przy 32 czatach pozostał koszt około 0,57 ms dla sąsiedniego odczytu. W serii quick paczki zawierały dokładnie osiem czatów, więc dodany po próbie izolowanej limit ośmiu stron nie zmienia ich podziału. Limit HTTP nadal wynosi 32 czaty.

## Kolejny pomiar

Najdłuższy etap w decyzjach to synchronizacja kart (mediana średnich 111 ms). Dla historii załadowanie i przygotowanie paczki zajmuje około 43 ms. W obu magazynach średni czas oczekiwania na start zadania wielokrotnie przewyższa czas jego wykonania. Trzeba ustalić, jaka część p95 powstaje przed wejściem do procedury trasy, podczas oczekiwania na worker oraz po wysłaniu odpowiedzi. Do tego potrzebna jest korelacja etapów pojedynczego żądania.

W trzech próbach końcowych diagnostyka przypisała łącznie 4,44 s blokad stanom agentów i 1,85 s pracy Watchera (konteksty `Watcher tick` oraz `POST /tick`). W pierwszej kolejności warto zmierzyć profil CPU tych operacji oraz koszt sprawdzania rewizji w Todo i na liście czatów. W magazynie JSON pierwsza strona indeksu nadal czyta i haszuje pełny plik w `readChatsSnapshot`, także gdy zapytanie o rewizję pobiera tylko jeden wiersz. Zmiana tej ścieżki wymaga osobnego sprawdzenia unieważniania po zmianie pliku przez inny proces.
