# Synthetic FFmpeg decode probe

`ffmpeg-probe.mp4` is ten solid gray 64 × 36 frames at 5 fps, encoded as
MPEG-4 Part 2 (`mp4v`) in MP4. It contains no camera footage, audio or user data.
It was generated once with FFmpeg 7.1; FFmpeg is not a build or runtime dependency
of the smoke script.

```sh
ffmpeg -hide_banner -loglevel error -n -f lavfi \
  -i 'color=c=0x606060:s=64x36:r=5' -frames:v 10 -an \
  -c:v mpeg4 -q:v 5 -pix_fmt yuv420p -map_metadata -1 \
  -fflags +bitexact -flags:v +bitexact ffmpeg-probe.mp4
```

Size: 1,454 bytes. SHA256:
`580852e28df3d59a545a9e327d022246a6e5f8aa1a412c14113daa9b69c56f60`.

The packaged capture worker must open this file through its existing
`CAP_FFMPEG` path. The fixture removes the smoke interpreter's encoder from the
check; it does not enable a missing decoder or allow another backend. macOS Intel
OpenCV wheels from 4.13.0.90 on report `FFMPEG: NO`, so the Intel build uses
`requirements-macos-x64.lock` with 4.12.0.88 (`agent/README.md`).
