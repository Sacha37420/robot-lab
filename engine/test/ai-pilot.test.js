// node --test : relais des erreurs de l'IA du lab (chantier « modal-ia »). `fetch`
// simulé, aucun navigateur : seule la page de démonstration minimale est fournie.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { askWhenReady, runAiTask } from '../ai-pilot.js';

const vraiFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = vraiFetch; });

const page = {
  evaluate: async () => ({ title: 't', url: 'https://exemple.test/', text: '', elements: [] }),
  waitForTimeout: async () => {},
};
const etape = { objective: 'lire le prix' };

function repondre(status, body) {
  globalThis.fetch = async () => new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  });
}

test('ai_not_ready : corps as_dict relayé entier, sans rien y ajouter', async () => {
  const corps = { code: 'ai_not_ready',
                  detail: "L'IA de cette application est en cours de construction dans votre compte Modal : réessayez dans quelques minutes.",
                  manage_url: '/oauth-hub/ai?app=robot-lab', manage_label: 'Suivre la construction',
                  state: 'building' };
  repondre(409, corps);
  const r = await runAiTask(page, etape, { runId: 1, maxIterations: 3, report: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.note, /construction/);
  assert.deepEqual(r.aiError, corps);
});

test('ai_budget : lien vers « Mes clés » et son libellé relayés', async () => {
  const corps = { code: 'ai_budget', detail: "Crédit Modal du mois presque épuisé : l'IA reprend le mois prochain.",
                  manage_url: '/oauth-hub/keys', manage_label: 'Voir ma consommation Modal' };
  repondre(409, corps);
  const r = await runAiTask(page, etape, { runId: 1, maxIterations: 3, report: () => {} });
  assert.deepEqual(r.aiError, corps);
});

test('code hors forme : rien relayé ; clés inconnues ou non textuelles écartées', async () => {
  repondre(409, { code: 'pas<un>code', detail: 'x', manage_url: 'https://ailleurs.example/' });
  let r = await runAiTask(page, etape, { runId: 1, maxIterations: 3, report: () => {} });
  assert.equal(r.aiError, undefined);
  repondre(502, { code: 'ai_bad_response', detail: 'd', autre: 'x', state: 42, manage_url: 'y'.repeat(600) });
  r = await runAiTask(page, etape, { runId: 1, maxIterations: 3, report: () => {} });
  assert.deepEqual(r.aiError, { code: 'ai_bad_response', detail: 'd' });
});

test('ancienne réponse sans code (run terminé) : détail seul', async () => {
  repondre(409, { detail: 'Cette exécution est terminée.' });
  const r = await runAiTask(page, etape, { runId: 1, maxIterations: 3, report: () => {} });
  assert.match(r.note, /terminée/);
  assert.equal(r.aiError, undefined);
});

test('action reçue : la tâche aboutit', async () => {
  repondre(200, { tool: 'finish', args: { result: '12 €' }, reasoning: '' });
  const r = await runAiTask(page, etape, { runId: 1, maxIterations: 3, report: () => {} });
  assert.deepEqual(r, { ok: true, note: '12 €' });
});

// ── Modèle qui démarre : attendre, pas échouer ──
const rep = (status, body) => new Response(JSON.stringify(body), { status });
const demarre = () => rep(503, { code: 'ai_warming', detail: 'Le modèle démarre.' });
const fini = () => rep(200, { tool: 'finish', args: { result: 'ok' }, reasoning: '' });
const file = (...reponses) => { let n = 0; globalThis.fetch = async () => { const f = reponses[Math.min(n++, reponses.length - 1)]; return f(); }; return () => n; };
const rapide = { retryMs: 5, noticeMs: 1000, waitMs: 500 };

test('modèle qui démarre : annonce une fois, réessaie, puis répond', async () => {
  const appels = file(demarre, demarre, fini);
  const vus = []; const state = {};
  const a = await askWhenReady({}, { report: (p) => vus.push(p.type), state, ...rapide });
  assert.equal(a.tool, 'finish');
  assert.equal(appels(), 3);
  assert.deepEqual(vus, ['ai_wait', 'ai_ready']);
  assert.ok(state.answeredAt);
});

test('réponse immédiate : rien à annoncer ; lente : annoncée', async () => {
  const vus = [];
  file(fini);
  await askWhenReady({}, { report: (p) => vus.push(p.type), state: {}, ...rapide });
  assert.deepEqual(vus, []);
  file(() => new Promise((r) => setTimeout(() => r(fini()), 60)));
  await askWhenReady({}, { report: (p) => vus.push(p.type), state: {}, ...rapide, noticeMs: 10 });
  assert.deepEqual(vus, ['ai_wait', 'ai_ready']);
});

test('jamais prêt : l’erreur d’origine au bout du délai', async () => {
  file(demarre);
  await assert.rejects(askWhenReady({}, { report: () => {}, state: {}, ...rapide, waitMs: 40 }),
    (e) => e.aiError.code === 'ai_warming');
});

test('délai dépassé : attendu si le modèle dort, erreur s’il vient de répondre', async () => {
  const lent = () => rep(504, { code: 'ai_timeout', detail: 'x' });
  let appels = file(lent, fini);
  await askWhenReady({}, { report: () => {}, state: {}, ...rapide });
  assert.equal(appels(), 2);
  appels = file(lent, fini);
  await assert.rejects(askWhenReady({}, { report: () => {}, state: { answeredAt: Date.now() }, ...rapide }));
  assert.equal(appels(), 1);
});

test('arrêt pendant l’attente : plus aucun essai', async () => {
  const appels = file(demarre);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 30);
  const t = Date.now();
  await assert.rejects(askWhenReady({}, { report: () => {}, state: {}, signal: stop.signal, ...rapide, retryMs: 5000, waitMs: 60000 }));
  assert.ok(Date.now() - t < 1000);
  assert.equal(appels(), 1);
});
