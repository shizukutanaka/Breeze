# Breeze Messenger

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](../../LICENSE)

**Más nyelven olvasás**: [日本語](../../README.md) · [English](README-en.md) · [中文（简体）](README-zh-CN.md) · [中文（繁體）](README-zh-TW.md) · [Español](README-es.md) · [Français](README-fr.md) · [Deutsch](README-de.md) · [Italiano](README-it.md) · [Português (Brasil)](README-pt-BR.md) · [Русский](README-ru.md) · [Українська](README-uk.md) · [Polski](README-pl.md) · [Nederlands](README-nl.md) · [Svenska](README-sv.md) · [Norsk](README-nb.md) · [Dansk](README-da.md) · [Suomi](README-fi.md) · [Čeština](README-cs.md) · Magyar (ez az oldal) · [Română](README-ro.md) · [Ελληνικά](README-el.md) · [Türkçe](README-tr.md) · [العربية](README-ar.md) · [فارسی](README-fa.md) · [עברית](README-he.md) · [हिन्दी](README-hi.md) · [বাংলা](README-bn.md) · [اردو](README-ur.md) · [ਪੰਜਾਬੀ](README-pa.md) · [தமிழ்](README-ta.md) · [తెలుగు](README-te.md) · [മലയാളം](README-ml.md) · [Bahasa Indonesia](README-id.md) · [Bahasa Melayu](README-ms.md) · [Tiếng Việt](README-vi.md) · [ไทย](README-th.md) · [မြန်မာ](README-my.md) · [ខ្មែរ](README-km.md) · [한국어](README-ko.md) · [Filipino](README-tl.md) · [Kiswahili](README-sw.md) · [Hausa](README-ha.md) · [Yorùbá](README-yo.md) · [Igbo](README-ig.md) · [አማርኛ](README-am.md) · [ქართული](README-ka.md) · [Azərbaycan](README-az.md) · [Қазақша](README-kk.md) · [Oʻzbek](README-uz.md) · [Српски](README-sr.md) · [Hrvatski](README-hr.md)

**Telefonszám és regisztráció nélkül használható, titkosított üzenetküldő.**
A beszélgetések tartalmát csak a küldő és a fogadó olvashatja. Még az útközben továbbító szerver sem.
Minden funkció ingyenes, és nincsenek hirdetések.

Ez nem egy weboldal, hanem telepítve használható szoftver (Windows / Mac / Linux / Android / iPhone / böngésző).

![Breeze Messenger screenshot — the main window right after creating an identity](../images/screenshot.png)

## A használathoz a saját szerverére kell telepítenie

A Breeze-nek nincs „üzemeltető vállalati szervere”. **A használatához Önnek kell tárhelyet (szervert) biztosítania, és oda kell telepítenie a Breeze-t. Ez a hivatalos használati mód.**

- A szokásos beállítás a Cloudflare-t használja, ezért **Cloudflare-fiók szükséges hozzá**. Az eljárás a [telepítési útmutatóban](SELF_HOSTING-hu.md) található (a többnyelvű változatok az útmutató elején választhatók).
- Az alkalmazást (Windows / Mac / Linux / Android / iPhone) a [letöltési oldalról](https://github.com/shizukutanaka/Breeze/releases/latest) szerezheti be, és a saját szerveréhez csatlakozva használhatja.

A részletes használati leírás a [kézikönyvben](MANUAL-hu.md) található (a többnyelvű változatok a kézikönyv elején választhatók).

## Használat (3 lépés)

1. Nyissa meg a Breeze-t. A névmezőben már ott van egy Önnek létrehozott név — csak nyomja meg a „Kezdés” gombot, és kész is (a nevet előtte szerkesztheti. Sem regisztráció, sem telefonszám). Ebben a pillanatban egy „kulcs” jön létre az eszközében, és az a kulcs lesz az Ön azonosítója. Automatikusan létrejön egy ID is (az @alias nevet később a profiljában állíthatja be).
2. Csatlakozzon egy szerverhez. Ha a saját szerverén futó Breeze-t nyitotta meg, az a szerver úgy kerül használatra, ahogy van. Ha megjelenik a „Szerver szükséges” képernyő, válassza a „Saját szerver hozzáadása” lehetőséget, és illessze be az üzemeltetőtől kapott kapcsolati karakterláncot (vagy olvassa be annak QR-kódját) — a rendszer automatikusan teszteli, és csak akkor adja hozzá, ha kapcsolódik. A közelben lévő emberekkel való beszélgetéshez a „Szerver indítása ezen az eszközön” lehetőséget is választhatja.
3. Adja át a saját azonosítóját vagy QR-kódját annak, akivel beszélni szeretne. Ha a másik fél is megnyitotta az alkalmazást, közvetlenül kapcsolódhatnak és beszélgethetnek. Ha a másik fél nem nyitotta meg, az üzenet titkosítva a „letéti dobozban” marad, és akkor kézbesül, amikor megnyitja. A letéti dobozt továbbító szerver nem tudja elolvasni a tartalmat. A kézbesítetlen levelek legfeljebb 7 nap után automatikusan törlődnek.

## Ígéretek (amit nem teszünk)

- **Nem jelenítünk meg hirdetéseket.** Sem az alkalmazásban, sem sehol máshol.
- **Nem követjük nyomon.** Nincs használatelemzés, hirdetési mechanizmus és adatkereskedelem.
- **A készítő nem rendelkezik a felhasználók adataival.** A szerver oldalon egyáltalán nincs fióklista. A személyazonosság kizárólag az Ön eszközén lévő kulcs.
- **A beszélgetések eszközök között titkosítottak.** A szerver csak olvashatatlan borítékokat kezel.

Az őszinteség kedvéért a határokat is leírjuk. A kézbesítés érdekében a szerveren rövid ideig tartó tárolás történik (a kézbesítetlen borítékok legfeljebb 7 napig, a kapcsolódási jelek 5 percig, a cím- és eszköznyilvántartás 90 napig, a csoportinformációk és az értesítési feliratkozások 30 napig; mindegyik automatikusan törlődik, és a tartalom nem olvasható). A felhőbe történő biztonsági mentés alapértelmezés szerint ki van kapcsolva. Ha a saját szerverére telepíti, ez a tárolás is az Ön kezelése alá kerül.

## Amire képes

- Egyéni beszélgetések és csoportos beszélgetések (legfeljebb 1 000 fő)
- Hanghívások és videohívások (csoportos hívások legfeljebb 8 főig)
- Híváselőzmény (csak ezen az eszközön marad meg: csak a másik fél, az irány, az időpont és a hívás időtartama — semmi abból, ami elhangzott. Soha nem kerül elküldésre sem szerverre, sem a másik félnek)
- Fájlküldés (egyéni beszélgetésben legfeljebb 50 MB. Csoportban is küldhető, de ott kisebb a méretkorlát.)
- Több eszköz és több fiók külön használata (például munkahelyi és magán; az eszközök és a fiókok száma is ingyenes és korlátlan)
- Automatikus biztonsági mentés (amikor valami megváltozik, a titkosított biztonsági mentés automatikusan a saját szerverére kerül. Új eszközön, a személyazonosság visszaállítása után a rendszer automatikusan megtalálja a biztonsági mentést, és felajánlja Önnek. A beállítások az új eszközre való átköltözésben is útmutatást adnak)
- Minden névjegyhez saját maga által választott név (minden névjegyet átnevezhet; ez csak ezen az eszközön tárolódik. Azt is kiválaszthatja, hogy megjelenjen-e a név, amelyet az egyes névjegyek maguknak beállítottak)
- 108 nyelv (angol plusz 107 nyelvi fájl), automatikusan kiválasztva az eszköz nyelvéhez igazodva
- Fotóval ellátott profil, matricák, helymegosztás
- Parancsok használata, például `/help` (71 féle)
- Az akkumulátorhoz igazodó energiamódok (automatikus / normál / energiatakarékos / vészhelyzeti). Ahogy merül az akkumulátor, a kézbesítési ellenőrzések ritkulnak, hogy az akkumulátor tovább tartson. Védelem katasztrófákra és más olyan helyzetekre, amikor nem tud tölteni
- Biztonsági bejelentés (biztonsági körüzenet): az oldalsáv „Biztonsági bejelentés” pontjából küldje el a „Biztonságban vagyok” vagy a „Segítségre van szükségem” üzenetet minden kapcsolatának egyszerre. Helyadat nem csatolódik. A fogadó fél egy érintéssel visszaigazolhat, és a kapcsolatlistán 24 órán át biztonsági jelzés marad
- Alsó fülek telefonon (Csevegések / Hívások / Névjegyek / Saját kártyám / Beállítások. Hogy mely fülek jelenjenek meg, a beállításokban választható ki)
- Jól olvasható képernyők (figyelem a színkontrasztra, a szövegméretre és a csak billentyűzettel történő kezelésre)

## Miben különbözik a többi üzenetküldőtől

| | Breeze | A legtöbb üzenetküldő |
|---|--------|--------|
| Regisztráció | Nem szükséges (a személyazonosság az eszközön lévő kulcs) | Telefonszám szükséges |
| Szerver | Nem tudja olvasni a tartalmat | Az üzemeltető vállalatba vetett bizalomra épül |
| Saját szerverre telepítés | Előfeltétel (telepítve használandó) | Nem lehetséges |
| A tartalom nyilvánossága | Minden nyilvános (MIT licenc) | Sok a nem nyilvános |
| Az adatok helye | Az Ön eszközén belül | Az üzemeltető vállalat szerverén |

A Signal és a LINE részletes összehasonlítása az [összehasonlító oldalon (angolul)](../COMPARISON.md) található. A Breeze minden állításához tartozik egy-egy „ellenőrzési mód”, és azt is nyíltan leírjuk, amiben a Breeze alulmarad (például a felhasználók száma, vagy hogy nem esett át külső auditon).

## A saját szerveres telepítés költsége

A Breeze a Cloudflare ingyenes keretén belül fut. Bankkártya sem kell hozzá.

| Tétel | Ingyenes keret | Fizetős esetben |
|-----------|-----------|-------------|
| Tárhely | Cloudflare Pages (ingyenes) | — |
| Feldolgozás | Naponta legfeljebb 100 000 alkalom | Havonta legfeljebb 10 000 000 alkalom |
| Tárolás | Naponta olvasás legfeljebb 100 000, írás legfeljebb 1 000 alkalom | Havonta olvasás legfeljebb 10 000 000, írás legfeljebb 1 000 000 alkalom |
| Hívásátirányítás | 20 GB-ig ingyenes | GB-onként 0,05 dollár |
| Egyedi domain | Nem szükséges (ingyenes cím jár hozzá) | Évi 10 dollár |
| **Összesen** | **Havi 0 dollár** (könnyű használat mellett körülbelül 20–40 főig) | **Havi 5 dollártól** (könnyű használat mellett körülbelül 100 fős nagyságrend; 1 000 fős nagyságrendnél a használattól függően havi 34–222 dollár) |

A költségek nagyobb lépték melletti alakulásáról és arról, hogy „miért nem kell egyetlen üzemeltetőnek az összes költséget viselnie”, a [költségekről és fenntarthatóságról szóló írás (angolul)](../SUSTAINABILITY.md) szól, az alapul szolgáló számítások pedig a [költségmodellben (angolul)](../COST_MODEL.md) találhatók.

A telepítés ezzel az egyetlen paranccsal kezdődik (részletek: [telepítési útmutató](SELF_HOSTING-hu.md)).

```bash
wrangler pages deploy . --project-name=breeze
```

## Műszaki részletek (fejlesztőknek)

### A titkosítás módszerei

| Szerep | Módszer |
|-------|-----------|
| Kulcscsere | X25519 (tartalék: P-256) |
| Aláírás | Ed25519 (tartalék: HMAC-SHA256) |
| Titkosítás | AES-256-GCM |
| Kulcslevezetés | HKDF-SHA256 |
| A beszélgetési kulcs megújítása | Double Ratchet (ugyanaz a módszer, mint a Signal esetében) |
| Csoportkulcs | Sender Key |
| A küldő elrejtése a közvetítő elől | Sealed Sender |

A tervezés mérvadó dokumentuma a [SPEC.md specifikáció](../../SPEC.md), a gyengeségek bejelentésének helye és az irányelvek pedig a [SECURITY.md](../../SECURITY.md) dokumentumban találhatók.

### Tesztek és minőségellenőrzés

```bash
npm ci            # 開発用の道具を入れる
npm test          # テストを実行する
./validate.sh     # 品質チェック（構文・安全性・言語・方式の準拠など7分野）
./build.sh zip    # 配布用ZIPを作る
```

### Részvétel a fejlesztésben

A folyamat és a szabályok a [CONTRIBUTING.md](../../CONTRIBUTING.md) dokumentumban találhatók.
Hibajelentés az [Issues oldalon](https://github.com/shizukutanaka/Breeze/issues) tehető. A magatartási kódex a [CODE_OF_CONDUCT.md](../../CODE_OF_CONDUCT.md).

## English

Breeze is an end-to-end encrypted messenger with no phone number, no registration, and no ads — every feature is free. There is no company server: to use Breeze, you host it on your own server and connect the apps to it. Your identity is a key pair on your device; relays handle only sealed envelopes they cannot read. Full text in English: [README-en.md](README-en.md). The full, sourced comparison against Signal and LINE — including where Breeze loses — is in [../COMPARISON.md](../COMPARISON.md).

## Licenc

MIT — a [LICENSE](../../LICENSE) szerint szabadon használható, módosítható és terjeszthető.
