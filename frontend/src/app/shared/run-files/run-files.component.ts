import { Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { ApiService, FileOrigin, PendingFile, RunFile } from '../../core/api.service';

interface Item {
  name: string;
  size: number;
  origin: FileOrigin;
  /** `keeping` : dépôt en cours ; `failed` : pas rangé, encore sur le serveur ; `taken` : remis
   *  directement, il n'en reste pas de copie. */
  state: 'keeping' | 'kept' | 'failed' | 'taken';
  id?: number;
  error?: string;
  busy?: boolean;
}

const ORIGINS: Record<FileOrigin, string> = {
  site: 'téléchargé sur le site', ai: "écrit par l'IA", table: 'tableau des données', '': '',
};

/** Fichiers d'une exécution : ceux déjà gardés dans Storage, et ceux que le robot vient de
 *  rapporter, que ce composant y range dès qu'ils arrivent. */
@Component({
  selector: 'app-run-files',
  standalone: true,
  templateUrl: './run-files.component.html',
  styleUrl: './run-files.component.scss',
})
export class RunFilesComponent {
  private api = inject(ApiService);

  runId = input.required<number>();
  kept = input<RunFile[]>([]);
  pending = input<PendingFile[]>([]);

  private fresh = signal<Item[]>([]);
  /** Changements faits ici sur un fichier déjà gardé ; `null` : supprimé. */
  private changes = signal<Record<number, Partial<Item> | null>>({});

  items = computed<Item[]>(() => [
    ...this.kept().map((f): Item => ({ ...f, state: 'kept' })),
    ...this.fresh(),
  ].filter((f) => f.id === undefined || this.changes()[f.id] !== null)
    .map((f) => (f.id === undefined ? f : { ...f, ...this.changes()[f.id] })));

  constructor() {
    effect(() => {
      const known = new Set(untracked(this.fresh).map((f) => f.name));
      for (const file of this.pending()) {
        if (known.has(file.name)) continue;
        const item: Item = { ...file, origin: file.origin ?? '', state: 'keeping' };
        this.fresh.update((list) => [...list, item]);
        untracked(() => this.keep(item));
      }
    });
  }

  keep(item: Item): void {
    this.patch(item, { state: 'keeping', error: undefined });
    this.api.keepFile(this.runId(), item).subscribe({
      next: (f) => this.patch(item, { state: 'kept', id: f.id, size: f.size }),
      error: (err) => this.patch(item, {
        state: 'failed', error: err?.error?.detail ?? "Le fichier n'a pas pu être gardé.",
      }),
    });
  }

  download(item: Item): void {
    const kept = item.id !== undefined;
    this.patch(item, { busy: true, error: undefined });
    (kept ? this.api.fetchFile(item.id!) : this.api.fetchDownload(this.runId(), item.name)).subscribe({
      next: (blob) => {
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = item.name;
        link.click();
        URL.revokeObjectURL(url);
        this.patch(item, { busy: false, ...(kept ? {} : { state: 'taken' as const }) });
      },
      // Réponse demandée en binaire : le message du serveur n'est pas lisible ici.
      error: (err) => this.patch(item, {
        busy: false,
        error: err?.status === 404 ? "Ce fichier n'est plus sur le serveur."
          : "Le téléchargement a échoué. Réessayez dans un instant.",
      }),
    });
  }

  remove(item: Item): void {
    if (!confirm(`Supprimer « ${item.name} » ? Il sera aussi supprimé de votre espace Storage.`)) return;
    this.patch(item, { busy: true, error: undefined });
    this.api.deleteFile(item.id!).subscribe({
      next: () => this.changes.update((c) => ({ ...c, [item.id!]: null })),
      error: (err) => this.patch(item, {
        busy: false, error: err?.error?.detail ?? "Le fichier n'a pas pu être supprimé.",
      }),
    });
  }

  private patch(item: Item, change: Partial<Item>): void {
    if (item.id !== undefined) {
      this.changes.update((c) => ({ ...c, [item.id!]: { ...c[item.id!], ...change } }));
    } else {
      this.fresh.update((list) => list.map((f) => (f.name === item.name ? { ...f, ...change } : f)));
    }
  }

  origin(item: Item): string {
    return ORIGINS[item.origin];
  }

  formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} o`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} Ko`;
    return `${(bytes / 1024 / 1024).toFixed(1)} Mo`;
  }
}
