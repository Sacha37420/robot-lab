import { Routes } from '@angular/router';
import { HomeComponent } from './pages/home/home.component';
import { ResultsComponent } from './pages/results/results.component';
import { RobotsComponent } from './pages/robots/robots.component';
import { RecordComponent } from './pages/robots/record/record.component';
import { EditComponent } from './pages/robots/edit/edit.component';
import { RunComponent } from './pages/robots/run/run.component';

export const routes: Routes = [
  { path: '',                       component: HomeComponent, pathMatch: 'full' },
  { path: 'robots',                 component: RobotsComponent },
  { path: 'resultats',              component: ResultsComponent },
  { path: 'robots/:id/enregistrer', component: RecordComponent },
  // Le brouillon de l'éditeur n'existe que dans la page : en sortir sans
  // l'enregistrer le perd (et « Lancer un test » jouerait l'ancienne version).
  { path: 'robots/:id/modifier',    component: EditComponent,
    canDeactivate: [(page: EditComponent) => page.peutQuitter()] },
  // Ancienne adresse de la page assistant, devenue l'éditeur : les liens
  // déjà en circulation (favoris) doivent continuer de fonctionner.
  { path: 'robots/:id/assistant',   redirectTo: 'robots/:id/modifier' },
  { path: 'robots/:id/lancer',      component: RunComponent },
  // Ancienne page de saisie des clés Claude/Mistral, retirée (chantier « modal-ia » :
  // l'IA s'active dans oauth-hub) : un favori ramène à l'accueil.
  { path: 'parametrage',            redirectTo: '' },
  { path: '**',                     redirectTo: '' },
];
