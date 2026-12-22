import { enqueueLibraryRequest } from './library-metadata.js';

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type !== 'library-metadata' || sender.id !== chrome.runtime.id) return;
  enqueueLibraryRequest(message.request).then(result => reply({ result }), error => reply({ error: error.message }));
  return true;
});

chrome.runtime.onInstalled.addListener(async () => {
  const { reopenAfterUpdate } = await chrome.storage.local.get('reopenAfterUpdate');
  if (!reopenAfterUpdate) return;
  await chrome.storage.local.remove('reopenAfterUpdate');
  const reader = new URL(chrome.runtime.getURL('reader.html'));
  reader.hash = new URLSearchParams(reopenAfterUpdate).toString();
  await chrome.tabs.create({ url: reader.href });
});

chrome.action.onClicked.addListener((tab) => {
  const reader = new URL(chrome.runtime.getURL('reader.html'));
  if (tab.url?.startsWith('file:')) {
    try {
      const file = new URL(tab.url);
      if (/\.pdf$/iu.test(decodeURIComponent(file.pathname))) {
        reader.hash = new URLSearchParams({ file: file.href }).toString();
      }
    } catch {
      // The reader can always open a file from the system picker.
    }
  }
  void chrome.tabs.create({ url: reader.href });
});
