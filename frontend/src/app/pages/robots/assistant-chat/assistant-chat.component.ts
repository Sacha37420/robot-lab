import { Component, EventEmitter, Input, Output, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService, AssistantProposal, ChatTurn } from '../../../core/api.service';
import { AiErrorComponent } from '../../../shared/lab-ai/ai-error.component';
import { AiStatusBannerComponent } from '../../../shared/lab-ai/ai-status-banner.component';
import { readAiError } from '../../../shared/lab-ai/lab-ai';

/** Un message du fil. Les tours de l'assistant portent la proposition qui les
 *  accompagne, pour pouvoir l'appliquer plus tard dans la conversation. */
interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  proposal?: AssistantProposal;
  /** Proposition déjà chargée dans l'éditeur — évite de l'appliquer deux fois. */
  applied?: boolean;
  failed?: boolean;
  /** Corps `ai_*` de l'API (IA pas prête, budget…) : affiché par `<app-ai-error>`,
   *  phrase et lien (texte `manage_label`) rendus par le backend. */
  aiError?: unknown;
}

@Component({
  selector: 'app-assistant-chat',
  standalone: true,
  imports: [FormsModule, AiStatusBannerComponent, AiErrorComponent],
  templateUrl: './assistant-chat.component.html',
  styleUrl: './assistant-chat.component.scss',
})
export class AssistantChatComponent {
  private api = inject(ApiService);

  @Input({ required: true }) robotId!: number;

  /** Le brouillon de l'éditeur a des modifications non enregistrées : charger une
   *  proposition les écraserait, la personne le confirme d'abord. */
  @Input() draftModified = false;

  /** Proposition acceptée : chargée dans l'éditeur, pas enregistrée. C'est
   *  toujours le bouton « Enregistrer » de l'éditeur qui écrit en base. */
  @Output() apply = new EventEmitter<AssistantProposal>();

  messages = signal<ChatMessage[]>([]);
  instruction = '';
  asking = signal(false);

  send(): void {
    const instruction = this.instruction.trim();
    if (!instruction || this.asking()) return;

    // L'historique part AVANT d'ajouter le message courant : le backend ajoute
    // lui-même le tour utilisateur, avec le parcours à jour en préambule.
    const history: ChatTurn[] = this.messages()
      .filter((m) => !m.failed)
      .map((m) => ({ role: m.role, content: m.content }));

    this.messages.update((list) => [...list, { role: 'user', content: instruction }]);
    this.instruction = '';
    this.asking.set(true);

    this.api.askAssistant(this.robotId, instruction, history).subscribe({
      next: (proposal) => {
        this.asking.set(false);
        this.messages.update((list) => [...list, {
          role: 'assistant',
          content: proposal.explanation || '(aucune explication)',
          proposal,
        }]);
      },
      error: (err) => {
        this.asking.set(false);
        // Erreur de l'IA du lab : `<app-ai-error>` affiche la phrase et le lien ;
        // le texte du message ne la répète pas.
        const aiError = readAiError(err) ? err : null;
        this.messages.update((list) => [...list, {
          role: 'assistant',
          content: aiError ? '' : (err?.error?.detail ?? "L'assistant n'a pas pu répondre."),
          // Marqué en échec : ce tour n'est pas renvoyé dans l'historique, il ne
          // dit rien du parcours.
          failed: true,
          aiError,
        }]);
      },
    });
  }

  applyProposal(message: ChatMessage): void {
    if (!message.proposal || message.applied) return;
    if (this.draftModified && !confirm(
      'Le brouillon de l\'éditeur contient des modifications non enregistrées : la proposition les remplacera. Charger quand même ?',
    )) return;
    this.apply.emit(message.proposal);
    this.messages.update((list) =>
      list.map((m) => (m === message ? { ...m, applied: true } : m)),
    );
  }

  clear(): void {
    this.messages.set([]);
  }
}
