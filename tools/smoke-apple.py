"""Open a PDF from a temporary Apple Books folder, highlight text and check the saved file."""

import argparse
import os
from pathlib import Path
from runpy import run_path
import shutil
from tempfile import TemporaryDirectory
import time

from playwright.sync_api import expect, sync_playwright


fixtures = run_path(Path(__file__).with_name("smoke-notes.py"))
reader = fixtures["smoke"]


def open_from_apple(page, name):
    if page.locator("#empty-open-apple").is_visible():
        page.locator("#empty-open-apple").click()
    else:
        page.locator("#open-file").click()
        page.locator("#open-apple").click()
    row = page.locator("#apple-list button").filter(has_text=name)
    expect(row).to_have_count(1)
    row.click()
    expect(page.locator("#file-name")).to_have_text(name)


def highlight(page, number, text):
    layer = page.locator(f'[data-page-number="{number}"] .textLayer')
    layer.scroll_into_view_if_needed()
    expect(layer).to_contain_text(text)
    layer.locator("span", has_text=text).first.select_text()
    page.locator("#highlight").click()


def check_highlights(page, keep=None):
    page.locator("#toggle-highlights").click()
    rows = page.locator("#highlights-results button")
    expect(rows).to_have_text(["стр. 1 · Задача книги состоит в изучении деревьев.",
                               "стр. 2 · Берёза отличается белой корой."])
    if keep:
        page.screenshot(path=keep / "highlights.png")
    page.locator("#highlights-query").fill("ЗАДАЧА  книги")
    expect(rows).to_have_count(1)
    rows.click()
    expect(page.locator("#page-number")).to_have_value("1")
    expect(page.locator("#highlights-panel")).to_be_hidden()
    page.locator("#toggle-highlights").click()
    page.locator("#highlights-query").fill("")
    rows.last.click()
    expect(page.locator("#page-number")).to_have_value("2")


def wait_export(folder, count):
    for _ in range(100):
        files = list(folder.glob("*.md"))
        if files and f"Highlights: {count}\n" in files[0].read_text():
            assert len(files) == 1
            return files[0].read_text()
        time.sleep(.1)
    raise AssertionError(f"The text file does not have {count} highlights")


def yellow_pixels(page, number):
    return page.locator(f'[data-page-number="{number}"] canvas').evaluate("""canvas => {
      const {data} = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
      let count = 0;
      for (let i = 0; i < data.length; i += 4) if (data[i] > 230 && data[i + 1] > 180 && data[i + 2] < 160) count++;
      return count;
    }""")


def wait_yellow(page, number):
    for _ in range(50):
        if page.locator(f'[data-page-number="{number}"] canvas').count() and yellow_pixels(page, number) > 100:
            return
        page.wait_for_timeout(100)
    raise AssertionError(f"No highlight on page {number}")


def wait_change(page, path, before):
    for _ in range(100):
        if path.read_bytes() != before:
            return path.read_bytes()
        page.wait_for_timeout(100)
    raise AssertionError("The file did not change: " + page.locator("#document-status").inner_text())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chromium", help="path to a Chromium executable")
    parser.add_argument("--keep", type=Path, help="folder for the highlighted PDF and a screenshot")
    args = parser.parse_args()
    with TemporaryDirectory(prefix="reader-apple-") as work, sync_playwright() as playwright:
        work = Path(work)
        shutil.copytree(reader["EXTENSION"].parent / "host", work / "host")
        folder = work / "Library/Mobile Documents/iCloud~com~apple~iBooks/Documents"
        folder.mkdir(parents=True)
        book = folder / "Книга.pdf"
        browser = fixtures["open_profile"](playwright, args.chromium, work / "profile", work / "host/host.mjs")
        # The host finds the Apple Books folder from HOME. The browser already runs with the real one.
        os.environ["HOME"] = str(work)
        try:
            reader["make_book"](browser, book)
            original = book.read_bytes()
            page = browser.pages[0]
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.goto(reader["ORIGIN"] + "/reader.html")
            if args.keep:
                page.screenshot(path=args.keep / "empty.png")
            open_from_apple(page, book.name)
            highlight(page, 1, "Задача")
            first = wait_change(page, book, original)
            assert first.startswith(original), "The save must only append to the original"
            wait_yellow(page, 1)
            highlight(page, 2, "Берёза")
            second = wait_change(page, book, first)
            assert second.count(b"/Highlight") >= 2
            exported = wait_export(work / "notes/highlights", 2)
            assert "> Задача книги состоит в изучении деревьев." in exported
            check_highlights(page, args.keep)
            if args.keep:
                shutil.copy(book, args.keep / "highlighted.pdf")
                page.locator("#open-file").click()
                page.screenshot(path=args.keep / "reader.png")
                page.locator("#close-open").click()

            open_from_apple(page, book.name)
            expect(page.locator("#page-number")).to_have_value("2")

            # The changed file is still the same book, and its highlights come from the file.
            page.reload()
            page.locator("#open-history").click()
            rows = page.locator("#history-list button")
            expect(rows).to_have_count(1)
            rows.click()
            expect(page.locator("#page-number")).to_have_value("2")
            wait_yellow(page, 2)
            check_highlights(page)

            # Another program changed the file. The reader must keep that version.
            changed = second + b"\n% other program\n"
            book.write_bytes(changed)
            highlight(page, 2, "Берёза")
            expect(page.locator("#document-status")).to_contain_text("Открыта новая версия")
            assert book.read_bytes() == changed
            highlight(page, 2, "Деревья")
            wait_change(page, book, changed)
            assert [path.name for path in folder.iterdir()] == [book.name]
            wait_export(work / "notes/highlights", 3)

            # Another device changed the open file. The button must read the file again.
            book.write_bytes(first)
            page.locator("#question").fill("Черновик")
            page.locator("#toggle-highlights").click()
            page.locator("#sync-highlights").click()
            expect(page.locator("#highlights-status")).to_have_text("Всего: 1")
            expect(page.locator("#highlights-file")).to_contain_text("Файл для агента")
            expect(page.locator("#question")).to_have_value("Черновик")
            wait_export(work / "notes/highlights", 1)
            if args.keep:
                page.screenshot(path=args.keep / "synced.png")
            page.locator("#toggle-highlights").click()

            page.set_viewport_size({"width": 390, "height": 830})
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            if args.keep:
                page.screenshot(path=args.keep / "narrow.png")

            for agent, visible in (("Macintosh", True), ("Windows NT 10.0", False), ("X11; Linux x86_64", False)):
                other = browser.new_page()
                other.on("pageerror", lambda error: errors.append(str(error)))
                other.add_init_script(f"Object.defineProperty(navigator, 'userAgent', {{ value: '{agent}' }})")
                other.goto(reader["ORIGIN"] + "/reader.html")
                expect(other.locator("#empty-open-apple")).to_be_visible(visible=visible)
                other.locator("#open-file").click()
                expect(other.locator("#choose-file")).to_be_visible()
                expect(other.locator("#open-apple")).to_be_visible(visible=visible)
                other.close()
            assert not errors, errors
        finally:
            browser.close()
    print("OK: Apple Books list, highlights in the file, stable history, external change, text file for agents.")


if __name__ == "__main__":
    main()
