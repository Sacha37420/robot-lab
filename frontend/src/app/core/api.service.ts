import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { apiUrl, engineUrl } from './env';

/** Point d'impact d'un clic DANS l'élément (w/h : ses dimensions à
 *  l'enregistrement, pour replacer le point si la taille a changé). Ne sert
 *  jamais à identifier l'élément — c'est le rôle du sélecteur. */
export interface StepPosition {
  x: number;
  y: number;
  w?: number;
  h?: number;
}

export interface RobotStep {
  action: string;
  selector?: string;
  value?: string;
  variable?: string;
  url?: string;
  text?: string;
  key?: string;
  masked?: boolean;
  position?: StepPosition;
  /** Position de défilement de la page (action `scroll`). */
  x?: number;
  y?: number;
  /** Réponse à une boîte de dialogue du navigateur (action `dialog`). */
  kind?: string;
  message?: string;
  accept?: boolean;
  objective?: string;
  expected_result?: string;
  /** Ce que lit une étape `extract` : text, href, src ou value. */
  attribute?: string;
  /** Nomme le résultat de cette étape (`ai_task`, `extract`) pour qu'un `ai_task` plus loin dans
   *  le parcours puisse le relire via `{{nom}}`. */
  save_as?: string;
  values?: string[];
  /** Fichier produit (`write_file`, `add_row`). */
  filename?: string;
  instruction?: string;
  format?: string;
  append?: boolean;
  columns?: string[];
  /** HTML capturé autour de l'élément à l'enregistrement, du plus étroit au
   *  plus large — contexte donné à l'assistant de modification, jamais
   *  éditable à la main (cf. INTERNAL_FIELDS côté backend). */
  context?: string[];
}

export type RobotVariables = Record<string, string[]>;

export type RunLogState = 'done' | 'failed';

export interface RunLogLine {
  index: number;
  label: string;
  state: RunLogState;
  note?: string;
}

/** Résultat conservé du dernier test mené à son terme — `null` si aucun test
 *  n'a encore été lancé pour ce robot. */
export interface LastRun {
  status: 'success' | 'failed' | 'error' | 'stopped';
  status_display: string;
  created_at: string;
  finished_at: string;
  log: RunLogLine[];
  error_message: string;
}

/** D'où vient un fichier : du site, de l'IA, ou du tableau des données récupérées ;
 *  vide quand on ne le sait plus. */
export type FileOrigin = 'site' | 'ai' | 'table' | '';

/** Fichier gardé dans l'espace Storage de la personne qui a lancé le robot. */
export interface RunFile {
  id: number;
  name: string;
  path: string;
  size: number;
  origin: FileOrigin;
}

/** Fichier rapporté par le robot, pas encore rangé dans Storage. */
export interface PendingFile {
  name: string;
  size: number;
  origin?: FileOrigin;
}

export interface Run {
  id: number;
  robot_id: number;
  robot_name: string;
  status: 'running' | LastRun['status'];
  status_display: string;
  error_message: string;
  created_at: string;
  finished_at: string | null;
  files: RunFile[];
  pending: PendingFile[];
}

/** Ce que la personne connectée peut faire du robot : tout s'il est à elle, sinon le
 *  lancer — invitée par son propriétaire (`shared`) ou ouvert à tout le lab (`lab`). */
export type RobotAccess = 'owner' | 'shared' | 'lab';

export interface RobotSharing {
  visibility: 'private' | 'lab';
  shares: { id: number; email: string; created_at: string }[];
}

export interface Robot {
  id: number;
  access: RobotAccess;
  /** Identifiant du propriétaire ; vide pour un ancien robot jamais partagé. */
  owner_name: string;
  visibility: 'private' | 'lab';
  /** Nombre de personnes invitées — connu du seul propriétaire. */
  share_count: number | null;
  name: string;
  description: string;
  start_url: string;
  steps: RobotStep[];
  variables: RobotVariables;
  /** Calculé par le serveur : ce qui empêcherait le robot de faire son travail
   *  (boucle sans valeur…). Vide quand tout va bien. */
  warnings: string[];
  last_run: LastRun | null;
  /** Une étape au moins fait appel à l'IA pendant l'exécution. */
  needs_ai: boolean;
  created_at: string;
  updated_at: string;
}

export interface AssistantProposal {
  steps: RobotStep[];
  variables: RobotVariables;
  explanation: string;
  warnings: string[];
}

/** Un tour de conversation renvoyé à l'assistant pour qu'il garde le fil.
 *  Reconstruit côté client à chaque appel — rien n'est stocké en base. */
export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

/** Vocabulaire d'étapes servi par le backend (`GET /api/step-schema/`) : le
 *  frontend n'en tient pas de copie, elle dériverait. */
export interface StepFieldSchema {
  name: string;
  label: string;
  type: 'string' | 'multiline' | 'boolean' | 'number' | 'string-list' | 'position' | 'choice';
  required: boolean;
  /** Valeurs possibles d'un champ `choice` ; la première est proposée d'office. */
  options?: { value: string; label: string }[];
}

export interface StepActionSchema {
  action: string;
  label: string;
  /** Faux pour les actions qui portent un `selector` capturé sur le vrai site :
   *  les créer à la main revient à inventer un sélecteur. */
  addable: boolean;
  fields: StepFieldSchema[];
}

export type RobotInput = Pick<Robot, 'name' | 'description' | 'start_url'>;

@Injectable({ providedIn: 'root' })
export class ApiService {
  private http = inject(HttpClient);

  private get base(): string {
    return apiUrl();
  }

  get engineUrl(): string {
    return engineUrl();
  }

  getRobots(): Observable<Robot[]> {
    return this.http.get<Robot[]>(`${this.base}/api/robots/`);
  }

  createRobot(payload: RobotInput): Observable<Robot> {
    return this.http.post<Robot>(`${this.base}/api/robots/`, payload);
  }

  updateRobot(id: number, payload: RobotInput): Observable<Robot> {
    return this.http.patch<Robot>(`${this.base}/api/robots/${id}/`, payload);
  }

  deleteRobot(id: number): Observable<void> {
    return this.http.delete<void>(`${this.base}/api/robots/${id}/`);
  }

  getRobot(id: number): Observable<Robot> {
    return this.http.get<Robot>(`${this.base}/api/robots/${id}/`);
  }

  /** Créer, modifier, dupliquer et partager : réservé aux développeurs du lab. */
  getMe(): Observable<{ can_edit: boolean }> {
    return this.http.get<{ can_edit: boolean }>(`${this.base}/api/me/`);
  }

  duplicateRobot(id: number): Observable<Robot> {
    return this.http.post<Robot>(`${this.base}/api/robots/${id}/duplicate/`, {});
  }

  getSharing(id: number): Observable<RobotSharing> {
    return this.http.get<RobotSharing>(`${this.base}/api/robots/${id}/sharing/`);
  }

  setVisibility(id: number, visibility: 'private' | 'lab'): Observable<RobotSharing> {
    return this.http.patch<RobotSharing>(`${this.base}/api/robots/${id}/sharing/`, { visibility });
  }

  addShare(id: number, email: string): Observable<RobotSharing> {
    return this.http.post<RobotSharing>(`${this.base}/api/robots/${id}/sharing/`, { email });
  }

  removeShare(id: number, shareId: number): Observable<void> {
    return this.http.delete<void>(`${this.base}/api/robots/${id}/sharing/${shareId}/`);
  }

  getRecordingTicket(id: number): Observable<{ ticket: string }> {
    return this.http.post<{ ticket: string }>(`${this.base}/api/robots/${id}/recording-ticket/`, {});
  }

  getRunTicket(id: number): Observable<{ ticket: string; run_id: number }> {
    return this.http.post<{ ticket: string; run_id: number }>(
      `${this.base}/api/robots/${id}/run-ticket/`, {},
    );
  }

  /** Consigne le résultat d'une exécution terminée — `engine/` ne peut pas le
   *  faire lui-même (aucun droit d'écriture en base), c'est donc le frontend,
   *  qui porte le vrai jeton de la personne, qui le rapporte une fois la
   *  session WebSocket close. Sert à la fois à l'afficher dans l'éditeur et à
   *  le donner en contexte à l'assistant. */
  reportRunResult(
    robotId: number, runId: number,
    result: { status: string; log: RunLogLine[]; message?: string },
  ): Observable<void> {
    return this.http.post<void>(
      `${this.base}/api/robots/${robotId}/runs/${runId}/result/`, result,
    );
  }

  /** Mes exécutions, les plus récentes d'abord ; `before` : celles d'avant. */
  getRuns(before?: number): Observable<{ runs: Run[]; more: boolean }> {
    return this.http.get<{ runs: Run[]; more: boolean }>(
      `${this.base}/api/runs/`, { params: before ? { before } : {} },
    );
  }

  /** Range dans Storage un fichier que le robot vient de rapporter. */
  keepFile(runId: number, file: PendingFile): Observable<RunFile> {
    return this.http.post<RunFile>(
      `${this.base}/api/runs/${runId}/files/`, { name: file.name, origin: file.origin ?? '' },
    );
  }

  fetchFile(id: number): Observable<Blob> {
    return this.http.get(`${this.base}/api/run-files/${id}/content/`, { responseType: 'blob' });
  }

  deleteFile(id: number): Observable<void> {
    return this.http.delete<void>(`${this.base}/api/run-files/${id}/`);
  }

  /** Récupère un fichier qui n'a pas pu être rangé. Le serveur le supprime ensuite. */
  fetchDownload(runId: number, name: string): Observable<Blob> {
    return this.http.get(
      `${this.base}/api/runs/${runId}/downloads/${encodeURIComponent(name)}/`,
      { responseType: 'blob' },
    );
  }

  /** Valeurs des variables sur lesquelles boucler — modifiables sans repasser
   *  par l'assistant, qui ne peut pas les deviner. */
  updateRobotVariables(id: number, variables: RobotVariables): Observable<Robot> {
    return this.http.patch<Robot>(`${this.base}/api/robots/${id}/`, { variables });
  }

  updateRobotSteps(id: number, steps: RobotStep[], variables?: RobotVariables): Observable<Robot> {
    const payload: { steps: RobotStep[]; variables?: RobotVariables } = { steps };
    if (variables) payload.variables = variables;
    return this.http.patch<Robot>(`${this.base}/api/robots/${id}/`, payload);
  }

  getStepSchema(): Observable<{ actions: StepActionSchema[] }> {
    return this.http.get<{ actions: StepActionSchema[] }>(`${this.base}/api/step-schema/`);
  }

  askAssistant(id: number, instruction: string, history: ChatTurn[] = []): Observable<AssistantProposal> {
    return this.http.post<AssistantProposal>(
      `${this.base}/api/robots/${id}/assistant/`, { instruction, history },
    );
  }
}
