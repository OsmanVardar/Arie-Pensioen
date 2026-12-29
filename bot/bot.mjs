// Verstuurt het berichtje van vandaag automatisch naar Arie via WhatsApp.
//
// Draait op een machine die aan blijft staan: een Raspberry Pi, een kleine VPS,
// of desnoods een pc die je nooit uitzet. Niet op Vercel - dat kan niet, want er
// moet een WhatsApp-sessie in leven blijven.
//
//   npm start              normaal draaien, wacht tot het tijdstip en verstuurt dan
//   npm run koppel         alleen koppelen (QR scannen) en weer stoppen
//   npm run droog          doet alsof: verbindt en laat zien wat er verstuurd zou worden
//   npm run nu             verstuurt het bericht van vandaag meteen, ook buiten het tijdstip
//
// De berichten komen uit ../api/_data.js, precies hetzelfde bestand dat de site en
// de Vercel-cron gebruiken. Eén bron, geen tweede kopie die uit de pas kan lopen.

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, rmSync, cpSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { setDefaultResultOrder } from 'node:dns';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import pino from 'pino';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';

import { CONFIG, BERICHTEN } from '../api/_data.js';

// Node kiest sinds versie 17 vaak eerst een IPv6-adres. Heeft de omgeving geen
// werkende IPv6-route - op Railway staat Outbound IPv6 standaard uit - dan mislukt
// zo'n verbinding met een kale "fetch failed". Dat trof precies de ntfy-meldingen.
setDefaultResultOrder('ipv4first');

const hier = dirname(fileURLToPath(import.meta.url));

// Op Railway of Fly.io hoort dit op een volume te staan dat een herbouw overleeft.
// Zet DATA_DIR=/data en koppel daar een volume aan. Lokaal is de map bot/ prima.
const DATA = process.env.DATA_DIR || hier;
const AUTH = join(DATA, 'auth');
const STAND = join(DATA, 'stand.json');

const args = process.argv.slice(2);
const DROOG = args.includes('--droog');
const NU = args.includes('--nu');
const ALLEEN_KOPPELEN = args.includes('--koppel');

// Tijdstip van verzenden. Staat in config.json, zodat de site precies weet vanaf
// wanneer het bericht van vandaag getoond mag worden. Env-variabelen winnen.
const [CFG_UUR, CFG_MIN] = String(CONFIG.verstuurTijd || '08:00').split(':').map(Number);
const UUR = Number(process.env.STUURUUR ?? CFG_UUR);
const MINUUT = Number(process.env.STUURMINUUT ?? CFG_MIN);

const NUMMER = (process.env.ARIE_TELEFOON || CONFIG.telefoon || '').replace(/[^0-9]/g, '');

// Nummers die een kopie meekrijgen. Dit zijn NIET de hoofdontvanger: die staat in de
// stand en bepaalt of de reeks opnieuw begint. Een meelezer toevoegen of weghalen
// mag Arie zijn reeks niet opnieuw laten beginnen.
const MEELEZERS = (process.env.MEELEZERS
  ? process.env.MEELEZERS.split(',')
  : (CONFIG.meelezers || []))
  .map((n) => String(n).replace(/[^0-9]/g, ''))
  .filter((n) => /^[0-9]{8,15}$/.test(n) && n !== NUMMER);
const NTFY = process.env.NTFY_TOPIC || CONFIG.ntfyTopic || '';
const TZ = CONFIG.tijdzone || 'Europe/Amsterdam';

// Statuspaneel. Op Railway kun je geen QR uit een terminal scannen, dus die tonen we
// op een webpagina.
//
// Standaard 8080, want dat is de poort die je bij Railway opgeeft onder
// Networking > Generate Service Domain. Zet Railway zelf een PORT, dan wint die.
// Draai je dit thuis en wil je geen poort open, zet dan PANEL_UIT=1.
const PORT = process.env.PANEL_UIT ? 0 : Number(process.env.PORT || 8080);
const PANEL_AAN = PORT > 0;
const PANEL_URL = process.env.PANEL_URL
  || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '');

// De sleutel van het paneel. Staat er geen PANEL_TOKEN, dan maakt de bot er zelf een en
// bewaart die op het volume. Eerder was het paneel in dat geval gewoon open, en zo heeft
// het vier maanden gestaan: iedereen met het adres kon berichten naar Arie sturen.
function paneelSleutel() {
  if (process.env.PANEL_TOKEN) return process.env.PANEL_TOKEN;
  const pad = join(DATA, 'paneel-sleutel.txt');
  try {
    const bestaand = readFileSync(pad, 'utf8').trim();
    if (bestaand.length >= 24) return bestaand;
  } catch { /* bestaat nog niet */ }
  const nieuw = randomBytes(24).toString('base64url');
  try { writeFileSync(pad, nieuw + '\n', { encoding: 'utf8', mode: 0o600 }); }
  catch (e) { console.error('paneelsleutel niet bewaard, hij verandert bij elke start:', e.message); }
  return nieuw;
}
const PANEL_TOKEN = paneelSleutel();

// Seconden tussen twee ingehaalde berichten.
const PAUZE = Number(process.env.INHAAL_PAUZE ?? CONFIG.inhaalPauze ?? 45);

// Voorkomt dat een tweede tik van de klok midden in een inhaalslag begint.
let bezig = false;

// Langer dan dit mag één verzending niet duren.
//
// Op 23 december 2026 viel de bot stil terwijl het paneel "verbonden" bleef melden.
// Eén verzending die nooit antwoord geeft was daarvoor genoeg: `bezig` bleef dan voor
// altijd staan en elke volgende tik van de klok stapte meteen weer op.
const VERZEND_LIMIET = Number(process.env.VERZEND_LIMIET ?? 90);

// Zo lang na de verzendtijd mag er niets meer in de wachtrij staan.
const WACHTRIJ_ALARM_NA = Number(process.env.WACHTRIJ_ALARM_MINUTEN ?? 30);
let wachtrijGemeldOp = null;

// Na een mislukte poging steeds langer wachten. Van 24 tot en met 29 december 2026
// probeerde de bot het elke minuut opnieuw terwijl WhatsApp alles weigerde. Dat levert
// niets op en is precies het gedrag waarop een nummer geblokkeerd kan worden.
const WACHT_NA_FOUT = [1, 5, 15, 60];   // minuten
let mislukt = 0;
let nietVoor = 0;

// ---- hulpjes -------------------------------------------------------------

let laatsteQR = null;
let laatsteFout = null;

// De versleutelingslaag (libsignal) schrijft rechtstreeks naar console.log en
// braakt bij elke sessiewissel tientallen regels met sleutelmateriaal uit. Daardoor
// zijn de logs niet meer te lezen en verdwijnen de regels die je wel nodig hebt.
// Die ruis filteren we eruit; de meldingen die iets betekenen blijven staan.
const RUIS = [
  /^Closing session: SessionEntry/, /^\s*(_chains|indexInfo|currentRatchet|pendingPreKey|ephemeralKeyPair)\s*[:{]/,
  /^\s*(baseKey|baseKeyType|closed|used|created|remoteIdentityKey|registrationId|rootKey|privKey|pubKey|lastRemoteEphemeralKey|previousCounter|chainKey|signedKeyId|preKeyId|messageKeys)\s*:/,
  /^\s*'?B[A-Za-z0-9+/=]{20,}'?\s*:/, /^\s*[}\],]+,?\s*$/,
  /^\s*at (Object\.verifyMAC|SessionCipher|async |_asyncQueueExecutor)/,
];
let ruisTeller = 0;
for (const kanaal of ['log', 'error', 'warn']) {
  const echt = console[kanaal].bind(console);
  console[kanaal] = (...a) => {
    const eerste = typeof a[0] === 'string' ? a[0] : '';
    if (RUIS.some((r) => r.test(eerste))) { ruisTeller++; return; }
    echt(...a);
  };
}

// "bad-request" alleen zegt niet welk verzoek geweigerd werd. De code en de plek erbij wel.
const foutTekst = (e) => [
  e.message,
  e.data != null && typeof e.data !== 'object' ? `code ${e.data}` : null,
  String(e.stack || '').split('\n').slice(1, 5).map((r) => r.trim().match(/^at (?:async )?([^\s(]+)/)?.[1]).filter(Boolean).join(' < '),
].filter(Boolean).join(' | ');

const log = (...a) => console.log(new Date().toISOString().slice(0, 19).replace('T', ' '), ...a);

// Alles wat uit config of berichten komt gaat door het statuspaneel heen, dus ontsnappen.
const esc = (s) => String(s).replace(/[<>&"]/g, (c) =>
  ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));

// Een jid is bijvoorbeeld 31631068900:12@s.whatsapp.net of 1234567@lid. Voor de
// logs en het paneel willen we het nummer zonder het apparaatnummer erachter.
const jidNummer = (jid) => String(jid || '').split('@')[0].split(':')[0];

// Nummers nooit voluit in het paneel of de logs; er kan iemand meekijken.
const kort = (n) => {
  const s = jidNummer(n);
  return s.length > 7 ? `+${s.slice(0, 4)}…${s.slice(-3)}` : s || 'onbekend';
};

// Wie is dit nummer voor ons? Scheelt turen bij het lezen van de logs.
function rolVan(jid) {
  const n = jidNummer(jid);
  if (n === NUMMER) return CONFIG.naam;
  if (MEELEZERS.includes(n)) return 'meelezer';
  return null;
}

// Elk uur even melden hoeveel ruis er onderdrukt is, zodat je weet dat het leeft
// en niet denkt dat de bot stil is gevallen.
setInterval(() => {
  if (ruisTeller) { log(`(${ruisTeller} regels versleutelingsruis onderdrukt in het afgelopen uur)`); ruisTeller = 0; }
}, 3600000);

function vandaagISO() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

function nuInNL() {
  const f = new Intl.DateTimeFormat('nl-NL', {
    timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const h = Number(f.find((p) => p.type === 'hour').value);
  const m = Number(f.find((p) => p.type === 'minute').value);
  return h * 60 + m;
}

function dagenTot(iso) {
  return Math.round(
    (Date.parse(CONFIG.pensioendatum + 'T12:00:00Z') - Date.parse(iso + 'T12:00:00Z')) / 86400000
  );
}

// ---- opslag van verzonden berichten --------------------------------------
//
// Dit is de kern van het probleem dat "Wachten op dit bericht" veroorzaakte.
//
// Kan de telefoon van de ontvanger een bericht niet ontsleutelen, dan vraagt WhatsApp
// het automatisch nog een keer op bij de verzender. Baileys handelt dat af door het
// oorspronkelijke bericht op te zoeken via de functie getMessage. De standaardwaarde
// daarvan is `async () => undefined`: geen bericht, dus niets om terug te sturen, en
// de placeholder blijft voor altijd staan.
//
// Daarom houden we bij wat we verstuurd hebben, op het volume zodat het een herstart
// overleeft, en geven we getMessage mee die daaruit leest.

const VERZONDEN = join(DATA, 'verzonden-berichten.json');
const BEWAAR_AANTAL = 100;

function verzondenLezen() {
  if (!existsSync(VERZONDEN)) return {};
  try { return JSON.parse(readFileSync(VERZONDEN, 'utf8')) || {}; }
  catch { return {}; }
}

function verzondenSchrijven(alles) {
  // oudste eruit, anders groeit dit bestand 250 dagen lang door
  const ids = Object.keys(alles).sort((a, b) => (alles[b].wanneer || 0) - (alles[a].wanneer || 0));
  const bijgesneden = {};
  for (const k of ids.slice(0, BEWAAR_AANTAL)) bijgesneden[k] = alles[k];

  try { writeFileSync(VERZONDEN, JSON.stringify(bijgesneden), 'utf8'); }
  catch (e) { log('kon verzonden bericht niet bewaren:', e.message); }
}

function verzondenBewaren(id, inhoud, extra = {}) {
  const alles = verzondenLezen();
  alles[id] = { inhoud, wanneer: Date.now(), status: STATUS.PENDING, ...extra };
  verzondenSchrijven(alles);
}

// ---- afleverbewijs -------------------------------------------------------
//
// Eén vinkje in de chat betekent: WhatsApp heeft het bericht aangenomen, maar de
// telefoon van de ontvanger heeft het nog niet opgehaald en ontsleuteld. Twee
// vinkjes betekent afgeleverd. Dat verschil is het enige harde bewijs dat er
// werkelijk iets bij hem is aangekomen, en dat wil je kunnen zien zonder het te
// hoeven vragen.
//
// WhatsApp stuurt die bevestigingen terug als 'messages.update'. We schrijven ze
// bij het verstuurde bericht, zodat het paneel per dag kan laten zien hoe ver het
// gekomen is.

const STATUS = { PENDING: 1, SERVER_ACK: 2, AFGELEVERD: 3, GELEZEN: 4, GESPEELD: 5 };
const STATUS_NAAM = {
  1: 'wacht', 2: 'één vinkje', 3: 'afgeleverd', 4: 'gelezen', 5: 'gelezen',
};

function statusBijwerken(id, status) {
  const alles = verzondenLezen();
  const rij = alles[id];
  if (!rij) return null;
  if ((rij.status || 0) >= status) return null;    // nooit terug in de tijd
  rij.status = status;
  rij['t' + status] = Date.now();
  verzondenSchrijven(alles);
  return rij;
}

// Berichten naar de hoofdontvanger die nog niet afgeleverd zijn, oudste eerst.
function nietAfgeleverd(ouderDanMinuten = 0) {
  const grens = Date.now() - ouderDanMinuten * 60000;
  return Object.entries(verzondenLezen())
    .filter(([, r]) => r.ontvanger === NUMMER
      && (r.status || 0) < STATUS.AFGELEVERD
      && (r.wanneer || 0) <= grens)
    .map(([id, r]) => ({ id, ...r }))
    .sort((a, b) => (a.wanneer || 0) - (b.wanneer || 0));
}

let retryTeller = 0;

// Wie vraagt er om herhalingen? Komt dat van de telefoon van de ontvanger, dan
// is hij online en ontvangt hij wel, maar kan hij niet ontsleutelen. Komt het van
// een meelezer, dan zegt het niets over Arie. Zonder dit onderscheid weet je niet
// welk probleem je aan het oplossen bent.
const retryPer = new Map();
let afleveringGemeld = new Set();

const LEEG = { ontvanger: null, verstuurd: [], laatstVerstuurd: null, aantal: 0 };
let wisselGemeld = false;

// De stand houdt bij welke dagen er al de deur uit zijn. Niet alleen "laatst
// verstuurd op datum X", want dan kan een inhaalslag niet en zou een dag die
// gemist is nooit meer goedgemaakt worden.
//
// De ontvanger staat erbij. Verandert die - bijvoorbeeld van een testnummer naar
// het echte nummer van Arie - dan begint de reeks voor die nieuwe ontvanger
// gewoon weer bij het begin. Anders zou Arie de eerste berichten nooit krijgen
// omdat ze "al verstuurd" zijn naar iemand anders.
function stand() {
  if (!existsSync(STAND)) return { ...LEEG, ontvanger: NUMMER };
  let s;
  try { s = JSON.parse(readFileSync(STAND, 'utf8')); }
  catch { return { ...LEEG, ontvanger: NUMMER }; }

  if (!Array.isArray(s.verstuurd)) s.verstuurd = [];

  if (s.ontvanger && s.ontvanger !== NUMMER) {
    if (!wisselGemeld) {
      wisselGemeld = true;
      log(`ontvanger is gewijzigd van ${s.ontvanger} naar ${NUMMER}`);
      log(`de reeks begint voor dit nummer opnieuw; ${s.verstuurd.length} eerdere berichten worden niet meegerekend`);
    }
    return { ...LEEG, ontvanger: NUMMER, vorigeOntvanger: s.ontvanger };
  }
  return { ...s, ontvanger: NUMMER };
}

function bewaarStand(s) {
  writeFileSync(STAND, JSON.stringify(s, null, 2) + '\n', 'utf8');
}

// Alle dagen die verstuurd hadden moeten zijn en dat nog niet zijn, oudste eerst.
// Het bericht van vandaag zit er alleen bij als de verzendtijd geweest is.
function wachtrij(negeerTijd = false) {
  const s = stand();
  const gedaan = new Set(s.verstuurd);
  const dagenNu = dagenTot(vandaagISO());
  const opTijd = negeerTijd || nuInNL() >= UUR * 60 + MINUUT;

  const rij = [];
  for (let d = CONFIG.startDag; d >= Math.max(dagenNu, 0); d--) {
    if (gedaan.has(d)) continue;
    if (d === dagenNu && !opTijd) continue;   // vandaag mag pas na de verzendtijd
    if (d < dagenNu) continue;                // nooit vooruit
    rij.push(d);
  }
  return rij;
}

// Welk bericht hoort er vandaag te gaan? Geeft null als er niets moet.
function berichtVoorVandaag() {
  const vandaag = vandaagISO();
  const dagen = dagenTot(vandaag);

  if (dagen > CONFIG.startDag) {
    return { reden: `aftellen begint pas op ${CONFIG.startdatum} (dag ${CONFIG.startDag})`, dagen };
  }
  if (dagen < 0) {
    return { reden: 'de pensioendatum is voorbij', dagen };
  }

  const b = BERICHTEN.find((x) => x.dag === dagen);
  if (!b) return { reden: 'geen bericht voor deze dag', dagen };

  const tekst = CONFIG.introTekst && b.dag === CONFIG.startDag ? CONFIG.introTekst : b.tekst;
  return { bericht: b, tekst, dagen, datum: vandaag };
}

async function meldAanJezelf(tekst, opties = {}) {
  if (!NTFY) return;

  const payload = JSON.stringify({
    topic: NTFY,
    title: opties.titel || 'Verstuurd naar ' + CONFIG.naam,
    message: tekst,
    tags: opties.tags || ['white_check_mark'],
    priority: opties.priority || 2,
  });

  // Drie pogingen. Dit is de enige manier waarop jij ziet dat het gelukt is, dus
  // een enkele hik mag hem niet stilletjes laten vallen.
  for (let poging = 1; poging <= 3; poging++) {
    try {
      const r = await fetch('https://ntfy.sh/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        signal: AbortSignal.timeout(15000),
      });
      if (r.ok) { if (poging > 1) log(`ntfy-melding gelukt bij poging ${poging}`); return; }
      log(`ntfy-melding gaf status ${r.status} (poging ${poging}/3)`);
    } catch (e) {
      // e.message is bij fetch vaak alleen "fetch failed"; de echte reden zit in cause
      const reden = [e.message, e.cause?.code, e.cause?.message].filter(Boolean).join(' | ');
      log(`ntfy-melding mislukt (poging ${poging}/3): ${reden}`);
    }
    if (poging < 3) await new Promise((r) => setTimeout(r, poging * 3000));
  }
  log('ntfy-melding definitief niet gelukt; het bericht naar ' + CONFIG.naam + ' is wel verstuurd');
}

// Verstuurt één bericht, met een tijdslimiet. Komt er geen antwoord, dan verbreken we
// de verbinding: connection.update zet daarna vanzelf een verse op. Een hangende
// verbinding hergebruiken zou de volgende verzending net zo goed laten hangen.
async function verstuurMetLimiet(naar, tekst, opties = {}) {
  const dezeSok = sok;
  let klok;
  const limiet = new Promise((_, nee) => {
    klok = setTimeout(() => {
      const e = new Error(`geen antwoord van WhatsApp binnen ${VERZEND_LIMIET} seconden`);
      e.limiet = true;
      nee(e);
    }, VERZEND_LIMIET * 1000);
  });

  try {
    return await Promise.race([
      dezeSok.sendMessage(naar + '@s.whatsapp.net', { text: tekst }, opties),
      limiet,
    ]);
  } catch (e) {
    if (e.limiet) {
      log(`verzending naar ${kort(naar)} hangt; verbinding wordt opnieuw opgezet`);
      verbonden = false;
      Promise.resolve().then(() => dezeSok.end(e))
        .catch((fout) => log('verbinding verbreken mislukt:', fout.message));
    }
    throw e;
  } finally {
    clearTimeout(klok);
  }
}

// Waarschuwt als er na de verzendtijd nog berichten klaarstaan, wat de reden ook is:
// geen verbinding, een koppeling die weg is, of een verzending die steeds mislukt.
// Eén melding per dag.
async function controleerWachtrij() {
  if (!WACHTRIJ_ALARM_NA || nuInNL() < UUR * 60 + MINUUT + WACHTRIJ_ALARM_NA) return;

  const vandaag = vandaagISO();
  const rij = wachtrij();
  if (!rij.length || wachtrijGemeldOp === vandaag) return;
  wachtrijGemeldOp = vandaag;

  log(`WAARSCHUWING: ${rij.length} bericht(en) nog niet verstuurd: dag ${rij.join(', ')}`);
  await meldAanJezelf(
    `Er staan nog ${rij.length} bericht(en) klaar die niet verstuurd zijn: dag ${rij.join(', ')}.\n\n` +
    `Verbinding met WhatsApp: ${verbonden ? 'ja' : 'nee'}. ` +
    `Laatst verstuurd: ${stand().laatstVerstuurd || 'nog niets'}. Kijk op het paneel en in de Railway-logs.`,
    { titel: `Niets verstuurd naar ${CONFIG.naam}`, tags: ['warning'], priority: 4 }
  );
}

// Stuurt dezelfde tekst naar de meelezers en zet er een ntfy-melding bij.
//
// Dit gebeurt altijd ná het wegschrijven van de stand: mislukt een kopie, dan mag dat
// er nooit voor zorgen dat het bericht naar de hoofdontvanger opnieuw wordt verstuurd.
async function stuurKopieen(tekst, kop, dag = null, titel = undefined) {
  let kopieFout = null;
  for (const mee of MEELEZERS) {
    if (!verbonden) { log(`geen verbinding, kopie naar ${mee} overgeslagen`); kopieFout = 'geen verbinding'; continue; }
    try {
      await new Promise((r) => setTimeout(r, 2000));
      const kopie = await verstuurMetLimiet(mee, tekst);
      if (kopie?.key?.id && kopie.message) {
        verzondenBewaren(kopie.key.id, kopie.message, { dag, ontvanger: mee });
      }
      log(`kopie verstuurd naar ${mee}`);
    } catch (e) {
      kopieFout = e.message;
      log(`kopie naar ${kort(mee)} mislukt: ${foutTekst(e)}`);
    }
  }
  await meldAanJezelf(`${kop}${kopieFout ? ` - kopie naar jou mislukt: ${kopieFout}` : ''}\n\n${tekst}`, { titel });
}

// Waarschuwt als een bericht na een uur nog niet op zijn toestel is aangekomen.
//
// Dit is het gat waardoor het drie dagen onopgemerkt kon misgaan: de bot meldde
// "verstuurd" en daar bleef het bij, terwijl één vinkje betekent dat WhatsApp het
// alleen heeft aangenomen. Nu hoor je het dezelfde dag.
const ALARM_NA = Number(process.env.ALARM_NA_MINUTEN ?? 60);

async function controleerAflevering() {
  if (!ALARM_NA) return;

  const open = nietAfgeleverd(ALARM_NA).filter((r) => !afleveringGemeld.has(r.id));
  if (!open.length) return;

  for (const r of open) afleveringGemeld.add(r.id);

  const dagen = open.map((r) => r.dag).filter((d) => d != null);
  const wat = dagen.length ? `dag ${dagen.join(', ')}` : `${open.length} bericht(en)`;

  log(`WAARSCHUWING: ${wat} staat na ${ALARM_NA} minuten nog op één vinkje bij ${CONFIG.naam}`);
  await meldAanJezelf(
    `${wat} is wel verstuurd, maar staat na ${ALARM_NA} minuten nog op één vinkje.\n\n` +
    `Zijn telefoon heeft het bericht dus niet opgehaald. Open het paneel en kijk bij ` +
    `"Volledige controle". Helpt dat niet, gebruik dan "alle sessies opnieuw opbouwen".`,
    { titel: `Niet aangekomen bij ${CONFIG.naam}`, tags: ['warning'], priority: 4 }
  );
}

// Gooit de versleutelde sessie met één ontvanger weg, zodat de volgende verzending
// een verse sleuteluitwisseling doet.
//
// Nodig als berichten wel aankomen maar onleesbaar blijven ("Wachten op dit bericht"
// of "Dit bericht is verwijderd" aan de kant van de ontvanger). Dan is de Signal-sessie
// tussen dit apparaat en die telefoon uit de pas gelopen, en herstelt hij zichzelf niet.
//
// Alleen bestanden die met session- beginnen én dit nummer bevatten gaan eruit.
// creds.json blijft staan: dat is de koppeling zelf, en die willen we niet kwijt.
// LET OP: sinds WhatsApp met verborgen identiteiten (lid) werkt, staat een sessie
// niet altijd meer onder het telefoonnummer. Dan heet het bestand session-<lid>.<n>.json
// en vindt een zoekopdracht op het nummer niets - de knop deed dan niets, terwijl de
// log net zo vrolijk meldde dat er niets te vinden was. Met alles=true gooien we
// daarom iedere sessie weg. creds.json blijft staan, dus de koppeling blijft geldig;
// alleen de sleutels per gesprek worden opnieuw opgebouwd.
function sessieBestanden() {
  try { return readdirSync(AUTH).filter((n) => n.startsWith('session-')); }
  catch { return []; }
}

function nieuweSessie(nummer, alles = false) {
  let weg = [];
  try {
    for (const naam of sessieBestanden()) {
      if (alles || naam.includes(nummer)) {
        rmSync(join(AUTH, naam), { force: true });
        weg.push(naam);
      }
    }
  } catch (e) {
    log('sessie opschonen mislukt:', e.message);
    return { weg: [], fout: e.message };
  }

  if (alles) {
    log(`alle ${weg.length} gesprekssessie(s) weggegooid; iedere ontvanger krijgt een verse sleuteluitwisseling`);
  } else if (weg.length) {
    log(`sessie met ${nummer} weggegooid (${weg.length} bestand(en)); de volgende verzending zet een nieuwe op`);
  } else {
    log(`geen sessiebestand gevonden dat ${nummer} bevat, terwijl er ${sessieBestanden().length} sessie(s) staan`);
    log('waarschijnlijk staat zijn sessie onder een verborgen identiteit (lid); gebruik "alles opnieuw"');
  }
  return { weg };
}

// ---- statuspaneel --------------------------------------------------------

// Alle verstuurde dagen als tabelrijen, meest recent eerst. We gaan uit van de lijst
// verstuurde dagen en niet van het logboek: berichten die door een oudere versie zijn
// verstuurd staan niet in dat logboek, en juist die wil je opnieuw kunnen sturen.
function rijenVerstuurd(s) {
  const perDag = new Map((s.historie || []).map((h) => [h.dag, h]));

  // Hoogste teruggemelde status per dag, alleen voor de hoofdontvanger. Een dag kan
  // meerdere keren verstuurd zijn; dan telt de beste uitkomst.
  const statusPerDag = new Map();
  for (const r of Object.values(verzondenLezen())) {
    if (r.ontvanger !== NUMMER || r.dag == null) continue;
    statusPerDag.set(r.dag, Math.max(statusPerDag.get(r.dag) || 0, r.status || 0));
  }

  return [...(s.verstuurd || [])]
    .sort((a, b) => a - b)          // laagste dagnummer is het meest recente bericht
    .map((dag) => {
      const h = perDag.get(dag);
      const b = BERICHTEN.find((x) => x.dag === dag);
      return {
        dag,
        wanneer: h?.wanneer || null,
        status: statusPerDag.has(dag) ? statusPerDag.get(dag) : null,
        eersteRegel: h?.eersteRegel || (b ? b.tekst.split(/\r?\n/).filter(Boolean)[1] : ''),
      };
    });
}

// Hoeveel van de berichten naar de hoofdontvanger zijn werkelijk op zijn toestel
// aangekomen? Alleen berichten waarvan we een terugmelding kunnen hebben tellen mee;
// berichten van voor deze versie weten we niets van.
function afleverStand() {
  const eigen = Object.values(verzondenLezen()).filter((r) => r.ontvanger === NUMMER);
  const afgeleverd = eigen.filter((r) => (r.status || 0) >= STATUS.AFGELEVERD).length;
  const gelezen = eigen.filter((r) => (r.status || 0) >= STATUS.GELEZEN).length;
  return { totaal: eigen.length, afgeleverd, gelezen };
}

function startPaneel() {
  createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');

    // Railway pingt de service; dat mag zonder sleutel een 200 opleveren.
    if (url.pathname === '/gezond') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(verbonden ? 'verbonden' : 'niet verbonden');
      return;
    }

    // Voor de reservemelding op Vercel (api/cron.js). Openbaar, dus alleen dagnummers:
    // geen nummers, geen teksten.
    if (url.pathname === '/stand') {
      const dag = dagenTot(vandaagISO());
      const rij = wachtrij(true);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ dag, verstuurd: !rij.includes(dag), wachtrij: rij, verbonden }));
      return;
    }

    if (url.searchParams.get('k') !== PANEL_TOKEN) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Niets te zien hier.');
      return;
    }

    // Een dag opnieuw versturen. Handig als WhatsApp een bericht heeft laten
    // vallen: haal hem uit de lijst met verstuurde dagen en de wachtrij pakt hem op.
    if (url.pathname === '/opnieuw' && req.method === 'POST') {
      const dag = Number(url.searchParams.get('dag'));
      const st = stand();
      if (Number.isInteger(dag) && st.verstuurd.includes(dag)) {
        bewaarStand({ ...st, verstuurd: st.verstuurd.filter((d) => d !== dag) });
        log(`dag ${dag} weer in de wachtrij gezet op verzoek via het paneel`);
        probeerTeVersturen(true).catch((e) => log('opnieuw versturen mislukt:', e.message));
      }
      res.writeHead(302, { Location: '/?k=' + encodeURIComponent(PANEL_TOKEN) });
      res.end();
      return;
    }

    // Zelf met de hand verstuurd, bijvoorbeeld via de reservemelding. Zonder dit stuurt
    // de bot hem later alsnog en krijgt Arie hetzelfde bericht twee keer.
    if (url.pathname === '/zelf-verstuurd' && req.method === 'POST') {
      const dag = Number(url.searchParams.get('dag'));
      const st = stand();
      if (wachtrij(true).includes(dag)) {
        bewaarStand({ ...st, verstuurd: [...st.verstuurd, dag] });
        log(`dag ${dag} is met de hand verstuurd; de bot slaat hem over`);
      }
      res.writeHead(302, { Location: '/?k=' + encodeURIComponent(PANEL_TOKEN) });
      res.end();
      return;
    }

    // Verse sessie opzetten en de dag opnieuw sturen. Voor als berichten wel
    // aankomen maar onleesbaar blijven bij de ontvanger.
    if (url.pathname === '/nieuwe-sessie' && req.method === 'POST') {
      const dag = Number(url.searchParams.get('dag'));
      nieuweSessie(NUMMER, url.searchParams.get('alles') === '1');
      const st = stand();
      if (Number.isInteger(dag) && st.verstuurd.includes(dag)) {
        bewaarStand({ ...st, verstuurd: st.verstuurd.filter((d) => d !== dag) });
      }
      log('verse sessie gevraagd via het paneel; opnieuw versturen over 5 seconden');
      setTimeout(() => {
        probeerTeVersturen(true).catch((e) => log('versturen na verse sessie mislukt:', e.message));
      }, 5000);
      res.writeHead(302, { Location: '/?k=' + encodeURIComponent(PANEL_TOKEN) });
      res.end();
      return;
    }

    // Alleen een kopie naar de meelezers, zonder de hoofdontvanger en zonder de
    // stand aan te raken. Voor als je wil zien wat er verstuurd is zonder dat
    // Arie hetzelfde bericht een tweede keer krijgt.
    if (url.pathname === '/kopie' && req.method === 'POST') {
      const dag = Number(url.searchParams.get('dag'));
      const b = BERICHTEN.find((x) => x.dag === dag);
      if (b) {
        const tekst = CONFIG.introTekst && b.dag === CONFIG.startDag ? CONFIG.introTekst : b.tekst;
        const kop = `dag ${dag}` + (typeof b.dienstenTeGaan === 'number'
          ? `, nog ${b.dienstenTeGaan} diensten` : '') + ' (kopie, niet opnieuw naar ' + CONFIG.naam + ')';
        log(`kopie van dag ${dag} gevraagd via het paneel`);
        stuurKopieen(tekst, kop, dag, `Kopie, niet naar ${CONFIG.naam}`).catch((e) => log('kopie mislukt:', e.message));
      }
      res.writeHead(302, { Location: '/?k=' + encodeURIComponent(PANEL_TOKEN) });
      res.end();
      return;
    }

    // Diagnose. Hier staat wat WhatsApp zelf over de ontvanger zegt, hoe zijn
    // sessie bij ons heet en wat er van elk bericht is teruggemeld. Als er iets
    // niet aankomt is dit de pagina waar je begint.
    if (url.pathname === '/controle') {
      const regels = [];

      regels.push(`ontvanger        ${kort(NUMMER)}`);
      regels.push(`verbonden        ${verbonden ? 'ja' : 'nee'}`);

      if (verbonden) {
        try {
          const [ie] = await sok.onWhatsApp(NUMMER);
          regels.push(`bij WhatsApp     ${ie?.exists
            ? `bestaat, jid ${kort(ie.jid)}${ie.lid ? `, verborgen id ${kort(ie.lid)}` : ''}`
            : 'BESTAAT NIET - dit nummer heeft geen WhatsApp'}`);
        } catch (e) {
          regels.push(`bij WhatsApp     kon niet opgevraagd worden (${e.message})`);
        }
      }

      const sessies = sessieBestanden();
      regels.push(`sessiebestanden  ${sessies.length}`);
      for (const naam of sessies) {
        const kern = naam.replace(/^session-/, '').replace(/\.json$/, '');
        const nr = jidNummer(kern);
        const rol = rolVan(nr);
        regels.push(`                 ${kort(nr)}${rol ? ` (${rol})` : ''}${/lid/i.test(kern) || nr.length < 11 ? ' [verborgen identiteit]' : ''}`);
      }

      regels.push('');
      regels.push('herhalingsverzoeken per apparaat:');
      if (retryPer.size) for (const [wie, n] of retryPer) regels.push(`                 ${wie}: ${n}`);
      else regels.push('                 geen sinds de laatste herstart');

      regels.push('');
      regels.push('teruggemeld per bericht (nieuwste eerst):');
      const alles = Object.entries(verzondenLezen())
        .sort((a, b) => (b[1].wanneer || 0) - (a[1].wanneer || 0));
      for (const [, r] of alles.slice(0, 40)) {
        const rol = rolVan(r.ontvanger) || kort(r.ontvanger);
        const wanneer = r.wanneer ? new Date(r.wanneer).toISOString().slice(0, 16).replace('T', ' ') : '?';
        regels.push(`                 dag ${String(r.dag ?? '?').padStart(3)}  ${rol.padEnd(10)}  ${wanneer}  ${STATUS_NAAM[r.status] || 'niets teruggemeld'}`);
      }

      const open = nietAfgeleverd();
      regels.push('');
      regels.push(`niet afgeleverd bij ${CONFIG.naam}: ${open.length} bericht(en)`);

      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Robots-Tag': 'noindex' });
      res.end(regels.join('\n') + '\n');
      return;
    }

    const s = stand();
    const u = berichtVoorVandaag();
    const rij = wachtrij();
    let qrSvg = '';
    if (laatsteQR) {
      try { qrSvg = await QRCode.toString(laatsteQR, { type: 'svg', margin: 1, width: 280 }); }
      catch { qrSvg = '<p>QR kon niet getekend worden, kijk in de logs.</p>'; }
    }

    const status = verbonden ? ['verbonden', '#0e6b4f']
      : laatsteQR ? ['koppelen nodig', '#d99a1f']
      : ['niet verbonden', '#d4573d'];

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex' });
    res.end(`<!doctype html><html lang="nl"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Bot ${CONFIG.naam}</title>
<style>
body{font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
  max-width:32rem;margin:0 auto;padding:2rem 1.25rem;background:#fdf8f0;color:#22201c}
@media(prefers-color-scheme:dark){body{background:#14171b;color:#ece8e1}}
.kaart{background:#fff;border:1px solid #e8dcc8;border-radius:16px;padding:1.25rem;margin:1rem 0}
@media(prefers-color-scheme:dark){.kaart{background:#1e2329;border-color:#2f363e}}
.bal{display:inline-block;width:.6rem;height:.6rem;border-radius:99px;background:${status[1]};margin-right:.4rem}
h1{font-size:1.2rem} dt{font-size:.75rem;text-transform:uppercase;letter-spacing:.08em;opacity:.6;margin-top:.75rem}
dd{margin:0;font-weight:600} pre{white-space:pre-wrap;font:inherit;opacity:.85}
svg{max-width:100%;height:auto;background:#fff;border-radius:12px;padding:.5rem}
</style>
<h1><span class="bal"></span>Bot voor ${CONFIG.naam} &mdash; ${status[0]}</h1>
${laatsteFout ? `<div class="kaart" style="border-color:#d4573d"><b>${laatsteFout}</b></div>` : ''}
${qrSvg ? `<div class="kaart"><b>Scan met WhatsApp</b><p style="opacity:.7;font-size:.9rem">
  Instellingen &rarr; Gekoppelde apparaten &rarr; Apparaat koppelen</p>${qrSvg}</div>` : ''}
<div class="kaart"><dl>
  <dt>vandaag</dt><dd>${u.dagen} dagen${u.bericht && typeof u.bericht.dienstenTeGaan === 'number' ? `, ${u.bericht.dienstenTeGaan} diensten` : ''}${u.bericht?.dienst ? ` &middot; ${u.bericht.dienst}` : ''}</dd>
  <dt>klaar om te versturen</dt><dd>${rij.length
    ? `${rij.length} bericht${rij.length === 1 ? '' : 'en'} &mdash; dag ${rij.join(', ')}` : 'niets, alles is bij'}</dd>
  <dt>laatst verstuurd</dt><dd>${s.laatstVerstuurd || 'nog niets'}</dd>
  <dt>afgeleverd op zijn telefoon</dt><dd>${(() => {
    const a = afleverStand();
    if (!a.totaal) return 'nog niets bijgehouden';
    const kleur = a.afgeleverd ? '' : ' style="color:#d4573d"';
    return `<span${kleur}>${a.afgeleverd} van ${a.totaal}</span>`
      + (a.gelezen ? ` &middot; ${a.gelezen} gelezen` : '')
      + (a.afgeleverd ? '' : ' &mdash; alles staat op één vinkje');
  })()}</dd>
  <dt>heropgevraagd door WhatsApp</dt><dd>${retryTeller}${retryTeller ? ' &mdash; en opnieuw geleverd' : ''}</dd>
  ${retryPer.size ? `<dt>herhalingen per apparaat</dt><dd style="font-weight:400;font-size:.9rem">${
    [...retryPer].map(([wie, n]) => `${esc(wie)}: ${n}`).join('<br>')}</dd>` : ''}
  <dt>berichten in de opslag</dt><dd>${Object.keys(verzondenLezen()).length}</dd>
  <dt>totaal verstuurd</dt><dd>${s.aantal || 0}</dd>
  <dt>verstuurt om</dt><dd>${String(UUR).padStart(2, '0')}:${String(MINUUT).padStart(2, '0')} (${TZ})</dd>
  <dt>ontvanger</dt><dd>+${NUMMER.slice(0, 4)}&hellip;${NUMMER.slice(-3)}</dd>
  ${MEELEZERS.length ? `<dt>kopie ook naar</dt><dd>${MEELEZERS.map((n) => '+' + n.slice(0, 4) + '&hellip;' + n.slice(-3)).join(', ')}</dd>` : ''}
</dl></div>
${rij.length ? `<div class="kaart"><dt>zelf al verstuurd?</dt>
<p style="font-size:.9rem;margin:.4rem 0">Heb je een bericht met de hand gestuurd, geef dat dan hier aan. Anders stuurt de bot hem later nog een keer.</p>
${rij.map((d) => `<form method="post" action="/zelf-verstuurd?k=${encodeURIComponent(PANEL_TOKEN)}&amp;dag=${d}" style="display:inline"><button type="submit" style="font:inherit;font-size:.85rem;padding:.4rem .7rem;margin:.2rem;border:1px solid currentColor;border-radius:8px;background:none;color:inherit;cursor:pointer">dag ${d}</button></form>`).join('')}
</div>` : ''}
<div class="kaart"><dt>als er niets aankomt</dt>
<p style="font-size:.9rem;margin:.4rem 0">Eén vinkje betekent: WhatsApp heeft het bericht aangenomen, maar zijn
telefoon heeft het niet opgehaald. Twee vinkjes betekent afgeleverd. Hierboven staat wat WhatsApp
zelf heeft teruggemeld, dus dat kun je nakijken zonder het te vragen.</p>
<p style="margin:.4rem 0"><a href="/controle?k=${encodeURIComponent(PANEL_TOKEN)}">Volledige controle openen</a>
<span style="opacity:.6;font-size:.85rem">&mdash; staat zijn nummer nog bij WhatsApp, onder welke sessie, en wat er per bericht is teruggemeld</span></p>
<form method="post" action="/nieuwe-sessie?k=${encodeURIComponent(PANEL_TOKEN)}&amp;alles=1" style="margin:.75rem 0 0">
  <button type="submit" style="font:inherit;font-size:.85rem;padding:.4rem .7rem;border:1px solid #d4573d;border-radius:8px;background:none;color:#d4573d;cursor:pointer">alle sessies opnieuw opbouwen</button>
  <span style="opacity:.6;font-size:.8rem;display:block;margin-top:.3rem">Gooit de sleutels van álle gesprekken weg, niet alleen die van ${esc(CONFIG.naam)}.
  Nodig als zijn sessie onder een verborgen identiteit staat en de knop per dag niets vindt. De koppeling met je telefoon blijft geldig.</span>
</form></div>
${(s.verstuurd || []).length ? `<div class="kaart"><dt>werkelijk verstuurd</dt>
<p style="font-size:.8rem;opacity:.6;margin:.3rem 0 .1rem"><b>alleen ik</b> stuurt de tekst naar de meelezers, ${esc(CONFIG.naam)} krijgt niets.
<b>opnieuw</b> stuurt hem naar iedereen.
<b>verse sessie</b> gooit eerst de versleutelde sessie met ${esc(CONFIG.naam)} weg en stuurt daarna opnieuw &mdash;
gebruik die als hij bij hem onleesbaar blijft ("Wachten op dit bericht" of "Dit bericht is verwijderd").</p>
<table style="width:100%;border-collapse:collapse;font-size:.9rem;margin-top:.5rem">
${rijenVerstuurd(s).map((h) => `<tr>
  <td style="padding:.3rem .5rem .3rem 0;font-weight:700;white-space:nowrap">dag ${h.dag}</td>
  <td style="padding:.3rem .5rem;white-space:nowrap;font-size:.8rem">
    <span style="opacity:.6">${h.wanneer ? h.wanneer + ' UTC' : 'tijdstip niet vastgelegd'}</span><br>
    ${h.status == null
      ? '<span style="opacity:.4">niets teruggemeld</span>'
      : h.status >= STATUS.AFGELEVERD
        ? `<span style="color:#0e6b4f">&#10003;&#10003; ${STATUS_NAAM[h.status]}</span>`
        : `<span style="color:#d4573d">&#10003; ${STATUS_NAAM[h.status]}</span>`}
  </td>
  <td style="padding:.3rem 0;opacity:.85">${String(h.eersteRegel).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</td>
  <td style="padding:.3rem 0 .3rem .5rem;text-align:right;white-space:nowrap">
    ${MEELEZERS.length ? `<form method="post" action="/kopie?k=${encodeURIComponent(PANEL_TOKEN)}&amp;dag=${h.dag}" style="display:inline;margin:0"><button type="submit" title="Alleen naar de meelezers, ${esc(CONFIG.naam)} krijgt niets" style="font:inherit;font-size:.75rem;padding:.2rem .5rem;border:1px solid currentColor;border-radius:6px;background:none;color:inherit;opacity:.6;cursor:pointer">alleen ik</button></form>` : ''}
    <form method="post" action="/opnieuw?k=${encodeURIComponent(PANEL_TOKEN)}&amp;dag=${h.dag}" style="display:inline;margin:0 0 0 .3rem"><button type="submit" title="Opnieuw naar ${esc(CONFIG.naam)} en de meelezers" style="font:inherit;font-size:.75rem;padding:.2rem .5rem;border:1px solid currentColor;border-radius:6px;background:none;color:inherit;opacity:.6;cursor:pointer">opnieuw</button></form>
    <form method="post" action="/nieuwe-sessie?k=${encodeURIComponent(PANEL_TOKEN)}&amp;dag=${h.dag}" style="display:inline;margin:0 0 0 .3rem"><button type="submit" title="Gooi de versleutelde sessie met ${esc(CONFIG.naam)} weg en stuur opnieuw" style="font:inherit;font-size:.75rem;padding:.2rem .5rem;border:1px solid #d4573d;border-radius:6px;background:none;color:#d4573d;cursor:pointer">verse sessie</button></form>
  </td>
</tr>`).join('')}
</table></div>` : ''}
<div class="kaart"><dt>bericht van vandaag</dt>
<pre>${(u.tekst || u.reden || '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</pre></div>
</html>`);
  }).listen(PORT, () => {
    log(`statuspaneel op poort ${PORT}`);
    log(`paneel openen: ${PANEL_URL || `http://localhost:${PORT}`}/?k=${PANEL_TOKEN}`);
  });
}

// ---- controles vooraf ----------------------------------------------------

const NUMMER_OK = /^[0-9]{8,15}$/.test(NUMMER) && NUMMER !== '31600000000';

if (!NUMMER_OK) {
  laatsteFout = `Het telefoonnummer klopt niet: "${NUMMER || 'leeg'}". ` +
    `Zet ARIE_TELEFOON bij de omgevingsvariabelen (internationaal, zonder + en zonder 0, ` +
    `dus 06-12345678 wordt 31612345678). Of zet het in config.json en draai npm run build.`;
  console.error('\n' + laatsteFout + '\n');

  // Draait er een statuspaneel, dan blijven we leven en tonen we de fout daar.
  // Afsluiten zou op een gehoste omgeving alleen een herstartlus opleveren waarin
  // niemand kan zien wat er mis is.
  if (!PANEL_AAN) process.exit(1);
}

mkdirSync(AUTH, { recursive: true });

// Eenmalige kopie van de koppeling zoals versie 6 van Baileys die achterliet. Versie 7
// zet de sessies om naar verborgen identiteiten; met deze kopie kunnen we nog terug.
const AUTH_V6 = join(DATA, 'auth-v6-kopie');
if (existsSync(join(AUTH, 'creds.json')) && !existsSync(AUTH_V6)) {
  try { cpSync(AUTH, AUTH_V6, { recursive: true }); log('kopie van de oude koppeling bewaard in', AUTH_V6); }
  catch (e) { log('kopie van de oude koppeling mislukt:', e.message); }
}

// ---- verbinden -----------------------------------------------------------

let sok = null;
let verbonden = false;

async function verbind() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH);
  const { version } = await fetchLatestBaileysVersion();

  sok = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: ['Arie aftelling', 'Chrome', '1.0.0'],
    markOnlineOnConnect: false,

    // Hiermee kan Baileys een bericht opnieuw versturen als de ontvanger het niet
    // kon ontsleutelen. Zonder dit blijft daar "Wachten op dit bericht" staan.
    getMessage: async (key) => {
      const bewaard = verzondenLezen()[key.id];

      // participant is het apparaat dat het niet kon ontsleutelen, remoteJid de chat.
      const vrager = key.participant || key.remoteJid;
      const rol = rolVan(vrager);
      const wie = kort(vrager) + (rol ? ` (${rol})` : '');
      retryPer.set(wie, (retryPer.get(wie) || 0) + 1);

      if (bewaard) {
        retryTeller++;
        log(`herhaling gevraagd door ${wie}${bewaard.dag != null ? ` voor dag ${bewaard.dag}` : ''}; teruggestuurd uit de opslag`);
        return bewaard.inhoud;
      }
      log(`herhaling gevraagd door ${wie} voor bericht ${key.id}, maar dat zit niet meer in de opslag`);
      return undefined;
    },
  });

  sok.ev.on('creds.update', saveCreds);

  // De vinkjes. Hier komt binnen wat WhatsApp terugmeldt over onze eigen berichten:
  // aangenomen door de server, afgeleverd op het toestel, gelezen.
  sok.ev.on('messages.update', (updates) => {
    for (const u of updates || []) {
      const status = u.update?.status;
      const id = u.key?.id;
      if (!id || typeof status !== 'number') continue;

      const rij = statusBijwerken(id, status);
      if (!rij) continue;

      const wat = STATUS_NAAM[status] || `status ${status}`;
      const rol = rolVan(rij.ontvanger);
      log(`dag ${rij.dag ?? '?'} naar ${kort(rij.ontvanger)}${rol ? ` (${rol})` : ''}: ${wat}`);

      // Afgeleverd bij de hoofdontvanger is het moment waarop je weet dat het goed
      // is gegaan. Zat er een waarschuwing over dit bericht uit, dan is die voorbij.
      if (status >= STATUS.AFGELEVERD && rij.ontvanger === NUMMER) afleveringGemeld.delete(id);
    }
  });

  sok.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;

    if (qr) {
      laatsteQR = qr;
      console.log('\nScan deze code met WhatsApp op je telefoon:');
      console.log('   WhatsApp > Instellingen > Gekoppelde apparaten > Apparaat koppelen');
      if (PANEL_URL) console.log(`   Lukt scannen uit de logs niet? Open ${PANEL_URL}\n`);
      else console.log('');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      verbonden = true;
      laatsteQR = null;
      laatsteFout = null;
      log('verbonden met WhatsApp als', sok.user?.id?.split(':')[0] || 'onbekend');
      if (ALLEEN_KOPPELEN) {
        log('koppelen gelukt. De sessie staat in bot/auth/ en blijft geldig.');
        setTimeout(() => process.exit(0), 1500);
        return;
      }
      if (NU) await probeerTeVersturen(true);
    }

    if (connection === 'close') {
      verbonden = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      const uitgelogd = code === DisconnectReason.loggedOut;

      if (uitgelogd) {
        laatsteFout = 'WhatsApp heeft de koppeling verbroken. Verwijder de auth-map en koppel opnieuw.';
        console.error('\n' + laatsteFout + '\n');
        // niet afsluiten als het statuspaneel draait: dan kun je opnieuw koppelen
        // zonder eerst bij de server te moeten komen.
        if (!PANEL_AAN) process.exit(1);
        return;
      }
      log('verbinding weg (code ' + code + '), opnieuw proberen over 10 seconden');
      setTimeout(verbind, 10000);
    }
  });
}

// ---- versturen -----------------------------------------------------------

// Voor een bericht dat te laat komt: benoemen wanneer het had moeten gaan.
// Anders krijgt hij twee appjes achter elkaar die allebei over "vandaag" gaan.
function wanneerLabel(dag, dagenNu, datum) {
  const verschil = dag - dagenNu;
  if (verschil <= 0) return null;
  if (verschil === 1) return 'Gisteren';
  if (verschil === 2) return 'Eergisteren';
  const d = new Date(datum + 'T12:00:00Z');
  const wd = ['zondag', 'maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag', 'zaterdag'];
  const mn = ['januari', 'februari', 'maart', 'april', 'mei', 'juni',
    'juli', 'augustus', 'september', 'oktober', 'november', 'december'];
  return `${wd[d.getUTCDay()]} ${d.getUTCDate()} ${mn[d.getUTCMonth()]}`;
}

function tekstVoorDag(dag, dagenNu, eersteOoit) {
  const b = BERICHTEN.find((x) => x.dag === dag);
  if (!b) return null;

  let tekst = CONFIG.introTekst && b.dag === CONFIG.startDag ? CONFIG.introTekst : b.tekst;

  const label = wanneerLabel(dag, dagenNu, b.datum);
  if (label) tekst = `_${label}:_\n\n` + tekst;

  // De link naar de site komt alleen onder het allereerste bericht. Bij elk
  // bericht zou WhatsApp er ook elke dag een linkvoorbeeld bij zetten.
  if (eersteOoit && CONFIG.arieUrl) {
    tekst += `\n\nAlles teruglezen kan hier: ${CONFIG.arieUrl}`;
  }
  return { bericht: b, tekst };
}

async function probeerTeVersturen(negeerTijd = false) {
  const dagenNu = dagenTot(vandaagISO());
  const rij = wachtrij(negeerTijd || DROOG);

  if (DROOG) {
    const s = stand();
    console.log(`\n--- DROOGLOOP: ${rij.length} bericht(en) zouden naar +${NUMMER} gaan ---`);
    for (const dag of rij) {
      const o = tekstVoorDag(dag, dagenNu, s.verstuurd.length === 0 && dag === rij[0]);
      console.log(`\n=== dag ${dag} ===\n`);
      console.log(o.tekst);
    }
    console.log('\n--- er is niets verstuurd ---\n');
    setTimeout(() => process.exit(0), 500);
    return;
  }

  if (!rij.length) return;
  if (!verbonden) { log('nog niet verbonden, ik wacht'); return; }
  if (bezig) return;
  if (!negeerTijd && Date.now() < nietVoor) return;
  bezig = true;

  log(`${rij.length} bericht(en) te versturen: dag ${rij.join(', ')}`);

  try {
    for (let i = 0; i < rij.length; i++) {
      // Kan halverwege wegvallen, bijvoorbeeld door een kopie die bleef hangen.
      if (!verbonden) { log('verbinding weg tijdens het versturen; de rest volgt zodra die terug is'); break; }

      const dag = rij[i];
      const s = stand();
      if (s.verstuurd.includes(dag)) continue;

      const o = tekstVoorDag(dag, dagenNu, s.verstuurd.length === 0);
      if (!o) { log(`geen bericht voor dag ${dag}, overgeslagen`); continue; }

      // Het id leggen we vast vóór het versturen. Hangt de verzending, dan weten we niet
      // of het bericht toch is aangekomen. De nieuwe poging gebruikt daarom hetzelfde id,
      // zodat WhatsApp hem als hetzelfde bericht herkent.
      let berichtId = s.onderweg?.dag === dag ? s.onderweg.id : null;
      if (!berichtId) {
        berichtId = '3EB0' + randomBytes(9).toString('hex').toUpperCase();
        bewaarStand({ ...s, onderweg: { dag, id: berichtId } });
      }

      const verzonden = await verstuurMetLimiet(NUMMER, o.tekst, { messageId: berichtId });
      if (verzonden?.key?.id && verzonden.message) {
        verzondenBewaren(verzonden.key.id, verzonden.message, { dag, ontvanger: NUMMER });
      }

      const kop = `dag ${dag}` + (typeof o.bericht.dienstenTeGaan === 'number'
        ? `, nog ${o.bericht.dienstenTeGaan} diensten` : '');
      log(`verstuurd (${kop})`);
      mislukt = 0;
      nietVoor = 0;

      // Direct wegschrijven, per bericht. Valt de verbinding halverwege een
      // inhaalslag weg, dan gaat er niets dubbel als hij terugkomt.
      // Eigen logboek van wat er echt de deur uit is. WhatsApp kan op je telefoon
      // "Wachten op dit bericht" laten zien als het gekoppelde apparaat zijn eigen
      // kopie niet kan ontsleutelen; dan is dit de enige betrouwbare bron.
      const regel = {
        dag,
        wanneer: new Date().toISOString().slice(0, 19).replace('T', ' '),
        eersteRegel: o.tekst.split(/\r?\n/).filter(Boolean)[1] || '',
      };

      bewaarStand({
        ontvanger: NUMMER,
        verstuurd: [...s.verstuurd, dag],
        laatstVerstuurd: vandaagISO(),
        laatsteDag: dag,
        aantal: (s.aantal || 0) + 1,
        historie: [regel, ...(s.historie || [])].slice(0, 10),
      });

      await stuurKopieen(o.tekst, kop, dag);

      // Even wachten tussen inhaalberichten. Een reeks in één seconde ziet er
      // voor WhatsApp uit als een bot, en dat is precies wat we niet willen.
      if (i < rij.length - 1) {
        log(`wacht ${PAUZE} seconden voor het volgende`);
        await new Promise((r) => setTimeout(r, PAUZE * 1000));
      }
    }
  } catch (e) {
    const wacht = WACHT_NA_FOUT[Math.min(mislukt, WACHT_NA_FOUT.length - 1)];
    mislukt++;
    nietVoor = Date.now() + wacht * 60000 - 5000;
    log(`VERSTUREN MISLUKT (${mislukt}x): ${foutTekst(e)}; volgende poging over ${wacht} min`);
    log('de stand blijft staan op wat wel gelukt is; de rest volgt bij de volgende poging');
  } finally {
    bezig = false;
  }
}

// ---- starten -------------------------------------------------------------

console.log(`\nArie's aftelling - WhatsApp-bot`);
console.log(`  ontvanger   +${NUMMER}`);
if (MEELEZERS.length) console.log(`  meelezers   ${MEELEZERS.map((n) => '+' + n).join(', ')}`);
console.log(`  tijdstip    ${String(UUR).padStart(2, '0')}:${String(MINUUT).padStart(2, '0')} (${TZ})`);
console.log(`  vandaag     dag ${dagenTot(vandaagISO())}`);
console.log(`  stand       ${stand().laatstVerstuurd ? 'laatst verstuurd op ' + stand().laatstVerstuurd : 'nog niets verstuurd'}`);
if (DROOG) console.log(`  MODUS       droogloop, er wordt niets verstuurd`);
console.log('');

// Een droogloop verbindt niet met WhatsApp: hij rekent alleen uit wat er zou gaan.
// Zo kun je de tekst controleren zonder je telefoon erbij te pakken.
if (DROOG) {
  await probeerTeVersturen(true);
  process.exit(0);
}

if (PANEL_AAN) startPaneel();

if (NUMMER_OK) {
  await verbind();
} else {
  log('geen geldig telefoonnummer, ik verbind niet met WhatsApp');
  log('zet ARIE_TELEFOON goed en herstart; de fout staat ook op het statuspaneel');
}

if (NUMMER_OK && !ALLEEN_KOPPELEN && !NU) {
  // elke minuut kijken of het tijd is. Goedkoop, en overleeft een herstart netjes.
  setInterval(() => { probeerTeVersturen().catch((e) => log('fout:', e.message)); }, 60000);

  // Elk kwartier nakijken of alles wat de deur uit is ook werkelijk is aangekomen.
  setInterval(() => { controleerAflevering().catch((e) => log('afleverkontrole mislukt:', e.message)); }, 900000);

  // Elke vijf minuten nakijken of er na de verzendtijd nog iets is blijven liggen.
  setInterval(() => { controleerWachtrij().catch((e) => log('wachtrijcontrole mislukt:', e.message)); }, 300000);

  log(`wachtend tot ${String(UUR).padStart(2, '0')}:${String(MINUUT).padStart(2, '0')}`);
}

process.on('SIGINT', () => { log('gestopt'); process.exit(0); });
process.on('SIGTERM', () => { log('gestopt'); process.exit(0); });
