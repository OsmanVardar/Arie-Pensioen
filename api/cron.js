import { CONFIG, BERICHTEN } from './_data.js';

// De reserve. Draait elke ochtend na de verzendtijd, los van Railway.
//
// Heeft de bot het bericht van vandaag verstuurd, dan gebeurt er niets. Zo niet, of is de
// bot onbereikbaar, dan krijg jij een melding met een knop die WhatsApp opent met de
// tekst er al in.
//
// Dit adres is openbaar en neemt daarom geen opdrachten aan: geen dag kiezen, geen
// droogloop, en in het antwoord geen teksten of nummers. Eerder kon iedereen hier met
// ?droog=1&dag=0 het laatste bericht en Aries nummer opvragen.

const NTFY = 'https://ntfy.sh';
const PAUZE = Number(process.env.CONTROLE_PAUZE_MS ?? 20000);
const GEDULD = Number(process.env.CONTROLE_GEDULD_MS ?? 240000);

const wacht = (ms) => new Promise((r) => setTimeout(r, ms));

async function vraagBot(botUrl) {
  try {
    const r = await fetch(`${botUrl}/stand`, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) return { fout: `bot antwoordt met ${r.status}` };
    const s = await r.json();
    if (typeof s.verstuurd !== 'boolean') return { fout: 'bot geeft een onbekend antwoord' };
    return s;
  } catch {
    return { fout: 'bot is niet bereikbaar' };
  }
}

export default async function handler(req, res) {
  // Bestaat CRON_SECRET in Vercel, dan stuurt Vercel hem zelf mee en komt niemand anders binnen.
  const geheim = process.env.CRON_SECRET;
  if (geheim && req.headers.authorization !== `Bearer ${geheim}`) {
    res.status(401).json({ fout: 'geen toegang' });
    return;
  }

  const tijdzone = CONFIG.tijdzone || 'Europe/Amsterdam';
  const topic = process.env.NTFY_TOPIC || CONFIG.ntfyTopic;
  const nummer = (process.env.ARIE_TELEFOON || CONFIG.telefoon || '').replace(/[^0-9]/g, '');

  const vandaag = new Intl.DateTimeFormat('en-CA', {
    timeZone: tijdzone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const dag = Math.round(
    (Date.parse(CONFIG.pensioendatum + 'T12:00:00Z') - Date.parse(vandaag + 'T12:00:00Z')) / 86400000
  );

  const bericht = dag <= CONFIG.startDag ? BERICHTEN.find((b) => b.dag === dag) : null;
  if (!bericht) { res.status(200).json({ dag, melding: false, reden: 'geen bericht vandaag' }); return; }

  // Voor de verzendtijd valt er niets te missen.
  const klok = new Intl.DateTimeFormat('nl-NL', {
    timeZone: tijdzone, hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const minuten = Number(klok.find((p) => p.type === 'hour').value) * 60
    + Number(klok.find((p) => p.type === 'minute').value);
  const [uur, minuut] = String(CONFIG.verstuurTijd || '08:00').split(':').map(Number);
  if (minuten < uur * 60 + minuut) { res.status(200).json({ dag, melding: false, reden: 'nog te vroeg' }); return; }

  // In de wintertijd kan deze controle om 08:00 precies beginnen, tegelijk met de bot.
  // Daarom een paar minuten geduld voordat we alarm slaan.
  const einde = Date.now() + GEDULD;
  let stand = await vraagBot(CONFIG.botUrl);
  while (stand.verstuurd !== true && Date.now() < einde) {
    await wacht(PAUZE);
    stand = await vraagBot(CONFIG.botUrl);
  }
  // Zichtbaar in de logs van Vercel; zo is na te kijken dat de controle echt draait.
  console.log(`controle dag ${dag}: ${stand.verstuurd === true ? 'bot heeft verstuurd' : stand.fout || 'niet verstuurd'}`);
  if (stand.verstuurd === true) { res.status(200).json({ dag, melding: false, reden: 'bot heeft verstuurd' }); return; }

  const reden = stand.fout || (stand.verbonden ? 'bot is verbonden, maar verstuurt niet' : 'bot heeft geen verbinding met WhatsApp');
  const gemist = (stand.wachtrij || []).filter((d) => d !== dag);
  const tekst = CONFIG.introTekst && dag === CONFIG.startDag ? CONFIG.introTekst : bericht.tekst;

  const melding = {
    topic,
    title: `${CONFIG.naam} heeft dag ${dag} nog niet gehad`,
    message: `Reden: ${reden}.${gemist.length ? ` Ook nog niet verstuurd: dag ${gemist.join(', ')}.` : ''}\n`
      + 'Tik op de knop en verstuur hem zelf. Geef dat daarna aan op het paneel, anders stuurt de bot hem later ook.'
      + `\n\n${tekst}`,
    priority: 5,
    tags: ['warning'],
    actions: [{ action: 'view', label: 'Openen in WhatsApp', url: `https://wa.me/${nummer}?text=${encodeURIComponent(tekst)}`, clear: true }],
  };

  try {
    const r = await fetch(NTFY, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(melding),
    });
    res.status(r.ok ? 200 : 502).json({ dag, melding: r.ok, reden });
  } catch {
    res.status(502).json({ dag, melding: false, reden: 'ntfy is niet bereikbaar' });
  }
}
