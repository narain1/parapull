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

- Master playlists show a **quality** picker (resolution, bitrate, frame rate, codecs) and an **audio** picker when audio is a separate track.
- Segments download in parallel over the same connection pool. AES-128 encrypted streams are decrypted locally with WebCrypto. Byte-range segments and fMP4 (`EXT-X-MAP`) are supported.
- Output: MPEG-TS streams become one `.ts` file; fMP4 streams become `.mp4`. Separate audio is saved as a second file (`name.audio.m4a`); the app shows the `ffmpeg -c copy` command to join them.
- Not supported: live streams (no `#EXT-X-ENDLIST`), DRM (SAMPLE-AES / FairPlay / Widevine), subtitles.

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

## Develop

No build step. `python3 -m http.server` and open the page. Tests: `node test/run.mjs` (parser, ranged download with a failing piece, merge, resume).
