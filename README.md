# Social Media Downloader

Webapp Flask per estrarre immagini e video da contenuti pubblici di LinkedIn,
Instagram e TikTok, incollando il link del contenuto. YouTube non è supportato (vedi sotto).

Include anche due strumenti che lavorano interamente nel browser: un generatore gratuito di
sottotitoli (`/sottotitoli`, vedi "Generatore di sottotitoli") e un taglia-pause che toglie
silenzi, «ehm», rumori e momenti senza parole dai video (`/taglia-pause`, vedi "Taglia pause").

## Avvio rapido

```bash
cd linkedin-downloader
python -m venv venv
source venv/bin/activate   # su Windows: venv\Scripts\activate
pip install -r requirements.txt
python app.py
```

Poi apri http://localhost:5000 nel browser.

Pagine: `/` elenca gli strumenti, `/downloader` è il downloader, `/sottotitoli` il generatore di sottotitoli,
`/taglia-pause` il taglia-pause. La barra di navigazione comune è `templates/_nav.html`.

## Come funziona

1. Incolli un link pubblico di LinkedIn, Instagram o TikTok per cercare i media.
2. Per LinkedIn, Instagram e TikTok, il server cerca prima i media nella pagina:
   - i tag `<meta property="og:image">` per le immagini (di solito presenti anche
     senza login, perché servono alle anteprime social);
   - i tag `<meta property="og:video">` e le sorgenti video LinkedIn;
   - `yt-dlp` per ricavare le sorgenti video pubbliche da Instagram e TikTok.
3. Per Instagram si preferisce l'MP4 progressivo (video e audio già nello stesso file),
   inoltrato direttamente al browser tramite il proxy del server: il download parte subito
   e l'audio non va perso. Gli MP4 progressivi H.264/AAC con codec noti seguono lo stesso
   percorso. Per gli altri MP4 HTTPS supportati, FFmpeg unisce
   le tracce in streaming in un file MP4 copiando i codec originali, senza ricodificare il
   video. Questo mantiene la qualità sorgente e riduce l'attesa; il contenitore MP4 non
   converte però i codec, quindi la riproduzione dipende dal supporto del lettore ai codec
   originali (per esempio VP9). Se il formato non supporta lo streaming, si usa un job isolato.
   TikTok usa job in background; il browser controlla lo stato e scarica il file
   appena è pronto.
   I job si interrompono dopo 15 minuti:
   in questo modo un job bloccato può terminare con un errore chiaro senza occupare
   indefinitamente lo slot di download.

Lo stato dei job è conservato nella memoria del processo; i file pronti scadono dopo
30 minuti e vengono eliminati alla prima richiesta successiva. Viene preparato un solo
download alla volta; fino a 3 richieste successive restano in coda (stato `queued`) e
partono appena si libera lo slot, oltre si risponde 429. Un riavvio del servizio annulla i job in corso;
l'app deve restare su un solo processo Gunicorn perché i processi non condividono lo stato
dei job. L'endpoint
`/api/social-download` resta disponibile per compatibilità, ma esegue il download in modo
sincrono.

## Generatore di sottotitoli

La pagina `/sottotitoli` trascrive un video caricato dall'utente senza inviarlo al server:

- l'audio viene decodificato nel browser (Web Audio, 16 kHz mono) e passato a un Web Worker.
  Safari non decodifica i contenitori QuickTime (.mov, cioè ogni video iPhone): in quel caso
  `static/shared/aac-extract.js` estrae la traccia AAC dal file e la passa come stream ADTS;
- il worker (`static/shared/transcribe-worker.js`, guidato da `static/shared/transcriber.js` e
  condiviso con Taglia pause) usa [transformers.js](https://github.com/huggingface/transformers.js) 4.3.2 (da jsDelivr)
  con Whisper `onnx-community/whisper-base_timestamped` (Veloce) o
  `whisper-small_timestamped` (Precisa), su WebGPU se disponibile, altrimenti WASM.
  Il modello si scarica la prima volta (150–400 MB) e resta nella cache del browser;
- i timestamp per parola diventano sottotitoli brevi stile reel o classici su due righe
  (`static/sottotitoli/cues.js`, testato con `node --test tests/js/`);
- l'utente corregge il testo e scarica SRT, VTT, il testo, oppure il video con i sottotitoli
  impressi, creato con canvas + MediaRecorder in tempo reale (MP4 se il browser lo supporta,
  altrimenti WebM);
- l'aspetto dei sottotitoli impressi si sceglie nel pannello "Aspetto": 6 font (Google Fonts),
  colore del testo, effetto (contorno, riquadro, ombra) con il suo colore, dimensione e
  maiuscolo, più l'evidenziazione della parola pronunciata (colore o sfondo della parola), che
  usa i tempi per parola di Whisper; se l'utente cambia il numero di parole di una riga, i tempi
  vengono ridistribuiti in base alla lunghezza delle parole. `static/sottotitoli/caption-style.js` disegna sia l'anteprima sopra il video sia il
  video esportato, quindi l'anteprima è identica al risultato. La scelta resta salvata nel
  browser (localStorage).

Il server serve solo file statici: nessun costo di elaborazione. Limiti: 20 minuti e 600 MB per file.

## Taglia pause

La pagina `/taglia-pause` toglie le pause e tutti i momenti in cui nessuno dice parole di senso
compiuto («ehm», risate, rumori, false partenze) e restituisce un video compattato, sempre senza inviare il file al server:

- l'audio viene decodificato nel browser (`static/shared/media.js`, con lo stesso ripiego AAC per
  i .mov su Safari) e misurato a blocchi di 10 ms (`static/taglia-pause/silence.js`);
- la soglia tra parlato e silenzio si calcola dal file stesso (35% della distanza tra rumore di
  fondo e volume del parlato), quindi funziona sia in una stanza silenziosa sia con rumore
  ambiente; se il volume non cambia mai (per esempio musica continua) le pause non si trovano, ma
  i momenti senza parole sì;
- l'utente sceglie quali pause tagliare (oltre 1 s, 0,5 s o 0,3 s) e quanto margine lasciare
  intorno al parlato (0,25, 0,15 o 0,07 s); i rumori brevi dentro una pausa (click, respiri sotto
  80 ms) contano come pausa. Il risultato si aggiorna subito: statistiche, timeline del volume con
  le pause in rosso (cliccabile) e anteprima che salta le parti tagliate;
- esitazioni e rumori non sono silenzi, quindi servono le parole: subito dopo le pause la pagina
  trascrive l'audio in italiano con lo stesso Whisper dei sottotitoli (modello Veloce), ma con un
  prompt che contiene già delle esitazioni (`HESITATION_PROMPT`). Senza prompt Whisper le scrive
  come parole vere («è», «un») o le omette; con il prompt scrive «ehm», «uhm», «mmm», «eh».
  `static/taglia-pause/fillers.js` taglia questi suoni e le ripetizioni della stessa vocale
  («e e e»; una «e» o «e è» restano, perché sono parole). Ogni taglio finisce nel punto più
  silenzioso tra la parola e l'esitazione, per non lasciare l'attacco dell'«ehm». Se il modello
  si inceppa e ripete le stesse 1-3 parole 5 o più volte, in quel tratto non taglia niente.
  Taglia anche le false partenze: una parola troncata («mon- montaggio») o parole grammaticali
  ripetute («il il», «che il che il»); «molto molto» o «no no» restano;
- ogni tratto con del suono ma senza parole vere si taglia (`static/taglia-pause/speech.js`):
  `[Musica]`, `(risate)` e simili non sono parole. Whisper però salta a volte intere frasi dopo un
  rumore, quindi prima di tagliare ogni tratto sospetto (almeno 0,5 s di suono) viene riascoltato
  da solo e, se è lungo, a metà sempre più piccole (`static/taglia-pause/recheck.js`). I bordi del
  taglio si agganciano a dove la voce inizia o finisce davvero, perché i tempi del modello
  sbagliano anche di 0,3 s. Questi tagli sono in arancione sulla timeline; l'opzione si può spegnere;
- il video finale si crea come quello dei sottotitoli: canvas + MediaRecorder, riproducendo solo
  le parti che restano con due lettori nascosti che si alternano (mentre uno suona, l'altro è già
  posizionato sulla parte successiva), così i salti sono istantanei e la registrazione non si
  ferma mai (`static/taglia-pause/render.js`). Richiede circa la durata finale del video. I video
  4K escono in Full HD.

### Telefoni

iOS chiude una pagina che supera circa 2 GB di memoria e la ricarica senza errori. Per questo su
telefoni e tablet (`static/shared/device.js`):

- il riconoscimento vocale usa la versione semplice di ONNX Runtime: quella standard («asyncify»)
  fa consumare molta memoria al compilatore di Safari
  ([onnxruntime#26827](https://github.com/microsoft/onnxruntime/issues/26827));
- l'audio si trascrive a pezzi di 20 s e il worker si sostituisce ogni 40 s di audio, perché la
  memoria torna libera solo quando il worker finisce;
- dal file si legge solo la traccia audio, mai tutto il video;
- se la pagina si è chiusa durante l'ascolto, al ritorno lo spiega e spegne l'opzione
  (`static/taglia-pause/crash-guard.js`);
- il video finito si salva con un tocco dedicato: dal menu di condivisione o, oltre 80 MB, come
  download, perché Safari non legge dalla memoria un video così grande in un colpo solo.

Gli stili comuni ai due strumenti nel browser stanno in `static/css/workbench.css`.

## Hosting: Cloudflare Pages + Render

- **Cloudflare Pages** serve le pagine (`/`, `/downloader`, `/sottotitoli`, `/taglia-pause`) come file statici:
  sempre accese, senza attese, anche se Render è giù. Impostazioni del progetto Pages:
  comando di build `pip install -r requirements.txt && python scripts/build_static.py`,
  cartella di output `dist`, variabile `PYTHON_VERSION=3.13`. Lo script genera le pagine con
  Flask stesso, quindi sono identiche a quelle del server.
- **Render** esegue solo il downloader: `functions/api/[[path]].js` e `functions/healthz.js`
  inoltrano `/api/*` e `/healthz` al servizio Render (`cloudflare/proxy.js`; per cambiare
  server imposta la variabile `RENDER_ORIGIN` su Pages). Se Render non riesce ad avviarsi,
  l'API risponde 503 con un messaggio chiaro in italiano.
- Prova in locale: `python scripts/build_static.py && npx wrangler pages dev dist`.

## Limiti da conoscere (importanti)

- **Render gratuito si addormenta**: dopo 15 minuti senza visite l'istanza si spegne e la
  visita successiva aspetta 20-50 secondi. Il workflow `.github/workflows/keep-alive.yml`
  chiama `/healthz` ogni 10 minuti per tenerla sveglia (le 750 ore gratuite al mese bastano
  per un solo servizio sempre acceso). GitHub sospende i workflow pianificati dopo 60 giorni
  senza commit: se il sito torna lento, riattivalo dalla scheda Actions del repository.

- **YouTube non è supportato**: YouTube blocca gli IP dei datacenter (come quelli di Render)
  dopo poche richieste ("Sign in to confirm you're not a bot"), sia con `yt-dlp` sia con
  `pytubefix`; lo stesso succede da un server a Francoforte. I link YouTube ricevono quindi
  un errore 400 con un messaggio chiaro. Per riattivarlo servirebbero un proxy residenziale
  o i cookie di un account YouTube.
- **Instagram e musica con licenza**: dai server negli USA (come l'istanza Render in Oregon)
  Instagram fornisce senza audio le reel con musica protetta; lo stesso contenuto dall'Italia
  ha l'audio. Le reel con audio originale funzionano. Per le altre serve un server/proxy europeo.
- **Contenuti privati o che richiedono login**: se il contenuto non è visibile senza essere
  autenticati, questo strumento non troverà nulla di utile. Non implementa (e non
  dovrebbe implementare) l'uso di credenziali per bypassare il login.
- **Video**: LinkedIn genera spesso gli URL dei video dinamicamente via JavaScript,
  con link firmati e temporanei. Il metodo usato qui (ricerca nel sorgente HTML)
  funziona su alcuni post ma non su tutti. Per un'estrazione video più affidabile
  servirebbe un browser headless (es. Playwright) che esegua il JavaScript della
  pagina — è un passo successivo possibile, ma più pesante da installare e gestire.
- **FFmpeg**: Render lo include nel runtime Python nativo. Per l'avvio locale, installa
  FFmpeg e rendilo disponibile nel `PATH` se il formato selezionato richiede l'unione
  di tracce audio e video.
- **Instagram**: gli MP4 HTTPS gestiti in streaming che richiedono l'unione delle tracce
  vengono consegnati in MP4 senza ricodifica, per evitare l'attesa della conversione. I codec
  originali restano invariati: un MP4 che contiene VP9, per esempio, richiede un lettore che
  supporti VP9 in MP4; il solo suffisso `.mp4` non garantisce la compatibilità universale.
  I formati non gestibili in streaming usano ancora il job di preparazione.
  Per diagnosticare la durata, i log riportano byte e tempi delle fasi audio/video,
  della lettura della sorgente, dell'invio a FFmpeg, dell'attesa dell'output FFmpeg,
  dell'invio al browser e del primo output. I log HTTP includono solo il percorso,
  non la query string con gli URL firmati dei media.
- **Le piattaforme cambiano spesso la struttura delle pagine**: è normale che, nel tempo,
  questo script smetta di funzionare e vada aggiornato.
- **Termini di servizio**: LinkedIn vieta lo scraping automatizzato nei suoi Termini
  di Servizio. Usa questo strumento per uso personale (es. scaricare i tuoi stessi
  contenuti, o materiale che hai il permesso di riutilizzare), non come servizio
  pubblico o massivo.
- **Copyright**: le immagini e i video pubblicati da altri restano di proprietà
  dell'autore. Scaricarli non ti dà automaticamente il diritto di riutilizzarli.

## Possibili miglioramenti futuri

- Cache dei risultati per non ricaricare la stessa pagina più volte.
