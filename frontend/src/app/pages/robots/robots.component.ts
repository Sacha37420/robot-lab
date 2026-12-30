import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DatePipe } from '@angular/common';
import { RouterLink } from '@angular/router';
import { ApiService, Robot, RobotAccess, RobotInput } from '../../core/api.service';
import { ShareComponent } from './share/share.component';

const SECTIONS: { access: RobotAccess; title: string }[] = [
  { access: 'owner', title: 'Mes robots' },
  { access: 'shared', title: 'Partagés avec moi' },
  { access: 'lab', title: 'Robots du lab' },
];

const EMPTY_FORM: RobotInput = { name: '', description: '', start_url: '' };

@Component({
  selector: 'app-robots',
  standalone: true,
  imports: [FormsModule, DatePipe, RouterLink, ShareComponent],
  templateUrl: './robots.component.html',
  styleUrl: './robots.component.scss',
})
export class RobotsComponent implements OnInit {
  private api = inject(ApiService);

  robots = signal<Robot[]>([]);
  /** Une section vide n'est pas affichée. */
  sections = computed(() => SECTIONS
    .map((section) => ({ ...section, robots: this.robots().filter((r) => r.access === section.access) }))
    .filter((section) => section.robots.length > 0));
  /** Faux tant que le serveur ne l'a pas dit : les autres comptes ne font que lancer. */
  canEdit = signal(false);
  sharing = signal<Robot | null>(null);
  duplicating = signal(false);
  loading = signal(true);
  error = signal<string | null>(null);

  formOpen = signal(false);
  editingId = signal<number | null>(null);
  // Brouillon du formulaire : objet muté directement par [(ngModel)], pas un
  // signal — un signal exigerait un setter par champ pour l'édition en place.
  form: RobotInput = { ...EMPTY_FORM };
  saving = signal(false);
  formError = signal<string | null>(null);

  ngOnInit(): void {
    this.api.getMe().subscribe({
      next: ({ can_edit }) => this.canEdit.set(can_edit),
      error: () => this.error.set('Impossible de vérifier vos droits. Rechargez la page.'),
    });
    this.load();
  }

  private load(): void {
    this.loading.set(true);
    this.api.getRobots().subscribe({
      next: (robots) => { this.robots.set(robots); this.loading.set(false); },
      error: () => {
        this.loading.set(false);
        this.error.set('Impossible de charger les robots.');
      },
    });
  }

  openCreate(): void {
    this.editingId.set(null);
    this.form = { ...EMPTY_FORM };
    this.formError.set(null);
    this.formOpen.set(true);
  }

  openEdit(robot: Robot): void {
    this.editingId.set(robot.id);
    this.form = { name: robot.name, description: robot.description, start_url: robot.start_url };
    this.formError.set(null);
    this.formOpen.set(true);
  }

  cancelForm(): void {
    this.formOpen.set(false);
  }

  submitForm(): void {
    const payload = this.form;
    if (!payload.name.trim() || !payload.start_url.trim()) {
      this.formError.set("Le nom et l'URL de départ sont obligatoires.");
      return;
    }

    this.saving.set(true);
    this.formError.set(null);
    const id = this.editingId();
    const request$ = id === null
      ? this.api.createRobot(payload)
      : this.api.updateRobot(id, payload);

    request$.subscribe({
      next: () => {
        this.saving.set(false);
        this.formOpen.set(false);
        this.load();
      },
      error: (err) => {
        this.saving.set(false);
        // La raison du refus vient du validateur (URL de départ hors Internet,
        // nom trop long…) : sans elle, la personne ne sait pas quoi corriger.
        const e = err?.error ?? {};
        const raison = e.start_url?.[0] ?? e.name?.[0] ?? e.description?.[0];
        this.formError.set(typeof raison === 'string'
          ? `Le robot n'a pas été enregistré : ${raison}`
          : "Le robot n'a pas été enregistré. Vérifiez les champs, puis réessayez.");
      },
    });
  }

  usesAi(robot: Robot): boolean {
    return robot.steps.some((step) => step.action === 'ai_task');
  }

  duplicate(robot: Robot): void {
    this.duplicating.set(true);
    this.error.set(null);
    this.api.duplicateRobot(robot.id).subscribe({
      next: () => { this.duplicating.set(false); this.load(); },
      error: (err) => {
        this.duplicating.set(false);
        this.error.set(err?.error?.detail ?? "Ce robot n'a pas pu être dupliqué.");
      },
    });
  }

  closeSharing(): void {
    this.sharing.set(null);
    this.load();
  }

  remove(robot: Robot): void {
    if (!confirm(`Supprimer le robot « ${robot.name} » ? Son historique disparaît de « Résultats » ;`
      + ' les fichiers déjà gardés restent dans Storage.'
      + (robot.visibility === 'lab' || robot.share_count
        ? ' Les personnes avec qui il est partagé ne pourront plus le lancer.' : ''),
    )) return;
    this.api.deleteRobot(robot.id).subscribe({
      next: () => this.load(),
      error: () => this.error.set('Impossible de supprimer ce robot.'),
    });
  }
}
