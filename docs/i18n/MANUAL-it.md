# Manuale di Breeze

**Leggi in un'altra lingua**: [日本語](../MANUAL-ja.md) · [English](MANUAL-en.md) · [中文（简体）](MANUAL-zh-CN.md) · [中文（繁體）](MANUAL-zh-TW.md) · [Español](MANUAL-es.md) · [Français](MANUAL-fr.md) · [Deutsch](MANUAL-de.md) · Italiano (questa pagina) · [Português (Brasil)](MANUAL-pt-BR.md) · [Русский](MANUAL-ru.md) · [Українська](MANUAL-uk.md) · [Polski](MANUAL-pl.md) · [Nederlands](MANUAL-nl.md) · [Svenska](MANUAL-sv.md) · [Norsk](MANUAL-nb.md) · [Dansk](MANUAL-da.md) · [Suomi](MANUAL-fi.md) · [Čeština](MANUAL-cs.md) · [Magyar](MANUAL-hu.md) · [Română](MANUAL-ro.md) · [Ελληνικά](MANUAL-el.md) · [Türkçe](MANUAL-tr.md) · [العربية](MANUAL-ar.md) · [فارسی](MANUAL-fa.md) · [עברית](MANUAL-he.md) · [हिन्दी](MANUAL-hi.md) · [বাংলা](MANUAL-bn.md) · [اردو](MANUAL-ur.md) · [ਪੰਜਾਬੀ](MANUAL-pa.md) · [தமிழ்](MANUAL-ta.md) · [తెలుగు](MANUAL-te.md) · [മലയാളം](MANUAL-ml.md) · [Bahasa Indonesia](MANUAL-id.md) · [Bahasa Melayu](MANUAL-ms.md) · [Tiếng Việt](MANUAL-vi.md) · [ไทย](MANUAL-th.md) · [မြန်မာ](MANUAL-my.md) · [ខ្មែរ](MANUAL-km.md) · [한국어](MANUAL-ko.md) · [Filipino](MANUAL-tl.md) · [Kiswahili](MANUAL-sw.md) · [Hausa](MANUAL-ha.md) · [Yorùbá](MANUAL-yo.md) · [Igbo](MANUAL-ig.md) · [አማርኛ](MANUAL-am.md) · [ქართული](MANUAL-ka.md) · [Azərbaycan](MANUAL-az.md) · [Қазақша](MANUAL-kk.md) · [Oʻzbek](MANUAL-uz.md) · [Српски](MANUAL-sr.md) · [Hrvatski](MANUAL-hr.md)


Breeze è un messenger cifrato, senza numero di telefono e senza registrazione.
Il contenuto di una conversazione può essere letto solo da chi la invia e da chi la riceve. Nemmeno il server che la trasporta lungo il percorso può leggerlo.
Tutte le funzioni sono gratuite e non ci sono annunci pubblicitari.

Questo manuale è una guida per chi inizia a usarlo.

---

## 1. Come iniziare

### Come ottenerla

Scegli dalla [pagina di download](https://github.com/shizukutanaka/Breeze/releases/latest) quello adatto alla tua macchina.

- Windows: quello il cui nome termina con `-win-x64.exe` (ce ne sono anche per macchine ARM)
- Mac: quello il cui nome termina con `-mac.dmg`
- Linux: `.AppImage` (si può eseguire così com'è) oppure `.deb`
- Per usarla nel browser, si usa ciò che è installato sul proprio server (la procedura di installazione si trova nel documento separato «Guida all'installazione sul proprio server»). L'installazione standard usa Cloudflare, quindi serve un account Cloudflare

Ogni file è accompagnato da un valore di controllo (SHA256SUMS.txt). Se sei preoccupato, puoi verificare che il valore del file che hai scaricato coincida.

### Prima configurazione

1. Apri l'app.
2. Il campo del nome contiene già un nome generato per te. Premi semplicemente «Inizia» e sei pronto. Nessuna registrazione, nessun numero di telefono.

- Puoi modificare il nome prima di premere. Se lo cancelli, inizi come «Anonymous». Puoi cambiare il nome visualizzato più tardi, nella sezione profilo delle impostazioni.
- Il tuo ID Breeze viene creato automaticamente. L’@alias non si sceglie alla creazione; impostalo più tardi con il comando `/alias` o nel tuo profilo.
- C’è anche un modo di creare un’identità che emette una frase di recupero: «Crea identità — Gratis», che si trova aprendo «Ripristina un account esistente». In quel caso, una frase di recupero viene mostrata sullo schermo. La frase di recupero sono le parole che ti permettono di riportare quell’identità su un altro dispositivo. Scrivila su carta o in un posto sicuro.
- Se vuoi recuperare un'identità che hai creato in precedenza, apri «Ripristina un account esistente» e compariranno i metodi di recupero (ripristina da un file di backup, recupera con una frase di recupero, ripristina con account + passphrase).
- Quando la creazione finisce, compare una scheda che ti guida a proteggere la tua chiave con una frase segreta (non scompare dopo un po' di tempo). Per un'identità importante, segui la guida e aggiungi la protezione.

In quel momento, dentro il tuo dispositivo viene creata una «chiave». Quella è la tua identità stessa.
**Sul server non c'è un elenco degli account.** La tua identità esiste solo dentro il tuo dispositivo.
Questo punto diventa importante nel capitolo sul backup (9).

### Collegarsi a un server

Quando la creazione finisce, può apparire una schermata «È necessario un server» (non appare quando hai aperto un Breeze ospitato sul tuo server, perché quel server viene usato così com’è). Breeze non ha un server ufficiale, quindi scegli una delle seguenti possibilità.

- **Avvia un server su questo dispositivo**: un ingresso per parlare con persone vicine. Questo dispositivo fa da server finché è qui e sveglio. Non viene usato nessun server esterno.
- **Aggiungi il tuo server**: incolla semplicemente l’unica «stringa di connessione» ricevuta dall’operatore del server. Viene analizzata e la connessione viene provata automaticamente, e il server viene aggiunto solo quando la connessione riesce. Puoi anche scansionare un codice QR. Quando una stringa di connessione copiata è nei tuoi appunti, appare anche un pulsante per aggiungerla direttamente.

Come ospitare un server è spiegato nella separata «guida all’installazione sul proprio server».

### Sulla precedente «identità usa e getta»

L'«identità usa e getta» — un'identità senza alcun mezzo di recupero — non esiste più. Con gli attuali modi di creare un'identità, ogni identità può essere protetta da un backup.

---

## 2. Collegarsi con l'altra persona

Premi il pulsante «Aggiungi amico» nella schermata dei contatti e compariranno tre scelte.

- **Aggiungere un contatto**: inserisci l'ID dell'altra persona, oppure leggi un codice QR.
- **Invitare un amico**: copia il collegamento di invito e invialo con il tuo consueto mezzo di contatto (e-mail, ecc.). Quando l'altra persona apre il collegamento e inserisce il proprio nome, potete parlare subito.
- **Creare un gruppo**: basta inserire un nome del gruppo per crearne uno (capitolo 4).

Il tuo ID viene mostrato nella sua forma completa quando apri il tuo profilo, e puoi copiarlo così com'è. Puoi consegnare l'ID completo, non solo l'ID breve.

Se anche l'altra persona ha l'app aperta, vi collegate direttamente e potete parlare.

---

## 3. Conversazioni

- Basta scrivere un messaggio e inviarlo. Si possono inviare anche foto, adesivi e informazioni sulla posizione.
- Apri il «+» accanto al campo di inserimento e compariranno insieme gli allegati, i messaggi vocali, l'input vocale, le informazioni sulla posizione, gli adesivi, l'impostazione «non serve rispondere» e altro ancora.
- **Invio di file**: fino a 50MB nelle conversazioni individuali. Nei gruppi è più piccolo, circa 45KB.
- I file in formati pericolosi, come i file eseguibili, vengono bloccati automaticamente.
- Quando l'altra persona non ha l'app aperta, il messaggio attende, cifrato così com'è, in una «casella di deposito» e viene consegnato quando apre l'app. Il server che trasporta la casella di deposito non può leggerne il contenuto. Una lettera mai consegnata viene eliminata automaticamente dopo **al massimo 7 giorni**.
- La cronologia delle conversazioni può essere esportata in un file e importata.

### Leggere lo schermo

- **Stato di invio**: si può capire dalla marca accanto a un messaggio. ✓ significa inviato, un ✓ dentro un cerchio significa che è stato depositato nella casella di deposito, ✓✓ significa che è arrivato all'altra persona, letto è una marca blu e il fallimento è una marca rossa. Si distinguono per la forma oltre che per il colore.
- **L'elenco dei contatti**: l'ora dell'ultima conversazione è mostrata come ora per oggi, «Ieri» per ieri, mese/giorno per quest'anno e anno/mese/giorno per qualsiasi data precedente. I contatti con messaggi che non hai letto hanno nome e ora messi in evidenza.
- **Nomi per i contatti**: apri «Informazioni sul contatto» (nel menu con il tasto destro di un contatto, oppure nel menu «⋮» della conversazione) e puoi impostare un nome scelto da te per quel contatto (un soprannome). I soprannomi sono conservati solo su questo dispositivo e non vengono mai inviati al contatto né al server di inoltro. Quando imposti un soprannome, accanto ad esso viene mostrato, in un colore attenuato, anche il nome che il contatto ha impostato per sé. Puoi disattivare quel secondo nome con «Mostra anche il nome che ciascun contatto ha impostato per sé» nella sezione «Privacy» delle impostazioni.
- **La tua scheda**: in cima all'elenco c'è la tua scheda del profilo; premila per aprire il tuo profilo. Scorre insieme all'elenco.
- **Schede inferiori su un telefono**: Con la larghezza di un telefono, nella parte inferiore dello schermo compaiono cinque schede: «Chat», «Chiamate», «Contatti», «La mia scheda» e «Impostazioni». Puoi scegliere quali schede mostrare, una per una, in «Schede inferiori» nelle impostazioni (Chat è sempre mostrata. Anche se nascondi la scheda Impostazioni, puoi comunque aprire le impostazioni dal pulsante con l'ingranaggio sullo schermo).
- **L'intestazione della conversazione**: dall'icona di ricerca puoi cercare all'interno della conversazione. Dal menu «⋮» puoi verificare il numero di sicurezza, silenziare le notifiche, fissare, creare un sondaggio e altro ancora.

### Comandi

Scrivi `/` nel campo di inserimento e compariranno i suggerimenti dei comandi. Scrivi `/help` per vedere l'elenco dei comandi che puoi usare (71 tipi).
Alcune operazioni, come le impostazioni e il collegamento dei dispositivi, si effettuano dai comandi.

---

## 4. Gruppi

- In un gruppo possono entrare fino a **1.000 persone**.
- Per crearlo basta inserire un nome del gruppo in «Crea un gruppo», dentro «Aggiungi amico» (puoi anche crearlo con il comando `/newgroup`). Gli inviti si fanno dal «collegamento di invito al gruppo». Chi riceve il collegamento può partecipare inserendo il proprio nome.
- Anche nei gruppi si possono inviare file, ma il limite è più piccolo, circa 45KB. I messaggi vocali nei gruppi non si possono ancora inviare.
- Se c'è un membro che usa una versione vecchia dell'app, in quel gruppo non si può usare il nuovo metodo più sicuro (gruppo v5) e sullo schermo compare un avviso. Diventa attivo quando tutti aggiornano all'ultima versione.

---

## 5. Chiamate

- Si possono fare chiamate vocali e videochiamate individuali. Ci sono anche le chiamate di gruppo (fino a 8 persone).
- **Codice di conferma della chiamata**: sullo schermo della chiamata viene mostrato un codice di conferma. Leggetelo a vicenda e verificate che coincida su entrambi gli schermi. Se non coincide, è possibile che qualcuno stia ascoltando lungo il percorso. In tal caso, interrompi la chiamata.
- Una chiamata di gruppo potrebbe non poter iniziare se l'app di tutti non è l'ultima versione.
- **Cronologia delle chiamate**: Le chiamate individuali lasciano una cronologia solo su questo dispositivo (l'altra persona, se in uscita / in entrata / persa, l'ora e la durata della chiamata. Nulla di ciò che è stato detto viene conservato). La cronologia non viene mai inviata a un server né all'altra persona. Vengono conservate fino a 200 voci, rimuovendo prima le più vecchie. Le chiamate di gruppo non compaiono nella cronologia.
- Apri la cronologia dalla scheda «Chiamate» su un telefono. Quando c'è una chiamata persa che non hai ancora visto, sulla scheda Chiamate compare un badge con un numero, che scompare quando apri la cronologia. Da una riga della cronologia puoi aprire la conversazione con quella persona o richiamarla. Puoi eliminare tutta la cronologia con un pulsante sullo schermo.
- **La cronologia delle chiamate non fa parte di un backup.** Su un nuovo dispositivo, la cronologia inizia vuota. Se non vuoi che venga conservata una cronologia, disattiva «Mantieni una cronologia delle chiamate su questo dispositivo» nella sezione «Privacy» delle impostazioni, e la registrazione stessa si interrompe.

---

## 6. Più dispositivi e account

- Per usare la stessa identità su più dispositivi, collega i dispositivi tra loro con il comando `/link`.
- Si possono creare più account e usarli separatamente (per esempio lavoro e uso personale). Sia il numero di dispositivi sia il numero di account sono gratuiti e illimitati.
- **Come creare un account**: premi il pulsante «+» accanto alle schede degli account, in cima all'elenco dei contatti. Inserisci un nome e scegli un'emoji come icona, e un nuovo account verrà creato e selezionato automaticamente.
- **Cambiare account**: le schede degli account sono sempre mostrate in cima all'elenco dei contatti. Premine una per cambiare (su un computer puoi anche cambiare con Ctrl+1–9). Tieni premuta una scheda per rinominarla, cambiarne l'icona o eliminarla.
- I contatti e le chiavi sono separati per ciascun account. Scambia di nuovo i contatti per ciascun account.
- La lingua viene scelta automaticamente tra 108 lingue, inglese compreso, in base alla lingua del tuo dispositivo.

---

## 7. Impostazioni per restare al sicuro

Le impostazioni si aprono come una schermata a sé. Su un telefono, aprile dalla scheda «Impostazioni» in fondo allo schermo; su un computer, dal pulsante a ingranaggio sullo schermo (puoi anche aprirle con il comando `/settings`). Usa l'azione indietro per tornare alla schermata in cui eri.

- **Blocco automatico**: c'è un'impostazione che blocca automaticamente quando cambi scheda.
- **Frase segreta della chiave**: puoi proteggere la chiave dentro il tuo dispositivo avvolgendola con una frase segreta. Ti verrà chiesto di inserirla quando apri l'app.
- **Mostra anche il nome che ciascun contatto ha impostato per sé**: nella sezione «Privacy». Per un contatto a cui hai dato un soprannome, puoi scegliere se mostrare accanto anche il suo nome (capitolo 3).
- **Blocco**: puoi bloccare un interlocutore molesto. I messaggi di un interlocutore bloccato non ti arriveranno.
- **Se mantenere una cronologia delle chiamate**: Con «Mantieni una cronologia delle chiamate su questo dispositivo» nella sezione «Privacy», puoi interrompere la registrazione della cronologia delle chiamate (capitolo 5).
- **Visibilità delle schede inferiori**: Nella sezione «Schede inferiori» puoi mostrare o nascondere le schede inferiori del telefono (Chiamate / Contatti / La mia scheda / Impostazioni) una per una. Chat è sempre mostrata.

---

## 8. Batteria ed emergenze (modalità di energia)

Nell'impostazione «Modalità di energia» puoi scegliere come viene usata la batteria.

- **Automatica (livello della batteria)**: cambia automaticamente in base alla batteria rimasta.
- **Normale**: come al solito.
- **Risparmio energetico**: dirada i controlli di ricezione fino a un massimo di una volta ogni 60 secondi e ferma il segnale di presenza.
- **Emergenza (per le catastrofi)**: dirada i controlli di ricezione fino a un massimo di una volta ogni 10 minuti. Usala in una catastrofe o in un altro momento in cui non puoi ricaricare.

Ciò che consuma la batteria non è la quantità di comunicazione, ma il numero di volte in cui la radio si sveglia. Perciò il lato che invia non viene diradato; solo quello che ascolta. L'invio parte comunque subito, come sempre. Quando inizi a caricare, torna automaticamente di un passo verso il lato più leggero.

Sui dispositivi che non possono leggere automaticamente il livello della batteria (come un browser su iPhone), «Automatica» si comporta come Normale, e una scelta manuale funziona come scelto.

### Avviso di sicurezza

Dal pulsante «Avviso di sicurezza» nella barra laterale, puoi inviare il tuo stato attuale a tutti i tuoi contatti in una volta. Usalo in un disastro o in una situazione simile.

- Puoi inviare solo due tipi: «Sto bene» e «Ho bisogno di aiuto». Non viene allegata nessuna posizione.
- Chi riceve vede una scheda ben visibile e può rispondere «Conferma» con un tocco. Un segno di sicurezza resta nell’elenco dei contatti per 24 ore.
- Per evitare invii eccessivi, gli invii ripetuti sono distanziati (5 minuti per lo stesso tipo, 60 secondi anche quando cambi tipo).
- Se l’app dell’altra persona non supporta l’avviso di sicurezza, arriva come un messaggio ordinario.
- Nella modalità di energia di emergenza, il pulsante «Avviso di sicurezza» è evidenziato in rosso.

---

## 9. Backup e recupero (il capitolo più importante)

L'identità di Breeze è solo la chiave dentro il tuo dispositivo. Sul server non c'è un elenco degli account, e nemmeno chi lo ha creato possiede la tua chiave.
**Se perdi il tuo dispositivo, perdi anche la tua identità.** Per un'identità importante, crea sempre un backup.

Il backup e il recupero si fanno dalla sezione «Backup e ripristino» delle impostazioni (i pulsanti sono «Crea backup», «Ripristina backup» e «📂 Ripristina da file»). La prima volta che aggiungi un contatto, compare una sola volta una scheda che ti esorta a fare un backup.

### Backup automatico

L'impostazione «Backup automatico» è attiva fin dall'inizio. Quando i tuoi dati cambiano, un backup cifrato viene inviato automaticamente al server di inoltro che ospiti tu.

- Non invia a ogni modifica: attende 30 secondi dall'ultima modifica e invia tutto insieme. I tentativi sono distanziati di almeno 15 minuti.
- Mentre sei offline, non viene inviato nulla; le modifiche vengono conservate e inviate quando la connessione torna e quando apri l'app.
- Per l'invio automatico, devi inserire la frase segreta del backup una volta su quel dispositivo (quando serve, nella sezione delle impostazioni compare un pulsante «Inserisci frase segreta»). **La frase segreta non viene conservata.** Viene ricordata solo mentre l'app è aperta e scompare quando la chiudi. Per un'identità con recupero semplice, subito dopo aver inserito la frase segreta alla registrazione o all'aggiornamento, l'invio funziona così com'è.
- Se il server di inoltro non supporta la conservazione dei backup, il backup automatico non funziona. Ciò è indicato nella sezione delle impostazioni.
- Lo stato (quando è avvenuto l'ultimo invio riuscito, se ci sono modifiche in attesa, se un invio è fallito) è mostrato nella sezione delle impostazioni.

### Come creare un backup (manuale)

1. Da «Backup e ripristino» nelle impostazioni, scegli «Crea backup».
2. Imposta una frase segreta per il backup (6 caratteri o più).
3. Scegli dove salvarlo.
   - **Salvare in un file**: conserva il file di backup nelle tue mani (consigliato).
   - **Salvare su un server di inoltro**: si può usare solo quando il gestore di quel relè lo ha attivato. Sul relè predefinito non si può usare. C'è un periodo di conservazione, quindi recuperalo entro la scadenza.

Il contenuto del backup è cifrato. Il server della destinazione tratta solo il testo cifrato.

### Come recuperare

Su un nuovo dispositivo, ripristina usando il file di backup (oppure il backup sul server di inoltro) e la frase segreta che hai impostato.

Se hai appena riportato la tua identità con una frase di recupero e sul server di inoltro c'è un backup di quell'identità, viene trovato automaticamente e ti viene chiesto con «Backup trovato». Se lo ripristini, i dati su quel dispositivo vengono sostituiti dal contenuto del backup.

### Passare a un nuovo dispositivo

Premi il pulsante «Passa a un nuovo dispositivo» nella sezione «Backup e ripristino» delle impostazioni e verranno mostrati i passaggi.

1. Sul tuo dispositivo attuale, conserva un backup sul server di inoltro (backup automatico, oppure «Crea backup»).
2. Sul nuovo dispositivo, scegli un metodo di ripristino nella prima schermata e inserisci la tua frase di recupero (oppure il nome del tuo account e la frase segreta).
3. Quando la tua identità è tornata, il backup sul server viene trovato automaticamente e ti viene proposto un ripristino.

Non servono cavi né passaggi di file.

### Note

- **Se dimentichi la frase segreta, il recupero è impossibile.** Nemmeno chi lo ha creato può rimediare. Annotati la frase segreta in un altro luogo.
- L'inserimento della frase segreta per il backup automatico è necessario su ciascun dispositivo. Su un nuovo dispositivo, inseriscila ancora una volta.
- Ricrea un backup manuale quando le tue identità aumentano o quando cambi dispositivo.
- La cronologia delle chiamate non fa parte di un backup. Quando cambi dispositivo, la cronologia delle chiamate non si trasferisce sul nuovo dispositivo.

---

## 10. La casella di deposito e il modo di pensare i costi

- Le lettere per quando l'altra persona è offline vengono conservate, cifrate così come sono, nella «casella di deposito» del server di inoltro (al massimo 7 giorni).
- Il relè ha dei limiti per prevenire gli abusi (la quantità e la frequenza depositabili). Quando si raggiunge il limite, per quel periodo non si possono depositare nuove lettere, ma **le lettere già arrivate non scompaiono mai**. Sullo schermo vengono mostrati il motivo e il tempo di attesa.
- Se lo installi sul tuo server, i limiti li decidi tu.

Portata delle registrazioni che restano lato server (tutte vengono eliminate automaticamente e il contenuto non può essere letto):

| Cosa | Periodo di permanenza |
|---|---|
| Lettere non consegnate | Al massimo 7 giorni |
| Segnali di connessione | 5 minuti |
| Registrazioni di indirizzi e dispositivi | 90 giorni |
| Informazioni sui gruppi e sottoscrizioni alle notifiche | 30 giorni |

---

## 11. Come aggiornare (versione desktop)

1. Quando c'è una nuova versione, sullo schermo compare un avviso.
2. Premendo «Scarica», va a prendere la nuova versione (non si installa automaticamente).
3. Quando il download è terminato, premi «Installa» e riavvia.

Se qualcosa fallisce durante l'aggiornamento (per esempio, la verifica del file non coincide), **l'aggiornamento si ferma e il motivo viene mostrato sullo schermo**. Non è possibile tornare a una versione vecchia.

---

## 12. Quando qualcosa non va

| Sintomo | Cosa verificare |
|---|---|
| Non si riesce a inviare un messaggio | Verifica che l'orologio del tuo dispositivo non sia sfasato. Se l'orologio è sfasato, l'invio fallisce. |
| Non arriva all'altra persona | Attende nella casella di deposito finché l'altra persona apre l'app (al massimo 7 giorni). |
| Non si riesce a inviare un file | Verifica di non superare il limite di dimensione (50MB in individuale, circa 45KB nei gruppi) e che non sia bloccato come formato pericoloso. |
| I codici di conferma della chiamata non coincidono | Interrompi la chiamata e richiama. Non continuare mentre non coincidono. |
| Hai dimenticato la frase segreta | Il recupero è impossibile. Crea una nuova identità e avvisa di nuovo i tuoi interlocutori. |
| Hai perso il dispositivo | Se hai un backup, puoi recuperare su un nuovo dispositivo. Altrimenti, sarà una nuova identità. |

Le segnalazioni di malfunzionamenti vanno alla [pagina delle Issue](https://github.com/shizukutanaka/Breeze/issues), per favore.

---

## 13. Le promesse di Breeze

- Niente annunci pubblicitari. Né dentro l'app, né da nessuna parte.
- Nessun tracciamento. Nessuna analisi dell'uso, nessun meccanismo pubblicitario, nessuna vendita di dati.
- Chi lo ha creato non possiede i dati degli utenti. Lato server non esiste nemmeno un elenco degli account.
- Le conversazioni sono cifrate tra i dispositivi. Il server tratta solo buste che non può leggere.

Il confronto dettagliato con altri messenger è scritto nella «pagina di confronto» del repository, inclusi i punti in cui Breeze perde (il numero di utenti, il non aver ricevuto una verifica esterna, ecc.).

---

*Questo manuale riflette lo stato di Breeze al 9 dicembre 2026.*
