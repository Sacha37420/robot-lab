"""Lot 13 — fichiers des exécutions gardés dans Storage. `requests` est simulé dans
`api.storage_client` : faux storage en mémoire, qui rend les statuts du vrai."""
import os
from unittest import mock
from urllib.parse import unquote

import requests
from django.test import override_settings

from api import storage_client
from api.models import Robot, RobotRun, RunFile

from .outils import CasRobot, client, creer_robot

RACINE = 'http://storage-backend:8000/api/files/'


class Reponse:
    def __init__(self, status, contenu=b''):
        self.status_code, self.contenu = status, contenu
        self.headers = {'Content-Length': str(len(contenu))}

    def iter_content(self, taille):
        yield from (self.contenu[i:i + 3] for i in range(0, len(self.contenu), 3))


class FauxStorage:
    """Un espace par personne ; `panne` : statut ou exception rendus à tout appel."""

    def __init__(self):
        self.fichiers, self.appels, self.panne = {}, [], None

    def __call__(self, methode, url, **kw):
        self.appels.append((methode, url, kw))
        if isinstance(self.panne, Exception):
            raise self.panne
        if self.panne:
            return Reponse(self.panne)
        assert url.startswith(RACINE), url
        espace, _, reste = url[len(RACINE):].partition('/')
        if methode == 'POST':
            _, source, _ = kw['files']['file']
            self.fichiers[espace, kw['data']['relative_path']] = source.read()
            return Reponse(201)
        cle = espace, unquote(reste.removeprefix('content/'))
        if cle not in self.fichiers:
            return Reponse(404)
        if methode == 'DELETE':
            del self.fichiers[cle]
            return Reponse(204)
        return Reponse(200, self.fichiers[cle])


@override_settings(STORAGE_API_URL='http://storage-backend:8000')
class ResultatsTests(CasRobot):

    def setUp(self):
        super().setUp()
        self.storage = FauxStorage()
        p = mock.patch.object(storage_client.requests, 'request', side_effect=self.storage)
        p.start()
        self.addCleanup(p.stop)
        self.robot = Robot.objects.get(pk=creer_robot(self.alice, name='Relevé des prix')['id'])
        self.run = self._run('alice')

    def _run(self, uid):
        return RobotRun.objects.create(robot=self.robot, owner_email=f'{uid}@ssolab.local')

    def _poser(self, nom, contenu=b'contenu', run=None):
        dossier = os.path.join(self.downloads, str((run or self.run).id))
        os.makedirs(dossier, exist_ok=True)
        chemin = os.path.join(dossier, nom)
        with open(chemin, 'wb') as f:
            f.write(contenu)
        return chemin

    def _garder(self, nom, c=None, run=None, **corps):
        return (c or self.alice).post(f'/api/runs/{(run or self.run).id}/files/',
                                      {'name': nom, **corps}, format='json')

    def test_range_dans_l_espace_du_lanceur_puis_relu_et_supprime(self):
        chemin = self._poser('été n°1 #2.csv', b'a;b\n1;2\n')
        r = self._garder('été n°1 #2.csv', origin='table')
        self.assertEqual(r.status_code, 201, r.content)
        fichier = r.json()
        self.assertRegex(fichier['path'],
                         rf'^robot-lab/releve-des-prix/\d{{4}}-\d\d-\d\d_\d\dh\d\d-{self.run.id}/été n°1 #2\.csv$')
        self.assertEqual((fichier['size'], fichier['origin']), (8, 'table'))
        self.assertEqual(self.storage.fichiers, {('alice', fichier['path']): b'a;b\n1;2\n'})
        self.assertFalse(os.path.exists(chemin))

        contenu = self.alice.get(f"/api/run-files/{fichier['id']}/content/")
        self.assertEqual(b''.join(contenu.streaming_content), b'a;b\n1;2\n')
        self.assertEqual(contenu['Content-Type'], 'application/octet-stream')
        self.assertTrue(contenu['Content-Disposition'].startswith('attachment;'))
        self.assertEqual(contenu['Content-Length'], '8')

        self.assertEqual(self.alice.delete(f"/api/run-files/{fichier['id']}/").status_code, 204)
        self.assertEqual((self.storage.fichiers, RunFile.objects.count()), ({}, 0))

    def test_le_jeton_transmis_est_celui_de_la_personne(self):
        self._poser('a.txt')
        self._garder('a.txt')
        (_, _, kw), = self.storage.appels
        self.assertEqual(kw['headers'], {'Authorization': self.alice._credentials['HTTP_AUTHORIZATION']})
        self.assertFalse(kw['allow_redirects'])

    def test_robot_partage_chacun_ses_fichiers(self):
        Robot.objects.filter(pk=self.robot.pk).update(visibility='lab')
        run = self._run('bob')
        self._poser('b.txt', run=run)
        fichier = self._garder('b.txt', self.bob, run).json()
        self.assertEqual([k[0] for k in self.storage.fichiers], ['bob'])
        # Alice possède le robot, pas ce que Bob en a rapporté.
        self.assertEqual([x['id'] for x in self.alice.get('/api/runs/').json()['runs']], [self.run.id])
        for r in (self.alice.get(f"/api/run-files/{fichier['id']}/content/"),
                  self.alice.delete(f"/api/run-files/{fichier['id']}/"),
                  self._garder('b.txt', run=run)):
            self.assertEqual(r.status_code, 404)
        self.assertEqual(len(self.storage.fichiers), 1)

    def test_demande_repetee_un_seul_fichier(self):
        self._poser('a.txt')
        premier = self._garder('a.txt')
        second = self._garder('a.txt')
        self.assertEqual((second.status_code, second.json()), (201, premier.json()))
        self.assertEqual(len(self.storage.appels), 1)

    def test_storage_en_panne_ou_qui_refuse_le_fichier_attend(self):
        chemin = self._poser('a.txt')
        for panne, code, statut in (
            (requests.ConnectionError(RACINE + 'alice/'), 'storage_down', 502),
            (503, 'storage_down', 502), (401, 'storage_refused', 502), (403, 'storage_refused', 502),
            (404, 'storage_refused', 502), (302, 'storage_refused', 502),
        ):
            with self.subTest(panne=panne):
                self.storage.panne = panne
                r = self._garder('a.txt')
                self.assertEqual((r.status_code, r.json()['code']), (statut, code))
                self.assertNotIn('storage-backend', r.content.decode())
        self.assertTrue(os.path.exists(chemin))
        self.assertEqual(RunFile.objects.count(), 0)
        run, = self.alice.get('/api/runs/').json()['runs']
        self.assertEqual(run['pending'], [{'name': 'a.txt', 'size': 7}])
        # Toujours récupérable directement ; et rangé quand Storage revient.
        self.storage.panne = None
        self.assertEqual(self._garder('a.txt').status_code, 201)
        run, = self.alice.get('/api/runs/').json()['runs']
        self.assertEqual((run['pending'], [f['name'] for f in run['files']]), ([], ['a.txt']))

    def test_trop_gros_refuse_sans_appeler_storage(self):
        self._poser('gros.bin', b'x' * 11)
        with override_settings(ROBOT_FILE_MAX_BYTES=10):
            r = self._garder('gros.bin')
        self.assertEqual((r.status_code, r.json()['code'], self.storage.appels), (413, 'too_big', []))

    def test_noms_hostiles_et_fichier_en_cours_d_ecriture(self):
        self._poser('.partiel-1')
        for nom in ('../x', '/etc/passwd', '.partiel-1', 'x' * 5000, 'absent.txt'):
            with self.subTest(nom=nom[:20]):
                self.assertEqual(self._garder(nom).status_code, 404)
        for nom in ('', None, 3, ['a'], 'a\x00b'):
            with self.subTest(nom=nom):
                self.assertEqual(self._garder(nom).status_code, 400)
        self.assertEqual(self.storage.appels, [])
        self.assertEqual(self.alice.get('/api/runs/').json()['runs'][0]['pending'], [])

    def test_origine_inconnue_laissee_vide(self):
        self._poser('a.txt')
        self.assertEqual(self._garder('a.txt', origin={'x': 1}).status_code, 201)
        self.assertEqual(RunFile.objects.get().origin, '')

    def test_fichier_efface_depuis_storage(self):
        self._poser('a.txt')
        pk = self._garder('a.txt').json()['id']
        self.storage.fichiers.clear()
        r = self.alice.get(f'/api/run-files/{pk}/content/')
        self.assertEqual((r.status_code, r.json()['code']), (404, 'gone'))
        self.assertEqual(self.alice.delete(f'/api/run-files/{pk}/').status_code, 204)

    def test_suppression_refusee_par_storage_garde_la_ligne(self):
        self._poser('a.txt')
        pk = self._garder('a.txt').json()['id']
        self.storage.panne = 500
        self.assertEqual(self.alice.delete(f'/api/run-files/{pk}/').status_code, 502)
        self.assertEqual(RunFile.objects.count(), 1)

    def test_liste_par_pages(self):
        ids = [self.run.id] + [self._run('alice').id for _ in range(21)]
        r = self.alice.get('/api/runs/').json()
        self.assertEqual(([x['id'] for x in r['runs']], r['more']), (ids[:1:-1], True))
        r = self.alice.get(f"/api/runs/?before={r['runs'][-1]['id']}").json()
        self.assertEqual(([x['id'] for x in r['runs']], r['more']), (ids[1::-1], False))
        self.assertEqual(r['runs'][0]['robot_name'], 'Relevé des prix')
        self.assertEqual(self.alice.get('/api/runs/?before=²').status_code, 200)

    def test_un_groupe_non_editeur_garde_aussi_ses_fichiers(self):
        with override_settings(KEYCLOAK_REQUIRED_GROUPS='developers,famille'):
            zoe = client('zoe', groups=['famille'])
            run = self._run('zoe')
            self._poser('z.txt', run=run)
            self.assertEqual(self._garder('z.txt', zoe, run).status_code, 201)
