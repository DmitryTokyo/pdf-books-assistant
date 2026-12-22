// Each completed exchange has its own record so independent reader tabs can append safely.
let database;
function openDatabase() {
  if (!database) {
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open('pdf-reader-chats', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore('generations');
        const turns = db.createObjectStore('turns', { keyPath: ['book', 'id'] });
        turns.createIndex('byBook', 'book');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch(error => { database = undefined; throw error; });
  }
  return database;
}

export async function bookKey(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function transaction(mode, use) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['generations', 'turns'], mode);
    const result = use(tx.objectStore('generations'), tx.objectStore('turns'));
    tx.oncomplete = () => resolve(result());
    tx.onabort = () => reject(tx.error ?? new Error('Запись прервана.'));
  });
}

export function readChat(book) {
  return transaction('readonly', (versions, turns) => {
    const version = versions.get(book);
    const records = turns.index('byBook').getAll(book);
    return () => ({
      generation: version.result ?? 0,
      turns: records.result.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id)),
    });
  });
}

export function appendTurn(book, generation, turn) {
  return transaction('readwrite', (versions, turns) => {
    const version = versions.get(book);
    let saved = false;
    version.onsuccess = () => {
      if ((version.result ?? 0) !== generation) return;
      turns.put({ ...turn, book });
      saved = true;
    };
    return () => saved;
  });
}

export function eraseChat(book) {
  return transaction('readwrite', (versions, turns) => {
    const version = versions.get(book);
    let generation;
    version.onsuccess = () => {
      generation = (version.result ?? 0) + 1;
      versions.put(generation, book);
      turns.delete(IDBKeyRange.bound([book], [book, []]));
    };
    return () => generation;
  });
}
