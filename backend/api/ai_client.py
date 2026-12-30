"""Réponse JSON de l'IA du lab, au nom d'un utilisateur — chantier « modal-ia » (I3, I4).

Une seule fonction publique : `complete_json()`. Elle passe par le client commun
`lab_ai.chat` (Modal, par oauth-hub) : plus aucune clé de fournisseur n'est
saisie, stockée ni déchiffrée dans robot-lab.

Qui paie (D1) — exactement l'un des deux :
- `user_token`   : jeton Keycloak brut de la requête (vue appelée par la personne) ;
- `on_behalf_of` : `sub` de la personne (appel sans utilisateur connecté, ex.
  `engine/` pendant une exécution : le `sub` mémorisé au lancement du run).

Le modèle reçoit le schéma dans le prompt **et** en `response_format`
(`json_schema`, format OpenAI standard). La réponse est relue ici : du JSON qui
n'est pas un objet, un champ obligatoire absent ou de mauvais type, ou une
réponse tronquée lèvent `LabAIError('bad_response')` (502) — jamais une 500.
La validation fine (étapes, actions, index) reste celle de l'appelant
(`steps.validate_steps`, `ai_pilot.validate_action`).

Toute erreur est une `lab_ai.LabAIError` ; la vue la rend par
`ai_errors.ai_error_response`.
"""
import json

from . import lab_ai

class Truncated(lab_ai.LabAIError):
    """Réponse coupée : le modèle a atteint `max_tokens`."""

    def __init__(self):
        super().__init__('bad_response')


# Un parcours proposé par l'assistant peut être long ; une action du pilote est courte.
MAX_TOKENS = 4096

_JSON_TYPES = {
    'object': lambda v: isinstance(v, dict),
    'array': lambda v: isinstance(v, list),
    'string': lambda v: isinstance(v, str),
    'boolean': lambda v: isinstance(v, bool),
    'integer': lambda v: isinstance(v, int) and not isinstance(v, bool),
    'number': lambda v: isinstance(v, (int, float)) and not isinstance(v, bool),
}


def _conforme(data, schema) -> bool:
    """Contrôle de forme au premier niveau : objet, champs obligatoires présents,
    type et `enum` des champs décrits. Le détail est validé par l'appelant."""
    if not isinstance(data, dict):
        return False
    properties = schema.get('properties') or {}
    for name in schema.get('required') or []:
        if name not in data:
            return False
    for name, value in data.items():
        spec = properties.get(name)
        if spec is None:
            continue   # champ en trop : ignoré, l'appelant ne lit que ce qu'il connaît
        check = _JSON_TYPES.get(spec.get('type'))
        if check is not None and not check(value):
            return False
        if 'enum' in spec and value not in spec['enum']:
            return False
    return True


def complete_json(system, message, schema, history=None, *, user_token=None, on_behalf_of=None,
                  max_tokens=MAX_TOKENS):
    """Appelle le modèle `chat` de l'app et renvoie l'objet JSON rendu, déjà contrôlé.

    `history` : tours précédents ([{role, content}]), bornés et validés par
    l'appelant (ils viennent du client).
    """
    messages = [
        {'role': 'system',
         'content': f'{system}\n\nRéponds uniquement par un objet JSON respectant ce schéma :\n'
                    f'{json.dumps(schema, ensure_ascii=False)}'},
        *(history or []),
        {'role': 'user', 'content': message},
    ]
    reponse = lab_ai.chat(
        messages,
        response_format={
            'type': 'json_schema',
            'json_schema': {'name': 'reponse', 'schema': schema},
        },
        max_tokens=max_tokens,
        temperature=0,
        user_token=user_token,
        on_behalf_of=on_behalf_of,
    )
    # Tronquée : le JSON est incomplet, inutile d'essayer de le lire.
    if reponse['finish_reason'] == 'length':
        raise Truncated()
    try:
        data = json.loads(reponse['content'] or '')
    except (TypeError, ValueError):
        raise lab_ai.LabAIError('bad_response') from None
    if not _conforme(data, schema):
        raise lab_ai.LabAIError('bad_response')
    return data
