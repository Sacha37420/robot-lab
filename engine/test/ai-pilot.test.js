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
