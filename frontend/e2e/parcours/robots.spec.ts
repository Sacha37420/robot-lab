/**
 * Robots de navigation : on décrit un parcours, le robot le rejoue. Aucun site n'est ouvert ici : les
 * adresses en `.invalid` sont réservées et n'existent nulle part.
 */
import { expect, test, type Page } from '@playwright/test';
import { creer, ouvrirAvecApi } from './aides';
import { ouvrir, surveiller, unique } from './outils';

const DEPART = 'https://exemple.invalid/';

const carte = (page: Page, nom: string) =>
  page.locator('.robot-card').filter({ has: page.getByRole('heading', { name: nom, exact: true }) });
const etapes = (page: Page) => page.locator('ol.steps > li .step-summary');
const enregistrer = (page: Page) => page.getByRole('button', { name: 'Enregistrer', exact: true });

async function ajouterEtape(page: Page, libelle: string): Promise<void> {
  await page.getByLabel('Ajouter une étape').selectOption({ label: libelle });
}

test('je crée un robot, je compose son parcours, et je le retrouve dans le même ordre', async ({ page }) => {
  const garde = surveiller(page);
  const nom = unique('Relevé');
  await ouvrir(page, 'robots');
  await page.getByRole('button', { name: '+ Nouveau robot' }).click();
  await page.getByLabel('Nom', { exact: true }).fill(nom);
  await page.getByLabel('Description', { exact: true }).fill('Relève les horaires');
  await page.getByLabel('URL de départ').fill(DEPART);
  await enregistrer(page).click();
  await expect(carte(page, nom)).toContainText('Parcours non enregistré');
  await expect(carte(page, nom).getByRole('link', { name: 'Lancer' })).toHaveCount(0);

  await carte(page, nom).getByRole('link', { name: 'Modifier le parcours' }).click();
  await expect(page.getByRole('heading', { name: `Modifier — ${nom}` })).toBeVisible();
  await ajouterEtape(page, 'Faire défiler la page');
  await page.getByLabel('Défilement vertical (px)').fill('600');
  await ajouterEtape(page, 'Ouvrir une adresse');
  await page.getByLabel('Adresse à ouvrir').fill(`${DEPART}horaires`);
  await ajouterEtape(page, 'Ouvrir une adresse');
  await page.getByLabel('Adresse à ouvrir').fill(`${DEPART}erreur`);
  await expect(page.getByText('modifications non enregistrées')).toBeVisible();

  await page.getByRole('button', { name: "Supprimer l'étape 3" }).click();
  await page.getByRole('button', { name: "Monter l'étape 2" }).click();
  const attendu = [`Ouvrir ${DEPART}horaires`, "Faire défiler jusqu'à 600 px"];
  await expect(etapes(page)).toHaveText(attendu);
  await enregistrer(page).click();
  await expect(page.getByText('Enregistré.', { exact: true })).toBeVisible();

  await page.reload();
  await expect(etapes(page)).toHaveText(attendu);
  await ouvrir(page, 'robots');
  await expect(carte(page, nom)).toContainText('2 étape(s) enregistrée(s)');
  await expect(carte(page, nom)).toContainText('Relève les horaires');
  await expect(carte(page, nom).getByRole('link', { name: 'Lancer' })).toBeVisible();
  garde.verifier();
});

test("un robot ne peut pas viser le réseau interne : je corrige l'adresse et il est créé", async ({ page }) => {
  const garde = surveiller(page);
  const nom = unique('Interne');
  await ouvrir(page, 'robots');
  await page.getByRole('button', { name: '+ Nouveau robot' }).click();
  await enregistrer(page).click();
  await expect(page.getByText("Le nom et l'URL de départ sont obligatoires.")).toBeVisible();

  await page.getByLabel('Nom', { exact: true }).fill(nom);
  await page.getByLabel('URL de départ').fill('http://192.168.1.1/');
  await enregistrer(page).click();
  await expect(page.locator('.form-card .error')).toContainText('Adresse IP interne');
  await expect(carte(page, nom)).toHaveCount(0);

  await page.getByLabel('URL de départ').fill(DEPART);
  await enregistrer(page).click();
  await expect(carte(page, nom)).toBeVisible();
  await page.reload();
  await expect(carte(page, nom)).toContainText(DEPART);
  garde.verifier();
});

test('une boucle sans valeurs me prévient, et je la complète', async ({ page }) => {
  const garde = surveiller(page);
  const api = await ouvrirAvecApi(page, 'robots');
  const robot = await creer(api, '/api/robots/', { name: unique('Boucle'), description: '', start_url: DEPART });
  await ouvrir(page, `robots/${robot.id}/modifier`);
  await ajouterEtape(page, 'Début de boucle');
  // Frappe réelle, lettre par lettre : le champ devenait une liste dès la première.
  await page.getByLabel(/^Variable \(boucler dessus\)/).pressSequentially('reference');
  await expect(etapes(page)).toHaveText(['Début de boucle sur « reference »']);
  await ajouterEtape(page, 'Ouvrir une adresse');
  await page.getByLabel('Adresse à ouvrir').fill(DEPART);
  await ajouterEtape(page, 'Fin de boucle');
  await enregistrer(page).click();
  await expect(page.getByText('Enregistré.', { exact: true })).toBeVisible();

  const avertissement = page.getByText('la boucle sur « reference » n\'a aucune valeur');
  await expect(avertissement).toBeVisible();
  const valeurs = page.locator('.variables').getByLabel(/reference — \d+ valeur/);
  await valeurs.fill('A-100\nB-200');
  await expect(page.getByText('reference — 2 valeur(s)')).toBeVisible();
  await enregistrer(page).click();
  await expect(page.getByText('Enregistré.', { exact: true })).toBeVisible();
  await expect(avertissement).toHaveCount(0);

  // Une boucle qu'on ne referme pas n'est pas enregistrée.
  await page.getByRole('button', { name: "Supprimer l'étape 3" }).click();
  await enregistrer(page).click();
  await expect(page.getByText('1 boucle(s) ouverte(s) sans loop_end.')).toBeVisible();
  await page.getByRole('button', { name: 'Annuler', exact: true }).click();
  await expect(page.locator('ol.steps > li')).toHaveCount(3);

  await page.reload();
  await expect(valeurs).toHaveValue('A-100\nB-200');
  await expect(page.locator('ol.steps > li')).toHaveCount(3);
  await expect(avertissement).toHaveCount(0);
  garde.verifier();
});

test("je lance un robot vers une adresse introuvable : il s'arrête et me dit pourquoi", async ({ page }) => {
  const garde = surveiller(page);
  const api = await ouvrirAvecApi(page, 'robots');
  const robot = await creer(api, '/api/robots/', { name: unique('Lancement'), description: '', start_url: DEPART });
  const pose = await api('PATCH', `/api/robots/${robot.id}/`, { steps: [{ action: 'scroll', x: 0, y: 300 }] });
  expect(pose.status, JSON.stringify(pose.corps)).toBe(200);

  await ouvrir(page, `robots/${robot.id}/lancer`);
  await expect(page.getByText('1 étape(s) au parcours.')).toBeVisible();
  // Le refus vient du moteur du robot, par sa WebSocket : le billet a donc été accepté.
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/result/') && r.ok(), { timeout: 25_000 }),
    page.getByRole('button', { name: 'Lancer le robot' }).click(),
  ]);
  await expect(page.locator('.page-run > .error')).toContainText('URL de départ refusée');

  await ouvrir(page, `robots/${robot.id}/modifier`);
  await expect(page.getByText('Dernier test — Erreur')).toBeVisible();
  await expect(page.locator('.last-run-message')).toContainText('URL de départ refusée');
  await expect(page.locator('.last-run-message')).toContainText('exemple.invalid');
  garde.verifier();
});

test('je ne perds pas un parcours en cours de modification, et je peux supprimer un robot', async ({ page }) => {
  const garde = surveiller(page);
  const api = await ouvrirAvecApi(page, 'robots');
  const nom = unique('Brouillon');
  const robot = await creer(api, '/api/robots/', { name: nom, description: '', start_url: DEPART });
  await ouvrir(page, `robots/${robot.id}/modifier`);
  await ajouterEtape(page, 'Faire défiler la page');
  await page.getByLabel('Défilement vertical (px)').fill('250');

  page.once('dialog', (question) => {
    expect(question.message()).toContain('ne sont pas enregistrées');
    void question.dismiss();
  });
  await page.getByRole('link', { name: '← Retour' }).click();
  await expect(etapes(page)).toHaveText(["Faire défiler jusqu'à 250 px"]);
  await enregistrer(page).click();
  await expect(page.getByText('Enregistré.', { exact: true })).toBeVisible();

  // Enregistré : on sort sans question. Supprimer en demande une.
  await page.getByRole('link', { name: '← Retour' }).click();
  await expect(carte(page, nom)).toContainText('1 étape(s) enregistrée(s)');
  page.once('dialog', (question) => {
    expect(question.message()).toContain(nom);
    void question.accept();
  });
  await carte(page, nom).getByRole('button', { name: 'Supprimer' }).click();
  await expect(carte(page, nom)).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('button', { name: '+ Nouveau robot' })).toBeVisible();
  await expect(page.getByText('Chargement…')).toHaveCount(0);
  await expect(carte(page, nom)).toHaveCount(0);
  garde.verifier();
});

test("je fais écrire un fichier et remplir un tableau, et l'exécution est dans Résultats", async ({ page }) => {
  const garde = surveiller(page);
  const api = await ouvrirAvecApi(page, 'robots');
  const nom = unique('Fichiers');
  const robot = await creer(api, '/api/robots/', { name: nom, description: '', start_url: DEPART });
  const pose = await api('PATCH', `/api/robots/${robot.id}/`, {
    steps: [{ action: 'extract', selector: 'h1', attribute: 'text', save_as: 'titre' }],
  });
  expect(pose.status, JSON.stringify(pose.corps)).toBe(200);

  await ouvrir(page, `robots/${robot.id}/modifier`);
  await ajouterEtape(page, 'Ajouter une ligne à un tableau');
  await page.getByLabel('Nom du fichier').fill('titres');
  await page.locator('.data-names').getByRole('button', { name: 'titre' }).click();
  // Placée avant la donnée qu'elle utilise, la colonne resterait vide : l'app le dit.
  await page.getByRole('button', { name: "Monter l'étape 2" }).click();
  await enregistrer(page).click();
  const avertissement = page.getByText('la colonne « titre » resterait vide');
  await expect(avertissement).toBeVisible();
  await page.getByRole('button', { name: "Descendre l'étape 1" }).click();
  await enregistrer(page).click();
  await expect(avertissement).toHaveCount(0);

  // Sans IA dans le parcours, le robot se lance tout de suite ; il s'arrête sur l'adresse introuvable.
  await ouvrir(page, `robots/${robot.id}/lancer`);
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/result/') && r.ok(), { timeout: 25_000 }),
    page.getByRole('button', { name: 'Lancer le robot' }).click(),
  ]);
  await page.getByRole('link', { name: 'Résultats' }).first().click();
  const execution = page.locator('article').filter({ has: page.getByRole('heading', { name: nom, exact: true }) });
  await expect(execution).toContainText('Aucun fichier.');
  await expect(execution).toContainText('URL de départ refusée');

  await ouvrir(page, `robots/${robot.id}/modifier`);
  await ajouterEtape(page, "Écrire un fichier avec l'IA");
  await page.getByLabel(/^Consigne donnée à l'IA/).fill('Résume la page');
  await page.getByLabel('Nom du fichier').fill('resume');
  await page.getByLabel('Format du fichier').selectOption({ label: 'Texte simple (.txt)' });
  await enregistrer(page).click();
  await expect(page.getByText('Enregistré.', { exact: true })).toBeVisible();
  await page.reload();
  await expect(etapes(page).nth(2)).toHaveText('Écrire « resume » : Résume la page');
  garde.verifier();
});
