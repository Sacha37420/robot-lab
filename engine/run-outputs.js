// Fichiers produits par le parcours lui-même : écrits par l'IA (`write_file`) ou remplis ligne par
// ligne avec les données récupérées (`add_row`). L'écriture passe par RunFiles.
import fs from 'node:fs/promises';
import { askWhenReady } from './ai-pilot.js';

const MAX_PAGE_TEXT = 12000;
const MAX_PREVIOUS = 3000;
const EXTENSION = /\.(md|txt|csv|json)$/i;

/** « rapport » ou « rapport.txt » demandé en Markdown → « rapport.md ». */
export function withExtension(name, format) {
  const clean = String(name).trim();
  const current = clean.match(EXTENSION)?.[1].toLowerCase();
  if (current === format) return clean;
  return `${current ? clean.replace(EXTENSION, '') : clean}.${format}`;
}

/** Une cellule qui commence par `=`, `+`, `-` ou `@` serait exécutée comme une formule par le
 *  tableur, et sa valeur vient d'un site : l'apostrophe la garde en texte. Pas sur un nombre. */
function cell(value) {
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text) && !/^[+-]?\d[\d\s.,]*%?$/.test(text)) text = `'${text}`;
  return /[";\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** CSV qu'Excel et LibreOffice ouvrent en français : point-virgule, UTF-8 annoncé. */
export function toCsv(columns, rows) {
  return `\ufeff${[columns, ...rows].map((row) => row.map(cell).join(';')).join('\r\n')}\r\n`;
}

/** La page telle qu'on la lit : titre, adresse, texte affiché. */
async function readPage(page) {
  return page.evaluate((max) => ({
    title: document.title || '',
    url: location.href,
    text: (document.body?.innerText || '').trim().slice(0, max),
  }), MAX_PAGE_TEXT);
}

export class RunOutputs {
  #files;
  #tables = new Map();   // nom → { columns, rows: [{ colonne: valeur }] }
  #texts = new Map();    // nom → texte complété au fil des tours

  constructor(files) {
    this.#files = files;
  }

  #write(name, content, origin) {
    return this.#files.save(name, (target) => fs.writeFile(target, content), origin);
  }

  addRow(step, data) {
    const name = withExtension(step.filename, 'csv');
    const table = this.#tables.get(name) ?? { columns: [], rows: [] };
    this.#tables.set(name, table);
    for (const column of step.columns) if (!table.columns.includes(column)) table.columns.push(column);
    table.rows.push(Object.fromEntries(step.columns.map((c) => [c, data[c] ?? ''])));
  }

  /** Demande le contenu à Django. Lève si l'IA ne le rend pas (`err.aiError`). */
  async writeWithAi(page, step, data, { runId, ...wait }) {
    const name = withExtension(step.filename, step.format);
    const previous = step.append ? this.#texts.get(name) ?? '' : '';
    const answer = await askWhenReady({
      run_id: runId, instruction: step.instruction, format: step.format,
      page: await readPage(page), data, previous: previous.slice(-MAX_PREVIOUS),
    }, { ...wait, route: 'write-file' });
    if (step.append) {
      this.#texts.set(name, previous ? `${previous}\n\n${answer.content}` : answer.content);
      return;
    }
    await this.#write(name, step.format === 'csv' ? toCsv(answer.columns, answer.rows) : `${answer.content}\n`, 'ai');
  }

  /** Écrit ce qui se remplissait au fil du parcours. À appeler aussi après un échec ou un arrêt :
   *  ce qui a été récupéré jusque-là n'est pas perdu. Sans effet la seconde fois. */
  async flush() {
    const tables = [...this.#tables];
    const texts = [...this.#texts];
    this.#tables.clear();
    this.#texts.clear();
    await Promise.all([
      ...tables.map(([name, { columns, rows }]) => (
        this.#write(name, toCsv(columns, rows.map((row) => columns.map((c) => row[c] ?? ''))), 'table'))),
      ...texts.map(([name, text]) => this.#write(name, `${text}\n`, 'ai')),
    ]);
  }
}
