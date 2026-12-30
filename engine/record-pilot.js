// Demande faite à l'IA pendant un enregistrement : « va à la page d'accueil »,
// « récupère le lien du logo »… L'IA agit dans la page que la personne a sous les
// yeux ; ses gestes passent par la même capture que ceux d'un humain
// (capture-script.js) et deviennent donc des étapes ordinaires, rejouées ensuite
// sans IA. Comme pour une « tâche IA », c'est Django qui décide de chaque geste.

import { askWhenReady, describeAction } from './ai-pilot.js';
import { selectorFor, summarize } from './page-summary.js';
import { readData } from './replay.js';
import { assertNavigable } from './url-guard.js';

const ACTION_TIMEOUT_MS = 10000;
const SETTLE_MS = 800;
const PASSWORD_REFUSED = "refusé : champ mot de passe, c'est à la personne de le remplir";
// Gestes que la capture enregistre d'elle-même ; les autres sont ajoutés ici.
const CAPTURED = new Set(['click', 'fill', 'select', 'press']);

const firstLine = (err) => String(err.message || err).split('\n')[0];

/** Résumé de la page ; un second essai si une navigation l'a interrompu. */
async function readPage(page) {
  try {
    return await summarize(page, { readable: true });
  } catch {
    await page.waitForLoadState('domcontentloaded', { timeout: ACTION_TIMEOUT_MS }).catch(() => {});
    return summarize(page, { readable: true });
  }
}

/** Nom libre pour une donnée : le même nom sur un autre élément écraserait la première. */
function freeName(name, selector, attribute, steps) {
  const taken = (n) => steps.some((s) => s.action === 'extract' && s.save_as === n
    && !(s.selector === selector && s.attribute === attribute));
  let out = name;
  for (let i = 2; taken(out); i++) out = `${name}_${i}`;
  return out;
}

/** Exécute un geste et s'assure qu'il est au parcours. Rend le compte rendu pour l'IA. */
async function perform(page, { tool, args }, { live, steps, push }) {
  const options = { timeout: ACTION_TIMEOUT_MS };

  if (tool === 'navigate') {
    const url = new URL(args.url, page.url()).href;
    assertNavigable(url);
    // L'étape `goto` vient de l'évènement de navigation (session.js).
    await page.goto(url, { waitUntil: 'domcontentloaded', ...options });
    return 'navigation effectuée';
  }
  if (tool === 'scroll') {
    const y = await page.evaluate((to) => {
      window.scrollTo(0, to === 'bas' ? document.documentElement.scrollHeight : 0);
      return Math.round(window.scrollY);
    }, args.to);
    push({ action: 'scroll', x: 0, y });
    return `page défilée (${y} px)`;
  }

  const target = page.locator(selectorFor(args.index));
  // Décrit AVANT le geste : après un clic, l'élément peut avoir disparu.
  const { password, text, ...ref } = await target.evaluate(
    (el) => window.__robotLabCapture__.describe(el), undefined, options,
  );

  if (tool === 'extract') {
    if (password) return PASSWORD_REFUSED;
    const { attribute } = args;
    const value = await readData(page, { ...ref, attribute }, options);
    if (!value) return `échec : « ${attribute} » est vide sur cet élément`;
    const name = freeName(args.name, ref.selector, attribute, steps);
    push({ action: 'extract', selector: ref.selector, attribute, save_as: name, context: ref.context });
    live.report({ type: 'result', name, value });
    return `donnée « ${name} » récupérée : ${value.slice(0, 300)}`;
  }

  if (password && tool !== 'click') return PASSWORD_REFUSED;
  const before = steps.length;
  let failure = null;
  try {
    if (tool === 'click') await target.click(options);
    else if (tool === 'fill') {
      await target.fill(args.value, options);
      // La capture n'écoute que la perte du focus : on lui signale la saisie.
      await target.evaluate((el) => window.__robotLabCapture__.report(el), undefined, options).catch(() => {});
    } else if (tool === 'select') await target.selectOption(args.value, options);
    else if (tool === 'press') await target.press(args.key, options);
    else throw new Error(`geste inconnu : ${tool}`);
  } catch (err) {
    failure = err;
  }
  // Une boîte de dialogue ouverte par le geste le bloque jusqu'à la réponse de la
  // personne : le geste a bien eu lieu, ce n'est pas un échec.
  if (live.dialog) await live.dialog;
  else if (failure) throw failure;

  await page.waitForTimeout(SETTLE_MS);
  if (CAPTURED.has(tool) && !steps.slice(before).some((s) => s.action === tool)) {
    // Non capté (touche autre qu'Entrée, zone d'édition riche…) : ajouté à sa place.
    const step = { action: tool, ...ref };
    if (tool === 'click') step.text = text;
    else if (tool === 'press') step.key = args.key;
    else step.value = args.value;
    push(step, before);
  }
  return { click: 'clic effectué', fill: 'champ rempli', select: 'option choisie' }[tool]
    ?? `touche ${args.key} envoyée`;
}

/**
 * Traite une demande. Résout `{state: 'done'|'failed'|'cancelled', note, aiError?}`.
 *
 * `live` : état de la session (`dialog` : boîte en attente, `report` : envoi au client) ;
 * `steps` : parcours en cours ; `push(step, at?)` : y ajoute une étape ;
 * `earlier` : demandes précédentes ; `signal` : interruption demandée par la personne.
 */
export async function runAiRequest(page, text, { recordId, maxIterations, earlier, live, steps, push, signal }) {
  const history = [];
  const cap = maxIterations || 12;
  const cancelled = { state: 'cancelled', note: 'Interrompu. Les gestes déjà faits restent dans le parcours.' };
  let unusable = 0;

  for (let turn = 1; turn <= cap; turn++) {
    let summary; let action;
    try {
      if (live.dialog) await live.dialog;
      summary = await readPage(page);
      if (signal.aborted) return cancelled;
      action = await askWhenReady(
        { record_id: recordId, objective: text, page: summary, history, earlier },
        { signal, report: live.report, state: live.model ??= {} },
      );
    } catch (err) {
      if (signal.aborted) return cancelled;
      // Un geste impossible (élément hors de la liste…) : l'IA a droit à un autre essai.
      if (err.aiError?.code === 'ai_bad_response' && ++unusable < 3) {
        history.push({ summary: 'Réponse inutilisable', outcome: firstLine(err) });
        continue;
      }
      return { state: 'failed', note: firstLine(err), aiError: err.aiError };
    }
    if (signal.aborted) return cancelled;
    if (action.tool === 'finish') return { state: 'done', note: action.args.result };
    if (action.tool === 'fail') return { state: 'failed', note: action.args.reason };

    const label = describeAction(action, summary);
    live.report({ type: 'ai_action', turn, total: cap, label, reasoning: action.reasoning });
    let outcome;
    try {
      outcome = await perform(page, action, { live, steps, push });
    } catch (err) {
      outcome = `échec (${firstLine(err)})`;
    }
    history.push({ summary: label, outcome });
    if (!CAPTURED.has(action.tool)) await page.waitForTimeout(SETTLE_MS).catch(() => {});
  }
  return { state: 'failed', note: `Demande non terminée après ${cap} gestes : reformulez-la en plus petit.` };
}
