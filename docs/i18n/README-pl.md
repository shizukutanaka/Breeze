# Breeze Messenger

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](../../LICENSE)

**Czytaj w innym języku**: [日本語](../../README.md) · [English](README-en.md) · [中文（简体）](README-zh-CN.md) · [中文（繁體）](README-zh-TW.md) · [Español](README-es.md) · [Français](README-fr.md) · [Deutsch](README-de.md) · [Italiano](README-it.md) · [Português (Brasil)](README-pt-BR.md) · [Русский](README-ru.md) · [Українська](README-uk.md) · Polski (ta strona) · [Nederlands](README-nl.md) · [Svenska](README-sv.md) · [Norsk](README-nb.md) · [Dansk](README-da.md) · [Suomi](README-fi.md) · [Čeština](README-cs.md) · [Magyar](README-hu.md) · [Română](README-ro.md) · [Ελληνικά](README-el.md) · [Türkçe](README-tr.md) · [العربية](README-ar.md) · [فارسی](README-fa.md) · [עברית](README-he.md) · [हिन्दी](README-hi.md) · [বাংলা](README-bn.md) · [اردو](README-ur.md) · [ਪੰਜਾਬੀ](README-pa.md) · [தமிழ்](README-ta.md) · [తెలుగు](README-te.md) · [മലയാളം](README-ml.md) · [Bahasa Indonesia](README-id.md) · [Bahasa Melayu](README-ms.md) · [Tiếng Việt](README-vi.md) · [ไทย](README-th.md) · [မြန်မာ](README-my.md) · [ខ្មែរ](README-km.md) · [한국어](README-ko.md) · [Filipino](README-tl.md) · [Kiswahili](README-sw.md) · [Hausa](README-ha.md) · [Yorùbá](README-yo.md) · [Igbo](README-ig.md) · [አማርኛ](README-am.md) · [ქართული](README-ka.md) · [Azərbaycan](README-az.md) · [Қазақша](README-kk.md) · [Oʻzbek](README-uz.md) · [Српски](README-sr.md) · [Hrvatski](README-hr.md)

**Szyfrowany komunikator, który nie wymaga numeru telefonu ani rejestracji.**
Treść rozmów mogą odczytać tylko nadawca i odbiorca. Nawet serwer, który je przenosi, nie może ich odczytać.
Wszystkie funkcje są bezpłatne i nie ma reklam.

To nie jest strona internetowa, lecz oprogramowanie do zainstalowania i używania (Windows / Mac / Linux / Android / iPhone / przeglądarka).

![Zrzut ekranu Breeze Messenger — okno główne tuż po utworzeniu tożsamości](../images/screenshot.png)

## Aby z niego korzystać, stawiasz go na własnym serwerze

Breeze nie ma „serwera firmy”. **Aby z niego korzystać, sam przygotowujesz miejsce (serwer) i stawiasz na nim Breeze. To jest oficjalny sposób użycia.**

- Standardowa instalacja korzysta z Cloudflare, więc **wymagane jest konto Cloudflare**. Procedura znajduje się w [poradniku instalacji](SELF_HOSTING-pl.md) (wersje w innych językach można wybrać na początku poradnika).
- Aplikacje (Windows / Mac / Linux / Android / iPhone) pobierz ze [strony pobierania](https://github.com/shizukutanaka/Breeze/releases/latest) i połącz je z własnym serwerem.

Szczegóły użytkowania znajdują się w [instrukcji obsługi](MANUAL-pl.md) (wersje w innych językach można wybrać na początku instrukcji).

## Jak korzystać (3 kroki)

1. Otwórz Breeze. W polu nazwy jest już nazwa utworzona dla ciebie — po prostu naciśnij „Zacznij”, a wszystko będzie gotowe (nazwę możesz wcześniej edytować. Bez rejestracji, bez numeru telefonu). W tym momencie w twoim urządzeniu tworzony jest „klucz” i ten klucz staje się twoją tożsamością. Automatycznie tworzone jest też ID (nazwę @alias możesz ustawić później w swoim profilu).
2. Połącz się z serwerem. Jeśli otworzyłeś Breeze działające na twoim własnym serwerze, ten serwer jest używany tak, jak jest. Jeśli pojawi się ekran „Serwer jest wymagany”, wybierz „Dodaj swój serwer” i wklej ciąg połączenia, który otrzymałeś od operatora (lub zeskanuj jego kod QR) — zostanie on automatycznie przetestowany i dodany tylko wtedy, gdy się połączy. Aby rozmawiać z osobami w pobliżu, możesz także wybrać „Uruchom serwer na tym urządzeniu”.
3. Przekaż swój identyfikator lub kod QR osobie, z którą chcesz rozmawiać. Jeśli druga osoba też ma otwartą aplikację, łączycie się bezpośrednio i możecie rozmawiać. Jeśli nie ma otwartej aplikacji, wiadomość trafia w zaszyfrowanej postaci do „skrzynki oczekiwania” i zostaje dostarczona, gdy otworzy aplikację. Serwer, który przenosi skrzynkę oczekiwania, nie może odczytać treści. Niedostarczone listy są automatycznie usuwane najpóźniej po 7 dniach.

## Obietnice (czego nie robimy)

- **Nie wyświetlamy reklam.** Ani w aplikacji, ani nigdzie indziej.
- **Nie śledzimy.** Żadnej analizy użytkowania, mechanizmów reklamowych ani sprzedaży danych.
- **Twórca nie przechowuje danych użytkowników.** Po stronie serwera w ogóle nie ma listy kont. Tożsamością jest wyłącznie klucz wewnątrz twojego urządzenia.
- **Rozmowy są szyfrowane między urządzeniami.** Serwer ma do czynienia wyłącznie z kopertami, których nie może odczytać.

Uczciwie podajemy też zakres. Aby dostarczyć wiadomość, serwer przechowuje dane przez krótki czas (niedostarczone koperty — maksymalnie 7 dni, sygnały połączenia — 5 minut, zapisy adresów i urządzeń — 90 dni, informacje o grupach i subskrypcje powiadomień — 30 dni. Wszystko jest automatycznie usuwane, a treści nie da się odczytać). Kopia zapasowa w chmurze jest na początku wyłączona. Jeśli postawisz serwer u siebie, także to przechowywanie znajdzie się pod twoją kontrolą.

## Co potrafi

- Rozmowy jeden na jeden i rozmowy grupowe (do 1 000 osób)
- Rozmowy głosowe i wideo (rozmowy grupowe do 8 osób)
- Historia połączeń (przechowywana tylko na tym urządzeniu: tylko druga osoba, kierunek, godzina i czas trwania połączenia — nic z tego, co powiedziano. Nigdy nie jest wysyłana na serwer ani do drugiej osoby)
- Wysyłanie plików (w rozmowach jeden na jeden do 50 MB. W grupach też się da, ale limit rozmiaru jest mniejszy)
- Wiele urządzeń i wiele kont (np. służbowe i prywatne. Zarówno liczba urządzeń, jak i kont jest bezpłatna i nieograniczona)
- Automatyczna kopia zapasowa (gdy coś się zmienia, zaszyfrowana kopia zapasowa jest automatycznie zapisywana na twoim własnym serwerze. Na nowym urządzeniu, gdy odzyskasz swoją tożsamość, kopia zapasowa jest znajdowana automatycznie i ci proponowana. Ustawienia prowadzą cię też przez przejście na nowe urządzenie)
- Imię, które wybierasz dla każdego kontaktu (każdy kontakt możesz przemianować; jest przechowywane wyłącznie na tym urządzeniu. Możesz też wybrać, czy imię, które każdy kontakt ustawił dla siebie, ma być pokazywane)
- 108 języków (angielski plus 107 plików językowych), wybieranych automatycznie zgodnie z językiem twojego urządzenia
- Profil ze zdjęciem, naklejki, udostępnianie lokalizacji
- Polecenia takie jak `/help` (71 rodzajów)
- Tryby zasilania dopasowane do baterii (automatyczny / normalny / oszczędzanie energii / awaryjny). W miarę rozładowywania się baterii kontrole dostarczania są rozkładane w czasie, aby bateria wystarczała dłużej. Zabezpieczenie na wypadek katastrof i innych sytuacji, gdy nie możesz się naładować
- Zgłoszenie bezpieczeństwa (rozgłoszenie bezpieczeństwa): z pozycji „Zgłoszenie bezpieczeństwa” na pasku bocznym wyślij „U mnie wszystko w porządku” lub „Potrzebuję pomocy” do wszystkich swoich kontaktów naraz. Nie jest dołączana żadna lokalizacja. Odbiorca może potwierdzić jednym dotknięciem, a znacznik bezpieczeństwa pozostaje na liście kontaktów przez 24 godziny
- Dolne karty w telefonie (Czaty / Połączenia / Kontakty / Moja karta / Ustawienia. To, które karty są pokazywane, można wybrać w ustawieniach)
- Czytelne ekrany (dbałość o kontrast kolorów, rozmiar tekstu i obsługę wyłącznie klawiaturą)

## Różnice względem innych komunikatorów

| | Breeze | Wiele komunikatorów |
|---|--------|--------|
| Rejestracja | Niepotrzebna (tożsamością jest klucz w urządzeniu) | Wymagany numer telefonu |
| Serwer | Nie może odczytać treści | Zakłada się zaufanie do firmy prowadzącej usługę |
| Postawienie na własnym serwerze | Zakładane (to coś, co się stawia i używa) | Niemożliwe |
| Jawność kodu | Wszystko jawne (licencja MIT) | Często zamknięte |
| Miejsce danych | W twoim urządzeniu | Na serwerach firmy prowadzącej usługę |

Szczegółowe porównanie z Signal i LINE znajduje się na [stronie porównania (po angielsku)](../COMPARISON.md). Do każdego twierdzenia Breeze dołączony jest „sposób sprawdzenia”, a punkty, w których Breeze przegrywa (liczba użytkowników, brak zewnętrznego audytu itp.), również są opisane bez ukrywania.

## Koszt postawienia na własnym serwerze

Breeze działa w bezpłatnym zakresie Cloudflare. Karta kredytowa nie jest potrzebna.

| Pozycja | Bezpłatny zakres | W przypadku płatnym |
|-----------|-----------|-------------|
| Miejsce | Cloudflare Pages (bezpłatnie) | — |
| Przetwarzanie | Do 100 tysięcy dziennie | Do 10 milionów miesięcznie |
| Przechowywanie | Odczyt do 100 tysięcy dziennie, zapis do 1 tysiąca dziennie | Odczyt 10 milionów miesięcznie, zapis 1 milion miesięcznie |
| Przekazywanie rozmów | Bezpłatnie do 20 GB | 0,05 dolara za 1 GB |
| Własna domena | Niepotrzebna (dołączony jest bezpłatny adres) | 10 dolarów rocznie |
| **Razem** | **0 dolarów miesięcznie** (przy lekkim użytkowaniu — do około 20–40 osób) | **Od 5 dolarów miesięcznie** (przy lekkim użytkowaniu — skala około 100 osób. W skali 1 000 osób od 34 do 222 dolarów miesięcznie, zależnie od użytkowania) |

Jak koszt rośnie w dużej skali oraz „dlaczego jeden operator nie musi dźwigać kosztów wszystkich” — w [rozważaniach o kosztach i trwałości (po angielsku)](../SUSTAINABILITY.md), a pierwotne obliczenia — w [modelu kosztów (po angielsku)](../COST_MODEL.md).

Instalacja zaczyna się od tego jednego polecenia (szczegóły w [poradniku instalacji](SELF_HOSTING-pl.md)).

```bash
wrangler pages deploy . --project-name=breeze
```

## Szczegóły techniczne (dla programistów)

### Metody szyfrowania

| Rola | Metoda |
|-------|-----------|
| Wymiana kluczy | X25519 (zapasowa: P-256) |
| Podpis | Ed25519 (zapasowa: HMAC-SHA256) |
| Szyfrowanie | AES-256-GCM |
| Wyprowadzanie kluczy | HKDF-SHA256 |
| Odnawianie kluczy rozmowy | Double Ratchet (ta sama metoda co w Signal) |
| Klucze grupy | Sender Key |
| Ukrywanie nadawcy przed przekaźnikiem | Sealed Sender |

Wiążąca specyfikacja znajduje się w [SPEC.md](../../SPEC.md), a adres zgłaszania podatności i zasady — w [SECURITY.md](../../SECURITY.md).

### Testy i kontrole jakości

```bash
npm ci            # 開発用の道具を入れる
npm test          # テストを実行する
./validate.sh     # 品質チェック（構文・安全性・言語・方式の準拠など7分野）
./build.sh zip    # 配布用ZIPを作る
```

### Udział w rozwoju

Sposób pracy i zasady znajdują się w [CONTRIBUTING.md](../../CONTRIBUTING.md).
Zgłoszenia usterek — na [stronę Issue](https://github.com/shizukutanaka/Breeze/issues). Kodeks postępowania to [CODE_OF_CONDUCT.md](../../CODE_OF_CONDUCT.md).

## English

Breeze is an end-to-end encrypted messenger with no phone number, no registration, and no ads — every feature is free. There is no company server: to use Breeze, you host it on your own server and connect the apps to it. Your identity is a key pair on your device; relays handle only sealed envelopes they cannot read. Full text in English: [README-en.md](README-en.md). The full, sourced comparison against Signal and LINE — including where Breeze loses — is in [docs/COMPARISON.md](../COMPARISON.md).

## Licencja

MIT — jak podano w [LICENSE](../../LICENSE): można swobodnie używać, zmieniać i rozpowszechniać.
