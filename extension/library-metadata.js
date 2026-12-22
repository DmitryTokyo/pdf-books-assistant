import { requestNotes } from './notes-native.js';

let tail = Promise.resolve();
let queued;

// A new reader tab can request the history as the previous tab is closing.
// The service worker commits earlier page changes before returning that list.
export function enqueueLibraryRequest(request) {
  if (!['libraryList', 'libraryVisit', 'libraryPosition'].includes(request?.action)) {
    return Promise.reject(new Error('Неизвестный запрос к истории чтения.'));
  }
  if (request.action === 'libraryPosition' && queued?.request.action === request.action &&
      queued.request.book === request.book) {
    if (request.at >= queued.request.at) queued.request = request;
    return queued.done;
  }

  const item = { request };
  queued = item;
  item.done = tail.then(() => {
    if (queued === item) queued = undefined;
    return requestNotes(item.request);
  });
  tail = item.done.catch(() => {});
  return item.done;
}
