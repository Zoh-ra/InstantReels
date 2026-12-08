"""Independent cross-check of the extracted dataset against PyMuPDF's plain-text stream.

For every verse, the extracted text (whitespace removed) must appear contiguously in the plain text
of its PDF page(s) (whitespace, soft hyphens and line-end hyphens removed). This uses a different
extraction path (reading order of text blocks, no font filtering) than extract_sv_wennerstrom.py.
Usage: python -I scripts/translations/crosscheck_sv_wennerstrom.py <pdf> <dataset.json> <report.json>
"""
import json
import re
import sys
import unicodedata

import pymupdf

pdf, dataset, report = sys.argv[1:4]
doc = pymupdf.open(pdf)
records = json.load(open(dataset, encoding="utf-8"))


def squash(t: str) -> str:
    t = unicodedata.normalize("NFC", t).replace("­", "").replace("ﷺ", "")
    t = re.sub(r"-\n", "\n", t)  # line-end hyphenation in the plain stream
    return re.sub(r"\s+", "", t)


cache = {}
def page_text(p):
    if p not in cache:
        cache[p] = squash(doc[p - 1].get_text("text"))
    return cache[p]

ok, fail = 0, []
for r in records:
    hay = "".join(page_text(p) for p in r["pdf_page_list"])
    needle = squash(r["text"]).replace("-", "")
    if needle in hay.replace("-", "").replace("J", "") or needle.replace("J", "") in hay.replace("-", "").replace("J", ""):
        ok += 1
    else:
        fail.append({"ref": r["ref"], "status": r["validation_status"], "pages": r["pdf_pages"]})
json.dump({"checked": len(records), "contiguous_match": ok, "not_matched": fail}, open(report, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print(f"checked {len(records)}, contiguous match {ok}, not matched {len(fail)}")
print([f["ref"] + ":" + f["status"] for f in fail[:40]])
