# Earheart demo videos

Two compositions of the same 36-second demo, ready to share on social media:

| Video | Resolution | Aspect ratio |
| --- | --- | --- |
| [Horizontal MP4](https://raw.githubusercontent.com/earheart-hq/earheart/refs/heads/main/docs/videos/earheart-horizontal.mp4) | 1920 × 1080 | 16:9 |
| [Vertical MP4](https://raw.githubusercontent.com/earheart-hq/earheart/refs/heads/main/docs/videos/earheart-vertical.mp4) | 1080 × 1920 | 9:16 |

The links download the MP4 files directly; open them in your video player.

Both exports use H.264 video at 30 fps and AAC stereo audio. The portrait
version has its own layout. An original instrumental track accompanies the
on-screen text, so you can also follow the demo muted.

The speaker changes their mind about retrying a request after a 401 error.
Earheart’s default [Clean style](../../main/cleanup-styles.js) removes the
false start and keeps the correction. The prompt lands in the focused input
for the user to review and submit.

The animation uses the [Windows taskbar](../screenshots/overlay-taskbar-dark.png)
and [MacBook notch](../screenshots/overlay-notch.png) screenshots on illustrated
desktops. The timing is illustrative. The [README poster](poster.jpg) is the
horizontal end card.

## Rebuild the demo

Run `python3 docs/videos/render.py` from the repository root. The script
generates the music and animation from scratch and replaces both MP4s and
the poster. It uses Python 3 with Pillow and NumPy, FFmpeg with libx264 and
AAC, and the Lato fonts in `/usr/share/fonts/truetype/lato/` (Debian
package `fonts-lato`). These tools are only needed to rebuild the demo.

Videos live under `docs/`, outside the application’s packaging file list.
