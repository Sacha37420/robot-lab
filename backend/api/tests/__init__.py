"""Tests backend de robot-lab (chantier « tests », contrat v1).

Lancer : `python manage.py test` dans /app, base PostgreSQL jetable, aucun réseau.
Tout ce qui sort du conteneur est simulé : JWKS de Keycloak (clé locale), réseau
du client commun de l'IA du lab (`requests.post` de `api.lab_ai`, cf.
`outils.FauxReseau`). Le moteur `engine/` n'est jamais appelé par Django : ce sont
ses appels entrants qui sont joués ici.
"""
