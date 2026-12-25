# Cretli Admin na Kubuntu

Wariant dla jednego konta właściciela i sieci lokalnej z mDNS. Adres Cretli i adres LAN komputera podajesz instalatorowi; zarezerwuj adres w routerze. Potrzebujesz aktualnej przeglądarki obsługującej metody JSON WebAuthn i klucza dostępu z weryfikacją użytkownika. Nie przekierowuj portu 9443 poza sieć lokalną.

## Granice zaufania

Cretli może utworzyć żądanie, sprawdzić wynik lub je anulować. Własny serwis HTTPS działa na koncie cretli-admin-web i udostępnia potwierdzenie na https://cretli-admin.local:9443/. Usługa roota sprawdza UID procesu przy lokalnym gnieździe, pochodzenie odpowiedzi, podpis, weryfikację użytkownika i jednorazowe wyzwanie powiązane z operacją. Ważność wynosi 120 sekund (polecenia powłoki: 300 sekund). Zamknięcie karty nie anuluje żądania. Po rozpoczęciu wykonania odmowa nie jest już możliwa. Zatwierdzenie potwierdza zgodę, kod wyjścia określa wynik.

**Polecenia powłoki (`cadmin`) przesuwają granicę zaufania:** każdy proces Twojego konta (także agent) może poprosić o dowolne polecenie roota. Jedyną ochroną jest przeczytanie całej treści na ekranie potwierdzenia przed odciskiem palca.

Zabezpieczenia dotyczą tej ścieżki. Konto właściciela może mieć inne drogi do roota (grupa docker, pliki wczytywane przez usługi roota i zapisywalne przez to konto). Nie traktuj procesów tego konta jako odizolowanych od roota. Przed dopuszczeniem niezaufanych agentów odseparuj je od gniazda Docker, konfiguracji usług oraz plików instalacyjnych. Przejrzyj kod przed instalacją. SHA256SUMS służy wykrywaniu zmian plików, nie potwierdza ich autorstwa. Instalator i źródła należą do użytkownika. Uruchom go w zaufanej sesji bez równoległych zmian w katalogu.

## Restart serwera Cretli

Na Linuksie z `/usr/bin/keyctl` i obsługą `big_key` Cretli może wznowić śledzenie po restarcie w tej samej sesji systemowej i z tym samym katalogiem danych. W sesyjnym magazynie kluczy jądra przechowuje tymczasowo token brokera i dane żądania (do 15 minut dla stałych akcji lub 22 minut dla powłoki). Po zakończeniu zastępuje je statusem i wynikiem na 10 minut. Procesy z dostępem do tego magazynu należy traktować jako zaufane.

Termin podpisu pozostaje bez zmian. Cretli odczytuje stan u brokera bez ponownego zlecania operacji. Po utracie sesji, przekroczeniu limitu magazynu lub restarcie brokera wynik może być niedostępny. Sprawdź wtedy dziennik operacji. Nie ponawiaj polecenia automatycznie.

## Zatwierdzanie w aplikacji Android

Na Androidzie 11 lub nowszym z silną biometrią otwórz ustawienia Cretli Admin i wybierz „Sparuj telefon do podpisu biometrią”. Aplikacja tworzy osobny klucz P-256 w Android Keystore. Aplikacja wysyła klucz publiczny do usługi Admin. W ciągu dwóch minut w ustawieniach Cretli Admin na komputerze wybierz „Sprawdź ponownie”. Porównaj wszystkie trzy grupy znaków z otwartym oknem na swoim telefonie. Tylko jeśli są identyczne, potwierdź dodanie telefonu istniejącym kluczem dostępu. Kod to początek SHA-256 klucza publicznego. Nie zatwierdzaj kodu z czatu ani od innej osoby. Dodanie klucza upoważnia go do zatwierdzania poleceń roota.

W widżecie wybierz „Zatwierdź w aplikacji”. Sprawdź operację pobraną przez aplikację bezpośrednio z usługi Admin. Przycisk pod treścią otwiera systemową biometrię. Każdy podpis obejmuje osobne wyzwanie i treść operacji. Po podpisaniu sprawdź wynik w czacie. Nadal możesz wybrać „Potwierdź w przeglądarce”.

W ustawieniach Cretli Admin lista telefonów pokazuje identyfikatory kluczy. Porównaj początek identyfikatora z kodem wyświetlonym przy parowaniu. Wybierz „Cofnij dostęp” przy właściwym kluczu i potwierdź kluczem dostępu. Wycofanie unieważnia także rozpoczęte podpisy tego telefonu. Historia pokazuje metodę podpisu, jeśli usługa ją przekazała. Etykieta aplikacji oznacza podpis kluczem telefonu, bez informacji o rodzaju biometrii.

Aplikacja Android sprawdza oczekujące żądania co 15 sekund i po powrocie do aplikacji. Włącz powiadomienia i zdarzenia uprawnień. Gdy Android uśpi aplikację, alert może się opóźnić. Dotknięcie otwiera czat. Podpis nadal wymaga sprawdzenia treści i osobnej zgody.

Broker ufa zarejestrowanemu kluczowi i aplikacji, która wymaga biometrii przy każdym użyciu. Nie sprawdza sprzętowej atestacji telefonu. Używaj zaufanego wydania aplikacji. Każda osoba z silną biometrią zarejestrowaną na urządzeniu może mieć dostęp do podpisu. Po utracie telefonu usuń odpowiadający mu plik `/var/lib/cretli-admin/credentials/<SHA-256>.phone` z zaufanej konsoli administratora. Pełny identyfikator jest w dzienniku `audit.jsonl` w zdarzeniu `key-added` z akcją `phone`. Opcja instalatora `--reset-pairing` wycofuje również klucze telefonów.

## Instalacja i parowanie

1. W lokalnym terminalu wykonaj poniższe polecenia. Nie wysyłaj do czatu kodu parowania, hasła ani zawartości prywatnych plików.

```bash
cd ~/www/cretli/admin
sha256sum -c SHA256SUMS
sudo apt install python3-fido2 avahi-utils
sudo ./install.sh --cretli-origin https://your-pc:3011 --lan-address 192.0.2.10
```

Oba parametry są wymagane przy każdej instalacji (także z `--reset-pairing` i `--trust-release-key`). `--cretli-origin` to dokładny adres Cretli w przeglądarce, `--lan-address` to adres IPv4 tego komputera. Konto i UID instalator bierze z `sudo`. Wartości trafiają do `/usr/local/lib/cretli-admin/site.json` i `mdns.env`; bez poprawnego `site.json` usługi nie startują. Żeby Cretli pokazywał potwierdzenie w ramce, ustaw serwerowi Cretli zmienną `CRETLI_ADMIN_PARENT_ORIGIN` na tę samą wartość co `--cretli-origin`; bez niej potwierdzenie otwiera się w osobnej karcie.

**Ta wersja wymaga instalacji przez `sudo ./install.sh`.** Podpisana aktualizacja nie dostarcza `site.json`, `update.py` ani `cadmin`, więc wysłana przez `admin_update` zostanie automatycznie wycofana.

2. Instalator zapisuje pliki wykonywalne roota poza repozytorium i uruchamia usługi. Generuje dedykowany certyfikat serwera na 365 dni i usuwa klucz podpisujący CA. Przenieś wyłącznie publiczny plik /usr/local/lib/cretli-admin/cretli-admin-ca.crt na urządzenie zatwierdzające zaufanym kanałem. Porównaj odcisk SHA-256 z lokalnym terminalem przed importem. Dodanie CA zmienia zaufanie urządzenia. Jeśli to możliwe, ogranicz import do jednego profilu przeglądarki. Nie omijaj ostrzeżeń TLS.
3. W Cretli otwórz **Ustawienia → Połączenie → LAN → Administracja systemem**. Po wygenerowaniu kodu wybierz „Sprawdź ponownie” i w ciągu 10 minut wpisz jednorazowy kod z terminala. Zarejestruj pierwszy klucz dostępu (Cretli Admin obsługuje do 8 kluczy). Jeśli przeglądarka blokuje rejestrację w ramce, wybierz „Otwórz parowanie w osobnej karcie”. Kolejne klucze (np. Bitwarden, zapasowy telefon) możesz dodać w tym samym panelu lub na `https://cretli-admin.local:9443/` przyciskiem „Dodaj kolejny klucz dostępu” (po potwierdzeniu istniejącym kluczem) albo z terminala opcją `--add-key`. Przycisk „Przetestuj klucz” sprawdza jednorazowy podpis w osobnym trybie bez uruchamiania polecenia. Po aktualizacji zachowaj istniejące parowanie. Ponowna instalacja przed rejestracją odświeża kod. Po rejestracji instalator zachowuje klucze. Jeżeli nazwa nie działa, sprawdź mDNS i lokalny DNS. Adres IP nie zastępuje domeny klucza.
4. Odśwież Cretli i poproś o odczyt SMART przez admin_request z akcją smart_970. Porównaj ID karty, czat i operację na stronie potwierdzenia. Dopiero wtedy użyj klucza dostępu. W czacie wynik pobiera admin_status. Po przerwaniu połączenia sprawdź dziennik przed powtórzeniem zmiany.

## Ujawnienie kodu albo utrata klucza

Zatrzymaj obie usługi w lokalnej Konsoli poleceniem `sudo systemctl stop cretli-admin-web.service cretli-admin.service`. Z katalogu instalatora wykonaj `sudo ./install.sh --cretli-origin https://your-pc:3011 --lan-address 192.0.2.10 --reset-pairing`. Ta opcja usuwa stary kod i wycofuje dotychczasową rejestrację, zachowując certyfikat serwera oraz dziennik. Sprawdź dziennik, jeśli wykryto wcześniejszą rejestrację. Po teście mDNS i HTTPS naciśnij Enter, żeby zobaczyć nowy kod na osobnym ekranie. Po wpisaniu go w przeglądarce ponownie naciśnij Enter w Konsoli. Kod pojawi się tylko lokalnie. Nie udostępniaj zrzutu ekranu.

## Polecenia powłoki: `cadmin`

```bash
cadmin 'apt-get -y upgrade'        # jeden argument trafia do bash bez zmian
cadmin apt-get -y install htop     # argumenty są cytowane osobno
cadmin --script ./naprawa.sh       # treść pliku
```

`cadmin` wypisuje dokładnie wysłaną treść, katalog, identyfikator, SHA-256 i link (z kodem QR, jeśli jest `qrencode`). Otwórz link w osobnej karcie (lub dla żądań z czatu przez `admin_shell` — potwierdź w widżecie `admin_run` z osadzoną ramką `/embed`), porównaj SHA-256 i całą treść, przewiń do końca i potwierdź kluczem dostępu. Na zgodę jest 300 sekund. Wynik (ostatnie 64 KiB wyjścia i błędów) pojawia się w terminalu (albo w `admin_status` w czacie), a `cadmin` kończy się kodem wyjścia polecenia; 124 oznacza przekroczony limit 900 sekund (także po Ctrl+C) bez potwierdzonego zatrzymania, więc polecenie może nadal działać, 126 odmowę, wygaśnięcie, anulowanie (Ctrl+C) albo zmieniony katalog, 2 błędne wywołanie.

Ograniczenia:

- Polecenie działa jako root w osobnej jednostce systemd `cretli-admin-shell-<id>`, poza piaskownicą brokera. Po zakończeniu `bash`, po limicie lub anulowaniu cała grupa procesów jest zabijana, także procesy w tle.
- Brak wejścia (`stdin` = `/dev/null`), więc używaj trybów nieinteraktywnych (`apt-get -y`). Tylko drukowalne ASCII, tabulator i nowa linia. Polecenie do 4096 znaków, skrypt do 16384. Skrypt uruchamia `bash`; linia `#!` jest pomijana.
- Jedno wykonanie naraz.
- Polecenia odwołujące się do plików zapisywalnych przez Twoje konto (poza treścią `--script`, którą broker kopiuje przy żądaniu) mogą się zmienić po zgodzie.
- Ekran pokazuje katalog między znakami «» z podświetlonymi spacjami. SHA-256 obejmuje tylko treść polecenia lub skryptu; katalog porównaj osobno.
- Dopóki broker nie potwierdzi, że jednostka polecenia się zakończyła, odrzuca zgodę na każdą kolejną operację roota (polecenie powłoki, stałą akcję i `admin_update`), także gdy `cadmin` dostał już wynik (np. 124); restart brokera gubi to śledzenie. Po Ctrl+C `cadmin` czeka na rzeczywisty wynik: kod polecenia, jeśli zdążyło się zakończyć, 126 po zatrzymaniu albo 124 po limicie (zatrzymanie niepotwierdzone).
- Kontrola katalogu: polecenie rusza tylko w katalogu osiągniętym dokładnie pokazaną ścieżką bez symlinków. Identyfikator katalogu pochodzi od `cadmin`, więc wykrywa przypadkową podmianę, nie celowy atak.
- Proces znający token może unieważnić wyzwanie ponownym otwarciem potwierdzenia (tylko odmowa usługi).
- Restart brokera w trakcie gubi śledzenie i pliki zadania: `cadmin` dostaje odmowę (126), jednostka działa dalej do końca lub limitu, a jej kod i powód widać tylko w `journalctl -u cretli-admin-shell-<id>`; treści wyniku nie ma.
- `audit.jsonl` zapisuje dla polecenia czat, katalog, SHA-256, pełne polecenie (skrypt tylko skrótem) i zdarzenia, bez wyniku.

Test po instalacji (wykonuje właściciel). Uruchom z katalogu w swoim `/home` i drugi raz z `cd "$(mktemp -d)"`:

```bash
cadmin 'id -u; pwd; setsid sleep 10000 & sleep 1'
```

Oczekiwane: `0`, ten sam katalog i kod 0. Potem `systemctl list-units 'cretli-admin-shell-*'` jest puste, a `pgrep -af 'sleep 10000'` nic nie zwraca.

## Dostępne operacje

- smart_970 odczytuje dziennik błędów jedynego wykrytego dysku Samsung SSD 970 EVO 500GB. Zmiana numeru kontrolera lub numeru seryjnego między żądaniem i wykonaniem blokuje odczyt.
- swap_16g zmienia wyłącznie aktywny, nieużywany plik /swapfile z 512 MiB na 16 GiB. Używa zainstalowanej kopii skryptu.
- trim_root uruchamia fstrim dla /.
- thermald_restart ponownie uruchamia thermald.
- install_sysbench uruchamia stałą jednostkę instalującą sysbench z zależnościami przez APT, bez pakietów zalecanych i bez usuwania pakietów. Źródła APT i skrypty pakietów muszą być zaufane.
- apt_clean usuwa archiwa pobranych pakietów z pamięci podręcznej APT.
- admin_update instaluje podpisane wydanie Cretli Admin po osobnej zgodzie właściciela.

Operacje z tej listy (dostępne dla agentów przez `admin_request`) nie przyjmują argumentów. Dowolne polecenia i skrypty przyjmują `admin_shell` (z widżetem `admin_run` w czacie) oraz `cadmin` w terminalu; `admin_request` nie ma takiej akcji. Nowe stałe operacje wymagają przeglądu i instalacji kolejnej wersji przez właściciela.

## Diagnostyka i zatrzymanie

```bash
systemctl status cretli-admin{,-web,-mdns}.service
sudo tail -20 /var/lib/cretli-admin/audit.jsonl
```

Dziennik obejmuje żądania, anulowania, wygaśnięcia i wyniki, bez treści odpowiedzi WebAuthn. Wynik w Cretli można pobrać przez 10 minut po zakończeniu. Restart Cretli przerywa automatyczne odbieranie wyniku. Już otwarte potwierdzenie może pozostać ważne do upływu terminu. Przed zatrzymaniem usług poczekaj na koniec aktywnej operacji.

```bash
sudo systemctl disable --now cretli-admin-web.service cretli-admin.service
sudo systemctl stop cretli-admin-mdns.service
```

Usuń zaufanie do CA na urządzeniach po wycofaniu usługi. Certyfikat nie odnawia się sam. Przy zmianie certyfikatu lub utracie klucza dostęp odzyskuje administrator lokalny. Nie usuwaj dziennika ani kluczy podczas działania usług.

## Aktualizacje zatwierdzane z telefonu

### Pierwsza konfiguracja

Na osobnym zaufanym urządzeniu z OpenSSL 3 wygeneruj klucz wydawcy. Zachowaj zaszyfrowany klucz prywatny i jego kopię poza komputerem Cretli. Ten klucz pozwala podpisywać kod uruchamiany jako root. Klucz dostępu telefonu służy do zatwierdzania pojedynczej instalacji.

```bash
umask 077
openssl genpkey -algorithm ED25519 -aes-256-cbc -out release.key
openssl pkey -in release.key -pubout -out release.pub
sha256sum release.pub
```

Skopiuj tylko plik publiczny `release.pub` do `~/www/cretli/admin/`. Po przeglądzie instalatora i źródeł wykonaj na Kubuntu poniższe polecenia. Wprowadź 64 znaki skrótu z urządzenia podpisującego. Instalator sprawdza dokładnie te bajty, zachowuje certyfikat, zarejestrowany klucz dostępu i licznik wersji. Ta sama procedura pozwala zmienić klucz wydawcy. Zwykła instalacja zachowuje dotychczasowy klucz wydawcy.

```bash
cd ~/www/cretli/admin
sha256sum -c SHA256SUMS
read -r -p 'SHA-256 pliku release.pub z urządzenia podpisującego > ' fingerprint
sudo ./install.sh --cretli-origin https://your-pc:3011 --lan-address 192.0.2.10 --trust-release-key "$fingerprint"
```

Po wgraniu nowego kodu MCP jednorazowo uruchom ponownie Cretli po zakończeniu bieżących zadań. Sprawdź dostępność akcji `admin_update` w `admin_request`.

### Kolejne wydania

1. Na zaufanym urządzeniu przejrzyj skrypt podpisujący `release.py` oraz cztery pliki wydania w osobnym katalogu. Są to `broker.py`, `gateway.py`, `confirm.html` i `swap-16g.sh`. Wydanie może zmienić zachowanie całego brokera, także przyszłe kontrole zgód. Nie podpisuj automatycznie zmian dostarczonych przez agenta.
2. Uruchom w tym katalogu `python3 -I release.py 1 /bezpieczne/miejsce/release.key`. Zwiększaj numer przy każdym wydaniu. Zachowaj wyświetlony SHA-256 podpisanej treści do porównania na telefonie. Skrót dotyczy treści JSON przed dodaniem podpisu i kodowaniem Base64. Plik wynikowy ma limit 60 000 bajtów. Skrypt nie nadpisuje istniejącego pliku.
3. Dostarcz `release.signed` do `~/www/cretli/admin/`. Poproś w czacie o aktualizację Cretli Admin przez `admin_request` z akcją `admin_update`. Broker sprawdzi podpis i rosnący numer wydania. Poczekaj na zakończenie innych operacji Admin.
4. W ciągu dwóch minut otwórz kartę zgody na sparowanym urządzeniu. Porównaj numer, skrót z urządzenia podpisującego i identyfikator żądania na stronie Admin. Potwierdź jednorazowo kluczem dostępu. Przy rozbieżności odmów.
5. Cretli sprawdza wynik przez `admin_status`. Podczas restartu usług Admin ponawia tylko odczyt stanu. Odzyskiwanie po restarcie głównego serwera opisuje sekcja „Restart serwera Cretli”. Przy nieznanym wyniku sprawdź dziennik przed kolejną próbą.

### Odzyskiwanie

Usługa ponownie sprawdza podpis i skrót, zapisuje kopię w `/var/lib/cretli-admin/previous/`, wymienia pliki i sprawdza odpowiedź brokera oraz HTTPS. Przy błędzie próbuje przywrócić poprzednie pliki. To test dostępności. Nie cofa skutków działania nowego kodu. Wymiana czterech plików nie jest jedną transakcją. Po zaniku zasilania lub błędzie przywracania sprawdź lokalnie stan usług i dziennik.

```bash
systemctl status cretli-admin-update.service cretli-admin.service cretli-admin-web.service
sudo journalctl -u cretli-admin-update.service -n 50
sudo tail /var/lib/cretli-admin/audit.jsonl
```

Jeżeli operacja została przerwana, po zatrzymaniu aktualizatora zainstaluj lokalnie sprawdzony komplet plików przez `sudo ./install.sh` z parametrami jak przy instalacji. Instalator archiwizuje poprzedni stan operacji. Po ręcznej instalacji licznik obejmuje wyłącznie udane wydania instalowane przez widżet. Aktualizacje samego mechanizmu `update.py`, jednostek systemd, klucza wydawcy i instalatora wymagają lokalnej administracji.

## Potwierdzanie w widżecie

Otwórz Cretli bezpośrednio pod adresem z `--cretli-origin` (np. https://your-pc:3011) w przeglądarce ufającej obu certyfikatom. Wybierz „Sprawdź i potwierdź”. W ramce porównaj operację, identyfikator i czat. Naciśnij przycisk potwierdzenia kluczem dostępu. Odmowa i limit dwóch minut działają jak wcześniej. Wynik wykonania zwraca admin_status w czacie. Samo otwarcie ramki nie udziela zgody.

Ramka /embed służy do zatwierdzania poleceń, a /setup do zarządzania kluczami i potwierdzania parowania telefonu. Cretli przekazuje jednorazowe żądanie przez postMessage do ustalonego adresu Admin. Broker wymaga podpisanego crossOrigin i topOrigin dla ramki. Przeglądarki bez topOrigin wymagają osobnej karty. Przełączenie na kartę rozpoczyna nowe wyzwanie dla tego samego żądania. Poprzednie wyzwanie traci ważność.

Strona nadrzędna kontroluje położenie i widoczność ramki. Jeśli nie ufasz interfejsowi Cretli albo chcesz sprawdzić adres przed zatwierdzeniem, wybierz „Otwórz w osobnej karcie” i zweryfikuj https://cretli-admin.local:9443. Nie omijaj ostrzeżeń certyfikatu. Przy zmianie adresu Cretli uruchom instalator z nowym `--cretli-origin` i ustaw taką samą wartość `CRETLI_ADMIN_PARENT_ORIGIN`.

Test z wirtualnym kluczem uruchom z katalogu głównego Cretli poleceniem `node admin/test-frame.mjs`. Wymaga Chrome. Testy brokera, bramki, aktualizacji i `cadmin`: `cd admin && python3 -m unittest test_broker test_gateway test_update test_cadmin`. Test przechwytuje ruch do obu usług i używa fikcyjnego żądania.
