"""Bake a single low-resolution smoke texture. No shaders or timers at runtime."""

import math
from pathlib import Path
from random import Random

from PIL import Image


def render(width=960, height=540):
    random = Random(7331)
    layers = []
    for scale in (5, 10, 20, 40, 80, 160, 320):
        noise = Image.frombytes('L', (scale * 2, scale), random.randbytes(2 * scale**2))
        layers.append(noise.resize((width, height), Image.Resampling.BICUBIC).tobytes())
    pixels = bytearray(width * height)
    for i in range(len(pixels)):
        y, x = divmod(i, width)
        u, v = x / width, y / height
        a, b, c, d, e, f, g = ((layer[i] - 128) / 128 for layer in layers)
        turbulence = a * .48 + b * .25 + c * .13 + d * .07 + e * .035 + f * .02 + g * .01
        t = v + turbulence * .24 + .065 * math.sin(9 * u + 2 * b + a)
        wisp = .76 - u * .65 + .13 * math.sin(8 * u + .5)
        z = t - wisp
        density = math.exp(-16 * z**2) * (.44 + .28 * b + .17 * c + .08 * d)
        for j in range(4):
            ribbon = z + .075 * math.sin(3 * a + 5 * u + 1.4 * j + b) + .032 * j
            density += .15 * math.exp(-abs(ribbon) * (35 + 17 * j))
        density += .23 * math.exp(-12 * (t - .9 + .18 * math.cos(10 * u))**2) * (1 + a)
        fade = .35 + .65 * (abs(2 * u - 1) ** 1.3)
        pixels[i] = max(0, min(255, int(240 * density * fade)))
    return Image.frombytes('L', (width, height), bytes(pixels))


if __name__ == '__main__':
    target = Path(__file__).resolve().parents[1] / 'src/chrome/browser/resources/cloud_home/mist.webp'
    target.parent.mkdir(exist_ok=True)
    render().save(target, format='WEBP', method=6, quality=87)
    print(target, target.stat().st_size)
