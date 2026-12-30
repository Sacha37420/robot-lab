"""Qui voit, lance ou modifie un robot — seul endroit où la règle est écrite.

- **Propriétaire** : tout, s'il appartient à un groupe éditeur ; sinon il peut encore
  lancer, supprimer et cesser de partager ses robots.
- **Invité** (`RobotShare`, par email) ou robot ouvert à **tout le lab**
  (`Robot.visibility`) : voir et lancer. Dupliquer demande en plus d'être éditeur.
- **Éditeur** : membre de `settings.ROBOT_LAB_EDITOR_GROUPS`. L'app est ouverte à tous
  les groupes du lab (`KEYCLOAK_REQUIRED_GROUPS`) ; eux seuls créent des robots.
"""
from django.conf import settings
from django.db.models import Q
from django.shortcuts import get_object_or_404
from rest_framework.exceptions import PermissionDenied
from rest_framework.permissions import SAFE_METHODS, IsAuthenticated

from .models import Robot, RobotShare

REFUS_EDITEUR = "La création et la modification de robots sont réservées aux développeurs du lab."


def normalise_email(value) -> str:
    return (value or '').strip().lower()


def is_editor(user) -> bool:
    autorises = {g.strip() for g in settings.ROBOT_LAB_EDITOR_GROUPS.split(',') if g.strip()}
    return bool(autorises & set(user.claims.get('groups') or []))


def is_owner(user, robot) -> bool:
    return robot.owner_email == user.email


def visible_robots(user):
    invitations = RobotShare.objects.filter(email=normalise_email(user.email))
    return Robot.objects.filter(
        Q(owner_email=user.email)
        | Q(visibility=Robot.VISIBILITY_LAB)
        | Q(pk__in=invitations.values('robot_id')),
    )


def get_visible_robot(user, pk):
    robot = get_object_or_404(Robot, pk=pk)
    if not visible_robots(user).filter(pk=pk).exists():
        raise PermissionDenied("Ce robot ne vous est pas accessible.")
    return robot


def get_owned_robot(user, pk):
    robot = get_object_or_404(Robot, pk=pk)
    if not is_owner(user, robot):
        raise PermissionDenied("Ce robot ne vous appartient pas.")
    return robot


def check_editor(user):
    if not is_editor(user):
        raise PermissionDenied(REFUS_EDITEUR)


def get_editable_robot(user, pk):
    robot = get_owned_robot(user, pk)
    check_editor(user)
    return robot


class RobotPermission(IsAuthenticated):
    """CRUD des robots : le queryset borne ce qui se voit, ceci ce qui s'écrit."""

    def has_permission(self, request, view):
        if not super().has_permission(request, view):
            return False
        if request.method == 'POST':
            check_editor(request.user)
        return True

    def has_object_permission(self, request, view, robot):
        if request.method in SAFE_METHODS:
            return True
        if not is_owner(request.user, robot):
            raise PermissionDenied("Ce robot ne vous appartient pas.")
        if request.method != 'DELETE':
            check_editor(request.user)
        return True
