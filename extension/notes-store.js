import { requestNotes } from './notes-native.js';

const legacyDatabase = 'pdf-reader-notes';
let migration;

function firstLegacyNote(db) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('notes');
    const cursor = tx.objectStore('notes').openCursor();
    tx.oncomplete = () => resolve(cursor.result?.value);
    tx.onabort = () => reject(tx.error ?? new Error('Не удалось прочитать прежние заметки.'));
  });
}

function removeImportedCopy(db, note) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('notes', 'readwrite');
    const store = tx.objectStore('notes');
    const key = [note.book, note.id];
    const current = store.get(key);
    current.onsuccess = () => {
      // A reader left open on the old version can still edit the browser copy.
      if (JSON.stringify(current.result) === JSON.stringify(note)) store.delete(key);
    };
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error ?? new Error('Не удалось завершить перенос заметки.'));
  });
}

async function migrateLegacyNotes() {
  if (!(await indexedDB.databases()).some(db => db.name === legacyDatabase)) return;
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open(legacyDatabase);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    let note;
    while ((note = await firstLegacyNote(db))) {
      try {
        await requestNotes({ action: 'import', book: note.book, note });
      } catch (error) {
        if (error.name !== 'NoteConflictError') throw error;
        // Two independently edited versions should both be available in the book.
        // A deterministic id also makes this recovery safe to repeat after a crash.
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(note)));
        const suffix = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
        await requestNotes({ action: 'import', book: note.book, note: { ...note, id: note.id + '-' + suffix } });
      }
      await removeImportedCopy(db, note);
    }
  } finally {
    db.close();
  }
}

async function request(requestData) {
  // All reader tabs finish the migration before making new edits on disk.
  migration ??= navigator.locks.request(legacyDatabase + '-migration', migrateLegacyNotes)
    .catch(error => { migration = undefined; throw error; });
  await migration;
  return requestNotes(requestData);
}

export function readNotes(book) {
  return request({ action: 'read', book });
}

export function createNote(book, note) {
  return request({ action: 'create', book, note });
}

export function saveNoteText(book, id, text, revision) {
  return request({ action: 'save', book, id, text, revision });
}

export function appendNoteTurn(book, id, turn) {
  return request({ action: 'append', book, id, turn: { ...turn, id: turn.id ?? crypto.randomUUID() } });
}

export function deleteNote(book, id) {
  return request({ action: 'delete', book, id });
}

export function clearNotes(book) {
  return request({ action: 'clear', book });
}
