/**
 * Mise en place par l'API de l'app, avec le jeton de la personne connectée. Les appels partent de la
 * page (`fetch`), pas de `page.request` : seul le navigateur du conteneur sait joindre le lab.
 */
import { expect, type Page } from '@playwright/test';
import { ouvrir } from './outils';

export interface Reponse<T> { status: number; corps: T }
export type Api = <T = any>(methode: string, chemin: string, donnees?: unknown) => Promise<Reponse<T>>;

/** Ouvre une page et rend de quoi appeler l'API : le jeton est pris dans une requête de la page. */
export async function ouvrirAvecApi(page: Page, chemin: string): Promise<Api> {
  const base = (process.env.ESSAI_API_URL ?? '').replace(/\/$/, '');
  const [requete] = await Promise.all([
    page.waitForRequest((r) => r.url().startsWith(`${base}/api/`) && !!r.headers()['authorization']),
    ouvrir(page, chemin),
  ]);
  const jeton = requete.headers()['authorization'];
  return async (methode, cheminApi, donnees) =>
    page.evaluate(
      async ({ url, methode, jeton, donnees }) => {
        const r = await fetch(url, {
          method: methode,
          headers: { Authorization: jeton, 'Content-Type': 'application/json' },
          body: donnees === undefined ? undefined : JSON.stringify(donnees),
        });
        const texte = await r.text();
        return { status: r.status, corps: texte ? JSON.parse(texte) : null };
      },
      { url: `${base}${cheminApi}`, methode, jeton, donnees },
    );
}

/** Crée par l'API ce dont un test a besoin ; un refus arrête le test avec la réponse du serveur. */
export async function creer<T = any>(api: Api, chemin: string, donnees: unknown): Promise<T> {
  const r = await api<T>('POST', chemin, donnees);
  expect(r.status, `création ${chemin} : ${JSON.stringify(r.corps)}`).toBe(201);
  return r.corps;
}
