import express from 'express';
import http from 'node:http';
import { WebSocketServer } from 'ws';

export const BUSY_MESSAGE = 'Le moteur est occupé par un autre robot. Réessayez dans quelques minutes.';

/**
 * Serveur de l'engine, sans Playwright : `verifyTicket` et `runSession` sont
 * injectés (server.js donne les vrais, les tests des faux).
 *
 * Un seul run à la fois — même principe que runner/server.js (contrainte
 * 2 vCPU/16 Go du serveur, cf. CLAUDE.md).
 *
 * Le verrou `busy` n'est pris qu'APRÈS la validation du ticket (Lot 3) : avant,
 * n'importe quelle connexion anonyme avec un `?ticket=` quelconque le prenait le
 * temps de l'aller-retour vers Django et refusait les vraies sessions.
 */
export function createEngineServer({ verifyTicket, runSession }) {
  const app = express();
  const state = { busy: false };

  app.get('/healthz', (_req, res) => res.json({ ok: true, busy: state.busy }));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  /** Accepte la connexion le temps d'en donner le motif de refus, puis ferme. */
  function refuse(req, socket, head, reason) {
    if (!socket.readable || !socket.writable) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(JSON.stringify({ type: 'error', ...reason }));
      ws.close(1008, 'session refusée');
    });
  }

  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => {});
    let url;
    try { url = new URL(req.url, 'http://engine'); } catch { socket.destroy(); return; }
    if (url.pathname !== '/ws') { socket.destroy(); return; }
    const token = url.searchParams.get('ticket');
    if (!token) { socket.destroy(); return; }
    // Refus immédiat si occupé, en le disant : le ticket n'est pas consommé.
    // `code: 'busy'` : la session n'a pas commencé, il suffit de réessayer.
    if (state.busy) { refuse(req, socket, head, { code: 'busy', message: BUSY_MESSAGE }); return; }

    let ticket = null;
    let refusal = null;
    try {
      ticket = await verifyTicket(token);
    } catch (err) {
      refusal = String(err.message || err);
    }

    if (refusal !== null) {
      // Ticket invalide : on dit pourquoi puis on ferme — sans jamais toucher
      // au verrou.
      refuse(req, socket, head, { message: refusal });
      return;
    }

    if (!socket.readable || !socket.writable) { socket.destroy(); return; }
    // Un autre ticket a pu être validé pendant notre propre vérification. Le nôtre
    // est consommé : pas de `code: 'busy'`, l'exécution est à consigner en erreur.
    if (state.busy) { refuse(req, socket, head, { message: BUSY_MESSAGE }); return; }
    state.busy = true;
    let started = false;
    // Si `ws` abandonne l'upgrade (socket fermée entre-temps), le rappel n'est
    // jamais appelé : sans ceci le verrou resterait pris à vie.
    socket.once('close', () => { if (!started) state.busy = false; });
    wss.handleUpgrade(req, socket, head, (ws) => {
      started = true;
      Promise.resolve()
        .then(() => runSession(ws, ticket))
        .catch(() => {})
        .finally(() => { state.busy = false; });
    });
  });

  return { server, state };
}
