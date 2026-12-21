# RUNBOOK — Configurazione e run

## 0. Plugin WordPress "Nove C Blog Bot" (una volta sola)

Da dicembre 2026 il bot **non scrive più su WordPress**: l'anti-bot di
SiteGround blocca i server di GitHub. Il bot mette l'articolo in coda nel repo
(`ops/queue.json` + immagine in `ops/queue/img/`) e **il sito va a prenderlo**
ogni ora con il plugin.

Installazione (da computer, admin WordPress):
1. Scarica `wp-plugin/novec-blog-bot.zip` dal repo.
2. WP Admin → **Plugin → Aggiungi nuovo → Carica plugin** → scegli lo zip →
   **Installa** → **Attiva**.
3. Apri **Strumenti → Blog Bot** e premi **Controlla adesso**: deve dire
   "Nessun articolo nuovo in coda" (o importarne uno se c'è).

Aggiornamento a una versione nuova (es. 1.1.0): stessa procedura; WordPress
chiede se **sostituire il plugin attuale con quello caricato** → conferma.
Dalla 1.1.0 il plugin fa anche: tag `<title>` sugli articoli del blog (il
template non lo stampava), domande frequenti marcate per Google (FAQPage) e
l'indice per gli assistenti AI su **nove-c.com/llms.txt**.

Cosa garantisce il plugin: post sempre **programmato** (mai pubblicato
subito), almeno **2 ore** tra l'import e l'uscita (se arriva tardi slitta alle
10 del giorno dopo), **mai lo stesso articolo due volte** (anche se lo
cestini), immagine dal repo con alt = focus keyword (se manca: immagine di
riserva). Se un import fallisce arriva una **email** all'admin del sito; lo
stato e il registro sono in Strumenti → Blog Bot.

> Il controllo orario usa WP-Cron, che parte con le visite al sito. Per questo
> il bot gira la **domenica sera**: l'articolo esce lunedì alle 10, con tutta
> la notte per l'import.

## 1. Secret da configurare (una volta sola)

Repo → **Settings → Secrets and variables → Actions → New repository secret**.
I valori NON vanno mai nel codice:

| Nome secret | Valore | Dove recuperarlo |
|---|---|---|
| `ANTHROPIC_API_KEY` | API key Anthropic | console.anthropic.com → API Keys |
| `BRAVE_API_KEY` | token Brave Search | api-dashboard.search.brave.com (header `X-Subscription-Token`) |
| `OPENAI_API_KEY` | API key OpenAI (immagini) | platform.openai.com → API keys |

`WP_USER` e `WP_APP_PASSWORD` **non servono più** (il bot non accede a
WordPress): si possono cancellare dai Secrets e revocare l'Application
Password in WP (Utenti → Profilo).

Facoltativa, in **Settings → Secrets and variables → Actions → Variables**:
`OPENAI_IMAGE_MODEL` forza il modello delle immagini. Vuota (consigliato) =
il bot sceglie da solo il GPT Image più recente attivo sull'account.

## 2. Lanciare un run (3 modi, pattern §35)

1. **File-trigger (modo "da git", anche per l'agente)**: bumpa il numero in
   `ops/run.trigger` e committa su `main`. Ogni push che modifica quel file
   fa partire il workflow — non serve il permesso di dispatch.
2. **UI**: tab **Actions** → **NoveC SEO Blog** → **Run workflow**.
3. **Automatico**: cron (vedi sotto).

**Dove leggo l'esito (auto-commit log §35):** il run scrive l'output in
`ops/out/<timestamp>.log` e lo ricommitta su `main` (con `[skip ci]`). Quindi
basta un `git pull` per leggere diagnostica SEO + link admin alla bozza,
senza copia-incolla dai log delle Actions.

Verifica: entro un'ora l'articolo appare in WP tra i **programmati**
(categoria 3, focus keyword / titolo / meta su Rank Math). Stato e registro
dell'import: WP Admin → Strumenti → Blog Bot.

## 2.bis Gestire gli argomenti (MVP1.1)

**Cambiare la lista della rotazione** → file `topics.json`. Apri da GitHub
(anche da iPhone), modifica/aggiungi/riordina i `topics`. Ogni settimana esce
il primo non ancora pubblicato. `{{year}}` nei titoli diventa l'anno corrente.

**Lista finita → argomenti dalle notizie (trend)**: quando tutti i `topics`
sono usati, il bot NON ripubblica quelli vecchi (creava doppioni). Cerca le
notizie degli ultimi 14 giorni (query in `topics.json` → `trend`) e Claude
propone un argomento nuovo e attuale; se trova solo doppioni salta la
settimana (issue). Un topic aggiunto in lista ha sempre la precedenza.
Gli articoli "trend" parlano di novità: **leggili nella finestra di veto**.

**Forzare un articolo specifico (una novità) una tantum** → file `next.json`:
1. Apri `next.json`, scrivi il `titolo` (e idealmente `focus_keyword`, la
   frase chiave SEO esatta). Opzionali: `brief` (taglio) e `stile` (schema del
   testo: problem-solution | how-to-guide | faq-driven | numbers-first |
   comparison). Ogni campo ha accanto una nota `_aiuto_...` che spiega cosa scrivere.
   NB: lo `stile` è lo schema del TESTO, non il template grafico WordPress
   (quello lo mette lo script in automatico).
2. Committa su `main`. Parte un run che usa **quel** titolo invece della rotazione.
3. A run riuscito `next.json` **si svuota da solo** → la settimana dopo torna
   la rotazione normale. Niente da ripulire a mano.

> Lasciare `titolo` vuoto = rotazione normale. Se un run fallisce, l'override
> resta in `next.json` per il tentativo successivo.

## 3. Run automatico

Parte da solo ogni **domenica 17:00 UTC** (~18 ora italiana). L'articolo va
in coda, il sito lo importa nella notte come **programmato** e va online
**lunedì alle 09:00 UTC** (~10 ora italiana): la mattina hai la finestra per
rivederlo o cestinarlo. Mai pubblicazione immediata.

> GitHub disabilita i cron dopo 60 giorni di inattività del repo: se il repo
> resta fermo a lungo, riattiva il workflow dal tab Actions.

> Se un run **fallisce**, il workflow apre in automatico una **issue** sul repo
> (con link al run e coda di log): GitHub ti notifica, niente email da gestire.
