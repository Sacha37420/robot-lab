// Fichiers rapportés par une exécution, écrits dans `<racine>/<run_id>/`. Chacun est annoncé au
// navigateur, qui demande à Django de le ranger dans Storage (backend/api/results.py) : engine/ n'a
// ni jeton ni accès à la base.
import fs from 'node:fs/promises';
import path from 'node:path';

// Un fichier n'apparaît sous son nom qu'une fois complet : Django ignore ce préfixe
// (`PARTIAL_PREFIX`, backend/api/downloads.py).
const PARTIAL_PREFIX = '.partiel-';
// En octets : un nom de fichier en accepte 255, il faut la place d'un « (12) ».
const MAX_NAME_BYTES = 200;

/** Nom de fichier sûr. Il vient d'un site, d'une donnée lue ou de la personne : ni chemin, ni
 *  caractère de contrôle, ni fichier caché, ni nom que Storage refuserait. */
export function safeName(raw, fallback = 'fichier') {
  // eslint-disable-next-line no-control-regex
  const clean = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/[/\\]/g, '_')
    .trim().replace(/^\.+/, '').trim() || fallback;
  const ext = path.extname(clean).slice(0, 20);
  let base = clean.slice(0, clean.length - path.extname(clean).length);
  while (Buffer.byteLength(base + ext) > MAX_NAME_BYTES) base = [...base].slice(0, -1).join('');
  return base.trimEnd() + ext;
}

export class RunFiles {
  #directory;
  #report;
  // Noms déjà donnés dans cette exécution : le fichier quitte le dossier dès qu'il est rangé, le
  // disque ne suffit donc pas à savoir qu'un nom est pris.
  #names = new Set();
  #count = 0;
  /** Écritures en cours : fermer le navigateur avant leur fin tronquerait le fichier. */
  pending = new Set();

  /** `report(payload)` : message au navigateur. */
  constructor(directory, report) {
    this.#directory = directory;
    this.#report = report;
  }

  #reserve(name) {
    const ext = path.extname(name);
    const base = name.slice(0, name.length - ext.length);
    let candidate = name;
    for (let i = 1; this.#names.has(candidate.toLowerCase()); i++) candidate = `${base} (${i})${ext}`;
    this.#names.add(candidate.toLowerCase());
    return candidate;
  }

  /** Écrit un fichier et l'annonce. `write(chemin)` produit le contenu ; `origin` : `site`, `ai`
   *  ou `table`. Un échec est annoncé, il n'interrompt pas le robot. */
  save(rawName, write, origin = 'site') {
    const name = this.#reserve(safeName(rawName));
    const partial = path.join(this.#directory, `${PARTIAL_PREFIX}${++this.#count}`);
    const task = (async () => {
      try {
        await fs.mkdir(this.#directory, { recursive: true });
        await write(partial);
        const { size } = await fs.stat(partial);
        await fs.rename(partial, path.join(this.#directory, name));
        this.#report({ type: 'download', name, size, origin });
      } catch (err) {
        await fs.rm(partial, { force: true }).catch(() => {});
        this.#report({ type: 'file_error', name, message: String(err.message || err).split('\n')[0] });
      }
    })();
    this.pending.add(task);
    task.finally(() => this.pending.delete(task));
    return task;
  }
}
