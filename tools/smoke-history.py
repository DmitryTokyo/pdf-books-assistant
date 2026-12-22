"""Reopen local books from history after restarting Chromium and removing the source files."""

import argparse
import hashlib
from urllib.parse import quote
from pathlib import Path
from runpy import run_path
import shutil
from tempfile import TemporaryDirectory

from playwright.sync_api import expect, sync_playwright


fixtures = run_path(Path(__file__).with_name("smoke-notes.py"))
reader = fixtures["smoke"]


def start_background(browser):
    # Run the extension's background message listener independently of the reader tab.
    browser.add_init_script("""{
      const channel = new BroadcastChannel('smoke-background');
      window.sendToTestWorker = message => new Promise(resolve => {
        const id = crypto.randomUUID();
        const listener = ({data}) => {
          if (data.id !== id || !data.reply) return;
          channel.removeEventListener('message', listener);
          resolve(data.reply);
        };
        channel.addEventListener('message', listener);
        channel.postMessage({id, message});
      });
    }""")
    worker = browser.new_page()
    worker.goto(reader["ORIGIN"] + "/help.html")
    worker.evaluate("""async () => {
      const channel = new BroadcastChannel('smoke-background');
      chrome.runtime.id = 'fixture';
      chrome.runtime.onInstalled = {addListener() {}};
      chrome.runtime.onMessage = {addListener(handler) {
        channel.onmessage = ({data}) => {
          if (data.message) handler(data.message, {id: 'fixture'}, reply => channel.postMessage({id:data.id,reply}));
        };
      }};
      chrome.action = {onClicked: {addListener() {}}};
      await import('./background.js');
    }""")


def choose_file(page, book):
    with page.expect_file_chooser() as picker:
        page.locator("#open-file").click()
        page.locator("#choose-file").click()
    picker.value.set_files(book)
    expect(page.locator("#file-name")).to_have_text(book.name)


def history(page, count):
    page.locator("#open-history").click()
    rows = page.locator("#history-list button")
    expect(rows).to_have_count(count)
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chromium", help="path to a Chromium executable")
    args = parser.parse_args()
    with TemporaryDirectory(prefix="reader-history-") as work, sync_playwright() as playwright:
        work = Path(work)
        shutil.copytree(reader["EXTENSION"].parent / "host", work / "host")
        host = work / "host" / "host.mjs"
        profile = work / "profile"
        book = work / "Первая книга.pdf"
        other = work / "Вторая книга.pdf"
        browser = fixtures["open_profile"](playwright, args.chromium, profile, host)
        try:
            start_background(browser)
            reader["make_book"](browser, book)
            # Exercise several Native Messaging frames with a valid PDF comment before the final trailer.
            original = book.read_bytes()
            trailer = original.rindex(b"startxref")
            book.write_bytes(original[:trailer] + (b"%" + b"x" * 800 + b"\n") * 900 + original[trailer:])
            other.write_bytes(original)
            key = hashlib.sha256(book.read_bytes()).hexdigest()
            page = browser.pages[0]
            page.goto(reader["ORIGIN"] + "/reader.html")
            history(page, 0)
            expect(page.locator("#history-status")).to_contain_text("появятся книги")
            page.locator("#close-history").click()
            choose_file(page, book)
            # Scroll the PDF itself. A reader need not use the page-number input to bookmark a page.
            page.locator('[data-page-number="3"]').evaluate("el => el.scrollIntoView({block:'start'})")
            expect(page.locator("#page-number")).to_have_value("3")
            choose_file(page, other)
            page.locator("#page-number").fill("2")
            page.locator("#page-number").press("Enter")
            choose_file(page, book)
            expect(page.locator("#page-number")).to_have_value("3")
            rows = history(page, 2)
            expect(rows.first).to_contain_text(book.name)
            expect(rows.filter(has_text=other.name)).to_contain_text("2 из 4")
            page.locator("#close-history").click()
            page.locator("#next-page").click()
            expect(page.locator("#page-number")).to_have_value("4")
            page.close()
            reopened = browser.new_page()
            reopened.goto(reader["ORIGIN"] + "/reader.html")
            rows = history(reopened, 2)
            expect(rows.filter(has_text=book.name)).to_contain_text("4 из 4")
        finally:
            browser.close()
        copies = list((work / "notes" / "books").glob("*.pdf"))
        assert len(copies) == 2 and any(hashlib.sha256(path.read_bytes()).hexdigest() == key for path in copies)
        book.unlink()
        other.unlink()

        # A fresh profile has no source path, browser cache, IndexedDB or retained file handle.
        browser = fixtures["open_profile"](playwright, args.chromium, work / "fresh-profile", host)
        try:
            start_background(browser)
            page = browser.pages[0]
            page.goto(reader["ORIGIN"] + "/reader.html")
            page.set_viewport_size({"width": 390, "height": 830})
            rows = history(page, 2)
            row = rows.filter(has_text=book.name)
            expect(row).to_contain_text("4 из 4")
            row.click()
            expect(page.locator("#file-name")).to_have_text(book.name)
            expect(page.locator("#page-number")).to_have_value("4")
            expect(page.locator('[data-page-number="4"] .textLayer')).to_contain_text("Осина")
            rows = history(page, 2)
            rows.filter(has_text=other.name).click()
            expect(page.locator("#file-name")).to_have_text(other.name)
            expect(page.locator("#page-number")).to_have_value("2")
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")

            # HTTP smoke fixtures supply the bytes Chrome would grant to the extension for a file: URL.
            browser.route("**/source.pdf", lambda route: route.fulfill(body=original, content_type="application/pdf"))
            page.add_init_script("""{
              const fetchUrl = window.fetch;
              window.fetch = (input, ...args) => fetchUrl(input instanceof URL && input.protocol === 'file:'
                ? '/source.pdf' : input, ...args);
            }""")
            reader_url = reader["ORIGIN"] + "/reader.html#file="
            page.goto(reader_url + quote(other.as_uri() + "#page=1", safe=""))
            # A change of hash alone does not reload the reader module.
            page.reload()
            expect(page.locator("#file-name")).to_have_text(other.name)
            expect(page.locator("#page-number")).to_have_value("1")

        finally:
            browser.close()
    print("OK: file picker, scroll position, duplicate detection, history across profiles, cached PDF copies.")


if __name__ == "__main__":
    main()
