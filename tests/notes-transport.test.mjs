import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requestNotes } from '../extension/notes-native.js';

// Port delivery is ordered. Simulate Chrome's UTF-8 conversion at every frame boundary.
function mockPort(t, reply) {
  let closed = false;
  const received = [];
  const port = {
    disconnect() { closed = true; },
    onDisconnect: { addListener(fn) { port.lost = fn; } },
    onMessage: { addListener(fn) { port.deliver = fn; } },
    postMessage({type, id, text}) {
      if (type === 'notes-chunk') {
        assert.ok(text.length <= 32 * 1024);
        received.push(Buffer.from(text).toString());
      } else {
        assert.equal(type, 'notes-end');
        reply(port, id, JSON.parse(received.join('')));
      }
    },
  };
  t.mock.method(globalThis.chrome.runtime, 'connectNative', () => port);
  t.after(() => assert.ok(closed));
}

test('native notes transport', async t => {
  const previous = globalThis.chrome;
  globalThis.chrome = {runtime: {connectNative() {}}};
  t.after(() => { if (previous === undefined) delete globalThis.chrome; else globalThis.chrome = previous; });

  await t.test('transfers a large Unicode history intact', async t => {
    const request = {action: 'import', note: {text: ''}};
    // Put the first emoji precisely across a naive slice boundary.
    const prefix = JSON.stringify(request).indexOf('""') + 1;
    request.note.text = 'ж'.repeat(32767 - prefix) + '🪶'.repeat(300000);
    mockPort(t, (port, id, actual) => {
      assert.deepEqual(actual, request);
      const json = JSON.stringify({result: actual.note});
      for (let i = 0; i < json.length; i += 23456) {
        port.deliver({type: 'notes-chunk', id, text: json.slice(i, i + 23456)});
      }
      port.deliver({type: 'notes-end', id});
    });
    assert.deepEqual(await requestNotes(request), request.note);
  });

  await t.test('preserves conflicts and the current revision', async t => {
    const error = {name: 'NoteConflictError', message: 'Conflict', note: {revision: 2}};
    mockPort(t, (port, id) => {
      port.deliver({type: 'notes-chunk', id, text: JSON.stringify({error})});
      port.deliver({type: 'notes-end', id});
    });
    await assert.rejects(requestNotes({action: 'save'}), error);
  });

  await t.test('reports a lost host before the final frame', async t => {
    mockPort(t, port => port.lost());
    await assert.rejects(requestNotes({action: 'read'}), /хранилищем заметок/);
  });
});
