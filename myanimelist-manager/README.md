# MyAnimeList Manager

> **Subproject of [Anime List Browser](../README.md) (`anime-list`)** — converts the parent project's `watched.txt` log into an import-ready MyAnimeList XML export.

A robust Python CLI utility that parses plain-text lists of watched anime (`watched.txt`) and converts them into a **MyAnimeList-compatible XML** document (`watched.xml`) ready for bulk importing via [MyAnimeList's official list import tool](https://myanimelist.net/import.php).

---

## Features

- **Flexible Block Splitting (`split_into_entry_blocks`):** Supports both blank-line-separated blocks and compact blocks where each entry begins directly with a `#` heading.
- **Intelligent Title Extraction (`extract_title`):** Strips ranking prefixes such as `#1 - Title`, `#100: Title`, or `# Title`, and falls back cleanly to plain unprefixed title lines.
- **Two-Stage MAL ID Resolution (`extract_mal_id`):**
  1. Parses explicit `MAL ID: <id>` labels (validating strictly positive integers).
  2. Falls back automatically to extracting the numeric ID from `myanimelist.net/anime/<id>` URLs in `Link:` lines or anywhere in the entry block.
- **Duplicate & Malformed Entry Handling:** Tracks seen MAL IDs to skip duplicates by default (configurable via `--allow-duplicates`), logs warnings to `stderr` for missing/malformed IDs without crashing, and prints a conversion summary.
- **Official MAL XML v1.1.0 Schema Compliance (`generate_mal_xml`):** Emits the `<myinfo>` summary header (`user_export_type = 1`, `user_total_anime`, `user_total_completed`) and full `<anime>` records with proper CDATA escaping for titles, tags, and comments (`update_on_import = 1`, `my_status = Completed`).

---

## Supported Input Formats

Entries in `watched.txt` can follow either standard (blank-line separated) or compact formatting, with or without explicit `MAL ID:` fields:

```text
#1 - Sousou no Frieren
MAL ID: 52991
Link: https://myanimelist.net/anime/52991/Sousou_no_Frieren

#2 - Vinland Saga
Link: https://myanimelist.net/anime/37521/Vinland_Saga
```

---

## Project Structure

```text
myanimelist-manager/
├── convert_watched.py       # CLI tool, parser, and MyAnimeList XML generator
├── README.md                # Subproject documentation
└── test_convert_watched.py  # Comprehensive unittest suite
```

---

## Usage

### Command Line Options

```bash
python convert_watched.py [input] [-o OUTPUT] [--allow-duplicates]
```

| Argument / Flag | Default | Description |
|---|---|---|
| `input` (positional) | `watched.txt` | Path to the plain-text anime list file |
| `-o`, `--output` | `watched.xml` | Destination path for the generated MAL XML file |
| `--allow-duplicates` | `False` | Keep duplicate MAL IDs instead of skipping them |

### Examples

```bash
# From the parent anime-list/ directory (converts watched.txt -> watched.xml)
python myanimelist-manager/convert_watched.py

# From inside myanimelist-manager/ pointing to the parent watched.txt
python convert_watched.py ../watched.txt -o ../watched.xml

# Custom input/output paths while allowing duplicate entries
python myanimelist-manager/convert_watched.py my_list.txt -o export.xml --allow-duplicates
```

---

## Automated Testing

Run the full `unittest` suite from the parent `anime-list/` root (so `test_full_watched_txt_conversion` reads `anime-list/watched.txt`):

```bash
python -m unittest discover -s myanimelist-manager -v
# or (with pytest)
python -m pytest myanimelist-manager/test_convert_watched.py -v
```
