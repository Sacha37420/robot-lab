import secrets

from django.db import models
from django.utils import timezone

# Durée pendant laquelle un enregistrement ouvert peut demander de l'aide à l'IA.
RECORDING_AI_SECONDS = 2 * 3600
TICKET_TTL_SECONDS = 30


class Robot(models.Model):
    """Un robot de navigation : identité + parcours enregistré.

    `steps` est une liste d'étapes structurées (`{action, selector, value, ...}`),
    capturée par le service `engine/` puis persistée par le frontend via un PATCH
    authentifié classique — `engine/` lui-même n'a aucun droit d'écriture en base.
    """

    VISIBILITY_PRIVATE = 'private'
    VISIBILITY_LAB = 'lab'
    VISIBILITY_CHOICES = [(VISIBILITY_PRIVATE, 'Privé'), (VISIBILITY_LAB, 'Tout le lab')]

    owner_email = models.EmailField()
    # Nom montré aux personnes à qui le robot est partagé, à la place de l'email
    # du propriétaire. Vide pour un robot antérieur au partage : posé au partage.
    owner_name = models.CharField(max_length=150, blank=True, default='')
    # 'lab' : tout compte admis dans l'app peut voir et lancer le robot (api/access.py).
    visibility = models.CharField(
        max_length=10, choices=VISIBILITY_CHOICES, default=VISIBILITY_PRIVATE,
    )
    name = models.CharField(max_length=150)
    description = models.TextField(blank=True)
    start_url = models.URLField()
    steps = models.JSONField(default=list, blank=True)
    # Valeurs des variables sur lesquelles les boucles itèrent
    # ({'reference': ['A1', 'B2']}), introduites par l'assistant IA du Lot 3.
    variables = models.JSONField(default=dict, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = 'robots'
        ordering = ['-updated_at']

    def __str__(self) -> str:
        return self.name

    def last_run_of(self, email):
        """Dernier test terminé, lancé par cette personne — un robot partagé a
        plusieurs lanceurs, et un journal ne concerne que le sien."""
        return self.runs.filter(owner_email=email).exclude(status='running').first()


class RobotShare(models.Model):
    """Droit de voir et de lancer un robot, donné à une personne désignée par son
    email (en minuscules). Elle n'a pas besoin de s'être déjà connectée."""

    robot = models.ForeignKey(Robot, on_delete=models.CASCADE, related_name='shares')
    email = models.EmailField(max_length=254, db_index=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = 'robot_shares'
        ordering = ['email']
        constraints = [
            models.UniqueConstraint(fields=['robot', 'email'], name='uniq_share_per_robot'),
        ]

    def __str__(self) -> str:
        return f'{self.robot_id} -> {self.email}'


def _generate_token() -> str:
    return secrets.token_hex(32)


RUN_STATUS_CHOICES = [
    ('running', 'En cours'),
    ('success', 'Réussi'),
    ('failed', 'Échoué'),
    ('error', 'Erreur'),
    ('stopped', 'Arrêté manuellement'),
]


class RobotRun(models.Model):
    """Une exécution du robot — porte l'autorisation des fichiers téléchargés,
    et conserve le résultat une fois terminée.

    `engine/` écrit les téléchargements dans un dossier nommé d'après l'id de ce
    run ; Django, qui seul connaît le lien run → robot → propriétaire, sert puis
    supprime ces fichiers. C'est ce qui permet à `engine/` de rester **sans aucun
    droit d'écriture en base** (propriété posée au Lot 2) tout en produisant des
    fichiers dont l'accès reste correctement cloisonné.

    Pour la même raison, `engine/` ne peut pas non plus consigner lui-même le
    résultat de l'exécution : c'est le frontend, qui porte le vrai jeton de la
    personne, qui le fait via `POST .../result/` une fois la session WebSocket
    terminée — `status`/`log`/`error_message` restent donc vides tant que
    l'exécution est en cours, et prennent leur valeur définitive à ce moment-là.
    Sans ça, un « test » ne laissait aucune trace consultable après coup, et
    l'assistant de modification ne pouvait jamais savoir si le parcours avait
    déjà été essayé — ce que ce champ referme.
    """

    robot = models.ForeignKey(Robot, on_delete=models.CASCADE, related_name='runs')
    owner_email = models.EmailField()
    # `sub` Keycloak de la personne qui a lancé l'exécution, mémorisé au lancement
    # (chantier « modal-ia », D1) : les étapes « tâche IA » sont demandées par
    # `engine/`, sans utilisateur connecté, et payées par SON compte Modal
    # (`lab_ai.chat(..., on_behalf_of=owner_sub)`). Vide pour un run antérieur à
    # la migration 0009 : l'IA y répond `ai_not_ready`.
    owner_sub = models.CharField(max_length=255, blank=True, default='')
    status = models.CharField(max_length=10, choices=RUN_STATUS_CHOICES, default='running')
    # Une ligne par étape effectivement jouée : [{index, label, state, note}].
    # `state` ∈ {'done', 'failed'} — jamais 'running', ce champ n'est écrit
    # qu'une fois l'exécution terminée.
    log = models.JSONField(default=list, blank=True)
    error_message = models.TextField(blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    finished_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = 'robot_runs'
        ordering = ['-created_at']

    def __str__(self) -> str:
        return f'{self.robot_id} — {self.created_at:%Y-%m-%d %H:%M}'


class RunFile(models.Model):
    """Un fichier rapporté par une exécution, gardé dans l'espace `storage` personnel de
    la personne qui a lancé le robot (`api/results.py`). Les octets n'y sont pas : `path`
    est leur chemin dans cet espace. Supprimer le robot efface cette ligne, pas le fichier."""

    ORIGIN_CHOICES = [
        ('site', 'Téléchargé sur le site'),
        ('ai', "Écrit par l'IA"),
        ('table', 'Tableau des données récupérées'),
    ]

    run = models.ForeignKey(RobotRun, on_delete=models.CASCADE, related_name='files')
    name = models.CharField(max_length=255)
    path = models.CharField(max_length=1024)
    size = models.BigIntegerField()
    # Vide : rangé après coup, sans que le moteur soit là pour dire d'où il vient.
    origin = models.CharField(max_length=10, choices=ORIGIN_CHOICES, blank=True, default='')
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = 'robot_run_files'
        ordering = ['id']
        constraints = [
            models.UniqueConstraint(fields=['run', 'name'], name='uniq_file_per_run'),
        ]

    def __str__(self) -> str:
        return f'{self.run_id} : {self.name}'


class EngineTicket(models.Model):
    """Ticket à usage unique autorisant une connexion WebSocket sur `engine/`.

    Un navigateur ne peut pas poser de header Authorization custom sur un handshake
    WS : Django reste donc le seul point qui valide le JWT Keycloak (via l'endpoint
    qui crée ce ticket), et `engine/` vérifie ce ticket par un callback interne
    (header `X-Engine-Key`, même famille que X-Setup-Key/SETUP_CATALOG_KEY de
    lab-admin) plutôt que de revalider un JWT lui-même. Consommé à la première
    vérification, expire vite (TICKET_TTL_SECONDS) : la fenêtre d'usage utile se
    limite au temps d'ouvrir la connexion WS juste après l'avoir reçu.
    """

    MODE_CHOICES = [('record', 'Enregistrement'), ('run', 'Exécution')]

    token = models.CharField(max_length=64, unique=True, default=_generate_token)
    robot = models.ForeignKey(Robot, on_delete=models.CASCADE, related_name='tickets')
    owner_email = models.EmailField()
    # `sub` de la personne qui enregistre : ses demandes à l'IA pendant l'enregistrement
    # sont payées par son compte, comme `RobotRun.owner_sub` pour une exécution.
    owner_sub = models.CharField(max_length=255, blank=True, default='')
    mode = models.CharField(max_length=10, choices=MODE_CHOICES, default='record')
    run = models.ForeignKey(
        RobotRun, on_delete=models.CASCADE, related_name='tickets', null=True, blank=True,
    )
    created_at = models.DateTimeField(auto_now_add=True)
    consumed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = 'engine_tickets'

    def is_valid(self) -> bool:
        if self.consumed_at is not None:
            return False
        age = (timezone.now() - self.created_at).total_seconds()
        return age <= TICKET_TTL_SECONDS

    def recording_open(self) -> bool:
        """Enregistrement commencé il y a peu : seul état où l'IA répond pour ce ticket."""
        return (self.mode == 'record' and self.consumed_at is not None
                and (timezone.now() - self.consumed_at).total_seconds() <= RECORDING_AI_SECONDS)

    def consume(self) -> None:
        self.consumed_at = timezone.now()
        self.save(update_fields=['consumed_at'])
