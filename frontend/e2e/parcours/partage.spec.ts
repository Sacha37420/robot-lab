/**
 * Partager un robot. Un essai n'a qu'un compte : on vérifie ici les gestes du propriétaire ; ce que
 * voit et peut faire une personne invitée est tenu par backend/api/tests/test_partage.py.
 */
import { expect, test, type Page } from '@playwright/test';
import { creer, ouvrirAvecApi } from './aides';
import { ouvrir, surveiller, unique } from './outils';

const DEPART = 'https://exemple.invalid/';

const carte = (page: Page, nom: string) =>
  page.locator('.robot-card').filter({ has: page.getByRole('heading', { name: nom, exact: true }) });
const fenetre = (page: Page) => page.getByRole('dialog');

test("j'invite une personne, j'ouvre le robot à tout le lab, puis je referme tout", async ({ page }) => {
  const garde = surveiller(page);
  const nom = unique('Partagé');
  const api = await ouvrirAvecApi(page, 'robots');
  await creer(api, '/api/robots/', {
    name: nom, description: '', start_url: DEPART,
    steps: [{ action: 'fill', selector: '#login', value: 'mon-identifiant' }],
  });
  await ouvrir(page, 'robots');
  await carte(page, nom).getByRole('button', { name: 'Partager' }).click();
  await expect(fenetre(page)).toContainText("Personne pour l'instant.");

  await fenetre(page).getByLabel('Email du compte').fill('Invitee@Exemple.invalid');
  await fenetre(page).getByRole('button', { name: 'Inviter' }).click();
  await expect(fenetre(page).locator('.people')).toContainText('invitee@exemple.invalid');

  // Ouvrir à tout le lab se confirme, avec sous les yeux ce que tous pourront lire.
  await fenetre(page).getByRole('button', { name: 'Ouvrir à tout le lab' }).click();
  await expect(fenetre(page).getByText('mon-identifiant')).toBeVisible();
  await fenetre(page).getByRole('button', { name: "Confirmer l'ouverture" }).click();
  await expect(fenetre(page)).toContainText('Tous les membres du lab peuvent lancer ce robot.');
  await fenetre(page).getByRole('button', { name: 'Fermer' }).click();
  await expect(carte(page, nom)).toContainText('Ouvert à tout le lab');
  await expect(carte(page, nom)).toContainText('Partagé avec 1 personne(s)');

  await page.reload();
  await carte(page, nom).getByRole('button', { name: 'Partager' }).click();
  await fenetre(page).getByRole('button', { name: 'Ne plus ouvrir à tout le lab' }).click();
  await expect(fenetre(page)).toContainText("Ce robot n'est pas ouvert à tout le lab.");
  await fenetre(page).getByRole('button', { name: 'Retirer invitee@exemple.invalid' }).click();
  await expect(fenetre(page)).toContainText("Personne pour l'instant.");
  await page.keyboard.press('Escape');
  await expect(fenetre(page)).toHaveCount(0);
  await expect(carte(page, nom)).not.toContainText('Partagé avec');
  await expect(carte(page, nom)).not.toContainText('Ouvert à tout le lab');
  garde.verifier();
});

test('je duplique un robot : la copie est à moi, privée, et vit sa vie', async ({ page }) => {
  const garde = surveiller(page);
  const nom = unique('Modèle');
  const api = await ouvrirAvecApi(page, 'robots');
  await creer(api, '/api/robots/', {
    name: nom, description: 'à copier', start_url: DEPART, steps: [{ action: 'scroll', x: 0, y: 300 }],
  });
  await ouvrir(page, 'robots');
  await carte(page, nom).getByRole('button', { name: 'Dupliquer' }).click();
  const copie = carte(page, `${nom} (copie)`);
  await expect(copie).toContainText('1 étape(s) enregistrée(s)');
  await expect(copie).toContainText('à copier');

  page.once('dialog', (question) => void question.accept());
  await carte(page, nom).getByRole('button', { name: 'Supprimer' }).click();
  await expect(carte(page, nom)).toHaveCount(0);
  await expect(copie).toBeVisible();
  garde.verifier();
});
