/**
 * Où en est le modèle d'IA (`GET /api/ai-runtime/`) : peut-on s'en servir, et que dire en attendant.
 * Sans Angular : testé sous Node (`ai-runtime.spec.ts`).
 */
export interface AiRuntime {
  provider: string | null;
  state: string | null;
  phase: string | null;
  since: string | null;
  error: string | null;
  error_code: string | null;
  refreshing: boolean;
  /** Heure du serveur au moment de la réponse. */
  now: string;
}

export type Tone = 'neutral' | 'wait' | 'ready' | 'failed';
export interface AiView { tone: Tone; title: string; detail: string; }

/** Modal met quelques secondes à lancer un conteneur : une panne lue avant est celle d'avant. */
export const LAUNCH_GRACE_MS = 20_000;

const PHASES: Record<string, string> = {
  boot: 'préparation de la machine',
  download: 'téléchargement du modèle',
  load: 'chargement du modèle',
};

const FAILURES: Record<string, string> = {
  gpu_memory: 'mémoire du GPU insuffisante pour ce modèle',
  model_files: 'fichiers du modèle introuvables ou refusés',
  startup_timeout: 'démarrage trop long, interrompu par Modal',
  engine_failed: "le moteur du modèle s'est arrêté",
};

const PROVIDERS: Record<string, string> = { mistral: 'Mistral', albert: 'Albert' };
const NOT_ACTIVATED = ['not_ready', 'not_configured', 'not_allowed'];

/** L'IA n'est pas activée : le bandeau `<app-ai-status-banner>` dit quoi faire. */
export function notActivated(r: AiRuntime | null): boolean {
  return NOT_ACTIVATED.includes(r?.error_code ?? '');
}

/** Peut-on envoyer une demande ? Un état illisible ne bloque pas : la demande dira ce qu'il en est. */
export function usable(r: AiRuntime | null): boolean {
  if (!r || notActivated(r)) return false;
  if (r.state === null) return !r.refreshing;
  return !['stopped', 'pending', 'starting', 'crashed'].includes(r.state);
}

/** Éteint ou planté : il faut le démarrer. */
export function canStart(r: AiRuntime | null): boolean {
  return !!r && !notActivated(r) && (r.state === 'stopped' || r.state === 'crashed');
}

/** Le dernier démarrage a-t-il échoué ? */
export function broken(r: AiRuntime | null): boolean {
  return !!r && (r.state === 'crashed' || (!!r.error && (r.state === 'starting' || r.state === 'pending')));
}

/** Panne survenue pendant ce démarrage-ci (`errorBefore` : celle qu'on connaissait déjà). */
export function brokeWhileStarting(r: AiRuntime | null, errorBefore: string | null, ageMs: number): boolean {
  if (!broken(r) || ageMs < LAUNCH_GRACE_MS) return false;
  return r!.state === 'crashed' || !errorBefore;
}

export function elapsed(since: string | null, now: string): string {
  const ms = Date.parse(now) - Date.parse(since ?? '');
  if (!Number.isFinite(ms) || ms < 0) return '';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
}

/** `starting` : la personne vient de demander le démarrage ; `awaiting` : une demande est partie, sans réponse. */
export function describe(r: AiRuntime | null, starting = false, awaiting = false): AiView | null {
  if (notActivated(r)) return null;
  if (!r || (r.state === null && r.refreshing)) {
    return { tone: 'neutral', title: "Vérification de l'IA…", detail: 'Quelques secondes.' };
  }
  if (r.provider && PROVIDERS[r.provider]) {
    if (awaiting) {
      return { tone: 'wait', title: `${PROVIDERS[r.provider]} ne répond pas encore`,
        detail: 'Service chargé ou quota atteint. Nouvel essai automatique.' };
    }
    return { tone: 'ready', title: 'IA prête', detail: `${PROVIDERS[r.provider]} répond tout de suite.` };
  }
  const cause = FAILURES[r.error ?? ''] ?? 'cause inconnue';
  switch (r.state) {
    case 'stopped':
    case 'crashed':
      if (starting || (awaiting && r.state === 'stopped')) {
        return { tone: 'wait', title: "L'IA démarre", detail: 'Demande envoyée à Modal. Comptez 3 à 4 minutes.' };
      }
      return r.state === 'crashed'
        ? { tone: 'failed', title: "L'IA n'a pas pu démarrer", detail: `${cause[0].toUpperCase()}${cause.slice(1)}.` }
        : { tone: 'neutral', title: 'IA éteinte', detail: 'Elle met 3 à 4 minutes à démarrer.' };
    case 'pending':
      return { tone: 'wait', title: "L'IA démarre",
        detail: 'Modal cherche une machine libre. Comptez 3 à 4 minutes ensuite.' };
    case 'starting': {
      const time = elapsed(r.since, r.now);
      const step = PHASES[r.phase ?? ''] ?? 'démarrage en cours';
      return { tone: 'wait', title: "L'IA démarre",
        detail: `${step[0].toUpperCase()}${step.slice(1)}${time ? `, depuis ${time}` : ''}. Comptez 3 à 4 minutes en tout.`
          + (r.error ? ` Un premier essai a échoué (${cause}), Modal recommence.` : '') };
    }
    case 'ready':
    case 'running':
      if (awaiting) {
        return { tone: 'wait', title: "L'IA n'a pas encore répondu",
          detail: "Elle réfléchit, ou elle vient de s'éteindre et redémarre." };
      }
      return { tone: 'ready', title: 'IA prête', detail: "Elle s'éteint après 2 minutes sans demande." };
  }
  return { tone: 'neutral', title: "État de l'IA inconnu",
    detail: "Vous pouvez essayer : la réponse peut tarder si l'IA doit démarrer." };
}
