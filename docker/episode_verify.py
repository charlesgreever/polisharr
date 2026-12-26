#!/opt/whisper-lid/bin/python3
"""Read-only episode identification. Only catalog IDs and method outcomes leave this process."""

import collections
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import unicodedata

import numpy as np


def normalize(text):
    return " ".join(re.findall(r"[^\W_]+", unicodedata.normalize("NFKC", text).casefold()))


COMMON = set("their there here they where what would should could about going other after before being these those three first because needs every story episode today finds friends never everything while together night again everyone wants still really little right think".split())


def terms(text):
    return {w for w in normalize(text).split() if len(w) >= 5 and w not in COMMON}


def distinctive_phrase(title):
    return len(title.split()) >= 3 and len(terms(title)) >= 2


class Catalog:
    def __init__(self, episodes):
        self.titles = collections.defaultdict(set)
        self.summaries = collections.defaultdict(set)
        self.keywords = collections.defaultdict(set)
        for episode in episodes:
            for word in terms(episode["title"] + " " + episode["overview"]):
                self.keywords[word].add(episode["id"])
            title = normalize(episode["title"])
            if title and not re.fullmatch(r"(episode|part|chapter)( \d+)?|tba|untitled", title):
                self.titles[title].add(episode["id"])
            summary = normalize(episode["overview"])
            if len(summary) >= 32:
                self.summaries[summary].add(episode["id"])

    def announced(self, captions, metadata_id):
        candidates = set()
        quoted = set()
        for block in re.split(r"\n\s*\n", captions.replace("\r", "")):
            timestamp = re.search(r"(\d\d):(\d\d):(\d\d),\d+ --> [^\n]+\n", block)
            if timestamp:
                hours, minutes, seconds = map(int, timestamp.groups())
                if hours * 3600 + minutes * 60 + seconds > 180:
                    break
                block = block[timestamp.end():]
            line = re.sub(r"<[^>]*>|\{[^}]*\}", "", block).strip()
            line = re.sub(r"^(?:\d\d:\d\d:\d\d|[A-Za-z ]{1,32}:)\s*", "", line)
            title = normalize(line)
            if "♪" in line or "♫" in line or line.endswith("?"):
                continue
            # Short, unquoted names recur in introductions and calls to other characters.
            if not distinctive_phrase(title) and not line.startswith(('"', '“', '«')):
                if metadata_id not in self.titles.get(title, ()):
                    continue
            if len(title) >= 7:
                candidates.update(self.titles.get(title, ()))
                if line.startswith(('"', '“', '«')):
                    quoted.update(self.titles.get(title, ()))
        return quoted or candidates

    def identify(self, text, method, metadata_id):
        lines = text if isinstance(text, (list, tuple)) else [text]
        normalized = [" " + normalize(line) + " " for line in lines]
        candidates = self.announced(text, metadata_id) if method == "subtitles" else set()
        if method != "subtitles":
            for title, ids in self.titles.items():
                exact = " " + title + " " in normalized
                if method == "speech" and not exact and not distinctive_phrase(title):
                    continue
                if len(title) >= 5 and any(" " + title + " " in line for line in normalized):
                    candidates.update(ids)
        if len(candidates) == 1:
            return candidates.pop()
        if method == "ocr" or candidates:
            return None
        counts = collections.Counter()
        for word in terms(text):
            ids = self.keywords.get(word, ())
            if len(ids) == 1:
                counts.update(ids)
        top = counts.most_common(2)
        threshold = 4 if method == "speech" else 3
        if top and top[0][1] >= threshold and (len(top) == 1 or top[0][1] >= top[1][1] + 2):
            return top[0][0]
        return None

    def metadata(self, tags):
        candidates = set()
        for key, value in tags.items():
            if key.lower() == "title":
                candidates.update(self.titles.get(normalize(value), ()))
            if key.lower() in ("comment", "description", "synopsis"):
                candidates.update(self.summaries.get(normalize(value), ()))
        if len(candidates) == 1:
            return candidates.pop()
        return None


def fingerprint(clip):
    # Compare changes in energy in twelve frequency bands every 25 milliseconds.
    if len(clip) < 40000:
        raise ValueError("Short sample")
    frames = clip[:len(clip) // 200 * 200].reshape(-1, 200)
    fft = np.abs(np.fft.rfft(frames * np.hanning(200)))[:, 2:98]
    bands = fft.reshape(len(frames), 12, 8).mean(2)
    changes = np.diff(np.log(0.01 + bands), axis=0)
    length = np.linalg.norm(changes)
    if not np.isfinite(length) or length < 1:
        raise ValueError("Silent sample")
    return (changes / length).astype("float32")


def similar(left, right):
    if min(len(left), len(right)) < 0.8 * max(len(left), len(right)):
        return False
    # Zero padding allows different station bumpers and cuts without wrapping the clip.
    size = 2 * max(len(left), len(right))
    a, b = (np.fft.rfft(x, n=size, axis=0) for x in (left, right))
    correlation = np.fft.irfft((a * b.conj()).sum(1), n=size)
    return float(correlation.max()) >= 0.19


def match_audio(media, result, results, fingerprints):
    samples = media.audio()
    if samples is None or len(samples) != 3:
        raise ValueError("Missing audio")
    signature = [fingerprint(clip) for clip in samples]
    for index, prior in fingerprints.items():
        if all(similar(a, b) for a, b in zip(signature, prior)):
            results[index]["peers"].append(len(results))
            result["peers"].append(index)
    fingerprints[len(results)] = signature


def verify(episodes, files, progress=lambda count: None):
    catalog = Catalog(episodes)
    results = []
    fingerprints = {}
    for media in files:
        result = {"matches": {}, "unavailable": [], "peers": []}
        try:
            match = catalog.metadata(media.metadata())
        except (OSError, ValueError, subprocess.SubprocessError):
            result["unavailable"] = ["metadata", "audio", "speech", "subtitles", "ocr"]
            results.append(result)
            progress(len(results))
            continue
        if match is not None:
            result["matches"]["metadata"] = match
        try:
            match_audio(media, result, results, fingerprints)
        except (OSError, ValueError, subprocess.SubprocessError):
            result["unavailable"].append("audio")
        for method in ("subtitles", "speech", "ocr"):
            try:
                text = media.read(method)
                if text is None:
                    result["unavailable"].append(method)
                    continue
                identity = catalog.identify(text, method, match)
                if identity is not None:
                    result["matches"][method] = identity
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
                result["unavailable"].append(method)
        results.append(result)
        progress(len(results))
    return results


FFMPEG = os.getenv("FFMPEG", "ffmpeg")
FFPROBE = os.getenv("FFPROBE", "ffprobe")


def tool(command, data=None):
    return subprocess.run(command, input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          check=True, timeout=45).stdout


class Speech:
    def __init__(self):
        self.model = None
        self.failed = False

    def __call__(self, samples):
        if self.failed:
            return None
        if self.model is None:
            self.failed = True
            cache = os.getenv("WHISPER_LID_CACHE") or str(Path(os.getenv("CONFIG_DIR", "/config")) / "whisper")
            os.environ["HF_HOME"] = cache
            from faster_whisper import WhisperModel
            self.model = WhisperModel(os.getenv("WHISPER_LID_MODEL", "tiny"), device="cpu",
                                      compute_type="int8", cpu_threads=3, download_root=cache)
            self.failed = False
        segments, _ = self.model.transcribe(samples, beam_size=1, condition_on_previous_text=False)
        return " ".join(segment.text for segment in segments)


class Media:
    def __init__(self, path, transcribe):
        self.path = path
        self.transcribe = transcribe

    def metadata(self):
        if not Path(self.path).is_file():
            raise ValueError("Missing file")
        data = json.loads(tool([FFPROBE, "-v", "error", "-protocol_whitelist", "file,pipe",
                               "-show_entries", "format=duration:format_tags=title,description,comment,synopsis:"
                               "stream=index,codec_type,codec_name:stream_tags=language", "-of", "json", self.path]))
        self.duration = float(data.get("format", {}).get("duration", 0))
        if not np.isfinite(self.duration) or self.duration <= 0:
            raise ValueError("Unknown duration")
        self.streams = data.get("streams", [])
        return data["format"].get("tags", {})

    def extract(self, offset, *args):
        return tool([FFMPEG, "-nostdin", "-loglevel", "error", "-protocol_whitelist", "file,pipe",
                     "-ss", str(offset), "-threads", "2", "-i", self.path, *args, "pipe:1"])

    def samples(self, offset, duration, rate):
        data = self.extract(offset, "-t", str(duration), "-map", "0:a:0", "-ac", "1",
                            "-ar", str(rate), "-f", "f32le")
        return np.frombuffer(data, dtype="<f4")

    def audio(self):
        length = min(52, self.duration * 0.16)
        if length < 5:
            return None
        offsets = [260, 756, 1140] if 1250 <= self.duration <= 1480 else [
            self.duration * part for part in (0.19, 0.49, 0.76)]
        return [self.samples(t, length, 8000) for t in offsets]

    def read(self, method):
        if method == "subtitles":
            tracks = [s for s in self.streams if s["codec_type"] == "subtitle" and
                      s.get("codec_name") in ("subrip", "ass", "ssa", "webvtt", "mov_text", "text")]
            if not tracks:
                return None
            track = max(tracks, key=lambda s: s.get("tags", {}).get("language") == "eng")
            data = self.extract(0, "-map", "0:" + str(track["index"]), "-t", "600", "-fs", "262144", "-f", "srt")
            return data.decode(errors="replace")
        if method == "speech":
            parts = [self.samples(t, min(20, self.duration / 5), 16000)
                     for t in (min(88, self.duration * 0.13), self.duration * 0.38)]
            if any(len(part) < 16000 for part in parts):
                return None
            return self.transcribe(np.concatenate(parts))
        return self.cards()

    def cards(self):
        lines = []
        for t in (5, 25, 52, 75, 80, 85, 90, 95, 110):
            if t >= self.duration:
                break
            frame = self.extract(t, "-map", "0:V:0", "-frames:v", "1", "-vf", "scale=800:-2,format=gray",
                                 "-c:v", "pgm", "-f", "image2pipe")
            if frame:
                text = tool(["tesseract", "stdin", "stdout", "-l", "eng", "--psm", "11"], frame)
                lines.append(text.decode(errors="replace"))
        return lines or None


def main():
    request = json.load(sys.stdin)
    speech = Speech()
    files = [Media(path, speech) for path in request["paths"]]

    def progress(done):
        print(json.dumps({"done": done}), flush=True)

    results = verify(request["episodes"], files, progress)
    print(json.dumps({"results": results}), flush=True)


if __name__ == "__main__":
    main()
