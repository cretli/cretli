# Jedna strona, trzy wersje Cretli

Chciałem dopisać kilka zdań o tym, co ostatnio zrobiliśmy. Utknąłem na pierwszym pytaniu. Którą wersję widzi ktoś, kto dziś wchodzi na stronę?

W stopce na serwerze znalazłem **0.4.0**. W pliku HTML w repozytorium było **0.7.0**. Tymczasem dwa dni wcześniej ukazała się **0.8.0**. Gdybym zaczął od poprawienia stopki, pewnie zamknąłbym temat w minutę. I przy kolejnym wydaniu miałbym tę samą zagadkę.

## Co właściwie sprawdza zielony test?

Generator bierze numer wersji z `package.json`. Uruchomiłem `npm run docs:check` i dostałem dokładnie dwa zaległe pliki. To strona główna po polsku i po angielsku. Po przebudowaniu obie miały już dobry numer.

Tyle że na serwerze był jeszcze inny układ strony. Test porównuje wynik generatora z plikami na dysku. Można go przejść, a czytelnik dalej będzie oglądał wrześniową wersję.

## Czego nie chcę wysłać razem z wpisem

Przy okazji zajrzałem do instrukcji publikacji. Kazała wysłać cały katalog. Dziś obok stron leży tam instrukcja wdrożenia. Jutro ktoś może zostawić roboczy zrzut ekranu. Wystarczy nazwa projektu w rogu, żeby pokazać za dużo.

Dlatego paczkę składamy od zera. Wpis musi trafić na listę publikacji, a podmiana obrazka zmienia jego sumę kontrolną. To ostatnie mówi tylko, że obraz jest inny. Nadal trzeba go obejrzeć.

Przy następnym wydaniu zostawiam sobie jeszcze jeden krok. Po wdrożeniu otworzę publiczną stronę na telefonie, sprawdzę numer w stopce i spróbuję stamtąd dotrzeć do najnowszego wpisu. Właśnie tego zabrakło mi na początku.
