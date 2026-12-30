// node --experimental-strip-types --test src/app/shared/ai-runtime/ai-runtime.spec.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AiRuntime, brokeWhileStarting, canStart, describe, usable } from './ai-runtime.ts';

const etat = (c: Partial<AiRuntime>): AiRuntime => ({ provider: 'modal', state: null, phase: null, since: null,
  error: null, error_code: null, refreshing: false, now: '2026-12-30T10:03:05Z', ...c });

test('envoi bloqué tant que le modèle n’est pas prêt', () => {
  for (const state of ['stopped', 'pending', 'starting', 'crashed']) assert.equal(usable(etat({ state })), false, state);
  for (const state of ['ready', 'running', 'unknown']) assert.equal(usable(etat({ state })), true, state);
  assert.equal(usable(null), false);
  assert.equal(usable(etat({ refreshing: true })), false);
  assert.equal(usable(etat({ error_code: 'unavailable' })), true);   // illisible : ne bloque pas
  assert.equal(usable(etat({ error_code: 'not_ready' })), false);
});

test('à démarrer : éteint ou planté seulement', () => {
  assert.deepEqual(['stopped', 'crashed', 'starting', 'ready'].map((state) => canStart(etat({ state }))), [true, true, false, false]);
});

test('phrases', () => {
  assert.equal(describe(etat({ error_code: 'not_ready' })), null);
  assert.equal(describe(null)!.tone, 'neutral');
  assert.match(describe(etat({ state: 'starting', phase: 'load', since: '2026-12-30T10:01:00Z' }))!.detail, /^Chargement du modèle, depuis 2 min 05 s/);
  assert.equal(describe(etat({ state: 'stopped' }))!.title, 'IA éteinte');
  assert.equal(describe(etat({ state: 'stopped' }), true)!.tone, 'wait');
  assert.match(describe(etat({ provider: 'mistral', state: 'ready' }))!.detail, /Mistral/);
  // Une demande sans réponse : jamais « prête » à l'écran.
  for (const c of [{ state: 'ready' }, { state: 'stopped' }, { provider: 'mistral', state: 'ready' }]) {
    assert.equal(describe(etat(c), false, true)!.tone, 'wait');
  }
  assert.match(describe(etat({ state: 'crashed', error: 'gpu_memory' }))!.detail, /^Mémoire du GPU/);
});

test('panne d’avant le démarrage ignorée, panne pendant signalée', () => {
  const plante = etat({ state: 'crashed', error: 'gpu_memory' });
  assert.equal(brokeWhileStarting(plante, 'gpu_memory', 5_000), false);
  assert.equal(brokeWhileStarting(plante, 'gpu_memory', 30_000), true);
  const relance = etat({ state: 'starting', error: 'gpu_memory' });
  assert.equal(brokeWhileStarting(relance, 'gpu_memory', 30_000), false);
  assert.equal(brokeWhileStarting(relance, null, 30_000), true);
});
