// End-to-end walk through the proof of concept in a real (headless) browser: a guest's phone and a ranger's console.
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
const step = (t) => console.log("  ok ", t);

// ---- guest signs up with the details form
const guest = await open(`${BASE}?as=guest`, { width: 390, height: 844 });
await guest.fill("#name", "Amina Test");
await guest.fill("#phone", "+254 700 000 123");
await guest.fill("#reg", "kda 123a");
await guest.check('input[name="terms"]');
await guest.screenshot({ path: `${S}/poc_1_form.png` });
await guest.click("text=Save and open the map");
await guest.waitForSelector("text=Your details are saved with Solio", { timeout: 15000 });
step("guest details form saved to the server");

// ---- test drive at 30 km/h so the phone has a position, then a report
await guest.click("text=Test tools");
await guest.click("text=30 km/h");
await guest.click("text=Close");
await guest.waitForSelector(".m-me");
await guest.click("text=Report a problem");
await guest.click("text=Fallen tree");
await guest.waitForSelector("text=Where you are now");
await guest.fill("#note", "Across the whole track");
await guest.click("text=Send the report");
await guest.waitForSelector(".sheet >> text=Sent · reported", { timeout: 10000 });
await guest.click("text=Close");
step("guest report sent, shown as Sent in My reports");

// ---- ranger signs in, sees it, verifies it
const staff = await open(`${BASE}?as=staff`, { width: 1440, height: 900 });
await staff.selectOption("#username", "ranger1");
await staff.fill("#pin", "246810");
await staff.click("text=Sign in");
await staff.waitForSelector("text=Road reports waiting (1)", { timeout: 15000 });
await staff.click("button:has-text('Seen')");
await guest.click("text=My reports");
await guest.waitForSelector(".sheet >> text=Seen by staff", { timeout: 10000 });
await guest.click("text=Close");
await staff.click("button:has-text('Verify')");
await staff.waitForSelector("text=One road section blocked");
await staff.screenshot({ path: `${S}/poc_2_verify.png` });
await staff.click("text=Verify and show to every guest");
await staff.waitForSelector("text=On every guest's map (1)", { timeout: 10000 });
await guest.waitForSelector(".g-banner.strong >> text=Confirmed by Solio: fallen tree", { timeout: 10000 });
await guest.waitForSelector(".m-closed");
await guest.screenshot({ path: `${S}/poc_3_guest_confirmed.png` });
step("ranger marks it seen, then verifies: banner and blocked marker on the guest's phone");

// ---- help alert, taken, on the way, resolved
guest.once("dialog", (d) => d.accept());
await guest.click("text=I need help");
await guest.click(".sheet >> text=Lost");
await guest.waitForSelector("text=Sent to Solio. Waiting for staff.", { timeout: 10000 });
await staff.waitForSelector(".alarm", { timeout: 10000 });
await staff.screenshot({ path: `${S}/poc_4_alarm.png` });
await staff.click("text=I've got it");
await guest.waitForSelector("text=Solio has seen your alert: Test Ranger 1", { timeout: 10000 });
await staff.click("text=Help is on the way");
await guest.waitForSelector("h2 >> text=Help is on the way: Test Ranger 1", { timeout: 10000 });
await guest.screenshot({ path: `${S}/poc_5_help.png` });
staff.once("dialog", (d) => d.accept("Towed out, all fine"));
await staff.click("button:has-text('Resolved')");
await guest.waitForSelector("text=Closed by Solio", { timeout: 10000 });
await guest.click("text=Back to the map");
step("help alert: alarm bar, taken by a named ranger, on the way, closed by staff only");

// ---- no signal: a report waits on the phone, then goes
await guest.click("text=Test tools");
await guest.click("text=Pretend there is no signal");
await guest.click("text=Close");
await guest.click("text=Report a problem");
await guest.click("text=Flood water");
await guest.click("text=Send the report");
await guest.waitForSelector("text=Not sent yet. It goes as soon as there is signal");
await guest.click("text=Close");
await guest.waitForSelector("text=waiting to send");
await guest.screenshot({ path: `${S}/poc_6_offline.png` });
await guest.click("text=Test tools");
await guest.click("text=No signal (pretending)");
await guest.click("text=Close");
await staff.waitForSelector("text=Road reports waiting (1)", { timeout: 15000 });
step("with no signal the report says Not sent yet, and arrives once the signal is back");

// ---- 60 km/h for long enough raises one speed flag; leaving the road raises an off-road flag
await guest.click("text=Test tools");
await guest.click("text=60 km/h");
await guest.click("text=Leave the road");
await guest.click("text=Close");
await staff.click(".tab >> text=Rule flags");
await staff.waitForSelector("text=60 km/h", { timeout: 40000 });
await staff.waitForSelector("text=m off the road", { timeout: 40000 });
await staff.screenshot({ path: `${S}/poc_7_flags.png` });
await staff.click(".tab >> text=Vehicles");
await staff.click(".row >> text=Amina Test");
await staff.waitForSelector("text=today's track");
await staff.waitForTimeout(1500);
await staff.screenshot({ path: `${S}/poc_8_vehicle.png` });
step("speeding and off-road driving are flagged for staff; the vehicle and its track are on the map");
// a flag is marked on the map where it happened, and the mark opens its card
await staff.locator(".m-rule").first().dispatchEvent("click"); // the vehicle is still parked on top of it
await staff.waitForSelector(".tab.on >> text=Rule flags");
await staff.waitForSelector('[id^="c-flag:"]');
await staff.screenshot({ path: `${S}/poc_8b_flag_on_map.png` });
step("a rule flag is marked on the map where it happened; tapping the mark opens its card");

// ---- wall screen and a phone-sized ranger
const wall = await open(`${BASE}?as=staff&seat=2`, { width: 1920, height: 1080 });
await wall.selectOption("#username", "wall");
await wall.fill("#pin", "246810");
await wall.click("text=Sign in");
await wall.waitForSelector("text=Connected");
assert.equal(await wall.locator("button:has-text('Verify')").count(), 0, "the wall screen has no action buttons");
await wall.waitForTimeout(1500);
await wall.screenshot({ path: `${S}/poc_9_wall.png` });
const phone = await open(`${BASE}?as=staff&seat=3`, { width: 390, height: 844 });
await phone.selectOption("#username", "ranger2");
await phone.fill("#pin", "246810");
await phone.click("text=Sign in");
await phone.waitForSelector("text=Road reports waiting");
await phone.waitForTimeout(1500);
await phone.screenshot({ path: `${S}/poc_10_staff_phone.png` });
step("wall screen is view only; the console fits a phone");

await browser.close();
if (errors.length) { console.log("\nconsole errors:\n" + [...new Set(errors)].join("\n")); process.exit(1); }
console.log("\nend to end: all steps passed, no console errors");
