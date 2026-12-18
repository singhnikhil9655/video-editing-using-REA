# Clipforge — browser video editor

A non-linear video editor that runs entirely in the browser (no build step, no uploads — media never leaves your machine).

## Run

```bash
npm start            # or: node serve.mjs 5173 [media-folder]
```

Then open http://localhost:5173.

## Features

- **Project panel** – import video, audio and images (button, ⌘I, or drag files anywhere); thumbnails and audio waveforms are generated automatically.
- **Timeline** – 3 video + 2 audio tracks, drag-and-drop from the bin, move clips between tracks, trim edges, razor tool, split at playhead, duplicate, overwrite-style overlap handling, snapping, zoom (slider, +/−, ⌘+scroll), track hide/mute.
- **Program monitor** – real-time canvas compositor; drag directly on the picture to reposition the selected clip.
- **Effect Controls** – motion (position, scale, rotation), opacity and fades, color (exposure, contrast, saturation, hue, warmth, blur), volume, and full title styling.
- **Effects library** – fade transitions, color presets (B&W, Vintage, Vivid, Cinematic…), motion presets (Punch In, Picture-in-Picture), audio presets, and generators (Title, Lower Third, Color Matte). Click to apply or drag onto a clip.
- **Undo/redo**, keyboard shortcuts (press `?`), sequence presets (1080p, 720p, vertical, square).
- **Export** – renders the timeline with audio to MP4 (H.264/AAC) or WebM via `MediaRecorder`, in real time.

## Files

- `index.html` – layout
- `styles.css` – dark editor theme
- `app.js` – editor engine (state, timeline, compositor, audio graph, export)
- `serve.mjs` – tiny static file server
