"""Offline smoke test for creating, editing and discussing a note from a PDF selection."""

import argparse
import hashlib
import json
from pathlib import Path
from runpy import run_path
import shutil
import struct
import subprocess
from tempfile import TemporaryDirectory
from textwrap import indent
from threading import Timer

from playwright.sync_api import expect, sync_playwright


smoke = run_path(Path(__file__).with_name("smoke-reader.py"))
sections = run_path(Path(__file__).with_name("smoke-section.py"))


def start_host(host):
    return subprocess.Popen(["node", str(host)], cwd=host.parent, stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def send_frame(proc, frame):
    body = json.dumps(frame).encode()
    proc.stdin.write(struct.pack("<I", len(body)) + body)
    proc.stdin.flush()


def read_frame(proc):
    header = proc.stdout.read(4)
    if len(header) != 4:
        raise RuntimeError(proc.stderr.read().decode() or "Lost native host")
    size, = struct.unpack("<I", header)
    return json.loads(proc.stdout.read(size))


def run_notes_host(host, frames):
    replies = []
    with start_host(host) as proc:
        timeout = Timer(30, proc.kill)
        timeout.start()
        try:
            for frame in frames:
                send_frame(proc, frame)
            while True:
                replies.append(read_frame(proc))
                if replies[-1]["type"] in ("notes-end", "error"):
                    return replies
        finally:
            proc.stdin.close()
            proc.wait()
            timeout.cancel()


class BookTransfers:
    def __init__(self, host):
        self.host = host
        self.ports = {}

    def exchange(self, frame):
        key = frame["id"]
        if key not in self.ports:
            self.ports[key] = start_host(self.host)
        proc = self.ports[key]
        timeout = Timer(30, proc.kill)
        timeout.start()
        try:
            send_frame(proc, frame)
            reply = read_frame(proc)
            if reply["type"] in ("book-done", "error"):
                self.disconnect(key)
            return reply
        finally:
            timeout.cancel()

    def disconnect(self, key):
        proc = self.ports.pop(key)
        with proc:
            proc.stdin.close()
            proc.wait(timeout=5)

    def close(self):
        for key in list(self.ports):
            self.disconnect(key)


def check_concurrent_writes(page):
    result = page.evaluate("""async () => {
        const {createNote, saveNoteText, appendNoteTurn, readNotes} = await import('./notes-store.js');
        const book = 'a'.repeat(64), id = crypto.randomUUID();
        const note = await createNote(book, {id, time: Date.now(), text: 'initial', pages:[1], quote:'Q', context:'C'});
        const writes = await Promise.allSettled([
            saveNoteText(book, id, 'first edit', note.revision),
            appendNoteTurn(book, id, {id: crypto.randomUUID(), question: 'Q', answer: 'A'}),
            saveNoteText(book, id, 'second edit', note.revision),
        ]);
        const failures = writes.filter(w => w.status === 'rejected').map(w => ({
            name: w.reason.name, currentText: w.reason.note?.text
        }));
        return {failures, saved: (await readNotes(book))[0]};
    }""")
    saved = result["saved"]
    assert saved["text"] in ["first edit", "second edit"]
    assert result["failures"] == [{"name": "NoteConflictError", "currentText": saved["text"]}]
    assert [(t["question"], t["answer"]) for t in saved["turns"]] == [("Q", "A")]


def check_note_headings(content):
    expect(content.get_by_role("heading")).to_have_count(2)
    for tag, text, size in (("h3", "Описание инструмента", "23px"), ("h4", "Примеры", "19px")):
        heading = content.locator(tag)
        expect(heading).to_have_text(text)
        expect(heading).to_have_css("font-size", size)
        expect(heading).to_have_css("font-weight", "600")


def check_json_examples(page):
    # Test the display fallback in isolation, without saving a synthetic note.
    card = {"name": "Пункт  7", "detail": {"text": "<button>**текст**", "value": 4}}
    compact = json.dumps(card, ensure_ascii=False, separators=(",", ":"))
    pretty = json.dumps(card, ensure_ascii=False, indent=2)
    cases = [
        (compact, pretty),
        (f"```json\n{compact}\n```", pretty),
        (f"```text\n{compact}\n```", compact),
        (f"`{compact}`", None),
        ('{"id":9007199254740993,"pending":true}', None),
        ('{"key":1,"key":2}', None),
        ('{"unfinished":', None),
    ]
    for source, expected in cases:
        result = page.evaluate("""async source => {
            const {formatNote, renderNoteMarkdown} = await import('./note-markdown.js');
            const fragment = document.createElement('article');
            const text = ['## Записи', '', '### Формат', '', source, '', '### Текст', '', 'Образец.'].join('\\n');
            renderNoteMarkdown(fragment, text);
            return {
                headings: [...fragment.querySelectorAll('h4')].map(el => el.textContent),
                example: fragment.querySelector('pre')?.textContent ?? null,
                literal: !fragment.querySelector('button, pre *'),
                unchanged: formatNote(text) === text,
            };
        }""", source)
        assert result == {"headings": ["Формат", "Текст"], "example": expected,
                          "literal": True, "unchanged": True}, result


def check_section_note(page, book):
    title = sections["TITLE"]
    page.locator("#file-picker").set_input_files(book)
    expect(page.locator("#page-count")).to_contain_text("2")
    sections["select_line"](page, 1, title)
    page.locator("#add-note").click()
    expect(page.locator("#note-preview")).to_be_visible()
    creation = smoke["prompt_data"](page)
    assert creation["quote"] == title and creation["context"] == "", creation
    section = creation["section"]
    assert section["title"] == title and not section["condensed"] and not section["missing"], section
    assert [part["page"] for part in section["parts"]] == [1, 2], section
    assert [" ".join(part["text"].split()) for part in section["parts"]] == [
        f"{title} Сначала создаём контекст запроса. Вложенный пример Это содержимое дочернего раздела.",
        "Затем проверяем ответ инструмента.",
    ], section

    # Persist the section boundaries, then read the source again from the PDF.
    key = hashlib.sha256(book["buffer"]).hexdigest()
    saved, = page.evaluate("async key => (await import('./notes-store.js')).readNotes(key)", key)
    assert saved["pages"] == [1, 2] and saved["quote"] == title, saved
    assert saved["section"] and "Затем проверяем" not in json.dumps(saved, ensure_ascii=False), saved
    page.reload()
    page.locator("#file-picker").set_input_files(book)
    expect(page.locator("#page-count")).to_contain_text("2")
    page.locator("#tab-notes").click()
    expect(page.locator("#note-preview")).to_be_visible()
    question = "Что проверяют после создания контекста?"
    page.locator("#note-question").fill(question)
    page.locator("#note-send").click()
    expect(page.locator("#note-history .message-assistant")).to_have_count(1)
    discussion = smoke["prompt_data"](page)
    assert discussion["question"] == question and discussion["note"] == saved["text"], discussion
    assert discussion["quote"] == title and discussion["context"] == "", discussion
    assert discussion["section"] == section, discussion


def exercise(page, book):
    quote = "белой корой."
    edited = "# Проверка правила\n\n- Выбери пример.\n- Сравни результат с условием.\n\nМетка <button>Далее</button>."
    question = "Сформулируй условие короче."
    example = '{\n  "timezone": "UTC"\n}'
    plain = "## Пример\n\n- **Текст** <button> без разметки"
    partial = ("## Описание инструмента\n\n- **Примеры аргументов** показывают формат `timezone`.\n\n"
               "### Примеры\n\n"
               f"  ```json\n{indent(example, '  ')}\n  ```\n\n```text\n{plain}")
    rest = "\n```\n\nКонец примера."
    answer = partial + rest
    page.goto(smoke["ORIGIN"] + "/reader.html")
    page.locator("#file-picker").set_input_files(book)
    expect(page.locator("#page-count")).to_contain_text("4")
    page.locator("#page-number").fill("2")
    page.locator("#page-number").press("Enter")
    phrase = page.locator('[data-page-number="2"] .textLayer span').filter(has_text=quote).first
    reader = page.locator("#pdf-pages")
    phrase.wait_for()
    reader.evaluate("el => el.scrollBy(0, 40)")
    reading_position = reader.evaluate("el => el.scrollTop")
    phrase.evaluate("""(span, quote) => {
        const node = span.firstChild;
        const start = node.textContent.indexOf(quote);
        const range = new Range();
        range.setStart(node, start);
        range.setEnd(node, start + quote.length);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
    }""", quote)
    expect(page.locator("#selection-text")).to_have_text(quote)
    page.evaluate("window.answerMode = 'missing'")
    page.locator("#add-note").click()
    expect(page.locator("#note-status")).to_contain_text("./host/install.sh")
    page.evaluate("window.answerMode = 'answer'")
    page.locator("#note-retry").click()
    editor = page.locator("#note-text")
    preview = page.locator("#note-preview")
    expect(preview).to_be_visible()
    expect(preview.locator("h3")).to_have_text("Заметка к странице 2")
    expect(preview.locator("p")).to_have_text("Тестовый ответ [p:2] [p:3].")
    expect(editor).to_be_hidden()
    panel = page.locator("#notes-panel")
    expect(panel).to_be_visible()
    expect(page.locator("#document-pane")).to_be_hidden()
    expect(page.locator("#assistant-pane")).to_be_hidden()
    assert panel.bounding_box()["width"] >= page.viewport_size["width"] * .95
    desktop_notes = page.locator("#note-navigation button[data-note-id]")
    expect(desktop_notes).to_have_count(1)
    expect(desktop_notes.first).to_be_visible()
    expect(page.locator("#note-list")).to_be_hidden()
    copy_id = page.locator("#note-copy-id")
    first_id = desktop_notes.first.get_attribute("data-note-id")
    expect(desktop_notes.first.locator("small")).to_have_text("PDF 2")
    expect(panel).not_to_contain_text(first_id[:8])
    # Keep the system clipboard untouched.
    page.evaluate("() => { navigator.clipboard.writeText = async value => { window.copiedId = value; }; }")
    copy_id.click()
    expect(copy_id).to_have_text("Скопировано")
    assert page.evaluate("window.copiedId") == first_id
    prompt = smoke["prompt_data"](page)
    assert prompt["quote"] == quote and "Берёза отличается" in prompt["context"], prompt
    page.locator("#note-edit").click()
    expect(editor).to_be_visible()
    bounds = editor.bounding_box()
    assert bounds["width"] > 500 and bounds["height"] >= 150, bounds
    editor.fill(edited)
    page.locator("#close-notes").click()
    expect(panel).to_be_hidden()
    expect(page.locator("#document-pane")).to_be_visible()
    expect(page.locator("#page-number")).to_have_value("2")
    assert abs(reader.evaluate("el => el.scrollTop") - reading_position) <= 1
    page.locator("#tab-notes").click()
    expect(editor).to_be_visible()
    expect(editor).to_have_value(edited)
    page.locator("#note-save").click()
    expect(editor).to_be_hidden()
    expect(preview.get_by_role("heading")).to_have_text("Проверка правила")
    expect(preview.locator("ul li")).to_have_text(["Выбери пример.", "Сравни результат с условием."])
    expect(preview).to_contain_text("<button>Далее</button>")
    expect(preview.locator("button")).to_have_count(0)
    page.locator("#note-edit").click()
    expect(editor).to_have_value(edited)
    page.locator("#note-finish").click()
    expect(preview).to_be_visible()

    page.evaluate("window.answerMode = 'stream'")
    field = page.locator("#note-question")
    field.fill(question)
    page.locator("#note-send").click()
    page.wait_for_function("typeof window.emitPart === 'function'")
    turns = page.locator("#note-turns")
    expect(turns.locator(".message-user .message-body")).to_have_text(question)
    expect(turns.locator("#note-status")).to_have_text("Формируется ответ…")
    expect(panel.locator(":scope > .note-status-row")).to_have_count(0)
    expect(field).to_have_value("")
    turns.get_by_role("button", name="Остановить").click()
    expect(turns.locator("#note-status")).to_have_text("Запрос остановлен.")
    turns.get_by_role("button", name="Повторить").click()
    expect(turns.locator("#note-status")).to_have_text("Формируется ответ…")
    expect(turns.locator(".message-user")).to_have_count(1)
    field.fill("Приведи")
    prompt = smoke["prompt_data"](page)
    assert prompt["note"] == edited and prompt["question"] == question, prompt
    assert prompt["quote"] == quote and "Берёза отличается" in prompt["context"], prompt
    page.evaluate("answer => window.emitPart(answer)", partial)
    expect(turns.locator("#note-live-answer li strong")).to_have_text("Примеры аргументов")
    live = turns.locator("#note-live-answer")
    check_note_headings(live)
    assert live.locator("pre").all_text_contents() == [example, plain]
    assert "```" not in live.text_content()
    page.evaluate("answer => window.emitPart(answer)", rest)
    page.evaluate("window.finishStream()")
    expect(turns.locator("#note-pending")).to_have_count(0)
    expect(turns.locator(".message-user")).to_have_count(1)
    expect(turns).to_contain_text(question)
    expect(turns.locator(".message-assistant li code")).to_have_text("timezone")
    expect(preview.get_by_role("heading")).to_have_text("Проверка правила")
    saved_answer = turns.locator("#note-history .message-assistant .note-markdown").first
    check_note_headings(saved_answer)
    proposed = saved_answer.inner_html()
    page.locator(".note-apply").click()
    expect(page.locator(".note-apply")).to_be_disabled()
    assert preview.inner_html() == proposed
    check_note_headings(preview)
    assert preview.locator("pre").all_text_contents() == [example, plain]
    expect(preview.locator("pre *")).to_have_count(0)
    expect(preview.locator("p").last).to_have_text("Конец примера.")
    assert "```" not in preview.text_content()
    expect(preview.locator("li code")).to_have_text("timezone")
    expect(page.locator("#messages .message")).to_have_count(0)

    page.evaluate("window.answerMode = 'answer'")
    expect(field).to_have_value("Приведи")
    field.press("End")
    field.press("Shift+Enter")
    field.press_sequentially("пример.")
    expect(field).to_have_value("Приведи\nпример.")
    field.press("Enter")
    expect(field).to_have_value("")
    expect(turns).to_contain_text("Приведи пример.")
    data = smoke["prompt_data"](page)
    assert data["note"] == answer
    assert data["history"] == [{"question": question, "answer": answer}], data

    # Switching files must cancel a generation still waiting for the host.
    page.locator(".note-source summary").click()
    page.locator("#note-pages button").click()
    expect(panel).to_be_hidden()
    expect(page.locator("#pdf-pages")).to_be_focused()
    expect(page.locator("#page-number")).to_have_value("2")
    page.evaluate("window.answerMode = 'hold'")
    run_count = page.evaluate("window.runs.length")
    phrase.evaluate("""el => {
        const range = new Range(); range.selectNodeContents(el);
        getSelection().removeAllRanges(); getSelection().addRange(range);
    }""")
    page.locator("#add-note").click()
    page.wait_for_function("previous => window.runs.length > previous", arg=run_count)
    other = {"name": book.name, "mimeType": "application/pdf", "buffer": book.read_bytes() + b"\n% another edition\n"}
    page.locator("#file-picker").set_input_files(other)
    page.wait_for_function("window.cancellations.length === 2")
    expect(page.locator("#question")).to_be_enabled()
    page.locator("#tab-notes").click()
    expect(page.locator("#notes-empty")).to_be_visible()
    expect(copy_id).to_be_hidden()
    expect(editor).to_be_hidden()

    # Reopen by content under a different name at a phone-size viewport.
    renamed = book.with_name("Переименованная книга.pdf")
    renamed.write_bytes(book.read_bytes())
    page.set_viewport_size({"width": 390, "height": 830})
    page.reload()
    page.locator("#file-picker").set_input_files(renamed)
    expect(page.locator("#page-count")).to_contain_text("4")
    page.locator("#show-notes").click()
    expect(preview.locator("li code")).to_have_text("timezone")
    check_note_headings(preview)
    check_note_headings(saved_answer)
    expect(page.locator("#document-pane")).to_be_hidden()
    assert preview.locator("pre").all_text_contents() == [example, plain]
    expect(page.locator("#note-list")).to_be_visible()
    expect(page.locator("#note-navigation")).to_be_hidden()
    expect(page.locator("#note-list option")).to_have_count(1)
    expect(turns).to_contain_text(question)
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")

    other["name"] = renamed.name
    page.locator("#file-picker").set_input_files(other)
    expect(page.locator("#question")).to_be_enabled()
    page.locator("#show-notes").click()
    expect(page.locator("#notes-empty")).to_be_visible()
    expect(editor).to_be_hidden()
    page.locator("#file-picker").set_input_files(book)
    expect(page.locator("#question")).to_be_enabled()
    page.locator("#show-notes").click()
    expect(preview.locator("li code")).to_have_text("timezone")

    # A second excerpt in the same book gets a separate editable note and thread.
    expect(panel).not_to_contain_text(first_id[:8])
    expect(page.locator("#note-list")).to_have_value(first_id)
    page.locator(".note-source summary").click()
    expect(page.locator("#note-quote")).to_have_text(quote)
    page.locator("#note-pages button").click()
    expect(panel).to_be_hidden()
    expect(page.locator("#document-pane")).to_be_visible()
    expect(page.locator("#page-number")).to_have_value("2")
    heading = page.locator('[data-page-number="2"] .textLayer span').filter(has_text="Деревья").first
    heading.evaluate("""el => {
        const range = new Range();
        range.selectNodeContents(el);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
    }""")
    expect(page.locator("#selection-text")).to_have_text("Деревья")
    page.locator("#add-note").click()
    expect(page.locator("#note-list option")).to_have_count(2)
    expect(preview.locator("h3")).to_have_text("Заметка к странице 2")
    expect(preview.locator("p")).to_have_text("Тестовый ответ [p:2] [p:3].")
    expect(turns).to_be_empty()
    second_id = page.locator("#note-list").input_value()
    expect(panel).not_to_contain_text(second_id[:8])
    page.evaluate("() => { navigator.clipboard.writeText = async () => { throw Error('Denied'); }; }")
    copy_id.click()
    expect(copy_id).to_have_text("Не удалось скопировать")
    expect(panel).not_to_contain_text(second_id[:8])
    draft = "\n\n".join(f"Абзац {n}. Черновик второй заметки." for n in range(1, 21))
    page.locator("#note-edit").click()
    editor.fill(draft)
    page.locator("#note-finish").click()
    expect(preview).to_be_visible()
    expect(preview).to_contain_text("Абзац 20.")
    page.locator("#note-edit").click()
    expect(editor).to_have_value(draft)
    page.locator("#note-list").select_option(first_id)
    expect(copy_id).to_have_text("Копировать ID")
    expect(preview).to_be_visible()
    expect(preview.locator("li code")).to_have_text("timezone")
    expect(turns).to_contain_text(question)
    page.set_viewport_size({"width": 1360, "height": 980})
    page.locator(f'#note-navigation button[data-note-id="{second_id}"]').click()
    page.evaluate("() => { navigator.clipboard.writeText = async value => { window.copiedId = value; }; }")
    copy_id.click()
    expect(copy_id).to_have_text("Скопировано")
    assert page.evaluate("window.copiedId") == second_id
    expect(editor).to_be_visible()
    expect(editor).to_have_value(draft)
    expect(page.locator("#note-save")).to_be_enabled()
    page.locator("#note-revert").click()
    expect(editor).to_have_value("## Заметка к странице 2\n\nТестовый ответ [p:2] [p:3].")
    page.set_viewport_size({"width": 390, "height": 830})


def seed_legacy(page, note):
    page.evaluate("""note => new Promise((resolve, reject) => {
        const request = indexedDB.open('pdf-reader-notes', 1);
        request.onupgradeneeded = () => {
            const store = request.result.createObjectStore('notes', {keyPath: ['book', 'id']});
            store.createIndex('byBook', 'book');
        };
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const db = request.result;
            const tx = db.transaction('notes', 'readwrite');
            tx.objectStore('notes').put(note);
            tx.oncomplete = () => { db.close(); resolve(); };
            tx.onabort = () => { db.close(); reject(tx.error); };
        };
    })""", note)


def legacy_count(page):
    return page.evaluate("""async () => {
        if (!(await indexedDB.databases()).some(db => db.name === 'pdf-reader-notes')) return 0;
        return new Promise((resolve, reject) => {
            const request = indexedDB.open('pdf-reader-notes');
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const db = request.result;
                const count = db.transaction('notes').objectStore('notes').count();
                count.onsuccess = () => { db.close(); resolve(count.result); };
            };
        });
    }""")


def check_migration(page, book):
    key = hashlib.sha256(book.read_bytes()).hexdigest()
    note = {"id": "test-migration-id", "book": key, "time": 100, "pages": [2],
            "text": "Старая заметка", "quote": "Берёза", "context": "Деревья", "revision": 3,
            "turns": [{"question": "Старый вопрос", "answer": "Старый ответ"}]}
    seed_legacy(page, note)
    page.reload()
    page.locator("#file-picker").set_input_files(book)
    page.locator("#show-notes").click()
    expect(page.locator("#note-list option")).to_have_count(3)
    page.locator("#note-list").select_option(note["id"])
    expect(page.locator("#note-turns")).to_contain_text("Старый ответ")
    assert legacy_count(page) == 0
    page.locator("#note-edit").click()
    page.locator("#note-text").fill("Изменено после переноса")
    page.locator("#note-save").click()
    expect(page.locator("#note-preview")).to_have_text("Изменено после переноса")

    # Simulate restarting after a successful disk commit but before legacy cleanup.
    seed_legacy(page, note)
    page.reload()
    page.locator("#file-picker").set_input_files(book)
    page.locator("#show-notes").click()
    expect(page.locator("#note-list option")).to_have_count(3)
    page.locator("#note-list").select_option(note["id"])
    expect(page.locator("#note-preview")).to_have_text("Изменено после переноса")
    expect(page.locator("#note-turns .message-assistant")).to_have_count(1)
    assert legacy_count(page) == 0
    return note["id"]


def open_profile(playwright, chromium, profile, host):
    browser = playwright.chromium.launch_persistent_context(
        str(profile), executable_path=chromium, headless=True,
        args=["--disable-crashpad-for-testing", "--single-process"],
        viewport={"width": 1360, "height": 980},
    )
    browser.route("**/*", smoke["serve_extension"])
    browser.expose_function("notesHost", lambda frames: run_notes_host(host, frames))
    transfers = BookTransfers(host)
    browser.expose_function("bookHost", transfers.exchange)
    browser.on("close", lambda *_: transfers.close())
    browser.add_init_script(smoke["NATIVE_MOCK"])
    return browser


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chromium", help="path to a Chromium executable")
    args = parser.parse_args()
    with TemporaryDirectory(prefix="reader-notes-") as work, sync_playwright() as playwright:
        work = Path(work)
        shutil.copytree(smoke["EXTENSION"].parent / "host", work / "host")
        host = work / "host" / "host.mjs"
        browser = open_profile(playwright, args.chromium, work / "profile", host)
        try:
            book = work / "Книга.pdf"
            smoke["make_book"](browser, book)
            page = browser.pages[0]
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.goto(smoke["ORIGIN"] + "/reader.html")
            check_json_examples(page)
            check_concurrent_writes(page)
            check_section_note(page, sections["make_book"](browser))
            exercise(page, book)
            legacy_id = check_migration(page, book)
            assert not errors, errors
        finally:
            browser.close()
        assert (work / "notes" / "notes.sqlite").is_file()
        clean = open_profile(playwright, args.chromium, work / "fresh-profile", host)
        try:
            page = clean.pages[0]
            page.goto(smoke["ORIGIN"] + "/reader.html")
            page.locator("#file-picker").set_input_files(book)
            page.locator("#tab-notes").click()
            expect(page.locator("#note-navigation button[data-note-id]")).to_have_count(3)
            page.locator(f'#note-navigation button[data-note-id="{legacy_id}"]').click()
            expect(page.locator("#note-preview")).to_have_text("Изменено после переноса")
            expect(page.locator("#note-turns")).to_contain_text("Старый ответ")
            assert legacy_count(page) == 0
        finally:
            clean.close()
    print("OK: section and excerpt notes, book isolation, native disk storage, repeat migration and fresh profile.")


if __name__ == "__main__":
    main()
