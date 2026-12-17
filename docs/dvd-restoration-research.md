# Restoring DVD Transfers in Polisharr

Research date 2026-12-16. This note proposes a comparison workflow for *Deep Space Nine* and *Voyager*. Choose a treatment from motion in each transfer. Different releases of the same episode can require different filters.

## Inspect Motion Before Scaling

An interlaced frame contains two fields, one with the odd rows and one with the even rows. Motion between fields can produce horizontal teeth along moving edges. A previous conversion that resized both fields together may have blended those rows. In that case, splitting the 1080-line picture into alternate rows can miss the original pattern. [VapourSynth explains why resizing treats fields separately](https://www.vapoursynth.com/doc/functions/video/resize.html).

Sample a moving face, a camera pan, an effects shot and scrolling credits. Inspect consecutive frames at native size with player deinterlacing off. Compare that view with normal playback. Run [FFmpeg’s interlace detector](https://ffmpeg.org/ffmpeg-filters.html#idet) at several timestamps on the main video stream. This example reads 360 frames starting ten minutes in and discards the decoded output.

```sh
ffmpeg -hide_banner -ss 00:10:00 -i "$episode" -map 0:V:0 -vf idet,metadata=mode=print -frames:v 360 -an -sn -dn -f null -
```

Look for a repeating pattern of duplicated fields and consistent field order. Treat the counts as clues. A static shot gives little evidence about motion, and the detector cannot establish how a previous encoder resized the image.

## Choose a Comparison

| Evidence in the sample | Treatment to preview | What to check |
| --- | --- | --- |
| The two fields show distinct moments in motion. | Try [BWDIF](https://ffmpeg.org/ffmpeg-filters.html#bwdif) with the observed field order. The `send_field` mode turns 29.97 interlaced frames per second into 59.94 progressive frames per second. | Watch for motion that steps backward every other frame, which suggests reversed field order. |
| Film frames repeat in a stable 3:2 pattern at 29.97 frames per second. | Use [fieldmatch](https://ffmpeg.org/ffmpeg-filters.html#fieldmatch) to reconstruct frames, then [decimate](https://ffmpeg.org/ffmpeg-filters.html#decimate) to remove one duplicate per five frames. This yields 23.976 frames per second. | Check edits for remaining teeth and pans for skipped motion. |
| Film and video sequences have different timing. | Compare field matching followed by deinterlacing only the frames still marked interlaced. Preserve the input frame rate for this trial. | Dropping every fifth frame can remove real motion in effects or credits. Check both kinds of scene. |
| A progressive conversion shows persistent stripes, double edges or shimmer. | Prefer the original DVD rip. If only the conversion survives, compare [QTGMC’s progressive repair modes](https://github.com/Selur/VapoursynthScriptsInHybrid/blob/master/qtgmc.py) with `InputType=2` and `3` on short clips. | These modes target poor deinterlacing. They can soften detail and cannot guarantee recovery of blended fields. |
| Progressive motion looks clean. | Keep the existing picture. | Check whether the player or display introduces the problem. |

For an original DVD transfer, restore motion first. Then [scale using the display aspect ratio](https://ffmpeg.org/ffmpeg-filters.html#scale). A 4:3 picture at 1080 lines occupies 1440 square pixels across. Preserve existing black side bars when they already fill a 1920×1080 frame. Avoid stretching the active picture to widescreen.

## How Polisharr Checks for Interlacing

Polisharr uses FFmpeg’s `idet` filter on the selected video stream at 15%, 50% and 85% of the running time for a quick scan. A deep scan checks 17 positions from 10% to 90% in steps of five percentage points. For clips under 20 seconds it starts at the beginning. Each sample requests 96 frames. The detector works on the original image at any resolution.

The scan requires at least 24 observations. It considers the file interlaced when at least 12 frames show interlacing and they account for at least 20% of one sample or of the whole scan. Consistent field flags on at least 80% of frames also qualify when fewer than 20% look progressive. If at least half the observations look progressive and fewer than 5% show interlacing, Polisharr classifies the file as progressive. Other results remain inconclusive.

These thresholds are estimates. A short sample can miss combing in another scene, and a previous upscale can blend both fields. Check the restored copy in Review.

## Polisharr Custom Plans

Force restoration skips the scan and applies deinterlacing even to progressive video. Upscale only skips the scan and deinterlacing and requires a picture smaller than 1920 pixels wide and 1080 lines tall.

When deinterlacing, both presets run BWDIF in `send_frame` mode. Each source frame yields one output frame. This keeps the original timing and can lose motion detail in true interlaced footage. For smaller pictures the final [Lanczos scale](https://ffmpeg.org/ffmpeg-scaler.html) calculates an even width from the display aspect ratio. HD and UHD sources at or above the output dimensions keep their size. Both presets use the selected hardware codec directly.

**03** goes directly from BWDIF to the final scale. **06** first doubles the resolution with [FSRCNN x2](https://github.com/Saafke/FSRCNN_Tensorflow). The network processes brightness on the NVIDIA GPU. Bicubic interpolation expands the color planes. The helper streams timestamped frames to FFmpeg, which copies the other tracks from the source.

The Docker build verifies the model checksum. For a native NVIDIA worker, install the Python dependencies listed in the Dockerfile in a virtual environment. Place `docker/fsrcnn.py` and `FSRCNN_x2.pb` in its root and set `POLISHARR_FSRCNN_DIR` to that directory. Restart the worker before queuing preset 06.

The custom plan creates a full copy for Review. Automatic suggestions never select a restoration filter. Field matching, frame removal and QTGMC remain research options.

## Future Preview Workflow

Offer matched clips from the same timestamps before the operator queues a full episode. Keep the original audio timing and check sync near the end. Compare lettering, faces and movement at normal speed. Reject a treatment if it hides stripes by blurring fine detail or introduces stutter.

Start with filters available on the assigned node. [FFmpeg’s CUDA implementation of BWDIF](https://ffmpeg.org/ffmpeg-filters.html#bwdif_005fcuda) can run inside an NVIDIA pipeline. QTGMC requires a separate VapourSynth setup and plugins. Check those dependencies before offering that option.

Keep restoration opt-in. Follow the [Polisharr product spec](prd.md) and [engineering standards](../ENGINEERING_STANDARDS.md) for hardware encoding and file protection. Write the candidate to Review, require an explicit Keep and preserve the library file if a filter or encoder fails.
