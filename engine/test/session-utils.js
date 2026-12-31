// Commun aux tests qui jouent une session entière sous un vrai Chromium. « Internet » = un site de
// test sur 127.0.0.2, nommé site.test par le DNS simulé.
import { EventEmitter } from 'node:events';
import { createGuard, isForbiddenAddress } from '../url-guard.js';

/** `null` sans Playwright : les tests sont alors sautés. */
export let runSession = null;
try { ({ runSession } = await import('../session.js')); } catch (err) {
  if (err.code !== 'ERR_MODULE_NOT_FOUND' || !/playwright/.test(err.message)) throw err;
}

export const IP = '127.0.0.2';
export const guard = createGuard({
  lookup: async () => [{ address: IP, family: 4 }],
  isForbidden: (ip) => (ip === IP ? false : isForbiddenAddress(ip)),
});

/** Client WebSocket simulé : garde tout ce que la session envoie et sait l'attendre. */
export function client() {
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
