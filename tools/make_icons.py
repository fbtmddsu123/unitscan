import asyncio, os, pathlib
from playwright.async_api import async_playwright

ROOT = pathlib.Path("/workspace/projects/unitscan")
SVG = (ROOT / "icon.svg").read_text(encoding="utf-8")

# maskable: 안전 영역(가운데 80%) 안에 들어가도록 배경을 꽉 채우고 도형을 살짝 줄인다
MASKABLE = SVG.replace(
    'viewBox="0 0 512 512"',
    'viewBox="0 0 512 512"'
).replace(
    '<g fill="url(#bars)">',
    '<g fill="url(#bars)" transform="translate(256 246) scale(0.86) translate(-256 -246)">'
).replace(
    '<g transform="translate(96 268)">',
    '<g transform="translate(256 300) scale(0.86) translate(-256 -300)">'
).replace(
    '<g transform="translate(256 430)"',
    '<g transform="translate(256 452) scale(0.86) translate(-256 -452)"'
)

TARGETS = [
    ("icon-192.png", 192, SVG),
    ("icon-512.png", 512, SVG),
    ("icon-180.png", 180, SVG),
    ("icon-maskable-512.png", 512, MASKABLE),
]

HTML = """<!doctype html><html><head><meta charset="utf-8"><style>
html,body{{margin:0;padding:0;background:transparent}}
svg{{display:block;width:{size}px;height:{size}px}}
</style></head><body>{svg}</body></html>"""

async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(args=["--no-sandbox"])
        for name, size, svg in TARGETS:
            page = await browser.new_page(viewport={"width": size, "height": size}, device_scale_factor=1)
            await page.set_content(HTML.format(size=size, svg=svg))
            await page.wait_for_timeout(250)
            out = ROOT / name
            await page.screenshot(path=str(out), omit_background=True)
            await page.close()
            print("wrote", out, out.stat().st_size)
        await browser.close()

asyncio.run(main())
