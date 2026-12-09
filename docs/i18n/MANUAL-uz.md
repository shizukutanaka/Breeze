# Breeze qo'llanmasi

**Boshqa tilda o'qish / Read in another language**: [日本語](../MANUAL-ja.md) · [English](MANUAL-en.md) · [中文（简体）](MANUAL-zh-CN.md) · [中文（繁體）](MANUAL-zh-TW.md) · [Español](MANUAL-es.md) · [Français](MANUAL-fr.md) · [Deutsch](MANUAL-de.md) · [Italiano](MANUAL-it.md) · [Português (Brasil)](MANUAL-pt-BR.md) · [Русский](MANUAL-ru.md) · [Українська](MANUAL-uk.md) · [Polski](MANUAL-pl.md) · [Nederlands](MANUAL-nl.md) · [Svenska](MANUAL-sv.md) · [Norsk](MANUAL-nb.md) · [Dansk](MANUAL-da.md) · [Suomi](MANUAL-fi.md) · [Čeština](MANUAL-cs.md) · [Magyar](MANUAL-hu.md) · [Română](MANUAL-ro.md) · [Ελληνικά](MANUAL-el.md) · [Türkçe](MANUAL-tr.md) · [العربية](MANUAL-ar.md) · [فارسی](MANUAL-fa.md) · [עברית](MANUAL-he.md) · [हिन्दी](MANUAL-hi.md) · [বাংলা](MANUAL-bn.md) · [اردو](MANUAL-ur.md) · [ਪੰਜਾਬੀ](MANUAL-pa.md) · [தமிழ்](MANUAL-ta.md) · [తెలుగు](MANUAL-te.md) · [മലയാളം](MANUAL-ml.md) · [Bahasa Indonesia](MANUAL-id.md) · [Bahasa Melayu](MANUAL-ms.md) · [Tiếng Việt](MANUAL-vi.md) · [ไทย](MANUAL-th.md) · [မြန်မာ](MANUAL-my.md) · [ខ្មែរ](MANUAL-km.md) · [한국어](MANUAL-ko.md) · [Filipino](MANUAL-tl.md) · [Kiswahili](MANUAL-sw.md) · [Hausa](MANUAL-ha.md) · [Yorùbá](MANUAL-yo.md) · [Igbo](MANUAL-ig.md) · [አማርኛ](MANUAL-am.md) · [ქართული](MANUAL-ka.md) · [Azərbaycan](MANUAL-az.md) · [Қазақша](MANUAL-kk.md) · Oʻzbek (shu sahifa) · [Српски](MANUAL-sr.md) · [Hrvatski](MANUAL-hr.md)


Breeze — telefon raqami ham, ro'yxatdan o'tish ham kerak bo'lmagan shifrlangan messenjer.
Suhbat mazmunini faqat yuboruvchi va qabul qiluvchi o'qiy oladi. Uni yo'lda tashuvchi server ham o'qiy olmaydi.
Barcha funksiyalar bepul va reklama yo'q.

Bu qo'llanma foydalanishni boshlayotganlar uchun yo'riqnomadir.

---

## 1. Boshlash

### Olish

[Yuklab olish sahifasidan](https://github.com/shizukutanaka/Breeze/releases/latest) qurilmangizga mos keladiganini tanlang.

- Windows: nomi `-win-x64.exe` bilan tugaydigan (ARM qurilmalari uchun ham bor)
- Mac: nomi `-mac.dmg` bilan tugaydigan
- Linux: `.AppImage` (shundayicha bajarish mumkin) yoki `.deb`
- Brauzerda ishlatsangiz, o'z serveringizga joylashtirganingizdan foydalaning (joylashtirish qadamlari alohida hujjatda, «Joylashtirish qo'llanmasi»da berilgan). Standart joylashtirish Cloudflare'dan foydalanadi, shuning uchun Cloudflare hisobi kerak

Har bir faylga tekshirish raqami (SHA256SUMS.txt) ilova qilingan. Xohlasangiz, yuklab olgan faylingizning raqami mos kelishini tekshirishingiz mumkin.

### Dastlabki sozlash

1. Ilovani oching.
2. Ism maydonida siz uchun yaratilgan ism allaqachon bor. Shunchaki «Boshlash» tugmasini bossangiz bo‘ldi, tayyorsiz. Ro‘yxatdan o‘tish ham, telefon raqami ham kerak emas.

- Ismni bosishdan oldin tahrirlashingiz mumkin. Uni tozalasangiz, «Anonymous» bo‘lib boshlaysiz. Ko‘rsatiladigan ismni keyinroq sozlamalarning profil bo‘limida o‘zgartirishingiz mumkin.
- Breeze ID-ingiz avtomatik yaratiladi. @alias nomi yaratish paytida tanlanmaydi; uni keyinroq `/alias` buyrug‘i bilan yoki profilingizda o‘rnating.
- Tiklash iborasini beradigan shaxs yaratish yo‘li ham bor: «Mavjud hisobni tiklash» bandini ochish orqali topiladigan «Shaxs yaratish — Bepul». Bu holda tiklash iborasi ekranda ko‘rsatiladi. Tiklash iborasi — o‘sha shaxsni boshqa qurilmada qaytarib olish imkonini beradigan so‘zlar. Uni qog‘ozga yoki ishonchli joyga yozib oling.
- Avval yaratgan shaxsingizni qaytarmoqchi bo'lsangiz, «Mavjud hisobni tiklash»ni oching va tiklash usullari (zaxira faylidan tiklash, tiklash iborasi bilan tiklash, hisob + maxfiy ibora bilan tiklash) chiqadi.
- Yaratish tugaganda kalitingizni parol iborasi bilan himoya qilishga yo'naltiruvchi karta chiqadi (u bir muddatdan keyin yo'qolmaydi). Muhim shaxs uchun ko'rsatmaga amal qiling va himoyani qo'shing.

Shu payt qurilmangiz ichida «kalit» yaratiladi. U sizning shaxsingizning o'zi.
**Hisoblar ro'yxati serverda yo'q.** Shaxs faqat sizning qurilmangizda bor.
Bu jihat zaxira nusxa bobida (9) muhim bo'ladi.

### Serverga ulanish

Yaratish tugagach, «Server talab qilinadi» ekrani chiqishi mumkin (o‘z serveringizda joylashtirilgan Breeze-ni ochganingizda chiqmaydi, chunki o‘sha server boricha ishlatiladi). Breeze-ning rasmiy serveri yo‘q, shuning uchun quyidagilardan birini tanlang.

- **Bu qurilmada serverni ishga tushirish**: yaqin atrofdagi odamlar bilan gaplashish uchun kirish yo‘li. Bu qurilma shu yerda va uyg‘oq bo‘lgancha server vazifasini bajaradi. Tashqi server ishlatilmaydi.
- **Serveringizni qo‘shing**: server operatoridan olgan yagona «ulanish satrini» qo‘ysangiz kifoya. U avtomatik tahlil qilinadi va ulanish tekshiriladi, server esa faqat ulangandagina qo‘shiladi. QR kodni ham skanerlashingiz mumkin. Nusxalangan ulanish satri almashinish buferingizda bo‘lsa, uni to‘g‘ridan-to‘g‘ri qo‘shish tugmasi ham chiqadi.

Serverni qanday joylashtirish alohida joylashtirish qo‘llanmasida yozilgan.

### Avvalgi «bir martalik shaxs» haqida

«Bir martalik shaxs» — hech qanday tiklash vositasi bo'lmagan shaxs — endi yo'q. Hozirgi yaratish usullari bilan har bir shaxsni zaxira nusxa bilan himoya qilish mumkin.

---

## 2. Ikkinchi tomon bilan ulanish

Kontaktlar ekranidagi «Do'st qo'shish» tugmasini bossangiz, uchta tanlov chiqadi.

- **Kontakt qo'shish**: Ikkinchi tomonning ID-sini kiriting yoki QR kodni skanerlang.
- **Do'stni taklif qilish**: Taklif havolasini nusxalab, odatdagi aloqa vositangiz (elektron pochta va h.k.) bilan yuboring. Ikkinchi tomon havolani ochib ismini kiritsa, shu zahoti suhbatlasha olasiz.
- **Guruh yaratish**: Guruh yaratish uchun guruh nomini kiritsangiz bo'ldi (4-bob).

O'z ID-ingiz o'z profilingizni ochganingizda to'liq shaklda ko'rsatiladi va uni boricha nusxalashingiz mumkin. Faqat qisqa ID-ni emas, to'liq ID-ni ham berishingiz mumkin.

Ikkinchi tomon ham ilovani ochgan bo'lsa, to'g'ridan-to'g'ri ulanib suhbatlasha olasiz.

---

## 3. Suhbat

- Xabar yozib yuborsangiz bo'ldi. Surat, stiker va joylashuv ham yuborish mumkin.
- Kiritish maydoni yonidagi «+»ni ochsangiz, fayl biriktirmalari, ovozli xabarlar, ovozli kiritish, joylashuv ma'lumoti, stikerlar, «javob talab qilinmaydi» sozlamasi va boshqalar birgalikda chiqadi.
- **Fayl yuborish**: Yakkama-yakka suhbatlarda ko'pi bilan 50MB gacha. Guruhlarda taxminan 45KB gacha, kichikroq.
- Bajariladigan fayllar kabi xavfli formatlar avtomatik bloklanadi.
- Ikkinchi tomon ilovani ochmagan bo'lsa, xat shifrlangan holda «saqlash qutisiga» qo'yiladi va u ochganda yetkaziladi. Saqlash qutisini tashuvchi server mazmunni o'qiy olmaydi. Yetkazilmagan xatlar **ko'pi bilan 7 kunda** avtomatik o'chiriladi.
- Suhbat tarixini faylga chiqarish yoki fayldan olish mumkin.

### Ekranni o'qish

- **Yuborish holati**: Xabar yonidagi belgidan ajrata olasiz. ✓ yuborilgan degani, doira ichidagi ✓ saqlash qutisiga qo'yilgan degani, ✓✓ ikkinchi tomonga yetgan degani, o'qilgan ko'k belgi, muvaffaqiyatsizlik esa qizil belgidir. Ular rang bilan birga shakl bilan ham farqlanadi.
- **Kontaktlar ro'yxati**: Oxirgi suhbatlashgan vaqtingiz bugun uchun vaqt sifatida, kecha uchun «Kecha», joriy yil uchun oy/kun, undan oldingilar uchun yil/oy/kun sifatida ko'rsatiladi. O'qilmagan xabarlari bor kontaktlarning ismi va vaqti ajratib ko'rsatiladi.
- **Kontaktlar uchun ismlar**: «Kontakt haqida ma'lumot»ni ochsangiz (kontaktni o'ng tugma bilan bosish menyusida yoki suhbatning «⋮» menyusida), shu kontaktga o'z ismingizni (taxallus) qo'yishingiz mumkin. Taxalluslar faqat shu qurilmada saqlanadi va hech qachon kontaktga ham, uzatuvchi serverga ham yuborilmaydi. Taxallus qo'yganingizda, kontakt o'zi qo'ygan ism uning yonida xira rangda ko'rsatiladi. Shu ikkinchi ismni sozlamalarning «Maxfiylik» bo'limidagi «Har bir kontakt o'zi qo'ygan ismni ham ko'rsatish» orqali o'chirishingiz mumkin.
- **O'z kartangiz**: Ro'yxatning yuqorisida o'z profil kartangiz bor; profilingizni ochish uchun uni bosing. U ro'yxat bilan birga aylanadi.
- **Telefondagi pastki yorliqlar**: Telefon kengligida ekranning pastki qismida beshta yorliq paydo bo'ladi: "Chatlar", "Qo'ng'iroqlar", "Kontaktlar", "Mening kartam" va "Sozlamalar". Qaysi yorliqlar ko'rsatilishini sozlamalardagi "Pastki yorliqlar" bo'limida birma-bir tanlashingiz mumkin (Chatlar har doim ko'rsatiladi. Sozlamalar yorlig'ini yashirsangiz ham, sozlamalarni ekrandagi tishli tugma orqali ochishingiz mumkin).
- **Suhbat sarlavhasi**: Qidiruv belgisidan suhbat ichida qidirishingiz mumkin. «⋮» menyusidan xavfsizlik raqamini tekshirishingiz, bildirishnomalarni o'chirishingiz, mahkamlashingiz, so'rovnoma yaratishingiz va boshqalarni qilishingiz mumkin.

### Buyruqlar

Kiritish maydoniga `/` yozsangiz, buyruq takliflari chiqadi. Ishlatish mumkin bo'lgan buyruqlar ro'yxatini ko'rish uchun `/help` yozing (71 turi).
Sozlamalar va qurilmalarni bog'lash kabi ba'zi amallar buyruqlardan bajariladi.

---

## 4. Guruhlar

- Guruhga ko'pi bilan **1 000 kishi** kira oladi.
- Yaratish uchun «Do'st qo'shish»dagi «Guruh yaratish» ostiga guruh nomini kiritsangiz bo'ldi (shuningdek `/newgroup` buyrug'i bilan ham yaratishingiz mumkin). Taklif «guruh taklif havolasi» orqali qilinadi. Havolani olgan odam ismini kiritib qo'shila oladi.
- Guruhlarda ham fayl yuborish mumkin, lekin chegarasi taxminan 45KB, kichikroq. Ovozli xabarlarni guruhlarda hali yuborib bo'lmaydi.
- Eski versiyadagi ilovadan foydalanayotgan a'zo bo'lsa, shu guruhda xavfsizligi yuqori yangi usul (guruh v5) ishlatilmaydi va ekranda ogohlantirish chiqadi. Hamma eng so'nggi versiyaga o'tganda yoqiladi.

---

## 5. Qo'ng'iroqlar

- Yakkama-yakka ovozli qo'ng'iroqlar va videoqo'ng'iroqlar qilish mumkin. Guruh qo'ng'iroqlari ham bor (ko'pi bilan 8 kishi).
- **Qo'ng'iroq tekshirish kodi**: Qo'ng'iroq ekranida tekshirish kodi ko'rsatiladi. Ikkinchi tomon bilan bir-biringizga o'qib, ikkala ekranda ham mos kelishini tekshiring. Mos kelmasa, kimdir yo'lda tinglab o'tirgan bo'lishi mumkin. Bunday holda qo'ng'iroqni uzing.
- Guruh qo'ng'iroqlari barcha ishtirokchilarning ilovasi eng so'nggi versiyada bo'lmasa boshlanmasligi mumkin.
- **Qo'ng'iroqlar tarixi**: Yakka tartibdagi qo'ng'iroqlar faqat shu qurilmada tarix qoldiradi (boshqa shaxs, qo'ng'iroq chiquvchi / kiruvchi / o'tkazib yuborilgan bo'lgani, vaqti va qo'ng'iroq davomiyligi. Aytilganlardan hech narsa saqlanmaydi). Tarix hech qachon serverga yoki boshqa shaxsga yuborilmaydi. 200 tagacha yozuv saqlanadi, eng eskilari birinchi bo'lib olib tashlanadi. Guruh qo'ng'iroqlari tarixda ko'rinmaydi.
- Tarixni telefonda "Qo'ng'iroqlar" yorlig'idan oching. Hali ko'rmagan o'tkazib yuborilgan qo'ng'iroq bo'lganda, Qo'ng'iroqlar yorlig'ida raqam belgisi paydo bo'ladi va tarixni ochganingizda yo'qoladi. Tarix qatoridan o'sha shaxs bilan suhbatni ochishingiz yoki unga qayta qo'ng'iroq qilishingiz mumkin. Butun tarixni ekrandagi tugma bilan o'chirishingiz mumkin.
- **Qo'ng'iroqlar tarixi zaxira nusxaning bir qismi emas.** Yangi qurilmada tarix bo'sh boshlanadi. Agar tarix saqlanishini xohlamasangiz, sozlamalarning "Maxfiylik" bo'limidagi "Ushbu qurilmada qo'ng'iroqlar tarixini saqlash"ni o'chiring, yozishning o'zi to'xtaydi.

---

## 6. Bir nechta qurilma va hisob

- Bitta shaxsni bir nechta qurilmada ishlatish uchun `/link` buyrug'i bilan qurilmalarni bog'lang.
- Hisoblarni bir nechta yaratib, alohida ishlatish mumkin (masalan, ish va shaxsiy). Qurilmalar soni ham, hisoblar soni ham bepul va cheksiz.
- **Hisob qanday yaratiladi**: Kontaktlar ro'yxatining eng yuqorisidagi hisob yorliqlarining yonidagi «+» tugmasini bosing. Ism kiritib emoji belgisini tanlasangiz, yangi hisob yaratiladi va avtomatik unga o'tiladi.
- **Hisoblarni almashtirish**: Hisob yorliqlari har doim kontaktlar ro'yxatining eng yuqorisida ko'rsatiladi. Almashtirish uchun birini bosing (kompyuterda Ctrl+1–9 bilan ham almashtirishingiz mumkin). Yorliqni bosib ushlab tursangiz, uning ismini o'zgartirishingiz, belgisini o'zgartirishingiz yoki o'chirishingiz mumkin.
- Kontaktlar va kalitlar har bir hisob uchun alohida. Har bir hisob uchun kontaktlar bilan yana almashing.
- Til ingliz tilini ham qo'shganda 108 tildan qurilmangiz tiliga mos ravishda avtomatik tanlanadi.

---

## 7. Xavfsizlikni saqlaydigan sozlamalar

Sozlamalar o'z ekrani sifatida ochiladi. Telefonda ularni ekranning pastki qismidagi «Sozlamalar» yorlig'idan, kompyuterda ekrandagi tishli tugmadan oching (shuningdek `/settings` buyrug'i bilan ham ochishingiz mumkin). Turgan ekraningizga qaytish uchun orqaga amalidan foydalaning.

- **Avtomatik qulflash**: Yorliqni almashtirganda avtomatik qulflaydigan sozlama bor.
- **Kalit parol iborasi**: Qurilma ichidagi kalitni parol iborasi bilan o'rab himoya qilish mumkin. Ilovani ochganda kiritish so'raladi.
- **Har bir kontakt o'zi qo'ygan ismni ham ko'rsatish**: «Maxfiylik» bo'limida. Taxallus qo'ygan kontaktingiz uchun uning o'z ismi yonida ko'rsatilishini tanlashingiz mumkin (3-bob).
- **Bloklash**: Bezovta qiluvchi odamlarni bloklash mumkin. Bloklangan odamlardan aloqa kelmaydi.
- **Qo'ng'iroqlar tarixi saqlansinmi yoki yo'qmi**: "Maxfiylik" bo'limidagi "Ushbu qurilmada qo'ng'iroqlar tarixini saqlash" bilan qo'ng'iroqlar tarixini yozishni to'xtatishingiz mumkin (5-bob).
- **Pastki yorliqlarning ko'rinishi**: "Pastki yorliqlar" bo'limida telefonning pastki yorliqlarini (Qo'ng'iroqlar / Kontaktlar / Mening kartam / Sozlamalar) birma-bir ko'rsatishingiz yoki yashirishingiz mumkin. Chatlar har doim ko'rsatiladi.

---

## 8. Batareya va favqulodda holatlar (quvvat rejimlari)

«Quvvat rejimi» sozlamasida batareya qanday ishlatilishini tanlashingiz mumkin.

- **Avtomatik (batareya darajasi)**: Qancha batareya qolganiga qarab avtomatik almashadi.
- **Normal**: Odatdagidek.
- **Quvvat tejash**: Yetkazishni tekshirishni ko'pi bilan 60 soniyada bir martagacha siyraklashtiradi va mavjudlik signalini to'xtatadi.
- **Favqulodda (falokatlar uchun)**: Yetkazishni tekshirishni ko'pi bilan 10 daqiqada bir martagacha siyraklashtiradi. Falokatda yoki quvvatlay olmaydigan boshqa paytda foydalaning.

Batareyani sarflaydigan narsa aloqa miqdori emas, radioning uyg'onish sonidir. Shuning uchun yuboruvchi tomon siyraklashtirilmaydi; faqat tinglovchi tomon siyraklashtiriladi. Yuborish odatdagidek darhol chiqadi. Quvvatlashni boshlasangiz, u avtomatik bir qadam yengil tomonga qaytadi.

Batareya darajasini avtomatik o'qiy olmaydigan qurilmalarda (iPhone brauzeri kabi) «Avtomatik» Normal sifatida ishlaydi, qo'lda tanlov esa tanlangandek ishlaydi.

### Xavfsizlik xabari

Yon paneldagi «Xavfsizlik xabari» tugmasi bilan joriy holatingizni barcha kontaktlaringizga birvarakayiga yuborishingiz mumkin. Uni falokat yoki shunga o‘xshash vaziyatda ishlating.

- Faqat ikki turni yuborishingiz mumkin: «Men yaxshiman» va «Menga yordam kerak». Joylashuv ilova qilinmaydi.
- Qabul qiluvchi ko‘zga tashlanadigan kartani ko‘radi va bir tegish bilan «Tasdiqlash» deb javob berishi mumkin. Xavfsizlik belgisi kontaktlar ro‘yxatida 24 soat qoladi.
- Ortiqcha yuborishning oldini olish uchun takroriy yuborishlar oraliq bilan ajratiladi (bir xil tur uchun 5 daqiqa, turni o‘zgartirsangiz ham 60 soniya).
- Boshqa odamning ilovasi xavfsizlik xabarini qo‘llab-quvvatlamasa, u oddiy xabar bo‘lib yetib boradi.
- Favqulodda quvvat rejimida «Xavfsizlik xabari» tugmasi qizil bilan ajratib ko‘rsatiladi.

---

## 9. Zaxira nusxa va tiklash (eng muhim bob)

Breeze shaxsi — faqat qurilmangizdagi kalit. Serverda hisoblar ro'yxati yo'q va yaratuvchida ham sizning kalitingiz yo'q.
**Qurilmani yo'qotsangiz, shaxsni ham yo'qotasiz.** Muhim shaxslaringiz uchun albatta zaxira nusxa yarating.

Zaxira nusxa va tiklash sozlamalarning «Zaxira nusxa va tiklash» bo'limidan qilinadi (tugmalar: «Zaxira yaratish», «Zaxirani tiklash» va «Fayldan tiklash»). Kontaktni birinchi marta qo'shganingizda zaxira nusxa yaratishga undovchi karta faqat bir marta chiqadi.

### Avtomatik zaxira nusxa

«Avtomatik zaxira nusxa» sozlamasi boshidan yoqilgan. Ma'lumotlaringiz o'zgarganda, shifrlangan zaxira nusxa o'zingiz joylashtirgan uzatuvchi serverga avtomatik yuboriladi.

- Har bir o'zgarishda yuborilmaydi: oxirgi o'zgarishdan keyin 30 soniya kutadi va hammasini birga yuboradi. Urinishlar kamida 15 daqiqa oraliqda qilinadi.
- Oflayn paytingizda hech narsa yuborilmaydi; o'zgarishlar saqlanib, ulanish qaytganda va ilovani ochganingizda yuboriladi.
- Avtomatik yuborish uchun zaxira maxfiy iborasini shu qurilmada bir marta kiritish kerak (kerak bo'lganda sozlamalar bo'limida «Maxfiy iborani kiritish» tugmasi chiqadi). **Maxfiy ibora saqlanmaydi.** U faqat ilova ochiq turganda esda qoladi va yopilganda yo'qoladi. Oddiy tiklash shaxsi uchun ro'yxatdan o'tish yoki yangilashda maxfiy iborani kiritganingizdan keyin yuborish o'sha holda ishlaydi.
- Uzatuvchi server zaxira nusxalarni saqlashni qo'llab-quvvatlamasa, avtomatik zaxira nusxa ishlamaydi. Bu sozlamalar bo'limida ko'rsatiladi.
- Holat (oxirgi muvaffaqiyatli yuborish vaqti, o'zgarishlar kutayotgani, yuborish muvaffaqiyatsiz bo'lgani) sozlamalar bo'limida ko'rsatiladi.

### Zaxira nusxa yaratish (qo'lda)

1. Sozlamalardagi «Zaxira nusxa va tiklash» bo'limidan «Zaxira yaratish»ni tanlang.
2. Zaxira nusxa uchun parol iborasi belgilang (6 belgi yoki undan ko'p).
3. Saqlash joyini tanlang.
   - **Faylga saqlash**: Zaxira nusxa faylini o'zingizda saqlang (tavsiya etiladi).
   - **Uzatuvchi serverga saqlash**: Faqat shu uzatuvchining operatori yoqqan holdagina ishlatish mumkin. Standart uzatuvchida ishlatib bo'lmaydi. Saqlash muddati bor, muddat tugagunicha qaytarib oling.

Zaxira nusxaning mazmuni shifrlangan. Saqlash joyidagi server ishlaydigani — faqat shifrlangan matn.

### Tiklash usuli

Yangi qurilmada zaxira nusxa fayli (yoki uzatuvchi serverdagi zaxira nusxa) va belgilagan parol iborangizdan foydalanib tiklang.

Shaxsingizni tiklash iborasi bilan endigina qaytargan bo'lsangiz va shu shaxsning zaxira nusxasi uzatuvchi serverda bo'lsa, u avtomatik topiladi va «Zaxira topildi» deb so'raladi. Uni tiklasangiz, shu qurilmadagi ma'lumotlar zaxira nusxa mazmuni bilan almashtiriladi.

### Yangi qurilmaga ko'chirish

Sozlamalarning «Zaxira nusxa va tiklash» bo'limidagi «Yangi qurilmaga ko'chirish» tugmasini bossangiz, qadamlar ko'rsatiladi.

1. Joriy qurilmangizda zaxira nusxani uzatuvchi serverda saqlang (avtomatik zaxira nusxa yoki «Zaxira yaratish»).
2. Yangi qurilmada birinchi ekranda tiklash usulini tanlang va tiklash iborangizni (yoki hisob nomingiz va maxfiy iborangizni) kiriting.
3. Shaxsingiz qaytganda, serverdagi zaxira nusxa avtomatik topiladi va tiklash taklif qilinadi.

Kabellar ham, fayllarni qo'lda topshirish ham kerak emas.

### Eslatmalar

- **Parol iborasini unutsangiz, tiklash mumkin emas.** Yaratuvchi ham tuzata olmaydi. Parol iborasini boshqa joyga yozib saqlang.
- Avtomatik zaxira nusxa uchun maxfiy iborani kiritish har bir qurilmada kerak. Yangi qurilmada uni yana bir marta kiriting.
- Shaxslar ko'payganda yoki qurilma almashtirganda qo'lda zaxira nusxani qayta yarating.
- Qo'ng'iroqlar tarixi zaxira nusxaning bir qismi emas. Qurilmani almashtirganingizda qo'ng'iroqlar tarixi yangi qurilmaga ko'chmaydi.

---

## 10. Saqlash qutisi va xarajat yondashuvi

- Ikkinchi tomon oflayn bo'lgandagi xatlar uzatuvchi serverning «saqlash qutisida» shifrlangan holda qo'yiladi (ko'pi bilan 7 kun).
- Uzatuvchida suiiste'molning oldini olish uchun cheklovlar bor (saqlash mumkin bo'lgan hajm va tezlik). Cheklovga yetganda, shu davrda yangi xatlarni saqlab bo'lmaydi, lekin **allaqachon yetkazilgan xatlar hech qachon o'chirilmaydi**. Ekranda sabab va kutish vaqti ko'rsatiladi.
- O'z serveringizga joylashtirgan bo'lsangiz, cheklovni o'zingiz belgilashingiz mumkin.

Server tomonida qoladigan yozuvlar qamrovi (hammasi avtomatik o'chiriladi va mazmun o'qilmaydi):

| Narsa | Qoladigan muddat |
|---|---|
| Yetkazilmagan xatlar | Ko'pi bilan 7 kun |
| Ulanish signallari | 5 daqiqa |
| Manzil va qurilma yozuvlari | 90 kun |
| Guruh ma'lumotlari va bildirishnoma obunalari | 30 kun |

---

## 11. Yangilash usuli (ish stoli versiyasi)

1. Yangi versiya bo'lsa, ekranda bildirishnoma chiqadi.
2. «Yuklab olish»ni bossangiz, yangi versiya olib kelinadi (avtomatik o'rnatilmaydi).
3. Yuklab olish tugagach, «O'rnatish»ni bosib qayta ishga tushiring.

Yangilash paytida xato yuz bersa (fayl tekshiruvi mos kelmasa va h.k.), **yangilash to'xtatiladi va sabab ekranda ko'rsatiladi**. Eski versiyaga qaytish mumkin emas.

---

## 12. Muammo yuzaga kelganda

| Alomat | Tekshiriladigan narsa |
|---|---|
| Xabar yuborilmaydi | Qurilma soati adashmaganini tekshiring. Soat adashgan bo'lsa, yuborish muvaffaqiyatsiz bo'ladi. |
| Ikkinchi tomonga yetmaydi | Ikkinchi tomon ilovani ochgunicha saqlash qutisida kutadi (ko'pi bilan 7 kun). |
| Fayl yuborilmaydi | Hajm chegarasidan (yakkama-yakkada 50MB, guruhlarda taxminan 45KB) oshmaganingizni va xavfli format sifatida bloklanmaganini tekshiring. |
| Qo'ng'iroq tekshirish kodi mos kelmaydi | Qo'ng'iroqni uzib, qayta qo'ng'iroq qiling. Mos kelmagan holda davom ettirmang. |
| Parol iborasini unutdingiz | Tiklash mumkin emas. Yangi shaxs yaratib, ikkinchi tomonga qayta xabar bering. |
| Qurilmani yo'qotdingiz | Zaxira nusxangiz bo'lsa, yangi qurilmada tiklashingiz mumkin. Bo'lmasa, yangi shaxs bo'ladi. |

Xatoliklar haqida xabarlarni [Issue sahifasiga](https://github.com/shizukutanaka/Breeze/issues) yuboring.

---

## 13. Breeze va'dalari

- Reklama ko'rsatmaymiz. Ilova ichida ham, boshqa yerda ham.
- Kuzatmaymiz. Foydalanish tahlili, reklama mexanizmlari, ma'lumot sotish umuman yo'q.
- Yaratuvchi foydalanuvchilarning ma'lumotlarini saqlamaydi. Server tomonida hisoblar ro'yxatining o'zi yo'q.
- Suhbatlar qurilmalar orasida shifrlanadi. Server ishlaydigani — faqat o'qib bo'lmaydigan konvertlar.

Boshqa messenjerlar bilan batafsil taqqoslash repozitoriydagi «taqqoslash sahifasida», Breeze ortda qoladigan jihatlar (foydalanuvchilar soni, tashqi auditdan o'tmagani va h.k.) bilan birga yozilgan.

---

*Bu qo'llanma Breeze-ning 2026-12-09 holatidagi holatini aks ettiradi.*
