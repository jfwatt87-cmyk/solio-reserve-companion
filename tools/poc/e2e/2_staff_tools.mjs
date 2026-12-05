// Second walk-through: the staff-side tools and the smaller guest features. Run after poc_e2e.mjs, same server.
import assert from "node:assert";
import os from "node:os";
import { createRequire } from "node:module";
const require = createRequire(process.env.PLAYWRIGHT_DIR ?? "/Users/jameswattwork/.npm/_npx/8399c221d38f6d1b/node_modules/");
const pw = require("playwright");
const S = process.env.SHOTS ?? os.tmpdir(); // where the screenshots go
const BASE = `http://localhost:${process.env.POC_WEB ?? 5300}/poc.html`;
const browser = await pw.chromium.launch();
const errors = [];
const open = async (url, viewport) => {
  const page = await (await browser.newContext({ viewport })).newPage();
  page.on("console", (m) => { if (m.type() === "error") errors.push(`${url}: ${m.text()}`); });
  page.on("pageerror", (e) => errors.push(`${url}: ${e.message}`));
  await page.goto(url);
  return page;
};
const signIn = async (page, who) => { await page.selectOption("#username", who); await page.fill("#pin", "246810"); await page.click("text=Sign in"); await page.waitForSelector("text=Connected"); };
const step = (t) => console.log("  ok ", t);

const manager = await open(`${BASE}?as=staff`, { width: 1440, height: 900 });
await signIn(manager, "manager");
await manager.click(".tab >> text=Settings");
await manager.fill("#sphone", "+254 700 000 999");
await manager.click("button:has-text('Save')");

const guest = await open(`${BASE}?as=guest`, { width: 390, height: 844 });
await guest.fill("#name", "Baraka Test"); await guest.fill("#phone", "+254 700 000 456"); await guest.fill("#reg", "KDB 456B");
await guest.check('input[value="on"][name="terms"], input[name="terms"]');
await guest.click("text=Save and open the map");
await guest.waitForSelector("text=Your details are saved with Solio");
await guest.click("text=Test tools"); await guest.click("text=30 km/h"); await guest.click("text=Close");
await guest.waitForSelector(".m-me");

// a place by road, going round the block verified in the first walk-through
await guest.locator(".p-mark", { hasText: "Rhino Gate" }).click();
await guest.waitForSelector("text=by road");
console.log("     ", await guest.locator(".sheet p").first().innerText());
await guest.click("text=Close");
step("guest: distance by road to a place");

// "it's gone now" is a note for staff, never a clearance
await guest.locator(".m-closed").first().click();
await guest.click("text=It's gone now");
await manager.click(".tab >> text=Now");
await manager.waitForSelector("text=1 guest says this is clear now", { timeout: 10000 });
assert.equal(await guest.locator(".m-closed").count(), 1, "still on the guest's map");
manager.once("dialog", (d) => d.accept(""));
await manager.click(".card button:has-text('Clear')");
await guest.waitForSelector(".g-banner >> text=cleared", { timeout: 10000 });
assert.equal(await guest.locator(".m-closed").count(), 0);
step("guest says it is gone: staff are told; only the staff Clear removes it, and the guest is told");

// staff file a report themselves: an area block, with the cut-off warning worked out before they confirm
await manager.click("text=File a road report");
await manager.click("text=Whole map"); await manager.waitForTimeout(600); // the map was on the last card touched, with its marks under the click
const box = await manager.locator(".ops-map").boundingBox();
await manager.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.45);
await manager.click("label:has-text('Area blocked')");
await manager.waitForSelector("text=road sections blocked");
console.log("     ", await manager.locator(".composer.card .note").first().innerText());
await manager.screenshot({ path: `${S}/poc_11_area.png` });
await manager.click("text=File it, already verified");
await manager.waitForSelector("text=On every guest's map (1)", { timeout: 10000 });
await guest.waitForSelector(".g-banner.strong >> text=Confirmed by Solio", { timeout: 10000 });
await guest.locator(".p-mark", { hasText: "Rhino Gate" }).click();
await guest.waitForSelector(".sheet h2 >> text=Rhino Gate");
console.log("     ", await guest.locator(".sheet p").first().innerText());
await guest.screenshot({ path: `${S}/poc_12_guest_area.png` });
await guest.click("text=Close");
await manager.click("button:has-text('Change effect')");
await manager.click("label:has-text('Take care')");
await manager.click("button:has-text('Change')");
await manager.waitForSelector(".badge >> text=Take care", { timeout: 10000 });
step("staff file an area block, with the cut-off warning first; the effect can be changed without clearing");

// a help call logged by staff, a practice alert, a hand-over
await manager.click("text=Log a help call");
await manager.fill("#lparty", "Caller on the radio"); await manager.fill("#lnote", "Flat tyre near the dam");
await manager.click("text=Log it. It is mine");
await manager.waitForSelector("text=logged by Test Manager", { timeout: 10000 });
await manager.selectOption("select[aria-label='Pass to']", { label: "Test Ranger 1" });
await manager.waitForSelector(".badge >> text=Taken · Test Ranger 1", { timeout: 10000 });
await manager.click(".tab >> text=Settings");
await manager.click("text=Send a practice alert");
await manager.waitForSelector(".alarm >> text=PRACTICE", { timeout: 10000 });
await manager.click(".tab >> text=Now");
await manager.waitForSelector("text=Rang on:");
await manager.screenshot({ path: `${S}/poc_13_now.png`, fullPage: false });
step("help call logged by staff and passed on; practice alert shows whose phone rang");

// guest's help screen now has Solio's number and the text-message fallback
guest.once("dialog", (d) => d.accept());
await guest.click("text=I need help"); await guest.click(".sheet >> text=Someone is hurt");
await guest.waitForSelector("a:has-text('Call Solio · +254 700 000 999')");
assert((await guest.locator("a:has-text('Send as a text message')").getAttribute("href")).startsWith("sms:+254700000999?&body=Solio%20help"));
await manager.waitForSelector("text=Someone is hurt: sent to every manager at once", { state: "attached", timeout: 10000 });
step("someone is hurt: managers at once; the guest gets a Call button and a ready-written text message");

// check-in list: add by hand, mute, mark as left; day lists render
await manager.click(".tab >> text=Check-in");
await manager.fill("#aname", "Walk-in party"); await manager.fill("#areg", "KDC 789C");
await manager.click("button:has-text('Add')");
await manager.waitForSelector("text=Entered by hand at the desk", { timeout: 10000 });
await manager.screenshot({ path: `${S}/poc_14_checkin.png` });
await manager.click(".tab >> text=Day lists");
await manager.waitForSelector("text=The day cannot be closed with a help alert open");
await manager.click(".tab >> text=History");
assert((await manager.locator(".evs li").count()) > 10);
step("check-in list with a party added by hand; day lists and history");

await browser.close();
if (errors.length) { console.log("\nconsole errors:\n" + [...new Set(errors)].join("\n")); process.exit(1); }
console.log("\nsecond walk-through: all steps passed, no console errors");
