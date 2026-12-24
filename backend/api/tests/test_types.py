"""Relecture métier du 2026-12-24 : chaque champ d'étape, et chaque argument d'une
action du pilote IA, a le type annoncé à l'éditeur et au modèle."""
from api import ai_pilot, steps
from api.models import Robot, RobotRun
from .outils import PARCOURS, CasRobot, creer_robot, modal_json, moteur, reseau_ia


class TypesDesChampsDEtapeTests(CasRobot):

    REFUSES = {
        'url nulle': [{'action': 'goto', 'url': None}],
        'url nombre': [{'action': 'goto', 'url': 42}],
        'sélecteur non texte': [{'action': 'click', 'selector': ['#a']}],
        'valeur nombre': [{'action': 'fill', 'selector': '#q', 'value': 12}],
        'touche nulle': [{'action': 'press', 'selector': '#q', 'key': None}],
        'objectif nombre': [{'action': 'ai_task', 'objective': 3}],
        'résultat attendu objet': [{'action': 'ai_task', 'objective': 'o', 'expected_result': {}}],
        'masked texte': [{'action': 'fill', 'selector': '#mdp', 'masked': 'true'}],
        'valeurs en chaîne': [{'action': 'loop_start', 'variable': 'v', 'values': 'A1,B2'},
                              {'action': 'loop_end'}],
        'valeurs non textes': [{'action': 'loop_start', 'variable': 'v', 'values': ['A1', 2]},
                               {'action': 'loop_end'}],
        'variable de boucle nulle': [{'action': 'loop_start', 'variable': None}, {'action': 'loop_end'}],
        'scroll booléen': [{'action': 'scroll', 'y': True}],
    }

    ACCEPTES = [
        PARCOURS,
        [{'action': 'loop_start', 'variable': 'v', 'values': ['A1', 'B2']},
         {'action': 'fill', 'selector': '#q', 'variable': 'v'}, {'action': 'loop_end'}],
        [{'action': 'fill', 'selector': '#mdp', 'masked': True}],
        [{'action': 'press', 'selector': '#q', 'key': 'Enter'}],
        [{'action': 'dialog', 'kind': 'prompt', 'message': 'Nom ?', 'accept': True, 'value': 'x'}],
        [{'action': 'ai_task', 'objective': 'o', 'expected_result': 'r', 'save_as': 'prix'}],
        [{'action': 'scroll', 'x': 0, 'y': 300}],
    ]

    def test_types_refuses(self):
        for nom, parcours in self.REFUSES.items():
            with self.subTest(nom):
                with self.assertRaises(steps.StepError):
                    steps.validate_steps(parcours)

    def test_types_acceptes(self):
        for parcours in self.ACCEPTES:
            with self.subTest(parcours=parcours):
                self.assertIs(steps.validate_steps(parcours), parcours)

    def test_message_sans_la_valeur_saisie(self):
        with self.assertRaises(steps.StepError) as ctx:
            steps.validate_steps([{'action': 'fill', 'selector': '#q', 'value': 987654}])
        self.assertIn('value', str(ctx.exception))
        self.assertNotIn('987654', str(ctx.exception))

    def test_l_api_refuse_un_champ_mal_type(self):
        pk = creer_robot(self.alice)['id']
        r = self.alice.patch(f'/api/robots/{pk}/', {'steps': [{'action': 'goto', 'url': None}]},
                             format='json')
        self.assertEqual(r.status_code, 400)
        self.assertIn('steps', r.json())
        self.assertEqual(Robot.objects.get().steps, PARCOURS)


class TypesDesArgumentsDuPiloteTests(CasRobot):

    URL = '/api/internal/ai-step/'
    PAGE = {'title': 'Boutique', 'url': 'https://exemple.test/', 'text': '',
            'elements': [{'index': 0, 'label': 'Rechercher', 'role': 'textbox', 'type': 'text'},
                         {'index': 1, 'label': 'OK', 'role': 'button'}]}

    def setUp(self):
        super().setUp()
        robot = creer_robot(self.alice)
        self.run = RobotRun.objects.create(robot_id=robot['id'], owner_email='alice@ssolab.local',
                                           owner_sub='sub-alice')

    def _etape(self, reponse):
        reseau_ia(self, modal=[modal_json(reponse)])
        return moteur().post(self.URL, {'run_id': self.run.id, 'objective': 'chercher',
                                        'page': self.PAGE}, format='json')

    def test_arguments_mal_types_refuses(self):
        cas = {
            'valeur nombre': {'tool': 'fill', 'args': {'index': 0, 'value': 12}, 'reasoning': ''},
            'touche nulle': {'tool': 'press', 'args': {'index': 0, 'key': None}, 'reasoning': ''},
            'url liste': {'tool': 'navigate', 'args': {'url': ['https://x.test/']}, 'reasoning': ''},
            'résultat objet': {'tool': 'finish', 'args': {'result': {'prix': 12}}, 'reasoning': ''},
            'index booléen': {'tool': 'click', 'args': {'index': True}, 'reasoning': ''},
        }
        for nom, reponse in cas.items():
            with self.subTest(nom):
                r = self._etape(reponse)
                self.assertEqual(r.status_code, 502)
                self.assertEqual(r.json()['code'], 'ai_bad_response')

    def test_arguments_textes_acceptes(self):
        r = self._etape({'tool': 'fill', 'args': {'index': 0, 'value': 'vis M4'}, 'reasoning': 'ok'})
        self.assertEqual(r.status_code, 200, r.content)
        self.assertEqual(r.json()['args'], {'index': 0, 'value': 'vis M4'})

    def test_validation_directe(self):
        with self.assertRaises(ai_pilot.PilotError):
            ai_pilot.validate_action({'tool': 'fail', 'args': {'reason': 404}}, 2)
        self.assertEqual(
            ai_pilot.validate_action({'tool': 'fail', 'args': {'reason': 'page vide'}}, 2)['args'],
            {'reason': 'page vide'})


class ExecutionJamaisDemarreeTests(CasRobot):
    """Un ticket d'exécution annulé par un nouveau ticket emporte son exécution :
    jamais démarrée, elle ne doit pas rester « en cours » pour toujours."""

    def setUp(self):
        super().setUp()
        self.pk = creer_robot(self.alice)['id']

    def _ticket_d_execution(self):
        return self.alice.post(f'/api/robots/{self.pk}/run-ticket/', {}, format='json').json()

    def test_execution_dont_le_ticket_n_a_pas_servi_retiree(self):
        orpheline = self._ticket_d_execution()['run_id']
        r = self.alice.post(f'/api/robots/{self.pk}/recording-ticket/', {}, format='json')
        self.assertEqual(r.status_code, 201)
        self.assertFalse(RobotRun.objects.filter(pk=orpheline).exists())
        # Le pilote IA ne répond plus pour elle (404 : exécution inconnue).
        r = moteur().post('/api/internal/ai-step/', {'run_id': orpheline, 'objective': 'o',
                                                     'page': {}}, format='json')
        self.assertEqual(r.status_code, 404)

        seconde = self._ticket_d_execution()['run_id']
        troisieme = self._ticket_d_execution()['run_id']
        self.assertEqual(list(RobotRun.objects.values_list('pk', flat=True)), [troisieme])
        self.assertNotEqual(seconde, troisieme)

    def test_execution_demarree_ou_terminee_conservee(self):
        demarree = self._ticket_d_execution()
        self.assertEqual(moteur().post('/api/internal/verify-ticket/', {'token': demarree['ticket']},
                                       format='json').status_code, 200)
        terminee = self._ticket_d_execution()['run_id']
        self.alice.post(f'/api/robots/{self.pk}/runs/{terminee}/result/', {'status': 'success'},
                        format='json')
        self._ticket_d_execution()
        self.assertTrue(RobotRun.objects.filter(pk=demarree['run_id'], status='running').exists())
        self.assertTrue(RobotRun.objects.filter(pk=terminee, status='success').exists())
