// npm run test:ops — the health check's judgement, without Cloudflare or a database.
import assert from "node:assert/strict";
import { decide, judge } from "./src/index";

const good = { ok: true, dbMb: 70, tickAgeS: 20, roadSegments: 1707, openAlerts: 0 };
assert.deepEqual(judge(good), []);
assert.match(judge(null, "timeout")[0], /did not answer.*timeout/);
assert.match(judge({ ...good, dbMb: 360 })[0], /360 MB of the free plan's 500 MB/);
assert.deepEqual(judge({ ...good, dbMb: 349 }), []);
assert.match(judge({ ...good, tickAgeS: null })[0], /never run/);
assert.match(judge({ ...good, tickAgeS: 600 })[0], /10 min ago/);
assert.match(judge({ ...good, roadSegments: 0 })[0], /road data is not loaded/);
assert.equal(judge({ ...good, dbMb: 400, tickAgeS: 999 }).length, 2);

const t = 1_800_000_000_000;
assert.equal(decide([], null, t), null, "healthy and nothing said before: silence");
assert.match(decide(["x"], null, t)!, /needs attention/, "first failure: say so");
assert.equal(decide(["x"], { text: "x", at: t - 10 * 60_000 }, t), null, "same failure ten minutes on: quiet");
assert.match(decide(["x"], { text: "x", at: t - 61 * 60_000 }, t)!, /needs attention/, "still failing after an hour: again");
assert.match(decide(["y"], { text: "x", at: t - 60_000 }, t)!, /y/, "a different failure: say so at once");
assert.equal(decide([], { text: "x", at: t - 60_000 }, t), "Solio: back to normal.", "recovered: say so once");
assert.equal(decide([], { text: "", at: t - 60_000 }, t), null, "and then silence");
console.log("  ok  health check: judges size, timer, road data and no answer; alerts on change, hourly, and on recovery");
