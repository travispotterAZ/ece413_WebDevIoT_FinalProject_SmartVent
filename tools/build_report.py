"""Builds the SmartVent PDF report from docs/report/REPORT.md.

Edit the Markdown, then run from the repository root:
    uv run --with reportlab python tools/build_report.py

Output: docs/SmartVent_Report.pdf

Supported Markdown (a small subset, enough for the report):
    # Title, ## Section, ### Subsection
    paragraphs, "- " bullets, "1. " numbered lists, | tables |, ``` code blocks ```
    `code`, **bold**, *italic*, [text](url) and bare https:// links
    ![Caption](images/photo.png)   image, path relative to docs/report/
    [[TODO: text]]                  highlighted placeholder for missing content
    <!-- pagebreak -->              start a new page
    <!-- toc -->                    table of contents
"""

import re
import sys
from pathlib import Path

from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import inch
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import (
    Image, KeepTogether, ListFlowable, ListItem, PageBreak, Paragraph,
    SimpleDocTemplate, Spacer, Table, TableStyle, XPreformatted,
)
from reportlab.platypus.tableofcontents import TableOfContents

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "docs" / "report" / "REPORT.md"
OUTPUT = ROOT / "docs" / "SmartVent_Report.pdf"
FONTS = Path("C:/Windows/Fonts")

ACCENT = colors.HexColor("#1F6FEB")
TEXT = colors.HexColor("#1C2430")
MUTED = colors.HexColor("#5B6675")
BORDER = colors.HexColor("#D5DBE3")
SHADE = colors.HexColor("#F4F6F8")


# ---------- Fonts ----------

def register_fonts():
    """Arial and Consolas when available (Windows), else the built-in fonts."""
    try:
        for name, file in [("Body", "arial.ttf"), ("Body-Bold", "arialbd.ttf"),
                           ("Body-Italic", "ariali.ttf"), ("Body-BoldItalic", "arialbi.ttf"),
                           ("Mono", "consola.ttf")]:
            pdfmetrics.registerFont(TTFont(name, str(FONTS / file)))
        pdfmetrics.registerFontFamily("Body", normal="Body", bold="Body-Bold",
                                      italic="Body-Italic", boldItalic="Body-BoldItalic")
        return "Body", "Body-Bold", "Mono"
    except Exception:
        return "Helvetica", "Helvetica-Bold", "Courier"


BODY, BOLD, MONO = register_fonts()

STYLES = {
    "title": ParagraphStyle("title", fontName=BOLD, fontSize=28, leading=34,
                            textColor=TEXT, spaceBefore=1.6 * inch, spaceAfter=14),
    "subtitle": ParagraphStyle("subtitle", fontName=BODY, fontSize=13, leading=18,
                               textColor=MUTED, spaceAfter=10),
    "h2": ParagraphStyle("h2", fontName=BOLD, fontSize=17, leading=21, textColor=ACCENT,
                         spaceBefore=14, spaceAfter=8, keepWithNext=1),
    "h3": ParagraphStyle("h3", fontName=BOLD, fontSize=12.5, leading=16, textColor=TEXT,
                         spaceBefore=10, spaceAfter=5, keepWithNext=1),
    "body": ParagraphStyle("body", fontName=BODY, fontSize=10, leading=14.2,
                           textColor=TEXT, spaceAfter=7),
    "cell": ParagraphStyle("cell", fontName=BODY, fontSize=8.8, leading=11.4, textColor=TEXT),
    "cellhead": ParagraphStyle("cellhead", fontName=BOLD, fontSize=8.8, leading=11.4,
                               textColor=colors.white),
    "code": ParagraphStyle("code", fontName=MONO, fontSize=7.6, leading=9.6, textColor=TEXT),
    "caption": ParagraphStyle("caption", fontName=BODY, fontSize=9, leading=12,
                              textColor=MUTED, alignment=TA_CENTER, spaceAfter=10),
    "tochead": ParagraphStyle("tochead", fontName=BOLD, fontSize=12.5, leading=16,
                              textColor=TEXT, spaceAfter=6),
    "toc1": ParagraphStyle("toc1", fontName=BODY, fontSize=10.5, leading=16, leftIndent=0),
    "toc2": ParagraphStyle("toc2", fontName=BODY, fontSize=9.5, leading=13, leftIndent=16,
                           textColor=MUTED),
}


# ---------- Inline formatting ----------

def esc(text):
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def inline(text):
    """Converts inline Markdown to ReportLab paragraph markup."""
    saved = []

    def keep(markup):
        saved.append(markup)
        return f"\x00{len(saved) - 1}\x00"

    def link(url, label):
        return keep(f'<a href="{esc(url)}" color="#1F6FEB">{label}</a>')

    def bare_url(m):
        url = m.group(0)
        trail = ""
        while url and url[-1] in ".,;:)":
            trail = url[-1] + trail
            url = url[:-1]
        return link(url, esc(url)) + trail

    text = re.sub(r"`([^`]+)`",
                  lambda m: keep(f'<font face="{MONO}">{esc(m.group(1))}</font>'), text)
    text = re.sub(r"\[\[TODO:\s*([^\]]+)\]\]",
                  lambda m: keep('<span backColor="#FFF3B0" color="#B42318"><b>TO ADD:</b> '
                                 f"{esc(m.group(1))}</span>"), text)
    text = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", lambda m: link(m.group(2), esc(m.group(1))), text)
    text = re.sub(r"https?://[^\s<>\x00]+", bare_url, text)
    text = esc(text)
    text = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", text)
    text = re.sub(r"(?<!\*)\*([^*]+)\*(?!\*)", r"<i>\1</i>", text)
    while "\x00" in text:
        text = re.sub(r"\x00(\d+)\x00", lambda m: saved[int(m.group(1))], text)
    return text


# ---------- Block builders ----------

def make_table(rows, width):
    header, body = rows[0], rows[1:]
    ncols = len(header)
    # Column widths in proportion to content length, within limits.
    weights = []
    for c in range(ncols):
        longest = max(len(r[c]) if c < len(r) else 0 for r in rows)
        weights.append(min(max(longest, 10), 70))
    total = sum(weights)
    widths = [width * w / total for w in weights]

    data = [[Paragraph(inline(h), STYLES["cellhead"]) for h in header]]
    for r in body:
        r = r + [""] * (ncols - len(r))
        data.append([Paragraph(inline(c), STYLES["cell"]) for c in r[:ncols]])

    table = Table(data, colWidths=widths, repeatRows=1, hAlign="LEFT")
    style = [
        ("BACKGROUND", (0, 0), (-1, 0), ACCENT),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("GRID", (0, 0), (-1, -1), 0.5, BORDER),
        ("LEFTPADDING", (0, 0), (-1, -1), 5),
        ("RIGHTPADDING", (0, 0), (-1, -1), 5),
        ("TOPPADDING", (0, 0), (-1, -1), 3.5),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 3.5),
    ]
    for i in range(2, len(data), 2):
        style.append(("BACKGROUND", (0, i), (-1, i), SHADE))
    table.setStyle(TableStyle(style))
    return [table, Spacer(1, 9)]


def make_code(lines, width):
    block = XPreformatted(esc("\n".join(lines)), STYLES["code"])
    box = Table([[block]], colWidths=[width])
    box.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, -1), SHADE),
        ("BOX", (0, 0), (-1, -1), 0.5, BORDER),
        ("LEFTPADDING", (0, 0), (-1, -1), 8),
        ("TOPPADDING", (0, 0), (-1, -1), 6),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
    ]))
    return [box, Spacer(1, 9)]


def make_list(items, numbered):
    flow = ListFlowable(
        [ListItem(Paragraph(inline(t), STYLES["body"]), leftIndent=14) for t in items],
        bulletType="1" if numbered else "bullet",
        bulletFontName=BODY, bulletFontSize=9.5,
        leftIndent=14, bulletColor=MUTED,
        start="1" if numbered else "•",
    )
    return [flow, Spacer(1, 2)]


def make_image(path, caption, width):
    img_path = (SOURCE.parent / path).resolve()
    if not img_path.exists():
        return [Paragraph(inline(f"[[TODO: missing image {path}]]"), STYLES["body"])]
    img = Image(str(img_path))
    scale = min(width / img.imageWidth, 4.2 * inch / img.imageHeight, 1.0)
    img.drawWidth, img.drawHeight = img.imageWidth * scale, img.imageHeight * scale
    return [KeepTogether([img, Paragraph(inline(caption), STYLES["caption"])])]


def parse(markdown, width):
    story = []
    lines = markdown.splitlines()
    i = 0
    seen_title = False
    para = []

    def flush():
        if para:
            text = " ".join(s.strip() for s in para)
            style = STYLES["subtitle"] if not any(
                isinstance(f, Paragraph) and f.style.name.startswith("h") for f in story
            ) and seen_title else STYLES["body"]
            story.append(Paragraph(inline(text), style))
            para.clear()

    while i < len(lines):
        line = lines[i]
        s = line.strip()

        if s.startswith("```"):
            flush()
            block = []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith("```"):
                block.append(lines[i])
                i += 1
            story += make_code(block, width)
        elif s == "<!-- pagebreak -->":
            flush()
            story.append(PageBreak())
        elif s == "<!-- toc -->":
            flush()
            toc = TableOfContents()
            toc.levelStyles = [STYLES["toc1"], STYLES["toc2"]]
            story += [Spacer(1, 0.35 * inch),
                      Paragraph("Contents", STYLES["tochead"]), toc]
        elif s.startswith("# "):
            flush()
            story.append(Paragraph(inline(s[2:]), STYLES["title"]))
            seen_title = True
        elif s.startswith("## "):
            flush()
            story.append(Paragraph(inline(s[3:]), STYLES["h2"]))
        elif s.startswith("### "):
            flush()
            story.append(Paragraph(inline(s[4:]), STYLES["h3"]))
        elif s.startswith("|"):
            flush()
            rows = []
            while i < len(lines) and lines[i].strip().startswith("|"):
                cells = [c.strip() for c in lines[i].strip().strip("|").split("|")]
                if not all(re.fullmatch(r":?-{3,}:?", c) for c in cells):
                    rows.append(cells)
                i += 1
            story += make_table(rows, width)
            continue
        elif re.match(r"^(- |\d+\. )", s):
            flush()
            numbered = bool(re.match(r"^\d+\. ", s))
            items = []
            while i < len(lines) and re.match(r"^(- |\d+\. )", lines[i].strip()):
                items.append(re.sub(r"^(- |\d+\. )", "", lines[i].strip()))
                i += 1
                # Continuation lines indented under the item.
                while i < len(lines) and lines[i].startswith("  ") and lines[i].strip() \
                        and not re.match(r"^(- |\d+\. )", lines[i].strip()):
                    items[-1] += " " + lines[i].strip()
                    i += 1
            story += make_list(items, numbered)
            continue
        elif m := re.fullmatch(r"!\[([^\]]*)\]\(([^)]+)\)", s):
            flush()
            story += make_image(m.group(2), m.group(1), width)
        elif not s:
            flush()
        else:
            para.append(s)
        i += 1
    flush()
    return story


# ---------- Document ----------

class ReportDoc(SimpleDocTemplate):
    def afterFlowable(self, flowable):
        # Section headings feed the table of contents and the PDF outline.
        if isinstance(flowable, Paragraph) and flowable.style.name in ("h2", "h3"):
            level = 0 if flowable.style.name == "h2" else 1
            text = flowable.getPlainText()
            key = "sec-" + re.sub(r"\W+", "-", text)
            self.canv.bookmarkPage(key)
            self.canv.addOutlineEntry(text, key, level=level, closed=level > 0)
            self.notify("TOCEntry", (level, text, self.page, key))


def page_decor(canvas, doc):
    if doc.page == 1:
        return
    canvas.saveState()
    canvas.setFont(BODY, 8)
    canvas.setFillColor(MUTED)
    canvas.drawString(doc.leftMargin, 0.5 * inch, "SmartVent Final Project Report, ECE 413 Fall 2026")
    canvas.drawRightString(letter[0] - doc.rightMargin, 0.5 * inch, f"Page {doc.page}")
    canvas.setStrokeColor(BORDER)
    canvas.line(doc.leftMargin, 0.65 * inch, letter[0] - doc.rightMargin, 0.65 * inch)
    canvas.restoreState()


def main():
    doc = ReportDoc(str(OUTPUT), pagesize=letter, leftMargin=0.85 * inch,
                    rightMargin=0.85 * inch, topMargin=0.8 * inch, bottomMargin=0.85 * inch,
                    title="SmartVent: Final Project Report",
                    author="Travis Potter, Josh Dokken, Andrew Kostick")
    story = parse(SOURCE.read_text(encoding="utf-8"), doc.width)
    doc.multiBuild(story, onFirstPage=page_decor, onLaterPages=page_decor)
    todos = SOURCE.read_text(encoding="utf-8").count("[[TODO:")
    print(f"Wrote {OUTPUT.relative_to(ROOT)} ({doc.page} pages, {todos} TO ADD placeholders)")


if __name__ == "__main__":
    sys.exit(main())
