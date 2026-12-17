#!/usr/bin/env python3
"""Build the "Glossary of EMS Terms & Abbreviations" Anki deck.

Sources (both in this folder):
  - ems_glossary.csv                 r/NewToEMS wiki glossary (issue #10), cleaned
  - medical_abbreviations_imantsm.csv github.com/imantsm/medical_abbreviations (MIT, issue #12)

Output: ../anki-decks-backups/EMS_Glossary_Terms_Abbreviations.apkg  (issue #11)

Usage:  pip install genanki && python3 build_deck.py
Model/deck/note IDs are fixed, so re-importing an updated build updates the
existing cards in Anki instead of creating duplicates.
"""
import csv
import hashlib
import html
from collections import OrderedDict
from pathlib import Path

import genanki

HERE = Path(__file__).resolve().parent
OUT = HERE.parent / "anki-decks-backups" / "EMS_Glossary_Terms_Abbreviations.apkg"

MODEL_ID = 1734409201
PARENT = "Glossary of EMS Terms & Abbreviations"
DECKS = {
    "ems": (1734409202, f"{PARENT}::1. EMS Glossary (r/NewToEMS)"),
    "med": (1734409203, f"{PARENT}::2. Medical Abbreviations (imantsm)"),
}

CSS = """
.card { font-family: -apple-system, Segoe UI, Roboto, sans-serif; font-size: 22px;
        text-align: center; color: #1f2933; background: #fafafa; }
.abbr { font-size: 34px; font-weight: 700; color: #b42318; }
.meaning { margin-top: 12px; }
.meaning li { text-align: left; margin: 4px 0; }
.info { margin-top: 14px; font-size: 16px; color: #52606d; }
.src { margin-top: 18px; font-size: 12px; color: #9aa5b1; }
.nightMode.card, .night_mode .card { color: #e4e7eb; background: #1f2933; }
.nightMode .abbr, .night_mode .abbr { color: #ff8a80; }
"""

MODEL = genanki.Model(
    MODEL_ID,
    "EMS Abbreviation (achma-learning)",
    fields=[{"name": "Abbreviation"}, {"name": "Meaning"}, {"name": "More Info"}, {"name": "Source"}],
    templates=[{
        "name": "Abbreviation → Meaning",
        "qfmt": '<div class="abbr">{{Abbreviation}}</div>',
        "afmt": '{{FrontSide}}<hr id="answer"><div class="meaning">{{Meaning}}</div>'
                '{{#More Info}}<div class="info">{{More Info}}</div>{{/More Info}}'
                '<div class="src">{{Source}}</div>',
    }],
    css=CSS,
)


def guid(*parts):
    return genanki.guid_for(*parts)


def meaning_html(meanings):
    meanings = [html.escape(m) for m in meanings]
    if len(meanings) == 1:
        return meanings[0]
    return "<ol>" + "".join(f"<li>{m}</li>" for m in meanings) + "</ol>"


def load(path, key_col, val_col, info_col=None):
    """Group rows by abbreviation (case-sensitive: 'MS' ≠ 'ms') keeping every distinct meaning."""
    groups = OrderedDict()
    with open(path, encoding="utf-8") as fh:
        for row in csv.DictReader(fh):
            k = row[key_col].strip()
            for v in (x.strip() for x in row[val_col].split(" ; ")):
                if not k or not v:
                    continue
                g = groups.setdefault(k, {"meanings": [], "info": []})
                if v.lower() not in (m.lower() for m in g["meanings"]):
                    g["meanings"].append(v)
            if info_col and row.get(info_col, "").strip():
                info = row[info_col].strip()
                if info not in groups[k]["info"]:
                    groups[k]["info"].append(info)
    return groups


def build():
    ems = load(HERE / "ems_glossary.csv", "Term", "Definition")
    med = load(HERE / "medical_abbreviations_imantsm.csv", "Abbreviation", "Meaning", "More Info")

    decks = []
    for key, groups, source, tags in (
        ("ems", ems, "Source: r/NewToEMS wiki glossary", ["EMS", "abbreviations"]),
        ("med", med, "Source: imantsm/medical_abbreviations (MIT)", ["medical_abbreviations", "abbreviations"]),
    ):
        deck = genanki.Deck(*DECKS[key])
        for abbr, g in groups.items():
            deck.add_note(genanki.Note(
                model=MODEL,
                fields=[html.escape(abbr), meaning_html(g["meanings"]),
                        html.escape(" · ".join(g["info"])), source],
                tags=tags,
                guid=guid(key, abbr),
            ))
        decks.append(deck)
        print(f"{deck.name}: {len(deck.notes)} notes")

    OUT.parent.mkdir(parents=True, exist_ok=True)
    genanki.Package(decks).write_to_file(OUT)
    print(f"Wrote {OUT} ({OUT.stat().st_size // 1024} KB)")


if __name__ == "__main__":
    build()
