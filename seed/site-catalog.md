# site-catalog.json: how seed parts are named on the site

One entry per accepted seed-parts folder. `scripts/import-seed-parts.ts` fails a
folder that has no entry, so add one with each new part.

| Field | Rule |
|---|---|
| `part` | Main part as people search for it (`TLV62569`, no package suffix). The fitted part, even if the folder name says otherwise |
| `type` | One of `types`, which also sets the category. Reuse one before adding one |
| `specs` | What tells it apart from its siblings. No space before units (`3.3V`), ASCII only (`uA`, `I2C`) |
| `keywords` | Synonyms, related parts, other spellings (`3V3`, `step-down`). Only true ones. The first few also become tags (10 tags in total) |
| `footprints` | Project footprint name to stock `Library:Name`, only if every pad is identical to KiCad's. Leave others out |

Title: `<part> <type>, <specs>`, plus `(Through-hole)` or `(Mixed)` if not smd.
URL: `<part>-<type>[-pth|-mixed]`, set when the circuit is created and never moved.
Description order: summary, Safety, Specs, Ports, Limits, Bill of materials,
Design notes, References, Keywords (with order codes). Over the site's limit,
References goes first, then Design notes, Bill of materials and Specs.
