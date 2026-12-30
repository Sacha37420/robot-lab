import { Component, ElementRef, OnDestroy, OnInit, ViewChild, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { ApiService, RobotStep, StepActionSchema } from '../../../core/api.service';
import { AiErrorComponent } from '../../../shared/lab-ai/ai-error.component';
import { AiRuntimeStore } from '../../../shared/ai-runtime/ai-runtime.store';
import { AiStateComponent } from '../../../shared/ai-runtime/ai-state.component';

type EngineMessage =
  | { type: 'ready'; startUrl: string }
  | { type: 'frame'; data: string }
  | { type: 'step'; step: RobotStep }
  | { type: 'final'; steps: RobotStep[] }
  | { type: 'dialog'; kind: string; message: string; defaultValue: string }
  | { type: 'note'; note: string }
  // Demande faite à l'IA : début et fin, chaque geste, chaque donnée récupérée.
  | { type: 'ai_status'; state: 'running' | 'done' | 'failed' | 'cancelled'; note?: string; ai_error?: unknown }
  | { type: 'ai_action'; label: string; reasoning: string }
  // L'IA tarde à répondre (elle démarre peut-être), puis a répondu.
  | { type: 'ai_wait' }
  | { type: 'ai_ready' }
  | { type: 'result'; name: string; value: string }
  | { type: 'error'; message: string };

/** Boîte de dialogue du navigateur en attente d'une réponse de l'utilisateur.
 *  Elle n'apparaît pas dans la vue live (elle est au niveau du navigateur, pas
 *  de la page), d'où ce panneau dédié. */
interface PendingDialog {
  kind: string;
  message: string;
  value: string;
}

/** Une demande à l'IA et ce qu'elle a donné. */
interface AiRequest {
  text: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  lines: { label: string; reasoning?: string }[];
  note?: string;
  /** Corps `ai_*` du backend, affiché par `<app-ai-error>`. */
  error?: unknown;
}

@Component({
  selector: 'app-record',
  standalone: true,
  imports: [RouterLink, FormsModule, AiErrorComponent, AiStateComponent],
  providers: [AiRuntimeStore],
  templateUrl: './record.component.html',
  styleUrl: './record.component.scss',
})
export class RecordComponent implements OnInit, OnDestroy {
  private api = inject(ApiService);
  private route = inject(ActivatedRoute);
  private router = inject(Router);

  private robotId = Number(this.route.snapshot.paramMap.get('id'));
  private ws: WebSocket | null = null;

  @ViewChild('liveImg') private liveImgRef?: ElementRef<HTMLImageElement>;

  status = signal<'connecting' | 'live' | 'stopping' | 'error'>('connecting');
  errorMessage = signal<string | null>(null);
  frameSrc = signal<string | null>(null);
  steps = signal<RobotStep[]>([]);
  dialog = signal<PendingDialog | null>(null);
  notes = signal<string[]>([]);
  /** Étapes du parcours déjà enregistré : l'arrêt de cet enregistrement les remplace. */
  existingSteps = signal(0);
  @ViewChild('aiThread') private aiThreadRef?: ElementRef<HTMLElement>;
  aiText = signal('');
  aiRequests = signal<AiRequest[]>([]);
  protected ai = inject(AiRuntimeStore);
  aiBusy = computed(() => this.aiRequests().at(-1)?.state === 'running');
  private actionLabels = signal<Record<string, string>>({});

  constructor() {
    // La dernière réponse reste en vue ; après le rendu, d'où le délai nul.
    effect(() => {
      this.aiRequests();
      setTimeout(() => {
        const thread = this.aiThreadRef?.nativeElement;
        if (thread) thread.scrollTop = thread.scrollHeight;
      });
    });
  }

  ngOnInit(): void {
    this.ai.watch();
    // Informatif : sans ces deux lectures, la page fonctionne comme avant
    // (pas d'avertissement de remplacement, codes d'action bruts).
    this.api.getRobot(this.robotId).subscribe({
      next: (robot) => this.existingSteps.set(robot.steps?.length ?? 0),
      error: () => {},
    });
    this.api.getStepSchema().subscribe({
      next: ({ actions }) => this.actionLabels.set(
        Object.fromEntries(actions.map((a: StepActionSchema) => [a.action, a.label])),
      ),
      error: () => {},
    });
    this.api.getRecordingTicket(this.robotId).subscribe({
      next: ({ ticket }) => this.connect(ticket),
      error: (err) => {
        this.status.set('error');
        this.errorMessage.set(err?.error?.detail
          ?? "Impossible d'obtenir un ticket de session (un enregistrement est peut-être déjà en cours).");
      },
    });
  }

  ngOnDestroy(): void {
    this.ws?.close();
  }

  private connect(ticket: string): void {
    const ws = new WebSocket(`${this.api.engineUrl}/ws?ticket=${encodeURIComponent(ticket)}`);
    this.ws = ws;

    ws.onmessage = (event) => this.handleMessage(JSON.parse(event.data) as EngineMessage);
    ws.onerror = () => {
      this.status.set('error');
      this.errorMessage.set('Connexion au moteur perdue.');
    };
    ws.onclose = () => {
      if (this.status() !== 'stopping') this.status.set('error');
    };
  }

  private handleMessage(msg: EngineMessage): void {
    switch (msg.type) {
      case 'ready':
        this.status.set('live');
        break;
      case 'frame':
        this.frameSrc.set(`data:image/jpeg;base64,${msg.data}`);
        break;
      case 'step':
        this.steps.update(steps => [...steps, msg.step]);
        break;
      case 'final':
        // Le nouvel enregistrement remplace tout le parcours, boucles, tâches IA
        // et retouches de l'éditeur comprises : on le fait confirmer.
        if (this.existingSteps() > 0 && !confirm(
          `Remplacer le parcours actuel (${this.existingSteps()} étape(s)) par les `
          + `${msg.steps.length} étape(s) de cet enregistrement ?`,
        )) {
          this.status.set('error');
          this.errorMessage.set("Enregistrement non appliqué : le parcours existant est conservé.");
          break;
        }
        this.status.set('stopping');
        this.api.updateRobotSteps(this.robotId, msg.steps).subscribe({
          next: () => this.router.navigate(['/robots']),
          error: () => {
            this.status.set('error');
            this.errorMessage.set("Les étapes n'ont pas pu être enregistrées.");
          },
        });
        break;
      // Le site pose une question au navigateur : la page reste bloquée jusqu'à
      // la réponse, donc on la demande tout de suite à l'utilisateur.
      case 'dialog':
        this.dialog.set({ kind: msg.kind, message: msg.message, value: msg.defaultValue || '' });
        break;

      case 'note':
        this.notes.update(n => [...n, msg.note]);
        break;

      case 'ai_status':
        this.ai.setAwaiting(false);
        if (msg.state !== 'running') {
          this.patchAi({ state: msg.state, note: msg.note, error: msg.ai_error });
        }
        break;
      case 'ai_wait':
        this.ai.setAwaiting(true);
        break;
      case 'ai_ready':
        this.ai.setAwaiting(false);
        break;
      case 'ai_action':
        this.addAiLine(msg.label, msg.reasoning);
        break;
      case 'result':
        this.addAiLine(`${msg.name} : ${msg.value}`);
        break;

      case 'error':
        this.status.set('error');
        this.errorMessage.set(msg.message);
        break;
    }
  }

  /** Répond à la boîte de dialogue. La réponse est enregistrée comme étape et
   *  sera rejouée telle quelle au lancement du robot. */
  answerDialog(accept: boolean): void {
    const pending = this.dialog();
    if (!pending) return;
    this.ws?.send(JSON.stringify({
      type: 'dialog_answer',
      accept,
      value: pending.kind === 'prompt' ? pending.value : '',
    }));
    this.dialog.set(null);
  }

  /** Envoie une demande : l'IA agit dans la page, ses gestes s'ajoutent au parcours. */
  askAi(): void {
    const text = this.aiText().trim();
    if (!text || this.aiBusy() || !this.ai.usable() || this.status() !== 'live') return;
    this.aiRequests.update(list => [...list, { text, state: 'running', lines: [] }]);
    this.aiText.set('');
    this.ws?.send(JSON.stringify({ type: 'ai_request', text }));
  }

  cancelAi(): void {
    this.ws?.send(JSON.stringify({ type: 'ai_cancel' }));
  }

  private patchAi(change: Partial<AiRequest>): void {
    this.aiRequests.update(list => list.map((r, i) => (i === list.length - 1 ? { ...r, ...change } : r)));
  }

  private addAiLine(label: string, reasoning?: string): void {
    this.patchAi({ lines: [...(this.aiRequests().at(-1)?.lines ?? []), { label, reasoning }] });
  }

  actionLabel(action: string): string {
    return this.actionLabels()[action] ?? action;
  }

  stop(): void {
    this.ws?.send(JSON.stringify({ type: 'stop' }));
  }

  onMouseEvent(event: MouseEvent, action: 'move' | 'down' | 'up'): void {
    if (this.status() !== 'live' || !this.ws) return;
    const coords = this.toPageCoords(event);
    if (!coords) return;
    this.ws.send(JSON.stringify({ type: 'mouse', action, x: coords.x, y: coords.y, button: 'left' }));
  }

  onWheel(event: WheelEvent): void {
    if (this.status() !== 'live' || !this.ws) return;
    this.ws.send(JSON.stringify({ type: 'wheel', deltaX: event.deltaX, deltaY: event.deltaY }));
    event.preventDefault();
  }

  onKeyDown(event: KeyboardEvent): void {
    if (this.status() !== 'live' || !this.ws) return;
    event.preventDefault();
    if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
      this.ws.send(JSON.stringify({ type: 'type', text: event.key }));
      return;
    }
    this.ws.send(JSON.stringify({ type: 'key', action: 'down', key: event.key }));
  }

  onKeyUp(event: KeyboardEvent): void {
    if (this.status() !== 'live' || !this.ws) return;
    if (event.key.length === 1) return; // déjà envoyé comme 'type' au keydown
    this.ws.send(JSON.stringify({ type: 'key', action: 'up', key: event.key }));
  }

  private toPageCoords(event: MouseEvent): { x: number; y: number } | null {
    const img = this.liveImgRef?.nativeElement;
    if (!img || !img.naturalWidth) return null;
    const rect = img.getBoundingClientRect();
    const scaleX = img.naturalWidth / rect.width;
    const scaleY = img.naturalHeight / rect.height;
    return {
      x: (event.clientX - rect.left) * scaleX,
      y: (event.clientY - rect.top) * scaleY,
    };
  }
}
