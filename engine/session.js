import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { runAiTask } from './ai-pilot.js';
import { runAiRequest } from './record-pilot.js';
import { captureInit } from './capture-script.js';
import { chromiumLaunchOptions, installRouteGuard, startEgressProxy } from './egress-proxy.js';
import { describe, expand, readData, runStep, substitutePlaceholders } from './replay.js';
import { createGuard } from './url-guard.js';

const DOWNLOAD_ROOT = process.env.ROBOT_DOWNLOAD_ROOT || '/downloads';
const VIEWPORT = { width: 1280, height: 800 };
// Fenêtre laissée à un téléchargement pour DÉMARRER après la dernière étape (un
// export peut être préparé côté serveur avant d'être envoyé). Réglable sans
// rebuild via le .env de l'app.
const DOWNLOAD_GRACE_MS = Number(process.env.ROBOT_DOWNLOAD_GRACE_MS || 15000);
// Plafond global de l'écriture, pour ne pas retenir le mutex de engine/ à vie.
const DOWNLOAD_CAP_MS = Number(process.env.ROBOT_DOWNLOAD_CAP_MS || 180000);
// Temps laissé à l'utilisateur pour répondre à une boîte de dialogue pendant
// l'enregistrement. La page est bloquée tant qu'elle n'est pas fermée.
const DIALOG_TIMEOUT_MS = Number(process.env.ROBOT_DIALOG_TIMEOUT_MS || 120000);

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} : délai dépassé`)), ms)),
  ]);
}

function send(ws, payload) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
}

/** Lancement du navigateur + vue live. Borné dans le temps : un ticket vérifié
 * mais un backend/site de départ qui traîne ne doit jamais laisser `busy`
 * bloqué indéfiniment côté server.js. */
async function setup(ws, ticket, steps, egress, live, guard) {
  const isRun = ticket.mode === 'run';
  let pendingDownloads = null;

  // Le robot ne joint qu'Internet (Lot 2). Deux couches, même filtre :
  //  - le proxy de sortie, par où passe TOUT le trafic de Chromium (WebSocket,
  //    workers compris) et qui se connecte à l'adresse vérifiée ;
  //  - context.route, qui fait échouer net (ERR_BLOCKED_BY_CLIENT) une
  //    navigation refusée au lieu d'afficher la page 403 du proxy.
  const signalled = new Set();
  const onBlocked = (url, reason) => {
    let key = url;
    try { key = new URL(url).host; } catch { /* clé brute */ }
    if (signalled.has(key)) return;
    signalled.add(key);
    send(ws, { type: 'note', note: `destination refusée (${reason})` });
  };

  const start = await guard.check(ticket.start_url);
  if (!start.ok) throw new Error(`URL de départ refusée : ${start.reason}`);

  egress.proxy = await startEgressProxy({ guard, onBlocked });

  const browser = await chromium.launch(chromiumLaunchOptions(egress.proxy));
  egress.browser = browser;
  const context = await browser.newContext({
    viewport: VIEWPORT,
    acceptDownloads: isRun,
  });
  await installRouteGuard(context, guard, onBlocked);
  const page = await context.newPage();

  // Les boîtes de dialogue concernent les DEUX modes : à l'enregistrement pour
  // que l'utilisateur réponde, au rejeu pour rejouer sa réponse.
  attachDialogs(context, page, ws, {
    isRun,
    answers: isRun ? dialogAnswers(ticket.steps) : null,
    live,
  });

  if (isRun) {
    pendingDownloads = await attachDownloads(context, page, ws, ticket.run_id);
  } else {
    // Capture des actions : uniquement en enregistrement. Pendant une exécution
    // il n'y a pas d'utilisateur qui agit, et réenregistrer ce que le robot fait
    // lui-même ne servirait qu'à polluer le parcours.
    await page.exposeFunction('__robotLabRecord__', (step) => {
      // Pendant un geste de l'IA, le défilement vient de Playwright qui amène l'élément
      // dans la vue : le rejeu le refera seul.
      if (live.ai && step.action === 'scroll') return;
      live.push(step);
    });
    await page.addInitScript(captureInit);

    page.on('framenavigated', (frame) => {
      // `chrome-error:` : page d'erreur du navigateur, impossible à rouvrir au rejeu.
      if (frame !== page.mainFrame() || frame.url().startsWith('chrome-error:')) return;
      live.push({ action: 'goto', url: frame.url() });
    });
  }

  const cdp = await context.newCDPSession(page);
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height });
  cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
    send(ws, { type: 'frame', data });
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  });

  await page.goto(ticket.start_url, { waitUntil: 'domcontentloaded' });
  send(ws, { type: 'ready', startUrl: ticket.start_url, mode: ticket.mode });

  return { browser, cdp, page, pendingDownloads };
}

/** Écrit les téléchargements du robot dans le dossier du run, et signale chaque
 * fichier au client — qui va le récupérer via Django (qui le supprime ensuite).
 *
 * `download` est un évènement de **Page**, pas de BrowserContext (vérifié : un
 * listener posé sur le contexte ne se déclenche jamais). On l'attache donc à
 * chaque page — celle d'origine et toute page ouverte ensuite, un clic pouvant
 * ouvrir un onglet qui déclenche le téléchargement. */
async function attachDownloads(context, page, ws, runId) {
  const directory = path.join(DOWNLOAD_ROOT, String(runId));
  await fs.mkdir(directory, { recursive: true });

  // Écritures en cours. `saveAs` peut durer (fichier volumineux, serveur lent) :
  // sans ce suivi, `browser.close()` coupait l'écriture en plein milieu et le
  // fichier était tronqué ou perdu — sans message d'erreur, puisque la session
  // se terminait normalement.
  const pending = new Set();

  const onDownload = (download) => {
    const task = (async () => {
      // Le nom vient du site distant : on ne garde que le nom de base, et le
      // chemin final est recomposé — jamais de concaténation du nom brut.
      const suggested = path.basename(download.suggestedFilename() || 'fichier');
      const safe = suggested.replace(/[/\\]/g, '_') || 'fichier';
      const target = path.join(directory, await uniqueName(directory, safe));

      try {
        await download.saveAs(target);
        const { size } = await fs.stat(target);
        send(ws, { type: 'download', name: path.basename(target), size });
      } catch (err) {
        send(ws, { type: 'error', message: `Téléchargement échoué : ${err.message || err}` });
      }
    })();
    pending.add(task);
    task.finally(() => pending.delete(task));
  };

  page.on('download', onDownload);
  context.on('page', (opened) => opened.on('download', onDownload));
  return pending;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Boîtes de dialogue du navigateur (alert / confirm / prompt / beforeunload).
 *
 * Par défaut Playwright les **rejette toutes en silence** : un site qui demande
 * confirmation avant de générer un export ne partait jamais, et la boîte n'était
 * même pas visible dans la vue live (elle est au niveau du navigateur, pas de la
 * page — le screencast ne la montre pas). Même famille de bug que l'ancien
 * filtre de clics : un abandon invisible.
 *
 * À l'enregistrement, **c'est l'utilisateur qui répond** : la question lui est
 * remontée et sa réponse est enregistrée comme étape. Au rejeu, on rejoue cette
 * réponse. Rien n'est accepté d'office — une confirmation peut porter sur une
 * suppression.
 */
function attachDialogs(context, page, ws, { isRun, answers, live }) {
  const handler = async (dialog) => {
    const kind = dialog.type();
    const message = dialog.message();

    // « Quitter le site ? » : bloquer ici empêcherait toute navigation, et il n'y
    // a pas de décision métier derrière. On laisse passer en le signalant.
    if (kind === 'beforeunload') {
      await dialog.accept().catch(() => {});
      send(ws, { type: 'note', note: 'confirmation de quitter la page : acceptée' });
      return;
    }

    if (isRun) {
      const recorded = answers.take(message);
      if (!recorded) {
        // Boîte non enregistrée : refuser est le choix sûr (ne rien valider
        // qu'on n'a pas vu), mais il faut le dire — c'est souvent le signe d'un
        // parcours enregistré avant que le site n'ajoute cette confirmation.
        await dialog.dismiss().catch(() => {});
        send(ws, {
          type: 'note',
          note: `boîte de dialogue imprévue (« ${message} ») : refusée par précaution`,
        });
        return;
      }
      if (recorded.accept) await dialog.accept(recorded.value || '').catch(() => {});
      else await dialog.dismiss().catch(() => {});
      send(ws, {
        type: 'note',
        note: `boîte « ${message} » : ${recorded.accept ? 'acceptée' : 'refusée'} (comme à l'enregistrement)`,
      });
      return;
    }

    // ── Enregistrement : on demande à l'utilisateur ──────────────────────────
    send(ws, { type: 'dialog', kind, message, defaultValue: dialog.defaultValue() || '' });
    let closed;
    live.dialog = new Promise((resolve) => { closed = resolve; });
    const answer = await waitForDialogAnswer(ws, DIALOG_TIMEOUT_MS);
    const done = () => { live.dialog = null; closed(); };

    if (answer === null) {
      // Sans réponse, la page reste bloquée et la session retiendrait le mutex
      // de engine/ : on refuse et on l'annonce clairement.
      await dialog.dismiss().catch(() => {});
      done();
      send(ws, {
        type: 'error',
        message: `Aucune réponse à la boîte de dialogue après `
               + `${Math.round(DIALOG_TIMEOUT_MS / 1000)} s — refusée automatiquement.`,
      });
      return;
    }

    if (answer.accept) await dialog.accept(answer.value || '').catch(() => {});
    else await dialog.dismiss().catch(() => {});

    const step = { action: 'dialog', kind, message, accept: !!answer.accept };
    if (kind === 'prompt' && answer.accept) step.value = answer.value || '';
    live.push(step);
    done();
  };

  page.on('dialog', handler);
  context.on('page', (opened) => opened.on('dialog', handler));
}

/** Attend la réponse du client. `null` si personne ne répond à temps. */
function waitForDialogAnswer(ws, timeoutMs) {
  return new Promise((resolve) => {
    const onAnswer = (payload) => {
      clearTimeout(timer);
      resolve(payload);
    };
    const timer = setTimeout(() => {
      ws.removeListener('robotlab:dialog', onAnswer);
      resolve(null);
    }, timeoutMs);
    ws.once('robotlab:dialog', onAnswer);
  });
}

/** File des réponses enregistrées, consommée quand les boîtes réapparaissent.
 *
 * On préfère la réponse dont le message correspond exactement — l'ordre des
 * boîtes peut changer d'une exécution à l'autre. À défaut, on prend la plus
 * ancienne non consommée.
 */
function dialogAnswers(steps) {
  const queue = (steps || []).filter((s) => s.action === 'dialog');
  return {
    take(message) {
      const exact = queue.findIndex((s) => s.message === message);
      if (exact >= 0) return queue.splice(exact, 1)[0];
      return queue.shift() || null;
    },
  };
}

/** Laisse les téléchargements démarrer puis s'écrire avant de fermer la session.
 *
 * Deux attentes distinctes, et c'est important :
 *  - le **démarrage** : beaucoup de sites préparent le fichier côté serveur
 *    (génération d'un export, archive zip) et ne l'envoient que plusieurs
 *    secondes après le clic. Le délai fixe de 1,5 s d'avant coupait ces cas.
 *  - l'**écriture** : une fois démarré, `saveAs` doit aller au bout.
 *
 * On sort dès qu'il n'y a plus rien en attente, donc un parcours sans
 * téléchargement ne paie que la fenêtre de démarrage.
 */
async function settleDownloads(ws, pending, { graceMs, capMs }) {
  const startDeadline = Date.now() + graceMs;
  while (pending.size === 0 && Date.now() < startDeadline) {
    await sleep(250);
  }
  if (pending.size === 0) return;

  send(ws, { type: 'note', note: 'téléchargement en cours — attente de la fin de l\'écriture' });

  // Un téléchargement peut en déclencher un autre : on boucle jusqu'à ce que la
  // file soit vide, sous un plafond global pour ne pas retenir le mutex de
  // engine/ indéfiniment.
  const hardDeadline = Date.now() + capMs;
  while (pending.size > 0 && Date.now() < hardDeadline) {
    await Promise.all([...pending]);
    await sleep(250);
  }
  if (pending.size > 0) {
    send(ws, {
      type: 'error',
      message: `${pending.size} téléchargement(s) toujours en cours après `
             + `${Math.round(capMs / 1000)} s — fichier(s) possiblement incomplet(s).`,
    });
  }
}

/** Évite qu'un second fichier du même nom écrase le premier. */
async function uniqueName(directory, name) {
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  for (let i = 0; i < 100; i++) {
    const candidate = i === 0 ? name : `${base} (${i})${ext}`;
    try {
      await fs.access(path.join(directory, candidate));
    } catch {
      return candidate;   // n'existe pas encore
    }
  }
  return `${base}-${Date.now()}${ext}`;
}

/** Résout les `{{nom}}` d'un `ai_task` avec la mémoire accumulée jusqu'ici.
 *  No-op sur toute autre action — seul `ai_task` porte du texte libre où un
 *  `{{nom}}` peut apparaître (cf. steps.py). */
function resolveMemoryPlaceholders(step, memory) {
  if (step.action !== 'ai_task') return step;
  return {
    ...step,
    objective: substitutePlaceholders(step.objective || '', memory),
    expected_result: step.expected_result
      ? substitutePlaceholders(step.expected_result, memory)
      : step.expected_result,
  };
}

/** Rejoue le parcours enregistré, en signalant chaque étape au client. */
async function replay(ws, page, ticket, pendingDownloads, signal) {
  let plan;
  try {
    plan = expand(ticket.steps || [], ticket.variables || {});
  } catch (err) {
    send(ws, { type: 'error', message: String(err.message || err) });
    return;
  }

  send(ws, { type: 'plan', total: plan.length });

  // Mémoire inter-étapes : ce qu'un `ai_task` a trouvé (`save_as`), relisible
  // par un `ai_task` plus loin via `{{nom}}`. Ne peut pas se résoudre dans
  // `expand()` (qui aplatit les boucles une bonne fois AVANT l'exécution) :
  // une valeur mémorisée n'existe qu'une fois l'étape qui l'a produite déjà
  // jouée — la substitution se fait donc ici, au fil du rejeu, en plus de
  // celle des variables de boucle faite par `expand()`.
  const memory = {};
  const model = {};   // dernière réponse de l'IA, d'une tâche à l'autre

  for (let i = 0; i < plan.length; i++) {
    // Résolu AVANT tout envoi : le journal (progression comme échec) doit
    // montrer le texte tel qu'exécuté, pas les `{{nom}}` encore littéraux —
    // sinon la personne verrait « {{maire}} » dans son propre journal alors
    // que l'IA a bien reçu la vraie valeur mémorisée.
    const step = resolveMemoryPlaceholders(plan[i], memory);
    send(ws, { type: 'progress', index: i + 1, total: plan.length, label: describe(step) });
    try {
      if (step.action === 'ai_task') {
        const outcome = await runAiTask(page, step, {
          runId: ticket.run_id,
          maxIterations: ticket.max_ai_iterations,
          report: (payload) => send(ws, payload),
          signal,
          model,
        });
        if (!outcome.ok) {
          throw Object.assign(new Error(outcome.note),
            { aiError: outcome.aiError });
        }
        send(ws, { type: 'ai_done', note: outcome.note });
        if (step.save_as) memory[step.save_as] = outcome.note;
      } else if (step.action === 'extract') {
        const value = await readData(page, step);
        memory[step.save_as] = value;
        send(ws, { type: 'result', name: step.save_as, value });
        if (!value) send(ws, { type: 'note', index: i + 1, note: 'aucune valeur trouvée sur cet élément' });
      } else {
        // runStep renvoie une note quand il a dû s'écarter du chemin nominal
        // (saisie frappe par frappe, liste masquée forcée…) : on la remonte
        // plutôt que de laisser croire à une exécution parfaitement nominale.
        const note = await runStep(page, step);
        if (note) send(ws, { type: 'note', index: i + 1, note });
      }
    } catch (err) {
      // On arrête au premier échec : continuer sur une page qui n'est pas celle
      // attendue enchaîne des erreurs sans rapport et masque la vraie cause.
      send(ws, {
        type: 'failed',
        index: i + 1,
        label: describe(step),
        message: String(err.message || err),
        // Erreur de l'IA du lab : corps `ai_*` de Django tel quel (phrase, lien
        // de gestion et son libellé, état), affiché par le composant `ai-error`.
        ...(err.aiError ? { ai_error: err.aiError } : {}),
      });
      return;
    }
  }

  // La fin n'est annoncée qu'une fois les téléchargements écrits : sinon le
  // client afficherait « terminé » avec une liste de fichiers incomplète.
  if (pendingDownloads) {
    await settleDownloads(ws, pendingDownloads,
      { graceMs: DOWNLOAD_GRACE_MS, capMs: DOWNLOAD_CAP_MS });
  }
  send(ws, { type: 'finished', total: plan.length });
}

const MAX_AI_REQUEST_CHARS = 1000;
const MAX_EARLIER_REQUESTS = 5;

/** Demande de la personne à l'IA pendant l'enregistrement. Une à la fois. */
async function askAi(ws, page, ticket, live, steps, raw) {
  const text = typeof raw === 'string' ? raw.trim().slice(0, MAX_AI_REQUEST_CHARS) : '';
  if (!text || live.ai) return;
  live.ai = new AbortController();
  send(ws, { type: 'ai_status', state: 'running' });
  let outcome;
  try {
    outcome = await runAiRequest(page, text, {
      recordId: ticket.record_id,
      maxIterations: ticket.max_ai_iterations,
      earlier: live.earlier,
      live, steps, push: live.push,
      signal: live.ai.signal,
    });
  } catch (err) {
    outcome = { state: 'failed', note: String(err.message || err).split('\n')[0] };
  } finally {
    live.ai = null;
  }
  live.earlier = [...live.earlier, { text, note: outcome.note }].slice(-MAX_EARLIER_REQUESTS);
  send(ws, {
    type: 'ai_status', state: outcome.state, note: outcome.note,
    ...(outcome.aiError ? { ai_error: outcome.aiError } : {}),
  });
}

/** Une session = un ticket = un navigateur. Ferme tout proprement dans tous les cas.
 *  `guard` : filtre de sortie, remplaçable par les tests seulement. */
export async function runSession(ws, ticket, { guard = createGuard() } = {}) {
  let browser = null;
  let cdp = null;
  let pendingDownloads = null;
  const steps = [];
  // Rempli par setup() au fil de l'eau : si l'initialisation dépasse son délai,
  // le proxy et le navigateur déjà lancés sont quand même fermés.
  const egress = { proxy: null, browser: null };
  // Partagé entre la capture, les boîtes de dialogue et les demandes à l'IA.
  const live = {
    ai: null,        // AbortController de la demande en cours
    dialog: null,    // promesse tenue quand la boîte de dialogue ouverte est fermée
    earlier: [],     // demandes précédentes
    ask: null,
    report: (payload) => send(ws, payload),
    push: (step, at = steps.length) => {
      steps.splice(at, 0, step);
      send(ws, { type: 'step', step });
    },
  };

  try {
    const setupResult = await withTimeout(setup(ws, ticket, steps, egress, live, guard), 20000, 'Initialisation de la session');
    browser = setupResult.browser;
    cdp = setupResult.cdp;
    pendingDownloads = setupResult.pendingDownloads;
    const { page } = setupResult;
    live.ask = (text) => askAi(ws, page, ticket, live, steps, text);

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      handleClientMessage(page, ws, msg, steps, ticket.mode, live).catch((err) => {
        send(ws, { type: 'error', message: String(err.message || err) });
      });
    });

    if (ticket.mode === 'run') {
      // Course volontaire : le client peut fermer/arrêter en cours de rejeu.
      // Une attente de l'IA peut durer des minutes : l'arrêt doit aussi l'interrompre.
      const stopped = new AbortController();
      ws.once('close', () => stopped.abort());
      ws.once('robotlab:stop', () => stopped.abort());
      await Promise.race([
        replay(ws, page, ticket, pendingDownloads, stopped.signal),
        new Promise((resolve) => {
          ws.once('close', resolve);
          ws.once('robotlab:stop', resolve);
        }),
      ]);
    } else {
      await new Promise((resolve) => {
        ws.once('close', resolve);
        ws.once('robotlab:stop', resolve);
      });
    }
  } catch (err) {
    send(ws, { type: 'error', message: String(err.message || err) });
  } finally {
    live.ai?.abort();
    // Un arrêt manuel ou un échec peut survenir pendant l'écriture d'un
    // fichier : fermer le navigateur là tronquerait le téléchargement sans que
    // rien ne le signale. On laisse les écritures déjà démarrées se terminer
    // (sans nouvelle fenêtre d'attente au démarrage : la session est finie).
    if (pendingDownloads && pendingDownloads.size > 0) {
      await settleDownloads(ws, pendingDownloads, { graceMs: 0, capMs: DOWNLOAD_CAP_MS })
        .catch(() => {});
    }
    if (cdp) await cdp.send('Page.stopScreencast').catch(() => {});
    if (browser) await browser.close().catch(() => {});
    else if (egress.browser) await egress.browser.close().catch(() => {});
    if (egress.proxy) await egress.proxy.close().catch(() => {});
    try { ws.close(1000, 'session ended'); } catch { /* déjà fermée */ }
  }
}

// Messages qui pilotent la page : enregistrement seulement.
const PILOTING = new Set(['mouse', 'wheel', 'key', 'type', 'ai_request']);

/** Exportée pour les tests. Pendant une exécution, la vue live se regarde : la personne
 *  qui lance un robot partagé n'a le droit que de le rejouer, pas de naviguer librement. */
export async function handleClientMessage(page, ws, msg, steps, mode, live = {}) {
  if (mode !== 'record' && PILOTING.has(msg.type)) return;
  // L'IA agit : un clic au même moment se mêlerait à ses gestes. On l'interrompt d'abord.
  if (live.ai && PILOTING.has(msg.type)) return;
  switch (msg.type) {
    case 'mouse':
      if (msg.action === 'move') await page.mouse.move(msg.x, msg.y);
      else if (msg.action === 'down') await page.mouse.down({ button: msg.button || 'left' });
      else if (msg.action === 'up') await page.mouse.up({ button: msg.button || 'left' });
      return;
    case 'wheel':
      await page.mouse.wheel(msg.deltaX || 0, msg.deltaY || 0);
      return;
    case 'key':
      if (msg.action === 'down') await page.keyboard.down(msg.key);
      else if (msg.action === 'up') await page.keyboard.up(msg.key);
      return;
    case 'type':
      await page.keyboard.insertText(msg.text || '');
      return;
    case 'dialog_answer':
      // Réveille le handler de attachDialogs, qui attend cette réponse.
      ws.emit('robotlab:dialog', { accept: !!msg.accept, value: msg.value || '' });
      return;
    case 'ai_request':
      await live.ask?.(msg.text);
      return;
    case 'ai_cancel':
      live.ai?.abort();
      return;
    case 'stop':
      live.ai?.abort();
      send(ws, { type: 'final', steps });
      ws.emit('robotlab:stop');
      return;
    default:
      // message inconnu : ignoré, pas une erreur (protocole ouvert à extension).
  }
}
