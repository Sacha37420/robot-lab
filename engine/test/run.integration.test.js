// node --test : une exécution ENTIÈRE avec un vrai Chromium, et les fichiers qu'elle rapporte.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { IP, client, guard, runSession } from './session-utils.js';

const DIR = process.env.ROBOT_DOWNLOAD_ROOT || '/downloads';
const PAGE = `<!doctype html><title>t</title><a id="a" href="/f/releve.csv">A</a> <a id="b" href="/g/releve.csv">B</a>
  <a id="lent" href="/lent.bin">C</a> <a id="export" href="/export">D</a>`;
let server; let base; let release;
before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/') { res.setHeader('content-type', 'text/html'); res.end(PAGE); return; }
    // Export préparé à la demande : rien avant 16 s, plus que le délai d'une étape.
    if (req.url === '/export' && !req.late) { req.late = true; setTimeout(() => server.emit('request', req, res), 16000); return; }
    res.setHeader('content-type', 'application/octet-stream');
    res.setHeader('content-disposition', 'attachment');
    if (req.url === '/lent.bin') { res.write('d'.repeat(5000)); release = () => res.end('fin'); return; }
    res.end(`contenu de ${req.url}`);
  });
  await new Promise((r) => server.listen(0, IP, r));
  base = `http://site.test:${server.address().port}`;
});
after(() => server.close());

const options = { skip: !runSession, timeout: 40000 };
let n = 0;
function start(steps, variables = {}) {
  const ws = client();
  const run = `run-${process.pid}-${++n}`;
  const session = runSession(ws, { mode: 'run', run_id: run, start_url: `${base}/`, steps, variables }, { guard });
  return { ws, session, read: (name) => fs.readFile(path.join(DIR, run, name), 'utf8') };
}
const announced = (ws) => ws.all.filter((m) => m.type === 'download').map((m) => [m.name, m.origin]);

test('deux liens au même nom, une adresse de fichier : tout est gardé, annoncé avant la fin', options, async () => {
  const { ws, session, read } = start([
    { action: 'click', selector: '#a' }, { action: 'click', selector: '#b' },
    { action: 'goto', url: `${base}/h/notice.pdf` }, { action: 'scroll', y: 0 },
  ]);
  await session;
  assert.equal(ws.all.at(-1).type, 'finished', JSON.stringify(ws.all));
  assert.deepEqual(announced(ws).sort(), [['notice.pdf', 'site'], ['releve (1).csv', 'site'], ['releve.csv', 'site']]);
  assert.deepEqual((await Promise.all([read('releve.csv'), read('releve (1).csv')])).sort(),
    ['contenu de /f/releve.csv', 'contenu de /g/releve.csv']);
  assert.equal(await read('notice.pdf'), 'contenu de /h/notice.pdf');
});

test('arrêt pendant un téléchargement : il se termine, le robot ne fait plus rien', options, async () => {
  const { ws, session, read } = start([
    { action: 'click', selector: '#lent' }, { action: 'scroll', y: 0 }, { action: 'click', selector: '#absent' },
    { action: 'click', selector: '#a' },
  ]);
  await ws.until((m) => m.type === 'progress' && m.index === 3);
  ws.say({ type: 'stop' });
  setTimeout(() => release(), 500);
  await session;
  assert.deepEqual(announced(ws), [['lent.bin', 'site']]);
  assert.equal(await read('lent.bin'), `${'d'.repeat(5000)}fin`);
  assert.ok(!ws.all.some((m) => ['failed', 'finished', 'error'].includes(m.type)), JSON.stringify(ws.all));
});

test('export que le site met longtemps à préparer : gardé', options, async () => {
  const { ws, session, read } = start([{ action: 'click', selector: '#export' }]);
  await session;
  assert.equal(ws.all.at(-1).type, 'finished', JSON.stringify(ws.all));
  assert.match(ws.all.find((m) => m.type === 'note').note, /clic fait/);
  assert.equal(await read(announced(ws)[0][0]), 'contenu de /export');
});

test("échec en route : les lignes déjà récupérées sont quand même dans le tableau", options, async () => {
  const { ws, session, read } = start([
    { action: 'extract', selector: '#a', attribute: 'text', save_as: 'lien' },
    { action: 'add_row', filename: 'liens', columns: ['lien'] },
    { action: 'press', selector: '#b', key: 'ToucheInconnue' },
  ]);
  await session;
  assert.ok(ws.all.some((m) => m.type === 'failed'), JSON.stringify(ws.all));
  assert.deepEqual(announced(ws), [['liens.csv', 'table']]);
  assert.equal(await read('liens.csv'), '\ufefflien\r\nA\r\n');
});
