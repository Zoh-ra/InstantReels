"""
Extraction of the Swedish verse translation "Den ädla Koranen" (Kent Asante Wennerström, SSFU)
from the publisher's PDF into a private, structured dataset.

Principles (see docs/translations/sv-wennerstrom.md):
- Direct text extraction only (the PDF has a real text layer); no OCR, no language model.
- The translation is identified by its typography: Cambria (Bold) at 10 pt, left column.
  Commentary (Cambria 9 pt), footnotes (7 pt), Arabic (KFGQPC / ArabicTypesetting) and page
  furniture are excluded, never rewritten.
- The only text changes are mechanical PDF reconstructions, each one logged:
  joining wrapped lines, removing soft hyphens (U+00AD), undoing line-end hyphenation,
  NBSP -> space, collapsing runs of spaces, Unicode NFC, and mapping the salawat glyph of the
  Arabic symbol font (drawn as "J") to U+FDFA (ﷺ).
- Anything uncertain is flagged for manual review, never guessed.

Usage (from the repo root):
  private/.venv/Scripts/python -I scripts/translations/extract_sv_wennerstrom.py \
      --pdf private/translations/sv-wennerstrom/source/sv-koranen-ar.pdf \
      --out private/translations/sv-wennerstrom
"""
from __future__ import annotations

import argparse
import collections
import csv
import hashlib
import json
import re
import sys
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path

import pymupdf

TRANSLATOR_ID = "sv.wennerstrom"
SOURCE_KEY = "sv.wennerstrom.ssfu-2023-ebook"
FIRST_CONTENT_PAGE = 17  # 1-based; pages 1-16 are title, contents, preface, transliteration table

ARABIC_INDIC = str.maketrans("٠١٢٣٤٥٦٧٨٩", "0123456789")
SYMBOL_FONT_PREFIX = "\\325\\341\\346\\307\\312"  # Arabic symbol font (salawat glyph drawn as "J")
VERSE_START = re.compile(r"^(\d{1,3})\.\s")
# Typesetting variants seen in the PDF ("69 . Ät", " 11. Utom", "54.”Dessa"): accepted ONLY when the
# number is exactly the expected next verse, and logged.
VERSE_START_TOLERANT = re.compile(r"^\s*(\d{1,3})\s?\.\s*(?=\S)")
INLINE_VERSE = re.compile(r"(?<=[.!?,;:”’)\]])\s+(\d{1,3})\.\s+[A-ZÅÄÖ”]")
SURA_HEADING = re.compile(r"^Sura\s+(\d{1,3})\b")


def load_hafs_counts(repo: Path) -> list[int]:
    src = (repo / "packages/importer/src/hafs.ts").read_text(encoding="utf-8")
    body = src.split("HAFS_VERSE_COUNTS: readonly number[] = [", 1)[1].split("];", 1)[0]
    counts = [int(x) for x in re.findall(r"\d+", body)]
    assert len(counts) == 114 and sum(counts) == 6236, "unexpected Hafs verse counts"
    return counts


def is_translation_span(s: dict) -> bool:
    f, size = s["font"], round(s["size"], 1)
    if size != 10.0:
        return False
    # Regular Cambria at 10 pt is commentary typeset at the wrong size on a few pages (2:162, 5:5, 22:17):
    # only Bold / BoldItalic belong to the translation.
    return f in ("Cambria-Bold", "Cambria-BoldItalic") or f.startswith(SYMBOL_FONT_PREFIX)


@dataclass
class Line:
    page: int
    y: float
    text: str
    styles: set = field(default_factory=set)
    symbols: list = field(default_factory=list)


@dataclass
class Verse:
    surah: int
    verse: int
    pages: list = field(default_factory=list)
    lines: list = field(default_factory=list)
    flags: list = field(default_factory=list)


def page_events(page: pymupdf.Page, pno: int):
    """Yields ('heading', y, n) / ('line', y, Line) / ('arabic_end', y, n) sorted top to bottom."""
    events = []
    rows: dict[float, list] = collections.defaultdict(list)
    for b in page.get_text("dict", flags=0)["blocks"]:
        for l in b.get("lines", []):
            for s in l["spans"]:
                t = s["text"]
                if not t.strip() and not is_translation_span(s):
                    continue
                f, size = s["font"], round(s["size"], 1)
                if f == "Cambria-Bold" and size == 11.0:
                    m = SURA_HEADING.match(t.strip())
                    if m:
                        events.append(("heading", s["bbox"][1], int(m.group(1))))
                    continue
                if f.startswith("KFGQPC"):
                    m = re.search(r"([٠-٩0-9]+)\s*$", t)  # some ornaments map to Western digits
                    if m:
                        events.append(("arabic_end", s["bbox"][1], int(m.group(1).translate(ARABIC_INDIC))))
                    continue
                if is_translation_span(s) or (f == "Cambria" and size == 10.0):
                    # baseline (origin y) groups spans of one visual line, incl. the symbol-font glyph
                    rows[round(s["origin"][1] / 1.5)].append(s)
    for key in sorted(rows):
        spans = sorted(rows[key], key=lambda s: s["bbox"][0])
        if any(s["font"] == "Cambria" for s in spans):
            # a commentary row typeset at 10 pt: its bold-italic keyword is commentary too
            spans = [s for s in spans if s["font"] not in ("Cambria", "Cambria-BoldItalic")]
            if not spans:
                continue
        text, styles, symbols = "", set(), []
        for s in spans:
            if s["font"].startswith(SYMBOL_FONT_PREFIX):
                symbols.append(s["text"])
                text += "ﷺ" if s["text"].strip() == "J" else f"⟦SYMBOL:{s['text']}⟧"
            else:
                if s["font"] != "Cambria-Bold" and re.fullmatch(r"[\s\W]*", s["text"]):
                    pass  # bold-italic space/punctuation glyph: no style significance
                else:
                    styles.add(s["font"])
                text += s["text"]
        y = min(s["bbox"][1] for s in spans)
        events.append(("line", y, Line(pno, y, text, styles, symbols)))
    events.sort(key=lambda e: e[1])
    return events


def join_lines(lines: list[Line], corpus_words: collections.Counter, log: list) -> str:
    SHY = "­"
    out = ""
    for i, ln in enumerate(lines):
        t = ln.text.replace(" ", " ").rstrip()
        nxt = t.lstrip()
        if i == 0:
            out = t
            continue
        if out.endswith(SHY):
            out = out[:-1] + nxt
            log.append("soft-hyphen line break joined")
        elif re.search(r"\S-$", out) and re.match(r"(eller|och|samt|resp\.?)(?=\s|$)", nxt):
            # Swedish suspended compound ("häst- eller kamelryttare"): hyphen and space are kept
            out = out + " " + nxt
            log.append("suspended compound kept: '- " + nxt.split()[0] + "'")
        elif re.search(r"\S-$", out) and re.match(r"[a-zåäöāīū]", nxt):
            head = re.search(r"(\S+)-$", out).group(1)
            tail = re.match(r"(\S+)", nxt).group(1)
            hw = re.sub(r"\W+$", "", head.split("-")[-1] + tail)
            hyph = re.sub(r"\W+$", "", head.split("-")[-1] + "-" + tail)
            joined_seen, hyph_seen = corpus_words[hw.lower()], corpus_words[hyph.lower()]
            if hyph_seen and not joined_seen:
                out = out + nxt
                log.append(f"line-end hyphen kept: {hyph} (attested hyphenated elsewhere)")
            else:
                out = out[:-1] + nxt
                if joined_seen:
                    log.append(f"hyphenation undone: {hyph} -> {hw} (joined form attested)")
                else:
                    log.append(f"REVIEW hyphenation undone without attestation: {hyph} -> {hw}")
        elif re.search(r"\S-$", out) and re.match(r"[A-ZÅÄÖĀĪŪṢṬḤẒḌŜ‘ʻ]", nxt):
            # a hyphen before a capital is a real hyphen (Arabic article "as-Sāmirī", "al-…", proper-noun
            # compounds): joined WITHOUT a space, hyphen kept — never undone, never a suspended compound
            out = out + nxt
            log.append(f"line-end hyphen before a capital kept and joined: {re.search(r'(\S+)-$', out[: len(out) - len(nxt)]).group(1)}-{nxt.split()[0]}")
        else:
            out = out + " " + nxt
    out = out.replace(SHY, "")
    out = re.sub(r"[ \t]+", " ", out).strip()
    return unicodedata.normalize("NFC", out)


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--pdf", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--repo", default=".")
    ap.add_argument("--manual-review", default=None, help="JSON of manual verification decisions (private)")
    a = ap.parse_args()
    repo, out = Path(a.repo), Path(a.out)
    pdf_path = Path(a.pdf)
    counts = load_hafs_counts(repo)
    sha = hashlib.sha256(pdf_path.read_bytes()).hexdigest()
    doc = pymupdf.open(pdf_path)

    verses: dict[tuple, Verse] = {}
    order: list[tuple] = []
    anomalies: list[dict] = []
    preambles: list[dict] = []
    arabic_refs: set = set()
    arabic_ends_per_page: collections.Counter = collections.Counter()
    swedish_ends_per_page: collections.Counter = collections.Counter()
    headings: list[tuple] = []
    surah, current = 0, None
    pending_preamble: list[Line] = []

    def anomaly(kind, ref, page, detail):
        anomalies.append({"kind": kind, "ref": ref, "page": page, "detail": detail})

    for pidx in range(FIRST_CONTENT_PAGE - 1, doc.page_count):
        pno = pidx + 1
        for kind, y, val in page_events(doc[pidx], pno):
            if kind == "heading":
                headings.append((pno, val))
                if val == surah:
                    anomaly("continuation_heading", f"{val}", pno, "same sura heading repeated (new part/DEL)")
                    continue
                if val != surah + 1:
                    anomaly("heading_sequence", f"{val}", pno, f"sura {val} follows sura {surah}")
                if pending_preamble:
                    preambles.append({"surah": surah, "page": pending_preamble[0].page, "text": " ".join(l.text for l in pending_preamble)})
                surah, current, pending_preamble = val, None, []
            elif kind == "arabic_end":
                arabic_ends_per_page[pno] += 1
                if surah:
                    last = max((v for (s_, v) in arabic_refs if s_ == surah), default=0)
                    rev = int(str(val)[::-1])
                    arabic_refs.add((surah, rev if rev == last + 1 and val != last + 1 else val))
            else:
                ln: Line = val
                m = VERSE_START.match(ln.text)
                expected = (current[1] + 1) if current and current[0] == surah else 1
                tolerant = False
                if not m:
                    mt = VERSE_START_TOLERANT.match(ln.text)
                    if mt and int(mt.group(1)) == expected:
                        m, tolerant = mt, True
                if m:
                    n = int(m.group(1))
                    if n != expected:
                        anomaly("verse_sequence", f"{surah}:{n}", pno, f"expected {surah}:{expected}, line: {ln.text[:80]!r}")
                    key = (surah, n)
                    if key in verses:
                        anomaly("duplicate_verse", f"{surah}:{n}", pno, ln.text[:80])
                        key = (surah, n, "dup", pno)
                    if pending_preamble:
                        preambles.append({"surah": surah, "page": pending_preamble[0].page, "text": " ".join(l.text for l in pending_preamble)})
                        pending_preamble = []
                    ln = Line(ln.page, ln.y, ln.text[m.end():], ln.styles, ln.symbols)
                    verses[key] = Verse(surah, n, [pno], [ln])
                    if tolerant:
                        verses[key].flags.append(f"verse_number_typeset_variant:{m.group(0).strip()!r}")
                    order.append(key)
                    current = key
                elif current and current[0] == surah:
                    v = verses[current]
                    v.lines.append(ln)
                    if pno not in v.pages:
                        v.pages.append(pno)
                else:
                    pending_preamble.append(ln)
    if pending_preamble:
        preambles.append({"surah": surah, "page": pending_preamble[0].page, "text": " ".join(l.text for l in pending_preamble)})

    # corpus of words seen unbroken inside lines, to decide line-end hyphenation
    corpus = collections.Counter()
    for v in verses.values():
        for ln in v.lines:
            for w in re.findall(r"[\wÅÄÖåäö\-]+", ln.text.replace("­", "")):
                corpus[w.lower()] += 1
    # also count commentary/other text? No: only the translation corpus is used, to stay independent.

    review = {}
    if a.manual_review:
        for e in json.loads(Path(a.manual_review).read_text(encoding="utf-8"))["entries"]:
            review.setdefault(e["ref"], []).append(e)
    printed = {}
    for pidx in range(doc.page_count):
        for b in doc[pidx].get_text("dict", flags=0)["blocks"]:
            for l in b.get("lines", []):
                for s_ in l["spans"]:
                    if s_["font"] == "Cambria" and round(s_["size"], 1) == 8.0 and s_["text"].strip().isdigit():
                        printed[pidx + 1] = int(s_["text"].strip())

    records = []
    for key in order:
        v = verses[key]
        log: list[str] = []
        text = join_lines(v.lines, corpus, log)
        flags = list(v.flags)
        manual = []
        for e in review.get(f"{v.surah}:{v.verse}", []):
            if e["op"] == "remove_suffix":
                if not text.endswith(e["find"]):
                    raise SystemExit(f"manual-review mismatch {e['ref']}: suffix not found")
                text = text[: -len(e["find"])].rstrip()
                log.append(f"manual: commentary suffix removed (PDF p.{e['pdf_page']})")
            elif e["op"] == "replace":
                if text.count(e["find"]) != 1:
                    raise SystemExit(f"manual-review mismatch {e['ref']}: '{e['find']}' found {text.count(e['find'])}x")
                text = text.replace(e["find"], e["replace"])
                log.append(f"manual: {e['find']!r} -> {e['replace']!r} (PDF p.{e['pdf_page']})")
            manual.append(e)
        styles = set().union(*(l.styles for l in v.lines))
        if styles - {"Cambria-Bold"}:
            flags.append("style_mix:" + ",".join(sorted(styles - {"Cambria-Bold"})))
        if any(l.symbols for l in v.lines):
            flags.append("salawat_glyph_mapped" if all(s.strip() == "J" for l in v.lines for s in l.symbols) else "unknown_symbol_glyph")
        if "�" in text:
            flags.append("replacement_character")
        if not text:
            flags.append("empty")
        if text and text[-1] not in ".!?,;:”’)]–—-…" :
            flags.append("no_final_punctuation")
        if INLINE_VERSE.search(text):
            flags.append("possible_inline_verse_number")
        if re.search(r"\(\s*[TBK](\s*,\s*[TBK])*\s*\)\s*$", text):
            flags.append("commentary_marker_at_end")
        if len(v.pages) > 1:
            flags.append("spans_pages")
        if any(x.startswith("REVIEW") for x in log):
            flags.append("hyphenation_unattested")
        if len(key) > 2:
            flags.append("duplicate")
        blocking = {"empty", "replacement_character", "unknown_symbol_glyph", "possible_inline_verse_number",
                    "commentary_marker_at_end", "duplicate", "hyphenation_unattested"}
        if manual:
            status = "manually_verified"
        elif any(f.split(":")[0] in blocking for f in flags) or any(f.startswith("style_mix") for f in flags):
            status = "needs_review"
        else:
            status = "auto_validated"
        records.append({
            "id": f"{TRANSLATOR_ID}:{v.surah}:{v.verse}",
            "surah": v.surah,
            "verse": v.verse,
            "ref": f"{v.surah}:{v.verse}",
            "language_code": "sv",
            "translator_id": TRANSLATOR_ID,
            "source_key": SOURCE_KEY,
            "text": text,
            "text_sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
            "pdf_pages": v.pages[0] if len(v.pages) == 1 else f"{v.pages[0]}-{v.pages[-1]}",
            "pdf_page_list": v.pages,
            "printed_pages": sorted({printed.get(p) for p in v.pages if printed.get(p)}),
            "raw_lines": [l.text for l in v.lines],
            "reconstruction": log,
            "flags": flags,
            "validation_status": status,
        })

    # ---- structural validation against Hafs counts and the Arabic verse-end numerals ----
    got = {(r["surah"], r["verse"]) for r in records if "duplicate" not in r["flags"]}
    expected = {(s + 1, v + 1) for s, n in enumerate(counts) for v in range(n)}
    missing = sorted(expected - got)
    extra = sorted(got - expected)
    arabic_missing = sorted(expected - arabic_refs)
    sw_vs_ar = sorted(arabic_refs - got)
    per_surah = []
    for s, n in enumerate(counts, start=1):
        k = sum(1 for r in records if r["surah"] == s and "duplicate" not in r["flags"])
        per_surah.append({"surah": s, "expected": n, "extracted": k, "ok": k == n})
    lengths = sorted(len(r["text"]) for r in records)
    # Independent cross-check: each Arabic verse block ends with a verse-number ornament. The number of
    # Arabic verse endings on a page must equal the number of Swedish verses whose LAST line is on that page.
    for r in records:
        swedish_ends_per_page[r["pdf_page_list"][-1]] += 1
    page_mismatch = [{"page": p_, "arabic_verse_ends": arabic_ends_per_page[p_], "swedish_verse_ends": swedish_ends_per_page[p_]}
                     for p_ in sorted(set(arabic_ends_per_page) | set(swedish_ends_per_page))
                     if arabic_ends_per_page[p_] != swedish_ends_per_page[p_]]

    out.joinpath("dataset").mkdir(parents=True, exist_ok=True)
    out.joinpath("reports").mkdir(parents=True, exist_ok=True)
    meta = {
        "source_key": SOURCE_KEY,
        "translator_id": TRANSLATOR_ID,
        "language_code": "sv",
        "title": "Den ädla Koranen med översättning av dess versers innebörd på svenska",
        "translator": "Kent Asante Wennerström (Abdulhalim Joseph), via his firm Kitab",
        "publisher": "Skandinaviska stiftelsen för utbildning (SSFU), info@ssfu.se, www.ssfu.se",
        "copyright": "© Skandinaviska stiftelsen för utbildning 2023 (as printed on PDF page 2)",
        "isbn": "978-91-85557-47-9 (e-bok, PDF page 2); print edition ISBN 9789185557202 (SSFU 2022, per Libris/Legimus)",
        "edition": "E-book edition in 30 parts (DEL 1-30) with Arabic source text and explanatory commentary; PDF created 2023-07-10 (Adobe InDesign 18.0)",
        "pdf_file": pdf_path.name,
        "pdf_sha256": sha,
        "pdf_pages": doc.page_count,
        "pdf_metadata": doc.metadata,
        "provenance_note": "Downloaded by the project owner (copy also hosted at d1.islamhouse.com/data/sv/ih_books/single/sv-koranen-ar.pdf). "
                           "The translator states on laskoranen.se/bakgrund that the foundation published the full translation before he had finished "
                           "and reviewed it; his own complete edition is announced for 2027. This PDF must NOT be presumed to be the translator's final approved text.",
        "license_status": "restricted",
        "license_notes": "No license or redistribution permission found in the PDF or online. All rights reserved by default. "
                         "Private technical evaluation only until written permission from SSFU (and the translator) is obtained.",
        "extraction": {"tool": f"PyMuPDF {pymupdf.VersionBind}", "method": "direct text layer, typography-based (Cambria 10 pt = translation)",
                       "ocr_used": False, "first_content_page": FIRST_CONTENT_PAGE},
    }
    (out / "dataset/source-metadata.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    (out / "dataset/sv-wennerstrom.verses.json").write_text(json.dumps(records, ensure_ascii=False, indent=1), encoding="utf-8")
    with open(out / "dataset/sv-wennerstrom.verses.csv", "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["id", "surah", "verse", "ref", "language_code", "translator_id", "text", "text_sha256", "pdf_pages", "validation_status", "flags"])
        for r in records:
            w.writerow([r["id"], r["surah"], r["verse"], r["ref"], r["language_code"], r["translator_id"], r["text"], r["text_sha256"],
                        r["pdf_pages"], r["validation_status"], "|".join(r["flags"])])
    with open(out / "reports/needs-review.csv", "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["ref", "pdf_pages", "flags", "reconstruction", "text"])
        for r in records:
            if r["validation_status"] != "auto_validated":
                w.writerow([r["ref"], r["pdf_pages"], "|".join(r["flags"]), " / ".join(r["reconstruction"]), r["text"]])
    summary = {
        "pdf_sha256": sha,
        "pages_total": doc.page_count,
        "pages_processed": doc.page_count - FIRST_CONTENT_PAGE + 1,
        "surah_headings": len({h[1] for h in headings}),
        "surahs_with_verses": len({r["surah"] for r in records}),
        "records": len(records),
        "unique_refs": len(got),
        "expected_refs": len(expected),
        "missing": [f"{s}:{v}" for s, v in missing],
        "unexpected": [f"{s}:{v}" for s, v in extra],
        "arabic_numeral_refs": len(arabic_refs),
        "arabic_numeral_missing": [f"{s}:{v}" for s, v in arabic_missing],
        "arabic_refs_without_swedish": [f"{s}:{v}" for s, v in sw_vs_ar],
        "per_surah_mismatch": [p for p in per_surah if not p["ok"]],
        "arabic_verse_end_total": sum(arabic_ends_per_page.values()),
        "page_crosscheck_mismatches": page_mismatch,
        "status_counts": collections.Counter(r["validation_status"] for r in records),
        "flag_counts": collections.Counter(f.split(":")[0] for r in records for f in r["flags"]),
        "reconstruction_counts": collections.Counter(re.sub(r":.*", "", x) for r in records for x in r["reconstruction"]),
        "length_chars": {"min": lengths[0], "median": lengths[len(lengths) // 2], "max": lengths[-1]},
        "anomalies": anomalies,
        "preambles": preambles,
    }
    (out / "reports/extraction-summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2, default=dict), encoding="utf-8")
    print(json.dumps({k: v for k, v in summary.items() if k not in ("anomalies", "preambles")}, ensure_ascii=False, indent=1, default=dict))
    print("anomalies:", collections.Counter(x["kind"] for x in anomalies))
    print("preambles:", len(preambles))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
