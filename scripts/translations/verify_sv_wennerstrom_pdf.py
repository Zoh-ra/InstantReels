"""
Independent verification of the IMPORTED Swedish translation (as stored in Supabase) against the
original PDF. It does not reuse the extractor's line-joining logic: it rebuilds a character stream of
the translation typography straight from the PDF and locates every imported verse in it, in order.

Checks
  1. every verse is found verbatim (ignoring only whitespace and hyphen characters) in the PDF stream,
     in canonical order -> no missing / truncated / altered characters (Swedish letters, punctuation);
  2. verse boundaries: the text right before each verse is its own number marker ("12."), and the
     PDF translation text between two consecutive verses is only that marker -> nothing dropped,
     nothing taken from the neighbouring verse;
  3. footnotes / commentary: every matched character is set in the translation typography
     (Cambria Bold / Bold Italic 10 pt or the Arabic symbol font); footnote markers (7-8 pt) and
     commentary (9 pt) can therefore not be inside a verse; leftover translation-typography text that
     belongs to no verse is listed;
  4. verses spanning several pages are listed and their page joins checked;
  5. word boundaries: the PDF words of each verse (line breaks = spaces) are compared with the stored
     words; the only accepted difference is the treatment of a line-end hyphen;
  6. every line-end hyphen decision (joined vs kept) is listed; ambiguous ones go to a human-review file;
  7. character inventory and anomalies (U+FFFD, soft hyphen, control / combining characters, double
     spaces, space before punctuation, unbalanced brackets).
The text is never modified. Output: private report files (JSON + CSV) and a summary on stdout.

Usage:
  private/.venv/Scripts/python -I scripts/translations/verify_sv_wennerstrom_pdf.py \
      --pdf private/translations/sv-wennerstrom/source/sv-koranen-ar.pdf \
      --verses private/translations/sv-wennerstrom/reports/db-export.json \
      --out private/translations/sv-wennerstrom/reports/pdf-verification
"""
from __future__ import annotations

import argparse
import collections
import csv
import json
import re
import sys
import unicodedata
from pathlib import Path

import pymupdf

FIRST_CONTENT_PAGE = 17  # 1-based
SYMBOL_FONT_PREFIX = "\\325\\341\\346\\307\\312"
HYPHENS = {"-", "‐", "‑"}
SKIP = {"­"}  # soft hyphen: never content
ARABIC = re.compile(r"[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]")


def is_tr_font(font: str, size: float) -> bool:
    return round(size, 1) == 10.0 and (font in ("Cambria-Bold", "Cambria-BoldItalic") or font.startswith(SYMBOL_FONT_PREFIX))


def build_stream(doc):
    """Translation-typography characters in reading order: (char, page, line_id, font, size)."""
    out = []
    line_id = 0
    for pno in range(FIRST_CONTENT_PAGE - 1, len(doc)):
        rd = doc[pno].get_text("rawdict")
        for b in rd["blocks"]:
            for ln in b.get("lines", []):
                line_id += 1
                for s in ln["spans"]:
                    if not is_tr_font(s["font"], s["size"]):
                        continue
                    sym = s["font"].startswith(SYMBOL_FONT_PREFIX)
                    for ch in s["chars"]:
                        c = ch["c"]
                        if sym:
                            c = "ﷺ" if c == "J" else ("" if c.isspace() else c)
                        if not c:
                            continue
                        for d in unicodedata.normalize("NFD", c):  # decomposed: Ŝ == S + U+0302 (canonically equivalent)
                            out.append((d, pno + 1, line_id, s["font"], round(s["size"], 1)))
    return out


def key_of(text: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", text) if not c.isspace() and c not in HYPHENS and c not in SKIP)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pdf", required=True)
    ap.add_argument("--verses", required=True)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    verses = json.loads(Path(a.verses).read_text(encoding="utf-8"))
    verses.sort(key=lambda r: (r["surah"], r["verse"]))
    doc = pymupdf.open(a.pdf)

    stream = build_stream(doc)
    # S: comparison string (no whitespace / hyphens / soft hyphens) + map to stream indexes
    S_chars, S_idx = [], []
    for i, (c, *_r) in enumerate(stream):
        if c.isspace() or c in HYPHENS or c in SKIP:
            continue
        S_chars.append(c)
        S_idx.append(i)
    S = "".join(S_chars)

    results, not_found = [], []
    pos = 0
    spans = []  # (start, end) in S for each found verse
    for r in verses:
        k = key_of(r["text"])
        i = S.find(k, pos)
        if i < 0 or (i - pos) > 4000:  # must be found close after the previous verse (canonical order)
            j = S.find(k)
            lo, hi = 0, len(k)  # longest prefix of the verse found right after the previous verse
            while lo < hi:
                mid = (lo + hi + 1) // 2
                f = S.find(k[:mid], pos)
                if 0 <= f <= pos + 200:
                    lo = mid
                else:
                    hi = mid - 1
                    continue
            f = S.find(k[:lo], pos) if lo else pos
            not_found.append({"ref": f'{r["surah"]}:{r["verse"]}', "found_elsewhere": j >= 0, "matched_prefix_chars": lo, "of": len(k),
                              "stored_next": k[lo:lo + 30], "pdf_next": S[f + lo:f + lo + 30] if f >= 0 else ""})
            results.append({"ref": f'{r["surah"]}:{r["verse"]}', "found": False})
            continue
        spans.append((r, i, i + len(k)))
        pos = i + len(k)

    # ── boundaries + leftovers between consecutive verses ──
    boundary_issues, leftovers = [], []
    prev_end = None
    for n, (r, i, j) in enumerate(spans):
        ref = f'{r["surah"]}:{r["verse"]}'
        if prev_end is not None:
            gap = S[prev_end:i]
            marker = re.fullmatch(r"(\d{1,3})\.?", gap)
            if marker:
                if int(marker.group(1)) != r["verse"]:
                    boundary_issues.append({"ref": ref, "between": gap})
            elif gap:
                # leftover translation-typography text that belongs to no verse
                m = re.search(r"(\d{1,3})\.?$", gap)
                if not m or int(m.group(1)) != r["verse"]:
                    boundary_issues.append({"ref": ref, "between": gap[-40:]})
                rest = gap[: m.start()] if m else gap
                if rest:
                    kind = "Swedish basmala heading (not a verse)" if rest.startswith("IAllahsnamn") and r["verse"] == 1 else "other"
                    leftovers.append({"before": ref, "chars": len(rest), "kind": kind, "text": rest[:160]})
        else:
            if not S[:i].endswith(f'{r["verse"]}.') and not S[:i].endswith(str(r["verse"])):
                boundary_issues.append({"ref": ref, "between": S[max(0, i - 20):i]})
        prev_end = j

    # ── fonts, pages, word boundaries, hyphen decisions ──
    multi_page, word_diffs, hyphen_rows = [], [], []
    font_issues = []
    corpus_text = " ".join(r["text"] for r in verses)
    for r, i, j in spans:
        ref = f'{r["surah"]}:{r["verse"]}'
        a_idx, b_idx = S_idx[i], S_idx[j - 1]
        region = stream[a_idx : b_idx + 1]
        fonts = {(f, s) for (_c, _p, _l, f, s) in region}
        if any(not is_tr_font(f, s) for f, s in fonts):
            font_issues.append({"ref": ref, "fonts": sorted(map(str, fonts))})
        pages = sorted({p for (_c, p, *_x) in region})
        if len(pages) > 1:
            multi_page.append({"ref": ref, "pages": pages})
        # rebuild words: line change = space, except after a line-end hyphen (both forms recorded)
        words, cur, hy_points = [], [], []
        for k2, (c, p, lid, f, s) in enumerate(region):
            nxt = region[k2 + 1] if k2 + 1 < len(region) else None
            if c in SKIP:
                continue
            if c.isspace():
                if cur:
                    words.append("".join(cur)); cur = []
                continue
            cur.append(c)
            rest_of_line = [x for x in region[k2 + 1:] if x[2] == lid]
            if nxt is not None and all(x[0].isspace() or x[0] in SKIP for x in rest_of_line) and any(x[2] != lid for x in region[k2 + 1:]):  # last visible char of the line
                if any(x[0] in SKIP for x in rest_of_line):
                    continue  # soft hyphen at the line end: the word continues on the next line (joined, by definition)
                if c in HYPHENS:
                    hy_points.append(len(words))  # word being built continues on the next line
                    continue
                words.append("".join(cur)); cur = []
        if cur:
            words.append("".join(cur))
        stored = unicodedata.normalize("NFD", r["text"]).split()
        # resolve each line-end hyphen against the stored words
        pdf_words = list(words)
        if stored != pdf_words:
            # try the two forms (joined without hyphen / kept hyphen) for every hyphen point
            alt_join = [w.replace("‐", "-") for w in pdf_words]
            kept_vs_joined = []
            for w in alt_join:
                if "-" in w:
                    kept_vs_joined.append(w)
            def norm(ws):
                return [w for w in ws]
            # compare ignoring hyphens: word boundaries must be identical
            if [key_of(w) for w in stored] != [key_of(w) for w in pdf_words]:
                word_diffs.append({"ref": ref, "stored": " ".join(stored)[:200], "pdf": " ".join(pdf_words)[:200]})
        # hyphen decisions for this verse
        for wi in hy_points:
            if wi >= len(pdf_words):
                continue
            w = pdf_words[wi]
            # the PDF word contains the line-end hyphen; find the matching stored word
            stem = key_of(w)
            cand = [s_ for s_ in stored if key_of(s_) == stem]
            decided = cand[0] if cand else "?"
            m = re.search(r"([\wåäöÅÄÖé]+)[-‐]([\wåäöÅÄÖé]+)", w)
            left, right = (m.group(1), m.group(2)) if m else ("", "")
            joined, kept = left + right, f"{left}-{right}"
            decision = "kept" if "-" in decided else "joined"
            ambiguous = False
            reason = ""
            if decision == "joined" and re.search(rf"(?<![\wåäöÅÄÖ]){re.escape(kept)}(?![\wåäöÅÄÖ])", corpus_text.replace(decided, "")):
                ambiguous, reason = True, "joined here, but the hyphenated form exists elsewhere in the text"
            if decision == "kept" and not (right[:1].isupper() or right.lower() in ("och", "eller")):
                ambiguous, reason = True, "hyphen kept at a line end (compound or suspended word?)"
            hyphen_rows.append({"ref": ref, "pdf": w, "stored": decided, "decision": decision, "ambiguous": ambiguous, "reason": reason})

    # ── character inventory and anomalies (stored text) ──
    inv = collections.Counter()
    anomalies = []
    for r in verses:
        t, ref = r["text"], f'{r["surah"]}:{r["verse"]}'
        for c in t:
            if ord(c) > 127:
                inv[c] += 1
        checks = {
            "replacement char": "�" in t,
            "soft hyphen": "­" in t,
            "control char": any(unicodedata.category(c) == "Cc" for c in t),
            "not NFC": t != unicodedata.normalize("NFC", t),
            "double space": "  " in t,
            "leading/trailing space": t != t.strip(),
            "space before punctuation": re.search(r"\s[,.;:!?)\]]", t) is not None,  # ” is also the opening quote in Swedish
            "unbalanced [ ]": t.count("[") != t.count("]"),
            "unbalanced ( )": t.count("(") != t.count(")"),
            "Arabic letters": ARABIC.search(t.replace("ﷺ", "")) is not None,
            "digit glued to a word (footnote marker?)": re.search(r"[a-zåäöA-ZÅÄÖ]\d|\d[a-zåäö]", t) is not None,
            "ends without final punctuation": not re.search(r"[.!?”’)\]:;,…ﷺ–-]$", t.strip()),
        }
        for k, v in checks.items():
            if v:
                anomalies.append({"ref": ref, "check": k, "text": t[:160] if k != "ends without final punctuation" else t[-80:]})

    summary = {
        "verses_checked": len(verses),
        "found_verbatim_in_pdf_order": len(spans),
        "not_found": not_found,
        "boundary_issues": boundary_issues,
        "leftover_translation_text_outside_verses": dict(collections.Counter(x["kind"] for x in leftovers)),
        "combining_marks_info": sorted({c for r in verses for c in r["text"] if unicodedata.combining(c)}),
        "matched_text_outside_translation_typography": len(font_issues),
        "verses_spanning_pages": len(multi_page),
        "word_boundary_differences": len(word_diffs),
        "line_end_hyphens": len(hyphen_rows),
        "line_end_hyphens_joined": sum(1 for h in hyphen_rows if h["decision"] == "joined"),
        "line_end_hyphens_kept": sum(1 for h in hyphen_rows if h["decision"] == "kept"),
        "hyphen_decisions_needing_review": sum(1 for h in hyphen_rows if h["ambiguous"]),
        "anomalies_by_check": dict(collections.Counter(x["check"] for x in anomalies)),
        "non_ascii_inventory": dict(sorted(inv.items(), key=lambda x: -x[1])),
    }
    (out / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
    (out / "details.json").write_text(json.dumps({"boundary_issues": boundary_issues, "leftovers": leftovers, "font_issues": font_issues,
        "multi_page": multi_page, "word_diffs": word_diffs, "anomalies": anomalies}, ensure_ascii=False, indent=1), encoding="utf-8")
    with (out / "hyphen-decisions.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=["ref", "pdf", "stored", "decision", "ambiguous", "reason"])
        w.writeheader(); w.writerows(hyphen_rows)
    with (out / "human-review.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["ref", "category", "detail"])
        for x in not_found: w.writerow([x["ref"], "not found verbatim in PDF", ""])
        for x in boundary_issues: w.writerow([x["ref"], "verse boundary", x["between"]])
        for x in leftovers:
            if x["kind"] == "other": w.writerow([x["before"], "translation-typography text outside any verse", x["text"]])
        for x in word_diffs: w.writerow([x["ref"], "word boundary", f'stored: {x["stored"]} | pdf: {x["pdf"]}'])
        for h in hyphen_rows:
            if h["ambiguous"]: w.writerow([h["ref"], "line-end hyphen", f'{h["pdf"]} -> {h["stored"]} ({h["reason"]})'])
        for x in anomalies:
            if x["check"] not in ("ends without final punctuation",): w.writerow([x["ref"], x["check"], x["text"]])
    sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps({k: v for k, v in summary.items() if k != "non_ascii_inventory"}, ensure_ascii=False, indent=1)[:6000])
    sys.stdout.reconfigure(encoding="utf-8")
    print("non-ASCII characters:", "".join(summary["non_ascii_inventory"].keys()))
    return 0


if __name__ == "__main__":
    sys.exit(main())
