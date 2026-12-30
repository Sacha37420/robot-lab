"""Étapes qui produisent un fichier : ce qui est accepté, qui paie, ce que rend l'IA."""
import json

from api.models import RobotRun
from api.steps import StepError, loop_issues, needs_ai, schema_payload, validate_steps

from .outils import CasRobot, Rep, creer_robot, modal_json, moteur, reseau_ia

URL = '/api/internal/write-file/'
PAGE = {'title': 'Annonces', 'url': 'https://exemple.test/', 'text': 'Vélo 120 €'}
ECRIRE = {'action': 'write_file', 'instruction': 'Résume', 'filename': 'note', 'format': 'md'}
LIGNE = {'action': 'add_row', 'filename': 'prix.csv', 'columns': ['prix']}
LIRE = {'action': 'extract', 'selector': '#p', 'attribute': 'text', 'save_as': 'prix'}


def texte(contenu, fin='stop'):
    return Rep(200, {'choices': [{'message': {'role': 'assistant', 'content': contenu}, 'finish_reason': fin}]})


class EtapesFichierTests(CasRobot):

    def test_etapes_valides(self):
        validate_steps([LIRE, ECRIRE, {**ECRIRE, 'append': True}, LIGNE])

    def test_etapes_refusees(self):
        for etape in ({**ECRIRE, 'format': 'exe'}, {**ECRIRE, 'format': 3}, {**ECRIRE, 'instruction': ' '},
                      {**ECRIRE, 'filename': ''}, {**ECRIRE, 'filename': 'a' * 201},
                      {**ECRIRE, 'format': 'csv', 'append': True}, {**LIGNE, 'columns': []},
                      {**LIGNE, 'columns': ['prix', 'prix']}, {**LIGNE, 'columns': ['le prix']},
                      {**LIGNE, 'columns': 'prix'}, {**LIGNE, 'columns': [f'c{i}' for i in range(31)]}):
            with self.assertRaises(StepError, msg=etape):
                validate_steps([etape])

    def test_donnee_jamais_recuperee_signalee(self):
        self.assertEqual(loop_issues([LIRE, LIGNE, {**ECRIRE, 'filename': 'note {{prix}}'}]), [])
        self.assertIn('« prix »', loop_issues([LIGNE])[0])
        self.assertIn('{{prix}}', loop_issues([{**ECRIRE, 'instruction': 'écris {{prix}}'}])[0])
        boucle = [{'action': 'loop_start', 'variable': 'ville', 'values': ['a']},
                  {**LIGNE, 'columns': ['ville']}, {'action': 'loop_end'}]
        self.assertEqual(loop_issues(boucle), [])

    def test_ia_demandee_seulement_quand_elle_sert(self):
        self.assertTrue(needs_ai([ECRIRE]))
        self.assertFalse(needs_ai([LIRE, LIGNE]))
        robot = creer_robot(self.alice, steps=[ECRIRE])
        self.assertIs(robot['needs_ai'], True)

    def test_vocabulaire_de_l_editeur(self):
        champs = {a['action']: a for a in schema_payload()['actions']}
        self.assertTrue(champs['write_file']['addable'] and champs['add_row']['addable'])
        choix = next(f for f in champs['write_file']['fields'] if f['name'] == 'format')
        self.assertEqual((choix['type'], choix['options'][0]['value']), ('choice', 'md'))


class ContenuParIaTests(CasRobot):

    def setUp(self):
        super().setUp()
        robot = creer_robot(self.alice)
        self.run_id = self.alice.post(f"/api/robots/{robot['id']}/run-ticket/").json()['run_id']

    def ecrire(self, c=None, **corps):
        return (c or moteur()).post(URL, {
            'run_id': self.run_id, 'instruction': 'Résume', 'format': 'md', 'page': PAGE, **corps,
        }, format='json')

    def test_page_et_donnees_transmises_paye_par_le_lanceur(self):
        reseau = reseau_ia(self, modal=[texte('<think>hum</think>\n```markdown\n# Vélo\n```')])
        r = self.ecrire(data={'ville': 'Lyon'}, previous='déjà écrit')
        self.assertEqual((r.status_code, r.json()), (200, {'content': '# Vélo'}), r.content)
        self.assertEqual(reseau.vers('hub')[0][2]['json']['on_behalf_of'], 'sub-alice')
        envoye = json.dumps(reseau.vers('modal')[0][2]['json'], ensure_ascii=False)
        for attendu in ('Résume', 'Vélo 120 €', 'ville : Lyon', 'déjà écrit'):
            self.assertIn(attendu, envoye)

    def test_tableau(self):
        reseau_ia(self, modal=[modal_json({'columns': ['objet', 'prix'], 'rows': [['Vélo', '120'], ['Lampe']]})])
        self.assertEqual(self.ecrire(format='csv').json(),
                         {'columns': ['objet', 'prix'], 'rows': [['Vélo', '120'], ['Lampe', '']]})

    def test_json_relu(self):
        reseau_ia(self, modal=[texte('```json\n{"prix":120}\n```')])
        self.assertEqual(json.loads(self.ecrire(format='json').json()['content']), {'prix': 120})

    def test_reponse_inutilisable_dite_clairement(self):
        for format_, reponse, mot in (
            ('md', texte('début', 'length'), 'trop long'), ('md', texte('<think>a</think>'), "n'a rien écrit"),
            ('json', texte('voici'), 'JSON'), ('csv', modal_json({'columns': ['a'], 'rows': [['1', '2']]}), 'colonnes'),
        ):
            reseau_ia(self, modal=[reponse])
            r = self.ecrire(format=format_)
            self.assertEqual((r.status_code, r.json()['code']), (502, 'ai_bad_response'), format_)
            self.assertIn(mot, r.json()['detail'])

    def test_refus_sans_appeler_l_ia(self):
        self.assertEqual(self.ecrire(moteur(None)).status_code, 403)
        self.assertEqual(self.ecrire(self.alice).status_code, 403)
        for corps in ({'format': 'exe'}, {'format': []}, {'instruction': ' '}, {'page': 'x'}, {'data': [1]},
                      {'previous': 3}, {'run_id': 'x'}):
            self.assertEqual(self.ecrire(**corps).status_code, 400, corps)
        RobotRun.objects.filter(pk=self.run_id).update(status='stopped')
        self.assertEqual(self.ecrire().status_code, 409)
