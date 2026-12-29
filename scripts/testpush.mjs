// Test de reservemelding zonder Vercel. Er gaat nooit iets de deur uit.
//
//   npm test

import { CONFIG } from '../api/_data.js';

process.env.CONTROLE_PAUZE_MS = '5';
process.env.CONTROLE_GEDULD_MS = '40';
const { default: handler } = await import('../api/cron.js');

const EchteDatum = Date;
function zetKlok(iso) {
  const verschil = EchteDatum.parse(iso) - EchteDatum.now();
  globalThis.Date = class extends EchteDatum {
    constructor(...a) { super(...(a.length ? a : [EchteDatum.now() + verschil])); }
    static now() { return EchteDatum.now() + verschil; }
  };
}

let fouten = 0;
async function geval(naam, { klok = '2026-12-30T07:20:00Z', bot, geheim, header, url = '/api/cron' }, controle) {
  zetKlok(klok);
  const meldingen = [];
  let keer = 0;
  globalThis.fetch = async (u, o) => {
    if (String(u).endsWith('/stand')) {
      const s = bot(keer++);
      if (s instanceof Error) throw s;
      return { ok: true, status: 200, json: async () => s };
    }
    meldingen.push(JSON.parse(o.body));
    return { ok: true, status: 200 };
  };
  if (geheim) process.env.CRON_SECRET = geheim; else delete process.env.CRON_SECRET;
  let uit;
  const res = { status(c) { this.c = c; return this; }, json(d) { uit = { code: this.c, ...d }; } };
  await handler({ headers: { authorization: header }, url }, res);

  const lek = JSON.stringify(uit).includes(CONFIG.telefoon) || /Beste/.test(JSON.stringify(uit));
  const goed = controle(uit, meldingen) && !lek;
  if (!goed) fouten++;
  console.log(`${goed ? 'ok  ' : 'FOUT'} ${naam}: ${JSON.stringify(uit)}${meldingen[0] ? ` -> "${meldingen[0].title}"` : ''}`);
}

const klaar = { dag: 122, verstuurd: true, wachtrij: [], verbonden: true };
const open = { dag: 122, verstuurd: false, wachtrij: [123, 122], verbonden: true };

await geval('bot heeft verstuurd', { bot: () => klaar }, (u, m) => !m.length && !u.melding);
await geval('bot is een tel later', { bot: (n) => (n < 2 ? open : klaar) }, (u, m) => !m.length);
await geval('bot verstuurt niet', { bot: () => open }, (u, m) => m.length === 1
  && m[0].message.includes('dag 123') && m[0].message.includes('Nog 122 dagen')
  && m[0].actions[0].url.startsWith(`https://wa.me/${CONFIG.telefoon}?text=Beste`));
await geval('bot onbereikbaar', { bot: () => new Error('weg') }, (u, m) => m.length === 1 && m[0].message.includes('niet bereikbaar'));
await geval('voor de verzendtijd', { klok: '2026-12-30T06:20:00Z', bot: () => open }, (u, m) => !m.length);
await geval('zomertijd, 09:20', { klok: '2027-04-20T07:20:00Z', bot: () => ({ ...open, dag: 11 }) }, (u, m) => m.length === 1 && u.dag === 11);
await geval('laatste dag', { klok: '2027-05-01T07:20:00Z', bot: () => open }, (u, m) => m.length === 1 && u.dag === 0);
await geval('na het pensioen', { klok: '2027-05-03T07:20:00Z', bot: () => open }, (u, m) => !m.length);
await geval('oude achterdeur', { bot: () => klaar, url: '/api/cron?droog=1&dag=0' }, (u, m) => !m.length && !u.payload && u.dag === 122);
await geval('sleutel gezet, zonder', { bot: () => open, geheim: 'x' }, (u, m) => u.code === 401 && !m.length);
await geval('sleutel gezet, met', { bot: () => klaar, geheim: 'x', header: 'Bearer x' }, (u) => u.code === 200);

console.log(fouten ? `\n${fouten} fout(en)` : '\nalles goed');
process.exit(fouten ? 1 : 0);
