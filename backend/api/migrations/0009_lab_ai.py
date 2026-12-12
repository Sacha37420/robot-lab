"""Passage à l'IA du lab (chantier « modal-ia », I4) — schéma.

- `AIProviderConfig` (table `ai_provider_configs`, clés d'IA par utilisateur) :
  retirée, après avoir été vidée par 0008.
- `RobotRun.ai_provider` : retiré. Le choix Claude/Mistral n'a plus d'objet, un
  seul modèle sert l'app (`lab-ai.json`).
- `RobotRun.owner_sub` : `sub` Keycloak du lanceur, mémorisé au lancement, au nom
  duquel `engine/` fait payer les étapes « tâche IA » (`on_behalf_of`). Vide pour
  les runs antérieurs.
"""
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0008_purger_cles_ia'),
    ]

    operations = [
        migrations.DeleteModel(name='AIProviderConfig'),
        migrations.RemoveField(model_name='robotrun', name='ai_provider'),
        migrations.AddField(
            model_name='robotrun',
            name='owner_sub',
            field=models.CharField(blank=True, default='', max_length=255),
        ),
    ]
