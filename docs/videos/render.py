"""Render both Earheart spots and the README poster. See README.md for dependencies."""
from functools import lru_cache
from math import sin, pi
from pathlib import Path
import subprocess
import tempfile
import wave

import numpy as np
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
FPS, LENGTH = 30, 36
INK, PAPER, RED, MINT = "#171321", "#fff4df", "#ff505f", "#83f2d2"
LOGO = Image.open(HERE / "../../assets/icon.png").convert("RGBA")
TRANSCRIPT = ["In the auth middleware,", "don’t retry on a 401.", "Just surface the error", "and add a test."]


def score(path):
    """120 BPM. Plucked chords, a syncopated bass line and a brushed beat."""
    rate = 48000
    mix = np.zeros((rate * LENGTH, 2))
    rng = np.random.default_rng(42)

    def play(beat, note, gain, decay, pan=0, voice="bell"):
        start = round(beat * rate / 2)
        part = mix[start:start + int(rate * decay * 6)]
        t = np.arange(len(part)) / rate
        phase = 2 * pi * 440 * 2 ** ((note - 69) / 12) * t
        sound = np.sin(phase + 1.4 * np.sin(phase * 2) * np.exp(-14 * t))
        if voice == "kick":
            sound = np.sin(2 * pi * 52 * t + 13 * (1 - np.exp(-45 * t)))
        elif voice == "brush":
            sound = np.diff(rng.normal(size=len(t) + 1)) * .45
        elif voice == "bass":
            sound = np.sin(phase) + .25 * np.sin(2 * phase)
        envelope = (1 - np.exp(-400 * t)) * np.exp(-t / decay)
        part += (sound * envelope * gain)[:, None] * np.sqrt([1 - pan, 1 + pan])

    for bar in range(18):
        b = bar * 4
        root, chord = [(38, [57, 60, 64, 65]), (34, [53, 57, 60, 62]),
                       (41, [57, 60, 64, 67]), (36, [55, 58, 62, 64])][bar % 4]
        if bar == 17:
            root, chord = 41, [53, 60, 64, 69]
        for j, n in enumerate(chord):
            play(b + .055*j, n, .09, .66, (j-1.5)*.4)
        play(b, root, .29, .39, voice="bass")
        if bar == 17:
            break
        for offset, j in zip([.75, 1.5, 2.5, 3.25], [2, 1, 3, 0]):
            if bar % 2 or j == 2:
                play(b+offset, chord[j]+12, .105, .17, .35)
                play(b+offset+.75, chord[j]+12, .035, .19, -.6)
        if bar in (0, 1, 8, 16):
            continue
        play(b+2.5, root+12, .21, .22, voice="bass")
        for offset in (0, 2.5):
            play(b+offset, 0, .46, .10, voice="kick")
        for offset in (1, 3):
            play(b+offset, 0, .17, .045, -.2, "brush")
        for offset in (.5, 1.5, 2.5, 3.5):
            play(b+offset, 0, .07, .024, .3, "brush")
    mix[-rate:] *= np.linspace(1, 0, rate)[:, None]
    with wave.open(str(path), "wb") as out:
        out.setparams((2, 2, rate, 0, "NONE", "NONE"))
        out.writeframes((np.tanh(mix * 1.6) * 29500).astype("<i2").tobytes())


@lru_cache(None)
def font(size, weight):
    return ImageFont.truetype(f"/usr/share/fonts/truetype/lato/Lato-{weight}.ttf", size)


def ease(t):
    return 1 - (1 - min(1, max(t, 0))) ** 3


@lru_cache(None)
def overlay(name, width):
    img = Image.open(HERE / f"../screenshots/overlay-{name}.png").convert("RGBA")
    return img.resize((width, round(width * img.height / img.width)), Image.Resampling.LANCZOS)


def frame(t, portrait):
    w, h = (1080, 1920) if portrait else (1920, 1080)
    x, y = w//2, h//2
    scene = int(t//4)
    u = t % 4
    dark = scene in (2, 3, 5, 8)
    bg, fg, accent = (INK, PAPER, RED) if dark else (PAPER, INK, "#ce233e")
    img = Image.new("RGB", (w, h), bg)
    d = ImageDraw.Draw(img)

    def label(s, cy, size, color=fg, weight="Black", cx=x, width=w-144):
        f = font(size, weight)
        if f.getlength(s) > width:
            f = font(int(size * width / f.getlength(s)), weight)
        d.text((cx, round(cy)), s, font=f, fill=color, anchor="mm")

    def lines(words, cy, size, color=fg, step=None, delay=0, clock=u):
        for i, word in enumerate(words):
            if clock >= delay*i:
                lift = 65*(1-ease((clock-delay*i)*2.8))
                label(word, cy+(i-(len(words)-1)/2)*(step or size*1.07)+lift, size, color)

    def waveform(cy, height, color, span=.84):
        count = 65 if portrait else 99
        dx = span*w/count
        for i in range(-count//2+1, count//2+1):
            a = abs(i)*2/count
            phase = t*6.28-a*10
            amp = (.16+.84*sin(phase)**4)*(.6+.4*sin(phase*.47)**2)
            r = dx*.31
            v = r + height*amp*(1-a**1.5)*ease(t*4)
            cx = x+i*dx
            d.rounded_rectangle((cx-r, cy-v, cx+r, cy+v), r, fill=color)

    def logo(cy, size):
        mark = LOGO.resize((size, size), Image.Resampling.LANCZOS)
        img.paste(mark, (x-size//2, round(cy-size/2)), mark)

    top = 215 if portrait else 82
    if scene != 8:
        label("earheart", top, 48, fg, "Heavy")
        d.rounded_rectangle((x-29, top+43, x+29, top+50), 3, fill=RED)

    if scene == 0:
        lines(["“Retry it.”"], y-255, 170)
        if u >= 1:
            d.line((x-320, y-245, x-320+640*ease((u-1)*3), y-273), fill=RED, width=17)
        if u >= 1.25:
            lines(["“Wait, don’t.”"], y-70, 170, accent, clock=u-1.25)
        waveform(y+165, 112, accent)
        if u >= 2:
            label("Change your mind mid-prompt.", y+355, 60, weight="Bold")
    elif scene == 1:
        lines(["Dictate to", "your coding agent."] if portrait else ["Dictate to your coding agent."],
              y-300 if portrait else y-225, 108)
        for gap in (-83, 158):
            label("+", y, 35, INK, cx=x+gap)
        for i, (key, width, offset) in enumerate([("Ctrl / Cmd", 329, -270), ("Shift", 204, 42), ("Space", 267, 300)]):
            press = ease((u-1.2-i*.09)*8)-ease((u-1.63)*6)
            cx, cy = x+offset, y+int(press*18)
            d.rounded_rectangle((cx-width//2, y-82, cx+width//2, y+100), 28, fill=INK)
            d.rounded_rectangle((cx-width//2, cy-82, cx+width//2, cy+82), 28,
                                fill=RED if press>.2 else "#fffdf6", outline=INK, width=5)
            label(key, cy, 52, INK, "Heavy", cx)
        if u < 1.5:
            label("Click the input. Press the shortcut.", y+238, 54, weight="Bold")
        else:
            waveform(y+225, 93, accent, .52)
            label("Listening…", y+385, 50, accent)
    elif scene in (2, 3):
        v = t-8
        label("Speak" if v < 6.4 else "Press the shortcut again to stop.", y-344, 44, RED)
        words = [TRANSCRIPT[0], "retry— wait,", *TRANSCRIPT[1:]]
        for i, (line, start) in enumerate(zip(words, [0, 1.6, 2.65, 4.4, 5.85])):
            if v < start:
                continue
            cy = y-220+i*106
            color = RED if i == 1 else fg
            label(line, cy+45*(1-ease((v-start)*3)), 88, color)
        waveform(y+375, 106, RED)
    elif scene == 4:
        label("On-device cleanup", y-348, 78)
        for i, line in enumerate([TRANSCRIPT[0], "retry— wait,", *TRANSCRIPT[1:]]):
            shift = ease((u-1.4)*1.8)
            cy = y-205+i*106 + (53 if i==0 else -53)*shift
            if i == 1:
                if shift > 0:
                    continue
                label(line, cy, 88, accent)
                d.line((x-265, cy, x-265+530*ease((u-.35)*2), cy), fill=INK, width=9)
            else:
                label(line, cy, 88)
        label("Clean removes the false start.", y+372, 53, accent, "Bold")
    elif scene == 5:
        lines(["Pasted into", "your agent."] if portrait else ["Pasted into your agent."],
              y-425 if portrait else y-307, 94)
        a = 469 if portrait else 692
        b = 260 if portrait else 209
        d.rounded_rectangle((x-a, y-b, x+a, y+b), 40, fill="#292535", outline="#635c70", width=4)
        label("PROMPT", y-b+66, 31, MINT)
        if u > .52:
            rows = TRANSCRIPT if portrait else [" ".join(TRANSCRIPT[:2]), " ".join(TRANSCRIPT[2:])]
            lines(rows, y+35, 62, step=81, clock=u-.52)
        else:
            label("Ask your agent…", y+20, 60, "#ada6b6", "Regular")
        if u > 1:
            label("Review it. You press Enter.", y+393 if portrait else y+333, 62, MINT)
    elif scene in (6, 7):
        mac = scene == 7
        lines(["At the MacBook notch." if mac else "Above the taskbar."],
              y-416 if portrait else y-316, 94)
        label("macOS" if mac else "Windows", y-288 if portrait else y-207, 48, accent)
        width = 892 if portrait else 1190
        left = x-width//2
        upper, lower = y-140, y+371
        d.rounded_rectangle((left, upper, left+width, lower), 36, fill="#a2c6ed", outline=INK, width=12)
        # Illustrated desktop with the repository's actual overlay artwork.
        for i in range(3):
            yy = upper+150+i*55
            d.polygon([(left+12, yy+75), (x, yy-43), (left+width-12, yy+42),
                       (left+width-12, lower-15), (left+12, lower-15)], fill=["#7aa7dc","#537ec2","#3e5a95"][i])
        bar = overlay("notch" if mac else "taskbar-dark", 776 if mac else 852)
        slide = round((1-ease(u*1.65))*110)
        if mac:
            pos = upper+10+slide
            d.rounded_rectangle((x-131, upper+6, x+131, upper+70), 22, fill="black")
        else:
            pos = lower-88-bar.height-slide
            d.rounded_rectangle((left+8, lower-88, left+width-8, lower-9), 24, fill="#1a2945")
            d.rectangle((left+10, lower-88, left+width-10, lower-47), fill="#1a2945")
            for j, color in enumerate(["#67afff", "#ffe29d", MINT, RED, PAPER]):
                cx = x+(j-2)*72
                d.rounded_rectangle((cx-19, lower-66, cx+19, lower-28), 8, fill=color)
        img.paste(bar, (x-bar.width//2, pos), bar)
        if mac:
            d.ellipse((x-7, upper+32, x+7, upper+46), fill="#27273a")
    else:
        logo(y-360, 165)
        label("earheart", y-223, 53, RED)
        lines(["Talk to your", "coding agents."], y-38, 129, delay=.14)
        label("Local by default.", y+173, 60, MINT)
        label("github.com/earheart-hq/earheart", y+345, 51, PAPER, "Bold")
    return img


def render(portrait, audio, folder):
    name = "earheart-vertical.mp4" if portrait else "earheart-horizontal.mp4"
    size = "1080x1920" if portrait else "1920x1080"
    cmd = ["ffmpeg", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
           "-s", size, "-r", str(FPS), "-i", "-", "-i", str(audio), "-c:v", "libx264",
           "-threads", "8", "-crf", "16", "-pix_fmt", "yuv420p", "-c:a", "aac",
           "-b:a", "192k", "-movflags", "+faststart", str(folder / name)]
    with subprocess.Popen(cmd, stdin=subprocess.PIPE) as encoder:
        for i in range(FPS * LENGTH):
            encoder.stdin.write(frame(i / FPS, portrait).tobytes())
        encoder.stdin.close()
        if encoder.wait():
            raise RuntimeError(name)
    (folder / name).replace(HERE / name)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=HERE) as tmp:
        folder = Path(tmp)
        audio = folder / "score.wav"
        score(audio)
        for portrait in (False, True):
            render(portrait, audio, folder)
        frame(35, False).save(HERE / "poster.jpg", quality=94)
