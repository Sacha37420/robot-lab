// node --test : fichiers produits par le parcours. Django simulé, vrai disque.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { expand, substituteTexts } from '../replay.js';
import { RunFiles } from '../run-files.js';
import { RunOutputs, toCsv, withExtension } from '../run-outputs.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const page = { evaluate: async () => ({ title: 't', url: 'https://exemple.test/', text: 'Vélo' }) };
const context = { runId: 7, report: () => {}, state: {} };

async function outputs() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rl-'));
  const sent = [];
  return {
    out: new RunOutputs(new RunFiles(dir, (m) => sent.push(m))), sent,
    read: (name) => fs.readFile(path.join(dir, name), 'utf8'),
  };
}
function backend(...answers) {
  const asked = [];
  globalThis.fetch = async (url, { body }) => {
    asked.push({ url: String(url), ...JSON.parse(body) });
    return new Response(JSON.stringify(answers.shift()));
  };
  return asked;
}

test('CSV : séparateur, guillemets, formules neutralisées, nombres intacts', () => {
  assert.equal(toCsv(['a', 'b'], [['x;y', 'dit "non"'], ['=1+1', '-12,5'], ['@SUM(A1)', '+33 6 12']]),
    '\ufeffa;b\r\n"x;y";"dit ""non"""\r\n\'=1+1;-12,5\r\n\'@SUM(A1);+33 6 12\r\n');
});

test('extension du fichier', () => {
  assert.equal(withExtension('note', 'md'), 'note.md');
  assert.equal(withExtension('note.txt', 'md'), 'note.md');
  assert.equal(withExtension('Prix.CSV', 'csv'), 'Prix.CSV');
  assert.equal(withExtension('v1.2', 'json'), 'v1.2.json');
});

test('boucle : une ligne par tour, variable de boucle et donnée récupérée', async () => {
  const { out, sent, read } = await outputs();
  const plan = expand([
    { action: 'loop_start', variable: 'ville', values: ['Lyon', 'Nice'] },
    { action: 'add_row', filename: 'prix {{annee}}', columns: ['ville', 'prix'] },
    { action: 'loop_end' },
  ], {});
  plan.forEach((step, i) => {
    const memory = { annee: '2026', prix: String(i) };
    out.addRow(substituteTexts(step, memory), { ...memory, ...step.bound });
  });
  assert.equal(sent.length, 0);
  await out.flush();
  await out.flush();
  assert.equal(await read('prix 2026.csv'), '\ufeffville;prix\r\nLyon;0\r\nNice;1\r\n');
  assert.deepEqual(sent.map((m) => [m.type, m.name, m.origin]), [['download', 'prix 2026.csv', 'table']]);
});

test('texte complété : un seul fichier, le modèle voit ce qui est déjà écrit', async () => {
  const { out, read } = await outputs();
  const asked = backend({ content: 'un' }, { content: 'deux' });
  const step = { action: 'write_file', instruction: 'i', filename: 'n', format: 'md', append: true };
  await out.writeWithAi(page, step, { a: '1' }, context);
  await out.writeWithAi(page, step, {}, context);
  await out.flush();
  assert.equal(await read('n.md'), 'un\n\ndeux\n');
  assert.match(asked[0].url, /\/api\/internal\/write-file\/$/);
  assert.deepEqual([asked[0].run_id, asked[0].data, asked[0].page.text, asked[1].previous], [7, { a: '1' }, 'Vélo', 'un']);
});

test("tableau de l'IA écrit aussitôt ; refus relayé", async () => {
  const { out, sent, read } = await outputs();
  backend({ columns: ['a'], rows: [['1']] });
  const step = { action: 'write_file', instruction: 'i', filename: 't', format: 'csv' };
  await out.writeWithAi(page, step, {}, context);
  assert.equal(await read('t.csv'), '\ufeffa\r\n1\r\n');
  assert.equal(sent[0].origin, 'ai');
  globalThis.fetch = async () => new Response(JSON.stringify({ code: 'ai_budget', detail: 'épuisé' }), { status: 409 });
  await assert.rejects(out.writeWithAi(page, step, {}, context), (e) => e.aiError.code === 'ai_budget');
});
