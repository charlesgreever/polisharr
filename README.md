# Polisharr

![Polisharr, a companion for Radarr and Sonarr. Smaller files, cleaner tracks, and the library file stays until you Keep.](docs/brand/readme-banner.png)

Polisharr is a companion container for Radarr and Sonarr. It inspects the same library those apps already know, suggests smaller HEVC (or AV1) files and cleaner tracks, and writes a sidecar you Keep or Discard before the library file changes. It can listen to an untagged soundtrack or read untagged subtitles to name the language, and it can watch Jellyfin so a player conversion is visible and playback can hold encodes and file replacement. Custom title plans, ISO remux, and optional direct write are also supported.

This tree is a greenfield rewrite. Do not import the previous application code.

**PRD:** [docs/v2 prd.md](docs/v2%20prd.md) (v2). The rewrite PRD is [docs/prd.md](docs/prd.md).
**Plans:** multi-node (one master, extra GPU boxes): [plans/multi-node.md](plans/multi-node.md). Same-volume Keep and clone: [plans/native-fs-copy.md](plans/native-fs-copy.md). Jellyfin playback and Review clips: [plans/playback-and-review.md](plans/playback-and-review.md). Shipped v2 work: [plans/v2-implementation-plan.md](plans/v2-implementation-plan.md). Finished follow-ups: [plans/review-follow-up.md](plans/review-follow-up.md) and [plans/review-gap-remediation.md](plans/review-gap-remediation.md).
**Engineering standard:** [ENGINEERING_STANDARDS.md](ENGINEERING_STANDARDS.md)
**Prose standard:** [CODING_STANDARDS.md](CODING_STANDARDS.md)

## What It Does

- Syncs movies from Radarr and episodes from Sonarr over their APIs, and links each title page directly to Radarr, Sonarr, Plex, and Jellyfin.
- Refreshes Arr libraries at startup, every 15 minutes, on request, and right after Radarr or Sonarr posts an import, upgrade, or rename webhook.
- Re-inspects an episode automatically when Sonarr replaces it with a new episode file ID, even when the file path and byte size stay identical.
- Inspects media files in bounded parallel batches using `ffprobe` for standard containers and `ffmpeg` for ISO disc images. Blu-ray remux copies feature video and usable audio, preserves playlist languages on the MKV output, skips dummy AC-3 decode errors, and ignores audio-only menu listings. Stale ISO listings re-probe before remux. Truncated files are rejected before Review.
- Flags files over the GB-per-hour cap, video below your target codec (HEVC or AV1), extra audio or subtitle languages, missing AAC stereo, and optional MP4 or ISO container conversions.
- Previews planned file, track, and size changes on Suggestions and title rows before queueing, and displays measured output sizes, codecs, and stage timings in Review and History.
- Runs eligible mandatory video encodes in a single FFmpeg pass (handling track removal, AAC 2.0 stereo downmix, language tags, SubRip subtitle conversion, and `.mp4` inputs together) with zero-copy GPU decode-to-encode when resolution and bit depth stay unchanged. Uses `mkvmerge` (MKVToolNix) for remux-only and track-only jobs, with a UTF-8 locale so non-ASCII titles stay intact.
- Protects library replacements with a sampled SHA-256 content hash so harmless network-share timestamp or inode shifts do not cancel queued jobs or Keep, while real byte or size changes still fail closed.
- Measures copied audio streams when container bitrate metadata is missing, treats regional tags such as `en-US` as English, decodes H.264 High 10 in software when the GPU decoder lacks 10-bit H.264 support, and preserves variable frame timing on SD encodes.
- Filters Suggestions by media facts or warning state, manages path, profile, tag, and title exclusions, and supports bulk queueing (next 10, all matching filters, or checked rows).
- Builds custom plans from any title page (track edits, remux, size cap, or encoder quality) while leaving the library file untouched until Keep.
- Identifies untagged audio soundtracks (45-second `faster-whisper` clip), untagged text subtitles (3-minute SubRip sample), and untagged PGS picture subtitles (Tesseract OCR sample), either manually or automatically on new imports and suggested files. Details: [Identify Unknown Languages](#identify-unknown-languages).
- Watches opted-in Jellyfin servers to surface player transcodes on Playback, pause new encodes on mapped GPUs while someone watches video, and recheck playback right before replacing a library file. Plex and Jellyfin connections refresh libraries after Keep. Details: [Jellyfin Playback](#jellyfin-playback).
- Separates Queue into active, waiting, finished, and failed views, explains playback and file-change holds clearly, supports off-peak encode windows with Run now overrides, and preserves selected AV1 targets while an AV1 node reconnects.
- Keeps the UI fast on large libraries with paginated lists, exact-title-first search, browser stale-while-revalidate caching, sidebar hover prefetching, server-side poster caching, light and dark themes, and task-grouped Settings with live search.
- Writes a Review sidecar by default (with on-demand original-vs-encoded comparison clips, Keep one, Keep selected, and Keep all) or replaces the library file directly after an integrity check, then asks Radarr or Sonarr to refresh media info and rename tokens.
- Checks review-volume free space before encoding, recovers interrupted jobs and Keep operations after restart, and can create or repair Polisharr-named Arr quality profiles from your size caps.

## Benchmarks: Polisharr vs Tdarr

Because self-hosted operators often compare Polisharr with [Tdarr](https://home.tdarr.io/), we benchmarked **Polisharr `v0.2.91`** (`ghcr.io/charlesgreever/polisharr:0.2.91`, Jellyfin FFmpeg 8.1.3) against **Tdarr `3.14.00`** (`ghcr.io/haveagitgat/tdarr:latest`, Rust server engine + internal node, Jellyfin FFmpeg 8.1.2) on the same machine and GPU.

### Test Setup

Both containers ran on local NVMe storage with an **NVIDIA RTX 2000E Ada (16 GB)** GPU (`--gpus all`). Each scenario processed fresh identical copies of 120-second `1920x1080` 24fps H.264 MKV files (`216.5 MiB` each, `15.13 Mbps`, English 5.1 AC-3 + French 5.1 AC-3 + English SRT + French SRT).

The full-stack test represents a common Arr cleanup workflow: transcode H.264 video to HEVC on GPU (NVENC), remove French audio and French subtitles, and add an English 2.0 AAC stereo track while keeping English 5.1 AC-3. Tdarr ran its standard community Migz plugin stack (`Migz1FFMPEG`, `Migz3CleanAudio`, `Migz5ConvertAudio` with downmix, and `Migz4CleanSubs`) with auto-accept enabled and matching CPU workers alongside GPU workers. Polisharr ran with automatic direct write enabled, tested both at a size cap matched to Tdarr's output (`4.28 GB/hr`) and at Polisharr's shipped `2.5 GB/hr` 1080p movie default. Visual fidelity was measured against the identical source over the first 30 seconds (720 frames) using FFmpeg's Structural Similarity Index (SSIM) and Peak Signal-to-Noise Ratio (PSNR) filters.

### Encode Speed, File Size, and Quality

| Scenario | Application | End-to-End Time | Relative Speed | Output Size | SSIM | PSNR |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| **Video-only HEVC** (1 file, 1 GPU worker) | Tdarr (`Migz1FFMPEG`) | `21.59 s` | 1.0x | `150.53 MiB` | `0.9746` | `42.60 dB` |
| | **Polisharr `v0.2.91`** | **`5.07 s`** (`4.93 s` job) | **4.3x faster** | `143.43 MiB` | `0.9732` | **`43.59 dB`** |
| **Full stack HEVC** (video + strip `fre` + add `eng` 2.0 AAC, 1 file) | Tdarr (4-plugin Migz stack, 1 GPU + 1 CPU) | `38.15 s` | 1.0x | `145.96 MiB` | `0.9746` | `42.60 dB` |
| | **Polisharr `v0.2.91`** (size-matched) | **`5.04 s`** (`4.90 s` job) | **7.6x faster** | `139.06 MiB` | `0.9732` | **`43.57 dB`** |
| | **Polisharr `v0.2.91`** (default `2.5 GB/hr` cap) | **`4.88 s`** (`4.79 s` job) | **7.8x faster** | **`59.88 MiB`** (-72%) | `0.9687` | `41.19 dB` |
| **Full stack AV1** (1 file, 1 GPU worker) | **Polisharr `v0.2.91`** (size-matched) | **`7.49 s`** (`7.29 s` job) | 5.1x vs Tdarr HEVC | `139.09 MiB` | `0.9719` | **`43.92 dB`** |
| | **Polisharr `v0.2.91`** (default `2.5 GB/hr` cap) | **`7.34 s`** (`7.24 s` job) | 5.2x vs Tdarr HEVC | **`33.75 MiB`** (-84%) | `0.9679` | `41.77 dB` |
| **Batch: 3 files, 2 workers** (full stack HEVC, size-matched) | Tdarr (2 GPU + 2 CPU workers) | `48.18 s` (`16.1 s/file`) | 1.0x | `145.96 MiB` | `0.9746` | `42.60 dB` |
| | **Polisharr `v0.2.91`** (`concurrency: 2`) | **`15.28 s`** (`5.1 s/file`) | **3.2x faster** | `139.06 MiB` | `0.9732` | **`43.57 dB`** |

Three architectural differences drove these measurements. First, Polisharr executes video transcode, audio downmix, and track filtering in a single FFmpeg pass (`~4.9 s`), whereas Tdarr's classic Migz plugin stack runs four sequential FFmpeg passes with intermediate cache files and rescans between plugins. Second, Polisharr dispatches immediately after refresh (`0.16 s` to active transcode) and uses single-pass zero-copy NVENC `p3` (`~585 fps`), while Tdarr's node poller adds startup latency and `Migz1FFMPEG` encoded at `~386-407 fps`. Third, at matched size (`139.1 MiB` vs `146.0 MiB`), SSIM stayed within `0.0014` (`0.9732` vs `0.9746`) while Polisharr measured `+0.97 dB` higher PSNR (`43.57 dB` vs `42.60 dB`).

On longer 2-hour movies, Tdarr's fixed per-job dispatch overhead shrinks as a share of total runtime. The speed advantage then narrows toward the raw encode and multi-pass I/O ratio (roughly 1.5x to 2.5x on local SSD). On network shares, skipping three extra full-file read and write passes saves substantial NAS bandwidth.

### Container Footprint and Local API Latency

Measured after the benchmark completed, with 20 warm HTTP requests per endpoint on `127.0.0.1`:

| Metric | Polisharr `v0.2.91` | Tdarr `3.14.00` (Rust Server) |
| --- | ---: | ---: |
| Docker image size | **`1.63 GB`** | `4.31 GB` |
| Idle RAM (cold / post-benchmark) | **`36.5 MiB` / `71.4 MiB`** | `177 MiB` / `225 MiB` |
| Web UI index `/` (p50 / p95) | `0.49 ms` / `1.04 ms` | **`0.17 ms` / `0.48 ms`** |
| Health / status (p50 / p95) | `0.30 ms` / `0.38 ms` | **`0.19 ms` / `0.25 ms`** |
| Nodes endpoint (p50 / p95) | `0.48 ms` / `0.59 ms` | **`0.16 ms` / `0.19 ms`** |
| Library list (p50 / p95) | `0.66 ms` / `0.85 ms` | **`0.31 ms` / `0.49 ms`** |
| Queue / jobs (p50 / p95) | `0.87 ms` / `1.04 ms` | **`0.18 ms` / `0.25 ms`** |

Both servers respond in under 1 ms locally. Tdarr's Rust server edges out Node/Hono by `0.1-0.7 ms` on small raw JSON responses. Polisharr ships a 2.6x smaller container image and uses roughly 3x less memory at idle. It also includes Radarr/Sonarr sync, Review sidecar safety, and browser prefetch caching without separate plugin setup.

## Installation

Polisharr runs as a Docker container next to Radarr and Sonarr. It reads the same library files those apps already know, so the media bind in compose must match that path on both sides. The Docker image bundles Jellyfin FFmpeg (`jellyfin-ffmpeg8` 8.1.3), `mkvtoolnix`, `faster-whisper`, and `tesseract-ocr`. Video encoding requires hardware: NVIDIA (NVENC), Intel (Quick Sync Video / QSV or VAAPI, the Video Acceleration API), AMD (VAAPI), or an Apple Silicon Mac media engine (VideoToolbox). Polisharr never falls back to CPU video encoding. Docker on macOS cannot reach VideoToolbox, so run the native process in [Apple Silicon (M-series)](#apple-silicon-m-series).

### 1. Get Compose

```bash
git clone https://github.com/charlesgreever/polisharr.git polisharr
cd polisharr
```

The prebuilt image is `ghcr.io/charlesgreever/polisharr:latest` (each `v*.*.*` git tag publishes a matching semver image tag such as `0.2.91`). GitHub Actions builds and publishes that `linux/amd64` image whenever a `v*.*.*` tag is pushed.

### 2. Copy and Edit Compose

Copy [compose.example.yaml](compose.example.yaml) to `compose.yaml`. Change these values:

- **Media bind.** `/path/to/media:/path/to/media` must match the file path Radarr and Sonarr report. If they see `/mnt/media/Movies/Title.mkv`, both sides of the bind are `/mnt/media`.
- **`PUID` / `PGID`.** Owner of `/config` and files Polisharr writes. Use the same IDs as your Arr containers.
- **`TZ`.** Container timezone.

NVIDIA is already selected (`runtime: nvidia` and the `NVIDIA_*` variables). The host needs the NVIDIA Container Toolkit. `utility` provides `nvidia-smi`; `video` provides NVENC.

For an Intel or AMD GPU, comment out `runtime: nvidia` and the `NVIDIA_*` variables, then uncomment `devices: /dev/dri`. FFmpeg uses `/dev/dri/renderD128`. On multi-GPU Intel hosts where card indices shift across reboots (for example, an Arc card alongside integrated graphics), bind the stable `/dev/dri/by-path/pci-...-render` and `-card` paths to `/dev/dri/renderD128` and `/dev/dri/card0`. Set `group_add` to the host `render` and `video` group IDs (`getent group render video`). The entrypoint keeps those groups after dropping root; without them, VAAPI and QSV fail with `Device creation failed: -22`.

An M-series Mac uses the native macOS runner instead of this Linux image. See [Apple Silicon (M-series)](#apple-silicon-m-series).

If Radarr and Sonarr already share a Docker network, attach Polisharr to that network so Settings can use `http://radarr:7878`.

### 3. Start

```bash
docker compose pull
docker compose up -d
```

Recreate the container after you change GPU settings. To compile this tree instead of pulling, uncomment `build: .` in compose and run `docker compose up -d --build`.

### 4. First Run

Open `http://localhost:7373` (or the host address you published). Create the admin account. Polisharr then collects preferred language, a review folder (where finished copies wait for Keep, outside movie and show libraries), and at least one enabled Radarr or Sonarr. Put that review folder on the **same share** as Movies and TV so Keep can rename on that volume. Plex and Jellyfin library refresh can wait; add them later in Settings. Jellyfin playback observation stays off until you turn it on ([Jellyfin Playback](#jellyfin-playback)). Optional: add a webhook so new imports show up immediately ([Webhooks from Radarr and Sonarr](#webhooks-from-radarr-and-sonarr)). The sidebar shows the running version from `package.json`.

Under **Default suggestion operations**, **Convert MP4 to MKV** is off by default. When enabled, mandatory video encodes convert `.mp4` inputs to MKV directly in one FFmpeg pass, while an MP4 that needs no video encode gets a remux-only `mkvmerge` suggestion.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PUID` / `PGID` | `1000` | Owner of `/config` and files Polisharr writes |
| `TZ` | `America/New_York` in image (`UTC` in `compose.example.yaml`) | Container timezone |
| `CONFIG_DIR` | `/config` in image (`./config` locally) | Persistent SQLite database and settings |
| `HOST` | `0.0.0.0` in image (`127.0.0.1` locally) | Bind address |
| `PORT` | `7373` | Listen port |
| `FFMPEG` / `FFPROBE` / `MKVMERGE` | Bundled paths in image (`ffmpeg` / `ffprobe` / `mkvmerge` locally) | Override media tool binary paths |
| `POLISHARR_WIDGET_KEY` | unset | Optional Homepage widget key |
| `POLISHARR_TRUST_PROXY` | unset | Set to `1` only behind a trusted reverse proxy |
| `POLISHARR_ROLE` | `standalone` | `standalone` (one box), `master` (UI and library), or `worker` (encode only) |
| `POLISHARR_NODE_NAME` | hostname | Label in Settings → Nodes and the Encode node picker |
| `POLISHARR_MASTER_URL` | unset | Worker only: URL of the master, for example `http://192.168.1.10:7373` |
| `POLISHARR_CLUSTER_TOKEN` | unset | Shared secret. Generate it on the master; set the same value on each worker |
| `WHISPER_LID` | `/usr/local/bin/whisper-lid` in compose and the image | Command that listens to an untagged soundtrack. Unset hides audio Identify language |
| `PGS_OCR` | `/usr/local/bin/pgs-ocr` in compose and the image | Command that reads a PGS subtitle sample. Unset leaves picture subtitles unread |

## Encode Target and Preferred Audio

Settings **Encode** has a **Movies** target and a **TV** target. Automatic Suggestions that re-encode video use the target for that library. Both start as HEVC. AV1 appears when an encode node can encode it, and Polisharr preserves a movie's or show's selected AV1 target while an AV1 node reconnects instead of falling back to HEVC. An older install copies its previous Target onto both until you save a difference.

**Transcode video below the encode target** flags H.264, MPEG-2, VC-1, and similar codecs even when the file is under its size cap. Movies use the Movies target. Episodes use the TV target. When that target is AV1, the checkbox also flags HEVC. Already-AV1 files stay as they are.

Each movie row and that movie's title page have **Encode target**. Pick HEVC, AV1, or **House default** to follow the Movies target. Saving recomputes the automatic suggestion for that film. The Codec control on a custom title plan starts on that film's resolved target and applies only to the job you queue there. A playback repair leaves the codec for you to choose.

A series header has the same **Encode target**. **House default** follows the TV target. The choice applies to every episode of that show, including files Sonarr imports later. Episode rows have no codec dropdown.

In **Settings → Language & Review**, choose a main language. Use **Add language** to keep more audio and subtitle languages. Polisharr checks each language separately for missing stereo. A commentary track never supplies a downmix or counts as dialogue stereo.

**Settings → Suggestions & Imports → Remove commentary tracks** is off by default. Turn it on to remove identified commentary from suggested copies and automatic imports. Polisharr keeps a main soundtrack when one is available. For older inspections, inspect the file again to pick up commentary flags that were missing from the original report.

Series headers also have **Preferred audio**.

- **House default** follows Settings **Add stereo from surround audio**. When that box is on, Polisharr adds an AAC stereo track to any surround layout that has no stereo track in your preferred language, including ordinary 5.1, and keeps the original mix.
- **Prefer stereo** replaces surround with AAC stereo on every episode, including 5.1 kids shows, and drops the original mix. When surround is present, Polisharr always builds that stereo from the surround mix and discards existing stereo in the same language, including commentary.
- **Keep surround** turns automatic stereo off for that show.

Add stereo on a row still works for one episode. Queue still writes a sidecar. Keep still replaces the library file.

## Verify Episode Order

Open **Series**, expand a show and choose **Verify episodes**. Polisharr checks every file in that show, including episodes outside the current search. One scan runs at a time on the master or standalone server. You can leave the page or choose **Cancel scan**.

Polisharr compares embedded titles, descriptions and text subtitles with Sonarr's episode guide. Whisper transcribes two speech samples on the CPU. Tesseract reads title cards from selected opening frames. The audio check compares three samples from different parts of each file to find likely duplicates across seasons.

Choose **View report** and expand a row to see which checks support the suggested episode. Clear **Only show episodes to review** to see inconclusive results. Confidence reflects agreement among clues. Shared scenes, missing captions and alternate release orders can cause mistakes. Check the episode before changing anything in Sonarr.

The scan leaves files and automatic encoding settings unchanged. Polisharr saves the latest completed report for each series. Scan again after a library change. The Docker image includes the tools and downloads the speech model on first use if needed. A native installation can set `EPISODE_VERIFIER` to the executable Python helper with the same dependencies.

## Identify Unknown Languages

Untagged audio and subtitles (`und` or unknown) are otherwise offered for removal. A file whose only soundtrack is untagged keeps that track, so cleanup cannot silence it. A lone untagged subtitle stays too. On the title page, **Identify language** names the track before you decide. **Use** saves the language on the inspection and refreshes Suggestions. The library file keeps the old tag until Keep or a direct write replaces it.

The image and [compose.example.yaml](compose.example.yaml) set `WHISPER_LID=/usr/local/bin/whisper-lid` and `PGS_OCR=/usr/local/bin/pgs-ocr`, so those buttons are available in Docker. Clear a variable to hide that button. A native macOS or `npm start` process needs the same paths. When a path is missing, the title page names the missing tool and hides that button. Each sample starts at 1:30 on a long file, and at the beginning when the file is shorter.

**Audio.** Identify language extracts a 45-second clip. `whisper-lid` runs faster-whisper with the tiny model. The first listen downloads that model into `/config/whisper`. An NVIDIA GPU is tried first (CUDA). When CUDA is missing, the same clip runs on CPU. Polisharr shows the language and a confidence percent. Below 75% confidence, or a clip with no speech, the track stays untagged and you can listen again at another time.

**Text subtitles.** SRT, ASS, WebVTT, and similar text tracks need no extra program. Polisharr extracts three minutes as SubRip and reads the words. A thin sample stays untagged. **Use** saves the language on that track.

**PGS.** These subtitles are pictures. When `PGS_OCR` is set, Identify language reads up to 24 images from a three-minute sample with Tesseract’s English model, then guesses the language from that text. Polisharr saves a language tag and leaves the PGS pictures in the file. VobSub and DVB subtitles stay unread.

**New imports and suggested files.** **Identify unknown languages on new imports and suggested files** runs that check for you when a new or upgraded file has an untagged soundtrack or subtitle, and when Suggestions already wants to change a file that has one. Polisharr starts at 1:30, then steps forward 10 minutes at a time, and also checks the start and the end. It stops when a sample reaches 75% confidence or the file has no further sample. A confident language is saved, Suggestions keep or drop tracks using your preferred language, and the finished file gets that language tag. A weaker sample stays untagged. A file with nothing else to change keeps its current tags until a new copy arrives. Audio still needs `WHISPER_LID`. Picture subtitles still need `PGS_OCR`. Text subtitles do not.

## Jellyfin Playback

A Jellyfin connection can refresh that library after Keep, the same way a Plex connection can. Playback monitoring is a separate switch and stays off until you check **Observe playback** on that Jellyfin connection. **Test playback access** needs a Jellyfin server API key. A login that cannot see household sessions fails that test. Use a server API key so Polisharr can see those sessions.

Polisharr asks Jellyfin about current sessions about every 10 seconds. Each observation stores the title, player name, time, playback method, and the conversion reason Jellyfin reported. It stores the device name and viewing time, and it omits usernames and IP addresses. **Keep viewing history** can be off while live protection stays on. **Clear viewing history** deletes stored observations and dismissed recommendations.

Playback has two views, with filters for title, player, Jellyfin connection, reason, and the last 7 or 30 days:

- **Recent problems** lists conversions. A viewing does not queue work. **Open repair plan** opens a custom plan you still queue yourself. When the file already has a playable stereo track, the card tells you to choose that soundtrack in Jellyfin. A surround file with no preferred-language stereo can open a plan that adds AAC stereo and keeps the original mix. A video or subtitle conversion explains Jellyfin’s report. Polisharr leaves the codec and the subtitle tracks for you to choose. A bitrate limit points at an existing size suggestion when one exists, and leaves the target alone when none exists.
- **Recent observations** lists what Jellyfin reported, including direct play.

After Keep, a later direct play on the same device can read “Direct playback observed on this device after Keep.” With no matching viewing yet, the line stays “Not yet observed.” Unmatched playback and a stale connection stay on Playback. They stay off Errors.

**Let Jellyfin playback take priority** holds new work on the encode nodes you check while that server is playing video, including direct play. A job already running finishes. Paused video releases those nodes after the idle cooldown. The file stays protected while Jellyfin still lists it as the current item. **Run now** still waits for this hold. When Jellyfin cannot be reached, mapped nodes stay held until a poll succeeds.

**Protect file replacement** waits to replace a library file in the Radarr or Sonarr libraries you check while someone is watching that file. A finished direct write then waits in Review until playback ends. The original file stays until that replacement runs. Notifications can say “Polisharr will replace it when playback ends.”

## Extra GPU Boxes

One Polisharr is the **master**: UI, settings, library sync, Suggestions, Review, and Keep. Put that container on the always-on host next to Radarr and Sonarr. Set `POLISHARR_ROLE=master`. Each extra GPU box is a **worker**: it only runs encodes. Copy [compose.worker.yaml](compose.worker.yaml), give it its own `/config`, and bind the **same** media path the Arrs report (and the same review folder). An M-series Mac worker is a native process, not that Linux compose file.

**Encode target** is still HEVC vs AV1. **Encode node** is which machine runs ffmpeg. Settings → Nodes sets the house default and per-node job slots. Queue, Suggestions, and the title page can pick a different node for one job. If that node is off or drained, the job waits; it does not move to another GPU. Settings can Remove a worker that will not come back; this computer stays. Move or cancel that node’s waiting jobs first.

On the master, Settings → Nodes generates a cluster token. Copy it once into `POLISHARR_CLUSTER_TOKEN` on the worker, with `POLISHARR_MASTER_URL` pointing at the master. Do not share `/config` or `polisharr.db` across containers. Webhooks still hit the master.

A worker writes a sidecar on the shared review path. Direct write still replaces the library file on the master after the integrity check, then refreshes Arr. Queue new Arr imports uses the finish choice in Settings and the house encode node.

The worker's published port is only a stub page (hardware, master URL, join status). Open the master to manage the library.

## Review Folder and Keep Speed

Keep is fast when the review folder and the library live on the **same volume**. Polisharr then renames the sidecar onto the movie path. If they sit on different disks or shares, Keep copies the whole file.

Settings shows **Keep can rename on this volume** or **Keep will copy**. Put `review-path` next to `Movies` on the same SMB share, ZFS dataset, or Windows drive. Do not put it inside a movie or show folder.

| Setup | Notes |
| --- | --- |
| Synology, QNAP, TerraMaster, ZimaOS | One share for media and review. Btrfs/ZFS can clone when rename is not possible. |
| TrueNAS | Same dataset. Cross-dataset clone can fail; Keep then copies. |
| Unraid `/mnt/user` | FUSE often blocks rename across shares. Use the same user share, or bind `/mnt/cache` for a cache-only library. |
| Windows | Same drive letter / volume. ReFS clones; NTFS usually copies after rename fails. |
| Two NAS boxes | Keep copies. That is expected. |

Workers still write the sidecar onto that shared review folder. Keep always runs on the master. Details: [plans/native-fs-copy.md](plans/native-fs-copy.md).

## Apple Silicon (M-series)

VideoToolbox is the macOS media engine on M-series Macs. ffmpeg uses it for hardware HEVC (and AV1 when that Mac lists `av1_videotoolbox`). Docker Desktop, Colima, and Lima run a Linux VM, so a Polisharr container on a Mac never sees that engine. Encode jobs then fail closed. Polisharr does not start a CPU encode.

Run Polisharr as a native macOS process. Typical layout: the master stays in Docker next to Radarr and Sonarr, and the Mac is a worker that mounts the same media path.

```bash
brew install ffmpeg mkvtoolnix node
git clone https://github.com/charlesgreever/polisharr.git polisharr
cd polisharr
npm ci
npm run build
```

On the master, Settings → Nodes generates a cluster token. Then:

```bash
export POLISHARR_ROLE=worker
export POLISHARR_NODE_NAME="Mac Studio"
export POLISHARR_MASTER_URL=http://192.168.1.10:7373
export POLISHARR_CLUSTER_TOKEN=the-token-from-the-master
export CONFIG_DIR="$PWD/config-worker"
export HOST=0.0.0.0
export PORT=7374
./scripts/run-macos.sh
```

The script checks that this is macOS and that ffmpeg lists `hevc_videotoolbox`. It points `FFMPEG` / `FFPROBE` / `MKVMERGE` at the Homebrew binaries. Give the worker its own `CONFIG_DIR`. Bind or mount the same Arr library path and review folder the master uses (SMB, NFS, or a local copy of that tree). Settings → Nodes should then show **Apple media engine**.

To run the whole app on the Mac (standalone), omit `POLISHARR_ROLE` and open `http://127.0.0.1:7373`.

## Run Locally

```bash
npm install
npm test
npm run dev
```

The API listens on `http://127.0.0.1:7373`. The Vite UI listens on `http://127.0.0.1:5173`.

```bash
npm run build
CONFIG_DIR=./config npm start
```

## Webhooks from Radarr and Sonarr

Polisharr already syncs Radarr and Sonarr every 15 minutes. A Connect webhook tells it about a finished import right away so the new file is inspected without waiting. The webhook itself does not start an encode. Optional: **Queue new Arr imports automatically** in suggestion defaults queues the suggestion as soon as inspection finishes, using a content hash so post-import timestamp updates do not cancel the job. The choice under that checkbox writes a Review sidecar, follows **Write finished files**, or replaces the library file after the integrity check. Keep still replaces the library file. It does not queue that file again. A later Arr upgrade can still queue that file.

### 1. Generate a Token in Polisharr

In Settings, open **Radarr and Sonarr webhooks** and generate a token. Copy it now. Polisharr stores a hash and will not show the raw token again. Rotate the token if it leaks; the old one stops working.

### 2. Add a Connect Webhook in Each Arr

In Radarr and in Sonarr: **Settings → Connect → Add → Webhook**.

| Field | Value |
| --- | --- |
| URL | `http://polisharr:7373/api/hooks/arr` on the Arr Docker network, or `http://<host>:7373/api/hooks/arr` from another machine |
| Method | POST |
| On Import | on |
| On Import Complete | on in Sonarr |
| On Upgrade | on |
| On Rename | on |
| Token | Header `X-Api-Key` with the generated token, **or** the Connect **Password** field (HTTP Basic). Username can be `polisharr`. |

Prefer the header or the password field. A URL with `?apikey=` also works if the form only has a URL box; that puts the token in access logs.

Use **Test**. Polisharr answers 200 when the token is correct.

### 3. What Happens on Import

Radarr or Sonarr posts after it imports, upgrades, or renames a file. Sonarr **On Import Complete** is the notice that the download is in the library and Sonarr has finished processing it. Polisharr syncs that title (or the whole library if the payload has no id), detects file replacements by path, size, or Sonarr episode file ID, and inspects it. Suggestions appear when inspect finishes. Grab events (download started, file not on disk yet) are ignored.

## Report a Bug

Signed-in pages keep a **Report** control on screen. **Bug** and **Change request** open a GitHub issue on this repository with the current route, inspect leftovers, and a running job if there is one. The prefill never includes file paths, API keys, tokens, or passwords. Attach a screenshot on GitHub yourself if one would help.

## AI Agent Access (MCP)

Polisharr can expose tools to an AI assistant over MCP (Model Context Protocol) on the **master** only, at `POST /mcp`. GPU workers do not serve this. Mint a token in Settings → **AI agent access**. The token is shown once.

The assistant can search titles, read each audio and subtitle track, queue the current suggestion, add stereo, and queue a custom sidecar plan (size, quality, keep/drop tracks, or downmix). The library file still does not change until Keep. Keep and Discard require the confirm words `KEEP` and `DISCARD`.

Example Grok `~/.grok/config.toml` (no live token in this file):

```toml
[mcp_servers.polisharr]
url = "http://192.168.1.10:7373/mcp"
headers = { Authorization = "Bearer <token from Settings>" }
enabled = true
```

You can also send `X-Api-Key` with the same token. Regenerating the token in Settings invalidates the previous one.

## Homepage

Polisharr exposes `GET /api/widget` for a Homepage `customapi` tile. Example YAML: [docs/homepage.md](docs/homepage.md).

## Notifications

Settings → **Notifications** sends a message when a finished file is waiting in Review, when a job fails, or when a direct write has replaced a library file. It also sends one reminder a day while Review still has files. Several Review finishes inside the digest window share one message. Quiet hours hold messages until the next open minute. That clock is separate from the encode off-peak window.

The computer that holds your library sends the messages. A joined GPU box keeps encoding. A refused send leaves the Review copy and the library file as they are. Polisharr tries that send five times. The last error then stays on the card.

### Review Link

Type the address you use to open Polisharr, such as `http://192.168.1.10:7373`. Messages include that link.

### Webhook

A webhook is a web address that receives a message. Paste it into **Webhook URL**. Add a token only when the receiver asks for one. Polisharr stores both encrypted and shows them again only as “saved”. **Send test** posts one message and shows the error on the card when the receiver refuses it. Leave the boxes blank to keep the saved address and token. **Clear saved webhook** removes them.

The message is JSON:

```json
{
  "event": "review-ready",
  "title": "2 files are waiting in Review",
  "count": 2,
  "flagged": 1,
  "reviewUrl": "http://192.168.1.10:7373",
  "error": null,
  "detail": null,
  "titles": ["Arrival", "Blade Runner"],
  "nodeName": null
}
```

`event` is `review-ready`, `still-waiting`, `job-failed`, `direct-write`, or `replace-waiting`. `files` lists the title and the original and finished sizes when Polisharr has them. A direct write sets `detail` to “The library file is already the new one.” A replace that is waiting sets `detail` to “Polisharr will replace it when playback ends.”

Home Assistant can receive that JSON with a webhook trigger and call `notify.mobile_app_…`. ntfy can show it at a long private topic such as `https://ntfy.sh/your-private-topic`. Keep and Discard stay on the Review page.

### Email

Polisharr sends mail through a mailbox you already read. In the same Notifications card, set the provider's submission host, port, and security. STARTTLS usually uses port 587. Implicit TLS usually uses port 465. Use an app password from that mailbox. From is the address the message comes from. To is the one address that receives it. **Send test email** shows the mail server's error on the card when the message is refused. The password is stored encrypted and the settings page reports only that a password is saved.

### Discord

In the Discord channel, open **Integrations → Webhooks → New Webhook** and paste that address into **Discord webhook**. Polisharr stores it encrypted and posts one embed: the title, original and finished size, a line when the file missed the size target, the node name, and the Review link. A direct write adds “The library file is already the new one.” A waiting replace adds “Polisharr will replace it when playback ends.” A burst is one embed. **Send Discord test** posts that sample. Keep and Discard stay on the Review page until a Discord application and a tunnel hostname are set up for buttons.
