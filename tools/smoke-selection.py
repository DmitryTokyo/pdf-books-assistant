"""Drag-select real PDF text and check the Chromium selection while the mouse moves."""

import argparse
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory

from playwright.sync_api import expect, sync_playwright


smoke = run_path(Path(__file__).with_name("smoke-reader.py"))
PAGES = 8
ROWS = 9


def line(page, row):
    return f"Page {page} row {row} twelve words here."


def make_book(browser):
    page = browser.new_page()
    style = """<style>@page {size: 500px 450px; margin: 30px} body {margin: 0}
               section + section {break-before: page} p {font: 18px/42px Arial; margin: 0}</style>"""
    sections = []
    for number in range(1, PAGES + 1):
        rows = (f"<p>{line(number, row)}</p>" for row in range(1, ROWS + 1))
        sections.append("<section>" + "".join(rows) + "</section>")
    page.set_content(style + "".join(sections))
    pdf = page.pdf(prefer_css_page_size=True)
    page.close()
    return {"name": "Selection.pdf", "mimeType": "application/pdf", "buffer": pdf}


def coordinates(tab, position):
    number, row, offset = position
    span = tab.locator(f'[data-page-number="{number}"] .textLayer span').filter(has_text=line(number, row)).first
    return span.evaluate("""(el, offset) => {
        const range = new Range();
        range.setStart(el.firstChild, offset);
        range.collapse(true);
        const box = range.getBoundingClientRect();
        return [box.left + 0.05, box.top + box.height / 2];
    }""", offset)


def selection(tab):
    return tab.evaluate(r"""() => {
      const s = getSelection();
      function position(node, offset) {
        const match = node?.nodeType === Node.TEXT_NODE && /^Page (\d+) row (\d+)/.exec(node.data);
        return match ? [Number(match[1]), Number(match[2]), offset] : null;
      }
      return [position(s.anchorNode, s.anchorOffset), position(s.focusNode, s.focusOffset)];
    }""")


def check_quote(tab, start, end):
    first, last = sorted((start, end))
    selected = []
    for page in range(first[0], last[0] + 1):
        rows = []
        for row in range(1, ROWS + 1):
            if first[:2] <= (page, row) <= last[:2]:
                text = line(page, row)
                if (page, row) == last[:2]:
                    text = text[:last[2]]
                if (page, row) == first[:2]:
                    text = text[first[2]:]
                rows.append(text)
        selected.append("\n".join(rows).strip())
    expected = "\n\n".join(selected)
    expect(tab.locator("#selection-text")).to_have_text(expected)
    assert tab.locator("#selection-text").text_content() == expected


def drag(tab, start, end):
    a = coordinates(tab, start)
    b = coordinates(tab, end)
    tab.mouse.move(*a)
    tab.mouse.down()
    previous = start
    for step in range(1, 31):
        point = [left + (right - left) * step / 30 for left, right in zip(a, b)]
        tab.mouse.move(*point)
        anchor, focus = selection(tab)
        assert anchor == list(start), (start, anchor)
        assert focus, ("Mouse moved into a text-layer gap", point)
        focus = tuple(focus)
        assert (previous <= focus <= end if start <= end else end <= focus <= previous), (previous, focus)
        previous = focus
    tab.mouse.up()
    assert selection(tab) == [list(start), list(end)]
    check_quote(tab, start, end)


def drag_with_scroll(tab, start, end):
    viewer = tab.locator("#pdf-pages")
    nav = tab.locator("#page-number")
    nav.fill(str(start[0]))
    nav.press("Enter")
    expect(nav).to_have_value(str(start[0]))
    x, y = coordinates(tab, start)
    box = viewer.bounding_box()
    tab.mouse.move(x, y)
    tab.mouse.down()
    downward = end > start
    edge = box["y"] + box["height"] - 1 if downward else box["y"] - 10
    tab.mouse.move(x, edge, steps=5)
    # Hold the pointer still until the target line is well inside the viewport.
    tab.wait_for_function("""([page, row]) => {
        const el = [...document.querySelectorAll('[data-page-number="' + page + '"] .textLayer span')]
          .find(el => el.textContent.startsWith('Page ' + page + ' row ' + row + ' '));
        if (!el) return false;
        const target = el.getBoundingClientRect();
        const viewer = document.querySelector('#pdf-pages').getBoundingClientRect();
        return target.top >= viewer.top + 100 && target.bottom <= viewer.bottom - 100;
    }""", arg=list(end[:2]), timeout=15000)
    # Stop edge scrolling before measuring the exact target coordinates.
    tab.mouse.move(x, box["y"] + box["height"] / 2)
    tab.mouse.move(*coordinates(tab, end))
    tab.mouse.up()
    assert selection(tab) == [list(start), list(end)], selection(tab)
    check_quote(tab, start, end)
    assert tab.locator(f'[data-page-number="{start[0]}"] canvas').count() == 0
    assert tab.locator(f'[data-page-number="{start[0]}"] .textLayer').count() == 1


def drag_with_wheel(tab):
    start, end = (1, 3, 3), (8, 5, 10)
    tab.locator("#page-number").fill("1")
    tab.locator("#page-number").press("Enter")
    tab.mouse.move(*coordinates(tab, start))
    tab.mouse.down()
    tab.mouse.wheel(0, 6000)
    expect(tab.locator("#page-number")).to_have_value("8")
    tab.mouse.move(*coordinates(tab, end))
    tab.mouse.up()
    check_quote(tab, start, end)
    assert selection(tab) == [list(start), list(end)]
    assert tab.locator(".pdf-page canvas").count() < PAGES


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chromium", help="path to a Chromium executable")
    args = parser.parse_args()
    with TemporaryDirectory(prefix="reader-selection-") as work, sync_playwright() as playwright:
        browser = playwright.chromium.launch_persistent_context(
            work, executable_path=args.chromium, headless=True,
            args=["--disable-crashpad-for-testing", "--single-process"], viewport={"width": 1280, "height": 850},
        )
        try:
            book = make_book(browser)
            browser.route("**/*", smoke["serve_extension"])
            browser.add_init_script(smoke["NATIVE_MOCK"])
            tab = browser.pages[0]
            errors = []
            tab.on("pageerror", lambda error: errors.append(str(error)))
            tab.goto(smoke["ORIGIN"] + "/reader.html")
            tab.locator("#file-picker").set_input_files(book)
            expect(tab.locator("#page-count")).to_contain_text(str(PAGES))
            for start, end in [((1, 3, 3), (1, 6, 8)), ((1, 8, 3), (2, 2, 8))]:
                drag(tab, start, end)
                drag(tab, end, start)
            drag_with_scroll(tab, (2, 3, 2), (6, 5, 10))
            drag_with_scroll(tab, (6, 5, 10), (2, 3, 2))
            drag_with_wheel(tab)
            expect(tab.locator("#selection-context")).to_be_hidden()
            expect(tab.locator("#add-note")).to_be_visible()
            assert tab.evaluate("window.runs.length") == 0
            tab.locator("#explain").click()
            tab.wait_for_function("window.runs.length > 0")
            expect(tab.locator("#stop")).to_be_hidden()
            request = smoke["prompt_data"](tab)
            assert request["mode"] == "explain"
            assert [part["page"] for part in request["group"]] == list(range(1, PAGES + 1))
            tab.locator("#question").fill("Что связывает начало и конец фрагмента?")
            tab.locator("#question").press("Enter")
            expect(tab.locator(".follow-up")).to_have_count(2)
            follow_up = smoke["prompt_data"](tab)
            assert follow_up["mode"] == "question" and follow_up["group"] == request["group"]
            tab.mouse.dblclick(*coordinates(tab, (8, 6, 2)))
            expect(tab.locator("#selection-text")).to_have_text("Page")
            assert not errors, errors
        finally:
            browser.close()
    print("OK: drag selection in both directions across lines, page breaks and virtualized pages.")


if __name__ == "__main__":
    main()
