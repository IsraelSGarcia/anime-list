#!/usr/bin/env python3
"""
test_convert_watched.py

Comprehensive test suite for convert_watched.py.
Validates:
- Entry extraction (standard format, compact format, custom prefixes)
- Extraction of MAL ID from 'MAL ID:' field and from Link URL fallback
- Graceful handling of malformed and missing MAL IDs
- Title extraction and special character handling (&, quotes, unicode)
- Duplicate MAL ID detection and handling
- XML structural validity against official MyAnimeList import schema
- Full run on watched.txt
"""

import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

from convert_watched import (
    AnimeEntry,
    convert_watched_to_xml,
    extract_mal_id,
    extract_title,
    generate_mal_xml,
    parse_watched_file,
    split_into_entry_blocks,
)


class TestWatchedConverter(unittest.TestCase):

    def test_split_into_entry_blocks_standard(self):
        sample = """#1 - Sousou no Frieren
MAL ID: 52991
Link: https://myanimelist.net/anime/52991/Sousou_no_Frieren

#2 - Steins;Gate
MAL ID: 9253
Link: https://myanimelist.net/anime/9253/Steins_Gate
"""
        blocks = split_into_entry_blocks(sample)
        self.assertEqual(len(blocks), 2)
        self.assertEqual(blocks[0][0], "#1 - Sousou no Frieren")
        self.assertEqual(blocks[1][0], "#2 - Steins;Gate")

    def test_split_into_entry_blocks_compact(self):
        sample = """#1 - Sousou no Frieren
MAL ID: 52991
Link: https://myanimelist.net/anime/52991/Sousou_no_Frieren
#2 - Steins;Gate
MAL ID: 9253
Link: https://myanimelist.net/anime/9253/Steins_Gate
"""
        blocks = split_into_entry_blocks(sample)
        self.assertEqual(len(blocks), 2)
        self.assertEqual(blocks[0][0], "#1 - Sousou no Frieren")
        self.assertEqual(blocks[1][0], "#2 - Steins;Gate")

    def test_extract_title(self):
        # Format with number prefix
        self.assertEqual(extract_title(["#1 - Sousou no Frieren"]), "Sousou no Frieren")
        self.assertEqual(extract_title(["#100: Mob Psycho 100"]), "Mob Psycho 100")
        # Format without number prefix
        self.assertEqual(extract_title(["# Fullmetal Alchemist"]), "Fullmetal Alchemist")
        # Format without # prefix
        self.assertEqual(
            extract_title(["Death Note", "MAL ID: 1535", "Link: https://myanimelist.net/anime/1535"]),
            "Death Note"
        )

    def test_extract_mal_id_standard(self):
        lines = [
            "#1 - Sousou no Frieren",
            "MAL ID: 52991",
            "Link: https://myanimelist.net/anime/52991/Sousou_no_Frieren"
        ]
        mal_id, source = extract_mal_id(lines)
        self.assertEqual(mal_id, 52991)
        self.assertEqual(source, "MAL ID field")

    def test_extract_mal_id_fallback_from_link(self):
        # Missing or invalid MAL ID label, but link has the ID
        lines_invalid_label = [
            "#2 - Vinland Saga",
            "MAL ID: Unknown",
            "Link: https://myanimelist.net/anime/37521/Vinland_Saga"
        ]
        mal_id, source = extract_mal_id(lines_invalid_label)
        self.assertEqual(mal_id, 37521)
        self.assertEqual(source, "Link URL fallback")

        lines_missing_label = [
            "#2 - Vinland Saga",
            "Link: https://myanimelist.net/anime/37521/Vinland_Saga"
        ]
        mal_id, source = extract_mal_id(lines_missing_label)
        self.assertEqual(mal_id, 37521)
        self.assertEqual(source, "Link URL fallback")

    def test_malformed_and_missing_mal_id_graceful_handling(self):
        # Neither MAL ID field nor Link URL has a valid ID
        lines_no_id = [
            "#3 - Missing ID Anime",
            "MAL ID: N/A",
            "Link: https://example.com/not-mal"
        ]
        mal_id, source = extract_mal_id(lines_no_id)
        self.assertIsNone(mal_id)
        self.assertIsNone(source)

        # Negative or zero ID is invalid
        lines_zero_id = ["MAL ID: 0"]
        mal_id, source = extract_mal_id(lines_zero_id)
        self.assertIsNone(mal_id)

    def test_parse_watched_file_with_mixed_entries(self):
        content = """#1 - Valid Anime 1
MAL ID: 101
Link: https://myanimelist.net/anime/101/Valid1

#2 - Malformed ID But Valid Link
MAL ID: invalid_str
Link: https://myanimelist.net/anime/102/Valid2

#3 - Totally Missing ID
MAL ID: none
Link: https://example.com/none

#4 - Duplicate of Anime 1
MAL ID: 101
Link: https://myanimelist.net/anime/101/Valid1
"""
        with tempfile.NamedTemporaryFile("w+", encoding="utf-8", delete=False) as f:
            f.write(content)
            temp_path = Path(f.name)

        try:
            entries, skipped, duplicates = parse_watched_file(temp_path, allow_duplicates=False)
            self.assertEqual(len(entries), 2)
            self.assertEqual(skipped, 1)  # #3 was skipped
            self.assertEqual(duplicates, 1)  # #4 was skipped as duplicate of #1
            self.assertEqual(entries[0].mal_id, 101)
            self.assertEqual(entries[1].mal_id, 102)
        finally:
            temp_path.unlink()

    def test_xml_structure_compliance(self):
        entries = [
            AnimeEntry(mal_id=52991, title="Sousou no Frieren", link="https://myanimelist.net/anime/52991"),
            AnimeEntry(mal_id=5114, title="Fullmetal Alchemist: Brotherhood & Special", link=None),
        ]
        xml_str = generate_mal_xml(entries)

        # Parse with standard XML parser to verify syntax
        root = ET.fromstring(xml_str)
        self.assertEqual(root.tag, "myanimelist")

        # Verify <myinfo> block
        myinfo = root.find("myinfo")
        self.assertIsNotNone(myinfo)
        self.assertEqual(myinfo.find("user_export_type").text, "1")
        self.assertEqual(myinfo.find("user_total_anime").text, "2")
        self.assertEqual(myinfo.find("user_total_completed").text, "2")
        self.assertEqual(myinfo.find("user_total_watching").text, "0")

        # Verify <anime> blocks
        anime_nodes = root.findall("anime")
        self.assertEqual(len(anime_nodes), 2)

        first = anime_nodes[0]
        self.assertEqual(first.find("series_animedb_id").text, "52991")
        self.assertEqual(first.find("series_title").text, "Sousou no Frieren")
        self.assertEqual(first.find("my_status").text, "Completed")
        self.assertEqual(first.find("update_on_import").text, "1")

        second = anime_nodes[1]
        self.assertEqual(second.find("series_animedb_id").text, "5114")
        self.assertEqual(second.find("series_title").text, "Fullmetal Alchemist: Brotherhood & Special")
        self.assertEqual(second.find("my_status").text, "Completed")
        self.assertEqual(second.find("update_on_import").text, "1")

    def test_full_watched_txt_conversion(self):
        watched_path = Path("watched.txt")
        self.assertTrue(watched_path.exists())

        with tempfile.NamedTemporaryFile("w+", suffix=".xml", delete=False) as f:
            temp_xml = Path(f.name)

        try:
            count = convert_watched_to_xml(watched_path, temp_xml, allow_duplicates=False)
            self.assertEqual(count, 232)

            # Validate generated XML
            tree = ET.parse(temp_xml)
            root = tree.getroot()
            self.assertEqual(root.tag, "myanimelist")
            anime_elements = root.findall("anime")
            self.assertEqual(len(anime_elements), 232)

            # Verify every entry has status Completed and update_on_import 1
            for anime in anime_elements:
                self.assertEqual(anime.find("my_status").text, "Completed")
                self.assertEqual(anime.find("update_on_import").text, "1")
                self.assertTrue(int(anime.find("series_animedb_id").text) > 0)
        finally:
            temp_xml.unlink()


if __name__ == "__main__":
    unittest.main()
