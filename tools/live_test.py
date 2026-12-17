import asyncio, os
from playwright.async_api import async_playwright

OUT = "/workspace/downloads/2026-12-17-unitscan"
os.makedirs(OUT, exist_ok=True)
BASE = "https://unitscan.vercel.app/"
TAG = "/workspace/tool-results/unitscan-sample-tag.jpg"


async def main():
    results = {}
    async with async_playwright() as p:
        browser = await p.chromium.launch(args=["--no-sandbox"])
        ctx = await browser.new_context(
            viewport={"width": 390, "height": 844},
            device_scale_factor=3,
            is_mobile=True,
            has_touch=True,
            locale="ko-KR",
            user_agent=("Mozilla/5.0 (Linux; Android 14; SM-S911N) AppleWebKit/537.36 "
                        "(KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36"),
        )
        page = await ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))

        # 1) 일반 방문자 홈 — 관리자 UI 숨김
        await page.goto(BASE + "?admin=0&t=live1", wait_until="networkidle", timeout=60000)
        await page.wait_for_timeout(900)
        results["customer_admin_hidden"] = await page.locator("#adminPanel").is_hidden()
        results["customer_mode"] = await page.evaluate("document.documentElement.getAttribute('data-mode')")
        results["sw_controller"] = await page.evaluate("!!navigator.serviceWorker.controller")
        await page.screenshot(path=f"{OUT}/01-home-390x844.png")

        # 2) 샘플 4종 단가 계산 + 2개 비교
        samples = [
            ("파스타소스 1+1", "sauce"),
            ("대용량 세제", "detergent"),
            ("삼겹살 100g", "pork"),
            ("생수 2L 12병", "water"),
        ]
        for idx, (label, key) in enumerate(samples, start=1):
            await page.get_by_role("button", name=label).click()
            await page.wait_for_timeout(450)
            a = await page.locator("#resultA .pc-unit-price").inner_text()
            b = await page.locator("#resultB .pc-unit-price").inner_text()
            v = await page.locator("#verdictValue").inner_text()
            verdict_visible = await page.locator("#verdict").is_visible()
            results[f"sample_{key}"] = {"A": a, "B": b, "verdict": v.replace("\n", " "), "visible": verdict_visible}
            if idx == 2:
                await page.locator("#compareSection").scroll_into_view_if_needed()
                await page.wait_for_timeout(300)
                await page.screenshot(path=f"{OUT}/02-compare-detergent-390x844.png")

        # 3) AI 사진 스캔 — 합성 가격표 사진 업로드
        await page.goto(BASE + "?admin=0&t=live2", wait_until="networkidle", timeout=60000)
        await page.wait_for_timeout(700)
        await page.set_input_files("#fileAlbum", TAG)
        for _ in range(60):
            st = await page.locator("#scanStatus").inner_text() if await page.locator("#scanStatus").is_visible() else ""
            if "읽었어요" in st or "못 읽" in st or "실패" in st or "오류" in st:
                break
            await page.wait_for_timeout(700)
        results["scan_status"] = st
        results["scan_A_name"] = await page.input_value("#nameA")
        results["scan_A_price"] = await page.input_value("#priceA")
        results["scan_A_amount"] = await page.input_value("#amountA") + await page.input_value("#unitA")
        results["scan_B_name"] = await page.input_value("#nameB")
        await page.wait_for_timeout(600)
        await page.screenshot(path=f"{OUT}/03-ai-scan-result-390x844.png")

        # 4) 관리자 모드
        await page.goto(BASE + "?admin=1&t=live3", wait_until="networkidle", timeout=60000)
        await page.wait_for_timeout(800)
        results["admin_mode"] = await page.evaluate("document.documentElement.getAttribute('data-mode')")
        results["admin_panel_visible"] = await page.locator("#adminPanel").is_visible()
        results["admin_ls"] = await page.evaluate("localStorage.getItem('unitscan.admin')")
        # AI 연결 확인
        await page.get_by_role("button", name="연결 확인").click()
        await page.wait_for_timeout(2500)
        results["ai_state"] = await page.locator("#aiState").inner_text()
        await page.locator("#adminPanel").scroll_into_view_if_needed()
        await page.wait_for_timeout(300)
        await page.screenshot(path=f"{OUT}/04-admin-mode-390x844.png")

        # 5) 공유 링크 생성 → 방문자 화면
        await page.fill("#adminName", "서울우유 900ml 1+1")
        await page.fill("#adminPrice", "3480")
        await page.fill("#adminLink", "https://link.coupang.com/a/unitscan-test")
        await page.fill("#adminNote", "마트 1+1이 100ml당 가장 저렴")
        await page.get_by_role("button", name="공유 링크 만들기").click()
        await page.wait_for_timeout(400)
        share = await page.locator("#shareOut").inner_text()
        results["share_url"] = share
        # 방문자 전용 새 브라우저 컨텍스트(관리자 저장 없는 상태)
        visitor = await browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=3, is_mobile=True, has_touch=True, locale="ko-KR")
        vpage = await visitor.new_page()
        await vpage.goto(share + "&t=live4", wait_until="networkidle", timeout=60000)
        await vpage.wait_for_timeout(800)
        results["promo_visible"] = await vpage.locator("#promoCard").is_visible()
        results["promo_name"] = await vpage.locator("#promoName").inner_text()
        results["promo_buy"] = await vpage.get_attribute("#promoBuy", "href")
        results["promo_admin_hidden"] = await vpage.locator("#adminPanel").is_hidden()
        results["visitor_mode"] = await vpage.evaluate("document.documentElement.getAttribute('data-mode')")
        await vpage.screenshot(path=f"{OUT}/05-share-card-390x844.png")
        await visitor.close()

        # 6) 데스크톱 뷰
        desk = await browser.new_context(viewport={"width": 1280, "height": 900}, locale="ko-KR")
        dpage = await desk.new_page()
        await dpage.goto(BASE + "?t=live5", wait_until="networkidle", timeout=60000)
        await dpage.wait_for_timeout(600)
        await dpage.get_by_role("button", name="파스타소스 1+1").click()
        await dpage.wait_for_timeout(600)
        await dpage.screenshot(path=f"{OUT}/06-desktop-1280x900.png")

        results["page_errors"] = errors
        await browser.close()

    for k, v in results.items():
        print(f"{k}: {v}")


asyncio.run(main())
