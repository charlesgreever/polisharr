import unittest

import numpy as np

from episode_verify import verify


CATALOG = [
    {"id": 91, "title": "The Summer Camp Games", "overview": "Two campers compete in a lemonade contest by a sprinkler."},
    {"id": 92, "title": "Guppy Style! (2)", "overview": "The band heads to the concert in new costumes."},
    {"id": 93, "title": "Taste Buddies!", "overview": "The taste truck brings sandwiches to Bland Land."},
]


class Fixture:
    def __init__(self, tags=None, samples=None, captions="", speech="", cards=()):
        self.tags = tags or {}
        self.samples = samples
        self.text = {"subtitles": captions, "speech": speech, "ocr": cards}

    def metadata(self):
        return self.tags

    def audio(self):
        return self.samples

    def read(self, method):
        return self.text.get(method)


class EpisodeVerification(unittest.TestCase):
    def test_embedded_title_or_description_points_to_another_episode(self):
        files = [Fixture({"TITLE": "The Summer Camp Games!"}), Fixture({"description": CATALOG[2]["overview"]})]
        results = verify(CATALOG, files)
        self.assertEqual(results[0]["matches"]["metadata"], 91)
        self.assertEqual(results[1]["matches"]["metadata"], 93)

    def test_audio_matches_across_offsets_and_gain_but_one_repeated_scene_is_insufficient(self):
        rng = np.random.default_rng(77)
        clips = [rng.normal(size=80000) for _ in range(5)]
        shifted = [np.roll(x * 0.4, 1800) for x in clips[:3]]
        results = verify(CATALOG, [Fixture(samples=s) for s in (
            clips[:3], shifted, [clips[0], clips[3], clips[4]], [np.zeros(80000)] * 3,
        )])
        self.assertEqual([r["peers"] for r in results], [[1], [0], [], []])
        self.assertIn("audio", results[3]["unavailable"])

    def test_captions_speech_and_title_cards_supply_independent_clues(self):
        result, = verify(CATALOG, [Fixture(
            captions="00:01:20 <b>The Summer Camp Games!</b>",
            speech="These campers want a sprinkler and lemonade for the contest",
            cards=["THE SUMMER CAMP GAMES"],
        )])
        self.assertEqual(result["matches"], {"subtitles": 91, "speech": 91, "ocr": 91})

    def test_one_unreadable_file_does_not_abort_the_series_or_invent_a_match(self):
        class Broken(Fixture):
            def metadata(self):
                raise OSError("Cannot read this file")

        bad, ambiguous = verify(CATALOG + [dict(CATALOG[0], id=101)], [
            Broken(), Fixture({"title": "The Summer Camp Games"}, speech=None, captions=None),
        ])
        self.assertEqual(set(bad["unavailable"]), {"metadata", "audio", "speech", "subtitles", "ocr"})
        self.assertFalse(ambiguous["matches"])
        self.assertIn("speech", ambiguous["unavailable"])

    def test_real_media_probe_fingerprints_caption_and_title_card(self):
        import shutil
        import subprocess
        import tempfile
        from pathlib import Path
        if not shutil.which("tesseract"):
            self.skipTest("The Docker image supplies Tesseract")
        from episode_verify import Media
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "a title's $(echo name).mkv"
            captions = Path(root) / "captions.srt"
            captions.write_text("1\n00:00:02,000 --> 00:00:04,000\nTaste Buddies!\n")
            subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i",
                            "color=white:s=640x360:r=2,drawtext=text='THE SUMMER CAMP GAMES':fontsize=35:fontcolor=black:x=50:y=140",
                            "-f", "lavfi", "-i", "anoisesrc=seed=5:sample_rate=8000", "-i", str(captions),
                            "-t", "45", "-metadata", "title=Taste Buddies!", "-c:v", "mpeg4", "-c:a", "pcm_s16le",
                            "-c:s", "srt", str(path)], check=True)
            original = path.read_bytes()
            files = [Media(str(path), lambda samples: "Taste Buddies!") for _ in range(2)]
            result = verify(CATALOG, files)[0]
            self.assertEqual(result["matches"], {"metadata": 93, "speech": 93, "subtitles": 93, "ocr": 91})
            self.assertEqual(result["peers"], [1])
            self.assertEqual(original, path.read_bytes())

    def test_a_recurring_character_in_dialogue_does_not_override_the_announced_title(self):
        catalog = CATALOG + [{"id": 94, "title": "Bubble Puppy!", "overview": "Molly adopts a dog."}]
        captions = "1\n00:01:20,000 --> 00:01:21,000\nBOTH:\nThe Summer Camp Games!\n\n2\n00:02:11,000 --> 00:02:16,000\nHere comes Bubble Puppy!\n"
        result, = verify(catalog, [Fixture(captions=captions, speech="Bubble Puppy, come here!")])
        self.assertEqual(result["matches"], {"subtitles": 91})

    def test_quoted_title_beats_character_calls_and_casual_dialogue(self):
        catalog = CATALOG + [
            {"id": 94, "title": "Bubble Puppy!", "overview": "A puppy comes home."},
            {"id": 95, "title": "Check It Out!", "overview": "Library books."},
            {"id": 96, "title": "Bubble Duckies!", "overview": "A duck and her family."},
        ]
        captions = '1\n00:01:01,000 --> 00:01:03,000\nBubble Puppy!\n\n2\n00:01:26,000 --> 00:01:28,500\n<b>Little fish:</b>\n<b>"BUBBLE DUCKIES!"</b>'
        result, = verify(catalog, [Fixture(captions=captions, speech="Hey, check it out, Bubble Puppy!")])
        self.assertEqual(result["matches"], {"subtitles": 96})

    def test_short_character_calls_lyrics_and_three_incidental_words_are_not_titles(self):
        catalog = CATALOG + [
            {"id": 94, "title": "Bubble Puppy!", "overview": "A puppy comes home."},
            {"id": 95, "title": "The Pirate Ship", "overview": "The pirates eat a cheese sandwich at lunch and help an animal."},
        ]
        results = verify(catalog, [
            Fixture(captions="Bubble Puppy!", speech="An animal eats cheese for lunch."),
            Fixture(captions="♪ Bubble Puppy ♪"),
            Fixture(captions="Bubble Puppy?"),
        ])
        for row in results:
            self.assertEqual(row["matches"], {})

    def test_generic_unquoted_caption_needs_support_from_other_evidence(self):
        guide = CATALOG + [{"id": 99, "title": "Check It Out!", "overview": "Friends visit a library."}]
        generic, quoted, specific = verify(guide, [
            Fixture(captions="Check it out."),
            Fixture(captions='"Check It Out!"'),
            Fixture(captions="The Summer Camp Games!"),
        ])
        self.assertEqual(generic["matches"], {})
        self.assertEqual(quoted["matches"], {"subtitles": 99})
        self.assertEqual(specific["matches"], {"subtitles": 91})
