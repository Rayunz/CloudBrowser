"""Rebuild CloudBrowser's Windows and WebUI resources (Pillow, resvg-py)."""

from io import BytesIO
import os
from pathlib import Path
import re
import struct
import sys

from PIL import Image, ImageDraw, ImageFont
import resvg_py


ROOT = Path(__file__).resolve().parent
SRC = ROOT.parent / 'src'
THEME = SRC / 'chrome/app/theme'
BRAND = THEME / 'chromium'
WEBUI = SRC / 'ui/webui/resources'
EXT = ROOT / 'extension/icons'
COLOR = (BRAND / 'product_logo.svg').read_text(encoding='utf-8')
WHITE = (WEBUI / 'images/chrome_logo_dark.svg').read_text(encoding='utf-8')
sys.path.insert(0, str(SRC / 'tools/resources'))
import ico_tools


def write(path, data):
    # Don't invalidate Ninja targets when regenerating identical resources.
    if not path.exists() or path.read_bytes() != data:
        path.write_bytes(data)


def png(image):
    stream = BytesIO()
    image.save(stream, 'PNG', optimize=True)
    return stream.getvalue()


def render(svg, size):
    data = resvg_py.svg_to_bytes(svg_string=svg, width=size * 4,
                                height=size * 4, skip_system_fonts=True)
    return Image.open(BytesIO(data)).convert('RGBA').resize(
        (size, size), Image.Resampling.LANCZOS)


def mark(size, white=False):
    svg = WHITE if white else COLOR
    # Thicken small marks, leaving enough room for the dot and round caps.
    if size <= 48 and not white:
        stroke = 24 if size <= 20 else 20 if size <= 32 else 17
        svg = svg.replace('stroke-width="14"', f'stroke-width="{stroke}"')
        svg = svg.replace('0 0 256 256', '-6 -6 268 268')
        if size <= 20:
            svg = svg.replace('M117 ', 'M103 ').replace('H185M150', 'H197M149')
    return render(svg, size)


def label(text, size, color):
    font = ImageFont.truetype(str(Path(os.environ['WINDIR']) / 'Fonts/seguisb.ttf'),
                              size)
    left, top, right, bottom = font.getbbox(text)
    image = Image.new('RGBA', (right - left, bottom - top))
    ImageDraw.Draw(image).text((-left, -top), text, fill=color, font=font)
    return image


def wordmark(width, height, white):
    out = Image.new('RGBA', (width * 4, height * 4))
    out.alpha_composite(mark(out.height, white))
    left = round(out.height * 1.14)
    name = label('CloudBrowser', round((out.width - left) / 6.35),
                 '#ffffff' if white else '#354259')
    out.alpha_composite(name, (left, (out.height - name.height) // 2))
    return out.resize((width, height), Image.Resampling.LANCZOS)


def document(size, pdf):
    page = render('''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
      <defs><linearGradient id="paper" x2="0" y2="1">
        <stop stop-color="#fff"/><stop offset="1" stop-color="#eaf2ff"/>
      </linearGradient></defs>
      <path d="M46 9H158L222 73V235Q222 247 210 247H46Q34 247 34 235V21Q34 9 46 9Z"
            fill="url(#paper)" stroke="#9bacc5" stroke-width="6" stroke-linejoin="round"/>
      <path d="M156 10V62Q156 75 169 75H221" fill="#c7d9f3" stroke="#9bacc5"
            stroke-width="5" stroke-linejoin="round"/>
    </svg>''', 256)
    page.alpha_composite(mark(166), (45, 34 if pdf else 60))
    if pdf:
        ImageDraw.Draw(page).rounded_rectangle((78, 165, 240, 231), 10, '#ce3345')
        if size > 16:
            text = label('PDF', 53, '#ffffff')
            page.alpha_composite(text, (159 - text.width // 2, 198 - text.height // 2))
    return page.resize((size, size), Image.Resampling.LANCZOS)


def bitmap(image, depth):
    # Windows DIBs are bottom-up. The second half of the height is the AND mask.
    size = image.width
    image = image.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
    if depth == 8:
        alpha = image.getchannel('A').point(lambda a: 255 if a >= 128 else 0)
        image = Image.composite(image, Image.new('RGBA', image.size), alpha)
        indexed = image.convert('RGB').quantize(colors=256, dither=Image.Dither.NONE)
        palette = bytes(indexed.getpalette('BGR')).ljust(768, b'\0')
        colors = b''.join(palette[i:i + 3] + b'\0' for i in range(0, 768, 3))
        pixels = colors + indexed.tobytes()
    else:
        pixels = image.tobytes('raw', 'BGRA')
    mask = ico_tools.ComputeANDMaskFromAlpha(image.tobytes(), size, size)
    header = struct.pack('<IiiHHIIiiII', 40, size, size * 2, 1, depth, 0, 0,
                         0, 0, 0, 0)
    return header + pixels + mask


def windows_icon(path, draw):
    entries = [(256, 32, png(draw(256)))]
    for size in (48, 32, 16):
        image = draw(size)
        for depth in (8, 32):
            entries.append((size, depth, bitmap(image, depth)))
    directory = struct.pack('<HHH', 0, 1, len(entries))
    offset = 6 + 16 * len(entries)
    for size, depth, data in entries:
        directory += struct.pack('<BBBBHHII', size % 256, size % 256, 0, 0,
                                 1, depth, len(data), offset)
        offset += len(data)
    write(path, directory + b''.join(entry[2] for entry in entries))
    with path.open('rb') as file:
        errors = list(ico_tools.LintIcoFile(file))
        if errors:
            raise ValueError(f'{path}: {errors}')


def store_svg():
    cloud = COLOR.replace('<svg ', '<svg x="36.5" y="69.5" width="183" height="183" ')
    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 256 256">
      <path fill="#d9e2ef" fill-rule="evenodd" d="M10 24H246V216Q246 234 228 234H28Q10 234 10 216Z
          M100 45a11 11 0 0 0 0 22h56a11 11 0 0 0 0-22Z"/>
      <path fill="#f3f6fc" d="M10 88H246V216Q246 234 228 234H28Q10 234 10 216Z"/>
      {cloud.strip()}
</svg>
'''


def inline_webui_icons():
    # These icon sets embed the product glyph directly instead of loading an SVG.
    glyph = WHITE.split('>', 1)[1].split('</svg>')[0].replace('#fff', 'currentColor')
    glyph = ' '.join(glyph.split()).replace('/>', '></path>')
    for path, expected in (
        (WEBUI / 'cr_elements/icons.html.ts', 2),
        (SRC / 'chrome/browser/resources/settings/icons.html.ts', 2),
        (SRC / 'chrome/browser/resources/webui_browser/icons.html.ts', 2),
        (SRC / 'chrome/browser/resources/webui_toolbar/icons.ts', 1),
    ):
        text = path.read_bytes().decode('utf-8')
        text, count = re.subn(
            r'<g id="(chrome[-_]product)"[^>]*>\s*<path [^>]*>\s*(?:</path>\s*)?</g>',
            rf'<g id="\1" viewBox="0 0 256 256" fill="none">{glyph}</g>', text)
        if count != expected:
            raise ValueError(f'Unexpected product icon count in {path}: {count}')
        write(path, text.encode('utf-8'))


def web_assets():
    inline_webui_icons()
    write(SRC / 'chrome/browser/resources/side_panel/customize_chrome/icons/chrome_web_store.svg',
          store_svg().encode())
    write(EXT / 'cloud.svg', COLOR.encode())
    write(EXT / 'cloud-white.svg', WHITE.encode())
    animation = '''  <style>
    #night { display: none; }
    @media (prefers-color-scheme: dark) {
      #day { display: none; }
      #night { display: inline; }
    }
    @media (prefers-reduced-motion: no-preference) {
      path { animation: reveal 360ms cubic-bezier(.2,0,.4,1); }
      @keyframes reveal { from { opacity: 0; transform: translateY(12px); } }
    }
  </style>
'''
    # The intro layout renders the animated asset at twice the logo's size.
    padded = COLOR.replace('0 0 256 256', '-128 -128 512 512')
    padded = padded.replace('  <defs>', animation + '  <defs>')
    padded = padded.replace('<path ', '<path id="day" ')
    night = WHITE.split('>', 1)[1].split('</svg>')[0].strip()
    night = night.replace('<path ', '<path id="night" ')
    write(BRAND / 'product_logo_animation.svg',
          padded.replace('</svg>', f'  {night}\n</svg>').encode())
    mask = WHITE.replace('#fff', '#000').replace('="24"', '="16"')
    for suffix in ('', '_old'):
        write(WEBUI / f'cr_components/searchbox/icons/chrome_product_cr23{suffix}.svg',
              mask.encode())

    # Preserve the wallpaper and taskbar in the default browser illustration.
    path = SRC / 'chrome/browser/resources/intro/images/refresh_showcase_illustration_chromium.png'
    with Image.open(path) as source:
        scene = source.convert('RGBA')
    ImageDraw.Draw(scene).rounded_rectangle((264, 460, 535, 735), 65, '#f4f8ff')
    scene.alpha_composite(mark(224), (288, 486))
    write(path, png(scene))


def main():
    web_assets()
    for source, destination in (
        ('chrome/app/vector_icons/browser_logo_old.icon',
         'chrome/app/vector_icons/chrome_product.icon'),
        ('components/vector_icons/chromium/product.icon',
         'components/omnibox/browser/vector_icons/chrome_product.icon'),
    ):
        # The two sets of Views icons use distinct 16 and 24 DIP grids.
        path = SRC / destination
        header = path.read_text().split('CANVAS_DIMENSIONS')[0]
        commands = (SRC / source).read_text().split('CANVAS_DIMENSIONS')[1]
        write(path, (header + 'CANVAS_DIMENSIONS' + commands).encode())

    for size in (16, 24, 48, 64, 128, 256):
        write(BRAND / f'product_logo_{size}.png', png(mark(size)))
    write(BRAND / 'product_logo_22_mono.png',
          png(render(WHITE.replace('#fff', '#121212'), 22)))
    for size in (16, 32, 48, 128):
        write(EXT / f'cloudbrowser-{size}.png', png(mark(size)))
    for scale in (1, 2):
        subdir = f'default_{scale}00_percent/chromium'
        app = THEME / subdir
        shared = SRC / 'components/resources' / subdir
        for size in (16, 32):
            write(app / f'product_logo_{size}.png', png(mark(size * scale)))
        write(shared / 'favicon_product.png', png(mark(16 * scale)))
        for white in (False, True):
            suffix = '_white' if white else ''
            write(app / f'product_logo_name_22{suffix}.png',
                  png(wordmark(97 * scale, 22 * scale, white)))
            write(shared / f'product_logo{suffix}.png',
                  png(wordmark(171 * scale, 32 * scale, white)))
        for size in (16, 32, 256):
            suffix = f'_{size}' if size != 256 else ''
            write(app / f'webstore_icon{suffix}.png', png(render(store_svg(), size * scale)))

    win = BRAND / 'win'
    windows_icon(win / 'chromium.ico', mark)
    windows_icon(win / 'chromium_doc.ico', lambda size: document(size, False))
    windows_icon(win / 'chromium_pdf.ico', lambda size: document(size, True))
    for name, size, width in (('Logo', 600, 264), ('SmallLogo', 176, 130)):
        tile = Image.new('RGBA', (size, size))
        tile.alpha_composite(mark(width), ((size - width) // 2,) * 2)
        write(win / f'tiles/{name}.png', png(tile))


if __name__ == '__main__':
    main()
