// node --test : une session d'enregistrement ENTIÈRE avec un vrai Chromium — la personne
// demande, l'IA (simulée : seule la décision de Django l'est) agit dans la page, et le
// parcours obtenu est rejoué par une vraie session d'exécution, sans IA.
//
// « Internet » = un site de test sur 127.0.0.2, nommé site.test par le DNS simulé.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { after, afterEach, before, test } from 'node:test';
import { createGuard, isForbiddenAddress } from '../url-guard.js';

let runSession = null;
try { ({ runSession } = await import('../session.js')); } catch (err) {
  if (err.code !== 'ERR_MODULE_NOT_FOUND' || !/playwright/.test(err.message)) throw err;
}

const IP = '127.0.0.2';
const guard = createGuard({
  lookup: async () => [{ address: IP, family: 4 }],
  isForbidden: (ip) => (ip === IP ? false : isForbiddenAddress(ip)),
});
const LOGO = '<header><a href="/"><img src="/img/logo.svg" alt="Accueil" width="80" height="30"></a></header>';
const PAGES = {
  '/': `${LOGO}<nav><a href="/">Accueil</a> <a href="/tarifs">Tarifs</a></nav>
    <form action="/recherche"><input name="q" placeholder="Rechercher"><button>OK</button></form>
    <a href="/tarifs" target="_blank">Tarifs (onglet)</a>`,
  '/tarifs': `${LOGO}<table><tr><td>Atelier</td><td>12 €</td></tr><tr><td>Stage</td><td>40 €</td></tr></table>
    <input type="password" aria-label="Code">
    <button onclick="if(confirm('Supprimer ?'))document.title='fait'">Effacer</button>
    <div contenteditable="true" aria-label="Note" style="width:200px;height:40px"></div>
    <div style="height:3000px"></div>`,
  '/recherche': `${LOGO}<h1>Résultats</h1>`,
};
let server; let base; const visits = [];
before(async () => {
  server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    visits.push(req.url);
    res.writeHead(PAGES[pathname] ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(PAGES[pathname] ? `<!doctype html><title>t</title><body>${PAGES[pathname]}</body>` : '');
  });
  await new Promise((r) => server.listen(0, IP, r));
  base = `http://site.test:${server.address().port}`;
});
after(() => server.close());

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** Décisions successives de Django ; chacune peut être une fonction de la demande reçue. */
function decide(...decisions) {
  const asked = [];
  globalThis.fetch = async (_url, { body, signal }) => {
    const payload = JSON.parse(body);
    asked.push(payload);
    const next = decisions.shift();
    if (next === undefined) throw new Error('décision non prévue');
    if (next === 'attendre') {
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    }
    const out = typeof next === 'function' ? next(payload.page) : next;
    return new Response(JSON.stringify(out.status ? out.body : { reasoning: '', ...out }), { status: out.status || 200 });
  };
  return asked;
}
const find = (page, test) => {
  const el = page.elements.find(test);
  assert.ok(el, `élément absent de : ${JSON.stringify(page.elements)}`);
  return el.index;
};
const does = (tool, args) => ({ tool, args });
const finish = (result = 'fait') => does('finish', { result });

/** Client WebSocket simulé : garde tout ce que la session envoie et sait l'attendre. */
function client() {
  const ws = new EventEmitter();
  const all = [];
  let from = 0;
  return Object.assign(ws, {
    OPEN: 1, readyState: 1, all,
    send(raw) { const m = JSON.parse(raw); if (m.type !== 'frame') { all.push(m); ws.emit('sent'); } },
    close() { ws.readyState = 3; ws.emit('closed'); },
    say(m) { ws.emit('message', JSON.stringify(m)); },
    async until(match) {
      for (;;) {
        for (; from < all.length; from++) if (match(all[from])) return all[from++];
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`rien reçu ; messages : ${JSON.stringify(all)}`)), 25000);
          ws.once('sent', () => { clearTimeout(timer); resolve(); });
        });
      }
    },
    async ask(text) {
      ws.say({ type: 'ai_request', text });
      return ws.until((m) => m.type === 'ai_status' && m.state !== 'running');
    },
  });
}

/** Ouvre un enregistrement, joue `scenario`, rend le parcours final. */
async function record(path, scenario) {
  const ws = client();
  const session = runSession(ws, {
    mode: 'record', record_id: 7, start_url: base + path, steps: [], max_ai_iterations: 12,
  }, { guard });
  const opened = await ws.until((m) => m.type === 'ready' || m.type === 'error');
  assert.equal(opened.type, 'ready', opened.message);
  while (!ws.listenerCount('message')) await new Promise((r) => setTimeout(r, 20));
  try {
    await scenario(ws);
  } finally {
    ws.say({ type: 'stop' });
    await session;
  }
  return ws.all.find((m) => m.type === 'final').steps;
}

async function replay(path, steps) {
  const ws = client();
  await runSession(ws, { mode: 'run', run_id: `test-${process.pid}`, start_url: base + path, steps, variables: {} }, { guard });
  return ws.all;
}
const actions = (steps) => steps.map((s) => s.action);
const options = { skip: !runSession, timeout: 60000 };

test('« récupère le lien du logo » puis « va aux tarifs » : étapes rejouées sans IA', options, async () => {
  const asked = decide(
    (p) => does('extract', { index: find(p, (e) => e.role === 'image'), attribute: 'src', name: 'lien_logo' }),
    finish('logo relevé'),
    (p) => does('click', { index: find(p, (e) => e.label === 'Tarifs') }),
    (p) => does('extract', { index: find(p, (e) => e.label === '40 €'), attribute: 'text', name: 'lien_logo' }),
    finish(),
  );
  const steps = await record('/', async (ws) => {
    const first = await ws.ask('récupère le lien du logo');
    assert.deepEqual([first.state, first.note], ['done', 'logo relevé']);
    assert.ok(ws.all.some((m) => m.type === 'result' && m.value === `${base}/img/logo.svg`));
    await ws.ask('va aux tarifs et prends le prix du stage');
  });
  assert.deepEqual(actions(steps), ['goto', 'extract', 'click', 'goto', 'extract']);
  // Même nom sur un autre élément : la première donnée n'est pas écrasée.
  assert.deepEqual([steps[1].save_as, steps[4].save_as], ['lien_logo', 'lien_logo_2']);
  assert.ok(!JSON.stringify(steps).includes('robotlab-idx'), 'numéros de travail absents du parcours');
  assert.equal(asked[0].record_id, 7);
  assert.equal(asked[0].run_id, undefined);
  assert.deepEqual(asked[2].earlier, [{ text: 'récupère le lien du logo', note: 'logo relevé' }]);

  decide();   // toute demande à l'IA pendant le rejeu serait une erreur
  const out = await replay('/', steps);
  assert.equal(out.at(-1).type, 'finished', JSON.stringify(out.at(-1)));
  assert.deepEqual(out.filter((m) => m.type === 'result').map((m) => [m.name, m.value]),
    [['lien_logo', `${base}/img/logo.svg`], ['lien_logo_2', '40 €']]);
});

test('recherche : saisie et Entrée enregistrées une fois, sans le clic simulé du bouton', options, async () => {
  decide(
    (p) => does('fill', { index: find(p, (e) => e.label === 'Rechercher'), value: 'poterie' }),
    (p) => does('press', { index: find(p, (e) => e.value === 'poterie'), key: 'Enter' }),
    finish(),
  );
  const steps = await record('/', (ws) => ws.ask('cherche poterie'));
  assert.deepEqual(actions(steps), ['goto', 'fill', 'press', 'goto']);
  assert.equal(steps[1].value, 'poterie');
  assert.ok(visits.includes('/recherche?q=poterie'));
});

test('geste que la capture ne voit pas, mot de passe, défilement, page interne', options, async () => {
  const asked = decide(
    (p) => does('fill', { index: find(p, (e) => e.label === 'Note'), value: 'bonjour' }),
    (p) => does('fill', { index: find(p, (e) => e.type === 'password'), value: 'secret' }),
    does('scroll', { to: 'bas' }),
    does('navigate', { url: 'http://127.0.0.1/' }),
    does('navigate', { url: '/' }),
    finish(),
  );
  const steps = await record('/tarifs', (ws) => ws.ask('écris une note, descends, puis rentre'));
  assert.deepEqual(actions(steps), ['goto', 'fill', 'scroll', 'goto']);
  assert.equal(steps[1].value, 'bonjour');
  assert.ok(steps[2].y > 500);
  assert.equal(steps[3].url, `${base}/`);
  const outcomes = asked.at(-1).history.map((h) => h.outcome);
  assert.match(outcomes[1], /mot de passe/);
  assert.match(outcomes[3], /^échec/);
});

test('boîte de dialogue ouverte par l\'IA : c\'est la personne qui répond', options, async () => {
  decide((p) => does('click', { index: find(p, (e) => e.label === 'Effacer') }), finish());
  const steps = await record('/tarifs', async (ws) => {
    ws.say({ type: 'ai_request', text: 'efface' });
    const box = await ws.until((m) => m.type === 'dialog');
    assert.equal(box.message, 'Supprimer ?');
    ws.say({ type: 'dialog_answer', accept: false });
    assert.equal((await ws.until((m) => m.type === 'ai_status' && m.state !== 'running')).state, 'done');
  });
  assert.deepEqual(actions(steps).sort(), ['click', 'dialog', 'goto']);
  assert.equal(steps.find((s) => s.action === 'dialog').accept, false);
});

test('interrompre, erreur de l\'IA relayée, réponse inutilisable retentée', options, async () => {
  const budget = { code: 'ai_budget', detail: 'Crédit épuisé.', manage_url: '/oauth-hub/keys', manage_label: 'Voir' };
  const asked = decide(
    'attendre',
    { status: 409, body: budget },
    { status: 502, body: { code: 'ai_bad_response', detail: 'élément 99 hors de la liste' } },
    finish('bon cette fois'),
  );
  const steps = await record('/', async (ws) => {
    ws.say({ type: 'ai_request', text: 'attends' });
    await ws.until((m) => m.type === 'ai_status' && m.state === 'running');
    ws.say({ type: 'mouse', action: 'down', x: 20, y: 60 });   // ignoré : l'IA agit
    ws.say({ type: 'mouse', action: 'up', x: 20, y: 60 });
    while (!asked.length) await new Promise((r) => setTimeout(r, 50));
    ws.say({ type: 'ai_cancel' });
    assert.equal((await ws.until((m) => m.type === 'ai_status')).state, 'cancelled');
    const refused = await ws.ask('encore');
    assert.deepEqual([refused.state, refused.ai_error], ['failed', budget]);
    assert.equal((await ws.ask('encore')).note, 'bon cette fois');
  });
  assert.deepEqual(actions(steps), ['goto']);
});
