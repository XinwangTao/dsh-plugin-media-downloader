# fixtures/media

`sample.mp4` — a short synthetic clip, not upstream media and not a recording of
anything. The download-engine tests need real bytes with a real container, so the
file is generated locally from ffmpeg's `lavfi` source:

```bash
ffmpeg -y -f lavfi -i "testsrc2=size=320x240:rate=15" -t 6 \
  -c:v libx264 -pix_fmt yuv420p -b:v 500k -movflags +faststart sample.mp4
```

Properties the tests rely on:

| property | value | why it matters |
|---|---|---|
| size | ~306 KiB (> 200 KB) | the resume test rewinds to byte 200,000 |
| magic | `ftyp` at offset 4 | magic-number verification |
| container | mp4 / h264 | `ffprobe` reports `h264`, so the "measured" path is exercised |

This file is the only media in the repository. Captured upstream media bytes are
deliberately not distributed (see the compliance section in the top-level
README).
