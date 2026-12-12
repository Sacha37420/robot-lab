// node --test : relais des erreurs de l'IA du lab (chantier « modal-ia »). `fetch`
// simulé, aucun navigateur : seule la page de démonstration minimale est fournie.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { runAiTask } from '../ai-pilot.js';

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

test('ai_not_ready : détail, code et lien relayés', async () => {
  repondre(409, { code: 'ai_not_ready', detail: "L'IA de cette application n'est pas activée pour ce compte.",
                  manage_url: '/oauth-hub/ai?app=robot-lab' });
  const r = await runAiTask(page, etape, { runId: 1, maxIterations: 3, report: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.note, /pas activée/);
  assert.equal(r.code, 'ai_not_ready');
  assert.equal(r.manageUrl, '/oauth-hub/ai?app=robot-lab');
});

test('un lien ou un code hors de la forme attendue n’est pas relayé', async () => {
  repondre(409, { code: 'pas<un>code', detail: 'x', manage_url: 'https://ailleurs.example/' });
  const r = await runAiTask(page, etape, { runId: 1, maxIterations: 3, report: () => {} });
  assert.equal(r.code, undefined);
  assert.equal(r.manageUrl, undefined);
});

test('ancienne réponse sans code (run terminé) : détail seul', async () => {
  repondre(409, { detail: 'Cette exécution est terminée.' });
  const r = await runAiTask(page, etape, { runId: 1, maxIterations: 3, report: () => {} });
  assert.match(r.note, /terminée/);
  assert.equal(r.code, undefined);
});

test('action reçue : la tâche aboutit', async () => {
  repondre(200, { tool: 'finish', args: { result: '12 €' }, reasoning: '' });
  const r = await runAiTask(page, etape, { runId: 1, maxIterations: 3, report: () => {} });
  assert.deepEqual(r, { ok: true, note: '12 €' });
});
