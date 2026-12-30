import {
  AfterViewInit, Component, ElementRef, EventEmitter, Input, OnInit, Output, ViewChild, inject, signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService, Robot, RobotSharing } from '../../../core/api.service';

/** Ce qu'une personne à qui l'on partage le robot pourra lire : les adresses ouvertes, les
 *  valeurs saisies à l'enregistrement, celles des boucles et des variables, les consignes données à l'IA. */
export function exposedValues(robot: Robot): string[] {
  const values: string[] = [];
  for (const step of robot.steps) {
    if (step.url) values.push(step.url);
    if (step.value) values.push(step.value);
    if (step.objective) values.push(step.objective);
    if (step.expected_result) values.push(step.expected_result);
    values.push(...(step.values ?? []));
  }
  for (const list of Object.values(robot.variables ?? {})) values.push(...list);
  return [...new Set(values)];
}

/** Fenêtre « Partager » : ouverture à tout le lab et invitations par email.
 *  Chaque geste est enregistré aussitôt. */
@Component({
  selector: 'app-share',
  standalone: true,
  imports: [FormsModule],
  templateUrl: './share.component.html',
  styleUrl: './share.component.scss',
})
export class ShareComponent implements OnInit, AfterViewInit {
  private api = inject(ApiService);

  @Input({ required: true }) robot!: Robot;
  /** Faux : la personne n'édite plus de robots, elle peut seulement refermer. */
  @Input() canShare = true;
  @Output() closed = new EventEmitter<void>();

  @ViewChild('dlg') private dlg!: ElementRef<HTMLDialogElement>;

  sharing = signal<RobotSharing | null>(null);
  error = signal<string | null>(null);
  busy = signal(false);
  /** Ouvrir à tout le lab se confirme, valeurs exposées sous les yeux. */
  confirmingLab = signal(false);
  email = '';
  exposed: string[] = [];

  ngOnInit(): void {
    this.exposed = exposedValues(this.robot);
    this.api.getSharing(this.robot.id).subscribe({
      next: (sharing) => this.sharing.set(sharing),
      error: () => this.error.set('Impossible de charger les partages de ce robot.'),
    });
  }

  ngAfterViewInit(): void {
    this.dlg.nativeElement.showModal();
  }

  close(): void {
    this.dlg.nativeElement.close();
  }

  setVisibility(visibility: 'private' | 'lab'): void {
    this.confirmingLab.set(false);
    this.start();
    this.api.setVisibility(this.robot.id, visibility).subscribe({
      next: (sharing) => this.done(sharing),
      error: (err) => this.fail(err, "La visibilité n'a pas été changée."),
    });
  }

  invite(): void {
    const email = this.email.trim();
    if (!email || this.busy()) return;
    this.start();
    this.api.addShare(this.robot.id, email).subscribe({
      next: (sharing) => { this.email = ''; this.done(sharing); },
      error: (err) => this.fail(err, "L'invitation n'a pas été enregistrée."),
    });
  }

  remove(shareId: number): void {
    this.start();
    this.api.removeShare(this.robot.id, shareId).subscribe({
      next: () => {
        const sharing = this.sharing();
        if (sharing) this.done({ ...sharing, shares: sharing.shares.filter((s) => s.id !== shareId) });
      },
      error: (err) => this.fail(err, "L'invitation n'a pas été retirée."),
    });
  }

  private start(): void {
    this.busy.set(true);
    this.error.set(null);
  }

  private done(sharing: RobotSharing): void {
    this.busy.set(false);
    this.sharing.set(sharing);
  }

  private fail(err: { error?: { email?: string[]; detail?: string } }, fallback: string): void {
    this.busy.set(false);
    this.error.set(err?.error?.email?.[0] ?? err?.error?.detail ?? fallback);
  }
}
