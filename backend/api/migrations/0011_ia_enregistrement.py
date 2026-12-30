from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0010_partage_robots'),
    ]

    operations = [
        migrations.AddField(
            model_name='engineticket',
            name='owner_sub',
            field=models.CharField(blank=True, default='', max_length=255),
        ),
    ]
