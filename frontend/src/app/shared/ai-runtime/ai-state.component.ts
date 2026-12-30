import { Component, computed, inject, input } from '@angular/core';
import { AiErrorComponent } from '../lab-ai/ai-error.component';
import { AiStatusBannerComponent } from '../lab-ai/ai-status-banner.component';
import { readAiError } from '../lab-ai/lab-ai';
import { AiRuntimeStore } from './ai-runtime.store';

/** État de l'IA et bouton pour la démarrer. Le store vient du composant parent. */
@Component({
  selector: 'app-ai-state',
  standalone: true,
  imports: [AiStatusBannerComponent, AiErrorComponent],
  template: `
    <!-- Recréé quand l'activation change : le bandeau ne lit son état qu'une fois. -->
    @for (key of [store.notActivated()]; track key) { <app-ai-status-banner /> }
    @if (store.view(); as v) {
      <div class="ai-state" [class]="'ai-state ' + v.tone">
        <span class="dot" aria-hidden="true"></span>
        <div class="text" role="status">
          <strong>{{ v.title }}</strong>
          <span>{{ v.detail }}</span>
        </div>
        @if (startable() && store.canStart()) {
          <button type="button" (click)="store.start()">Démarrer l'IA</button>
        }
      </div>
      @if (startable() && store.canStart()) {
        <p class="cost">Allumée, elle consomme votre crédit Modal.</p>
      }
    }
    @if (store.startNote(); as note) { <p class="note" role="alert">{{ note }}</p> }
    @if (hasError()) { <app-ai-error [error]="store.startError()" /> }
    @else if (store.startError()) { <p class="note" role="alert">Le démarrage n'a pas pu être demandé. Réessayez.</p> }
  `,
  styles: [`
    :host { display: block; }
    .ai-state {
      display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3);
      padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-sm);
      background: var(--bg); font-size: var(--text-sm);
    }
    .ai-state.wait { border-color: var(--warning); background: var(--warning-tint); }
    .ai-state.failed { border-color: var(--danger); background: var(--danger-tint); }
    .dot { flex: none; width: 10px; height: 10px; border-radius: 50%; background: var(--text-mute); }
    .wait .dot { background: var(--warning); animation: pulse 1.4s ease-in-out infinite; }
    .ready .dot { background: var(--success); }
    .failed .dot { background: var(--danger); }
    .text { flex: 1 1 11rem; display: flex; flex-direction: column; }
    .text span { font-size: var(--text-xs); color: var(--text-mute); }
    button {
      min-height: 44px; padding: 0 var(--space-4); border: none; border-radius: var(--radius-sm);
      background: var(--accent); color: var(--accent-on); font: inherit; font-weight: 600; cursor: pointer;
    }
    .cost, .note { margin: var(--space-1) 0 0; font-size: var(--text-xs); color: var(--text-mute); }
    .note { color: var(--danger); }
    @keyframes pulse { 50% { opacity: 0.3; } }
    @media (prefers-reduced-motion: reduce) { .wait .dot { animation: none; } }
  `],
})
export class AiStateComponent {
  protected store = inject(AiRuntimeStore);
  /** Proposer le bouton : non au lancement d'un robot, qui démarre l'IA lui-même. */
  startable = input(true);
  protected hasError = computed(() => !!readAiError(this.store.startError()));
}
