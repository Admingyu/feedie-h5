import { expect, test } from "@playwright/test";

// 运行示例：npm run test:runtime -- tests/language.spec.ts
test.use({ locale: "zh-TW" });

test("follows browser language until a manual choice is saved", async ({ page }) => {
  await page.goto("/h5.html?demo=1");
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await page.getByRole("button", { name: "打开设置" }).click();
  await page.getByRole("combobox", { name: "语言" }).selectOption("en");
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Enter fullscreen" })).toBeVisible();
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.getByRole("button", { name: "Open settings" }).click();
  await expect(page.getByRole("combobox", { name: "Language" })).toHaveValue("en");
  await page.getByRole("combobox", { name: "Language" }).selectOption("auto");
  await expect(page.getByRole("heading", { name: "设置" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "打开设置" })).toBeVisible();

  // 自动模式会响应浏览器语言变更，手动模式优先于后续变更。
  await page.evaluate(() => {
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["fr-FR", "en-GB", "zh-TW"] });
    window.dispatchEvent(new Event("languagechange"));
  });
  await page.getByRole("button", { name: "Open settings" }).click();
  await page.getByRole("combobox", { name: "Language" }).selectOption("zh-CN");
  await expect(page.getByRole("heading", { name: "设置" })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("languagechange")));
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
});

test("uses English for unsupported languages and keeps the landscape slider visible", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "languages", { value: ["fr-FR"] }));
  await page.setViewportSize({ width: 320, height: 667 });
  await page.goto("/h5.html?demo=1");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const headerFits = await page.locator(".home-header").evaluate(header => {
    const brand = header.querySelector(".brand")!.getBoundingClientRect();
    const today = header.querySelector(".today")!.getBoundingClientRect();
    return brand.right <= today.left;
  });
  expect(headerFits).toBe(true);
  await page.setViewportSize({ width: 844, height: 390 });
  const slider = page.getByRole("button", { name: "Slide right or press Enter to log the feed" });
  await expect(slider).toBeInViewport({ ratio: 1 });
  await slider.press("Enter");
  await expect(page.getByText("Feed logged")).toBeVisible();
  await page.getByRole("button", { name: "View feed records" }).click();
  await expect(page.getByRole("heading", { name: "Feed records" })).toBeVisible();
  await page.getByRole("button", { name: "Add entry" }).click();
  await expect(page.getByRole("dialog", { name: "Add feed record" })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Date" })).toBeVisible();
});
