# Editable recording format (for Cutline)

Turn on **Settings → Output → Editable recording**, and tick **Record on its own** on the live
sources you want as separate videos (camera, gameplay/capture card, display, window, game,
media). Each recording then gets its own folder:

```
Recording 2026-11-29 20-15-03/
  Recording 2026-11-29 20-15-03.mp4   the normal recording + one audio track per mixer strip
  sources/Camera.mkv                   each "Record on its own" source, no audio
  sources/Gameplay.mkv
  assets/logo.png                      images / text files / videos the scenes showed
  project.metrr.json                   the timeline (below)
  timeline.otio                        OpenTimelineIO, for DaVinci Resolve and others
```

## The recording's audio tracks

In order: the mixes you chose in Settings (`Mix: Track 1` …), then one AAC track per mixer
strip and per media source with sound, titled with the strip's name. A strip's track is what it
sent into the mix (after filters, fader, mute and ducking). Strips set to *Monitor only* are left
out.

## Separate sources

Each is encoded at the source's own shape, fitted inside the canvas size (at least 1920×1080), at the canvas frame rate.
Frames use the same clock as the main recording: frame *n* of a source file lines up with frame
*n + offsetFrames* of the recording. If a source isn't running when recording starts (a camera
set to turn off when hidden, not shown anywhere), it's skipped and Metrr says so.

## project.metrr.json

```jsonc
{
  "format": "metrr-editable", "version": 1, "app": "Metrr Studio",
  "created": "2026-11-29T20:15:03.000Z",
  "canvas": { "width": 1920, "height": 1080, "fps": 60 },
  "program": {
    "file": "Recording 2026-11-29 20-15-03.mp4", "frames": 216000, "seconds": 3600,
    "audio": [
      { "index": 0, "kind": "mix", "track": 1, "name": "Mix: Track 1" },
      { "index": 1, "kind": "stem", "id": "a1", "name": "Mic" }
    ]
  },
  "sources": [
    { "id": "i3", "name": "Camera", "type": "camera", "source": { … }, "width": 3840, "height": 2160,
      "file": "sources/Camera.mkv", "offsetFrames": 1, "offsetSeconds": 0.0167, "frames": 215999 }
  ],
  "scenes": { "s1": "Gameplay", "s2": "BRB" },
  "timeline": [
    { "t": 0, "scene": "s1", "transition": "fade",
      "items": [ { "id": "i3", "name": "Camera", "visible": true, "width": 3840, "height": 2160,
                   "transform": { "x": 1400, "y": 700, "scaleX": 0.25, "scaleY": 0.25, "rotation": 0,
                                  "cropLeft": 0, "cropTop": 0, "cropRight": 0, "cropBottom": 0 },
                   "source": { "type": "camera", … } } ] }
  ],
  "audioTimeline": [ { "t": 0, "strips": [ { "id": "a1", "volume": 1, "muted": false } ] } ],
  "assets": { "C:\\Overlays\\logo.png": "assets/logo.png" }
}
```

- `timeline` gets an entry whenever the live scene changes, or a source in it is moved, resized,
  cropped, shown or hidden. `t` is seconds from the start of the recording. Items are listed
  bottom to top; `transform` is in canvas pixels (`x`/`y` top-left before rotation, rotation
  around the centre, crop in source pixels before scaling).
- `width` / `height` (on items and separate sources) are the size the source had in Metrr, which
  `transform` is relative to; a separate file may be smaller (fitted inside the canvas size), so scale by
  source width ÷ file width.
- `audioTimeline` records fader moves and mutes (`volume` is linear gain).
- `assets` maps each file path a source used to its copy in the folder.
- A separate source with `audioStrip` has that mixer strip's sound in its own file (Sound in its
  own file, 0.23; kept even while the strip is muted). The program's stem with the same `id` has the
  same sound, so an editor plays one or the other. No `audioStrip`: the file is video only.

## Clips (Save Clip, 0.23)

A clip folder (`<clips folder>/Clip <date time>/`) is laid out like an editable recording and
its `project.metrr.json` is the same format, plus:

```jsonc
"kind": "clip",
"clip": {
  "label": "", "source": "deck",
  "pressedAt": "<ISO time>", "requestedSeconds": 30, "afterSeconds": 0,
  "inFrame": 84, "outFrame": 1883,
  "twitch": { "markerId": null, "clipUrl": null }
}
```

- The files start on a keyframe a little before the requested moment; `inFrame` / `outFrame` are
  the first and last frames of the requested seconds in the program file. Separate sources line up
  by `offsetFrames` as usual (it can be negative in a clip).
- `project.metrr.json` is written last (under a temporary name, then renamed): when it appears,
  the clip is complete. Normal recordings may carry `"kind": "recording"`; a missing `kind` means a
  recording.
- `twitch` may also have `markerError` / `clipError` saying why Twitch didn't make one.
- Metrr Studio writes `suite.json` (`%APPDATA%\Metrr\suite.json`, on Mac
  `~/Library/Application Support/Metrr/suite.json`) with `clipsFolder`, `remotePort` and
  `studioVersion`, keeping any other keys in it.

## Rebuilding it in an editor

Cutline 0.25+ does all of this: **File → Import Metrr Studio Recording…**, or drop the folder
into Media.


1. Put the recording on the bottom video track (it's the finished stream: a fallback and a
   reference).
2. For each separate source, place `sources/<name>.mkv` at `offsetSeconds` on its own track.
3. Walk `timeline`: for each item whose source is one of the separate sources, cut/position its
   clip to match `transform` and `visible` over time. Images and text become still layers from
   `assets` with the same timing and placement.
4. Each strip's audio track goes on its own audio track.
