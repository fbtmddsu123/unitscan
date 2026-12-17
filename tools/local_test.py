import asyncio, sys
from playwright.async_api import async_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8765/"
OUT = "/workspace/tool-results/unitscan-local"

async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(args=["--no-sandbox"])
        ctx = await browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale="ko-KR")
        page = await ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("console", lambda m: errors.append("console:" + m.text) if m.type == "error" else None)
        await page.goto(BASE, wait_until="domcontentloaded")
        await page.wait_for_timeout(600)

        admin_panel_visible = await page.locator("#adminPanel").is_visible()
        print("customer adminPanel visible:", admin_panel_visible)
        print("data-mode:", await page.evaluate("document.documentElement.getAttribute('data-mode')"))

        # 샘플 클릭 → 단가 계산
        await page.get_by_role("button", name="파스타소스 1+1").click()
        await page.wait_for_timeout(400)
        for side in ["A", "B"]:
            print(side, "unit:", await page.locator(f"#result{side} .pc-unit-price").inner_text())
            print(side, "sub :", await page.locator(f"#result{side} .pc-sub").inner_text())
        print("verdict:", (await page.locator("#verdictLabel").inner_text()), (await page.locator("#verdictValue").inner_text()))
        print("note:", await page.locator("#verdictNote").inner_text())

        # 직접 입력으로 새 값 (2+1, 묶음)
        await page.fill("#priceA", "9900")
        await page.fill("#amountA", "3")
        await page.select_option("#unitA", "L")
        await page.select_option("#promoA", "2+1")
        await page.fill("#priceB", "12000")
        await page.fill("#amountB", "4")
        await page.select_option("#unitB", "L")
        await page.wait_for_timeout(300)
        print("2+1 A:", await page.locator("#resultA .pc-unit-price").inner_text(), "|", await page.locator("#resultA .pc-sub").inner_text())

        # 단위 불일치
        await page.select_option("#unitB", "ea")
        await page.wait_for_timeout(200)
        print("mismatch verdict hidden:", await page.locator("#verdict").is_hidden(), "|", await page.locator("#compareHint").inner_text())

        # 텍스트 파서
        await page.fill("#pasteBox", "서울우유 1L 3,200원 1+1\n계란 30구 8,900원")
        await page.get_by_role("button", name="텍스트로 채우기").click()
        await page.wait_for_timeout(300)
        print("paste A name:", await page.input_value("#nameA"), "| price:", await page.input_value("#priceA"), "| amount:", await page.input_value("#amountA"), await page.input_value("#unitA"), "| promo:", await page.input_value("#promoA"))
        print("paste B name:", await page.input_value("#nameB"), "| price:", await page.input_value("#priceB"), "| amount:", await page.input_value("#amountB"), await page.input_value("#unitB"))

        # 쿠팡/네이버 링크
        print("coupang A href:", await page.get_attribute("#coupangA", "href"))
        print("naver A href:", await page.get_attribute("#naverA", "href"))

        await page.screenshot(path=OUT + "/local-home-390x844.png", full_page=False)

        # 관리자 모드
        await page.goto(BASE + "?admin=1", wait_until="domcontentloaded")
        await page.wait_for_timeout(500)
        print("admin data-mode:", await page.evaluate("document.documentElement.getAttribute('data-mode')"))
        print("admin panel visible:", await page.locator("#adminPanel").is_visible())
        # 공유 링크 생성
        await page.fill("#adminName", "파스타소스 500g 1+1")
        await page.fill("#adminPrice", "4980")
        await page.fill("#adminLink", "https://link.coupang.com/a/test123")
        await page.get_by_role("button", name="공유 링크 만들기").click()
        await page.wait_for_timeout(300)
        share = await page.locator("#shareOut").inner_text()
        print("share:", share)
        await page.screenshot(path=OUT + "/local-admin-390x844.png")

        # 공유 링크 방문자 화면
        await page.goto(share, wait_until="domcontentloaded")
        await page.wait_for_timeout(500)
        print("promo visible:", await page.locator("#promoCard").is_visible(), "|", await page.locator("#promoName").inner_text(), "|", await page.locator("#promoPrice").inner_text(), "|", await page.get_attribute("#promoBuy", "href"))

        # 잘못된 간편링크 검증
        await page.goto(BASE + "?admin=1", wait_until="domcontentloaded")
        await page.fill("#adminName", "테스트")
        await page.fill("#adminLink", "https://example.com/a/1")
        await page.get_by_role("button", name="공유 링크 만들기").click()
        await page.wait_for_timeout(200)
        print("warn visible:", await page.locator("#shareWarn").is_visible())

        print("PAGE ERRORS:", errors)
        await browser.close()

asyncio.run(main())
