#!/usr/bin/env python3
"""
convert_watched.py

Converts a text file containing watched anime entries into a MyAnimeList-compatible XML file.
Compatible with MyAnimeList's official list import tool (https://myanimelist.net/import.php).
"""

import argparse
import re
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import List, Optional, Tuple, Set
import xml.dom.minidom as minidom


@dataclass
class AnimeEntry:
    """Represents a single anime entry to be imported into MyAnimeList."""
    mal_id: int
    title: str
    link: Optional[str] = None
    status: str = "Completed"


def extract_title(lines: List[str]) -> str:
    """
    Extracts the clean anime title from entry lines.
    Handles formats like:
      - '#1 - Sousou no Frieren' -> 'Sousou no Frieren'
      - '# Sousou no Frieren'    -> 'Sousou no Frieren'
      - 'Sousou no Frieren'      -> 'Sousou no Frieren'
    """
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("#"):
            # Match #123 - Title or #123: Title or # Title
            match = re.match(r"^#(?:\d+\s*[-:]\s*)?(.*)$", stripped)
            if match and match.group(1).strip():
                return match.group(1).strip()
            # If nothing matched after #, fall back to stripping leading '#'
            cleaned = stripped.lstrip("#").strip()
            if cleaned:
                return cleaned

    # Fallback: first line that doesn't start with known labels or URLs
    for line in lines:
        stripped = line.strip()
        upper = stripped.upper()
        if not (upper.startswith("MAL ID:") or upper.startswith("LINK:") or upper.startswith("HTTP")):
            if stripped:
                return stripped

    return "Unknown Anime"


def extract_mal_id(lines: List[str]) -> Tuple[Optional[int], Optional[str]]:
    """
    Attempts to extract the numeric MyAnimeList ID from entry lines.
    Returns a tuple of (mal_id, extraction_source) where source indicates
    whether it was parsed from 'MAL ID:' label or extracted from 'Link:' URL fallback.
    Returns (None, None) if no valid ID can be found.
    """
    link_url: Optional[str] = None

    # Step 1: Check for explicit 'MAL ID:' line
    for line in lines:
        stripped = line.strip()
        upper = stripped.upper()
        if upper.startswith("MAL ID:"):
            raw_val = stripped.split(":", 1)[1].strip()
            # Match strictly positive integer
            if raw_val.isdigit() and int(raw_val) > 0:
                return int(raw_val), "MAL ID field"

        if upper.startswith("LINK:") or "MYANIMELIST.NET/ANIME/" in upper:
            link_url = stripped

    # Step 2: Fallback to extracting MAL ID from Link URL if present
    if link_url:
        match = re.search(r"myanimelist\.net/anime/(\d+)", link_url, re.IGNORECASE)
        if match:
            extracted_id = int(match.group(1))
            if extracted_id > 0:
                return extracted_id, "Link URL fallback"

    # Step 3: Scan all lines for any anime URL pattern
    for line in lines:
        match = re.search(r"myanimelist\.net/anime/(\d+)", line, re.IGNORECASE)
        if match:
            extracted_id = int(match.group(1))
            if extracted_id > 0:
                return extracted_id, "Link URL fallback"

    return None, None


def extract_link(lines: List[str]) -> Optional[str]:
    """Extracts the MyAnimeList link URL if present."""
    for line in lines:
        stripped = line.strip()
        if stripped.upper().startswith("LINK:"):
            url = stripped.split(":", 1)[1].strip()
            if url:
                return url
        elif "myanimelist.net/anime/" in stripped.lower():
            match = re.search(r"https?://[^\s]+", stripped)
            if match:
                return match.group(0)
    return None


def split_into_entry_blocks(text: str) -> List[List[str]]:
    """
    Splits text into entry blocks, supporting both double-newline separation
    and compact blocks (where each entry starts with a '#' heading).
    """
    blocks: List[List[str]] = []
    current_lines: List[str] = []

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            if current_lines:
                blocks.append(current_lines)
                current_lines = []
            continue

        # If a new entry begins with '#' and the current block already contains an entry
        is_heading = line.startswith("#")
        if is_heading and current_lines:
            has_existing_entry = any(
                l.startswith("#") or l.upper().startswith("MAL ID:")
                for l in current_lines
            )
            if has_existing_entry:
                blocks.append(current_lines)
                current_lines = []

        current_lines.append(line)

    if current_lines:
        blocks.append(current_lines)

    return blocks


def parse_watched_file(
    file_path: Path,
    allow_duplicates: bool = False
) -> Tuple[List[AnimeEntry], int, int]:
    """
    Parses a watched anime text file.

    Returns:
        tuple: (valid_entries, skipped_count, duplicate_count)
    """
    if not file_path.exists():
        raise FileNotFoundError(f"Input file not found: {file_path}")

    text = file_path.read_text(encoding="utf-8")
    blocks = split_into_entry_blocks(text)

    valid_entries: List[AnimeEntry] = []
    seen_ids: Set[int] = set()
    skipped_count = 0
    duplicate_count = 0

    for idx, block in enumerate(blocks, start=1):
        title = extract_title(block)
        mal_id, source = extract_mal_id(block)
        link = extract_link(block)

        if mal_id is None:
            skipped_count += 1
            print(
                f"[WARNING] Entry #{idx} ('{title}'): Missing or malformed MAL ID. Skipping.",
                file=sys.stderr
            )
            continue

        if source == "Link URL fallback":
            print(f"[INFO] Entry #{idx} ('{title}'): MAL ID missing from label, recovered ID {mal_id} from link.")

        if mal_id in seen_ids and not allow_duplicates:
            duplicate_count += 1
            print(f"[INFO] Entry #{idx} ('{title}'): Duplicate MAL ID {mal_id} detected. Skipping.")
            continue

        seen_ids.add(mal_id)
        valid_entries.append(
            AnimeEntry(
                mal_id=mal_id,
                title=title,
                link=link,
                status="Completed"
            )
        )

    return valid_entries, skipped_count, duplicate_count


def generate_mal_xml(entries: List[AnimeEntry], user_name: str = "", user_id: str = "") -> str:
    """
    Generates an XML string compatible with MyAnimeList's official import format.
    Includes the official <myinfo> header with totals and exact field definitions.
    """
    doc = minidom.Document()

    # MAL XML export header comment
    comment = doc.createComment(
        "\n\tCreated by XML Export feature at MyAnimeList.net\n"
        "\tProgram: MyAnimeList.net\n"
        "\tVersion: 1.1.0\n"
    )
    doc.appendChild(comment)

    root = doc.createElement("myanimelist")
    doc.appendChild(root)

    # <myinfo> block
    myinfo = doc.createElement("myinfo")
    root.appendChild(myinfo)

    def add_element(parent, tag: str, value: str, cdata: bool = False):
        elem = doc.createElement(tag)
        if cdata:
            elem.appendChild(doc.createCDATASection(value))
        else:
            elem.appendChild(doc.createTextNode(str(value)))
        parent.appendChild(elem)

    total_count = str(len(entries))
    add_element(myinfo, "user_id", user_id)
    add_element(myinfo, "user_name", user_name)
    add_element(myinfo, "user_export_type", "1")  # 1 = Anime List
    add_element(myinfo, "user_total_anime", total_count)
    add_element(myinfo, "user_total_watching", "0")
    add_element(myinfo, "user_total_completed", total_count)
    add_element(myinfo, "user_total_onhold", "0")
    add_element(myinfo, "user_total_dropped", "0")
    add_element(myinfo, "user_total_plantowatch", "0")

    # <anime> nodes
    for entry in entries:
        anime = doc.createElement("anime")
        root.appendChild(anime)

        add_element(anime, "series_animedb_id", str(entry.mal_id))
        add_element(anime, "series_title", entry.title, cdata=True)
        add_element(anime, "series_type", "TV")
        add_element(anime, "series_episodes", "0")
        add_element(anime, "my_id", "0")
        add_element(anime, "my_watched_episodes", "0")
        add_element(anime, "my_start_date", "0000-00-00")
        add_element(anime, "my_finish_date", "0000-00-00")
        add_element(anime, "my_rated", "")
        add_element(anime, "my_score", "0")
        add_element(anime, "my_storage", "")
        add_element(anime, "my_storage_value", "0.00")
        add_element(anime, "my_status", entry.status)
        add_element(anime, "my_comments", "", cdata=True)
        add_element(anime, "my_times_watched", "0")
        add_element(anime, "my_rewatch_value", "")
        add_element(anime, "my_priority", "LOW")
        add_element(anime, "my_tags", "", cdata=True)
        add_element(anime, "my_rewatching", "0")
        add_element(anime, "my_rewatching_ep", "0")
        add_element(anime, "update_on_import", "1")

    return doc.toprettyxml(indent="\t", encoding="UTF-8").decode("UTF-8")


def convert_watched_to_xml(
    input_file: Path,
    output_file: Path,
    allow_duplicates: bool = False
) -> int:
    """
    Main conversion routine. Reads input_file, generates MAL-compatible XML,
    and writes to output_file. Returns total number of valid anime exported.
    """
    print(f"Reading anime list from: {input_file}")
    entries, skipped, duplicates = parse_watched_file(input_file, allow_duplicates=allow_duplicates)

    print(f"Generating MyAnimeList XML for {len(entries)} completed entries...")
    xml_content = generate_mal_xml(entries)

    output_file.write_text(xml_content, encoding="utf-8")
    print(f"Successfully generated XML file: {output_file}")
    print(f"Summary:")
    print(f"  - Valid entries written: {len(entries)}")
    print(f"  - Duplicate entries skipped: {duplicates}")
    print(f"  - Malformed entries skipped: {skipped}")

    return len(entries)


def main():
    parser = argparse.ArgumentParser(
        description="Convert watched anime list text file into MyAnimeList-compatible XML."
    )
    parser.add_argument(
        "input",
        nargs="?",
        default="watched.txt",
        help="Input text file containing watched anime entries (default: watched.txt)"
    )
    parser.add_argument(
        "-o", "--output",
        default="watched.xml",
        help="Output XML file path (default: watched.xml)"
    )
    parser.add_argument(
        "--allow-duplicates",
        action="store_true",
        help="Allow duplicate MAL IDs in the generated XML (default: false, duplicates are skipped)"
    )

    args = parser.parse_args()

    input_path = Path(args.input)
    output_path = Path(args.output)

    try:
        convert_watched_to_xml(input_path, output_path, allow_duplicates=args.allow_duplicates)
    except FileNotFoundError as err:
        print(f"Error: {err}", file=sys.stderr)
        sys.exit(1)
    except Exception as err:
        print(f"Unexpected error: {err}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
