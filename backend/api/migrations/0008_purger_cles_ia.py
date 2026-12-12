"""Efface les clés d'IA saisies par les utilisateurs (chantier « modal-ia », D6).

L'IA de robot-lab passe désormais par l'IA du lab (Modal, par oauth-hub) : plus
aucune clé de fournisseur n'est gardée ici. Les lignes de `ai_provider_configs`
sont supprimées AVANT que la migration 0009 ne retire la table, pour qu'aucune
clé ne survive dans une sauvegarde prise entre les deux. Les titulaires sont
prévenus à part pour révoquer leur clé chez le fournisseur.

Sans retour arrière possible : une clé effacée ne se reconstitue pas (le retour
arrière ne fait rien, la table recréée par 0009 reste vide).
"""
from django.db import migrations


def purger(apps, schema_editor):
    # Suppression directe (aucun signal, aucune cascade) : la valeur chiffrée
    # n'est jamais lue ni déchiffrée.
    apps.get_model('api', 'AIProviderConfig')._base_manager.all().delete()


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0007_rechiffrer_coffre'),
    ]

    operations = [
        migrations.RunPython(purger, migrations.RunPython.noop),
    ]
