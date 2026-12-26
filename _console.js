// One-off console runner (any server: SRV=<panelId>) via pterosocket (captures output). Read-only unless commands sent.
require('dotenv').config();
const fs = require('fs');
const { pterosocket } = require('pterosocket');
const HOST = require('./config/config.json').pterodactyl.pterodactylHostName.replace(/\/$/, '');
const KEY = process.env.PTERODACTYL_APIKEY;
const ID = process.env.SRV || 'd1c9051f';

// commands: from --file <path> (one per line, skip # and blank) or remaining argv
let cmds = [];
const fi = process.argv.indexOf('--file');
if (fi !== -1) {
  cmds = fs.readFileSync(process.argv[fi + 1], 'utf8').split('\n')
           .map(l => l.trim()).filter(l => l && !l.startsWith('#'));
} else {
  cmds = process.argv.slice(2);
}
if (!cmds.length) { console.log('no commands'); process.exit(1); }

const strip = s => s.replace(/[][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g, '');
let socket;
let lastOut = Date.now();
let state = 'connecting';   // connecting -> sending -> done
let failed = 0;

// A bad line drops some connections for good, so open a new one every 4 s until the panel accepts the login.
// The commands go over that same open socket, not over one HTTP call each.
function connect() {
  const s = new pterosocket(HOST, KEY, ID, false);
  const old = socket;
  socket = s;
  if (old) try { old.close(); } catch {}
  s.once('auth_success', async () => {
    if (s !== socket || state !== 'connecting') return;
    state = 'sending';
    for (const c of cmds) {
      try { s.writeCommand(c.replace(/^\//, '')); }   // console wants no leading slash
      catch (e) { failed++; console.log('NOT SENT:', c.slice(0, 120), '|', e.message); }
      await new Promise(r => setTimeout(r, 450));
    }
    lastOut = Date.now();
    state = 'done';
  });
  s.on('console_output', (out) => {
    if (s !== socket) return;
    lastOut = Date.now();
    out = strip(out).trimEnd();
    // surface only interesting lines
    if (process.env.ALLOUT || /Gave |No player|Unknown|error|Cannot|too long|that name|data of type|players online|There are/i.test(out)) {
      const m = out.replace(/^\[\d\d:\d\d:\d\d\] \[[^\]]+\]: /, '');
      console.log('OUT:', m.slice(0, 200));
    }
  });
  s.on('error', e => { if (s === socket && state !== 'connecting') console.log('SOCKERR', e.message); });
  s.connect().catch(() => {});   // the retry below handles it
}
connect();
const again = setInterval(() => { if (state === 'connecting') connect(); else clearInterval(again); }, 4000);

// exit once output settles (>3.5s since last line) and we've sent everything; exit 3 = not all commands went out
const t = setInterval(() => {
  if (state === 'done' && Date.now() - lastOut > 3500) { clearInterval(t); try { socket.close(); } catch {} process.exit(failed ? 3 : 0); }
}, 800);
setTimeout(() => {
  if (state !== 'done') console.log(state === 'connecting' ? 'NOT SENT: no panel connection in 90 s' : 'NOT ALL SENT after 90 s: read the server log');
  try { socket.close(); } catch {}
  process.exit(state === 'done' && !failed ? 0 : 3);
}, 90000);
