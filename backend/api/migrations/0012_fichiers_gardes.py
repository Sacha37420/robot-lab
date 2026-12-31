import django.db.models.deletion
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0011_ia_enregistrement'),
    ]

    operations = [
        migrations.CreateModel(
            name='RunFile',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('name', models.CharField(max_length=255)),
                ('path', models.CharField(max_length=1024)),
                ('size', models.BigIntegerField()),
                ('origin', models.CharField(blank=True, choices=[('site', 'Téléchargé sur le site'), ('ai', "Écrit par l'IA"), ('table', 'Tableau des données récupérées')], default='', max_length=10)),
                ('created_at', models.DateTimeField(auto_now_add=True)),
                ('run', models.ForeignKey(on_delete=django.db.models.deletion.CASCADE, related_name='files', to='api.robotrun')),
            ],
            options={
                'db_table': 'robot_run_files',
                'ordering': ['id'],
                'constraints': [models.UniqueConstraint(fields=('run', 'name'), name='uniq_file_per_run')],
            },
        ),
    ]
