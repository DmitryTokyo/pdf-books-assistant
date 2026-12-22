const $ = id => document.getElementById(id);
const summaryPanel = $('summary-panel');

export function submitOnEnter(field, button) {
  field.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat && !button.disabled) field.form.requestSubmit(button);
  });
}

function showPane(pane) {
  const notes = pane === 'notes';
  document.body.classList.toggle('show-assistant', pane === 'chat');
  document.body.classList.toggle('show-notes', notes);
  $('show-document').setAttribute('aria-pressed', String(pane === 'book'));
  $('show-assistant').setAttribute('aria-pressed', String(pane === 'chat'));
  $('show-notes').setAttribute('aria-pressed', String(notes));
  $('tab-chat').setAttribute('aria-pressed', String(!notes));
  $('tab-notes').setAttribute('aria-pressed', String(notes));
  $('document-pane').inert = notes;
  $('assistant-pane').inert = notes;
  $('notes-panel').hidden = !notes;
}

export function openBook() {
  showPane('book');
}

export function openChat() {
  summaryPanel.open = false;
  showPane('chat');
}

export function openNotes() {
  showPane('notes');
  $('notes-title').focus({ preventScroll: true });
}

function closeSummary() {
  summaryPanel.open = false;
  summaryPanel.querySelector('summary').focus({ preventScroll: true });
}

$('show-document').addEventListener('click', openBook);
$('close-notes').addEventListener('click', () => {
  openBook();
  const target = $('pdf-pages').hidden ? $('empty-open-file') : $('pdf-pages');
  target.focus({ preventScroll: true });
});
for (const id of ['show-assistant', 'tab-chat']) $(id).addEventListener('click', () => showPane('chat'));
for (const id of ['show-notes', 'tab-notes']) $(id).addEventListener('click', openNotes);
$('cancel-summary').addEventListener('click', closeSummary);
summaryPanel.addEventListener('keydown', event => {
  if (event.key === 'Escape' && summaryPanel.open) closeSummary();
});
$('summary-form').addEventListener('submit', () => {
  if (!$('summarize').disabled) closeSummary();
}, { capture: true });

$('file-picker').addEventListener('change', event => {
  if (!event.target.files.length) return;
  summaryPanel.open = false;
  openBook();
}, { capture: true });

$('messages').addEventListener('click', event => {
  if (!event.target.closest('a[href^="#page="]') || !$('show-document').getClientRects().length) return;
  openBook();
  $('pdf-pages').focus({ preventScroll: true });
});
