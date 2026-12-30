// node --test : noms et écriture des fichiers rapportés, sans navigateur.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { RunFiles, safeName } from '../run-files.js';

test('noms : ni chemin, ni fichier caché, ni caractère de contrôle, longueur bornée', () => {
  for (const [raw, expected] of [
    ['relevé 2026.pdf', 'relevé 2026.pdf'], ['../../etc/passwd', '_.._etc_passwd'], ['..', 'fichier'],
    ['.partiel-1', 'partiel-1'], ['a\u0000b\n.csv', 'ab.csv'], ['  ', 'fichier'], [undefined, 'fichier'],
    ['C:\\x\\y.txt', 'C:_x_y.txt'], [' a .txt ', 'a.txt'],
  ]) assert.equal(safeName(raw), expected, JSON.stringify(raw));
  const long = safeName(`${'é'.repeat(300)}.pdf`);
  assert.ok(Buffer.byteLength(long) <= 200 && long.endsWith('é.pdf'), long);
});

test('même nom : jamais deux fois, même une fois le premier rangé ailleurs', async () => {
  const dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'rf-')), 'run');
  const sent = [];
  const files = new RunFiles(dir, (m) => sent.push(m));
  const put = (name, origin) => files.save(name, (p) => fs.writeFile(p, name), origin);
  await Promise.all([put('a.csv'), put('a.csv', 'table')]);
  await fs.rm(path.join(dir, 'a.csv'));
  await put('A.csv');
  assert.deepEqual(sent.map((m) => [m.type, m.name, m.origin]).sort(), [
    ['download', 'A (2).csv', 'site'], ['download', 'a (1).csv', 'table'], ['download', 'a.csv', 'site']]);
  assert.deepEqual((await fs.readdir(dir)).sort(), ['A (2).csv', 'a (1).csv']);
});

test('écriture ratée : annoncée, aucun reste, le robot continue', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf-'));
  const sent = [];
  const files = new RunFiles(dir, (m) => sent.push(m));
  await files.save('x.zip', async (p) => { await fs.writeFile(p, 'début'); throw new Error('coupé\ndétail'); });
  assert.deepEqual(sent, [{ type: 'file_error', name: 'x.zip', message: 'coupé' }]);
  assert.deepEqual([await fs.readdir(dir), files.pending.size], [[], 0]);
});
