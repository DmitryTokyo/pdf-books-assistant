"""Check the text actually sent when a PDF heading or ordinary paragraph is selected."""

import argparse
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory

from playwright.sync_api import expect, sync_playwright


smoke = runpy.run_path(str(Path(__file__).with_name("smoke-reader.py")))
TITLE = "4.3.1 Цикл проверки данных"


def make_book(browser):
    tab = browser.new_page()
    tab.set_content(f"""
      <meta charset="utf-8">
      <style>@page {{ size: A4; margin: 20mm }} h1 {{ font-size: 18px }} .break {{ break-before: page }}</style>
      <p>До начала раздела находится контрольная строка.</p>
      <h1>{TITLE}</h1><p>Сначала создаём контекст запроса.</p>
      <h2>Вложенный пример</h2><p>Это содержимое дочернего раздела.</p>
      <p class="break">Затем проверяем ответ инструмента.</p>
      <h1>4.3.2 Следующий раздел</h1><p>За границей лежит соседний материал.</p>
    """)
    data = tab.pdf(prefer_css_page_size=True, tagged=True, outline=True)
    tab.close()
    return {"name": "Разделы.pdf", "mimeType": "application/pdf", "buffer": data}


def navigate(tab, number):
    tab.locator("#page-number").fill(str(number))
    tab.locator("#page-number").press("Enter")
    expect(tab.locator("#page-number")).to_have_value(str(number))


def select_line(tab, number, first_text, last_text=None):
    """Select PDF text runs in DOM reading order, including optional TOC leaders and page label."""
    first = tab.locator(
        f'[data-page-number="{number}"] .textLayer').get_by_text(first_text, exact=True).first
    expect(first).to_be_attached()
    # The reader hides selection actions outside the visible PDF area.
    first.evaluate("el => el.scrollIntoView({block: 'center'})")
    first.evaluate("""(el, lastText) => {
      let last = el;
      if (lastText) {
        const spans = [...el.closest('.textLayer').querySelectorAll('span')];
        last = spans.slice(spans.indexOf(el) + 1).find(span => span.textContent.trim() === lastText);
        if (!last) throw Error('Missing last text run: ' + lastText);
      }
      const range = document.createRange();
      range.setStartBefore(el.firstChild); range.setEndAfter(last.lastChild);
      getSelection().removeAllRanges(); getSelection().addRange(range);
    }""", last_text)
    expect(tab.locator("#selection-text")).to_contain_text(first_text)


def read_request(tab, submit=None):
    before = tab.evaluate("window.runs.length")
    if submit:
        submit()
    else:
        tab.locator("#explain").click()
    tab.wait_for_function("count => window.runs.length > count", arg=before)
    expect(tab.locator("#stop")).to_be_hidden()
    return smoke["prompt_log"](tab, before)


def section_excerpts(tab):
    requests = read_request(tab)
    assert requests[-1]["mode"] == "explain"
    return [piece for entry in requests for piece in entry["group"] if "page" in piece]


def exercise_fixture(tab, book):
    tab.locator("#file-picker").set_input_files(book)
    expect(tab.locator("#page-count")).to_contain_text("2")
    select_line(tab, 1, TITLE)
    assert tab.evaluate("window.runs.length") == 0
    pieces = section_excerpts(tab)
    assert [piece["page"] for piece in pieces] == [1, 2], pieces
    text = " ".join(piece["text"] for piece in pieces)
    for phrase in [TITLE, "Сначала создаём", "дочернего раздела", "Затем проверяем"]:
        assert phrase in text, phrase
    for phrase in ["До начала раздела", "4.3.2", "соседний материал"]:
        assert phrase not in text, phrase

    question = tab.locator("#question")
    before = tab.evaluate("window.runs.length")
    question.fill("Зачем нужен цикл?")
    question.press("End")
    question.press("Shift+Enter")
    question.press_sequentially("Приведи пример.")
    custom = "Зачем нужен цикл?\nПриведи пример."
    expect(question).to_have_value(custom)
    assert tab.evaluate("window.runs.length") == before
    entries = read_request(tab, lambda: question.press("Enter"))
    assert entries[-1]["mode"] == "question"
    assert entries[-1]["question"] == custom
    assert [item["page"] for item in entries[-1]["group"]] == [1, 2]
    assert entries[-1]["history"], "Expected the preceding exchange for the same section"

    ordinary = "Сначала создаём контекст запроса."
    select_line(tab, 1, ordinary)
    requests = read_request(tab)
    assert len(requests) == 1
    assert requests[0]["mode"] == "explain"
    source = requests[0]["source"]
    assert source["kind"] == "quote"
    assert source["pages"] == [{"page": 1, "label": "1", "text": ordinary}], source

    tab.locator("#summary-panel > summary").click()
    chapter = tab.locator("#summary-chapter")
    option = chapter.locator("option").filter(has_text=TITLE)
    chapter.select_option(value=option.get_attribute("value"))
    entries = read_request(tab, tab.locator("#summarize").click)
    assert entries[-1]["mode"] == "summary"
    assert entries[-1]["title"] == TITLE and entries[-1]["group"] == pieces

    # The summary cites only page 2. A follow-up still needs page 1 and both boundary cuts.
    question.fill("С чего начинают?")
    follow_up = read_request(tab, lambda: question.press("Enter"))[-1]
    assert follow_up["mode"] == "question" and follow_up["question"] == "С чего начинают?"
    assert follow_up["title"] == TITLE and follow_up["group"] == pieces
    assert len(follow_up["history"]) == 2, "Unrelated discussions leaked into the summary"

    tab.locator("#summary-panel > summary").click()
    explanation = read_request(tab, tab.locator("#explain-range").click)[-1]
    assert explanation["mode"] == "explain" and explanation["history"] == []
    assert explanation["title"] == TITLE and explanation["group"] == pieces
    expect(tab.locator("#summary-form")).to_be_hidden()
    expect(tab.locator("#question-source")).to_contain_text("Объяснение")

    # The same page numbers entered manually include material outside the chapter.
    tab.locator("#summary-panel > summary").click()
    chapter.select_option(value="")
    tab.locator("#summary-range").fill("1–2")
    manual = read_request(tab, tab.locator("#explain-range").click)[-1]
    assert manual["mode"] == "explain" and not manual.get("title")
    assert "До начала раздела" in manual["group"][0]["text"]
    assert "соседний материал" in manual["group"][-1]["text"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chromium", help="path to Chromium")
    args = parser.parse_args()
    with TemporaryDirectory(prefix="pdf-section-smoke-") as work, sync_playwright() as playwright:
        browser = playwright.chromium.launch_persistent_context(
            work, executable_path=args.chromium, headless=True,
            args=["--disable-crashpad-for-testing", "--single-process"], viewport={"width": 1280, "height": 900},
        )
        try:
            fixture = make_book(browser)
            browser.route("**/*", smoke["serve_extension"])
            browser.add_init_script(smoke["NATIVE_MOCK"])
            tab = browser.pages[0]
            errors = []
            tab.on("pageerror", lambda e: errors.append(str(e)))
            tab.goto(smoke["ORIGIN"] + "/reader.html")
            exercise_fixture(tab, fixture)
            assert not errors, errors
        finally:
            browser.close()
    print("OK: heading and excerpt explanations, chapter boundaries, manual ranges and summary follow-ups.")


if __name__ == "__main__":
    main()
