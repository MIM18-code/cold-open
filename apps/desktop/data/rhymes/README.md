# Rhyming dictionary data

The Rhymes panel (`src/renderer/features/rhymes`) is built from these files. `apps/desktop/scripts/rhyme-data.mjs` turns them into
one gzipped file at build time (`dist/renderer/rhymes/rhymes.bin`, about 730 KB), which the app loads the first time
the panel opens. Nothing is downloaded when the app runs. `sources.json` names each source's version and license
file for `scripts/prepare-licenses.mjs`, which puts the notices in every release's `licenses/` folder.

## cmudict.dict

The Carnegie Mellon University Pronouncing Dictionary, unchanged from
<https://github.com/cmusphinx/cmudict> at commit `74790861f652b15e4ac49015a90074ad62a27690` (2025-10-24).

- SHA-256 `81917843c7f44ce2b094ac63873c2c7a4cf802040792c455ba3ca406891c3d22`
- License: BSD-2-Clause, Copyright (C) 1993-2015 Carnegie Mellon University. The full text is in
  `licenses/cmudict-LICENSE` at the repository root, from the same commit (SHA-256
  `bd4ce8e44170a5f9f481310ca85c51de3c4f851a65e679b40e603b143bd3542a`).

## common-words.txt

The CMUdict words that ESDB/SCOWL (Kevin Atkinson's English Speller Database, <https://github.com/en-wl/wordlist>)
places at size 60 or smaller, in American English or with no region, leaving out names and places (SCOWL
capitalizes them), abbreviations, acronyms and words SCOWL marks offensive. The Rhymes panel shows other words only when the writer turns on "Include rare words".

- Source: `data/scowl-pre.txt` at tag `rel-2026.02.25` (SHA-256
  `c4f5cfaabce46bc6fe151c2aa29b121425aa045a14166ed6daaffe2cc872f0f3`). `licenses/scowl-Copyright` is that tag's
  `Copyright` file (SHA-256 `090575a131b4260926c7a6b30a90aca0f5db5fbb5c46778e0c5855227bf6ebc3`).
- License: the SCOWL permission notice (permissive, MIT-like), in the file's header and in full in
  `licenses/scowl-Copyright`. Only sizes up to 60 and no Australian entries are used, so the additional notices for
  sizes above 80 (UKACD) and for Australian English do not apply.
- Rebuild: download that `scowl-pre.txt`, then `node apps/desktop/scripts/rhyme-data.mjs --common-words path/to/scowl-pre.txt`.

No word-frequency list is used, because none we checked has a clean permissive license (December 2026):

- wordfreq's data is CC BY-SA 4.0 (share-alike), and so is the content of hermitdave/FrequencyWords (OpenSubtitles).
- google-10000-english and Norvig's count_1w come from Google's Web 1T corpus under the LDC's license; the
  google-10000-english license itself advises against use without an LDC license.

SCOWL's sizes are a commonness ranking under a permissive license, so "rare" means "not in SCOWL's size-60 list".
