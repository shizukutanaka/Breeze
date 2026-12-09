# Breeze Messenger

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](../../LICENSE)

**Boshqa tilda o'qish**: [日本語](../../README.md) · [English](README-en.md) · [中文（简体）](README-zh-CN.md) · [中文（繁體）](README-zh-TW.md) · [Español](README-es.md) · [Français](README-fr.md) · [Deutsch](README-de.md) · [Italiano](README-it.md) · [Português (Brasil)](README-pt-BR.md) · [Русский](README-ru.md) · [Українська](README-uk.md) · [Polski](README-pl.md) · [Nederlands](README-nl.md) · [Svenska](README-sv.md) · [Norsk](README-nb.md) · [Dansk](README-da.md) · [Suomi](README-fi.md) · [Čeština](README-cs.md) · [Magyar](README-hu.md) · [Română](README-ro.md) · [Ελληνικά](README-el.md) · [Türkçe](README-tr.md) · [العربية](README-ar.md) · [فارسی](README-fa.md) · [עברית](README-he.md) · [हिन्दी](README-hi.md) · [বাংলা](README-bn.md) · [اردو](README-ur.md) · [ਪੰਜਾਬੀ](README-pa.md) · [தமிழ்](README-ta.md) · [తెలుగు](README-te.md) · [മലയാളം](README-ml.md) · [Bahasa Indonesia](README-id.md) · [Bahasa Melayu](README-ms.md) · [Tiếng Việt](README-vi.md) · [ไทย](README-th.md) · [မြန်မာ](README-my.md) · [ខ្មែរ](README-km.md) · [한국어](README-ko.md) · [Filipino](README-tl.md) · [Kiswahili](README-sw.md) · [Hausa](README-ha.md) · [Yorùbá](README-yo.md) · [Igbo](README-ig.md) · [አማርኛ](README-am.md) · [ქართული](README-ka.md) · [Azərbaycan](README-az.md) · [Қазақша](README-kk.md) · Oʻzbek (shu sahifa) · [Српски](README-sr.md) · [Hrvatski](README-hr.md)

**Telefon raqami ham, ro'yxatdan o'tish ham kerak bo'lmagan shifrlangan messenjer.**
Suhbat mazmunini faqat yuboruvchi va qabul qiluvchi o'qiy oladi. Uni yo'lda tashuvchi server ham o'qiy olmaydi.
Barcha funksiyalar bepul va reklama yo'q.

Bu veb-sahifa emas, o'rnatib ishlatiladigan dasturiy ta'minot (Windows / Mac / Linux / Android / iPhone / brauzer).

![Breeze Messenger skrinshoti — shaxs yaratilgandan keyin darhol asosiy oyna](../images/screenshot.png)

## Ishlatish uchun uni o'z serveringizga joylashtirasiz

Breeze'da «operator kompaniya serveri» yo'q. **Ishlatish uchun joylashtirish joyini (serverni) o'zingiz tayyorlab, Breeze'ni u yerga joylashtirasiz. Rasmiy foydalanish usuli shu.**

- Standart joylashtirish Cloudflare'dan foydalanadi, shuning uchun **Cloudflare hisobi kerak**. Qadamlar [joylashtirish qo'llanmasida](SELF_HOSTING-uz.md) (boshqa tillarni qo'llanma boshidan tanlashingiz mumkin) berilgan.
- Ilovalarni (Windows / Mac / Linux / Android / iPhone) [yuklab olish sahifasidan](https://github.com/shizukutanaka/Breeze/releases/latest) olib, o'z serveringizga ulanib ishlatasiz.

Batafsil foydalanish [qo'llanmada](MANUAL-uz.md) (boshqa tillarni qo'llanma boshidan tanlashingiz mumkin) berilgan.

## Foydalanish (3 qadam)

1. Breeze-ni oching. Ism maydonida siz uchun yaratilgan ism allaqachon bor — shunchaki «Boshlash» tugmasini bossangiz bo‘ldi, tayyorsiz (ismni oldin tahrirlashingiz mumkin. Ro‘yxatdan o‘tish ham, telefon raqami ham kerak emas). Shu payt qurilmangiz ichida «kalit» yaratiladi va o‘sha kalit sizning shaxsingizga aylanadi. ID ham avtomatik yaratiladi (@alias nomini keyin profilingizda o‘rnatishingiz mumkin).
2. Serverga ulaning. O‘z serveringizda joylashtirilgan Breeze-ni ochgan bo‘lsangiz, o‘sha server boricha ishlatiladi. «Server talab qilinadi» ekrani chiqsa, «Serveringizni qo‘shing» bandini tanlang va operatordan olgan ulanish satrini qo‘ying (yoki uning QR kodini skanerlang) — u avtomatik tekshiriladi va faqat ulangandagina qo‘shiladi. Yaqin atrofdagi odamlar bilan gaplashish uchun «Bu qurilmada serverni ishga tushirish» bandini ham tanlashingiz mumkin.
3. O'z ID'ingizni yoki QR kodingizni gaplashmoqchi bo'lgan odamingizga bering. Ikkinchi tomon ham ilovani ochgan bo'lsa, to'g'ridan-to'g'ri ulanib suhbatlasha olasiz. Ochmagan bo'lsa, xat shifrlangan holda «saqlash qutisiga» qo'yiladi va u ochganda yetkaziladi. Saqlash qutisini tashuvchi server mazmunni o'qiy olmaydi. Yetkazilmagan xatlar ko'pi bilan 7 kunda avtomatik o'chiriladi.

## Va'dalar (qilmaydigan ishlarimiz)

- **Reklama ko'rsatmaymiz.** Ilova ichida ham, boshqa yerda ham.
- **Kuzatmaymiz.** Foydalanish tahlili, reklama mexanizmlari, ma'lumot sotish umuman yo'q.
- **Yaratuvchi foydalanuvchilarning ma'lumotlarini saqlamaydi.** Server tomonida hisoblar ro'yxatining o'zi yo'q. Shaxs — faqat qurilmangizdagi kalit.
- **Suhbatlar qurilmalar orasida shifrlanadi.** Server ishlaydigani — faqat o'qib bo'lmaydigan konvertlar.

Halollik uchun qamrovni ham yozamiz. Yetkazish uchun serverda qisqa muddatli saqlash bor (yetkazilmagan konvertlar ko'pi bilan 7 kun, ulanish signallari 5 daqiqa, manzil va qurilma yozuvlari 90 kun, guruh ma'lumotlari va bildirishnoma obunalari 30 kun. Hammasi avtomatik o'chiriladi va mazmun o'qilmaydi). Bulutga zaxira nusxa dastlab o'chirilgan. O'z serveringizga joylashtirsangiz, shu saqlashni ham o'z boshqaruvingiz ostiga olishingiz mumkin.

## Imkoniyatlar

- Yakkama-yakka suhbatlar va guruh suhbatlari (ko'pi bilan 1 000 kishi)
- Ovozli qo'ng'iroqlar va videoqo'ng'iroqlar (guruh qo'ng'iroqlari ko'pi bilan 8 kishi)
- Qo'ng'iroqlar tarixi (faqat shu qurilmada saqlanadi: faqat boshqa shaxs, yo'nalish, vaqt va qo'ng'iroq davomiyligi — aytilganlardan hech narsa yo'q. Hech qachon serverga yoki boshqa shaxsga yuborilmaydi)
- Fayl yuborish (yakkama-yakkada ko'pi bilan 50MB. Guruhlarda ham yuborish mumkin, lekin hajm chegarasi kichikroq)
- Bir nechta qurilma va bir nechta hisobdan foydalanish (masalan, ish va shaxsiy. Qurilmalar soni ham, hisoblar soni ham bepul va cheksiz)
- Avtomatik zaxira nusxa (biror narsa o'zgarganda, shifrlangan zaxira nusxa o'z serveringizga avtomatik saqlanadi. Yangi qurilmada shaxsingizni tiklaganingizdan keyin zaxira nusxa avtomatik topiladi va sizga taklif qilinadi. Sozlamalar yangi qurilmaga ko'chirishda ham yo'l ko'rsatadi)
- Har bir kontakt uchun o'zingiz tanlagan ism (har bir kontaktning ismini o'zgartirishingiz mumkin, u faqat shu qurilmada saqlanadi. Har bir kontakt o'zi qo'ygan ism ko'rsatilishini ham tanlashingiz mumkin)
- 108 til (ingliz tili va 107 ta til fayli), qurilmangiz tiliga mos ravishda avtomatik tanlanadi
- Suratli profil, stikerlar, joylashuvni ulashish
- `/help` kabi buyruq amallari (71 turi)
- Batareyangizga mos quvvat rejimlari (avtomatik / normal / quvvat tejash / favqulodda). Batareya kamaygan sari, batareya uzoqroq yetishi uchun yetkazishni tekshirish oralig'i uzaytiriladi. Falokatlar va quvvatlay olmaydigan boshqa paytlar uchun ehtiyot
- Xavfsizlik xabari (xavfsizlik tarqatmasi): yon paneldagi «Xavfsizlik xabari» bandi orqali barcha kontaktlaringizga birvarakayiga «Men yaxshiman» yoki «Menga yordam kerak» deb yuboring. Joylashuv ilova qilinmaydi. Qabul qiluvchi bir tegish bilan tasdiqlashi mumkin va xavfsizlik belgisi kontaktlar ro‘yxatida 24 soat qoladi
- Telefondagi pastki yorliqlar (Chatlar / Qo'ng'iroqlar / Kontaktlar / Mening kartam / Sozlamalar. Qaysi yorliqlar ko'rsatilishini sozlamalarda tanlash mumkin)
- O'qish oson ekranlar (rang kontrasti, matn o'lchami va faqat klaviatura bilan boshqarishga e'tibor)

## Boshqa messenjerlardan farqi

| | Breeze | Ko'pchilik messenjerlar |
|---|--------|--------|
| Ro'yxatdan o'tish | Kerak emas (shaxs — qurilma ichidagi kalit) | Telefon raqami kerak |
| Server | Mazmunni o'qiy olmaydi | Operator kompaniyaga ishonish shart |
| O'z serveriga joylashtirish | Asos (joylashtirib ishlatiladigan) | Mumkin emas |
| Mazmun ochiqligi | Hammasi ochiq (MIT litsenziyasi) | Ko'pincha yopiq |
| Ma'lumotlar joyi | Qurilmangiz ichida | Operator kompaniya serverida |

Signal va LINE bilan batafsil taqqoslash [taqqoslash sahifasida (ingliz tilida)](../COMPARISON.md) bor. Breeze'ning har bir da'vosiga «tekshirish usuli» ilova qilingan va Breeze ortda qoladigan jihatlar (foydalanuvchilar soni, tashqi auditdan o'tmagani va h.k.) ham yashirilmasdan yozilgan.

## O'z serveringizga joylashtirish narxi

Breeze Cloudflare'ning bepul limiti doirasida ishlaydi. Kredit karta kerak emas.

| Modda | Bepul limit | Pullik holatda |
|-----------|-----------|-------------|
| Joylashtirish joyi | Cloudflare Pages (bepul) | — |
| Qayta ishlash | Kuniga 100 ming martagacha | Oyiga 10 million martagacha |
| Saqlash | Kuniga o'qish 100 ming, yozish 1 ming martagacha | Oyiga o'qish 10 million, yozish 1 million martagacha |
| Qo'ng'iroq uzatish | 20GB gacha bepul | 1GB uchun 0,05 dollar |
| Shaxsiy domen | Kerak emas (bepul manzil beriladi) | Yiliga 10 dollar |
| **Jami** | **Oyiga 0 dollar** (yengil foydalanish bilan taxminan 20–40 kishigacha) | **Oyiga 5 dollardan** (yengil foydalanish bilan taxminan 100 kishi miqyosi. 1 000 kishi miqyosida foydalanishga qarab oyiga 34–222 dollar) |

Yirik miqyosda xarajatlar qanday o'sishi va «nega bitta operator butun xarajatni ko'tarmaydi» degan savol [xarajat va barqarorlik yondashuvi (ingliz tilida)](../SUSTAINABILITY.md) hujjatida, asos hisob-kitoblar [xarajat modelida (ingliz tilida)](../COST_MODEL.md) berilgan.

Joylashtirish shu bitta buyruqdan boshlanadi (batafsil [joylashtirish qo'llanmasida](SELF_HOSTING-uz.md)).

```bash
wrangler pages deploy . --project-name=breeze
```

## Texnik tafsilotlar (dasturchilar uchun)

### Shifrlash usullari

| Rol | Usul |
|-------|-----------|
| Kalit almashinuvi | X25519 (zaxira: P-256) |
| Imzo | Ed25519 (zaxira: HMAC-SHA256) |
| Shifrlash | AES-256-GCM |
| Kalit hosil qilish | HKDF-SHA256 |
| Suhbat kalitini yangilash | Double Ratchet (Signal bilan bir xil usul) |
| Guruh kaliti | Sender Key |
| Yuboruvchini uzatuvchidan yashirish | Sealed Sender |

Loyihaning asosiy hujjati — [SPEC.md spetsifikatsiyasi](../../SPEC.md), zaifliklarni xabar qilish manzili va siyosati [SECURITY.md](../../SECURITY.md) hujjatida.

### Testlar va sifat tekshiruvlari

```bash
npm ci            # Ishlab chiqish vositalarini o'rnating
npm test          # Testlarni bajaring
./validate.sh     # Sifat tekshiruvi (sintaksis, xavfsizlik, til, usul muvofiqligi kabi 7 soha)
./build.sh zip    # Tarqatish ZIP'ini yarating
```

### Ishlab chiqishda ishtirok

Jarayon va qoidalar [CONTRIBUTING.md](../../CONTRIBUTING.md) hujjatida.
Xatoliklar haqida xabarlar [Issue sahifasiga](https://github.com/shizukutanaka/Breeze/issues) yuboriladi. Xulq-atvor kodeksi — [CODE_OF_CONDUCT.md](../../CODE_OF_CONDUCT.md).

## English

Breeze is an end-to-end encrypted messenger with no phone number, no registration, and no ads — every feature is free. There is no company server: to use Breeze, you host it on your own server and connect the apps to it. Your identity is a key pair on your device; relays handle only sealed envelopes they cannot read. Full text in English: [README-en.md](README-en.md). The full, sourced comparison against Signal and LINE — including where Breeze loses — is in [../COMPARISON.md](../COMPARISON.md).

## Litsenziya

MIT — [LICENSE](../../LICENSE) hujjatida ko'rsatilganidek, erkin foydalaning, o'zgartiring va tarqating.
