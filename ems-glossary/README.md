# Glossary of EMS Terms & Abbreviations — deck source

| File | What |
|---|---|
| `ems_glossary.csv` | 243 terms from the [r/NewToEMS wiki](https://old.reddit.com/r/NewToEMS/wiki/terms) (issue #10), deduplicated and corrected |
| `medical_abbreviations_imantsm.csv` | 4,695 rows from [imantsm/medical_abbreviations](https://github.com/imantsm/medical_abbreviations) @ `3970d38` (issue #12), MIT — see `LICENSE-imantsm-medical_abbreviations.txt` |
| `build_deck.py` | Builds `../anki-decks-backups/EMS_Glossary_Terms_Abbreviations.apkg` (issue #11) |

```bash
pip install genanki && python3 build_deck.py
```

One card per abbreviation; when an abbreviation has several meanings they are listed together on the back (e.g. `MS` → mental status, mitral stenosis, …). Note GUIDs are derived from the abbreviation, so importing a rebuilt deck updates existing cards instead of duplicating them.

## Corrections made to the r/NewToEMS list
- AAA → **abdominal** aortic aneurysm (source said "ascending")
- CHF → **congestive** heart failure
- APGAR → Apgar score (named after Dr Virginia Apgar; the source gave a backronym)
- GTN → glyceryl trinitrate; od → once daily / overdose; Latin origin added to AC, PC, PO, NPO, HS, QID
- Typos fixed: CPR, EtCO2, CTAS, NV(D), MS, Guedel, GYB → GYN
- Removed joke/slang entries (DD "Dunkin' Donuts", PUHA, FDGB), empty α/β rows and exact duplicates
