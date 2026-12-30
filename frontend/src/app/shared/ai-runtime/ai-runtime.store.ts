import { HttpClient } from '@angular/common/http';
import { Injectable, OnDestroy, computed, inject, signal } from '@angular/core';
import { apiUrl } from '../../core/env';
import { AiRuntime, brokeWhileStarting, broken, canStart, describe, notActivated, usable } from './ai-runtime';

const FAST_MS = 5_000;
const SLOW_MS = 20_000;
const WAKE_EVERY_MS = 10_000;
/** Modal interrompt un démarrage à 10 minutes. */
const START_MAX_MS = 12 * 60_000;

/** Suit l'IA tant que l'écran est ouvert. À fournir par composant (`providers: [AiRuntimeStore]`). */
@Injectable()
export class AiRuntimeStore implements OnDestroy {
  private http = inject(HttpClient);
  private url = `${apiUrl()}/api/ai-runtime/`;
  private timer?: ReturnType<typeof setTimeout>;
  private watching = false;
  private startedAt = 0;
  private wokenAt = 0;
  private errorBefore: string | null = null;

  readonly runtime = signal<AiRuntime | null>(null);
  /** Démarrage demandé par la personne, pas encore abouti. */
  readonly starting = signal(false);
  /** Une demande est partie et l'IA tarde à répondre. */
  readonly awaiting = signal(false);
  /** Le démarrage demandé a échoué : corps `ai_*`, ou phrase. */
  readonly startError = signal<unknown>(null);
  readonly startNote = signal<string | null>(null);

  readonly usable = computed(() => usable(this.runtime()));
  readonly notActivated = computed(() => notActivated(this.runtime()));
  readonly canStart = computed(() => !this.starting() && canStart(this.runtime()));
  readonly view = computed(() => describe(this.runtime(), this.starting(), this.awaiting()));

  watch(): void {
    if (this.watching) return;
    this.watching = true;
    this.read();
  }

  unwatch(): void {
    this.watching = false;
    this.starting.set(false);
    clearTimeout(this.timer);
  }

  ngOnDestroy(): void {
    this.unwatch();
  }

  /** Allume l'IA (elle consomme alors le crédit de la personne) et suit son démarrage. */
  start(): void {
    if (this.starting()) return;
    this.startError.set(null);
    this.startNote.set(null);
    this.errorBefore = this.runtime()?.error ?? null;
    this.startedAt = Date.now();
    this.wokenAt = 0;
    this.starting.set(true);
    this.watching = true;
    this.read();
  }

  /** `true` : relire tout de suite, le dernier relevé date d'avant l'extinction. */
  setAwaiting(on: boolean): void {
    if (this.awaiting() === on) return;
    this.awaiting.set(on);
    if (on && this.watching) this.read();
  }

  cancelStart(): void {
    this.starting.set(false);
  }

  private read(): void {
    clearTimeout(this.timer);
    this.http.get<AiRuntime>(this.url).subscribe({
      next: (r) => this.received(r),
      error: () => this.received({ provider: null, state: null, phase: null, since: null, error: null,
        error_code: 'unavailable', refreshing: false, now: new Date().toISOString() }),
    });
  }

  private received(r: AiRuntime): void {
    if (!this.watching) return;
    this.runtime.set(r);
    if (this.starting()) {
      const age = Date.now() - this.startedAt;
      if (usable(r) || notActivated(r)) this.starting.set(false);
      else if (brokeWhileStarting(r, this.errorBefore, age) || age > START_MAX_MS) {
        this.starting.set(false);
        this.startNote.set(broken(r) ? "Le démarrage a échoué. Vous pouvez réessayer."
          : "L'IA n'a pas démarré après 12 minutes. Réessayez plus tard.");
      } else this.wake();
    }
    const settled = !this.starting() && !this.awaiting() && (usable(r) || notActivated(r) || canStart(r));
    this.timer = setTimeout(() => this.read(), settled ? SLOW_MS : FAST_MS);
  }

  /** Répété : sans demande en attente, Modal peut abandonner le démarrage. */
  private wake(): void {
    if (Date.now() - this.wokenAt < WAKE_EVERY_MS) return;
    this.wokenAt = Date.now();
    this.http.post(this.url, {}).subscribe({
      error: (err) => {
        if (!this.starting()) return;
        this.starting.set(false);
        this.startError.set(err);
      },
    });
  }
}
