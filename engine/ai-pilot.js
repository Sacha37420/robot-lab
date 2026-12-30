// Boucle de pilotage d'une étape « tâche IA » (Lot 5).
//
// engine/ conduit le navigateur ; Django décide. À chaque tour : résumer la page
// → demander l'action à Django (qui appelle l'IA du lab au nom du lanceur du run ;
// engine/ ne voit ni clé ni jeton) → exécuter → recommencer, jusqu'à `finish`,
// `fail`, ou le plafond d'itérations.

import { selectorFor, summarize } from './page-summary.js';
import { assertNavigable } from './url-guard.js';

const BACKEND_URL = process.env.BACKEND_INTERNAL_URL || 'http://robot-lab-backend:8000';
const ENGINE_KEY = process.env.ENGINE_INTERNAL_KEY || '';
const ACTION_TIMEOUT_MS = 15000;
// Un appel LLM est lent (secondes), mais pas illimité : sans plafond une session
// bloquée retiendrait le mutex de engine/ indéfiniment.
const DECISION_TIMEOUT_MS = 120000;

// Erreur de l'IA du lab rendue par Django : `LabAIError.as_dict()` (chantier
// « modal-ia », I3 v7) — `{"code": "ai_<code>", "detail", "manage_url"?,
// "manage_label"?, "state"?}`. engine/ la relaie au navigateur **telle quelle** :
// rien n'y est ajouté ni réécrit (libellé et lien viennent de `lab_ai.py`). Il ne
// garde que ces cinq clés, en chaînes de longueur raisonnable, et seulement si
// `code` a la forme `ai_<code>` ; le composant `ai-error` du frontend ne fait un
// lien que d'un `manage_url` sous `/oauth-hub/` de l'origine.
const AI_CODE = /^ai_[a-z_]{1,30}$/;
const AI_KEYS = ['code', 'detail', 'manage_url', 'manage_label', 'state'];
const AI_MAX_LEN = 500;

/** Corps `ai_*` de Django réduit à ses clés connues, ou `null`. Exporté pour les tests. */
export function aiErrorBody(body) {
  if (!body || typeof body !== 'object' || typeof body.code !== 'string' || !AI_CODE.test(body.code)) {
    return null;
  }
  const out = {};
  for (const key of AI_KEYS) {
    const v = body[key];
    if (typeof v === 'string' && v.length <= AI_MAX_LEN) out[key] = v;
  }
  return out;
}

/** `signal` : interruption facultative, en plus du délai. `route` : `ai-step` ou `write-file`. */
export async function askBackend(payload, signal, route = 'ai-step') {
  const timeout = AbortSignal.timeout(DECISION_TIMEOUT_MS);
  const res = await fetch(`${BACKEND_URL}/api/internal/${route}/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Engine-Key': ENGINE_KEY },
    body: JSON.stringify(payload),
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const detail = typeof body.detail === 'string' && body.detail ? body.detail : null;
    const err = new Error(detail || `Décision IA refusée (${res.status})`);
    const aiError = aiErrorBody(body);
    if (aiError) err.aiError = aiError;
    throw err;
  }
  return res.json();
}

// Un modèle éteint met 3 à 4 minutes à démarrer (Modal l'interrompt à 10) ; il s'éteint
// après 2 minutes sans demande, donc aussi au milieu d'un parcours.
const MODEL_WAIT_MS = 12 * 60 * 1000;
const MODEL_AWAKE_MS = 100 * 1000;
const RETRY_MS = 5000;
const NOTICE_MS = 8000;

const pause = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) { resolve(); return; }
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done);
});

/**
 * Comme `askBackend`, mais attend un modèle qui démarre au lieu d'échouer.
 * `report({type: 'ai_wait'})` : pas encore de réponse, l'écran explique l'attente ;
 * `report({type: 'ai_ready'})` : la réponse est arrivée. `state` : gardé d'un appel à l'autre.
 */
export async function askWhenReady(payload, { signal, report, state, retryMs = RETRY_MS,
  noticeMs = NOTICE_MS, waitMs = MODEL_WAIT_MS, route }) {
  const deadline = Date.now() + waitMs;
  let announced = false;
  const announce = () => { if (!announced) { announced = true; report({ type: 'ai_wait' }); } };
  const notice = setTimeout(announce, noticeMs);
  try {
    for (;;) {
      try {
        const action = await askBackend(payload, signal, route);
        state.answeredAt = Date.now();
        return action;
      } catch (err) {
        const code = err.aiError?.code;
        // Délai dépassé : un modèle qui vient de répondre est lent, un autre peut démarrer.
        const asleep = !state.answeredAt || Date.now() - state.answeredAt > MODEL_AWAKE_MS;
        const starting = code === 'ai_warming' || (code === 'ai_timeout' && asleep);
        if (!starting || signal?.aborted || Date.now() + retryMs > deadline) throw err;
        announce();
        await pause(retryMs, signal);
        if (signal?.aborted) throw err;
      }
    }
  } finally {
    clearTimeout(notice);
    if (announced) report({ type: 'ai_ready' });
  }
}

/** Exécute l'action choisie. Renvoie un compte rendu court pour l'historique. */
async function applyAction(page, action) {
  const { tool, args } = action;
  const options = { timeout: ACTION_TIMEOUT_MS };

  switch (tool) {
    case 'click':
      await page.click(selectorFor(args.index), options);
      return 'clic effectué';
    case 'fill':
      await page.fill(selectorFor(args.index), args.value, options);
      return 'champ rempli';
    case 'select':
      await page.selectOption(selectorFor(args.index), args.value, options);
      return 'option choisie';
    case 'press':
      await page.press(selectorFor(args.index), args.key, options);
      return `touche ${args.key} envoyée`;
    case 'navigate':
      // L'URL vient du modèle, donc potentiellement d'une page lue par lui.
      assertNavigable(args.url);
      await page.goto(args.url, { waitUntil: 'domcontentloaded', ...options });
      return 'navigation effectuée';
    default:
      throw new Error(`Outil non exécutable : ${tool}`);
  }
}

/** Décrit une action en français — repris tel quel dans le journal du frontend. */
export function describeAction(action, page) {
  const { tool, args } = action;
  const label = (i) => {
    const el = (page.elements || []).find(e => e.index === i);
    return el?.label ? `« ${el.label} »` : `élément ${i}`;
  };
  switch (tool) {
    case 'click':    return `Cliquer ${label(args.index)}`;
    case 'fill':     return `Remplir ${label(args.index)} avec « ${args.value} »`;
    case 'select':    return `Choisir « ${args.value} » dans ${label(args.index)}`;
    case 'press':    return `Appuyer sur ${args.key} dans ${label(args.index)}`;
    case 'navigate': return `Aller à ${args.url}`;
    case 'scroll':   return `Faire défiler la page (${args.to})`;
    case 'extract':  return `Récupérer « ${args.name} » sur ${label(args.index)}`;
    case 'finish':   return `Objectif atteint : ${args.result}`;
    case 'fail':     return `Abandon : ${args.reason}`;
    default:         return tool;
  }
}

/**
 * Pilote une étape `ai_task`. `report(payload)` remonte chaque tour au client.
 * Résout `{ok, note, aiError?}` — ne lève que sur erreur d'infrastructure.
 * `aiError` : corps `ai_*` de Django (`ai_not_ready`…), relayé tel quel au
 * navigateur, qui en tire la phrase et le lien de gestion.
 */
export async function runAiTask(page, step, { runId, maxIterations, report, signal, model = {} }) {
  const history = [];
  const cap = maxIterations || 12;

  for (let turn = 1; turn <= cap; turn++) {
    const summary = await summarize(page);

    let action;
    try {
      action = await askWhenReady({
        run_id: runId,
        objective: step.objective,
        expected_result: step.expected_result || '',
        page: summary,
        history,
      }, { signal, report, state: model });
    } catch (err) {
      return {
        ok: false,
        note: `Décision IA impossible : ${err.message || err}`,
        aiError: err.aiError,
      };
    }

    const label = describeAction(action, summary);
    report({ type: 'ai_action', turn, total: cap, label, reasoning: action.reasoning });

    if (action.tool === 'finish') {
      return { ok: true, note: action.args.result };
    }
    if (action.tool === 'fail') {
      return { ok: false, note: action.args.reason };
    }

    let outcome;
    try {
      outcome = await applyAction(page, action);
    } catch (err) {
      // L'échec n'arrête pas la tâche : il entre dans l'historique pour que l'IA
      // tente autrement au tour suivant. C'est le cœur de l'intérêt du mode IA
      // sur une page qui change — s'arrêter au premier raté le viderait de sens.
      outcome = `échec (${String(err.message || err).split('\n')[0]})`;
    }
    history.push({ summary: label, outcome });

    // Laisse la page réagir (navigation, requête XHR, rendu).
    await page.waitForTimeout(800);
  }

  return {
    ok: false,
    note: `Objectif non atteint après ${cap} tours (plafond de sécurité).`,
  };
}
