// node --test : runSession appelée pour de vrai, jusqu'au contrôle de l'URL de départ (aucun
// navigateur ni réseau). Une erreur de portée dans runSession a rendu tout lancement et tout
// enregistrement impossibles, sans qu'aucun test ne l'appelle (constaté le 2026-12-29).
import assert from 'node:assert/strict';
import { test } from 'node:test';

let runSession = null;
try { ({ runSession } = await import('../session.js')); } catch (err) {
  // Hors de l'image de l'engine, Playwright peut manquer ; toute autre erreur est un vrai échec.
  if (err.code !== 'ERR_MODULE_NOT_FOUND' || !/playwright/.test(err.message)) throw err;
}

for (const mode of ['run', 'record']) {
  test(`session « ${mode} » : une adresse interne est refusée, et le motif est dit`, { skip: !runSession }, async () => {
    const messages = [];
    let closed = null;
    const ws = { OPEN: 1, readyState: 1, send: (m) => messages.push(JSON.parse(m)), close: (code) => { closed = code; }, on() {}, once() {} };
    await runSession(ws, { mode, start_url: 'http://127.0.0.1/', steps: [] });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].type, 'error');
    assert.match(messages[0].message, /^URL de départ refusée/);
    assert.equal(closed, 1000);
  });
}
