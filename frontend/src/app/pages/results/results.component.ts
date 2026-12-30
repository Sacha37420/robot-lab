import { DatePipe } from '@angular/common';
import { Component, OnInit, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ApiService, Run } from '../../core/api.service';
import { RunFilesComponent } from '../../shared/run-files/run-files.component';

/** Mes exécutions passées et leurs fichiers. */
@Component({
  selector: 'app-results',
  standalone: true,
  imports: [DatePipe, RouterLink, RunFilesComponent],
  templateUrl: './results.component.html',
  styleUrl: './results.component.scss',
})
export class ResultsComponent implements OnInit {
  private api = inject(ApiService);

  runs = signal<Run[]>([]);
  more = signal(false);
  loading = signal(true);
  error = signal<string | null>(null);

  ngOnInit(): void {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.error.set(null);
    this.api.getRuns(this.runs().at(-1)?.id).subscribe({
      next: ({ runs, more }) => {
        this.runs.update((list) => [...list, ...runs]);
        this.more.set(more);
        this.loading.set(false);
      },
      error: () => {
        this.loading.set(false);
        this.error.set("Impossible de charger vos résultats. Réessayez dans un instant.");
      },
    });
  }

  /** Une exécution dont la page a été fermée n'a jamais reçu de résultat. */
  status(run: Run): string {
    return run.status === 'running' ? 'En cours, ou page fermée avant la fin' : run.status_display;
  }

  /** Dossier des fichiers dans l'espace Storage. */
  folder(run: Run): string | null {
    return run.files[0]?.path.split('/').slice(0, -1).join('/') ?? null;
  }
}
