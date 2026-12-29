# De WhatsApp-bot

Verstuurt het berichtje van vandaag automatisch naar Arie, vanaf jouw eigen
WhatsApp-nummer. Jij hoeft er dan niets meer voor te doen.

## Lees dit eerst

Dit gebruikt **Baileys**, een onofficiële koppeling met WhatsApp. Het werkt zoals
WhatsApp Web: je koppelt één keer met een QR-code en daarna blijft de sessie leven.

WhatsApp staat dit niet officieel toe. De kans dat je nummer geblokkeerd wordt is klein
bij één berichtje per dag naar één vaste contactpersoon, maar hij is niet nul. Je hebt
die afweging gemaakt; ik noem hem hier nog één keer zodat het opgeschreven staat.

Wat de kans verder verkleint: één bericht per dag, altijd naar dezelfde persoon met wie
je toch al appt, en niets wat op massaverzending lijkt. Dat is precies wat deze bot doet.

## Waar draait dit

Op iets wat aan blijft staan. **Railway** is de bedoelde plek; de `Dockerfile` en
`railway.json` in de hoofdmap zijn daarvoor. Het kan ook op Fly.io, een VPS of een
Raspberry Pi thuis.

**Niet op Vercel.** Daar draaien functies die na hoogstens een minuut weer stoppen, en
deze bot moet een WhatsApp-sessie in leven houden. Meer betalen lost dat niet op, want
Vercel verkoopt geen blijvend proces. Daarom staat `bot/` ook in `.vercelignore`.

## Op Railway zetten

Zorg eerst dat het telefoonnummer erin staat, want de bot leest `api/_data.js`:

```bash
npm run build && git add -A && git commit -m "telefoonnummer" && git push
```

Dan op [railway.com](https://railway.com):

**1.** New Project → **Deploy from GitHub repo** → kies `OsmanVardar/Arie-Pensioen`.
Railway ziet de `Dockerfile` vanzelf; je hoeft niets te kiezen.

**2. Voeg een Volume toe.** Dit is de stap die je niet mag overslaan. In de service:
**Settings → Volumes → Add Volume**, mount path:

```
/data
```

Zonder dit staat de WhatsApp-sessie in het geheugen van de container, en die is weg bij
elke nieuwe deploy. Dan moet je elke keer opnieuw koppelen.

**3. Zet de omgevingsvariabelen.** Onder **Variables**:

| naam | waarde |
|---|---|
| `PANEL_TOKEN` | optioneel; zonder deze maakt de bot zelf een sleutel |
| `STUURUUR` | optioneel, standaard `8` |
| `STUURMINUUT` | optioneel, standaard `0` |

`DATA_DIR` staat al op `/data` in de Dockerfile, en `PORT` zet Railway zelf.

**4. Maak een adres aan.** **Settings → Networking → Generate Domain**. Je krijgt iets als
`arie-pensioen-production.up.railway.app`.

**5. Koppelen.** Open in je browser:

```
https://JOUW-ADRES.up.railway.app/?k=HET_PANEL_TOKEN
```

Het volledige adres met sleutel staat bij elke start in de logs, op de regel
`paneel openen:`.

Daar staat een QR-code. Scan die met **WhatsApp → Instellingen → Gekoppelde apparaten →
Apparaat koppelen**. De pagina slaat daarna om naar "verbonden" en de sessie staat op het
volume.

Dat is alles. Vanaf dan verstuurt hij elke ochtend om 08:00 vanzelf.

## Inhalen, en nooit dubbel

De bot werkt niet met "vandaag al iets verstuurd, ja of nee". Hij houdt in `stand.json`
bij **welke dagen** er de deur uit zijn, en verstuurt bij elke controle alles wat had
moeten gaan en nog niet weg is.

Daarmee zijn drie dingen in één regel geregeld:

- **Te laat begonnen.** Start je op dag 245, dan gaan 250 tot en met 245 er alsnog uit.
- **Bot lag eruit.** Drie dagen storing betekent drie berichten die alsnog volgen.
- **Gewone dag.** Dan is de wachtrij precies één bericht lang.

Berichten die te laat komen krijgen een regeltje erboven: _Gisteren:_, _Eergisteren:_ of
de datum. Anders krijgt hij twee appjes achter elkaar die allebei over "vandaag" gaan.

Tussen ingehaalde berichten zit standaard **45 seconden**. Een reeks in één seconde ziet
er voor WhatsApp uit als een bot, en dat is precies wat je niet wil. Aanpassen via
`inhaalPauze` in `config.json` of `INHAAL_PAUZE` als omgevingsvariabele.

De stand wordt **per bericht** weggeschreven. Valt de verbinding halverwege een
inhaalslag weg, dan gaat er niets dubbel als hij terugkomt.

### Van testnummer naar Arie

In `stand.json` staat naar wie er verstuurd is. Verandert dat nummer, dan begint de reeks
voor de nieuwe ontvanger **weer bij het begin**. Je kunt dus eerst rustig naar je eigen
nummer testen, en zodra je Arie's nummer invult krijgt hij netjes dag 250, 249 en zo
verder — ook al heb je die zelf al gezien.

In de logs zie je dat terug:

```
ontvanger is gewijzigd van 316... naar 316...
de reeks begint voor dit nummer opnieuw; 2 eerdere berichten worden niet meegerekend
```

Onder het allereerste bericht dat naar een nieuwe ontvanger gaat komt eenmalig de link
naar de website. Niet bij elk bericht, want dan zet WhatsApp er elke dag een linkvoorbeeld
onder.

## Het statuspaneel

Datzelfde adres is ook je controlepaneel. Je ziet er:

- of de bot verbonden is
- welke dag en hoeveel diensten het vandaag is
- wanneer er voor het laatst iets verstuurd is, en hoeveel in totaal
- de volledige tekst die vandaag de deur uit gaat

Zonder `?k=` krijg je een 404, dus deel dat adres niet. Er zijn twee uitzonderingen:
`/gezond`, waarmee Railway kijkt of de service nog leeft, en `/stand`, waarmee Vercel
kijkt of het bericht van vandaag weg is. Daar staan alleen dagnummers in.

Raakt de koppeling ooit kwijt, dan verschijnt daar vanzelf weer een QR-code. Je hoeft dan
niet bij de server te kunnen: gewoon de pagina openen en opnieuw scannen.

## Installeren

Zet de repo op de machine, en dan:

```bash
cd bot && npm install
```

Controleer eerst of de tekst klopt, zonder verbinding en zonder iets te versturen:

```bash
npm run droog
```

Je ziet dan precies wat er vandaag verstuurd zou worden. Klopt het nummer nog niet, dan
zegt hij dat en stopt hij.

## Koppelen met WhatsApp

```bash
npm run koppel
```

Er verschijnt een QR-code in je terminal. Op je telefoon:

**WhatsApp → Instellingen → Gekoppelde apparaten → Apparaat koppelen**

Scan de code. De sessie komt in `bot/auth/` te staan en blijft geldig; dit hoef je maar
één keer te doen. Die map staat in `.gitignore` en hoort daar ook te blijven — wie hem
heeft kan namens jou appen.

## Draaien

```bash
npm start
```

Hij kijkt elke minuut of het al 08:00 Nederlandse tijd is en verstuurt dan het berichtje
van die dag. Daarna schrijft hij de datum weg in `stand.json`, zodat er nooit twee keer
op één dag iets uitgaat, ook niet na een herstart.

Een ander tijdstip:

```bash
STUURUUR=7 STUURMINUUT=30 npm start
```

De tijdzone van de machine maakt niet uit: er wordt altijd in Nederlandse tijd gerekend.

Meteen versturen, om te testen dat het echt aankomt:

```bash
npm run nu
```

## Automatisch opstarten met systemd

Op een Pi of VPS. Maak `/etc/systemd/system/arie.service`:

```ini
[Unit]
Description=Arie aftelling WhatsApp-bot
After=network-online.target

[Service]
Type=simple
User=pi
WorkingDirectory=/home/pi/Arie-Pensioen/bot
ExecStart=/usr/bin/node bot.mjs
Restart=always
RestartSec=30

[Install]
WantedBy=multi-user.target
```

Pas `User` en `WorkingDirectory` aan, en dan:

```bash
sudo systemctl enable --now arie
```

Meekijken:

```bash
journalctl -u arie -f
```

## De reserve op Vercel

Elke ochtend na de verzendtijd vraagt Vercel aan de bot of het bericht weg is. Zo ja, dan
hoor je niets. Zo niet, of is de bot onbereikbaar, dan krijg je een ntfy-melding met een
knop die WhatsApp opent met de tekst er al in.

Heb je hem zelf verstuurd, geef dat dan aan op het paneel bij **zelf al verstuurd?**.
Anders stuurt de bot hem later nog een keer.

## "Wachten op dit bericht" op je eigen telefoon

Dit is **geen storing** en je hoeft er niets aan te doen. Vastgesteld op 26 augustus 2026.

In je eigen WhatsApp blijven de verstuurde berichten staan als een grijs blok met
*"Wachten op dit bericht. Dit kan even duren."* De tekst zie je niet, wel een vinkje.

De bot is een gekoppeld apparaat van jouw account. Jouw telefoon krijgt van elk bericht
dat dat apparaat verstuurt een eigen versleutelde kopie, en die kan hij niet openmaken.
Daarom een placeholder in plaats van tekst. In de logs staat dezelfde storing de andere
kant op: `Bad MAC` en `Failed to decrypt message with any known session`, na tientallen
herverbindingen per dag met code 428. Dat is inherent aan een onofficiële koppeling en er
is van buitenaf niets aan te doen. Baileys 6.7.24 is al de nieuwste stabiele versie.

**Het versturen zelf gaat goed.** Bewezen op twee manieren: Arie heeft dag 250 en 249
gelezen en erop geantwoord, en een kopie naar een ander nummer kwam leesbaar aan.

Om diezelfde reden heeft een meelezer op het nummer waaraan de bot gekoppeld is geen zin:
dat loopt tegen precies dezelfde fout aan. Zet er een ánder nummer in.

Wil je zien wat er verstuurd is, gebruik dan een van deze drie, die allemaal niet van
WhatsApp-synchronisatie afhangen:

- de tabel **werkelijk verstuurd** op het statuspaneel
- de **ntfy-melding**, met de volledige tekst
- de pagina voor Arie zelf op `/arie`

## Waarom berichten onleesbaar bleven, en wat daar nu tegen staat

Vastgesteld op 27 augustus 2026. Dit was de eigenlijke oorzaak.

Kan de telefoon van de ontvanger een bericht niet ontsleutelen, dan vraagt WhatsApp het
automatisch nog een keer op bij de verzender. Baileys handelt dat af door het
oorspronkelijke bericht op te zoeken via de optie `getMessage`. De standaardwaarde daarvan
is letterlijk:

```js
getMessage: async () => undefined,
```

Die optie hadden wij niet meegegeven. Dus: Arie's telefoon vroeg het bericht opnieuw op,
Baileys vond niets, stuurde niets terug, en de placeholder bleef voor altijd staan. Geen
versleutelingsdrift, geen Railway-probleem: de bot antwoordde simpelweg nooit op "stuur dat
nog eens".

De bot bewaart nu de laatste honderd verstuurde berichten in `verzonden-berichten.json` op
het volume, en geeft `getMessage` mee die daaruit leest. Op het statuspaneel zie je bij
**heropgevraagd door WhatsApp** hoe vaak dat gebeurd is. Staat daar een getal boven nul,
dan doet dit precies zijn werk.

## Eerst de vinkjes lezen

Dit is de snelste manier om te bepalen wát er mis is, en het scheelt een hoop gokken.

| wat je ziet | wat het betekent |
|---|---|
| **één vinkje** | WhatsApp heeft het bericht aangenomen, maar zijn telefoon heeft het niet opgehaald en ontsleuteld |
| **twee vinkjes** | afgeleverd op zijn toestel |
| **twee vinkjes plus een grijs blok** | afgeleverd, maar zijn toestel kan het niet ontsleutelen |

Het paneel houdt dit nu zelf bij. WhatsApp meldt die bevestigingen terug als
`messages.update`, en die schrijven we bij het verstuurde bericht. Op het paneel staat
daarom per dag `✓✓ afgeleverd` of `✓ één vinkje`, en bovenaan **afgeleverd op zijn
telefoon: x van y**. Je kunt dus nakijken of er iets is aangekomen zonder het te vragen.

**Blijft een bericht een uur op één vinkje staan, dan krijg je een ntfy-melding.** Zet dat
af of anders met `ALARM_NA_MINUTEN` (0 is uit). Dit was het gat waardoor het drie dagen
onopgemerkt kon misgaan: de bot meldde "verstuurd" en daar bleef het bij.

Op `/controle?k=<token>` staat de volledige diagnose: of het nummer nog bij WhatsApp
bestaat, onder welke sessie het bij ons staat, welke apparaten om herhalingen vragen en
wat er van elk bericht is teruggemeld.

### Één vinkje én herhalingsverzoeken tegelijk

Die combinatie is geen tegenspraak maar juist een aanwijzing. Herhalingsverzoeken komen
van het toestel van de ontvanger, dus dan is hij online en ontvangt hij het bericht wel.
Een afleverbevestiging stuurt WhatsApp pas ná geslaagde ontsleuteling. Zijn toestel
ontvangt dus wél, kan níet ontsleutelen, vraagt het opnieuw op, en dat vinkje komt nooit.

Baileys probeert daar zelf al iets tegen: bij elk herhalingsverzoek forceert het een
nieuwe sessie (`assertSessions([participant], true)`). Blijft het dan nog mislukken, dan
zit het foute sleutelmateriaal aan zijn kant. Na `maxMsgRetryCount` (standaard 5) geeft
WhatsApp het per bericht op.

Kijk daarom op `/controle` bij **herhalingsverzoeken per apparaat**: staat daar zijn
nummer, dan is dit het geval. Staat er alleen een meelezer, dan zegt de teller niets
over Arie.

## Als de berichten bij Arie onleesbaar blijven

Symptoom: bij hem staat *"Wachten op dit bericht"* of *"Dit bericht is verwijderd"*, terwijl
de logs zeggen dat het verstuurd is en de kopie naar de meelezer wel leesbaar aankomt.

Dan is de Signal-sessie tussen dit apparaat en zijn telefoon uit de pas gelopen. Dat
herstelt zichzelf niet. Op het paneel staat per bericht de knop **verse sessie**: die gooit
de sessiebestanden van dat nummer weg en verstuurt vijf seconden later opnieuw. De
volgende verzending doet dan een verse sleuteluitwisseling.

`creds.json` blijft staan, dus je hoeft niet opnieuw te koppelen. Alleen bestanden die met
`session-` beginnen en dat nummer bevatten gaan eruit; sessies met andere ontvangers
blijven intact.

**Let op: die knop kan niets vinden.** Sinds WhatsApp met verborgen identiteiten (lid)
werkt, staat een sessie niet altijd meer onder het telefoonnummer. Dan heet het bestand
`session-<lid>.<n>.json` en vindt zoeken op het nummer niets, terwijl er wel sessies
staan. In de logs zie je dan hoeveel sessiebestanden er wél zijn. Gebruik in dat geval
**alle sessies opnieuw opbouwen** op het paneel: dat gooit de sleutels van álle gesprekken
weg. De koppeling met je telefoon blijft geldig, alleen de sleutels per gesprek worden
opnieuw opgebouwd. Op `/controle` staat onder **sessiebestanden** welke er zijn en welke
onder een verborgen identiteit staan.

Hoe je vaststelt dat het hier om gaat: kijk of de kopie naar de meelezer wel leesbaar is.
Zelfde bot, zelfde seconde, andere ontvanger. Komt die wel goed aan, dan zit het probleem
in die ene sessie en niet in de bot, het netwerk of Railway.

## Als er niets meer verstuurd wordt

"Verbonden" op het paneel zegt niets over versturen. Kijk naar **laatst verstuurd** en
**klaar om te versturen**. Van 24 tot en met 29 december 2026
stond de bot stil terwijl hij verbonden was: WhatsApp weigerde elke verzending met
`bad-request`, naar elk nummer. De bot draaide op Baileys 6.7.24; versie 7 werkt met de
verborgen identiteiten (lid) die WhatsApp nu gebruikt.

Sindsdien:

- **Baileys 7.** Bij de eerste start bewaart de bot de oude koppeling in `auth-v6-kopie`.
- **Rustiger opnieuw proberen.** Na een fout wacht hij 1, 5, 15 en daarna steeds 60 minuten.
- **Tijdslimiet.** Een verzending mag 90 seconden duren (`VERZEND_LIMIET`). Daarna zet de
  bot een nieuwe verbinding op en probeert hij het opnieuw, met hetzelfde bericht-id.
- **Melding.** Staat er 30 minuten na de verzendtijd nog iets klaar, dan krijg je een
  ntfy-melding (`WACHTRIJ_ALARM_MINUTEN`), hooguit één per dag.

Een herstart verstuurt alles wat klaarstaat, met 45 seconden ertussen.

## Als het misgaat

**Verbinding valt weg.** Dat gebeurt; hij probeert vanzelf elke tien seconden opnieuw.
Zolang de dag nog niet is weggeschreven in `stand.json` verstuurt hij alsnog zodra hij
terug is.

**"WhatsApp heeft de koppeling verbroken."** Je hebt het apparaat op je telefoon
losgekoppeld, of WhatsApp heeft de sessie ongeldig gemaakt. Verwijder `bot/auth/` en
draai `npm run koppel` opnieuw.

**Versturen mislukt.** Dan blijft `stand.json` onaangeroerd en probeert hij het de
volgende minuut weer. Er gaat dus niets verloren.

**Bericht niet aangekomen en je wilt hem alsnog.** Verwijder de regel `laatstVerstuurd`
uit `stand.json`, of draai `npm run nu`.

## Berichten aanpassen

De bot leest `../api/_data.js` — precies hetzelfde bestand dat de site en de
Vercel-functie gebruiken. Eén bron dus. Pas je iets aan in `content/`, draai dan in de
hoofdmap `npm run build`, haal de wijziging op de Pi binnen met `git pull`, en herstart
de bot.
