# Kompaktowanie skonsolidowanej bazy SQLite

Procedura operatora. Wymaga zgody właściciela na okno serwisowe i zatrzymanie
wszystkich procesów Cretli używających bazy. Ten liść jej nie wykonuje na produkcji.
Przykłady używają jawnie wskazanej, zamkniętej kopii poza repozytorium.
Nigdy nie kopiuj samego pliku aktywnej bazy z pominięciem WAL.

## Przygotowanie

1. Sprawdź `df -h` na wolumenie roboczym i docelowym. Zarezerwuj miejsce na
   wejście, wynik, oryginał do rollbacku i pliki tymczasowe SQLite; konserwatywnie
   co najmniej trzykrotność rozmiaru bazy. Ustaw prywatny katalog roboczy (`0700`).
2. Wybierz najnowszy zakończony backup zawierający `storage/cretli-store.sqlite`.
   Najnowszy katalog backupu nie musi zawierać SQLite. Katalog `.tmp` nie jest
   zatwierdzonym punktem odtworzenia. Zanotuj datę i sumę SHA-256 źródła.
3. Skopiuj bazę do katalogu roboczego i analizuj kopię:

   ```bash
   node scripts/storage/analyze-size.mjs /mnt/maintenance/source.sqlite
   ```

4. Ustal retencję przed kompaktowaniem. Przy `freelist_count=0` samo `VACUUM`
   odzyskuje głównie niewykorzystane miejsce wewnątrz stron, a nie zajęte rekordy.
   Nie kasuj historii, receipts ani dedupe bez zatwierdzonego kontraktu retencji.

## Próba na kopii

Utwórz nowy, nieistniejący plik docelowy. `VACUUM INTO` zachowuje logiczne dane;
wykona się również na połączeniu źródłowym otwartym tylko do odczytu:

```bash
node --input-type=module - <<'JS'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('/mnt/maintenance/source.sqlite', { readOnly: true });
try {
  db.prepare('VACUUM INTO ?').run('/mnt/maintenance/compacted.sqlite');
} finally { db.close(); }
JS
```

Nie ustawiaj tu automatycznie `auto_vacuum`; jego zmiana wymaga osobnego wyboru
polityki i sprawdzenia wpływu na zapisy. Przerwanie lub brak miejsca zostawia
oryginał, ale niekompletny wynik nie nadaje się do podmiany.

Zweryfikuj źródło i wynik na oddzielnych połączeniach tylko do odczytu:

- `PRAGMA integrity_check` musi zwrócić dokładnie jedno `ok` dla każdego pliku.
- `PRAGMA foreign_key_check` musi zwrócić zero wierszy.
- Porównaj `PRAGMA application_id`, `PRAGMA user_version`, definicje schematu oraz
  wszystkie wiersze `schema_version` wewnętrznie, bez wypisywania ich treści.
- Uruchom analizator dla obu plików i porównaj liczby wierszy wszystkich tabel.
  Rozmiary tabel i indeksów mogą się zmienić; liczby wierszy muszą być identyczne.
- Liczby wierszy nie dowodzą równości treści. Porównaj lokalnie strumienie wierszy
  każdej tabeli w kolejności jej klucza głównego, albo ich SHA-256 z jednoznacznym
  kodowaniem typów i długości. Uwzględnij BLOB, NULL i tabele bez klucza (sortowanie
  wszystkich kolumn z zachowaniem duplikatów). Dla FTS porównaj logiczne wyniki
  wyszukiwania i wykonaj kontrolę FTS na kopii otwartej do zapisu. Nie publikuj danych
  ani skrótów poszczególnych rekordów.
- Zapisz rozmiary przed/po i czas próby. Przetestuj aplikację na izolowanym zbiorze
  z kopią, nigdy z produkcyjnym katalogiem danych.

## Podmiana w oknie serwisowym

1. Po zgodzie właściciela zatrzymaj Cretli obsługiwanym mechanizmem operatora.
   Wyłącz automatyczny restart na czas okna; potwierdź brak procesów głównych,
   workerów, importerów i innych writerów. Sam brak odpowiedzi HTTP nie wystarcza.
2. Potwierdź czyste zamknięcie/checkpoint. Przy pozostałym WAL zachowaj bazę i
   sidecary razem; skorzystaj z procedury offline recovery/backup projektu, aby
   uzyskać spójne wejście. Nie usuwaj WAL z nieczysto zamkniętej bazy.
3. Utwórz **nową kopię aktualnego, zatrzymanego zbioru** i zachowaj oryginał z
   sidecarami i metadanymi. Wynik próby ze starego backupu nie zawiera nowszych
   zapisów i nie może go zastąpić.
4. Wykonaj `VACUUM INTO` na nowej kopii i powtórz wszystkie kontrole z próby.
   Zachowaj bieżące znaczniki wyboru backendu, binding dataset generation,
   zewnętrzny stan koordynatora i uprawnienia pliku. Nie podmieniaj całego `data/`.
5. Przenieś zweryfikowany wynik na ten sam system plików co docelowa baza.
   Zsynchronizuj plik (`fsync`), zachowaj oryginał pod nazwą rollbacku i podmień
   sam plik bazy przez rename przy nadal zatrzymanych writerach. Zsynchronizuj
   katalog. Sidecary poprzedniej bazy muszą zostać zachowane przy oryginale;
   żaden stary `-wal`, `-shm` ani `-journal` nie może trafić obok nowego pliku.
6. Nie przenoś starego `.clean`, `.full-check` ani `.quick-check` do nowej bazy.
   `.check-failed` jest dowodem błędu: zachowaj go i usuń dopiero przez udany
   jawny pełny check po naprawie, nigdy przez samo kompaktowanie.
7. Pierwsze otwarcie wykonaj jako zaplanowaną kontrolę z
   `CRETLI_STORAGE_FULL_CHECK=1`. Może trwać wiele minut; nie jest to normalny
   start objęty SLO. Po udanym pełnym checku usuń override z konfiguracji procesu.
8. Sprawdź log, gotowość, historię/odczyty, nowe zapisy i backup. Przy kolejnym
   kontrolowanym nieczystym starcie, uzgodnionym z właścicielem, mierz rzeczywiste
   `/api/health` co sekundę przez cały odroczony check; wymagane p99 < 1000 ms.

## Rollback

Przy nieudanej podmianie zatrzymaj wszystkie procesy przed dalszymi operacjami.
Zachowaj nowy plik i sidecary do diagnostyki. Przywróć razem oryginalną bazę,
jej własne sidecary oraz powiązane markery; nie mieszaj zestawów. Powtórz weryfikację
i uruchomienie. Jeśli po podmianie przyjęto nowe zapisy, rollback wymaga ich
zachowania/reconciliacji albo świadomej decyzji właściciela o utracie tych zapisów;
sama podmiana starego pliku nie jest wtedy bezstratnym powrotem.

## Polityka odroczonej kontroli po tej zmianie

Bazy od 1 GiB używają `quick_check` po gotowości całego serwera i 30 sekundach
ciszy storage. Gdy ciągły ruch nie daje takiej ciszy, kontrola startuje mimo to
po 10 minutach od gotowości (log: `quiet window not reached; max deferral elapsed`),
żeby uszkodzenie nie pozostało niewykryte. Dotyczy to także starego lub brakującego znacznika pełnej kontroli.
`quick_check` nie sprawdza zgodności tabel z indeksami tak jak pełny check i nadal
czyta strony bazy; nie stanowi ogranicznika I/O. Sukces zapisuje `.quick-check`
z `fullCheckRequired: true`, bez odświeżenia `.full-check`. Log wskazuje konieczność
pełnego checku w oknie serwisowym. Ustaw takie okno co najmniej raz na 7 dni oraz
po nieczystym zamknięciu, gdy operator oceni potrzebę pełnej weryfikacji.
Małe bazy zachowują dotychczasową politykę wieku pełnego checku.
Błąd korupcji trafia do istniejącego logu i `.check-failed`; następne zwykłe
otwarcie odmawia startu. Inny błąd nie przesuwa znacznika i jest logowany.
