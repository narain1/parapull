# Parapull

An aria2-style segmented, parallel downloader that runs entirely in your browser. Hosted on GitHub Pages, no backend.

**Live:** https://narain1.github.io/parapull/

## How it works

1. Paste a URL, a `curl ...` command (headers, `-u`, `-o`, `-L` are understood) or a `wget ...` command. HLS playlists (`.m3u8`) are supported too (see below).
2. **Analyze** sends a 1-byte ranged GET to learn the size, range support and filename.
3. **Choose folder & start** opens a folder picker (starting in Downloads). Parapull creates `<file>.parts/` there.
4. N connections (default 8) pull fixed-size pieces (default 4 MiB) with `Range` requests. Each piece is written to its own `part-NNNNNN` file. Failed pieces retry with backoff.
5. When all pieces are done they are merged in order into the final file next to the parts folder, and the parts are deleted (unless "Keep parts" is ticked).

Pause/resume works: complete part files already on disk are skipped.

The visualizer shows one cell per piece (fills as bytes arrive, colored per connection), a linear map of the file, and a speed graph.

## HLS (`.m3u8`) streams

- Master playlists show a **quality** picker (resolution, bitrate, frame rate, codecs) and an **audio** picker when audio is a separate track (the `DEFAULT=YES` rendition is preselected).
- **Format probing:** many servers hide the real segment format (TS served as `.png`/`.jpg`, fake extensions, missing content types). Before downloading, Parapull fetches the init segment and first segment of each track and identifies the container and codecs from the bytes, like `ffprobe`: MPEG-TS (stream types from the PMT), fMP4/MP4 (`hdlr`/`stsd`), ADTS AAC, MP3, AC-3/E-AC-3, ID3-prefixed packed audio.
- **PNG-wrapped segments:** media hidden in a PNG, either in `prVt` chunks or appended after `IEND`, is unwrapped before and after decryption.
- **AES-128** (identity key) is decrypted locally with WebCrypto. IV from `EXT-X-KEY` or the media sequence number. The checks match the reference script: key URI present and HTTP(S), IV is hex of at most 128 bits, key is 16 bytes, ciphertext is a non-empty multiple of 16, PKCS#7 padding is valid, encrypted `EXT-X-MAP` needs an explicit IV. SAMPLE-AES and DRM are rejected with a clear error.
- Byte-range segments and fMP4 (`EXT-X-MAP`) are supported. Live playlists and playlists with no segments are rejected.
- **Output:**
  - **MP4 (default):** after downloading, the tracks are remuxed in the browser with ffmpeg.wasm, the same as `ffmpeg -map 0:v:0 -map 1:a:0 (or 0:a:0) -c copy -movflags +faststart -shortest`. It requires video in the main track and audio in the audio track or the main track; otherwise it explains which playlist to use. The output is checked to contain both. ffmpeg.wasm (~31 MB) is loaded from jsDelivr only when needed. The output is built in memory, so very large files (over ~1.5 GB) may need "Original streams".
  - **Original streams:** segments are joined as delivered (`.ts`, `.mp4`, `.aac`, …, extension chosen from the probed format); separate audio becomes a second file.

## Save as

The name field at the top of a job is editable. **Choose folder & start** writes parts and the final file into a folder you pick. **Save as…** (Chromium) opens the system save dialog for the final file and keeps parts in browser storage until the merge.

## Browser support

| Browser | Parts location | Final file |
|---|---|---|
| Chrome, Edge, other Chromium | folder you pick (File System Access API) | written into that folder |
| Firefox, Safari | browser-private storage (OPFS) | handed to the normal download flow |

## Limits

- **CORS is required.** A page can only read responses from servers that send `Access-Control-Allow-Origin`. To get size and filename the server must also expose `Content-Range` / `Content-Length` / `Content-Disposition`. No proxy is bundled.
- Browsers forbid setting `User-Agent`, `Referer`, `Cookie` and similar headers. Parapull drops them and warns.
- Only GET requests. If the server ignores ranges, a single connection is used.
- No cookies are sent (`credentials: 'omit'`); use an `Authorization` header instead.

## Server mode (self-hosted, e.g. TrueNAS)

The same UI can be served by a small Node server (`server/`) that runs the downloads itself. A server has no CORS limits and can send every header from a pasted curl (`User-Agent`, `Referer`, `Cookie`, `Origin`, `Sec-*`), so links that fail in the browser work. Muxing uses native ffmpeg, so file size isn't limited by browser memory.

- Jobs keep running when the page is closed. The page lists them ("Server downloads"), shows the same live grid, timeline and stats over server-sent events, and links finished files for download.
- Jobs survive restarts: state is kept in `<downloads>/.parapull/jobs.json` (mode 600, because it holds request headers), and Resume continues from the saved parts.
- Environment: `DOWNLOAD_DIR` (default `/downloads`), `PORT` (8790), `LISTEN_HOST`, `DISPLAY_ROOT` (path shown in the UI), `PARAPULL_PASSWORD` (optional HTTP basic auth).
- The server fetches whatever URL it is given, including addresses on your LAN, so only expose it on a trusted network or set `PARAPULL_PASSWORD`.

```sh
docker build -t 192.168.0.11:5000/parapull:TAG . && docker push 192.168.0.11:5000/parapull:TAG
docker run -p 8790:8790 -v /path/to/downloads:/downloads --user 568:568 192.168.0.11:5000/parapull:TAG
```

## Develop

No build step. `python3 -m http.server` and open the page. Tests: `node test/run.mjs` (parser, ranged download with a failing piece, merge, resume).
