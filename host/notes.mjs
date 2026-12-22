import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const projectNotesDirectory = fileURLToPath(new URL('../notes/', import.meta.url));

function requireString(value, message) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(message);
}

function conflict(note, message = 'Заметка изменилась в другой вкладке. Сверьте свою правку с сохранённой версией.') {
  const error = new Error(message);
  error.name = 'NoteConflictError';
  error.note = note;
  return error;
}

// Legacy and native records can have the same content with different object key order.
function fingerprint(record) {
  const json = JSON.stringify(record, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  return createHash('sha256').update(json).digest('hex');
}

function followsLegacyVersion(previous, next) {
  const { text, turns, revision, ...source } = previous;
  const { text: nextText, turns: nextTurns, revision: nextRevision, ...nextSource } = next;
  return isDeepStrictEqual(source, nextSource)
    && (nextRevision > revision || (nextRevision === revision && nextText === text))
    && turns.length <= nextTurns.length
    && turns.every((turn, index) => isDeepStrictEqual(turn, nextTurns[index]));
}

function writeNote(db, request) {
  const { action, book } = request;
  const isNew = action === 'create' || action === 'import';
  const id = isNew ? request.note?.id : request.id;
  requireString(id, 'Не указан идентификатор заметки.');
  const row = db.prepare('SELECT record, imported_hash FROM notes WHERE book = ? AND id = ?').get(book, id);
  const existing = row && JSON.parse(row.record);
  let record;
  let importedHash = row?.imported_hash ?? null;

  if (isNew) {
    record = { revision: 0, turns: [], ...request.note, book };
    requireString(record.text, 'Введите текст заметки.');
    if (!Number.isSafeInteger(record.revision) || record.revision < 0 || !Array.isArray(record.turns)) {
      throw new Error('Неверная версия или история заметки.');
    }
    if (action === 'create' && existing) return existing;
    if (action === 'import') {
      const incomingHash = fingerprint(record);
      if (existing && importedHash === incomingHash) return existing;
      if (existing && !isDeepStrictEqual(existing, record)) {
        if (importedHash !== fingerprint(existing) || !followsLegacyVersion(existing, record)) {
          throw conflict(existing, 'Версии заметки в папке проекта и в Chrome разошлись. Запись Chrome сохранена для сверки.');
        }
      }
      importedHash = incomingHash;
    }
  } else {
    if (!existing) throw new Error('Не удалось найти заметку в этой книге.');
    if (action === 'save') {
      requireString(request.text, 'Введите текст заметки.');
      if (request.revision !== existing.revision) throw conflict(existing);
      record = { ...existing, text: request.text.trim(), revision: existing.revision + 1 };
    } else {
      const turn = request.turn;
      requireString(turn?.id, 'Не указан идентификатор реплики.');
      requireString(turn.question, 'Введите вопрос о заметке.');
      requireString(turn.answer, 'Ответ на вопрос пуст.');
      const duplicate = existing.turns.find(item => item.id === turn.id);
      if (duplicate) {
        if (!isDeepStrictEqual(duplicate, turn)) throw conflict(existing, 'Реплика с этим идентификатором уже сохранена с другим содержимым.');
        return existing;
      }
      record = { ...existing, turns: [...existing.turns, turn] };
    }
  }
  db.prepare(`INSERT INTO notes(book, id, record, imported_hash) VALUES (?, ?, ?, ?)
              ON CONFLICT(book, id) DO UPDATE SET record = excluded.record, imported_hash = excluded.imported_hash`)
    .run(book, id, JSON.stringify(record), importedHash);
  return record;
}

export function executeNotes(request, directory = projectNotesDirectory) {
  if (!['read', 'create', 'import', 'save', 'append', 'delete', 'clear'].includes(request?.action)) {
    throw new Error('Неизвестная операция с заметками.');
  }
  requireString(request.book, 'Не указана книга для заметки.');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, 'notes.sqlite'));
  try {
    db.exec(`PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS notes (
        book TEXT NOT NULL, id TEXT NOT NULL, record TEXT NOT NULL, imported_hash TEXT, PRIMARY KEY (book, id)
      )`);
    if (request.action === 'read') {
      const rows = db.prepare('SELECT record FROM notes WHERE book = ?').all(request.book);
      return rows.map(row => JSON.parse(row.record)).sort((a, b) => b.time - a.time || a.id.localeCompare(b.id));
    }
    if (request.action === 'delete') {
      requireString(request.id, 'Не указан идентификатор заметки.');
      db.prepare('DELETE FROM notes WHERE book = ? AND id = ?').run(request.book, request.id);
      return null;
    }
    if (request.action === 'clear') {
      db.prepare('DELETE FROM notes WHERE book = ?').run(request.book);
      return null;
    }
    // Each Chrome port may launch a separate host. Lock before reading the current revision.
    db.exec('BEGIN IMMEDIATE');
    const record = writeNote(db, request);
    db.exec('COMMIT');
    return record;
  } finally {
    // Closing also rolls back the transaction when validation or a write fails.
    db.close();
  }
}
