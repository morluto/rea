import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { VerifierFixture, withVerifierFixture } from "./verifier-fixture.mjs";
import { importVerifierSource } from "./verifier-source-loader.mjs";
import { createVerifierCommands } from "./verify-commands.mjs";

export async function verifyBrowserEvidenceReport(endpoint) {
  const { hostileText, paginatedHtmlBundle } = await importVerifierSource(
    "./browser-evidence-report-fixture.mts",
    import.meta.url,
  );
  const fixture = await VerifierFixture.open({ prefix: "rea-html-browser-" });
  return withVerifierFixture(fixture, async () => {
    const commands = await createVerifierCommands();
    fixture.releaseAfter(() => commands.close());
    const source = join(fixture.path, "bundle.json");
    const output = join(fixture.path, "report.html");
    await writeFile(source, JSON.stringify(paginatedHtmlBundle()));
    const { stdout } = await commands.exec(process.execPath, [
      "scripts/rea.mjs",
      "evidence-html",
      source,
      output,
      "--json",
    ]);
    const receipt = JSON.parse(stdout);
    assert.equal(receipt.records, 28);
    assert.equal(receipt.unknowns, 2);
    const browser = await chromium.connectOverCDP(endpoint);
    let context;
    fixture.releaseAfter(() => context?.close());
    fixture.releaseAfter(() => browser.close());
    context = await browser.newContext({ offline: true, colorScheme: "light" });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    const url = pathToFileURL(output).href;
    const failures = [];
    page.on("request", (request) => {
      if (request.url() !== url) failures.push(request.url());
    });
    page.on("pageerror", (error) => failures.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") failures.push(message.text());
    });
    await page.goto(url);
    const detail = page.locator("article");
    await page.getByRole("button", { name: "Next page" }).click();
    assert.equal(await page.getByRole("status").innerText(), "26–28 of 28");
    await page.getByLabel("Confidence").selectOption("derived");
    const text = await detail.innerText();
    assert.ok(text.includes(JSON.stringify(hostileText)));
    assert.equal(await page.locator("img").count(), 0);
    assert.match(text, /Missing from bundle/u);
    await detail.locator(".jump").click();
    assert.match(await detail.locator(".jump").textContent(), /summarize/u);
    await page.getByText("Return to selection").click();
    assert.equal(await detail.locator("h2").innerText(), "summarize");
    await page.getByRole("button", { name: "Reset" }).click();
    await page.getByLabel("Subject", { exact: true }).selectOption({
      label: await page
        .locator("#subject option")
        .filter({ hasText: "example.json" })
        .innerText(),
    });
    assert.equal(await page.getByRole("status").innerText(), "1–1 of 1");
    await page.getByRole("searchbox").fill("impossible-match");
    await page.getByText("No matches", { exact: true }).waitFor();
    await page.getByRole("searchbox").fill("INVALID.TEST");
    await detail.getByText("summarize", { exact: true }).waitFor();
    await page.getByRole("button", { name: /Questions/u }).click();
    assert.equal(await page.getByRole("status").innerText(), "1–1 of 1");
    assert.equal(await detail.locator(".badge").textContent(), "investigating");
    await detail.getByText("Revision history").click();
    await detail
      .locator("pre")
      .filter({ hasText: /"revision": 1/u })
      .waitFor();
    await page.getByRole("button", { name: "Dark mode" }).click();
    assert.equal(await page.locator("html").getAttribute("class"), "dark");
    assert.deepEqual(failures, []);
    return {
      records: receipt.records,
      revisions: receipt.unknowns,
      offline: true,
    };
  });
}
