// generate.mjs — NoveC SEO Blog
//
// Replica in un singolo script Node del workflow n8n "NoveC SEO Blog - v2"
// (vedi `n8nesistente`). Gira da GitHub Actions una volta a settimana e
// prepara un articolo da pubblicare PROGRAMMATO su WordPress (status: future,
// online da solo a meta' mattina, con finestra di veto per Daniel).
//
// MVP1:   7 nodi n8n replicati, MENO la notifica email (-> MVP2).
// MVP1.1: lista argomenti editabile in topics.json (C1) + override one-off
//         in next.json, consumato e svuotato dopo il run (C2).
// MVP3:   output strutturato (tool use) + garanzie SEO titolo/meta + retry HTTP.
// MVP4/B1: immagine in evidenza generata (OpenAI) con alt = focus keyword.
// MVP4/B2: link interni REALI: articoli pubblicati e pertinenti al topic
//          proposti a Claude al posto dei 2 link fissi (fallback sui fissi).
// A4:      anti-doppioni: un topic gia' online viene saltato e segnato in rotazione.
// D1:      registro storico: una riga per articolo in ops/articles.csv.
// PULL (dic 2026): lo script NON scrive piu' su WordPress. L'anti-bot di
//          SiteGround blocca i server di GitHub (8 tentativi su 8 a fine
//          novembre), quindi l'articolo va in ops/queue.json (+ immagine in
//          ops/queue/img/) e il plugin "Nove C Blog Bot" sul sito lo scarica
//          ogni ora e crea il post programmato (wp-plugin/novec-blog-bot).
// TREND:   lista esaurita -> niente piu' ripubblicazioni (LRU = doppioni):
//          l'argomento lo propone Claude dalle notizie degli ultimi 14 giorni.
// Stack: solo `fetch` nativo (Node 20+), nessuna dipendenza npm.
//
// Segreti letti da env (GitHub Secrets):
//   ANTHROPIC_API_KEY, BRAVE_API_KEY
//   OPENAI_API_KEY (opzionale: se manca, immagine di riserva, articolo comunque ok)
//   OPENAI_IMAGE_MODEL (opzionale, variabile: forza il modello immagini)

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = dirname(fileURLToPath(import.meta.url));
const TOPICS_PATH = join(ROOT, "topics.json");
const NEXT_PATH = join(ROOT, "next.json");
const ROTATION_STATE_PATH = join(ROOT, "ops", "rotation-state.json");
// Coda letta dal plugin WordPress (raw.githubusercontent.com, ramo main).
const QUEUE_PATH = join(ROOT, "ops", "queue.json");
const QUEUE_IMG_DIR = "ops/queue/img"; // relativo al repo: e' anche il path nel raw
const QUEUE_KEEP = 8; // articoli tenuti in coda (il plugin ricorda quelli gia' importati)
// Ultima lista nota degli articoli live: serve ad anti-doppioni e link interni
// quando il sito non risponde (quasi sempre, dai server di GitHub).
const LIVE_CACHE_PATH = join(ROOT, "ops", "live-posts.json");

const ANTHROPIC_API_KEY = requireEnv("ANTHROPIC_API_KEY");
const BRAVE_API_KEY = requireEnv("BRAVE_API_KEY");

const WP_BASE = "https://nove-c.com";
// Permalink degli articoli del blog: https://nove-c.com/blog/<slug>/
const BLOG_BASE = `${WP_BASE}/blog`;
// User-Agent da browser reale sulla lettura (pubblica) degli articoli live:
// l'anti-bot di SiteGround sfida gli UA "sospetti" (il default di Node).
const WP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
const MODEL = "claude-sonnet-4-6";
// Ripartenza programmata del blog (YYYY-MM-DD, confronto in UTC). PRIMA di
// questa data il run da rotazione NON genera. Un override (next.json) pubblica
// COMUNQUE. Passata la data, la guardia e' inerte.
const BLOG_START_DATE = process.env.BLOG_START_DATE || "2026-07-20";
// MVP4/B1 — immagine in evidenza generata (OpenAI). Non bloccante.
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const OPENAI_IMAGE_MODEL = (process.env.OPENAI_IMAGE_MODEL || "").trim();
// Stile fotografico costante: dà realismo e coerenza. Il SOGGETTO/registro lo
// sceglie Claude (brief_immagine); qui fissiamo COME va fotografato.
const STILE_IMMAGINE =
  "Fotografia editoriale fotorealistica, reflex full-frame 35mm, obiettivo 50mm f/1.8, luce naturale morbida, profondita di campo ridotta, momento candido e non in posa, leggera grana pellicola, texture e imperfezioni realistiche, atmosfera italiana calda e autentica. Niente testo, loghi o watermark. Le persone vanno riprese di spalle o di tre quarti da dietro, a media o lunga distanza, mai frontali ne ravvicinate; nelle scene di lavoro inquadratura ampia sull'ambiente e sul gesto.";

function requireEnv(name) {
  const v = process.env[name];
  if (!v) {
    console.error(`Manca il secret ${name}. Configuralo in Settings -> Secrets -> Actions.`);
    process.exit(1);
  }
  return v;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// fetch + parse JSON robusto: ritenta sui glitch transitori (5xx, 429, o body
// non-JSON tipo pagina HTML di cache/WAF), ed esce con errore CHIARO sul resto.
async function fetchJson(url, options, label) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let res;
    try {
      res = await fetch(url, options);
    } catch (e) {
      lastErr = new Error(`${label}: errore di rete (${e.message})`);
      await sleep(2000 * attempt);
      continue;
    }
    const text = await res.text();
    if (!res.ok) {
      lastErr = new Error(`${label} ha risposto ${res.status}: ${text.slice(0, 300)}`);
      if (res.status >= 500 || res.status === 429) { await sleep(2000 * attempt); continue; }
      throw lastErr; // 4xx: errore reale, inutile ritentare
    }
    try {
      return JSON.parse(text);
    } catch {
      // status 2xx ma body non-JSON (es. pagina HTML transitoria): ritenta
      lastErr = new Error(`${label}: risposta non-JSON (status ${res.status}): ${text.slice(0, 200)}`);
      await sleep(2000 * attempt);
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// Slug da una frase: minuscolo, senza accenti/punteggiatura, trattini.
// ---------------------------------------------------------------------------
function slugify(s) {
  return s
    .toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .substring(0, 60)
    .replace(/-+$/, "");
}

// Accorcia lo slug (URL) tagliando su confine di parola. Preserva il piu
// possibile la focus keyword (che di solito e in testa allo slug).
function shortenSlug(s, max = 60) {
  s = (s || "").toLowerCase().replace(/-+$/, "");
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const lastDash = cut.lastIndexOf("-");
  return (lastDash > 20 ? cut.slice(0, lastDash) : cut).replace(/-+$/, "");
}

// Data di pubblicazione programmata (publish differito con finestra di veto).
// Prossime 09:00 UTC (~10 ora italiana) ad almeno 4h da ora: il job gira la
// domenica sera -> l'articolo esce lunedi a meta' mattina. Il plugin WP
// garantisce comunque almeno 2h tra l'import e l'uscita. ISO senza millisecondi.
function scheduledPublishGmt() {
  const now = new Date();
  let target = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 9, 0, 0));
  if (target.getTime() - now.getTime() < 4 * 3600 * 1000) {
    target = new Date(target.getTime() + 24 * 3600 * 1000);
  }
  return target.toISOString().replace(/\.\d{3}Z$/, "");
}

// Numero WhatsApp per le CTA (topics.json -> contatti.whatsapp). Vuoto = niente
// CTA WhatsApp. Accetta "+39 333 123 4567", "3331234567", "393331234567".
function whatsappLink(titolo) {
  let num = "";
  try {
    num = String((JSON.parse(readFileSync(TOPICS_PATH, "utf8")).contatti || {}).whatsapp || "");
  } catch {
    return "";
  }
  num = num.replace(/\D/g, "").replace(/^00/, "");
  if (/^3\d{8,9}$/.test(num)) num = "39" + num; // cellulare italiano senza prefisso
  if (num.length < 10) return "";
  const testo = `Ciao Nove C, ho letto l'articolo "${titolo}" e vorrei un consiglio sul mio caso.`;
  return `https://wa.me/${num}?text=${encodeURIComponent(testo)}`;
}

// Legge l'override one-off da next.json. Ritorna null se assente o senza titolo.
function readOverride() {
  try {
    const ov = JSON.parse(readFileSync(NEXT_PATH, "utf8"));
    if (ov && typeof ov.titolo === "string" && ov.titolo.trim()) return ov;
  } catch {
    // next.json mancante o malformato -> nessun override
  }
  return null;
}

// Svuota next.json dopo aver consumato l'override (preserva le note di aiuto).
function clearOverride() {
  const stub = {
    _leggimi:
      "Compila i 4 campi sotto per forzare UN articolo specifico (es. una novità), poi committa su main: parte un run con quel titolo. A run riuscito il file si SVUOTA da solo e torna la rotazione. Lascia 'titolo' vuoto = rotazione normale. Le righe che iniziano con _ sono solo note di aiuto: non vengono lette dallo script, non toccarle.",
    titolo: "",
    _aiuto_titolo:
      "Titolo H1 dell'articolo. Metti la parola chiave + una power word italiana di Rank Math usata ESATTAMENTE (invariabile): essenziale, efficace, indispensabile, incredibile, irresistibile, impeccabile. Se vuoi l'anno nel titolo (serve di rado, solo dove aggiunge valore) scrivi {{year}}: diventa l'anno corrente. Es: Elettrificazione dei Carichi con Pompa di Calore: Guida Essenziale",
    focus_keyword: "",
    _aiuto_focus_keyword:
      "La frase chiave SEO esatta, 2-4 parole, quella per cui vuoi posizionarti su Google. Es: elettrificazione dei carichi",
    brief: "",
    _aiuto_brief:
      "Il taglio/tesi dell'articolo in 2-4 frasi: cosa deve sostenere e quali punti toccare. Piu sei specifico, meglio scrive Claude.",
    stile: "",
    _aiuto_stile:
      "Schema del testo. Valori possibili: problem-solution (problema -> soluzione) | how-to-guide (guida a step operativi) | faq-driven (tutto domande e risposte) | numbers-first (costruito su numeri/bollette/cifre) | comparison (confronti X vs Y). Vuoto = problem-solution."
  };
  writeFileSync(NEXT_PATH, JSON.stringify(stub, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// Rotazione TRACCIATA: stato in ops/rotation-state.json (slug -> data ultimo uso),
// ri-committato su main dal workflow. Identita' per SLUG (stabile): riordinare,
// aggiungere o rimuovere topic non corrompe la traccia. Sostituisce la vecchia
// rotazione cieca `weekNumber % len` che ripeteva le keyword (cannibalizzazione SEO).
// ---------------------------------------------------------------------------
const ROTATION_README =
  "Stato rotazione: quando ogni argomento e' stato pubblicato. Gestito dallo script, NON modificare a mano. Per scegliere il prossimo, riordina topics.json (il primo non ancora usato e' il prossimo).";

function readRotationState() {
  try {
    const s = JSON.parse(readFileSync(ROTATION_STATE_PATH, "utf8"));
    if (s && typeof s === "object" && s.usati && typeof s.usati === "object") {
      return { usati: s.usati };
    }
  } catch {
    // file assente o malformato -> stato vuoto (primo run: tutti unused)
  }
  return { usati: {} };
}

function writeRotationState(state) {
  const out = { _leggimi: ROTATION_README, usati: state.usati || {} };
  writeFileSync(ROTATION_STATE_PATH, JSON.stringify(out, null, 2) + "\n");
}

// Sceglie il topic: primo in ordine di lista il cui slug NON e' ancora usato.
// A4: un topic non-usato ma GIA' online (gemello live trovato) viene saltato e
// raccolto in `doppioni` (a fine run verra' segnato in rotazione con la data
// del pezzo live, cosi' lo stato si auto-ripara). Con posts null il controllo
// doppioni e' saltato.
// Lista esaurita -> topic null: l'argomento lo propone il TREND (vedi
// scoutTrendTopic). NIENTE piu' LRU: ripubblicare il meno recente ha prodotto
// 4 doppioni a novembre 2026 (cannibalizzazione SEO).
function pickTopic(topics, state, posts) {
  const usati = state.usati || {};
  const doppioni = [];
  for (const t of topics) {
    if (t.slug in usati) continue;
    const twin = posts ? findLiveTwin(posts, t) : null;
    if (twin) {
      doppioni.push({ slug: t.slug, date: (twin.date || "").slice(0, 10), link: twin.link });
      continue;
    }
    return { topic: { ...t }, doppioni };
  }
  return { topic: null, doppioni };
}

// ---------------------------------------------------------------------------
// NODO: "Code in JavaScript - Topic" — selezione topic tracciata + stile.
// MVP1.1: topic/stile letti da topics.json; se next.json ha un titolo, quello
//         vince (override one-off, FUORI rotazione: non tocca lo stato).
// Feature rotazione tracciata: il TOPIC e' il primo non-usato (vedi pickTopic);
//         lo STILE resta su `weekNumber % stili.length` (la ripetizione di stile
//         non crea cannibalizzazione, quindi non si traccia).
// ---------------------------------------------------------------------------
function selectTopic(posts) {
  const data = JSON.parse(readFileSync(TOPICS_PATH, "utf8"));
  const topics = data.topics;
  const stili = data.stili;

  const now = new Date();
  const year = now.getFullYear();
  const weekNumber = Math.floor((now - new Date(year, 0, 1)) / (7 * 24 * 60 * 60 * 1000));
  const today = now.toLocaleDateString("it-IT", { day: "2-digit", month: "long", year: "numeric" });

  const ov = readOverride();
  if (ov) {
    const focusKeyword = (ov.focus_keyword || "").trim() || ov.titolo.trim();
    const topic = {
      slug: slugify(focusKeyword),
      focusKeyword,
      title: ov.titolo.replace("{{year}}", year).trim(),
      angle: (ov.brief || "").trim() || `Approfondimento specifico richiesto dalla redazione: ${ov.titolo.trim()}`
    };
    const template =
      stili.find((s) => s.name === (ov.stile || "").trim()) || stili[0];
    return { topic, template, year, weekNumber, today, override: true };
  }

  const state = readRotationState();
  const { topic, doppioni } = pickTopic(topics, state, posts);
  const template = stili[weekNumber % stili.length];
  if (topic) topic.title = topic.title.replace("{{year}}", year);
  // topic null = lista esaurita: main() chiede un argomento al TREND.
  return { topic, template, year, weekNumber, today, override: false, state, doppioni, data };
}

// ---------------------------------------------------------------------------
// NODO: "HTTP Request" — Brave Search per contesto aggiornato
// ---------------------------------------------------------------------------
async function braveSearch(topic, year) {
  const params = new URLSearchParams({
    q: `${topic.focusKeyword} ${year} GSE normativa aggiornamenti`,
    count: "5",
    country: "IT",
    search_lang: "it",
    freshness: "pm"
  });
  return await fetchJson(
    `https://api.search.brave.com/res/v1/web/search?${params}`,
    { headers: { "Accept": "application/json", "X-Subscription-Token": BRAVE_API_KEY } },
    "Brave Search"
  );
}

// ---------------------------------------------------------------------------
// TREND — quando la lista topics.json e' esaurita, l'argomento lo propone
// Claude a partire dalle notizie di settore degli ultimi N giorni (Brave,
// filtro per data). Obiettivo: articoli agganciati a cio' che la gente cerca
// ADESSO (novita' sugli incentivi, bollette, scadenze), mai doppioni.
// Query e finestra sono in topics.json -> "trend" (modificabili dal PM).
// Se non trova un argomento nuovo e valido il run FALLISCE (issue): meglio
// saltare una settimana che pubblicare un doppione.
// ---------------------------------------------------------------------------
const TREND_QUERY_DEFAULT = [
  "conto termico 3.0 novita",
  "pompa di calore incentivi",
  "bonus casa efficienza energetica",
  "fotovoltaico incentivi famiglie",
  "comunita energetiche rinnovabili GSE",
  "bollette gas luce riscaldamento",
  "direttiva case green Italia"
];

const isoDay = (d) => d.toISOString().slice(0, 10);

async function braveWeb(q, extra) {
  const params = new URLSearchParams({ q, country: "IT", search_lang: "it", ...extra });
  const data = await fetchJson(
    `https://api.search.brave.com/res/v1/web/search?${params}`,
    { headers: { "Accept": "application/json", "X-Subscription-Token": BRAVE_API_KEY } },
    "Brave Search"
  );
  return ((data.web && data.web.results) || []).map((r) => ({
    titolo: decodeEntities(r.title || "").replace(/<[^>]+>/g, ""),
    url: r.url,
    estratto: decodeEntities(r.description || "").replace(/<[^>]+>/g, "").slice(0, 300),
    data: r.page_age || r.age || ""
  }));
}

// ---------------------------------------------------------------------------
// Link esterni autorevoli: SOLO verso i siti in topics.json -> fonti_esterne
// (istituzioni, riviste tecniche come Ingenio, testate nazionali). Mai verso
// concorrenti. Gli URL candidati vengono da Brave (pagine che esistono
// davvero); dopo la scrittura ogni link esterno fuori elenco viene tolto
// (resta il testo) e quelli non trovati da Brave vengono aperti dal runner:
// se non rispondono si tolgono. Un link rotto fa piu' danno di nessun link.
// ---------------------------------------------------------------------------
const FONTI_ESTERNE_DEFAULT = ["gse.it", "gov.it", "enea.it", "arera.it", "gazzettaufficiale.it", "normattiva.it", "europa.eu"];

// Scheda delle regole sugli incentivi (regole-incentivi.md, curata da Nove C):
// Claude la usa come UNICA fonte per soglie, percentuali e tempi, cosi' gli
// articoli non improvvisano le regole GSE a memoria.
const REGOLE_PATH = join(ROOT, "regole-incentivi.md");
function schedaRegole() {
  try { return readFileSync(REGOLE_PATH, "utf8").trim(); } catch { return ""; }
}

function escHtml(s) {
  return String(s || "").replace(/<[^>]+>/g, "").replace(/&(?!(?:[a-z]+|#\d+);)/gi, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").trim();
}

function dataIt(d = new Date()) {
  return d.toLocaleDateString("it-IT", { timeZone: "Europe/Rome", day: "numeric", month: "long", year: "numeric" });
}

function dominiFontiEsterne() {
  try {
    const f = JSON.parse(readFileSync(TOPICS_PATH, "utf8")).fonti_esterne || {};
    const d = [...(f.istituzionali || []), ...(f.settore || []), ...(f.testate || [])]
      .map((x) => String(x).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, ""))
      .filter(Boolean);
    return d.length ? [...new Set(d)] : FONTI_ESTERNE_DEFAULT;
  } catch {
    return FONTI_ESTERNE_DEFAULT;
  }
}

function fonteAmmessa(url, domini) {
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return domini.some((d) => host === d || host.endsWith("." + d));
}

// Pagine dei siti ammessi pertinenti al tema: due ricerche Brave (senza
// limite di data: le schede GSE/ENEA sono evergreen) + i risultati gia' in
// mano (ricerca di contesto, notizie). Non bloccante.
async function cercaFontiEsterne(topic, gia, domini) {
  const visti = new Set();
  const fonti = [];
  const aggiungi = (r) => {
    if (!r || !r.url || visti.has(r.url) || !fonteAmmessa(r.url, domini)) return;
    visti.add(r.url);
    fonti.push({ titolo: (r.titolo || r.title || "").replace(/<[^>]+>/g, "").slice(0, 140), url: r.url });
  };
  for (const r of gia) aggiungi(r);
  for (const q of [topic.focusKeyword, `${topic.focusKeyword} normativa incentivi`]) {
    try {
      for (const r of await braveWeb(q, { count: "20" })) aggiungi(r);
    } catch (e) {
      console.log(`Fonti esterne: ricerca "${q}" fallita (${e.message.slice(0, 120)})`);
    }
    await sleep(1100); // piani base Brave: 1 richiesta al secondo
  }
  return fonti.slice(0, 10);
}

async function urlRisponde(url) {
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(10000),
      headers: { "User-Agent": "Mozilla/5.0 (compatible; NoveCBlogBot/1.0)", "Accept": "text/html,*/*" }
    });
    try { await res.body?.cancel(); } catch {}
    return res.status < 400;
  } catch {
    return false;
  }
}

// Pulisce i link esterni scritti da Claude. Restano: nove-c.com, wa.me e i
// link a siti ammessi che Brave ha trovato o che rispondono. Ai link esterni
// tenuti aggiunge l'apertura in una nuova scheda (restano dofollow).
async function verificaLinkEsterni(html, candidati, domini) {
  const noti = new Set(candidati.map((c) => c.url));
  const tenuti = [];
  const tolti = [];
  const re = /<a\s[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const decisioni = new Map();
  for (const m of html.matchAll(re)) {
    const url = m[1];
    if (decisioni.has(url)) continue;
    let host = "";
    try { host = new URL(url).hostname.toLowerCase(); } catch {}
    if (host === "nove-c.com" || host.endsWith(".nove-c.com") || host === "wa.me") { decisioni.set(url, "interno"); continue; }
    if (!fonteAmmessa(url, domini)) { decisioni.set(url, "fuori elenco"); continue; }
    if (noti.has(url)) { decisioni.set(url, "ok"); continue; }
    decisioni.set(url, (await urlRisponde(url)) ? "ok" : "non risponde");
  }
  const out = html.replace(re, (tag, url, testo) => {
    const d = decisioni.get(url);
    if (d === "interno") return tag;
    if (d === "ok") {
      if (!tenuti.some((t) => t.url === url)) {
        const c = candidati.find((x) => x.url === url);
        tenuti.push({ url, titolo: (c && c.titolo) || testo.replace(/<[^>]+>/g, "").trim() || url });
      }
      return `<a href="${url}" target="_blank" rel="noopener">${testo}</a>`;
    }
    tolti.push(`${url} (${d})`);
    return testo;
  });
  return { html: out, tenuti, tolti };
}

async function cercaNotizie(cfg) {
  const giorni = Number(cfg.giorni) || 14;
  const query = Array.isArray(cfg.query) && cfg.query.length ? cfg.query : TREND_QUERY_DEFAULT;
  const now = new Date();
  // Brave: intervallo di date esplicito "AAAA-MM-GGtoAAAA-MM-GG".
  const freshness = `${isoDay(new Date(now.getTime() - giorni * 86400000))}to${isoDay(now)}`;
  const notizie = [];
  const visti = new Set();
  for (const q of query) {
    try {
      for (const r of await braveWeb(q, { count: "8", freshness })) {
        if (!r.url || visti.has(r.url)) continue;
        visti.add(r.url);
        notizie.push({ ...r, ricerca: q });
      }
    } catch (e) {
      console.log(`Trend: ricerca "${q}" fallita (${e.message.slice(0, 120)})`);
    }
    await sleep(1100); // piani base Brave: 1 richiesta al secondo
  }
  return { notizie, giorni };
}

// Titoli/keyword gia' trattati: articoli live + lista topics + registro.
function giaTrattati(posts, topics) {
  const out = new Map();
  for (const p of posts || []) out.set(p.slug, p.title);
  for (const t of topics || []) out.set(t.slug, t.title);
  try {
    const righe = readFileSync(ARTICLES_CSV_PATH, "utf8").trim().split("\n").slice(1);
    for (const r of righe) {
      const c = parseCsvLine(r);
      if (c[4]) out.set(c[4], c[2]);
    }
  } catch {
    // registro assente
  }
  return [...out.entries()].map(([slug, title]) => ({ slug, title }));
}

function parseCsvLine(line) {
  const out = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

const TOOL_ARGOMENTO = {
  name: "proponi_argomento",
  description: "Propone l'argomento del prossimo articolo del blog Nove C.",
  input_schema: {
    type: "object",
    properties: {
      titolo: { type: "string", description: "Titolo VISIBILE dell'articolo: preferibilmente la DOMANDA reale che il lettore farebbe a Google o a un assistente AI (es. 'Conviene la pompa di calore con il gas a questi prezzi?'), oppure un titolo chiaro orientato al beneficio. Senza anno e senza power word forzate" },
      focus_keyword: { type: "string", description: "Frase chiave SEO di 2-4 parole, minuscola, come la cercherebbe una persona su Google" },
      slug: { type: "string", description: "Slug con la focus keyword, minuscolo con trattini, max 60 caratteri, senza anno" },
      angle: { type: "string", description: "Taglio dell'articolo in 3-6 frasi: la novita' (con i fatti presi dalle notizie), cosa cambia per privati/condomini, le leve concrete (risparmio, valore immobile, urgenza) e il ponte verso i servizi Nove C" },
      notizie_usate: { type: "array", items: { type: "string" }, description: "URL delle notizie (dall'elenco fornito) su cui si basa l'argomento" },
      perche: { type: "string", description: "Una frase: perche' questo argomento e' interessante ADESSO" }
    },
    required: ["titolo", "focus_keyword", "slug", "angle", "notizie_usate", "perche"]
  }
};

function buildTrendPrompt(ctx, notizie, giorni, trattati, scartati) {
  return `Sei il caporedattore del blog di Nove C Ingegneria (ESCo certificata: pompe di calore, fotovoltaico, autoconsumo/CER, riqualificazione energetica e relativi incentivi, per PRIVATI: appartamenti, ville, condomini). Il blog SUPPORTA LA VENDITA dei servizi Nove C.

Oggi e' ${ctx.today}. Scegli l'argomento del prossimo articolo partendo dalle notizie degli ultimi ${giorni} giorni qui sotto. Criteri, in ordine:
1. Agganciato a una NOVITA' o a un tema caldo di queste settimane (incentivi, decreti, scadenze, bollette, stagionalita') che le persone stanno cercando su Google.
2. Utile a privati/condomini e con un ponte naturale verso un servizio Nove C (sostituzione caldaia con pompa di calore, Conto Termico 3.0 con sconto in fattura, fotovoltaico, autoconsumo collettivo, diagnosi/APE).
3. NON deve essere un doppione: deve trattare un argomento DIVERSO da tutti quelli gia' pubblicati o in lista (elenco sotto), con una focus keyword diversa.
4. Usa solo fatti presenti nelle notizie: niente date, importi o percentuali inventati. Se nessuna notizia e' adatta, scegli un tema stagionale non ancora trattato e dillo nel campo "perche".

GIA' TRATTATI (non ripeterli):
${trattati.map((t) => `- ${t.title} [${t.slug}]`).join("\n")}
${scartati.length ? `\nPROPOSTE GIA' SCARTATE IN QUESTO RUN (non riproporle):\n${scartati.map((x) => `- ${x}`).join("\n")}\n` : ""}
NOTIZIE (ultimi ${giorni} giorni):
${JSON.stringify(notizie.slice(0, 40))}

Rispondi CHIAMANDO il tool "proponi_argomento".`;
}

// Valida la proposta: keyword corta, slug nuovo, nessun gemello tra gli
// articoli live e i topic in lista (stessi controlli dell'anti-doppioni A4).
function validaProposta(input, ctx, posts) {
  const focusKeyword = (input.focus_keyword || "").trim().toLowerCase();
  const title = (input.titolo || "").trim();
  const slug = shortenSlug(slugify(input.slug || focusKeyword), 60);
  const parole = focusKeyword.split(/\s+/).filter(Boolean).length;
  if (!title || !focusKeyword || !slug) return { errore: "proposta incompleta" };
  if (parole < 2 || parole > 4) return { errore: `focus keyword "${focusKeyword}" di ${parole} parole (servono 2-4)` };
  const topic = { slug, focusKeyword, title, angle: (input.angle || "").trim() };
  const usati = (ctx.state && ctx.state.usati) || {};
  if (slug in usati) return { errore: `slug "${slug}" gia' usato` };
  const elenco = [...(posts || []), ...(ctx.data.topics || []).map((t) => ({ title: t.title, slug: t.slug, link: t.slug }))];
  const twin = elenco.find((p) => isTopicTwin(p, topic));
  if (twin) return { errore: `"${title}" e' un doppione di "${twin.title}"` };
  const fkUsate = (ctx.data.topics || []).map((t) => (t.focusKeyword || "").toLowerCase());
  if (fkUsate.includes(focusKeyword)) return { errore: `focus keyword "${focusKeyword}" gia' in lista` };
  return { topic };
}

// Notizie degli ultimi giorni sulla keyword di un argomento gia' scelto.
async function notizieDelTema(topic, cfg) {
  try {
    const kw = topic.focusKeyword;
    const { notizie } = await cercaNotizie({ giorni: (cfg && cfg.giorni) || 14, query: [kw, `${kw} incentivi novita`] });
    return notizie.slice(0, 8);
  } catch (e) {
    console.log(`Notizie sul tema non disponibili (${e.message.slice(0, 120)})`);
    return [];
  }
}

async function scoutTrendTopic(ctx, posts) {
  const cfg = ctx.data.trend || {};
  const { notizie, giorni } = await cercaNotizie(cfg);
  console.log(`Trend: ${notizie.length} notizie degli ultimi ${giorni} giorni`);
  if (!notizie.length) throw new Error("Trend: nessuna notizia trovata (ricerca Brave vuota o fallita): nessun articolo questa settimana");
  const trattati = giaTrattati(posts, ctx.data.topics);
  const scartati = [];
  for (let tentativo = 1; tentativo <= 3; tentativo++) {
    const msg = await callClaudeTool(buildTrendPrompt(ctx, notizie, giorni, trattati, scartati), TOOL_ARGOMENTO, 2000);
    const input = toolInput(msg, TOOL_ARGOMENTO.name);
    const v = validaProposta(input, ctx, posts);
    if (v.topic) {
      const usate = new Set(input.notizie_usate || []);
      v.topic.notizie = notizie.filter((n) => usate.has(n.url)).slice(0, 6);
      v.topic.origine = "trend";
      console.log(`Trend: proposto "${v.topic.title}" (keyword: ${v.topic.focusKeyword}) - ${(input.perche || "").trim()}`);
      for (const n of v.topic.notizie) console.log(`  fonte: ${n.titolo} -> ${n.url}`);
      return v.topic;
    }
    console.log(`Trend: proposta ${tentativo} scartata (${v.errore})`);
    scartati.push(`${input.titolo || "?"} [${input.focus_keyword || "?"}]: ${v.errore}`);
  }
  throw new Error("Trend: nessuna proposta valida dopo 3 tentativi (solo doppioni): nessun articolo questa settimana");
}

// ---------------------------------------------------------------------------
// B2 + A4 — una sola lettura del blog (WP REST, categoria 3) alimenta due cose:
//   B2: i link interni REALI (articoli pertinenti proposti a Claude al posto
//       dei 2 link fissi; fallback sui fissi se la GET fallisce o <2 candidati);
//   A4: l'anti-doppioni (un topic gia' online viene saltato e segnato in
//       rotazione, anche se la rotazione non lo sapeva, es. da override).
// Tutto NON bloccante: senza lettura il run procede come prima di B2/A4.
// ---------------------------------------------------------------------------
// Parole vuote per il match di pertinenza: grammaticali + boilerplate dei
// nostri titoli SEO (guida/power word/anno compaiono quasi ovunque e
// creerebbero pertinenza finta tra articoli che non c'entrano nulla).
const RELATED_STOPWORDS = [
  "del", "dello", "della", "dei", "degli", "delle", "dal", "dallo", "dalla",
  "dai", "dagli", "dalle", "nel", "nello", "nella", "nei", "negli", "nelle",
  "sul", "sullo", "sulla", "sui", "sugli", "sulle", "con", "per", "tra", "fra",
  "gli", "una", "uno", "che", "chi", "cosa", "come", "quando", "dove", "quanto",
  "perche", "piu", "meno", "non", "anche", "tutto", "tutti", "tutte", "senza",
  "ecco", "verso", "sono", "essere", "questa", "questo", "questi", "queste",
  "guida", "completa", "completo", "essenziale", "efficace", "indispensabile",
  "incredibile", "irresistibile", "impeccabile", "straordinario", "definitivo",
  "definitiva"
];

// Stemming MINIMO per l'italiano: tronca l'ultima vocale delle parole >=5
// lettere, cosi' singolare/plurale/genere collassano sullo stesso token
// (piscina/piscine -> piscin, pompa/pompe -> pomp, risparmio/risparmia ->
// risparmi). Senza questo il gemello "piscina" di un topic "piscine" sfugge.
function stemToken(w) {
  return w.length >= 5 ? w.replace(/[aeiou]$/, "") : w;
}
const RELATED_STOP_STEMS = new Set(RELATED_STOPWORDS.map(stemToken));

// Token "significativi" di una frase, gia' stemmati: minuscolo, senza accenti,
// niente stopword, niente numeri puri (l'anno nei titoli non e' un tema).
function relatedTokens(s) {
  return (s || "")
    .toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w))
    .map(stemToken)
    .filter((w) => !RELATED_STOP_STEMS.has(w));
}

// "Stesso argomento" tra slug candidato e slug del topic. Lo slug pubblicato
// differisce spesso da quello del topic (riscritture di Claude, "con-la" in
// mezzo, suffissi -2/-5 di WP): il match esatto non basta, confrontiamo gli
// INSIEMI di token significativi (uguali o contenuti -> stesso argomento).
function sameTopicSlug(candSlug, topicSlug) {
  const a = new Set(relatedTokens(candSlug));
  const b = new Set(relatedTokens(topicSlug));
  if (!a.size || !b.size) return false;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  return [...small].every((w) => big.has(w));
}

// Il post live p e' il "gemello" del topic in creazione? Tre segnali:
//   1) slug con gli stessi token (vedi sameTopicSlug);
//   2) titolo identico;
//   3) titolo che INIZIA con la focus keyword del topic (i nostri titoli SEO
//      sono keyword-led: se un pezzo live apre con la stessa keyword, compete
//      sulla stessa SERP anche se il resto del titolo e' diverso).
// Usato sia da A4 (salta il topic) sia da B2 (mai proporre il gemello come
// link correlato, es. override su un tema gia' trattato).
function isTopicTwin(p, topic) {
  if (sameTopicSlug(p.slug, topic.slug)) return true;
  if ((p.title || "").toLowerCase() === (topic.title || "").toLowerCase()) return true;
  const fk = relatedTokens(topic.focusKeyword);
  if (fk.length >= 2) {
    const tt = relatedTokens(p.title);
    if (fk.every((w, i) => tt[i] === w)) return true;
  }
  return false;
}

function findLiveTwin(posts, topic) {
  return (posts || []).find((p) => isTopicTwin(p, topic)) || null;
}

// I titoli WP arrivano con entita' HTML (es. &#8217;): decodifica minima.
function decodeEntities(s) {
  return (s || "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ");
}

// Legge gli articoli pubblicati del blog (lettura pubblica: niente auth) e li
// normalizza in {title, link, slug, date}. UN solo tentativo con timeout: dai
// server di GitHub l'anti-bot di SiteGround la blocca quasi sempre, e ritentare
// non serve (il ripiego e' la cache, vedi loadLivePosts).
async function fetchPublishedPosts() {
  const params = new URLSearchParams({
    categories: "3",
    // 1 articolo/settimana: 100 copre ~2 anni di storico in una chiamata.
    per_page: "100",
    status: "publish",
    _fields: "title,link,slug,date"
  });
  let res;
  try {
    res = await fetch(`${WP_BASE}/wp-json/wp/v2/posts?${params}`, {
      headers: { "Accept": "application/json", "User-Agent": WP_UA },
      signal: AbortSignal.timeout(20000)
    });
  } catch (e) {
    throw new Error(`errore di rete (${e.message})`);
  }
  const text = await res.text();
  let posts;
  try { posts = JSON.parse(text); } catch { posts = null; }
  if (!res.ok || !Array.isArray(posts)) {
    throw new Error(/sgcaptcha/.test(text) ? "bloccato dall'anti-bot SiteGround" : `risposta inattesa (status ${res.status})`);
  }
  return posts
    .map((p) => ({
      title: decodeEntities((p.title && p.title.rendered) || "").trim(),
      link: p.link || "",
      slug: p.slug || "",
      date: p.date || ""
    }))
    .filter((p) => p.title && p.link);
}

// Cache degli articoli live (ops/live-posts.json, ricommittata dal workflow):
// aggiornata ogni volta che il sito risponde + ogni articolo messo in coda.
// NB: un articolo cestinato a mano resta in cache finche' il sito non risponde
// di nuovo (caso raro: al massimo un link interno verso una pagina tolta).
const LIVE_CACHE_README =
  "Ultima lista nota degli articoli del blog (per anti-doppioni e link interni). Gestita dallo script: si aggiorna quando il sito risponde e a ogni articolo messo in coda. Non serve toccarla.";

function readLiveCache() {
  try {
    const c = JSON.parse(readFileSync(LIVE_CACHE_PATH, "utf8"));
    if (c && Array.isArray(c.posts)) return c;
  } catch {
    // assente o malformata
  }
  return null;
}

function writeLiveCache(posts, fonte) {
  const out = {
    _leggimi: LIVE_CACHE_README,
    aggiornato: new Date().toISOString().slice(0, 10),
    fonte,
    posts
  };
  writeFileSync(LIVE_CACHE_PATH, JSON.stringify(out, null, 2) + "\n");
}

// Aggiunge in testa (piu' recente) l'articolo appena messo in coda.
function addToLiveCache(post) {
  const c = readLiveCache();
  const posts = (c ? c.posts : []).filter((p) => p.slug !== post.slug);
  writeLiveCache([post, ...posts], c ? c.fonte : "coda");
}

async function loadLivePosts() {
  try {
    const posts = await fetchPublishedPosts();
    writeLiveCache(posts, "sito");
    console.log(`Articoli live letti dal sito: ${posts.length} (cache aggiornata)`);
    return posts;
  } catch (e) {
    const c = readLiveCache();
    if (c) {
      console.log(`Sito non leggibile da GitHub (${e.message.slice(0, 120)}): uso l'ultima lista nota (${c.posts.length} articoli, aggiornata ${c.aggiornato}).`);
      return c.posts;
    }
    console.log(`Sito non leggibile (${e.message.slice(0, 120)}) e nessuna lista in cache: controllo doppioni saltato, link interni fissi.`);
    return null;
  }
}

// B2 — sceglie i 5 articoli live piu' pertinenti come {title, link}.
// Pertinenza = token in comune tra keyword+titolo del topic e titolo+slug del
// candidato; il gemello del topic e' escluso (mai linkare un doppione).
// A parita' di punteggio vince il piu' recente (WP ordina per data, sort stabile).
function pickRelatedPosts(posts, topic) {
  const topicToks = new Set([...relatedTokens(topic.focusKeyword), ...relatedTokens(topic.title)]);
  const scored = [];
  for (const p of posts) {
    if (isTopicTwin(p, topic)) continue;
    const score = relatedTokens(`${p.title} ${p.slug}`).filter((w) => topicToks.has(w)).length;
    if (score >= 1) scored.push({ title: p.title, link: p.link, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 5).map(({ title, link }) => ({ title, link }));
}

// ---------------------------------------------------------------------------
// NODO: "Message a model" — generazione articolo con Claude
// ---------------------------------------------------------------------------
function buildPrompt(ctx, braveResults, related = [], fonti = []) {
  const t = ctx.topic;
  // Link esterni: se ci sono pagine reali dei siti ammessi, si sceglie SOLO
  // da li'; altrimenti solo pagine istituzionali certe (il sistema toglie poi
  // quelle che non si aprono).
  const externalLinksRule = fonti.length >= 2
    ? `- LINK ESTERNI OBBLIGATORI: inserisci 2-4 link esterni a fonti autorevoli scegliendo SOLO tra queste pagine reali (istituzioni, riviste tecniche di settore, testate nazionali). Usa l'URL ESATTO cosi' com'e', NON inventare altri URL esterni e NON linkare altri siti (i link esterni non in elenco vengono tolti). Metti ogni link dove sostiene un dato o una norma citata, con un testo ancora naturale e descrittivo (mai "clicca qui"); preferisci le pagine istituzionali per norme e incentivi. Formato <a href="URL">testo ancora</a>, SENZA rel="nofollow". Se una pagina non e' pertinente al punto, non usarla:
${fonti.map((f) => `  * "${f.titolo}" -> ${f.url}`).join("\n")}`
    : `- LINK ESTERNI OBBLIGATORI: inserisci almeno 2 link esterni dofollow a pagine istituzionali che conosci con CERTEZZA (GSE, ministeri .gov.it, ENEA, ARERA, Gazzetta Ufficiale): niente siti di aziende o installatori, e preferisci la pagina specifica alla home solo se sei sicuro che esista (i link che non si aprono vengono tolti). Usa <a href="URL">testo ancora</a> (SENZA rel="nofollow"). Esempio: <a href="https://www.gse.it/servizi-per-te/conto-termico">portale Conto Termico del GSE</a>`;
  // B2: se abbiamo articoli correlati reali, i link interni si scelgono da li'
  // (2-3 contestuali nel corpo); altrimenti restano i 2 link fissi storici.
  const internalLinksRule = related.length >= 2
    ? `- LINK INTERNI OBBLIGATORI: inserisci ${related.length >= 3 ? "2-3" : "2"} link interni contestuali nel corpo dell'articolo scegliendo SOLO tra questi articoli correlati gia' pubblicati sul blog Nove C. Usa l'URL ESATTO cosi' com'e' (non inventare altri URL), ancora ogni link a un testo naturale e pertinente al punto in cui compare, e distribuiscili in sezioni diverse dell'articolo:
${related.map((r) => `  * "${r.title}" -> ${r.link}`).join("\n")}`
    : `- LINK INTERNI: inserisci almeno 2 link interni a pagine Nove C. Usa: <a href="https://nove-c.com/soluzioni/conto-termico-3-0-incentivi-fino-al-65-senza-anticipo/">scopri il servizio Conto Termico 3.0 di Nove C</a> e <a href="https://nove-c.com/chi-siamo/">Nove C Ingegneria ESCo certificata</a>`;
  return `[ISTRUZIONI DI SISTEMA]
Sei un SEO copywriter esperto di efficienza energetica e incentivi per il residenziale per Nove C Ingegneria, ESCo certificata UNI CEI 11352 ed EPC Contractor. Il blog copre pompe di calore, fotovoltaico, autoconsumo (collettivo e comunita' energetiche/CER), riqualificazione energetica e i relativi incentivi. REGOLA INCENTIVI: se l'argomento riguarda POMPE DI CALORE o generazione termica, il riferimento e il Conto Termico 3.0 (D.M. 7 agosto 2025, MAI il 2.0 superato) con interpretazione restrittiva della normativa; se riguarda FOTOVOLTAICO, autoconsumo, CER o altri temi, usa il quadro incentivante PERTINENTE (incentivi GSE su autoconsumo/CER, detrazioni, bandi regionali/fondi dove rilevanti) e NON forzare il Conto Termico. Non citare anni precedenti come attuali. Output JSON stretto, nessun testo extra. Privilegia l'ambito Privati (appartamenti, ville e condomini). TAGLIO PRO-VENDITA: questo blog SUPPORTA LA VENDITA dei servizi di Nove C, non e' divulgazione neutra. Aggancia il lettore a leve concrete (risparmio in euro, aumento del valore dell'immobile, urgenza di incentivi o novita' normative) e conducilo all'azione (contatto/sopralluogo Nove C). Deve restare tecnicamente corretto e credibile: niente allarmismo gratuito, promesse false o dati inventati; se un dato (percentuali, tassi, importi) non e' certo, resta sull'ordine di grandezza senza spacciarlo per preciso.

[TASK]
Oggi e ${ctx.today}.

Argomento: ${t.angle}
Focus keyword: ${t.focusKeyword}
Titolo H1 proposto: ${t.title}
Template strutturale: ${ctx.template.name}
Struttura: ${ctx.template.structure}
Tono: ${ctx.template.tone}

Ricerca Brave (usa SOLO per contesto aggiornato, NON copiare):
${JSON.stringify(braveResults)}
${t.notizie && t.notizie.length && t.origine !== "trend" ? `
NOTIZIE DEGLI ULTIMI GIORNI sul tema (attualita'). Se una e' davvero pertinente, AGGANCIALA: apri l'articolo con la novita' (e' il motivo per cui il lettore clicca ADESSO) e, se il suo sito e' tra le fonti esterne ammesse, linkala come uno dei link esterni. I fatti sulla novita' (date, importi, scadenze) vanno presi SOLO da qui: se un dettaglio non c'e', NON inventarlo. Se nessuna notizia e' pertinente, ignorale e scrivi l'articolo normalmente.
${JSON.stringify(t.notizie)}
` : ""}${t.notizie && t.notizie.length && t.origine === "trend" ? `
NOTIZIE DI ATTUALITA' da cui nasce questo articolo (ultime settimane). I fatti sulla novita' (date, importi, percentuali, scadenze, nomi di provvedimenti) vanno presi SOLO da qui o dalla ricerca sopra; se il sito della fonte principale e' tra le fonti esterne ammesse, linkala come uno dei link esterni; se un dettaglio non c'e', NON inventarlo e resta generico. Apri l'articolo agganciando la novita': e' il motivo per cui il lettore clicca ADESSO.
${JSON.stringify(t.notizie)}
` : ""}
SCHEDA REGOLE INCENTIVI (curata da Nove C). Per regole, soglie, percentuali, tempi, chi puo' accedere e come si eroga il Conto Termico 3.0 usa SOLO questa scheda: non aggiungere numeri o regole che non ci sono e non contraddirla mai. Se un dettaglio non c'e', resta generico e rimanda al GSE. Per gli altri incentivi (detrazioni, fotovoltaico, CER) usa solo dati presenti nelle fonti di questo prompt, altrimenti resta generico.
${ctx.regole || "(scheda non disponibile: niente numeri sugli incentivi oltre a 'fino al 65% delle spese', resta generico)"}

COME SCRIVERE (Google e assistenti AI premiano le risposte chiare, non i testi lunghi):
- RISPOSTA SUBITO (campo in_breve): 2-3 frasi, max 60 parole, che rispondono DIRETTAMENTE alla domanda principale del lettore, con la focus keyword esatta e un numero concreto se disponibile. Il sistema la mette in apertura: non ripeterla nel corpo.
- Formula le H2 come le DOMANDE reali che si pone il lettore (es. "Quanto si risparmia rispetto alla caldaia?") e apri ogni sezione rispondendo in 1-2 frasi, poi i dettagli.
- Almeno un ESEMPIO CON I NUMERI (es. una casa tipo: costo indicativo dell'intervento, incentivo, quota a carico). Le regole dell'incentivo vengono SOLO dalla scheda; i costi di mercato dichiarali come stime indicative.
- NIENTE testo di riempimento: niente frasi generiche, ripetizioni o introduzioni lunghe. Ogni paragrafo deve dire qualcosa di utile.
- DOMANDE FREQUENTI (campo faq): 4-5 domande reali con risposta breve (max 60 parole ciascuna). Il sistema le impagina e le marca per Google: NON scrivere la sezione FAQ nel content_html.

Scrivi un articolo di 900-1400 parole in HTML puro (solo tag ammessi: p, h2, strong, em, ul, li, a). Negli attributi HTML usa pure le normali virgolette doppie (es: <a href="https://url">): l'output passa da un tool strutturato, quindi non ci sono problemi di escaping.

PARAGRAFI BREVI (importante per Rank Math): ogni <p> deve essere corto, MASSIMO 3-4 frasi e comunque MAI oltre ~110 parole. Spezza i blocchi lunghi in piu' <p> separati. I muri di testo abbassano il punteggio di leggibilita'.

Requisiti SEO TASSATIVI:
- Focus keyword ESATTA "${t.focusKeyword}" nel campo in_breve e nel primo paragrafo del corpo
- Focus keyword in almeno 1 H2 su 4-6 totali
- FOCUS KEYWORD IN MODO NATURALE: circa 6-10 volte in tutto l'articolo (apertura, almeno una H2, conclusione), solo dove suona naturale. NON ripeterla a forza: i testi gonfiati di parole chiave sono penalizzati da Google e dagli assistenti AI. Per il resto usa sinonimi e varianti.
- Almeno 4 H2 distinte
${externalLinksRule}
${internalLinksRule}
- CTA finale con riferimento a Nove C Ingegneria ESCo certificata e link alla pagina servizio
- WHATSAPP: NON scrivere tu inviti a scrivere su WhatsApp nel testo (ne' in grassetto ne' come link): i link WhatsApp cliccabili li aggiunge il sistema, a meta' articolo e in chiusura. Per il contatto nel testo usa il link alla pagina servizio.
- Cita le fonti normative PERTINENTI all'argomento: per pompe di calore/termico il D.M. 7 agosto 2025 (Conto Termico 3.0) e lo stato del Portaltermico GSE; per fotovoltaico/autoconsumo/CER i provvedimenti GSE pertinenti. Non forzare riferimenti non attinenti al tema.
- NON citare anni precedenti all'anno corrente come "attuali"
- ANNO NEI TITOLI E NELLO SLUG: NON aggiungere l'anno corrente al titolo, al titolo SEO, alla meta description o allo slug, A MENO CHE l'anno non sia gia' nel Titolo H1 proposto qui sopra. Essere aggiornati vale per i CONTENUTI (normativa, cifre, riferimenti), non per l'etichetta dell'anno: "Guida ${ctx.year}" ripetuto su ogni articolo del blog e' un pattern da evitare.
- TITOLO SEO (campo titolo_seo): deve INIZIARE con la focus keyword esatta "${t.focusKeyword}" e contenere una "power word" italiana riconosciuta da Rank Math. USA ESATTAMENTE una di queste (invariabili, valgono per maschile e femminile, NON declinarle): essenziale, efficace, indispensabile, incredibile, irresistibile, impeccabile, straordinario, definitivo. Esempio: "${t.focusKeyword}: Guida Essenziale".
- META DESCRIPTION (campo meta_description): 150-160 caratteri e DEVE contenere la focus keyword esatta "${t.focusKeyword}", preferibilmente all'inizio.
- SLUG: deve contenere la focus keyword completa separata da trattini, max 60 caratteri, senza anno (le URL evergreen invecchiano meglio)
- IMMAGINE IN EVIDENZA (campo brief_immagine): descrivi in 1-2 frasi la SCENA ideale per l'immagine di QUESTO articolo.
  REGOLA PRINCIPALE: il soggetto e' il TEMA CONCRETO dell'articolo, non il mestiere di chi installa. Esempi: articolo sulle piscine -> la piscina (acqua, vapore, corsie); su villa o condominio -> l'edificio; su risparmio/bollette/comfort -> l'interno di casa vissuto, caldo e accogliente; su fotovoltaico/autoconsumo -> il tetto con i pannelli; sul prodotto o la configurazione -> la pompa di calore ben fotografata nel suo contesto, senza persone.
  VIETATO il tecnico/installatore al lavoro su una pompa di calore, A MENO CHE l'articolo non parli proprio di installazione/cantiere/iter dei lavori: e' un cliche' gia' usato troppe volte su questo blog. Il fatto che l'articolo citi le pompe di calore NON basta per metterci un operaio.
  Persone: facoltative e di contorno, mai il soggetto principale. Orienta la scena all'EMOZIONE e al beneficio per il cliente (comfort, relax, orgoglio della casa), non al tecnicismo. NON descrivere lo stile fotografico (luci, obiettivo, ecc.): a quello pensa il sistema.

Per restituire l'articolo CHIAMA il tool "pubblica_articolo" compilando TUTTI i suoi campi. La focus_keyword deve essere esattamente "${t.focusKeyword}" e l'h1 esattamente "${t.title}". Non scrivere altro testo fuori dal tool.`;
}

// Chiamata a Claude con output strutturato (tool use forzato): niente parsing
// fragile del testo.
async function callClaudeTool(prompt, tool, maxTokens) {
  return await fetchJson("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: maxTokens,
      tools: [tool],
      tool_choice: { type: "tool", name: tool.name },
      messages: [{ role: "user", content: prompt }]
    })
  }, "Anthropic");
}

function toolInput(message, name) {
  const block = Array.isArray(message.content)
    ? message.content.find((b) => b.type === "tool_use" && b.name === name)
    : null;
  if (!block || !block.input) {
    throw new Error(`Claude non ha restituito il tool '${name}'. Risposta: ` + JSON.stringify(message).substring(0, 300));
  }
  return block.input;
}

const TOOL_ARTICOLO = {
  name: "pubblica_articolo",
  description: "Restituisce l'articolo SEO completo, pronto per la bozza WordPress.",
  input_schema: {
    type: "object",
    properties: {
      titolo_seo: { type: "string", description: "Titolo SEO che INIZIA con la focus keyword esatta e contiene una power word italiana di Rank Math usata ESATTAMENTE (invariabile): essenziale, efficace, indispensabile, incredibile, irresistibile, impeccabile, straordinario, definitivo" },
      focus_keyword: { type: "string", description: "Focus keyword esatta" },
      meta_description: { type: "string", description: "Meta description 150-160 caratteri che CONTIENE la focus keyword esatta, preferibilmente all'inizio" },
      slug: { type: "string", description: "Slug con la focus keyword, max 60 caratteri" },
      estratto: { type: "string", description: "Estratto 120-160 caratteri" },
      h1: { type: "string", description: "Titolo H1" },
      content_html: { type: "string", description: "Corpo dell'articolo in HTML puro (solo tag p, h2, strong, em, ul, li, a)" },
      in_breve: { type: "string", description: "Risposta diretta alla domanda principale del lettore in 2-3 frasi (max 60 parole), con la focus keyword esatta e un numero concreto se disponibile. Testo semplice, niente HTML." },
      faq: {
        type: "array",
        description: "4-5 domande frequenti reali sul tema, con risposta breve (max 60 parole). Testo semplice, niente HTML.",
        items: {
          type: "object",
          properties: { domanda: { type: "string" }, risposta: { type: "string" } },
          required: ["domanda", "risposta"]
        }
      },
      cta_whatsapp: { type: "string", description: "Frase di aggancio (max 18 parole) che invita a scrivere a Nove C su WhatsApp, legata al problema concreto di QUESTO articolo e rivolta al lettore. Es: 'Vuoi sapere quanto incentivo spetta al tuo condominio?'. Niente link, solo il testo." },
      brief_immagine: { type: "string", description: "Scena per l'immagine in evidenza (1-2 frasi). Soggetto = il tema concreto dell'articolo (piscina, edificio, interno casa, tetto fotovoltaico, prodotto), orientato all'emozione/beneficio. NIENTE tecnico/installatore salvo articoli su installazione/cantiere. NON descrivere lo stile fotografico." }
    },
    required: ["titolo_seo", "focus_keyword", "meta_description", "slug", "estratto", "h1", "in_breve", "content_html", "faq", "cta_whatsapp", "brief_immagine"]
  }
};

async function callClaude(prompt) {
  return await callClaudeTool(prompt, TOOL_ARTICOLO, 8000);
}

// ---------------------------------------------------------------------------
// Garanzie SEO su titolo e meta (Rank Math). Il modello a volte non mette la
// focus keyword nel titolo SEO / meta: qui lo forziamo in modo deterministico.
// NB: ottimizziamo SOLO il titolo SEO (tag <title>), non il titolo visibile.
// ---------------------------------------------------------------------------
// Lista power word ITALIANE di Rank Math (fonte: rankmath.com/blog/power-words,
// sezione Italian). Rank Math usa una lista interna per lingua: il titolo passa
// il check solo se contiene una parola di QUESTA lista (con la lingua del sito
// WordPress = Italiano). Teniamo la lista allineata a quella o il check resta rosso.
const POWER_WORDS = [
  "abile", "affascinante", "autentico", "avanguardia", "avventuroso", "bello", "brillante",
  "carismatico", "chiaro", "completamente", "coraggio", "coraggioso", "creativo", "definitivo",
  "degno", "delizioso", "determinato", "di successo", "dimostrare", "dinamico", "efficace",
  "esclusivo", "essenziale", "favoloso", "felicità", "fenomenale", "fiducia", "formidabile",
  "garanzia", "geniale", "glorioso", "grandioso", "gratuito", "illimitato", "impeccabile",
  "impressionante", "inarrestabile", "incredibile", "infallibile", "infinitamente", "influente",
  "ingegnoso", "indimenticabile", "indispensabile", "insostituibile", "intenso", "innovativo",
  "inaspettato", "irresistibile", "ispiratore", "leader", "leggendario", "libertà", "luminoso",
  "lusso", "lussuoso", "maestro", "magico", "magnifico", "maestoso", "memorabile", "meraviglioso",
  "miracoloso", "motivante", "necessario", "notevole", "nuovo", "ufficiale", "perfetto",
  "persuasivo", "piacere", "pioniere", "popolare", "potente", "potere", "prestigioso", "prezioso",
  "prodigioso", "profondo", "progresso", "prospero", "qualità", "radiante", "riconosciuto",
  "rinnovato", "riservato", "rivoluzionario", "saggezza", "soddisfazione", "soddisfatto",
  "sicurezza", "sicuro", "sensazionale", "sereno", "serenità", "spettacolare", "splendido",
  "straordinario", "sublime", "superamento", "superiore", "talento", "talentuoso", "terrificante",
  "trascendente", "trasformativo", "trionfante", "trionfo", "unico", "ultra", "valore", "veramente",
  "veloce", "vibrante", "vigoroso", "vittoria", "vittorioso", "vivace", "visionario", "volontà",
  "vitale", "zelante"
];
// Power word di DEFAULT da iniettare se il titolo non ne ha: invariabile
// (uguale maschile/femminile) per non rischiare mismatch di genere con la lista.
const DEFAULT_POWER_WORD = "essenziale";
// Match per PAROLA INTERA (confini non-lettera, unicode) per evitare falsi
// positivi da sottostringhe (es. "unico" dentro "comunico").
function hasPowerWord(s) {
  const l = (s || "").toLowerCase();
  return POWER_WORDS.some((p) => {
    const esc = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^\\p{L}])${esc}([^\\p{L}]|$)`, "iu").test(l);
  });
}
// Rende cliccabile ogni <strong> che nomina WhatsApp e non sta gia' dentro
// un link: Claude a volte chiude con "<strong>Scrivici su WhatsApp</strong>"
// come testo puro, che sul sito sembra un link ma non lo e'.
function linkifyWhatsappMentions(html, aWa) {
  return html.replace(/<strong>([^<]*whats\s?app[^<]*)<\/strong>/gi, (m, txt, off) => {
    const before = html.slice(0, off);
    const aperto = before.lastIndexOf("<a ") > before.lastIndexOf("</a>");
    return aperto ? m : `${aWa}<strong>${txt}</strong></a>`;
  });
}
function capFirst(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}
// Titolo SEO con focus keyword all'inizio + una power word. NB: qui NON si
// aggiunge l'anno (feedback PM: "Guida 2026" ovunque stufa; l'anno nel titolo
// solo dove ha senso, cioe' quando sta gia' nel titolo del topic).
function buildSeoTitle(titoloSeo, focusKw) {
  let t = (titoloSeo || "").trim();
  const fk = (focusKw || "").trim();
  if (!fk) return t;
  if (!t.toLowerCase().startsWith(fk.toLowerCase())) {
    t = t ? `${capFirst(fk)}: ${t}` : capFirst(fk);
  }
  if (!hasPowerWord(t)) {
    // Se c'e' gia' "Guida <aggettivo>" (es. "Guida Definitiva", non in lista
    // Rank Math) si sostituisce l'aggettivo: niente "Guida X - Guida Essenziale".
    const g = t.replace(/\b(guida)\s+\p{L}+/iu, (m, w) => `${w} ${capFirst(DEFAULT_POWER_WORD)}`);
    t = g !== t ? g : `${t} - Guida ${capFirst(DEFAULT_POWER_WORD)}`;
  }
  return capFirst(t);
}
// Meta description con focus keyword garantita (150-160 char).
function ensureKwInMeta(meta, focusKw) {
  const fk = (focusKw || "").trim();
  let m = (meta || "").trim();
  if (!fk) return m;
  if (m.toLowerCase().includes(fk.toLowerCase())) return m;
  m = m ? `${capFirst(fk)}: ${m}` : `${capFirst(fk)}: la guida di Nove C Ingegneria.`;
  if (m.length > 160) m = m.slice(0, 157).trimEnd() + "...";
  return m;
}

// ---------------------------------------------------------------------------
// NODO: "Code in JavaScript" — estrae l'articolo dall'output strutturato + diagnostica SEO.
// A1 (MVP3): l'articolo arriva come tool_use.input gia' parsato dall'API,
// quindi niente piu' strip fence / swap virgolette / JSON.parse del testo.
// ---------------------------------------------------------------------------
function parseArticle(message, related = []) {
  const parsed = toolInput(message, TOOL_ARTICOLO.name);

  // Sanitize HTML
  let html = (parsed.content_html || "").trim();
  html = html.replace(/<h1[^>]*>[\s\S]*?<\/h1>/gi, "");
  html = html.replace(/<\/?(div|span|br|img|script|style|iframe|form)[^>]*>/gi, "");

  // Risposta subito: il box "In breve" apre l'articolo (Google e assistenti
  // AI prendono la risposta dalle prime righe).
  const inBreve = escHtml(parsed.in_breve);
  if (inBreve) html = `<p><strong>In breve:</strong> ${inBreve}</p>` + html;
  // Domande frequenti dal campo strutturato: impaginate qui (H3 = domanda) e
  // passate al plugin, che le marca come FAQPage per i motori.
  const faq = (Array.isArray(parsed.faq) ? parsed.faq : [])
    .map((f) => ({ domanda: escHtml(f && f.domanda), risposta: escHtml(f && f.risposta) }))
    .filter((f) => f.domanda && f.risposta)
    .slice(0, 6);
  if (faq.length) {
    const faqHtml = `<h2>Domande frequenti</h2>` + faq.map((f) => `<h3>${f.domanda}</h3><p>${f.risposta}</p>`).join("");
    const h2s = [...html.matchAll(/<h2[\s>]/gi)];
    const at = h2s.length >= 3 ? h2s[h2s.length - 1].index : html.length; // prima della conclusione
    html = html.slice(0, at) + faqHtml + html.slice(at);
  }

  // SEO diagnostics
  const plainText = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const wordCount = plainText.split(" ").filter(Boolean).length;
  const h2Count = (html.match(/<h2/gi) || []).length;
  const focusKw = parsed.focus_keyword || "";
  const h2Texts = (html.match(/<h2[^>]*>([\s\S]*?)<\/h2>/gi) || []).map((x) => x.replace(/<[^>]+>/g, "").toLowerCase());
  const kwInH2 = focusKw ? h2Texts.some((h) => h.includes(focusKw.toLowerCase())) : false;
  const kwRegex = focusKw ? new RegExp(focusKw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi") : null;
  const kwCount = kwRegex ? (plainText.match(kwRegex) || []).length : 0;
  const first200 = plainText.substring(0, 200).toLowerCase();
  const kwInFirst = focusKw ? first200.includes(focusKw.toLowerCase()) : false;
  const kwDensity = wordCount > 0 ? (kwCount / wordCount * 100).toFixed(2) : "0.00";
  const extLinks = (html.match(/<a\s[^>]*href=["']https?:\/\/(?!nove-c\.com)[^"']+["'][^>]*>/gi) || []).length;
  const intLinks = (html.match(/<a\s[^>]*href=["']https?:\/\/nove-c\.com[^"']*["'][^>]*>/gi) || []).length;
  // B2: quanti degli articoli correlati proposti sono stati linkati davvero.
  const relatedUsed = related.filter((r) => r.link && html.includes(r.link)).length;
  // Paragrafo piu' lungo (parole): Rank Math penalizza i <p> troppo lunghi.
  const paraWords = (html.match(/<p[^>]*>([\s\S]*?)<\/p>/gi) || [])
    .map((p) => p.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().split(" ").filter(Boolean).length);
  const maxParaWords = paraWords.length ? Math.max(...paraWords) : 0;

  // Slug from focus keyword if too short
  let slug = parsed.slug || "";
  if (slug.length < 10 && focusKw) {
    slug = focusKw.toLowerCase().replace(/[^a-z0-9\s-]/g, "").replace(/\s+/g, "-").substring(0, 60);
  }
  // URL corta (Rank Math preferisce slug brevi) e solo [a-z0-9-]: lo slug finisce
  // anche nell'id del pacchetto e nel nome dell'immagine (regex del plugin).
  slug = shortenSlug(
    slug.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, ""),
    60
  );

  let ctaHtml = '<a href="https://nove-c.com/soluzioni/conto-termico-3-0-incentivi-fino-al-65-senza-anticipo/" style="font-weight:bold;">Contatta Nove C per una verifica di ammissibilita gratuita e scopri quanto puoi risparmiare con il Conto Termico 3.0</a>';

  // CTA WhatsApp (lead): a meta' articolo, prima del terzo H2, una frase di
  // aggancio sul tema TUTTA cliccabile (link wa.me con messaggio precompilato);
  // e una chiusura cliccabile in fondo al corpo, perche' il template del sito
  // (single-blog-nuovo.php) NON mostra il campo ACF della CTA: quel link non
  // si vedeva. Rete di sicurezza: se Claude ha scritto comunque un "WhatsApp"
  // in grassetto senza link (bug visto dal PM, dic 2026), lo rende cliccabile.
  // Solo se il numero e' impostato in topics.json -> contatti.
  // Inserita DOPO la diagnostica: le metriche SEO restano quelle del testo.
  const wa = whatsappLink(capFirst((parsed.h1 || "").trim()));
  let ctaWhatsapp = false;
  if (wa) {
    const aWa = `<a href="${wa}" target="_blank" rel="nofollow noopener">`;
    html = linkifyWhatsappMentions(html, aWa);
    const gancio = (parsed.cta_whatsapp || "Hai un dubbio sul tuo caso?").replace(/<[^>]+>/g, "").trim();
    const box = `<p>${aWa}<strong>${gancio} Scrivici su WhatsApp</strong></a>: ti risponde un tecnico di Nove C.</p>`;
    const h2 = [...html.matchAll(/<h2[\s>]/gi)];
    const at = h2.length >= 3 ? h2[2].index : (h2.length ? h2[h2.length - 1].index : html.length);
    html = html.slice(0, at) + box + html.slice(at);
    // Chiusura: solo se l'ultima sezione non ha gia' un link WhatsApp.
    const lastH2 = [...html.matchAll(/<h2[\s>]/gi)].pop();
    if (!html.slice(lastH2 ? lastH2.index : 0).includes("https://wa.me/")) {
      html += `<p>${aWa}<strong>Scrivici su WhatsApp</strong></a>: un tecnico di Nove C guarda il tuo caso e ti risponde, senza impegno.</p>`;
    }
    ctaHtml += `<br>${aWa}Oppure scrivici subito su WhatsApp</a>`;
    ctaWhatsapp = true;
  }

  // Fonti + autore + data in fondo (affidabilita' per Google e per le AI):
  // solo i link esterni verificati da verificaLinkEsterni().
  const fontiUsate = Array.isArray(parsed._fonti) ? parsed._fonti : [];
  html += `<p><strong>Fonti</strong></p>`;
  if (fontiUsate.length) {
    html += `<ul>${fontiUsate.map((f) => `<li><a href="${f.url}" target="_blank" rel="noopener">${escHtml(f.titolo)}</a></li>`).join("")}</ul>`;
  }
  html += `<p><em>A cura del team tecnico di Nove C Ingegneria, ESCo certificata UNI CEI 11352. Regole sugli incentivi: D.M. 7 agosto 2025 e Regole Applicative GSE. Aggiornato al ${dataIt()}.</em></p>`;

  // Garanzie SEO (Rank Math): titolo SEO keyword-led + power word, FK nella meta.
  const seoTitle = buildSeoTitle(parsed.titolo_seo, focusKw);
  const metaDescription = ensureKwInMeta(parsed.meta_description, focusKw);

  return {
    // TITOLO VISIBILE (H1 in pagina + home) = h1 NATURALE del topic (capitalizzato),
    // NON il titolo SEO keyword-led (bug segnalato dal PM: H1 tipo "pompa di
    // calore condominio: Guida..."). Il titolo keyword-led va SOLO nel tag
    // <title> (rank_math_title), che e' quello che legge Google.
    title: capFirst((parsed.h1 || "").trim()) || parsed.titolo_seo || "Articolo Nove C",
    seo_title: seoTitle,
    focus_keyword: focusKw,
    meta_description: metaDescription,
    slug: slug,
    estratto: parsed.estratto || metaDescription,
    html,
    cta_html: ctaHtml,
    faq,
    brief_immagine: (parsed.brief_immagine || "").trim(),
    diagnostics: {
      wordCount, h2Count, kwCount, kwInFirst, kwInH2, kwDensity, extLinks, intLinks,
      relatedAvailable: related.length, relatedUsed,
      slugLen: slug.length, maxParaWords, ctaWhatsapp, inBreve: !!inBreve, faqCount: faq.length,
      powerWordInTitle: hasPowerWord(seoTitle),
      warnings: [
        wordCount < 900 ? "Word count basso: " + wordCount : null,
        wordCount > 1700 ? "Testo lungo: " + wordCount + " parole" : null,
        h2Count < 4 ? "H2 insufficienti: " + h2Count : null,
        !kwInFirst ? "FK assente nei primi 200 char" : null,
        (parseFloat(kwDensity) < 0.5 || parseFloat(kwDensity) > 2.5) ? "Densita: " + kwDensity + "%" : null,
        extLinks < 2 ? "Link esterni autorevoli: " + extLinks : null,
        intLinks < 1 ? "No link interni" : null,
        related.length >= 2 && relatedUsed < 2 ? "Link correlati usati: " + relatedUsed + "/" + related.length : null,
        maxParaWords > 120 ? "Paragrafo troppo lungo: " + maxParaWords + " parole" : null
      ].filter(Boolean)
    }
  };
}

// ---------------------------------------------------------------------------
// Verificatore pre-publish (quality gate A3, "reporting"): stampa una checklist
// PASS/FAIL delle regole SEO PRIMA di creare il post, cosi' a ogni run si vede
// a colpo d'occhio se qualcosa non torna. Non blocca (l'articolo esce comunque
// programmato, con la finestra di veto di Daniel): serve a NON pubblicare alla
// cieca. Le regole deterministiche (power word, FK in titolo/meta) sono gia'
// forzate a monte, quindi qui devono risultare sempre verdi.
// NB fuori portata dello script: alt-text immagini nel corpo (i nostri articoli
// hanno solo la featured) e Table of Contents (plugin WordPress).
function verifyArticle(article) {
  const d = article.diagnostics;
  const fk = article.focus_keyword || "";
  const checks = [
    ["Titolo SEO inizia con la focus keyword", article.seo_title.toLowerCase().startsWith(fk.toLowerCase())],
    ["Titolo SEO contiene una power word (Rank Math IT)", d.powerWordInTitle],
    ["Focus keyword nella meta description", article.meta_description.toLowerCase().includes(fk.toLowerCase())],
    ["Focus keyword nei primi 200 caratteri", d.kwInFirst],
    ["Focus keyword in almeno un H2", d.kwInH2],
    ["Densita' focus keyword 0.5-2.5%", parseFloat(d.kwDensity) >= 0.5 && parseFloat(d.kwDensity) <= 2.5],
    ["Risposta in apertura (box In breve)", d.inBreve],
    [`Lunghezza 900-1700 parole (${d.wordCount})`, d.wordCount >= 900 && d.wordCount <= 1700],
    [`Domande frequenti strutturate (${d.faqCount}, min 4)`, d.faqCount >= 4],
    ["Almeno 4 H2", d.h2Count >= 4],
    ["Slug <= 60 caratteri", d.slugLen <= 60],
    ["Almeno 2 link esterni a fonti autorevoli", d.extLinks >= 2],
    ["Almeno 1 link interno", d.intLinks >= 1],
    // B2: solo quando abbiamo proposto articoli correlati reali (>=2), pretendi
    // che almeno 2 siano stati linkati; in fallback il check non compare.
    ...(d.relatedAvailable >= 2
      ? [[`Almeno 2 link interni ad articoli correlati reali (usati ${d.relatedUsed}/${d.relatedAvailable})`, d.relatedUsed >= 2]]
      : []),
    [`Paragrafi brevi (piu' lungo: ${d.maxParaWords} parole, max 120)`, d.maxParaWords <= 120],
    ["CTA WhatsApp nel testo (numero in topics.json -> contatti)", d.ctaWhatsapp]
  ];
  const failed = checks.filter(([, ok]) => !ok);
  console.log("VERIFICA REGOLE SEO (pre-publish):");
  for (const [label, ok] of checks) console.log(`  [${ok ? "OK" : "XX"}] ${label}`);
  console.log(`REGOLE: ${checks.length - failed.length}/${checks.length} ok${failed.length ? " (rivedi i punti XX)" : " - tutto a posto"}`);
  return { ok: checks.length - failed.length, total: checks.length };
}

// ---------------------------------------------------------------------------
// D1 — Registro storico: una riga per articolo generato in ops/articles.csv
// (ri-committato su main dal workflow insieme a log e stato rotazione) +
// riepilogo leggibile nel summary della Action (se disponibile).
// ---------------------------------------------------------------------------
const ARTICLES_CSV_PATH = join(ROOT, "ops", "articles.csv");
const ARTICLES_CSV_HEADER =
  "data_run,post_id,titolo,focus_keyword,slug,parole,regole_ok,correlati_usati,immagine,publish_gmt,origine";

// Campo CSV: virgolette solo se serve (virgole/virgolette/a-capo nel valore).
function csvField(v) {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function appendArticleLog(fields) {
  let prefix = "";
  try {
    if (!readFileSync(ARTICLES_CSV_PATH, "utf8").trim()) prefix = ARTICLES_CSV_HEADER + "\n";
  } catch {
    prefix = ARTICLES_CSV_HEADER + "\n"; // file assente: crealo con l'header
  }
  appendFileSync(ARTICLES_CSV_PATH, prefix + fields.map(csvField).join(",") + "\n");
}

// Riepilogo nel summary della Action (GITHUB_STEP_SUMMARY e' il file magico
// di GitHub Actions; fuori da Actions la variabile manca e non si scrive nulla).
function writeStepSummary(article, pkg, regole, origine) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const d = article.diagnostics;
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
    "## Articolo in coda per WordPress",
    "",
    `**${article.title}**`,
    "",
    `- Uscita prevista ${pkg.data_gmt} UTC (${origine}) — il plugin del sito lo crea come programmato entro un'ora`,
    `- Immagine: ${pkg.immagine ? pkg.immagine.path : "di riserva"}`,
    `- Focus keyword: ${article.focus_keyword}`,
    `- Parole: ${d.wordCount} · Regole SEO: ${regole.ok}/${regole.total} · Link correlati: ${d.relatedUsed}/${d.relatedAvailable}`,
    ""
  ].join("\n"));
}

// ---------------------------------------------------------------------------
// MVP4/B1 — Immagine in evidenza (OpenAI). Il SOGGETTO arriva da Claude
// (brief_immagine), qui si aggiunge lo stile fotografico fisso.
// Il modello NON e' piu' scritto nel codice: gpt-image-1 e' stato spento da
// OpenAI il 23/10/2026 e per 7 settimane gli articoli sono usciti con
// l'immagine di riserva. Ora: variabile OPENAI_IMAGE_MODEL se impostata,
// altrimenti il GPT Image piu' recente tra quelli che l'account vede attivi.
// ---------------------------------------------------------------------------
async function imageModels() {
  if (OPENAI_IMAGE_MODEL) return [OPENAI_IMAGE_MODEL];
  const data = await fetchJson("https://api.openai.com/v1/models", {
    headers: { "Authorization": `Bearer ${OPENAI_API_KEY}` }
  }, "OpenAI (elenco modelli)");
  const ver = (id) => {
    const m = id.match(/^gpt-image-(\d+(?:\.\d+)?)/i);
    return m ? parseFloat(m[1]) : 0;
  };
  const isMini = (id) => /mini/i.test(id);
  const isSnapshot = (id) => /-\d{4}-\d{2}-\d{2}$/.test(id);
  return ((data.data || []).map((m) => m.id))
    .filter((id) => /^gpt-image/i.test(id))
    // versione piu' alta prima; le "mini" e gli snapshot datati in fondo
    .sort((a, b) => isMini(a) - isMini(b) || ver(b) - ver(a) || isSnapshot(a) - isSnapshot(b) || a.localeCompare(b));
}

function imageExt(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8) return "jpg";
  if (buf.slice(0, 4).toString("latin1") === "RIFF" && buf.slice(8, 12).toString("latin1") === "WEBP") return "webp";
  return "png";
}

async function generateImage(brief) {
  if (!OPENAI_API_KEY) throw new Error("OPENAI_API_KEY non configurata");
  const prompt = `${brief} ${STILE_IMMAGINE}`;
  const modelli = await imageModels();
  if (!modelli.length) throw new Error("nessun modello GPT Image disponibile per questa chiave OpenAI");
  let ultimoErrore;
  for (const model of modelli.slice(0, 3)) {
    // Prima la richiesta completa (JPEG compresso: pesa ~10 volte meno nel
    // repo), poi quella minima se il modello rifiuta qualche parametro.
    const varianti = [
      { model, prompt, n: 1, size: "1536x1024", quality: "medium", output_format: "jpeg", output_compression: 82 },
      { model, prompt, n: 1 }
    ];
    for (const body of varianti) {
      try {
        const data = await fetchJson("https://api.openai.com/v1/images/generations", {
          method: "POST",
          headers: { "Authorization": `Bearer ${OPENAI_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify(body)
        }, `OpenAI immagine (${model})`);
        const img = data.data && data.data[0];
        if (img && img.b64_json) return { buf: Buffer.from(img.b64_json, "base64"), model };
        if (img && img.url) {
          const r = await fetch(img.url);
          if (r.ok) return { buf: Buffer.from(await r.arrayBuffer()), model };
        }
        ultimoErrore = new Error(`nessuna immagine nella risposta di ${model}`);
      } catch (e) {
        ultimoErrore = e;
        // 400/404 = modello o parametro rifiutato: prova la variante successiva
        if (!/ha risposto 40[04]/.test(e.message)) throw e;
      }
    }
  }
  throw ultimoErrore;
}

// ---------------------------------------------------------------------------
// PULL — coda per il plugin WordPress (ops/queue.json + ops/queue/img/).
// Il plugin "Nove C Blog Bot" la scarica ogni ora da raw.githubusercontent.com,
// importa una volta sola ogni pacchetto (per id) e crea il post PROGRAMMATO
// (con almeno 2 ore di finestra di veto, anche se arriva in ritardo).
// ---------------------------------------------------------------------------
const QUEUE_README =
  "Coda degli articoli generati dal bot. La legge ogni ora il plugin 'Nove C Blog Bot' su nove-c.com e crea il post programmato. Gestita dallo script: non modificare a mano.";

function readQueue() {
  try {
    const q = JSON.parse(readFileSync(QUEUE_PATH, "utf8"));
    if (q && Array.isArray(q.articoli)) return q.articoli;
  } catch {
    // coda assente
  }
  return [];
}

function writeQueue(pkg) {
  const articoli = [...readQueue().filter((a) => a.id !== pkg.id), pkg].slice(-QUEUE_KEEP);
  writeFileSync(QUEUE_PATH, JSON.stringify({ _leggimi: QUEUE_README, articoli }, null, 2) + "\n");
  // Immagini dei pacchetti usciti dalla coda: via (restano nella storia git).
  const tenute = new Set(articoli.map((a) => a.immagine && a.immagine.path).filter(Boolean));
  try {
    for (const f of readdirSync(join(ROOT, QUEUE_IMG_DIR))) {
      if (!tenute.has(`${QUEUE_IMG_DIR}/${f}`)) unlinkSync(join(ROOT, QUEUE_IMG_DIR, f));
    }
  } catch {
    // cartella assente
  }
}

function nowGmt() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "");
}

// ---------------------------------------------------------------------------
// Orchestrazione
// ---------------------------------------------------------------------------
async function main() {
  // Pausa programmata: fino a BLOG_START_DATE il cron NON genera dalla rotazione.
  // Un override esplicito in next.json PASSA sempre.
  const oggi = new Date().toISOString().slice(0, 10);
  if (BLOG_START_DATE && oggi < BLOG_START_DATE && !readOverride()) {
    console.log(`BLOG IN PAUSA fino al ${BLOG_START_DATE} (oggi ${oggi}): rotazione sospesa. Un override in next.json pubblica comunque.`);
    return;
  }

  // B2 + A4 — articoli live (dal sito se risponde, altrimenti dalla cache).
  const posts = await loadLivePosts();

  const ctx = selectTopic(posts);
  for (const d of ctx.doppioni || []) {
    console.log(`A4: topic "${d.slug}" gia' online (${d.link}) -> saltato, verra' segnato in rotazione`);
  }
  let origine;
  if (ctx.override) {
    origine = "override";
    console.log(`Override one-off (next.json): "${ctx.topic.title}"`);
    // A4 sull'override: solo avviso (se Daniel forza un titolo, comanda lui).
    const twin = posts ? findLiveTwin(posts, ctx.topic) : null;
    if (twin) console.log(`A4 (avviso): un pezzo simile e' gia' online: ${twin.link}`);
  } else if (ctx.topic) {
    origine = "rotazione";
    console.log(`Topic (lista topics.json): ${ctx.topic.focusKeyword}`);
  } else {
    origine = "trend";
    console.log("Lista topics.json esaurita: cerco un argomento nelle notizie recenti (trend).");
    ctx.topic = await scoutTrendTopic(ctx, posts);
  }
  if (origine !== "trend") {
    // Anche gli argomenti scelti a mano (lista o next.json) si agganciano
    // all'attualita': notizie degli ultimi giorni sulla loro keyword. Non
    // bloccante: senza notizie l'articolo esce come prima.
    ctx.topic.notizie = await notizieDelTema(ctx.topic, ctx.data ? ctx.data.trend : null);
    console.log(`Notizie recenti sul tema: ${ctx.topic.notizie.length}`);
    for (const n of ctx.topic.notizie.slice(0, 3)) console.log(`  - ${n.titolo} -> ${n.url}`);
  }
  console.log(`Template: ${ctx.template.name}`);

  const braveResults = await braveSearch(ctx.topic, ctx.year);
  console.log("Brave Search: ok");

  // B2 — articoli correlati per i link interni.
  let related = posts ? pickRelatedPosts(posts, ctx.topic) : [];
  if (related.length >= 2) {
    console.log(`Articoli correlati (candidati link interni): ${related.length}`);
    for (const r of related) console.log(`  - ${r.title} -> ${r.link}`);
  } else {
    related = [];
    console.log("Articoli correlati: candidati insufficienti -> fallback sui 2 link interni fissi");
  }

  // Link esterni autorevoli: pagine reali dei siti in topics.json -> fonti_esterne.
  const domini = dominiFontiEsterne();
  const braveList = ((braveResults && braveResults.web && braveResults.web.results) || [])
    .map((r) => ({ titolo: decodeEntities(r.title || ""), url: r.url }));
  let fonti = [];
  try {
    fonti = await cercaFontiEsterne(ctx.topic, [...braveList, ...(ctx.topic.notizie || [])], domini);
  } catch (e) {
    console.log(`Fonti esterne: ricerca saltata (${e.message.slice(0, 120)})`);
  }
  console.log(`Fonti esterne ammesse trovate: ${fonti.length}`);
  for (const f of fonti) console.log(`  - ${f.titolo} -> ${f.url}`);

  ctx.regole = schedaRegole();
  console.log(`Scheda regole incentivi: ${ctx.regole ? "ok" : "MANCANTE (regole-incentivi.md)"}`);
  const message = await callClaude(buildPrompt(ctx, braveResults, related, fonti));
  console.log("Claude: articolo generato");

  const inp = toolInput(message, TOOL_ARTICOLO.name);
  const link = await verificaLinkEsterni(inp.content_html || "", fonti, domini);
  inp.content_html = link.html;
  inp._fonti = link.tenuti;
  console.log(`Link esterni tenuti: ${link.tenuti.length}${link.tenuti.length ? " -> " + link.tenuti.map((t) => t.url).join(", ") : ""}`);
  if (link.tolti.length) console.log(`Link esterni tolti (resta il testo): ${link.tolti.join(", ")}`);

  const article = parseArticle(message, related);
  console.log("Diagnostica SEO:", JSON.stringify(article.diagnostics));
  const regole = verifyArticle(article);

  const creato = nowGmt();
  const id = `${creato.slice(0, 10).replace(/-/g, "")}-${article.slug}`.slice(0, 70).replace(/-+$/, "");

  // Immagine in evidenza (non bloccante): se fallisce, il plugin mette quella
  // di riserva. Il brief va nel log per accorgersi di soggetti monotoni.
  let immagine = null;
  if (article.brief_immagine) {
    console.log(`Brief immagine: ${article.brief_immagine}`);
    try {
      const { buf, model } = await generateImage(article.brief_immagine);
      const path = `${QUEUE_IMG_DIR}/${id}.${imageExt(buf)}`;
      mkdirSync(join(ROOT, QUEUE_IMG_DIR), { recursive: true });
      writeFileSync(join(ROOT, path), buf);
      immagine = { path, alt: capFirst(article.focus_keyword) };
      console.log(`Immagine in evidenza generata con ${model}: ${path} (${Math.round(buf.length / 1024)} KB)`);
    } catch (e) {
      console.error(`Immagine saltata (non bloccante): ${e.message.slice(0, 300)}`);
    }
  }

  const pkg = {
    id,
    creato_gmt: creato,
    data_gmt: scheduledPublishGmt(),
    origine,
    titolo: article.title,
    slug: article.slug,
    contenuto_html: article.html,
    cta_html: article.cta_html,
    faq: article.faq,
    estratto: article.estratto,
    riassunto: article.meta_description,
    seo: {
      focus_keyword: article.focus_keyword,
      titolo: `${article.seo_title} | Nove C`,
      descrizione: article.meta_description
    },
    immagine
  };
  writeQueue(pkg);
  console.log(`Articolo in coda: ${id} (uscita prevista ${pkg.data_gmt} UTC). Il plugin del sito lo crea come programmato entro un'ora.`);

  addToLiveCache({ title: article.title, link: `${BLOG_BASE}/${article.slug}/`, slug: article.slug, date: pkg.data_gmt });

  // D1 — registro storico + riepilogo nella Action.
  appendArticleLog([
    creato + "Z",
    "coda",
    article.title,
    article.focus_keyword,
    article.slug,
    article.diagnostics.wordCount,
    `${regole.ok}/${regole.total}`,
    `${article.diagnostics.relatedUsed}/${article.diagnostics.relatedAvailable}`,
    immagine ? immagine.path : "fallback",
    pkg.data_gmt,
    origine
  ]);
  console.log("Registro storico aggiornato: ops/articles.csv");
  writeStepSummary(article, pkg, regole, origine);

  // Override consumato solo a run riuscito: svuota next.json.
  if (ctx.override) {
    clearOverride();
    console.log("Override consumato: next.json svuotato (torna in rotazione).");
  } else {
    // Topic segnato come usato SOLO a run riuscito (su errore resta disponibile).
    ctx.state.usati = ctx.state.usati || {};
    // A4: i doppioni saltati vengono segnati con la data del pezzo live.
    for (const d of ctx.doppioni || []) {
      ctx.state.usati[d.slug] = d.date || oggi;
      console.log(`Rotazione: "${d.slug}" segnato come gia' pubblicato (${ctx.state.usati[d.slug]}, doppione live).`);
    }
    ctx.state.usati[ctx.topic.slug] = oggi;
    writeRotationState(ctx.state);
    console.log(`Rotazione: "${ctx.topic.slug}" segnato come usato.`);
  }

  console.log(`\nFatto. Entro un'ora lo trovi in WordPress tra gli articoli programmati (Strumenti -> Blog Bot per lo stato).`);
}

main().catch((err) => {
  console.error("ERRORE:", err.message);
  process.exit(1);
});
