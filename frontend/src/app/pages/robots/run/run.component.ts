import { Component, OnDestroy, OnInit, effect, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { ApiService, Robot, RunLogLine } from '../../../core/api.service';
import { AiErrorComponent } from '../../../shared/lab-ai/ai-error.component';
import { AiRuntimeStore } from '../../../shared/ai-runtime/ai-runtime.store';
import { AiStateComponent } from '../../../shared/ai-runtime/ai-state.component';
import { readAiError } from '../../../shared/lab-ai/lab-ai';

type EngineMessage =
  | { type: 'ready'; startUrl: string; mode: string }
  | { type: 'frame'; data: string }
  | { type: 'plan'; total: number }
  | { type: 'progress'; index: number; total: number; label: string }
  | { type: 'ai_action'; turn: number; total: number; label: string; reasoning: string }
  | { type: 'ai_done'; note: string }
  // L'IA tarde à répondre (elle démarre peut-être), puis a répondu.
  | { type: 'ai_wait' }
  | { type: 'ai_ready' }
  | { type: 'note'; index: number; note: string }
  // Étape « Récupérer une donnée ».
  | { type: 'result'; name: string; value: string }
  | { type: 'download'; name: string; size: number }
  // `ai_error` : corps `ai_*` de Django relayé tel quel par engine/ (I3 v7).
  | { type: 'failed'; index: number; label: string; message: string; ai_error?: unknown }
  | { type: 'finished'; total: number }
  // `busy` : le moteur sert déjà un robot, l'exécution n'a pas commencé.
  | { type: 'error'; code?: 'busy'; message: string };

interface LogLine {
  label: string;
  state: 'running' | 'done' | 'failed';
  /** Ligne produite par le pilote IA — affichée en retrait, avec son raisonnement. */
  ai?: boolean;
  reasoning?: string;
}

interface DownloadedFile {
  name: string;
  size: number;
  state: 'fetching' | 'saved' | 'error';
}

@Component({
  selector: 'app-run',
  standalone: true,
  imports: [RouterLink, AiStateComponent, AiErrorComponent],
  providers: [AiRuntimeStore],
  templateUrl: './run.component.html',
  styleUrl: './run.component.scss',
})
export class RunComponent implements OnInit, OnDestroy {
  private api = inject(ApiService);
  private route = inject(ActivatedRoute);

  protected robotId = Number(this.route.snapshot.paramMap.get('id'));
  private ws: WebSocket | null = null;
  private runId = 0;

  robot = signal<Robot | null>(null);
  needsAi = signal(false);
  protected ai = inject(AiRuntimeStore);
  /** Erreur de l'IA du lab (au lancement, ou pendant une étape « tâche IA ») :
   *  corps `ai_*` affiché par `<app-ai-error>` — phrase et lien viennent du backend. */
  aiError = signal<unknown>(null);

  status = signal<'loading' | 'ready' | 'waiting-ai' | 'connecting' | 'running' | 'finished' | 'failed'>('loading');
  message = signal<string | null>(null);
  frameSrc = signal<string | null>(null);
  progress = signal<{ index: number; total: number } | null>(null);
  log = signal<LogLine[]>([]);
  files = signal<DownloadedFile[]>([]);
  results = signal<{ name: string; value: string }[]>([]);
  copied = signal(false);

  constructor() {
    // Lancement demandé, IA en démarrage : le robot part dès qu'elle est prête.
    effect(() => {
      if (this.status() !== 'waiting-ai') return;
      if (this.ai.usable() || this.ai.notActivated()) this.launch();
      else if (this.ai.startNote() || this.ai.startError()) this.status.set('ready');
      else if (this.ai.canStart()) this.ai.start();
    });
  }

  ngOnInit(): void {
    this.api.getRobot(this.robotId).subscribe({
      next: (robot) => {
        this.robot.set(robot);
        // Un parcours avec « tâche IA » se paie sur le compte d'IA de la personne.
        this.needsAi.set(robot.steps.some(s => s.action === 'ai_task'));
        if (this.needsAi()) this.ai.watch();
        this.status.set('ready');
      },
      error: () => {
        this.status.set('failed');
        this.message.set('Impossible de charger ce robot.');
      },
    });
  }

  ngOnDestroy(): void {
    this.ws?.close();
  }

  start(): void {
    this.message.set(null);
    if (this.needsAi() && !this.ai.usable()) {
      this.ai.startNote.set(null);
      this.ai.startError.set(null);
      this.status.set('waiting-ai');
    } else this.launch();
  }

  cancelWait(): void {
    this.ai.cancelStart();
    this.status.set('ready');
  }

  private launch(): void {
    this.status.set('connecting');
    this.ai.setAwaiting(false);
    this.message.set(null);
    this.aiError.set(null);
    this.log.set([]);
    this.files.set([]);
    this.results.set([]);
    this.copied.set(false);
    this.progress.set(null);

    this.api.getRunTicket(this.robotId).subscribe({
      next: ({ ticket, run_id }) => { this.runId = run_id; this.connect(ticket); },
      error: (err) => {
        this.status.set('failed');
        if (readAiError(err)) {
          this.aiError.set(err);
          this.message.set(null);
        } else {
          this.message.set(
            err?.error?.detail ?? "Impossible de lancer ce robot (une exécution est peut-être déjà en cours).",
          );
        }
      },
    });
  }

  private connect(ticket: string): void {
    const ws = new WebSocket(`${this.api.engineUrl}/ws?ticket=${encodeURIComponent(ticket)}`);
    this.ws = ws;

    ws.onmessage = (event) => this.handle(JSON.parse(event.data) as EngineMessage);
    ws.onerror = () => {
      if (this.status() === 'connecting' || this.status() === 'running') {
        this.status.set('failed');
        this.message.set('Connexion au moteur perdue.');
      }
    };
    ws.onclose = () => {
      if (this.status() === 'connecting' || this.status() === 'running') {
        this.status.set('failed');
        this.message.set(this.message() ?? 'La session a été interrompue.');
        this.reportResult('error', this.message() ?? undefined);
      }
    };
  }

  private handle(msg: EngineMessage): void {
    switch (msg.type) {
      case 'ready':
        this.status.set('running');
        break;

      case 'frame':
        this.frameSrc.set(`data:image/jpeg;base64,${msg.data}`);
        break;

      case 'plan':
        this.progress.set({ index: 0, total: msg.total });
        break;

      case 'progress':
        this.progress.set({ index: msg.index, total: msg.total });
        this.closeRunning();
        this.log.update(lines => [...lines, { label: msg.label, state: 'running' }]);
        break;

      case 'ai_wait':
        this.ai.setAwaiting(true);
        break;

      case 'ai_ready':
        this.ai.setAwaiting(false);
        break;

      case 'ai_action':
        this.log.update(lines => [...lines, {
          label: `IA (tour ${msg.turn}/${msg.total}) — ${msg.label}`,
          state: 'done',
          ai: true,
          reasoning: msg.reasoning,
        }]);
        break;

      case 'ai_done':
        this.log.update(lines => [...lines, {
          label: `IA : ${msg.note}`, state: 'done', ai: true,
        }]);
        break;

      // Le rejeu a réussi mais s'est écarté du chemin nominal : on l'affiche
      // sous l'étape concernée plutôt que de laisser croire à un run parfait.
      case 'note':
        this.log.update(lines => [...lines, {
          label: `Étape ${msg.index} — ${msg.note}`, state: 'done', ai: true,
        }]);
        break;

      case 'result':
        this.results.update(list => [...list, { name: msg.name, value: msg.value }]);
        // Aussi au journal : c'est lui qui est conservé avec le résultat du test.
        this.log.update(lines => [...lines, {
          label: `${msg.name} : ${msg.value || '(vide)'}`, state: 'done', ai: true,
        }]);
        break;

      case 'download':
        this.saveFile(msg.name, msg.size);
        break;

      case 'failed':
        this.status.set('failed');
        if (readAiError(msg.ai_error)) {
          // La phrase de l'IA est dans `<app-ai-error>` : ne pas la répéter ici.
          this.aiError.set(msg.ai_error);
          this.message.set(`Étape ${msg.index} — ${msg.label}`);
        } else {
          this.message.set(`Étape ${msg.index} — ${msg.label} : ${msg.message}`);
        }
        this.log.update(lines =>
          lines.map(l => (l.state === 'running' ? { ...l, state: 'failed' as const } : l)),
        );
        this.reportResult('failed', msg.message);
        break;

      case 'finished':
        this.status.set('finished');
        this.closeRunning();
        this.reportResult('success');
        break;

      case 'error':
        if (msg.code === 'busy') {
          // Rien n'a été joué : pas de résultat à consigner, on peut réessayer.
          this.status.set('ready');
          this.message.set(msg.message);
          break;
        }
        this.status.set('failed');
        this.message.set(msg.message);
        this.reportResult('error', msg.message);
        break;
    }
  }

  /** Consigne le résultat en base une fois l'exécution terminée — sans ça, le
   *  résultat ne survivait pas à la fermeture de l'onglet, et l'assistant de
   *  modification ne pouvait jamais savoir si le parcours avait déjà été
   *  essayé. Best-effort : un échec de ce rapport n'affecte pas ce que la
   *  personne voit déjà en direct dans le journal. */
  private reportResult(status: string, message?: string): void {
    this.ai.setAwaiting(false);
    if (!this.runId) return;
    const log: RunLogLine[] = this.log().map((line, i) => ({
      index: i + 1,
      label: line.label,
      state: line.state === 'failed' ? 'failed' : 'done',
    }));
    this.api.reportRunResult(this.robotId, this.runId, { status, log, message }).subscribe({
      error: () => { /* best-effort — non bloquant pour l'utilisateur */ },
    });
  }

  private closeRunning(): void {
    this.log.update(lines =>
      lines.map(l => (l.state === 'running' ? { ...l, state: 'done' as const } : l)),
    );
  }

  /** Récupère le fichier et déclenche l'enregistrement côté navigateur.
   *  Le serveur le supprime au passage — il n'en reste aucune copie. */
  private saveFile(name: string, size: number): void {
    this.files.update(f => [...f, { name, size, state: 'fetching' }]);

    this.api.fetchDownload(this.runId, name).subscribe({
      next: (blob) => {
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        link.click();
        URL.revokeObjectURL(url);
        this.patchFile(name, 'saved');
      },
      error: () => this.patchFile(name, 'error'),
    });
  }

  private patchFile(name: string, state: DownloadedFile['state']): void {
    this.files.update(f => f.map(item => (item.name === name ? { ...item, state } : item)));
  }

  copyResults(): void {
    navigator.clipboard?.writeText(this.results().map(r => `${r.name}\t${r.value}`).join('\n'))
      .then(() => this.copied.set(true), () => {});
  }

  stop(): void {
    this.ws?.send(JSON.stringify({ type: 'stop' }));
    this.ws?.close();
    this.status.set('finished');
    this.reportResult('stopped');
  }

  formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} o`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} Ko`;
    return `${(bytes / 1024 / 1024).toFixed(1)} Mo`;
  }
}
