import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { executeNotes } from '../host/notes.mjs';

const original = {
  id: 'one', time: 20, text: 'Укажи критерий завершения.', quote: 'Проверяйте результат.',
  pages: [2], context: 'Контекст', revision: 1, turns: [{ question: 'Когда?', answer: 'До запуска.' }],
};

function setup(t) {
  const temp = mkdtempSync(join(tmpdir(), 'book-notes-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const directory = join(temp, 'notes');
  return { directory, run: request => executeNotes({ book: 'book', ...request }, directory) };
}

test('reopens the project database and isolates, sorts and edits notes by book', t => {
  const { directory, run } = setup(t);
  const note = run({ action: 'create', note: original });
  assert.ok(statSync(join(directory, 'notes.sqlite')).isFile());
  run({ action: 'create', book: 'other', note: { ...original, text: 'Other book' } });
  run({ action: 'create', note: { ...original, id: 'two', time: 50 } });
  assert.deepEqual(run({ action: 'read' }).map(note => note.id), ['two', 'one']);
  const edited = run({ action: 'save', id: note.id, revision: 1, text: ' Правка ' });
  assert.equal(edited.text, 'Правка');
  assert.equal(edited.revision, 2);
  assert.throws(() => run({ action: 'save', id: note.id, revision: 1, text: 'Старая правка' }), error =>
    error.name === 'NoteConflictError' && error.note.text === 'Правка');
  assert.deepEqual(run({ action: 'create', note: original }), edited);
  assert.equal(run({ action: 'read', book: 'other' })[0].text, 'Other book');
});

test('legacy imports preserve older discussions, track subsequent legacy edits and never overwrite a local edit', t => {
  const { run } = setup(t);
  const put = note => run({ action: 'import', note });
  const first = put(original);
  assert.deepEqual(first.turns, original.turns);
  const fromOldTab = { ...original, text: 'Правка в старой вкладке', revision: 2 };
  assert.equal(put(fromOldTab).text, fromOldTab.text);
  const local = run({ action: 'save', id: original.id, revision: 2, text: 'Правка на диске' });
  assert.deepEqual(put({ ...fromOldTab, turns: [{ answer: 'До запуска.', question: 'Когда?' }] }), local);
  assert.throws(() => put({ ...fromOldTab, turns: [...fromOldTab.turns, { question: 'Ещё?', answer: 'Да' }] }),
    { name: 'NoteConflictError' });
  assert.deepEqual(run({ action: 'read' }), [local]);
});

test('independent host processes append without lost replies or duplicate retries', async t => {
  const { run, directory } = setup(t);
  run({ action: 'create', note: original });
  const moduleUrl = new URL('../host/notes.mjs', import.meta.url).href;
  const script = `import { executeNotes } from ${JSON.stringify(moduleUrl)};
    const [directory, json] = process.argv.slice(1);
    executeNotes(JSON.parse(json), directory);`;
  const turns = Array.from({ length: 5 }, (_, i) => ({ id: 'turn-' + i, question: 'Вопрос', answer: String(i) }));
  const exec = promisify(execFile);
  await Promise.all([...turns, turns[0]].map(turn => exec(process.execPath, ['--input-type=module', '-e', script,
    directory, JSON.stringify({ action: 'append', book: 'book', id: original.id, turn })])));
  const [record] = run({ action: 'read' });
  assert.equal(record.revision, 1);
  assert.deepEqual(record.turns[0], original.turns[0]);
  assert.deepEqual(record.turns.slice(1).sort((a, b) => a.id.localeCompare(b.id)), turns);
});

test('deletes the selected note and clears only the specified book', t => {
  const { run } = setup(t);
  const other = run({ action: 'create', book: 'other', note: original });
  run({ action: 'create', note: original });
  const remaining = run({ action: 'create', note: { ...original, id: 'two' } });
  assert.throws(() => run({ action: 'delete' }), /идентификатор/);
  run({ action: 'delete', id: original.id });
  assert.deepEqual(run({ action: 'read' }), [remaining]);
  run({ action: 'clear' });
  assert.deepEqual(run({ action: 'read' }), []);
  assert.deepEqual(run({ action: 'read', book: 'other' }), [other]);
});
