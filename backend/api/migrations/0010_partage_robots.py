"""Partage de robots : invitations par email et ouverture à tout le lab."""
import django.db.models.deletion
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0009_lab_ai'),
    ]

    operations = [
        migrations.AddField(
            model_name='robot',
            name='owner_name',
            field=models.CharField(blank=True, default='', max_length=150),
        ),
        migrations.AddField(
            model_name='robot',
            name='visibility',
            field=models.CharField(
                choices=[('private', 'Privé'), ('lab', 'Tout le lab')],
                default='private', max_length=10,
            ),
        ),
        migrations.CreateModel(
            name='RobotShare',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('email', models.EmailField(db_index=True, max_length=254)),
                ('created_at', models.DateTimeField(auto_now_add=True)),
                ('robot', models.ForeignKey(
                    on_delete=django.db.models.deletion.CASCADE, related_name='shares', to='api.robot',
                )),
            ],
            options={'db_table': 'robot_shares', 'ordering': ['email']},
        ),
        migrations.AddConstraint(
            model_name='robotshare',
            constraint=models.UniqueConstraint(fields=('robot', 'email'), name='uniq_share_per_robot'),
        ),
    ]
