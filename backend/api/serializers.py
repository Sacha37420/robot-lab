from rest_framework import serializers

from .access import is_owner, normalise_email
from .models import Robot, RobotShare
from .steps import StepError, loop_issues, needs_ai, strip_context, validate_steps
from .url_policy import raison_refus


class LastRunSerializer(serializers.Serializer):
    """Résumé du dernier test conservé — affiché dans l'éditeur, lu par
    l'assistant (cf. `AssistantView._build_message`, même source de vérité)."""

    status = serializers.CharField()
    status_display = serializers.CharField(source='get_status_display')
    created_at = serializers.DateTimeField()
    finished_at = serializers.DateTimeField()
    log = serializers.JSONField()
    error_message = serializers.CharField()


class RobotSerializer(serializers.ModelSerializer):
    # Avertissements calculés, pas stockés : ils dépendent de la combinaison
    # steps × variables, qui change à chaque modification de l'un ou l'autre.
    warnings = serializers.SerializerMethodField()
    last_run = serializers.SerializerMethodField()
    needs_ai = serializers.SerializerMethodField()
    # Ce que la personne connectée peut en faire : 'owner', 'shared' (invitée) ou 'lab'.
    access = serializers.SerializerMethodField()
    share_count = serializers.SerializerMethodField()

    class Meta:
        model = Robot
        fields = [
            'id', 'name', 'description', 'start_url', 'steps', 'variables',
            'warnings', 'last_run', 'needs_ai', 'access', 'owner_name', 'visibility', 'share_count',
            'created_at', 'updated_at',
        ]
        # `visibility` ne se change que par /sharing/, réservé au propriétaire.
        read_only_fields = ['id', 'owner_name', 'visibility', 'created_at', 'updated_at']

    def _user(self):
        """Lecteur de la réponse. Sans `request` dans le contexte, on ne sait pas qui
        lit : traité comme un tiers, jamais comme le propriétaire."""
        request = self.context.get('request')
        return getattr(request, 'user', None)

    def _owned(self, obj) -> bool:
        user = self._user()
        return user is not None and is_owner(user, obj)

    def to_representation(self, instance):
        data = super().to_representation(instance)
        if not self._owned(instance):
            # HTML de la page tel que le propriétaire la voyait en enregistrant.
            data['steps'] = strip_context(data['steps'])
        return data

    def get_access(self, obj) -> str:
        if self._owned(obj):
            return 'owner'
        email = normalise_email(getattr(self._user(), 'email', ''))
        invite = email and any(share.email == email for share in obj.shares.all())
        return 'shared' if invite else 'lab'

    def get_share_count(self, obj):
        return len(obj.shares.all()) if self._owned(obj) else None

    def get_warnings(self, obj) -> list:
        return loop_issues(obj.steps, obj.variables)

    def get_needs_ai(self, obj) -> bool:
        return needs_ai(obj.steps)

    def get_last_run(self, obj):
        # Le journal reprend les valeurs saisies : chacun ne voit que ses propres tests.
        user = self._user()
        run = obj.last_run_of(user.email) if user is not None else None
        return LastRunSerializer(run).data if run else None

    def validate_start_url(self, value):
        # Le robot ne joint qu'Internet (Lot 2) : le filtre résolvant les noms
        # est dans engine/, celui-ci refuse ce qui se lit dans l'URL.
        raison = raison_refus(value)
        if raison:
            raise serializers.ValidationError(raison)
        return value

    def validate_steps(self, value):
        # Même validateur que pour les étapes proposées par l'IA : rien qui ne
        # soit décrit dans steps.py n'entre en base, quelle qu'en soit l'origine.
        try:
            return validate_steps(value)
        except StepError as exc:
            raise serializers.ValidationError(str(exc)) from exc

    def validate_variables(self, value):
        if not isinstance(value, dict):
            raise serializers.ValidationError('Doit être un objet nom → valeurs.')
        for name, values in value.items():
            if not isinstance(values, list) or not all(isinstance(v, str) for v in values):
                raise serializers.ValidationError(
                    f"Variable « {name} » : doit être une liste de chaînes."
                )
        return value


class RobotShareSerializer(serializers.ModelSerializer):
    class Meta:
        model = RobotShare
        fields = ['id', 'email', 'created_at']
        read_only_fields = ['id', 'created_at']

    def validate_email(self, value):
        # Rapprochée de l'email du jeton : une majuscule de trop et la personne
        # invitée ne verrait jamais le robot.
        return normalise_email(value)
