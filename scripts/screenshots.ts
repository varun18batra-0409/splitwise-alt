// Takes phone-sized screenshots of every screen (used by the GitHub check so
// the design can be reviewed). Needs the app running on :3000 and .demo.json.
import "./test-db-guard"; // first on purpose: refuses to run against the live database (OB-10)
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { chromium, webkit, type Page } from "playwright";
import { SESSION_COOKIE, encodeSession } from "../src/lib/session";
import { guessCategory } from "../src/lib/categories";

import { base, hosted, signInOnTestCopy, withBypass } from "./hosted";
import { assertMomentPhotosDecoded, realPhotos } from "./moment-shots";
const demo = JSON.parse(readFileSync(".demo.json", "utf8"));
// SHOT_ENGINE=webkit: the same screens in Safari's engine (iPhone), saved to screenshots/ios.
// SHOT_ENGINE=desktop: the same screens on a 1440×900 desktop (Chromium, no touch), saved to screenshots/desktop.
const ios = process.env.SHOT_ENGINE === "webkit";
const desktop = process.env.SHOT_ENGINE === "desktop";
const out = ios ? "screenshots/ios" : desktop ? "screenshots/desktop" : "screenshots";
const screen = desktop ? { width: 1440, height: 900 } : { width: 390, height: 844 };
mkdirSync(out, { recursive: true });

// A page screenshot. The browser can't save a picture taller than 32767 device pixels, so a very long page (a phone at 2x, like the guide)
// is saved in parts of at most 16000 pixels (the browser's drawing limit is 16384, and a part cut at 30000 stopped there with the rest of the
// page missing): name.png when it fits, otherwise name-part1.png, name-part2.png, ... until the end of the page. Short pages are unchanged.
const MAX_SHOT_PX = 16000;
// A page taller than 8000 pixels is also saved in review parts of 4000 pixels each (name-review1.png, name-review2.png, ...), so a reviewer's
// viewer shows every part at full size instead of shrinking the whole page. The full picture is still saved as before.
const REVIEW_OVER_PX = 8000;
const REVIEW_PART_PX = 4000;
// The floating bottom bar sits on top of whatever is at the bottom of the screen, and in a full-page picture it lands in the middle
// of the page and hides the content under it. Full-page pictures hide it (the bar is still in every normal, one-screen picture).
const HIDE_NAV = "[data-bottom-nav]{display:none !important}";
// A page that stops answering (7 Dec: the iPhone engine sat for 2 hours on one screen) fails that screen with a message instead of
// holding up the whole run.
async function within<T>(what: string, run: Promise<T>, ms = 20_000): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([run, new Promise<never>((_, no) => { t = setTimeout(() => no(new Error(`${what}: the page stopped answering for ${ms / 1000}s`)), ms); })]);
  } finally {
    clearTimeout(t);
  }
}
async function fullShot(p: Page, path: string, fullPage: boolean) {
  if (!fullPage) return void (await p.screenshot({ path, fullPage }));
  const hide = await p.addStyleTag({ content: HIDE_NAV }).catch(() => null);
  try {
    await fullShotParts(p, path);
  } finally {
    await hide?.evaluate((el) => el.remove()).catch(() => {});
  }
}
async function fullShotParts(p: Page, path: string) {
  const { w, h, dpr } = await within(path, p.evaluate(() => ({ w: Math.max(document.documentElement.scrollWidth, window.innerWidth), h: document.documentElement.scrollHeight, dpr: window.devicePixelRatio || 1 })));
  const slice = Math.floor(MAX_SHOT_PX / dpr);
  if (h <= slice) await p.screenshot({ path, fullPage: true });
  else
    for (let i = 0, y = 0; y < h; i++, y += slice) {
      await p.screenshot({ path: path.replace(/\.png$/, `-part${i + 1}.png`), fullPage: true, clip: { x: 0, y, width: w, height: Math.min(slice, h - y) } });
    }
  if (h * dpr > REVIEW_OVER_PX) {
    const part = Math.floor(REVIEW_PART_PX / dpr);
    for (let i = 0, y = 0; y < h; i++, y += part) {
      await p.screenshot({ path: path.replace(/\.png$/, `-review${i + 1}.png`), fullPage: true, clip: { x: 0, y, width: w, height: Math.min(part, h - y) } });
    }
  }
}

// The test database file is shared with the running app, and a write can land at the very moment the app is writing: the database then
// answers at once with "busy", which Prisma reports as P2010 / "SocketTimeout" (seen in the merged release run, and on several
// branches in one night). Nothing is wrong with the data: wait a moment and try the same write again. Local copy only.
async function dbRetry<T>(what: string, run: () => Promise<T>, tries = 12): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await run();
    } catch (e) {
      const text = String(e);
      if (n >= tries || !/P2010|SocketTimeout|SQLITE_BUSY|database is locked|busy/i.test(text)) throw e;
      console.log(`  (${what}: the database was busy, trying again ${n}/${tries - 1})`);
      await new Promise((r) => setTimeout(r, Math.min(750 * n, 5000)));
    }
  }
}

// Every database call this script makes goes through dbRetry, so one busy moment can't crash a whole screenshot run (the iPhone run of
// 17 Nov stopped at a plain expense.create). Model calls only (db.expense.create…); nothing here uses $transaction.
function patient<T extends object>(db: T): T {
  return new Proxy(db, {
    get(target, key, recv) {
      const model = Reflect.get(target, key, recv);
      if (typeof key !== "string" || key.startsWith("$") || key.startsWith("_") || !model || typeof model !== "object") return model;
      return new Proxy(model as object, {
        get(m, op) {
          const fn = Reflect.get(m, op);
          return typeof fn === "function" ? (...args: unknown[]) => dbRetry(`${key}.${String(op)}`, () => fn.apply(m, args)) : fn;
        },
      });
    },
  });
}

async function main() {
const browser = withBypass(await (ios ? webkit : chromium).launch());
const context = await browser.newContext({
  viewport: screen,
  deviceScaleFactor: desktop ? 1 : 2,
  ...(ios ? { isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1" } : {}),
  colorScheme: "dark",
  reducedMotion: "reduce", // the Home cards stop sliding, so a picture never catches a card half-way
  locale: "en-IN",
  timezoneId: "Asia/Kolkata",
});
if (hosted) await signInOnTestCopy(context, Object.values(demo.memberships) as string[]);
else
  await context.addCookies([
    { name: SESSION_COOKIE, value: await encodeSession({ m: demo.memberships }), url: base },
  ]);
const page = await context.newPage();

// Open a page and wait until the network is quiet. If one small picture never finishes (a stuck image request keeps the network "busy"
// for ever), the page itself has loaded: carry on once "load" is reached, instead of losing the screenshot.
async function gotoQuiet(p: Page, url: string, quick = false) {
  try {
    await p.goto(url, { waitUntil: quick ? "load" : "networkidle", timeout: 30_000 });
  } catch (e) {
    if (quick || !/networkidle/i.test(String(e))) throw e;
    console.log("  (note:", url.replace(base, ""), "never went network-quiet; carrying on once it has loaded)");
    // On the iPhone engine one stuck picture can also hold back "load" (17 Nov, Home at 390px). The page itself is there once its
    // HTML is read; each screen's own check (prepare, or the picture itself) still decides whether it is right.
    await p.waitForLoadState("load", { timeout: 20_000 }).catch(async () => {
      console.log("  (note:", url.replace(base, ""), "never finished loading every picture; carrying on with the page as it is)");
      await p.waitForLoadState("domcontentloaded", { timeout: 10_000 });
    });
  }
}

// The main browser is signed out part-way through (context.clearCookies() before the join / tour screens). Anything shot after that with
// `shot()` must sign the demo person back in first, or it captures "Private group" or the signed-out Home instead of the intended screen.
async function signBackIn() {
  if (hosted) await signInOnTestCopy(context, Object.values(demo.memberships) as string[]);
  else await context.addCookies([{ name: SESSION_COOKIE, value: await encodeSession({ m: demo.memberships }), url: base }]);
}

// A screen whose preparation fails is a failed picture (✗) and nothing is saved: a picture of the wrong screen hides the problem (this used
// to be a quiet note, and the settle sheet pictures showed the plain page for days). A step that finds the screen genuinely doesn't apply to
// this run's data (fewer Home cards today, a trip with no busiest day) throws NotApplicable instead: "–", nothing saved, not a failure.
class NotApplicable extends Error {}
async function prepared(name: string, run: () => Promise<void>): Promise<boolean> {
  try {
    await run();
    return true;
  } catch (e) {
    if (e instanceof NotApplicable) {
      console.log("–", name, `(not applicable: ${e.message})`);
      return false;
    }
    throw new Error(`could not prepare: ${String(e).split("\n")[0]}`);
  }
}

// A picture of the offline page or a Next error page is a picture of a failure, never of the screen: the run says so and ends with a failure.
// (Screens that are meant to say "not found", like a gone link, are named so here.)
const MEANT_TO_BE_GONE = /gone|not-found|404/;
// A sign-in or private-page landing is also not the screen, unless the shot asked for that page (or says `allowAuth`).
async function assertRealScreen(p: Page, name: string, marker?: string, o: { path?: string; allowAuth?: boolean } = {}) {
  const bad = await within(name, p.evaluate(() => {
    const t = document.body?.innerText ?? "";
    if (/You[’']re offline/.test(t)) return "the offline page";
    if (/Application error/.test(t)) return "a Next error page";
    if (/could not be found/i.test(t)) return "a not-found page";
    return "";
  }));
  if (bad && !(bad === "a not-found page" && MEANT_TO_BE_GONE.test(name))) {
    process.exitCode = 1;
    throw new Error(`${name}: the page showed ${bad}, not the screen`);
  }
  const auth = /^\/(signin|private)(\/|\?|$)/;
  if (!o.allowAuth && !auth.test(o.path ?? "") && auth.test(new URL(p.url()).pathname)) {
    process.exitCode = 1;
    throw new Error(`${name}: landed on ${new URL(p.url()).pathname}, not the screen`);
  }
  if (marker && !(await p.locator(marker).count())) {
    process.exitCode = 1;
    throw new Error(`${name}: the screen's marker ${marker} is not on the page`);
  }
}
// The postcard editor's tool row must sit above the pinned Flip / Next bar once it is scrolled into view (nothing slides underneath).
async function assertToolRowClear(p: Page, name: string) {
  await p.locator("[data-tool-row]").first().scrollIntoViewIfNeeded();
  const r = await p.evaluate(() => {
    const row = document.querySelector("[data-tool-row]")?.getBoundingClientRect();
    const foot = document.querySelector("[data-composer-actions]")?.getBoundingClientRect();
    return row && foot ? { rowBottom: row.bottom, footTop: foot.top } : null;
  });
  if (!r || r.rowBottom > r.footTop + 0.5) {
    process.exitCode = 1;
    throw new Error(`${name}: the tool row sits under Flip and Next`);
  }
}

async function shot(name: string, path: string, prepare?: (p: Page) => Promise<void>, fullPage = true, marker?: string, allowAuth = false) {
  try {
    await gotoQuiet(page, base + path, hosted);
    await page.waitForTimeout(900); // let the bar animation finish
    await assertRealScreen(page, name, marker, { path, allowAuth });
    if (prepare && !(await prepared(name, () => prepare(page)))) return;
    await assertRealScreen(page, name, marker, { path, allowAuth }); // and again: the preparation must not have left the screen either
    await fullShot(page, `${out}/${name}.png`, fullPage);
    console.log("✓", name);
  } catch (e) {
    console.log("✗", name, String(e).split("\n")[0]);
  }
}

// The navigation batch's screens: the same screen at 390 (the usual size) and again at 320 wide (saved as n320-…), so a reviewer can check
// nothing is cut off or pushed sideways on the narrowest phone. Phones only: the desktop run takes the one size.
async function shot320(name: string, path: string, prepare?: (p: Page) => Promise<void>, fullPage = true) {
  if (desktop) return;
  await page.setViewportSize({ width: 320, height: 640 });
  await shot(`n320-${name}`, path, prepare, fullPage);
  await page.setViewportSize(screen);
}
async function both(name: string, path: string, prepare?: (p: Page) => Promise<void>, fullPage = true) {
  await shot(name, path, prepare, fullPage);
  await shot320(name, path, prepare, fullPage);
}

// One card of Home's sliding row, on its own: the row is brought into view and paused, then moved straight to card n (no click,
// so the floating tab bar can't get in the way). A row with fewer cards: "not applicable", and nothing is saved for the missing ones.
async function rowCard(name: string, n: number) {
  await shot(name, "/", async (p) => {
    const row = p.locator('section[aria-roledescription="carousel"]').first();
    await row.scrollIntoViewIfNeeded();
    const pause = p.getByRole("button", { name: /Pause the highlights/ });
    if (await pause.count()) await pause.click({ force: true });
    const total = await row.locator('[aria-roledescription="slide"]').count();
    if (n > total) throw new NotApplicable(`Home shows ${total} cards today`);
    const track = row.locator("div.snap-x").first();
    // Move to card n and check the card at the left edge really is n (after a window resize the row can snap back to the first card).
    // Try a few times; if it still is not card n, say so rather than saving a picture of the wrong card.
    let at = -1;
    for (let tries = 0; tries < 4 && at !== n - 1; tries++) {
      await track.evaluate((el, i) => el.scrollTo({ left: i * el.clientWidth, behavior: "auto" }), n - 1);
      await p.waitForTimeout(700);
      at = await track.evaluate((el) => Math.round(el.scrollLeft / el.clientWidth));
    }
    if (at !== n - 1) throw new Error(`card ${n} did not come to the front (the row shows card ${at + 1})`);
    await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await p.waitForTimeout(300);
    // Moving the page can wake the row's own snapping and send it back to card 1: put it on card n once more and check it stayed.
    await track.evaluate((el, i) => el.scrollTo({ left: i * el.clientWidth, behavior: "auto" }), n - 1);
    await p.waitForTimeout(500);
    const stayed = await track.evaluate((el) => Math.round(el.scrollLeft / el.clientWidth));
    if (stayed !== n - 1) throw new Error(`card ${n} slid back to card ${stayed + 1} before the picture`);
  }, false);
}

const g = `/groups/${demo.trip.id}`;
await shot("01-home", "/");
await shot("02-group-activity", `${g}?tab=activity`);
await shot("03-group-activity-expanded", `${g}?tab=activity`, async (p) => {
  await p.locator("details summary").nth(1).click();
  await p.waitForTimeout(300);
});
await shot("04-group-balances", `${g}?tab=balances`);
await shot("05-group-balances-person", `${g}?tab=balances`, async (p) => {
  await p.locator("details.group\\/person summary").first().click();
  await p.waitForTimeout(300);
});
await shot("06-group-charts", `${g}?tab=charts`);
await shot("07-group-switcher", g, async (p) => {
  await p.locator("details.group\\/switch summary").click();
  await p.waitForTimeout(300);
}, false);
// Add people: the link, Copy and one big WhatsApp up top; everything else behind "More ways to add people" (closed first, then open, then a row open).
await both("08-invite-closed", `${g}/invite`, undefined, false);
await both("08-invite", `${g}/invite`, async (p) => {
  await p.locator("[data-more-ways] > summary").click();
  await p.waitForTimeout(300);
});
await both("08-invite-qr", `${g}/invite`, async (p) => {
  await p.locator("[data-more-ways] > summary").click();
  await p.locator('[data-way="qr"] > summary').click();
  await p.waitForTimeout(300);
});
// Expenses: the Filter button opens a bottom sheet with "Show results" fixed at its bottom.
await both("B11-filter-sheet", `${g}?tab=activity`, async (p) => {
  await p.locator("[data-filter-open]").click();
  await p.waitForTimeout(500);
}, false);
// Bills, Shopping list and Charts: their own title bar (Back, the title, the group's name), no tab bar.
await both("B11-flat-bills", `/groups/${demo.flat.id}?tab=bills`);
await both("B11-flat-list", `/groups/${demo.flat.id}?tab=list`);
await both("B11-trip-charts", `${g}?tab=charts`);
// A flat's settings: "Also show amounts in" stays, "Card fees abroad" is gone (unless a markup is already saved).
await both("B11-flat-settings", `/groups/${demo.flat.id}/settings`);
// Memories chips: the group chips are never cut with "…"; the row scrolls and the next chip is seen coming in. They need moments to
// exist (this early in the run Memories is the empty state, no chips), so they are shot further down as M1-memories-chips-320/360/390,
// after the moments are uploaded.
await shot("09-add-expense", `${g}/add`, undefined, false);
await shot("10-add-expense-typo-foreign", `${g}/add`, async (p) => {
  await p.locator("#expense-name").fill("Dinnr at the night market");
  await p.getByLabel("Amount", { exact: true }).fill("1800");
  await p.getByRole("button", { name: /Currency:/ }).click();
  await p.getByLabel("Search currencies").fill("baht");
  await p.getByRole("button", { name: /THB/ }).first().click();
  await p.waitForTimeout(2500); // live rate
});
await shot("11-edit-expense", `${g}/expenses/${demo.trip.expenseId}/edit`);
await shot("12-record-payment", `${g}/pay`);
await shot("13-settings", `${g}/settings`);
await shot("14-notifications", "/notifications");
await shot("17-people", `${g}/people`, async (p) => {
  await p.locator("details.group\\/p summary").nth(2).click();
  await p.waitForTimeout(300);
});
await shot("18-search", `${g}?tab=activity&q=dinner`);
await shot("19-filter-person", `${g}?tab=activity&cat=food&who=${demo.trip.ravi}`);
await shot("20-search", "/search?m=2026-10");
await shot("21-search-group", `/search?g=${demo.trip.id}&q=dinner`);
await shot("21b-insights-week", "/search?p=w", undefined, false);
await shot("21c-insights-spent-year", "/search?v=spent&p=y", undefined, false);
await shot("21d-insights-flat", `/search?g=${demo.flat.id}`);
await shot("22-settle-everything", `${g}/settle`, async (p) => {
  await p.getByText("Other ways to settle").click();
  await p.getByRole("button", { name: /Settle everything/ }).scrollIntoViewIfNeeded();
}, false);
await shot("23-add-expense-differently", `${g}/add`, async (p) => {
  await p.getByRole("button", { name: "Shares", exact: true }).click(); // the one row of split choices (16 Nov)
  await p.locator("[data-more] > button").click(); // More: notes, several payers, spin
  await p.getByRole("button", { name: /Today.*Change/ }).first().click();
  await p.waitForTimeout(300);
});
await shot("28-settle", "/settle");
// Computer only (VD-1, VD-2): the sideways arrows that show while the mouse is over Home's groups row, and a button under the mouse on Settle up.
if (desktop) {
  await shot("desktop-row-arrows", "/", async (p) => {
    const row = p.locator("[data-group-cards]").first();
    await row.scrollIntoViewIfNeeded();
    await row.hover();
    await p.waitForTimeout(400);
  }, false);
  await shot("desktop-hover-button", "/settle", async (p) => {
    const remind = p.locator("[data-remind]").first();
    const target = (await remind.count()) ? remind : p.locator("[data-settle-card] button, [data-settle-card] a[class*='border']").first();
    await target.scrollIntoViewIfNeeded();
    await target.hover();
    await p.waitForTimeout(400);
  }, false);
}
// All-groups Settle up, 15 Nov design: a breakdown opened in place, and the Record payment sheet (Priya has a UPI ID in this seed, so
// her card's sheet shows "Pay with UPI" above the confirm button; with nobody to pay, the first card's sheet is shown).
const openBreakdown = async (p: Page) => {
  await p.locator("[data-breakdown-toggle]").first().click();
  await p.waitForTimeout(300);
};
const openRecordSheet = async (p: Page) => {
  // The sheet opens from the record button, or from "Mark received" on someone who owes you (look change, 24 Nov).
  const opener = "[data-record-open], [data-mark-received]";
  const priya = p.locator(`[data-settle-card='Priya']:has(:is(${opener}))`);
  const card = (await priya.count()) ? priya.first() : p.locator(`[data-settle-card]:has(:is(${opener}))`).first();
  // The page must be interactive before the click counts, and at 320 the floating bar can sit on top of the button: scroll it clear
  // of the bar, click, and if no sheet appeared (the click came before the page woke up), click again.
  const open = card.locator(opener).first();
  await open.evaluate((el) => el.scrollIntoView({ block: "center" }));
  for (let tries = 0; tries < 6; tries++) {
    await open.click({ force: true }).catch(() => {});
    if (await p.locator("[data-record-sheet]").waitFor({ timeout: 1500 }).then(() => true, () => false)) break;
  }
  await p.locator("[data-record-sheet]").waitFor({ timeout: 5000 });
  await p.waitForTimeout(300);
};
await shot("28b-settle-breakdown", "/settle", openBreakdown);
await shot("28c-settle-record-sheet", "/settle", openRecordSheet, false);
await shot("35-how-it-works", "/how-it-works", async (p) => {
  // Scroll through once so every photo and app screen has loaded, as it would for a reader.
  const h = await p.evaluate(() => document.body.scrollHeight);
  for (let y = 0; y < h; y += 500) {
    await p.evaluate((top) => window.scrollTo(0, top), y);
    await p.waitForTimeout(120);
  }
  await p.evaluate(() => window.scrollTo(0, 0));
  await p.waitForTimeout(1500);
});
await shot("36-guide-flatmates", "/how-it-works#home", async (p) => {
  await p.locator("#home").scrollIntoViewIfNeeded();
  await p.waitForTimeout(2500);
}, false);
await shot("37-guide-restaurant", "/how-it-works#add", async (p) => {
  await p.locator("#add").scrollIntoViewIfNeeded();
  await p.waitForTimeout(2500);
}, false);
await shot("38-guide-abroad", "/how-it-works#abroad", async (p) => {
  await p.locator("#abroad").scrollIntoViewIfNeeded();
  await p.waitForTimeout(2500);
}, false);
await shot("32-group-settle", `${g}/settle`);
await shot("S1-settle-pass", "/settle"); // all groups
await shot("S2-group-settle-pass", `${g}/settle`);
for (const w of [320] as const) {
  if (desktop) break;
  await page.setViewportSize({ width: w, height: 640 });
  await shot(`n${w}-S1-settle-pass`, "/settle");
  await shot(`n${w}-S1-settle-breakdown`, "/settle", openBreakdown);
  await shot(`n${w}-S1-settle-sheet`, "/settle", openRecordSheet, false);
  await shot(`n${w}-S2-group-settle-pass`, `${g}/settle`);
  await page.setViewportSize(screen);
}
await shot("29-why", `${g}?tab=balances&why=${demo.trip.me}#why-${demo.trip.me}`);
await shot("30-add-only-some", `${g}/add`, async (p) => {
  await p.getByRole("button", { name: /Only some/ }).click();
  await p.getByRole("button", { name: /Ravi/ }).last().click();
  await p.waitForTimeout(300);
}, false);
await shot("31-currency-details", `${g}/add`, async (p) => {
  await p.locator("#expense-name").fill("Night market dinner");
  await p.getByLabel("Amount", { exact: true }).fill("1800");
  await p.getByRole("button", { name: /Currency:/ }).click();
  await p.getByLabel("Search currencies").fill("baht");
  await p.getByRole("button", { name: /THB/ }).first().click();
  await p.waitForTimeout(2500);
  await p.getByRole("button", { name: "Details", exact: true }).click();
  await p.waitForTimeout(300);
});
// New group needs a real account (a phone that only holds groups sees "Sign in or sign up" instead of the form), so 39 and 40 are shot
// signed in with a throwaway account (local copy only), then the browser goes back to the usual demo cookie.
if (!hosted) {
  const db = patient((await import("../src/lib/db")).db);
  const acct = await db.account.create({ data: { email: `shots-newgroup-${Date.now()}@uat.loopin.test`, name: "Varun" } });
  await context.addCookies([{ name: SESSION_COOKIE, value: await encodeSession({ m: demo.memberships, a: acct.id, v: 0 }), url: base }]);
} else await signBackIn();
await shot("39-new-group-types", "/groups/new", async (p) => {
  await p.getByRole("button", { name: /^Flat or family/ }).click();
}, false);
await shot("40-couple-split", "/groups/new", async (p) => {
  await p.getByRole("button", { name: /^Couple/ }).click();
  await p.locator('input[name="groupName"]').fill("Us");
  await p.getByRole("button", { name: "Next" }).click();
  await p.getByRole("radio", { name: "By income" }).click();
  await p.getByLabel("You earn a month").fill("110000");
  await p.getByLabel("Your partner earns").fill("90000");
}, false);
await signBackIn(); // back to the usual demo cookie for the screens that follow
await shot("41-add-payers-shares", `${g}/add`, async (p) => {
  await p.locator("#expense-name").fill("Dinner at Bastian");
  await p.getByLabel("Amount", { exact: true }).fill("3000");
  await p.locator("[data-more] > button").click();
  await p.getByRole("switch", { name: /More than one person paid/ }).click();
  await p.getByRole("button", { name: "Shares", exact: true }).click();
});
await shot("42-filters", `${g}?tab=activity`, async (p) => {
  await p.getByText("Filter", { exact: true }).click();
});
await shot("43-settings-sharing", `${g}/settings#sharing`);
// Home & Couple (Phase 4)
const f = `/groups/${demo.flat.id}`;
const c = `/groups/${demo.couple.id}`;
await shot("50-flat-month", f);
await shot("G7-flat-overview", f);
await shot("G8-flat-bills", f, async (p) => {
  await p.locator('a[href*="tab=bills"]').first().click(); // from the Overview tile, so the page shows "‹ Overview"
  await p.waitForURL(/tab=bills/);
  await p.waitForTimeout(600);
});
await shot("51-flat-bills", `${f}?tab=bills`);
// Batch 6: the bill page with the question "Skip Rent for <month>?" open on the page.
await shot("bill-skip-confirm", `${f}?tab=bills`, async (p) => {
  await p.locator('a[href*="/bills/"]:not([href$="/new"])').first().click();
  await p.waitForURL(/\/bills\/[^/?]+$/);
  await p.locator("button[data-ask-first][data-armed]").waitFor(); // awake first: before that the button is a plain submit
  await p.getByRole("button", { name: "Skip this time" }).click();
  await p.locator("[data-ask-open]").waitFor();
  await p.waitForTimeout(300);
}, false);
await shot("52-add-bill", `${f}/bills/new`);
await shot("53-add-bill-electricity", `${f}/bills/new`, async (p) => {
  await p.getByRole("button", { name: "Electricity" }).click();
  await p.waitForTimeout(200);
});
await shot("54-flat-list", `${f}?tab=list`);
await shot("55-flat-budgets", `${f}/budgets`);
await shot("56-flat-deposit", `${f}/deposit`);
await shot("57-move-out", `${f}/people/${demo.flat.kabir}/move`);
await shot("58-flat-settings-reminders", `${f}/settings#settling`);
await shot("59-couple-month", c);
if (demo.couple.goal) await shot("60-couple-goal", `${c}/goals/${demo.couple.goal}`);
await shot("61-new-goal", `${c}/goals/new`);
await shot("15-new-group", "/groups/new");
await shot("25-account", "/account");
// Long names (founder, 22 Nov): a long surname goes onto a second line, and at 200% text the name moves under its letter. The demo names
// are short, so the surnames are added on the page itself; normal text and 200% text, on Settle up and on You (signed in).
if (!desktop && !hosted) {
  const surname: Record<string, string> = { Varun: "Subramaniam", Asha: "Venkatasubramanian", Ravi: "Chandrasekhar", Meera: "Krishnamurthy", Dev: "Bhattacharya", Kabir: "Raghunathan", Riya: "Ramachandran", Priya: "Ramaswamy" };
  const longNames = async (p: Page) =>
    p.evaluate((s) => {
      for (const el of Array.from(document.querySelectorAll('[data-settle-card] p.font-display, section[aria-label="Your profile"] p.font-display'))) {
        if (el.children.length) continue;
        let t = el.textContent ?? "";
        for (const [k, v] of Object.entries(s)) if (t.includes(k) && !t.includes(v)) t = t.replace(new RegExp(`\\b${k}\\b`), `${k} ${v}`);
        el.textContent = t;
      }
    }, surname);
  const big = async (p: Page) => p.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
  const noNav = async (p: Page) => { await p.addStyleTag({ content: HIDE_NAV }); };
  const toCard = async (p: Page) => {
    await p.locator("[data-settle-card]").first().evaluate((el) => el.scrollIntoView({ block: "start" }));
    await p.evaluate(() => window.scrollBy(0, -16));
  };
  await shot("LN-settle-normal", "/settle", async (p) => { await noNav(p); await longNames(p); await toCard(p); await p.waitForTimeout(300); }, false);
  await shot("LN-settle-200", "/settle", async (p) => { await noNav(p); await longNames(p); await big(p); await toCard(p); await p.waitForTimeout(300);
    // Every button on the card stays inside the card at 200% text (nothing pushed past its edge).
    const spill = await p.evaluate(() => {
      const card = document.querySelector("[data-settle-card]")?.getBoundingClientRect();
      if (!card) return "no card";
      for (const el of Array.from(document.querySelectorAll("[data-settle-card] [data-settle-card-actions] > *"))) {
        const r = el.getBoundingClientRect();
        if (r.left < card.left - 0.5 || r.right > card.right + 0.5) return "a button sits outside the card";
      }
      return "";
    });
    if (spill) { process.exitCode = 1; throw new Error(`LN-settle-200: ${spill}`); }
  }, false, "[data-settle-card]");
  const db = patient((await import("../src/lib/db")).db);
  const acct = await db.account.create({ data: { email: `shots-ln-${Date.now()}@uat.loopin.test`, name: "Varun" } });
  await context.addCookies([{ name: SESSION_COOKIE, value: await encodeSession({ m: demo.memberships, a: acct.id, v: 0 }), url: base }]);
  await shot("LN-account-normal", "/account", async (p) => { await noNav(p); await longNames(p); await p.waitForTimeout(300); }, false);
  await shot("LN-account-200", "/account", async (p) => { await noNav(p); await longNames(p); await big(p); await p.waitForTimeout(300); }, false);
  await signBackIn();
}
await shot("25b-groups", "/groups");
await shot("26-signin", "/signin", undefined, false);
// Sign-in on small phones: Google and the email box must both be on the first screen.
for (const [n, w, h] of [["26b-signin-320x568", 320, 568], ["26c-signin-375x667", 375, 667]] as const) {
  await page.setViewportSize({ width: w, height: h });
  await shot(n, "/signin", undefined, false);
}
await page.setViewportSize(screen);
await shot("27-privacy", "/privacy");
// Narrow phones (320 and 360 wide): the screens people use most and the ones changed lately, with a long name in the
// group, so a reviewer can check nothing is cut off, overlapping or pushed sideways. (Phones only, not desktop.)
if (!desktop && !hosted) {
  const db = patient((await import("../src/lib/db")).db);
  const other = await db.member.findFirst({ where: { groupId: demo.trip.id, accountId: null, leftAt: null }, orderBy: { createdAt: "asc" } });
  const was = other?.name;
  if (other) await db.member.update({ where: { id: other.id }, data: { name: "Bhagyalakshmi Venkataraman" } }).catch(() => undefined);
  for (const w of [320, 360] as const) {
    await page.setViewportSize({ width: w, height: w === 320 ? 640 : 780 });
    for (const [n, path] of [
      ["home", "/"],
      ["activity", `${g}?tab=activity`],
      ["balances", `${g}?tab=balances`],
      ["settle", `${g}/settle`],
      ["add", `${g}/add`],
      ["pay", `${g}/pay`],
      ["account", "/account"],
      ["notifications", "/account/notifications"],
      ["support", "/support"],
      ["tour", "/welcome"],
    ] as const) {
      await shot(`n${w}-${n}`, path);
    }
  }
  if (other && was) await db.member.update({ where: { id: other.id }, data: { name: was } }).catch(() => undefined);
  await page.setViewportSize(screen);
}
// Expenses with one person (no group), at 390 and 320 wide: the choice, the picker, Add expense with them, the person's page, and Settle.
// A throwaway account with a name-only person who owes it ₹600. Local database only.
if (!desktop && !hosted) {
  const db = patient((await import("../src/lib/db")).db);
  const { ensureLocalPair } = await import("../src/lib/direct-db");
  const me = await db.account.create({ data: { email: `shots-direct-${Date.now()}@uat.loopin.test`, name: "Asha" } });
  const pair = await ensureLocalPair({ id: me.id }, "Rohan", { currency: "INR", myName: "Asha" });
  if (pair.ok) {
    await db.expense.create({
      data: {
        groupId: pair.groupId, description: "Lunch", splitType: "equal", amount: 120000, originalAmount: 120000, convertedAmount: 120000,
        originalCurrency: "INR", baseCurrency: "INR", paidById: pair.myId, createdById: pair.myId,
        shares: { create: [{ memberId: pair.myId, amount: 60000 }, { memberId: pair.otherId, amount: 60000 }] },
      },
    });
    const c = await browser.newContext({ viewport: screen, deviceScaleFactor: 2, ...(ios ? { isMobile: true, hasTouch: true } : {}), colorScheme: "dark", reducedMotion: "reduce", locale: "en-IN", timezoneId: "Asia/Kolkata" });
    await c.addCookies([{ name: SESSION_COOKIE, value: await encodeSession({ m: {}, a: me.id, v: 0 }), url: base }]);
    const p = await c.newPage();
    for (const w of [390, 320] as const) {
      await p.setViewportSize({ width: w, height: w === 320 ? 640 : 844 });
      for (const [n, path] of [
        ["home", "/"],
        ["choice", "/add"],
        ["picker", "/add/person"],
        ["add", `/groups/${pair.groupId}/add`],
        ["person", `/people/${pair.groupId}`],
        ["settle", "/settle"],
      ] as const) {
        try {
          await gotoQuiet(p, base + path);
          await p.waitForTimeout(500);
          await fullShot(p, `${out}/direct${w}-${n}.png`, true);
          console.log(`  ✓ direct${w}-${n}`);
        } catch (e) {
          console.log(`  ✗ direct${w}-${n}`, String(e).split("\n")[0]);
        }
      }
    }
    // Home with BOTH kinds of money, so the slim card shows its Group and Non-group lines:
    // in a flat, Asha paid 4583200 split with Kabir (Kabir owes her 2291600); Rohan (non-group) owes her 60000. Net +2351600.
    const flat = await db.group.create({
      data: {
        name: "Flat 402", type: "home", currency: "INR", inviteCode: `shotsboth${Date.now().toString(36)}`,
        members: { create: [{ name: "Asha", accountId: me.id, claimedAt: new Date() }, { name: "Kabir" }] },
      },
      include: { members: true },
    });
    const [asha, kabir] = [flat.members.find((m) => m.name === "Asha")!, flat.members.find((m) => m.name === "Kabir")!];
    await db.expense.create({
      data: {
        groupId: flat.id, description: "Rent", splitType: "equal", amount: 4583200, originalAmount: 4583200, convertedAmount: 4583200,
        originalCurrency: "INR", baseCurrency: "INR", paidById: asha.id, createdById: asha.id,
        shares: { create: [{ memberId: asha.id, amount: 2291600 }, { memberId: kabir.id, amount: 2291600 }] },
      },
    });
    for (const w of [390, 320] as const) {
      await p.setViewportSize({ width: w, height: w === 320 ? 640 : 844 });
      try {
        await gotoQuiet(p, base + "/");
        await p.waitForTimeout(500);
        await fullShot(p, `${out}/direct${w}-home-both.png`, false);
        console.log(`  ✓ direct${w}-home-both`);
      } catch (e) {
        console.log(`  ✗ direct${w}-home-both`, String(e).split("\n")[0]);
      }
    }
    await c.close();
  }
}
// All-groups Settle up for someone owed in two currencies (outside review G27, for the founder's approval of the look). The viewer owes Asha $50
// in a USD group and Asha owes the viewer ₹4,200 in an INR group: two cards, one per currency, each with its own exact amount, never netted.
// For comparison, a second viewer who only owes Asha $50 (one currency, so one card exactly as before). A throwaway rate (1 cent = 84 paise)
// is saved so the dollar group has a card at all. Local database only. Files: XC-settle-two-currencies-390/320, XC-settle-record-usd,
// XC-settle-one-currency-390/320 (in the iPhone run the same names are saved to screenshots/ios).
if (!desktop && !hosted) {
  const db = patient((await import("../src/lib/db")).db);
  const stampXc = Date.now();
  const acct = (name: string, tag: string) => db.account.create({ data: { email: `shots-xc-${tag}-${stampXc}@uat.loopin.test`, name } });
  const [viewer, viewerB, asha] = [await acct("Varun", "v"), await acct("Meera", "m"), await acct("Asha", "a")];
  await db.exchangeRate.create({ data: { base: "USD", quote: "INR", rate: "84", date: new Date().toISOString().slice(0, 10) } });
  await db.exchangeRate.create({ data: { base: "INR", quote: "USD", rate: "0.0119", date: new Date().toISOString().slice(0, 10) } });
  // A group of two people who both have accounts; `payer` paid `amount`, split half and half (the amounts are even, so the shares add up exactly).
  const pairGroup = async (name: string, currency: string, who: { name: string; id: string }, amount: number, payerIsViewer: boolean) => {
    const g = await db.group.create({
      data: {
        name, type: "trip", currency, inviteCode: `shotsxc${stampXc.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        members: { create: [{ name: who.name, accountId: who.id, claimedAt: new Date(), createdAt: new Date(2026, 0, 1) }, { name: "Asha", accountId: asha.id, claimedAt: new Date(), createdAt: new Date(2026, 0, 2) }] },
      },
      include: { members: true },
    });
    const [me, her] = [g.members.find((m) => m.name === who.name)!, g.members.find((m) => m.name === "Asha")!];
    const payer = payerIsViewer ? me : her;
    await db.expense.create({
      data: {
        groupId: g.id, description: name === "NYC trip" ? "Hotel" : "Groceries", splitType: "equal", amount, originalAmount: amount, convertedAmount: amount,
        originalCurrency: currency, baseCurrency: currency, paidById: payer.id, createdById: payer.id,
        shares: { create: [{ memberId: me.id, amount: amount / 2 }, { memberId: her.id, amount: amount / 2 }] },
      },
    });
  };
  // Viewer: owes Asha $50 (Asha paid $100 = 10,000 cents, 5,000 each) and is owed ₹4,200 (viewer paid ₹8,400 = 840,000 paise, 420,000 each).
  await pairGroup("NYC trip", "USD", viewer, 10000, false);
  await pairGroup("Flat 402", "INR", viewer, 840000, true);
  // Viewer B: only the dollar group, owes Asha $50.
  await pairGroup("NYC trip", "USD", viewerB, 10000, false);
  const xcShot = async (acc: { id: string }, name: string, widths: readonly (readonly [number, number, string])[], sheetUsd = false) => {
    const c = await browser.newContext({ viewport: screen, deviceScaleFactor: 2, ...(ios ? { isMobile: true, hasTouch: true } : {}), colorScheme: "dark", reducedMotion: "reduce", locale: "en-IN", timezoneId: "Asia/Kolkata" });
    await c.addCookies([{ name: SESSION_COOKIE, value: await encodeSession({ m: {}, a: acc.id, v: 0 }), url: base }]);
    const p = await c.newPage();
    for (const [w, h, suffix] of widths) {
      try {
        await p.setViewportSize({ width: w, height: h });
        await gotoQuiet(p, base + "/settle");
        await p.waitForTimeout(700);
        await fullShot(p, `${out}/${name}-${suffix}.png`, true);
        console.log(`✓ ${name}-${suffix}`);
        if (sheetUsd && w === 390) {
          // The Record sheet on the dollar card (its id ends in _USD).
          const open = p.locator("li[id$='_USD'] [data-record-open]").first();
          await open.evaluate((el) => el.scrollIntoView({ block: "center" }));
          for (let tries = 0; tries < 6; tries++) {
            await open.click({ force: true }).catch(() => {});
            if (await p.locator("[data-record-sheet]").waitFor({ timeout: 1500 }).then(() => true, () => false)) break;
          }
          await p.locator("[data-record-sheet]").waitFor({ timeout: 5000 });
          await p.waitForTimeout(300);
          await fullShot(p, `${out}/XC-settle-record-usd.png`, false);
          console.log("✓ XC-settle-record-usd");
        }
      } catch (e) {
        console.log(`✗ ${name}-${suffix}`, String(e).split("\n")[0]);
      }
    }
    await c.close();
  };
  await xcShot(viewer, "XC-settle-two-currencies", [[390, 844, "390"], [320, 640, "320"]], true);
  await xcShot(viewerB, "XC-settle-one-currency", [[390, 844, "390"], [320, 640, "320"]]);
}
// Home's money card in every state (phones only). The demo data only shows one of them, so this puts the viewer's money into each
// state in turn, takes Home at 390, 360 and 320, then puts everything back. How:
//   - the viewer's live expenses and payments in the three open groups (trip, flat, couple) are soft-deleted (deletedAt set), so every
//     balance is 0 and Home says "All square". They are restored at the end by clearing deletedAt on exactly those ids;
//   - each state adds one or two plain expenses (one payer, exact shares that add up to the amount, no events, so nothing shows in
//     Alerts or Latest), and they are deleted for good when the next state starts.
// The groups' own balances only come from live expenses and payments (src/lib/balances-db.ts), so this is all the card needs.
// Finally Home is read again and must say exactly what it said before; if not, the run fails.
if (!desktop && !hosted) {
  const db = patient((await import("../src/lib/db")).db);
  const tripId = demo.trip.id as string;
  const flatId = demo.flat.id as string;
  const open3 = [tripId, flatId, demo.couple.id as string];
  const members = async (groupId: string) => new Map((await db.member.findMany({ where: { groupId } })).map((m) => [m.name, m.id]));
  const trip = await members(tripId);
  const flat = await members(flatId);
  const [V, A, R, M] = ["Varun", "Asha", "Ravi", "Meera"].map((n) => trip.get(n)!);
  const [FV, FK] = ["Varun", "Kabir"].map((n) => flat.get(n)!);
  // The slim Net card is one link (a region no more): found by its hook.
  const card = () => page.locator("[data-balance-card]").first();
  const read = async () => {
    await page.setViewportSize(screen);
    await gotoQuiet(page, base + "/");
    await card().waitFor();
    return `${await card().getAttribute("data-ticket")} | ${(await card().innerText()).replace(/\s+/g, " ").trim()}`;
  };
  const before = await read();

  const hadExpenses = await db.expense.findMany({ where: { groupId: { in: open3 }, deletedAt: null }, select: { id: true } });
  const hadPayments = await db.payment.findMany({ where: { groupId: { in: open3 }, deletedAt: null }, select: { id: true } });
  const made: string[] = [];
  // One expense: `by` paid `amount` paise, split exactly as `shares` (member id, paise) says; the shares add up to the amount.
  const addExpense = async (groupId: string, by: string, shares: [string, number][], description = "Dinner at Jay Fai") => {
    const amount = shares.reduce((t, [, a]) => t + a, 0);
    const e = await db.expense.create({
      data: { groupId, description, amount, category: guessCategory(description), splitType: "exact", forMode: "selected", paidById: by, createdById: by, shares: { create: shares.map(([memberId, a]) => ({ memberId, amount: a })) } },
    });
    made.push(e.id);
  };
  const clearMade = async () => {
    if (made.length) await db.expense.deleteMany({ where: { id: { in: made } } }); // their shares go with them
    made.length = 0;
  };
  const problems: string[] = [];
  // [name, how the viewer's money is set up, what the card must say (so a broken setup is noticed, not photographed)]
  // (The card has no photo any more, so no stray letter ends the text.)
  const states: [string, () => Promise<void>, { kind: string; has: RegExp }][] = [
    // The slim Net card says the net of groups and non-group together. These states only add group expenses, so no "Group / Non-group" lines show.
    // Asha paid ₹54,122 for a trip bill that is only Varun's share: Varun owes Asha 5412200 paise, nobody else owes anyone.
    ["owe", () => addExpense(tripId, A, [[V, 5412200]], "Boat tickets"), { kind: "net", has: /^net \| Net · you owe ₹54,122$/ }],
    // Varun paid ₹22,916 for Kabir's share of the flat: Kabir owes Varun 2291600 paise.
    ["owed-one", () => addExpense(flatId, FV, [[FK, 2291600]], "Rent share"), { kind: "net", has: /^net \| Net · you’re owed ₹22,916$/ }],
    // Varun paid ₹31,480 for the trip, shared by Asha 12,000 + Ravi 11,000 + Meera 8,480 (1200000 + 1100000 + 848000 = 3148000 paise).
    ["owed-several", () => addExpense(tripId, V, [[A, 1200000], [R, 1100000], [M, 848000]], "Dinner at Jay Fai"), { kind: "net", has: /^net \| Net · you’re owed ₹31,480$/ }],
    // Money both ways, in two groups: Varun owes Asha ₹4,200 (trip) and Kabir owes Varun ₹22,916 (flat). The card now NETS them: 2291600 - 420000 = 1871600 paise = ₹18,716 owed to him.
    ["both", async () => { await addExpense(tripId, A, [[V, 420000]], "Boat tickets"); await addExpense(flatId, FV, [[FK, 2291600]], "Groceries"); }, { kind: "net", has: /^net \| Net · you’re owed ₹18,716$/ }],
    // Nothing added: every balance is 0.
    ["square", async () => undefined, { kind: "square", has: /^square \| All square Nothing to settle$/ }],
  ];
  try {
    await db.expense.updateMany({ where: { id: { in: hadExpenses.map((x) => x.id) } }, data: { deletedAt: new Date() } });
    await db.payment.updateMany({ where: { id: { in: hadPayments.map((x) => x.id) } }, data: { deletedAt: new Date() } });
    for (const [name, setup, want] of states) {
      await clearMade();
      await setup();
      const now = await read();
      if (!want.has.test(now)) problems.push(`home-state-${name} says: ${now}`);
      await page.setViewportSize(screen);
      await shot(`home-state-${name}`, "/");
      await shot(`H1-home-pass-${name}`, "/");
      if (name === "owe" || name === "both") {
        await page.setViewportSize({ width: 320, height: 640 });
        await shot(`n320-H1-home-pass-${name}`, "/");
        await page.setViewportSize(screen);
      }
      for (const w of [360, 320] as const) {
        await page.setViewportSize({ width: w, height: w === 320 ? 640 : 780 });
        await shot(`n${w}-home-state-${name}`, "/");
      }
      // A long first name on the narrowest phone (the slim card names nobody now; kept so the before/after set stays the same).
      if (name === "owe") {
        const asha = await db.member.findUnique({ where: { id: A } });
        await db.member.update({ where: { id: A }, data: { name: "Bhagyalakshmi Venkataraman" } });
        await page.setViewportSize({ width: 320, height: 640 });
        await shot("n320-home-state-owe-longname", "/");
        if (asha) await db.member.update({ where: { id: A }, data: { name: asha.name } });
      }
    }
  } finally {
    await clearMade();
    await db.expense.updateMany({ where: { id: { in: hadExpenses.map((x) => x.id) } }, data: { deletedAt: null } });
    await db.payment.updateMany({ where: { id: { in: hadPayments.map((x) => x.id) } }, data: { deletedAt: null } });
    await db.member.update({ where: { id: A }, data: { name: "Asha" } }).catch(() => undefined);
  }
  const after = await read();
  if (after !== before) problems.push(`Home did not come back after the state shots.\n  before: ${before}\n  after:  ${after}`);
  if (problems.length) throw new Error(`Home money-card states:\n  ${problems.join("\n  ")}`);
  console.log("✓ Home money-card states restored: Home reads the same as before");
  await page.setViewportSize(screen);
}
// Phase 5
await shot("62-trip-report", `${g}/report`);
await shot("63-charts-insights", `${g}?tab=charts`, undefined, false);
await shot("64-switching", "/switching");
await shot("65-import", "/import");
await shot("66-people-not-on-loopin", `${g}/people`);
await shot("67-splash", "/splash", undefined, false);
// The first screen of a small phone (375×667): header, stories, the money card with its one button, the start of the group row.
const wide = page.viewportSize();
await shot("68-home-first-screen", "/", async (p) => {
  await p.setViewportSize({ width: 375, height: 667 });
  await p.waitForTimeout(400);
}, false);
if (wide) await page.setViewportSize(wide);
// The whole Home at 390 (greeting, stories, money card, Coming up, groups, memories, latest, the month card).
await shot("69-home-full", "/");
// The one sliding row (weather for your next trip, the month, a bill due, a postcard, your passport, the festival when it is on), at 390 and
// on the narrowest phone (320). Each card is picked by its dot when there are dots.
for (const [prefix, w] of [["69", undefined], ["n320-69", 320]] as const) {
  if (w) await page.setViewportSize({ width: w, height: 640 });
  for (const n of [1, 2, 3, 4, 5, 6]) await rowCard(`${prefix}-home-card-${n}`, n);
  if (w) await page.setViewportSize(wide ?? screen);
}
// Collect: the organiser's screens, then what someone opening the link sees.
let collectCode = "";
if (!hosted) {
  const db = patient((await import("../src/lib/db")).db);
  const acc = await db.account.create({ data: { email: `shots-collect-${Date.now()}@uat.loopin.test`, name: "Varun" } });
  const priya = await db.account.create({ data: { email: `shots-priya-${Date.now()}@uat.loopin.test`, name: "Priya" } });
  const due = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
  const now = Date.now();
  const at = (minsAgo: number) => new Date(now - minsAgo * 60_000);
  const made = await db.collection.create({
    data: {
      code: `shots${now.toString(36)}`, title: "Teacher’s Day gift", note: "A plant and a card for Mrs Rao", currency: "INR", amount: 30000, dueDate: due,
      upiId: "varun@okicici", accountId: acc.id, organiser: "Varun",
      entries: { create: [
        { name: "Ravi", amount: 30000, status: "confirmed", method: "upi", paidAt: at(300), confirmedAt: at(200) },
        { name: "Meera", amount: 30000, status: "paid", method: "upi", payerKey: "shotsPayerKey0000000001", paidAt: at(20) },
        { name: "Kabir", amount: 30000, status: "confirmed", method: "cash", paidAt: at(100), confirmedAt: at(100) },
        { name: "Zoya", phone: "+919876500001" }, { name: "Arjun", phone: "+919876500002" }, { name: "Priya", accountId: priya.id },
      ] },
    },
  });
  collectCode = made.code;
  await context.addCookies([{ name: SESSION_COOKIE, value: await encodeSession({ m: demo.memberships, a: acc.id }), url: base }]);
  await shot("70-collect-new", "/collect/new");
  await shot("71-collect-organiser", `/c/${collectCode}`);
  await db.accountNote.createMany({
    data: [
      { accountId: acc.id, kind: "collect_ticked", title: "Teacher’s Day gift", body: "Meera says they paid ₹300. Tap to check it off.", url: `/c/${collectCode}` },
      { accountId: acc.id, kind: "collect_added", title: "Diwali fund", body: "Nupur added you: ₹500 each. Tap to pay and tick your name.", url: `/c/${collectCode}`, seenAt: new Date() },
    ],
  });
  await shot("83-alerts-collect", "/notifications?tab=all", undefined, false);
  // A trip in 12 days, for the countdown.
  const ist = (plus: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(now + plus * 86_400_000));
  const goa = await db.group.create({
    data: {
      name: "Goa trip", type: "trip", currency: "INR", inviteCode: `shotsgoa${now.toString(36)}`, cover: "beach", tripStart: ist(12), tripEnd: ist(16),
      members: { create: [{ name: "Varun", accountId: acc.id, claimedAt: new Date() }, { name: "Nupur" }, { name: "Ravi" }, { name: "Meera" }, { name: "Kabir" }] },
    },
  });
  // Every destination photo with its name, to check each one shows the right place.
  {
    const got = JSON.parse(readFileSync("src/generated/photos.json", "utf8")) as Record<string, { src: string }>;
    const tiles = Object.entries(got)
      .filter(([k]) => k.startsWith("place-") || ["cover-paris", "cover-taj", "cover-beach", "cover-mountains", "cover-city", "cover-snow", "cover-road-in"].includes(k))
      .map(([k, v]) => `<figure style="margin:0;width:180px"><img src="${base}${v.src}" style="width:180px;height:130px;object-fit:cover;border-radius:8px"><figcaption style="font:12px sans-serif;color:#ddd;margin-top:4px">${k}</figcaption></figure>`)
      .join("");
    try {
      await page.setContent(`<body style="margin:0;padding:12px;background:#111;display:flex;flex-wrap:wrap;gap:10px;width:780px">${tiles}</body>`, { waitUntil: "load", timeout: 30_000 });
      await page.waitForTimeout(800);
      await fullShot(page, `${out}/82-place-photos.png`, true);
      console.log("✓ 82-place-photos");
    } catch (e) {
      console.log("✗ 82-place-photos", String(e).split("\n")[0]);
    }
  }
  // The sliding row again, now that a trip in 12 days exists: its weather card comes first.
  for (const n of [1, 2, 3, 4, 5, 6]) await rowCard(`69w-home-row-${n}`, n);
  await page.setViewportSize({ width: 320, height: 640 });
  for (const n of [1, 2, 3, 4, 5, 6]) await rowCard(`n320-69w-home-row-${n}`, n);
  await page.setViewportSize(screen);
  await shot("72-home-collecting", "/");
  await shot("76-home-countdown", "/", undefined, false);
  await shot("91-home-share-sheet", "/", async (p) => {
    // The Share button on the first Coming up boarding pass.
    await p.locator("[data-trip-pass]").first().getByRole("button", { name: "Share" }).click();
    await p.getByRole("dialog", { name: "Share the countdown" }).waitFor();
    await p.waitForTimeout(400); // the sheet slides up and fades in (220 ms): take the picture once it's there
  }, false);
  // A second trip further out: Home turns the countdown into a row to swipe.
  await db.group.create({
    data: {
      name: "Manali trip", type: "trip", currency: "INR", inviteCode: `shotsmanali${now.toString(36)}`, cover: "mountains", tripStart: ist(45), tripEnd: ist(50),
      members: { create: [{ name: "Varun", accountId: acc.id, claimedAt: new Date() }, { name: "Nupur" }, { name: "Kabir" }] },
    },
  });
  // One countdown, the other trip as an "Also:" line inside it.
  await shot("84-home-countdown-also", "/", undefined, false);
  await page.setViewportSize({ width: 360, height: 780 });
  await shot("85-home-countdown-also-narrow", "/", undefined, false);
  await page.setViewportSize(screen);
  await shot("77-group-countdown", `/groups/${goa.id}`, undefined, false);
  await shot("77b-group-weather", `/groups/${goa.id}`, async (p) => {
    await p.locator("[data-trip-weather] summary").click();
    await p.waitForTimeout(400);
  }, false);
  await shot("78-countdown-image", `/groups/${goa.id}/countdown-image`, undefined, false);
  await shot("79-settings-trip-dates", `/groups/${goa.id}/settings#trip`, undefined, false);
  await db.group.update({ where: { id: goa.id }, data: { tripStart: ist(3), tripEnd: ist(6) } });
  await shot("80-home-countdown-close", "/", undefined, false);
  await db.group.update({ where: { id: goa.id }, data: { tripStart: ist(-1), tripEnd: ist(3) } });
  await shot("81-group-countdown-during", `/groups/${goa.id}`, undefined, false);
  // Game night: a group with a finished game (the brief's example) and one being played.
  {
    const { startGame, recordMove, finishGame } = await import("../src/lib/pot-db");
    const pot = await db.group.create({
      data: {
        name: "Diwali game night", type: "pot", currency: "INR", inviteCode: `shotspot${now.toString(36)}`,
        members: { create: [{ name: "Varun", accountId: acc.id, claimedAt: new Date() }, { name: "Ravi" }, { name: "Meera" }, { name: "Kabir" }] },
      },
      include: { members: { orderBy: { createdAt: "asc" } } },
    });
    const [v, r, m, k] = ["Varun", "Ravi", "Meera", "Kabir"].map((n) => pot.members.find((x) => x.name === n)!.id);
    const one = await startGame(pot.id, v, { name: "Round 1", game: "cards", players: [v, r, m, k] });
    if (one.ok) {
      for (const [who, a] of [[v, "1000"], [r, "2000"], [m, "500"], [k, "1000"], [k, "500"]] as const) await recordMove(one.id, v, { memberId: who, kind: "take", amount: a });
      for (const [who, a] of [[v, "1600"], [r, "1700"], [m, "300"], [k, "1400"]] as const) await recordMove(one.id, v, { memberId: who, kind: "return", amount: a });
      await finishGame(one.id, v);
    }
    const two = await startGame(pot.id, v, { name: "Round 2", game: "board", players: [v, r, m, k] });
    if (two.ok) {
      for (const [who, a] of [[v, "2000"], [r, "1000"], [m, "1000"], [k, "2000"]] as const) await recordMove(two.id, r, { memberId: who, kind: "take", amount: a, note: who === k ? "second chips in later" : "" });
      await recordMove(two.id, m, { memberId: m, kind: "return", amount: "1500" });
      await recordMove(two.id, v, { memberId: r, kind: "return", amount: "0" });
    }
    await both("92-pot-games", `/groups/${pot.id}`, undefined, false); // the games note once
    await shot("G9-pot-group", `/groups/${pot.id}`);
    if (two.ok) await shot("93-pot-live", `/groups/${pot.id}/pot/${two.id}`);
    if (one.ok) await shot("94-pot-done", `/groups/${pot.id}/pot/${one.id}`);
    await shot("95-pot-new-game", `/groups/${pot.id}/pot/new`, undefined, false);
    await shot("96-new-group-menu", "/groups/new", undefined, false);
  }
  // Phase 7–8: Priya added her UPI ID, so Varun gets "Pay ₹1,000 · UPI"; Nupur
  // says she paid Varun ₹500 and he's asked "Got it ✓"; the quick line.
  {
    await db.account.update({ where: { id: priya.id }, data: { upiId: "priya@okhdfcbank", payLink: "https://paypal.me/priya" } });
    const pune = await db.group.create({
      data: {
        name: "Weekend in Pune", type: "trip", currency: "INR", inviteCode: `shotspune${now.toString(36)}`, cover: "city",
        members: { create: [{ name: "Varun", accountId: acc.id, claimedAt: new Date() }, { name: "Priya", accountId: priya.id, claimedAt: new Date() }, { name: "Nupur", claimedAt: new Date() }] },
      },
      include: { members: true },
    });
    const [v, pr, n] = ["Varun", "Priya", "Nupur"].map((x) => pune.members.find((m) => m.name === x)!.id);
    const spent = (description: string, amount: number, paidById: string) =>
      db.expense.create({
        data: {
          groupId: pune.id, description, amount, splitType: "equal", forMode: "everyone", category: guessCategory(description), paidById,
          originalAmount: amount, originalCurrency: "INR", baseCurrency: "INR", convertedAmount: amount, createdById: paidById, spentAt: new Date(),
          shares: { create: [v, pr, n].map((memberId) => ({ memberId, amount: amount / 3 })) },
        },
      });
    await spent("Dinner at Malaka Spice", 300000, pr);
    await spent("Cab to Lonavala", 150000, v);
    // Only a flat move-out's final payment still asks the person paid, so this one is named by a move-out line (as a real move-out does).
    const moveOutPay = await db.payment.create({ data: { groupId: pune.id, fromId: n, toId: v, amount: 50000, createdById: n, needsOk: true } });
    await db.groupEvent.create({ data: { groupId: pune.id, actorId: n, kind: "member_left", text: "moved out", undo: JSON.stringify({ type: "member_set", moveOut: { money: { payments: [{ id: moveOutPay.id }] } } }) } });
    await shot("97-settle-pay-and-confirm", `/groups/${pune.id}/settle`);
    await shot("99-add-quick-line", `/groups/${pune.id}/add`, async (p) => {
      await p.getByRole("button", { name: "Type a line" }).click();
      await p.getByLabel("Type the expense in one line").fill("Snacks 450 Priya paid split with Nupur");
      await p.getByRole("button", { name: "Fill", exact: true }).click();
      await p.waitForTimeout(300);
    }, false);

    await shot("99b-add-expense-tidy", `/groups/${pune.id}/add`, undefined, false);
    await shot("99c-add-expense-more-open", `/groups/${pune.id}/add`, async (p) => {
      await p.locator("[data-more] > button").click();
      await p.waitForTimeout(250);
    }, false);

    // The fun layer: reactions, spin the wheel, Wrapped, all square, stories, passport.
    const dinner = await db.expense.findFirst({ where: { groupId: pune.id, description: "Dinner at Malaka Spice" } });
    if (dinner) {
      await db.reaction.createMany({ data: [{ expenseId: dinner.id, memberId: pr, emoji: "🔥" }, { expenseId: dinner.id, memberId: n, emoji: "😂" }, { expenseId: dinner.id, memberId: v, emoji: "🔥" }] });
      await shot("100-reactions", `/groups/${pune.id}?tab=activity&open=${dinner.id}`, undefined, false);
    }
    for (const [d, by, cat] of [["Breakfast at Vohuman", n, "food"], ["Late-night Maggi", pr, "food"], ["Auto to FC Road", v, "transport"]] as const) await spent(d, 90000, by).then((e) => db.expense.update({ where: { id: e.id }, data: { category: cat } }));
    await shot("101-spin-wheel", `/groups/${pune.id}/add`, async (p) => {
      await p.locator("[data-more] > button").click();
      await p.getByRole("button", { name: /Spin for it/ }).click();
      await p.getByRole("dialog", { name: "Spin the wheel" }).getByRole("button", { name: "Spin", exact: true }).click();
      await p.waitForTimeout(4900);
    }, false);
    await shot("101b-spin-wheel-ready", `/groups/${pune.id}/add`, async (p) => {
      await p.locator("[data-more] > button").click();
      await p.getByRole("button", { name: /Spin for it/ }).click();
      await p.waitForTimeout(500);
    }, false);
    await shot("102-wrapped-intro", `/groups/${pune.id}/wrapped`, undefined, false);
    for (const [n, kind] of [["103-wrapped-awards", "awards"], ["114-wrapped-total", "total"], ["115-wrapped-category", "category"], ["116-wrapped-day", "day"], ["117-wrapped-splurge", "splurge"]] as const)
      await shot(n, `/groups/${pune.id}/wrapped`, async (p) => {
        for (let k = 0; k < 7; k++) {
          if ((await p.locator(`[data-wrapped-slide='${kind}']`).count()) > 0) break;
          const next = p.getByRole("button", { name: "Next" });
          if (!(await next.count())) break; // the last slide
          await next.click();
          await p.waitForTimeout(250);
        }
        // Wrapped only makes a slide the data supports (the busiest day needs spending on two days or more).
        if (!(await p.locator(`[data-wrapped-slide='${kind}']`).count())) throw new NotApplicable(`this trip's Wrapped has no "${kind}" slide`);
        await p.waitForTimeout(1000);
      }, false);
    await shot("104-balances-titles", `/groups/${pune.id}?tab=balances`);
    const lona = await db.group.create({
      data: {
        name: "Lonavala weekend", type: "trip", currency: "INR", inviteCode: `shotslona${now.toString(36)}`, cover: "mountains",
        members: { create: [{ name: "Varun", accountId: acc.id, claimedAt: new Date() }, { name: "Ravi" }] },
      },
      include: { members: true },
    });
    const [lv, lr] = ["Varun", "Ravi"].map((x) => lona.members.find((m) => m.name === x)!.id);
    await db.expense.create({ data: { groupId: lona.id, description: "Villa", amount: 800000, splitType: "equal", forMode: "everyone", category: "accommodation", paidById: lv, originalAmount: 800000, originalCurrency: "INR", baseCurrency: "INR", convertedAmount: 800000, createdById: lv, spentAt: new Date(), shares: { create: [{ memberId: lv, amount: 400000 }, { memberId: lr, amount: 400000 }] } } });
    await db.payment.create({ data: { groupId: lona.id, fromId: lr, toId: lv, amount: 400000, createdById: lr } });
    await both("105-all-square", `/groups/${lona.id}/square`);
    await both("105b-all-square-amounts-hidden", `/groups/${lona.id}/square?amounts=0`); // "Hide amounts" on: the same three tiles, only the money blanked
    // Stories as a row of circles under the header: gold ring for new, faint for seen.
    await shot("106-home-stories", "/", undefined, false);
    await shot("107-story-open", "/", async (p) => {
      await p.locator("[data-stories] button").first().click();
      await p.waitForTimeout(700);
    }, false);
    // Thailand comes from a real trip with dates that this account is in (not a hand-added country), so the passport, the Been tab and
    // Our passports all count it the same way.
    await db.group.create({
      data: {
        name: "Thailand trip", type: "trip", currency: "THB", inviteCode: `shotsth${now.toString(36)}`, tripStart: "2026-03-10", tripEnd: "2026-03-16", tripPlace: "Phuket", tripCountry: "TH",
        members: { create: [{ name: "Varun", accountId: acc.id, claimedAt: new Date() }, { name: "Ravi" }] },
      },
    });
    await db.account.update({ where: { id: acc.id }, data: { places: JSON.stringify([{ c: "IT" }, { c: "AT" }, { c: "HR" }]) } });
    await both("108-passport", "/passport", undefined, false); // the stats row, the quiet line, Your stamps, the continents line last
    // 108 shows the one-time question; from here Varun has said Show.
    await db.account.update({ where: { id: acc.id }, data: { passportChoiceAt: new Date() } });
    await shot("109-passport-open", "/passport?book=1", async (p) => {
      await p.getByRole("button", { name: "Open your passport" }).click();
      await p.waitForTimeout(800);
    }, false);
    await shot("110-passport-stamps", "/passport?book=1", async (p) => {
      await p.getByRole("button", { name: "Open your passport" }).click();
      await p.waitForTimeout(800);
      await p.getByRole("button", { name: "Next page" }).click();
      await p.waitForTimeout(700);
    }, false);
    await shot("111-passport-been", "/passport?book=1", async (p) => {
      await p.getByRole("button", { name: "Open your passport" }).click();
      await p.waitForTimeout(800);
      const pages = await p.locator("[data-page]").count();
      for (let k = 1; k < pages - 1; k++) {
        await p.getByRole("button", { name: "Next page" }).click();
        await p.waitForTimeout(150);
      }
      await p.waitForTimeout(700);
    }, false);
    await shot("112-passport-index", "/passport?book=1", async (p) => {
      await p.getByRole("button", { name: "Open your passport" }).click();
      await p.waitForTimeout(800);
      const pages = await p.locator("[data-page]").count();
      for (let k = 1; k < pages; k++) {
        await p.getByRole("button", { name: "Next page" }).click();
        await p.waitForTimeout(150);
      }
      await p.waitForTimeout(700);
    }, false);
    // Postcards: one from Meera (received, a Goa photo), one sent back (a print), the composer.
    const meera = await db.account.create({ data: { email: `shots-meera-${Date.now()}@uat.loopin.test`, name: "Meera", passportChoiceAt: new Date() } });
    await db.member.create({ data: { groupId: lona.id, name: "Meera", accountId: meera.id, claimedAt: new Date() } });
    // R3, Want to go: Varun wants Japan and Iceland, Meera wants Japan and Peru. Varun shows Japan to Meera: 108b. Meera then shows
    // her whole list to Varun, so Japan is a match: 108c.
    for (const c of ["JP", "IS"]) await db.wishPlace.create({ data: { accountId: acc.id, country: c } });
    for (const c of ["JP", "PE"]) await db.wishPlace.create({ data: { accountId: meera.id, country: c } });
    await db.wishShare.create({ data: { ownerId: acc.id, friendId: meera.id, country: "JP" } });
    await shot("108b-want-to-go", "/passport?tab=want", undefined, false);
    await db.wishShare.create({ data: { ownerId: meera.id, friendId: acc.id, country: "*" } });
    await both("108c-want-to-go-match", "/passport?tab=want", undefined, false); // Japan is in the match card only, not again in Your list
    // CB-3: Varun has also given Meera his whole list, so on the "Just Japan" sheet she shows a locked tick, "Sees your whole list" (390 and 320 wide).
    await db.wishShare.create({ data: { ownerId: acc.id, friendId: meera.id, country: "*" } });
    try {
      const wasSize = page.viewportSize();
      for (const w of desktop ? [] : ([390, 320] as const)) {
        await page.setViewportSize({ width: w, height: w === 320 ? 640 : 844 });
        await shot(`CB3-share-locked-${w}`, "/passport?tab=want", async (p) => {
          await p.locator("[data-wish-share]").first().click();
          await p.locator('select[name="scope"]').selectOption("JP");
          await p.waitForTimeout(300);
        }, false);
      }
      if (wasSize) await page.setViewportSize(wasSize);
    } finally {
      await db.wishShare.deleteMany({ where: { ownerId: acc.id, friendId: meera.id, country: "*" } });
    }
    const got = await db.postcard.create({
      data: { fromId: meera.id, toId: acc.id, groupId: lona.id, front: "photo:/photos/place-goa.jpg", words: "Goa", lettering: "classic", message: "Wish you were here. The beach shack turned out to be the fancy dinner, Ravi forgot the rules of every card game, and we watched the sun go down three evenings in a row. Same time next year?", hand: "caveat", stamp: "c:IN", paper: "cream", look: "golden:70", touches: "seal,flower", address: JSON.stringify(["Varun", "the flat that never has milk", "Bengaluru"]), place: "Goa" },
    });
    await db.postcard.create({
      data: { fromId: acc.id, toId: meera.id, groupId: lona.id, front: "print:monsoon", words: "Lonavala", lettering: "italic", message: "Thank you for planning all of it.", hand: "homemade", stamp: "t:mountains", paper: "airmail", address: JSON.stringify(["Meera", "", ""]), place: "Lonavala", reaction: "miss", reactedAt: new Date() },
    });
    const sealedCard = await db.postcard.create({
      data: { fromId: meera.id, toId: acc.id, groupId: lona.id, front: "print:beach", words: "Goa", message: "Open this on New Year's.", stamp: "r:newyear", opensAt: new Date(Date.now() + 60 * 86_400_000), address: "[]", place: "Goa" },
    });
    // A one-side card from Meera: shown as one picture on the card page and on the shelf.
    const oneCard = await db.postcard.create({
      data: { fromId: meera.id, toId: acc.id, groupId: lona.id, front: "photo:/photos/place-goa.jpg", format: "oneside", photoSize: "medium", look: "golden:70", message: "Remember the bus that never came? Best wrong turn ever.", hand: "caveat", stamp: "c:IN", paper: "cream", touches: "seal,coffee", address: "[]", place: "Goa" },
    });
    await shot("128-postcard-received", `/postcards/${got.id}`, async (p) => {
      await p.waitForTimeout(1200);
    }, false);
    await shot("129-postcard-back", `/postcards/${got.id}`, async (p) => {
      await p.locator("[data-postcard-flip]").click();
      await p.waitForTimeout(1300);
    }, false);
    await shot("128b-postcard-oneside-received", `/postcards/${oneCard.id}`, async (p) => {
      await p.waitForTimeout(1200);
    }, false);
    await shot("129b-postcard-seal-back", `/postcards/${got.id}`, async (p) => {
      await p.getByRole("region", { name: "Seal it back" }).scrollIntoViewIfNeeded();
      await p.waitForTimeout(800);
    }, false);
    await shot("129c-postcard-sealed", `/postcards/${sealedCard.id}`, async (p) => {
      await p.waitForTimeout(900);
    }, false);
    await shot("129d-stamp-album", "/postcards/stamps", async (p) => {
      await p.waitForTimeout(900);
    });
    await shot("150-category-food", "/search?c=food", async (p) => {
      await p.locator("[data-category-filter]").waitFor();
      await p.waitForTimeout(600);
    });
    await shot("130-postcards-shelf", "/postcards", async (p) => {
      await p.waitForTimeout(1000);
    });
    // The editor, one tool open per shot, at 390. (The card stays on screen; the options sit above the tool row.)
    const ed = `/postcards/new?group=${lona.id}`;
    const tool = (name: string) => async (p: Page) => {
      const t = p.locator(`[data-tool="${name}"]`);
      await t.scrollIntoViewIfNeeded();
      await t.click();
      await p.waitForTimeout(500);
    };
    const note = "Remember the bus that never came? Best wrong turn ever.";
    await shot("131-postcard-front-photo", ed, async (p) => {
      await p.waitForTimeout(1200);
    }, false);
    await shot("131a-postcard-front-look", ed, async (p) => {
      await tool("look")(p);
      await p.getByRole("button", { name: "Look: Faded 70s" }).click();
      await p.waitForTimeout(800);
    }, false);
    await shot("131b-postcard-front-words", ed, async (p) => {
      await tool("words")(p);
      await p.getByRole("button", { name: "Top", exact: true }).click();
      await p.waitForTimeout(800);
    }, false);
    await shot("131c-postcard-front-lettering", ed, async (p) => {
      await tool("lettering")(p);
      await p.getByRole("button", { name: "Vogue", exact: true }).click();
      await p.waitForTimeout(900);
    }, false);
    await shot("131d-postcard-front-colour", ed, async (p) => {
      await tool("colour")(p);
      await p.getByRole("button", { name: "Gold words" }).click();
      await p.waitForTimeout(900);
    }, false);
    await shot("131e-postcard-front-touches", ed, async (p) => {
      await tool("touches")(p);
      await p.getByRole("button", { name: "Tape", exact: true }).click();
      await p.getByRole("button", { name: "Pressed flower" }).click();
      await p.getByRole("button", { name: "Hotel sticker" }).click();
      await p.waitForTimeout(900);
    }, false);
    await shot("131f-postcard-front-fit-taped", ed, async (p) => {
      await p.locator('[data-fit-choice="taped"]').click();
      await p.waitForTimeout(900);
    }, false);
    await shot("132-postcard-note-message", ed, async (p) => {
      await p.getByRole("tab", { name: "Note" }).click();
      await p.getByRole("textbox", { name: "Your message" }).fill(`${note} Same time next year?`);
      await p.waitForTimeout(1300);
    }, false);
    // VA2-5: the composer on the shortest phone (320x640): Flip and Next stay pinned and visible.
    if (!desktop) {
      await page.setViewportSize({ width: 320, height: 640 });
      await shot("n320x640-postcard-note", ed, async (p) => {
        await p.getByRole("tab", { name: "Note" }).click();
        await p.getByRole("textbox", { name: "Your message" }).fill(`${note} Same time next year?`);
        await p.waitForTimeout(1300);
        await assertToolRowClear(p, "n320x640-postcard-note");
      }, false, "[data-composer]");
      await page.setViewportSize(screen);
    }
    const onNote = async (p: Page, t: string) => {
      await p.getByRole("tab", { name: "Note" }).click();
      await p.getByRole("textbox", { name: "Your message" }).fill(`${note} Same time next year?`);
      await tool(t)(p);
      await p.waitForTimeout(900);
    };
    await shot("132a-postcard-note-pen", ed, async (p) => {
      await onNote(p, "pen");
      await p.getByRole("button", { name: "Casual handwriting" }).click();
      await p.getByRole("button", { name: "Sepia ink" }).click();
      await p.waitForTimeout(800);
    }, false);
    await shot("132b-postcard-note-paper", ed, async (p) => {
      await onNote(p, "paper");
      await p.getByRole("button", { name: "Sage paper" }).click();
      await p.waitForTimeout(800);
    }, false);
    await shot("132c-postcard-note-stamp", ed, async (p) => {
      await onNote(p, "stamp");
    }, false);
    await shot("132d-postcard-note-wax-seal", ed, async (p) => {
      await onNote(p, "seal");
      await p.getByRole("button", { name: "Gold wax", exact: true }).click();
      await p.getByRole("button", { name: "Seal design: Crest" }).click();
      await p.waitForTimeout(900);
    }, false);
    await shot("132e-postcard-note-touches", ed, async (p) => {
      await onNote(p, "touches");
      await p.getByRole("button", { name: "Coffee ring" }).click();
      await p.getByRole("button", { name: "Lipstick kiss" }).click();
      await p.waitForTimeout(800);
    }, false);
    await shot("133-postcard-compose-send", ed, async (p) => {
      await p.getByRole("tab", { name: "Send" }).click();
      await p.waitForTimeout(600);
    }, false);
    await shot("133b-postcard-sealed-choice", ed, async (p) => {
      await p.getByRole("tab", { name: "Note" }).click();
      await p.getByRole("textbox", { name: "Your message" }).fill("Open this on New Year's.");
      await p.getByRole("tab", { name: "Send" }).click();
      await p.getByRole("button", { name: "New Year’s Day" }).click();
      await p.locator("[data-opens]").scrollIntoViewIfNeeded();
      await p.waitForTimeout(800);
    }, false);
    await shot("135-postcard-oneside-photo-size", ed, async (p) => {
      await p.locator('[data-format-choice="oneside"]').click();
      await p.locator('[data-size-choice="medium"]').click();
      await p.waitForTimeout(1000);
    }, false);
    await shot("135a-postcard-oneside-message", ed, async (p) => {
      await p.locator('[data-format-choice="oneside"]').click();
      await tool("message")(p);
      await p.getByRole("textbox", { name: "Your message" }).fill(note); // 55 / 160
      await p.waitForTimeout(1200);
    }, false);
    await shot("134-account-postcards", "/account", async (p) => {
      await p.locator("[data-postcards-link]").scrollIntoViewIfNeeded();
      await p.waitForTimeout(800);
    }, false);
    await shot("118-passport-picture", "/passport/image", undefined, false);
    await shot("118d-passport-share-sheet", "/passport", async (p) => {
      await p.getByRole("button", { name: "Share", exact: true }).click();
      await p.waitForTimeout(800);
    }, false);
    await db.account.update({ where: { id: priya.id }, data: { passportChoiceAt: new Date(), places: JSON.stringify([{ c: "JP" }, { c: "FR" }, { c: "GR" }, { c: "TH" }, { c: "AE" }, { c: "ID" }]) } });
    await shot("123-friends-passports", "/passport/friends", undefined, false);
    await shot("124-friend-passport", `/passport/friends/${priya.id}`, async (p) => {
      await p.getByRole("button", { name: /^Open .*passport$/ }).click(); // a friend's book says "Open Priya’s passport"
      await p.waitForTimeout(800);
      await p.getByRole("button", { name: "Next page" }).click();
      await p.waitForTimeout(800);
    }, false);
    await shot("125-our-passports", `/groups/${pune.id}/passports`, undefined, false);
    await shot("125b-our-passports-only-you", `/groups/${pune.id}/passports`, async (p) => {
      await p.locator("[data-compare-tab='you']").click();
      await p.waitForTimeout(300);
    }, false);
    await shot("119-story-pot", "/", async (p) => {
      const pot = p.locator("[data-stories] [data-story='pot'] button");
      if (await pot.count()) await pot.first().click();
      await p.waitForTimeout(900);
    }, false);
    await shot("120-story-pot-table", "/", async (p) => {
      const pot = p.locator("[data-stories] [data-story='pot'] button");
      if (await pot.count()) await pot.first().click();
      await p.waitForTimeout(500);
      await p.getByRole("button", { name: "Next" }).click();
      await p.waitForTimeout(900);
    }, false);
    await shot("121-story-trip-2", "/", async (p) => {
      await p.locator("[data-stories] [data-story='trip'] button").first().click();
      await p.waitForTimeout(500);
      await p.getByRole("button", { name: "Next" }).click();
      await p.waitForTimeout(900);
    }, false);
    await shot("122-story-trip-3", "/", async (p) => {
      await p.locator("[data-stories] [data-story='trip'] button").first().click();
      await p.waitForTimeout(500);
      for (let k = 0; k < 2; k++) {
        await p.getByRole("button", { name: "Next" }).click();
        await p.waitForTimeout(300);
      }
      await p.waitForTimeout(900);
    }, false);
    // A contact sheet of the country photos in use, for review (countries with no photo show the drawn ring the passport uses).
    {
      const { COUNTRY_SLOT, countryPhoto } = await import("../src/lib/country-photos");
      const { countryOf } = await import("../src/lib/geo");
      const tiles = Object.keys(COUNTRY_SLOT).map((c) => ({ c, name: countryOf(c)?.name ?? c, src: countryPhoto(c) }));
      const html = `<body style="margin:0;background:#0d0d0f;color:#f4f2ec;font:12px sans-serif"><div style="display:grid;grid-template-columns:repeat(8,1fr);gap:8px;padding:12px">${tiles
        .map((t) => `<div>${t.src ? `<img src="${base}${t.src}" style="width:100%;aspect-ratio:1;object-fit:cover;border-radius:10px">` : `<div style="aspect-ratio:1;border-radius:10px;background:#efe8d6"></div>`}<div>${t.c} ${t.name}${t.src ? "" : " (no photo)"}</div></div>`)
        .join("")}</div></body>`;
      await page.setViewportSize({ width: 1200, height: 900 });
      await page.goto(base + "/");
      await page.setContent(html, { waitUntil: "load" });
      await page.waitForTimeout(1500);
      await fullShot(page, `${out}/country-photos-contact-sheet.png`, true);
      await page.setViewportSize(screen);
      console.log("✓ country-photos-contact-sheet");
    }
    await shot("113-passport-pick", "/passport", async (p) => {
      await p.getByRole("button", { name: "Add a place" }).click();
      const sheet = p.getByRole("dialog", { name: "Add countries" });
      await sheet.getByRole("checkbox", { name: "Albania" }).check();
      await sheet.getByRole("checkbox", { name: "Andorra" }).check();
      await p.waitForTimeout(300);
    }, false);

    // --- Narrow phones (320 and 360): the postcard editor (Front and Note), Our passports and Wrapped ---
    {
      const before = page.viewportSize();
      for (const w of [320, 360] as const) {
        await page.setViewportSize({ width: w, height: w === 320 ? 640 : 780 });
        await shot(`n${w}-postcard-front`, `/postcards/new?group=${lona.id}`, async (p) => {
          await p.waitForTimeout(1200);
        }, false);
        await shot(`n${w}-postcard-note`, `/postcards/new?group=${lona.id}`, async (p) => {
          await p.getByRole("tab", { name: "Note" }).click();
          await p.getByRole("textbox", { name: "Your message" }).fill("Remember the bus that never came? Best wrong turn ever. Same time next year?");
          await p.waitForTimeout(1300);
        }, false);
        await shot(`n${w}-postcard-oneside`, `/postcards/new?group=${lona.id}`, async (p) => {
          await p.locator('[data-format-choice="oneside"]').click();
          await p.locator('[data-tool="message"]').click();
          await p.getByRole("textbox", { name: "Your message" }).fill("Remember the bus that never came? Best wrong turn ever.");
          await p.waitForTimeout(1200);
        }, false);
        await shot(`n${w}-our-passports`, `/groups/${pune.id}/passports`, undefined, false);
        await shot(`n${w}-wrapped-intro`, `/groups/${pune.id}/wrapped`, undefined, false);
        await shot(`n${w}-wrapped-total`, `/groups/${pune.id}/wrapped`, async (p) => {
          for (let k = 0; k < 7; k++) {
            if ((await p.locator("[data-wrapped-slide='total']").count()) > 0) break;
            await p.getByRole("button", { name: "Next" }).click();
            await p.waitForTimeout(250);
          }
          await p.waitForTimeout(800);
        }, false);
        await shot(`n${w}-passport`, "/passport");
        await shot(`n${w}-want-to-go`, "/passport?tab=want"); // a match, a list and Add | Share
      }
      if (before) await page.setViewportSize(before);
    }

    // --- Postcard editor, stamps and seals, and the countdown slide (the b11e review fixes), at 390 and 320 ---
    {
      const before = page.viewportSize();
      const pressCard = await db.postcard.create({
        data: { fromId: meera.id, toId: acc.id, groupId: lona.id, front: "photo:/photos/place-goa.jpg", words: "Goa", lettering: "classic", message: "Wish you were here.", hand: "caveat", stamp: "c:IN", paper: "cream", address: JSON.stringify(["Varun", "", ""]), place: "Goa" },
      });
      for (const w of [390, 320] as const) {
        await page.setViewportSize({ width: w, height: w === 320 ? 640 : 844 });
        const edw = `/postcards/new?group=${lona.id}`;
        const toolw = (name: string) => async (p: Page) => {
          const t = p.locator(`[data-tool="${name}"]`);
          await t.scrollIntoViewIfNeeded();
          await t.click();
          await p.waitForTimeout(500);
        };
        const msg = "Remember the bus that never came? Best wrong turn ever. Same time next year?";
        // s1: the card keeps one size on every tab (Photo, Words, then the Message tab, with its keyboard-sized panel)
        await shot(`b11e-s1-card-photo-${w}`, edw, async (p) => { await p.waitForTimeout(1000); }, false);
        await shot(`b11e-s1-card-words-${w}`, edw, async (p) => { await toolw("words")(p); }, false);
        await shot(`b11e-s1-card-message-${w}`, edw, async (p) => {
          await p.getByRole("tab", { name: "Note" }).click();
          await p.getByRole("textbox", { name: "Your message" }).fill(msg);
          await p.getByRole("textbox", { name: "Your message" }).focus();
          await p.waitForTimeout(900);
          if (w === 320) await assertToolRowClear(p, "b11e-s1-card-message-320");
        }, false, "[data-composer]");
        // s2: labelled wax seal rows, and the coffee ring in the empty corner
        await shot(`b11e-s2-wax-seal-${w}`, edw, async (p) => {
          await p.getByRole("tab", { name: "Note" }).click();
          await p.getByRole("textbox", { name: "Your message" }).fill(msg);
          await toolw("seal")(p);
          await p.getByRole("button", { name: "Gold wax", exact: true }).click();
          await p.getByRole("button", { name: "Seal design: Crest" }).click();
          await p.waitForTimeout(700);
        }, false);
        await shot(`b11e-s2-coffee-ring-${w}`, edw, async (p) => {
          await p.getByRole("tab", { name: "Note" }).click();
          await p.getByRole("textbox", { name: "Your message" }).fill(msg);
          await toolw("touches")(p);
          await p.getByRole("button", { name: "Coffee ring" }).click();
          await p.waitForTimeout(800);
        }, false);
        // s3: gold lettering gets a scrim; a taped print puts the words on the margin
        await shot(`b11e-s3-gold-scrim-${w}`, edw, async (p) => {
          await toolw("colour")(p);
          await p.getByRole("button", { name: "Gold words" }).click();
          await p.waitForTimeout(800);
        }, false);
        await shot(`b11e-s3-taped-margin-${w}`, edw, async (p) => {
          await p.locator('[data-fit-choice="taped"]').click();
          await p.waitForTimeout(900);
        }, false);
        await shot(`b11e-s3-border-margin-${w}`, edw, async (p) => {
          await p.locator('[data-fit-choice="border"]').click();
          await p.waitForTimeout(900);
        }, false);
        // s4: the stamp album (uncollected stamps and their dates), the shelf line, and a seal pressed
        await shot(`b11e-s4-stamp-album-${w}`, "/postcards/stamps", async (p) => { await p.waitForTimeout(800); }, true);
        await shot(`b11e-s4-shelf-${w}`, "/postcards", async (p) => { await p.locator("[data-stamp-album-link]").scrollIntoViewIfNeeded(); await p.waitForTimeout(600); }, false);
        await shot(`b11e-s4-seal-pressed-${w}`, `/postcards/${pressCard.id}`, async (p) => {
          await p.getByRole("button", { name: "Seal: Love it" }).click();
          await p.waitForTimeout(1200);
          await p.getByRole("region", { name: "Seal it back" }).scrollIntoViewIfNeeded();
          await p.waitForTimeout(500);
        }, false);
        // s5: the countdown slide
        await shot(`b11e-s5-countdown-slide-${w}`, "/", async (p) => {
          await p.locator("[data-stories] [data-story='trip'] button").first().click();
          await p.waitForTimeout(500);
          await p.getByRole("button", { name: "Next" }).click();
          await p.waitForTimeout(900);
        }, false);
      }
      if (before) await page.setViewportSize(before);
    }

    // --- Passport Been tab (part P1): full, and long names, at 320 / 360 / 390 ---
    {
      const before = page.viewportSize();
      for (const w of [320, 360, 390] as const) {
        await page.setViewportSize({ width: w, height: 780 });
        await shot(`P1-been-full-${w}`, "/passport?all=1");
      }
      // Long names: a country with a long name, and two long city stops at home.
      await db.account.update({ where: { id: acc.id }, data: { homeCountry: "IN" } });
      await db.group.create({
        data: {
          name: "Balkans", type: "trip", currency: "EUR", inviteCode: `shotsbalk${now.toString(36)}`, tripStart: "2026-06-02", tripEnd: "2026-06-09", tripPlace: "Sarajevo, Mostar", tripCountry: "BA",
          members: { create: [{ name: "Varun", accountId: acc.id, claimedAt: new Date() }, { name: "Ravi" }] },
        },
      });
      await db.group.create({
        data: {
          name: "South tip", type: "trip", currency: "INR", inviteCode: `shotssouth${now.toString(36)}`, tripStart: "2026-07-01", tripEnd: "2026-07-04", tripPlace: "Thiruvananthapuram, Kanyakumari", tripCountry: "IN",
          members: { create: [{ name: "Varun", accountId: acc.id, claimedAt: new Date() }, { name: "Ravi" }] },
        },
      });
      for (const w of [320, 360, 390] as const) {
        await page.setViewportSize({ width: w, height: 780 });
        await shot(`P1-been-long-names-${w}`, "/passport?all=1");
      }
      await shot("P1-passport-book", "/passport?book=1", undefined, false);
      if (before) await page.setViewportSize(before);
    }
  }
}
// ===== MOMENTS (part M1): the strip, Our moments, the add form, the viewer, the report page and a Home story frame, at 320 / 360 / 390 =====
// A trip group made straight in the database with three people; each state is photographed as the person who sees it. (Local copy only.)
if (!hosted) {
  const db = patient((await import("../src/lib/db")).db);
  const tag = Date.now().toString(36);
  const acct = (n: string) => db.account.create({ data: { email: `shots-mo-${n.toLowerCase()}-${tag}@uat.loopin.test`, name: n } });
  const [varu, nupur, riya] = [await acct("Varu"), await acct("Nupur"), await acct("Riya")];
  // Real photos of the trips' place (these trips are Phuket and Koh Samui, so the build's downloaded Thai island pictures: boats, beaches,
  // cliffs; not Bangkok's temples), sent through the same form and /api/moment route a phone uses (the form shrinks them to 1600 / 480 px).
  // Never the app icon or a hand-made file: those hide real picture problems.
  const photos = realPhotos("thai-islands");
  let turn = 0;
  const nextPhoto = () => photos[turn++ % photos.length];
  // The moments trips ran 14 to 10 days before the run (India's calendar), the "just back" state these screens were approved in. Fixed
  // dates (10-14 Nov) aged out: Home only tells stories for trips that are on or recently over, so by 30 Nov its story circles had gone.
  // The moment helpers below still name days "2026-11-10".."2026-11-14": that only picks the Day chip (Day 1..5), whatever the real dates.
  const istDay = (plus: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(Date.now() + plus * 86_400_000));
  const momentsStart = istDay(-14);
  // The members join well before Riya leaves (someone who "joined" after the day they left would be dropped as a later joiner).
  const trip = async (name: string, riyaLeft?: Date, place = "Phuket") => {
    const joinedAt = (ms: number) => new Date((riyaLeft ? riyaLeft.getTime() - 3 * 3_600_000 : Date.now()) - ms);
    return db.group.create({
      data: {
        name, type: "trip", currency: "THB", inviteCode: `shotsmo${tag}${Math.random().toString(36).slice(2, 6)}`, tripStart: momentsStart, tripEnd: istDay(-10), tripPlace: place, tripCountry: "TH",
        members: {
          create: [
            { name: "Varu", accountId: varu.id, claimedAt: new Date(), createdAt: joinedAt(5000) },
            { name: "Nupur", accountId: nupur.id, claimedAt: new Date(), createdAt: joinedAt(4000) },
            { name: "Riya", accountId: riya.id, claimedAt: new Date(), createdAt: joinedAt(3000), ...(riyaLeft ? { leftAt: riyaLeft } : {}) },
          ],
        },
      },
      include: { members: true },
    });
  };
  const mins = (m: number) => new Date(Date.now() - m * 60_000);
  const uploaders = new Map<string, Page>();
  const uploader = async (acc: { id: string }) => {
    let up = uploaders.get(acc.id);
    if (!up) {
      const c = await browser.newContext({ viewport: screen, deviceScaleFactor: 1, ...(ios ? { isMobile: true, hasTouch: true } : {}), colorScheme: "dark", locale: "en-IN", timezoneId: "Asia/Kolkata" });
      await c.addCookies([{ name: SESSION_COOKIE, value: await encodeSession({ m: {}, a: acc.id, v: 0 }), url: base }]);
      up = await c.newPage();
      uploaders.set(acc.id, up);
    }
    return up;
  };
  // Adds one moment the way a person does (the real form), then sets its "when" so the list reads like a real trip.
  const put = async (g: Awaited<ReturnType<typeof trip>>, by: "Varu" | "Nupur" | "Riya", acc: { id: string }, caption: string, takenOn: string, at: Date) => {
    const up = await uploader(acc);
    await gotoQuiet(up, `${base}/groups/${g.id}/moments/new`);
    await up.getByLabel("Choose a photo").setInputFiles(nextPhoto());
    await up.locator('img[alt="Your photo"]').waitFor({ timeout: 20_000 });
    if (caption) await up.getByPlaceholder("The boat we almost missed").fill(caption);
    if (takenOn) await up.getByRole("button", { name: `Day ${Number(takenOn.slice(8)) - 9}`, exact: true }).click();
    await up.getByRole("button", { name: "Add moment" }).click();
    await up.waitForURL(/\/moments$/, { timeout: 30_000 });
    const row = await db.moment.findFirstOrThrow({ where: { groupId: g.id, authorId: g.members.find((m) => m.name === by)!.id, caption }, orderBy: { createdAt: "desc" }, select: { id: true } });
    return db.moment.update({ where: { id: row.id }, data: { createdAt: at } });
  };
  const lone = await trip("Goa long weekend", undefined, "Goa");
  const thai = await trip("Thailand trip");
  const first = await put(thai, "Nupur", nupur, "The boat we almost missed 😂", "2026-11-12", mins(12));
  await put(thai, "Riya", riya, "Worth the early alarm.", "2026-11-11", mins(90));
  await put(thai, "Varu", varu, "Sunset at Railay", "2026-11-10", mins(200));
  await put(thai, "Nupur", nupur, "Noodles at midnight", "2026-11-13", mins(300));
  await put(thai, "Riya", riya, "Last one from the pier", "2026-11-14", mins(400));
  for (const [by, emoji] of [["Varu", "😂"], ["Riya", "😂"], ["Nupur", "❤️"]] as const) await db.momentReaction.create({ data: { momentId: first.id, memberId: thai.members.find((m) => m.name === by)!.id, emoji } });
  const single = await trip("Krabi weekend", undefined, "Krabi");
  await put(single, "Nupur", nupur, "The boat we almost missed 😂", "2026-11-12", mins(12));
  const crowd = await trip("Phi Phi islands", undefined, "Phi Phi");
  const lines = ["Longtail boats at dawn", "Cold coconut, finally", "Monkey beach", "Riya vs the waves", "Snorkel day", "Dinner on the sand", "Last ferry back", "The view from the hostel"];
  for (let i = 0; i < lines.length; i++) await put(crowd, i % 2 ? "Nupur" : "Riya", i % 2 ? nupur : riya, lines[i], `2026-11-${10 + (i % 5)}`, mins(30 + i * 90));
  const gone = await trip("Koh Samui, Riya left", mins(60)); // Riya left an hour ago
  await put(gone, "Nupur", nupur, "Before she left", "2026-11-11", mins(300));
  await put(gone, "Nupur", nupur, "After she left (hidden from Riya)", "2026-11-12", mins(10));
  for (const up of uploaders.values()) await up.context().close();
  const longCaption = "A caption of exactly eighty characters, to see how it wraps on a small phone!!!!"; // 80

  const shots = async (who: { id: string }, widths: readonly number[], list: [string, string, ((p: Page) => Promise<void>)?, boolean?][]) => {
    const c = await browser.newContext({ viewport: screen, deviceScaleFactor: desktop ? 1 : 2, ...(ios ? { isMobile: true, hasTouch: true } : {}), colorScheme: "dark", reducedMotion: "reduce", locale: "en-IN", timezoneId: "Asia/Kolkata" });
    await c.addCookies([{ name: SESSION_COOKIE, value: await encodeSession({ m: {}, a: who.id, v: 0 }), url: base }]);
    const p = await c.newPage();
    for (const w of widths) {
      await p.setViewportSize({ width: w, height: 780 });
      for (const [name, path, prepare, full] of list) {
        try {
          await gotoQuiet(p, base + path);
          await p.waitForTimeout(700);
          if (prepare && !(await prepared(`M1-${name}-${w}`, () => prepare(p)))) continue;
          await assertMomentPhotosDecoded(p, `M1-${name}-${w}`); // fails the screenshot (✗) if any moment picture did not draw
          await fullShot(p, `${out}/M1-${name}-${w}.png`, full ?? true);
          console.log("✓", `M1-${name}-${w}`);
        } catch (e) {
          console.log("✗", `M1-${name}-${w}`, String(e).split("\n")[0]);
        }
      }
    }
    await c.close();
  };
  const W = [320, 360, 390] as const;
  const photo = async (p: Page) => {
    await p.getByLabel("Choose a photo").setInputFiles(photos[0]);
    await p.locator('img[alt="Your photo"]').waitFor();
  };
  await shots(varu, W, [
    ["strip-empty", `/groups/${lone.id}`, undefined, false],
    ["strip-with-moments", `/groups/${thai.id}`, undefined, false],
    ["moments-one", `/groups/${single.id}/moments`, undefined, true],
    ["moments-many", `/groups/${crowd.id}/moments`, undefined, true],
    ["moments", `/groups/${thai.id}/moments`, undefined, true],
    ["add-empty", `/groups/${thai.id}/moments/new`, undefined, false],
    ["add-photo", `/groups/${thai.id}/moments/new`, async (p) => {
      await photo(p);
      await p.getByPlaceholder("The boat we almost missed").fill("The boat we almost missed 😂");
      await p.getByRole("button", { name: "Day 3", exact: true }).click();
    }, true],
    ["add-80-characters", `/groups/${thai.id}/moments/new`, async (p) => {
      await photo(p);
      await p.getByPlaceholder("The boat we almost missed").fill(longCaption);
      await p.getByRole("button", { name: "Day 5", exact: true }).click();
    }, true],
    ["viewer", `/groups/${thai.id}/moments/${first.id}`, undefined, true],
    ["viewer-reactions", `/groups/${thai.id}/moments/${first.id}`, async (p) => {
      await p.locator("[data-reactions] summary[aria-label='React']").click();
    }, true],
    // s6: the picker opens right under the "+" (the page scrolls to fit), with a small pointer; the viewport only, not the whole page
    ["viewer-reactions-fit", `/groups/${thai.id}/moments/${first.id}`, async (p) => {
      await p.locator("[data-reactions]").scrollIntoViewIfNeeded();
      await p.locator("[data-reactions] summary[aria-label='React']").click();
      await p.waitForTimeout(900);
    }, false],
    // Moments are Memories only: Home's one polaroid (fixed layout), then the Memories page, then the same page filtered to one group.
    ["home-memories-collapsed", "/", async (p) => {
      await p.locator("[data-memories-row]").waitFor({ timeout: 10_000 });
      await p.locator("[data-memories-row]").scrollIntoViewIfNeeded();
    }, false],
    ["memories-page", "/memories", async (p) => {
      await p.locator("[data-memories-card]").first().waitFor({ timeout: 10_000 });
    }, false],
    ["memories-chips", "/memories", async (p) => {
      await p.locator("[data-memories-filter]").first().waitFor({ timeout: 10_000 });
    }, false],
    ["memories-page-filtered", `/memories?g=${thai.id}`, async (p) => {
      await p.locator("[data-memories-card]").first().waitFor({ timeout: 10_000 });
    }, false],
  ]);
  // As the author, the "⋯" menu has Delete; as someone else it has Report and Block.
  await shots(nupur, W, [["menu-author", `/groups/${thai.id}/moments/${first.id}`, async (p) => { await p.locator("[data-moment-menu] summary").click(); }, true]]);
  await shots(riya, W, [
    ["menu-other", `/groups/${thai.id}/moments/${first.id}`, async (p) => { await p.locator("[data-moment-menu] summary").click(); }, true],
    ["report", `/report?kind=moment&id=${first.id}&back=${encodeURIComponent(`/groups/${thai.id}/moments/${first.id}`)}`, undefined, true],
  ]);
  // Riya left an hour ago: she sees "Before she left", no Add button, and not the newer moment.
  await shots(riya, W, [["leaver", `/groups/${gone.id}/moments`, undefined, true]]);

  // ===== GROUP PAGE (batch R4): Overview / Expenses / People / Memories, Trip recap, the left view =====
  // Same trips as above, plus a few expenses so the pass, Recent expenses and People have something to say. Names: G*-name at 390, and
  // n320-G*-name / n360-G*-name for the narrow phones (the same pattern as the other narrow shots).
  const ymd = (plus: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(Date.now() + plus * 86_400_000));
  // One equal expense (amount in minor units, divisible by 3 so the shares add up exactly), paid by `by`, `ago` minutes ago.
  const spend = async (g: Awaited<ReturnType<typeof trip>>, description: string, amount: number, by: string, ago: number) => {
    const paidById = g.members.find((m) => m.name === by)!.id;
    const when = mins(ago);
    await db.expense.create({
      data: {
        groupId: g.id, description, amount, splitType: "equal", forMode: "everyone", category: guessCategory(description), paidById,
        originalAmount: amount, originalCurrency: g.currency, baseCurrency: g.currency, convertedAmount: amount, createdById: paidById, spentAt: when, createdAt: when,
        shares: { create: g.members.map((m) => ({ memberId: m.id, amount: amount / g.members.length })) },
      },
    });
  };
  // Thailand trip: Nupur paid more than Varu, so Varu owes (a boarding pass with a Pay button).
  await spend(thai, "Dinner at the night market", 450000, "Nupur", 200);
  await spend(thai, "Longtail boat to Railay", 240000, "Varu", 260);
  await spend(thai, "Hotel in Phuket", 1500000, "Nupur", 400);
  await spend(thai, "Grab to the pier", 90000, "Riya", 90);
  // A trip that has ended, with moments and enough expenses for the Memories tab to say so. Made on the same dates as the others so the
  // Day chips work, then moved back into the past (the moments' days move with it).
  const over = await trip("Phuket, trip over", undefined, "Phuket");
  {
    uploaders.clear(); // the earlier uploader pages were closed above
    const old = 36_000; // minutes: about 25 days ago
    const up = [["Nupur", nupur, "Sunrise from the viewpoint", "2026-11-10"], ["Riya", riya, "The best pad thai of the trip", "2026-11-11"], ["Varu", varu, "Everyone on the ferry", "2026-11-12"], ["Nupur", nupur, "Goodbye, Phuket", "2026-11-14"]] as const;
    for (let i = 0; i < up.length; i++) await put(over, up[i][0], up[i][1], up[i][2], up[i][3], mins(old + i * 60));
    for (const u of uploaders.values()) await u.context().close();
    uploaders.clear();
    await spend(over, "Hotel in Phuket", 1500000, "Nupur", old + 600);
    await spend(over, "Dinner at the night market", 450000, "Varu", old + 500);
    await spend(over, "Longtail boat to Railay", 240000, "Riya", old + 400);
    const start = ymd(-30);
    await db.group.update({ where: { id: over.id }, data: { tripStart: start, tripEnd: ymd(-26) } });
    for (const m of await db.moment.findMany({ where: { groupId: over.id }, select: { id: true, takenOn: true } }))
      if (m.takenOn) await db.moment.update({ where: { id: m.id }, data: { takenOn: ymd(-30 + Math.round((Date.parse(m.takenOn) - Date.parse(momentsStart)) / 86_400_000)) } });
  }
  // The group where Riya left an hour ago: a few expenses from before she left, so her view has a pass and rows.
  await spend(gone, "Hotel in Koh Samui", 900000, "Nupur", 500);
  await spend(gone, "Boat to the island", 300000, "Riya", 450);

  // Home's story circles need the trips to have something to tell (today's spending), so they are shot here, after the expenses above.
  await shots(varu, W, [["home-story-circles", "/", async (p) => {
    await p.locator("[data-stories] [data-story-label]").first().waitFor({ timeout: 15_000 });
  }, false]]);
  // `strict`: the picture is only worth taking if its preparation worked (a screen that never reached the state it should show): a failure is
  // printed as "✗ ... (STRICT)" and makes the whole run end with a failure, instead of quietly saving the wrong screen.
  const gshots = async (who: { id: string }, list: { name: string; path: string; prepare?: (p: Page) => Promise<void>; full?: boolean; widths?: readonly number[]; strict?: boolean; marker?: string }[]) => {
    const c = await browser.newContext({ viewport: screen, deviceScaleFactor: desktop ? 1 : 2, ...(ios ? { isMobile: true, hasTouch: true } : {}), colorScheme: "dark", reducedMotion: "reduce", locale: "en-IN", timezoneId: "Asia/Kolkata" });
    await c.addCookies([{ name: SESSION_COOKIE, value: await encodeSession({ m: {}, a: who.id, v: 0 }), url: base }]);
    const p = await c.newPage();
    for (const s of list) {
      for (const w of s.widths ?? [390]) {
        const name = w === 390 ? s.name : `n${w}-${s.name}`;
        try {
          await p.setViewportSize({ width: w, height: 780 });
          await gotoQuiet(p, base + s.path);
          await p.waitForTimeout(800);
          await assertRealScreen(p, name, s.marker, { path: s.path });
          if (s.prepare && !(await prepared(name, () => s.prepare!(p)))) continue;
          await assertRealScreen(p, name, s.marker, { path: s.path });
          await assertMomentPhotosDecoded(p, name);
          await fullShot(p, `${out}/${name}.png`, s.full ?? true);
          console.log("✓", name);
        } catch (e) {
          console.log("✗", name, s.strict ? "(STRICT: not saved)" : "", String(e).split("\n")[0]);
          if (s.strict) process.exitCode = 1;
        }
      }
    }
    await c.close();
  };
  const gt = `/groups/${thai.id}`;
  await gshots(varu, [
    { name: "G1-trip-overview", path: gt, widths: [390, 320, 360] },
    { name: "G2-trip-expenses", path: `${gt}?tab=activity` },
    { name: "G3-trip-people", path: `${gt}?tab=balances` },
    { name: "G4-trip-memories", path: `${gt}?tab=memories`, widths: [390, 360] },
    { name: "G5-trip-recap", path: `${gt}?tab=charts` },
    { name: "G6-trip-memories-after", path: `/groups/${over.id}?tab=memories` },
  ]);
  // Home's Memories (right after the story circles): the one fixed polaroid, then the Memories page (all groups, then filtered to one), at 390 and the
  // narrowest phone (320), then one tapped open:
  // the moment big, Back going home. The same Home with no moments is 01-home / 69-home-full (no Memories row at all).
  await gshots(varu, [
    {
      name: "H2-home-memories",
      path: "/",
      widths: [390, 320],
      full: false,
      prepare: async (p) => {
        await p.locator("[data-memories-row]").waitFor({ timeout: 10_000 });
        await p.locator("[data-memories-row]").scrollIntoViewIfNeeded();
      },
    },
    {
      name: "H2a-memories-page",
      path: "/memories",
      widths: [390, 320],
      full: false,
      prepare: async (p) => {
        await p.locator("[data-memories-card]").first().waitFor({ timeout: 10_000 });
      },
    },
    {
      name: "H2a2-memories-page-filtered",
      path: "/memories",
      widths: [390, 320],
      full: false,
      prepare: async (p) => {
        // The first group chip after "All groups" (the page is server-rendered: a tap is a new page).
        await p.locator("[data-memories-filter]:not([data-memories-filter='all'])").first().click();
        await p.waitForURL(/\/memories\?g=/, { timeout: 15_000 });
        await p.locator("[data-memories-card]").first().waitFor({ timeout: 10_000 });
      },
    },
    {
      name: "H2b-home-memory-open",
      path: "/",
      full: false,
      prepare: async (p) => {
        await p.locator("[data-memory]").first().click();
        await p.waitForURL(/\/moments\/[^/]+\?from=home/, { timeout: 15_000 });
        await p.waitForTimeout(600);
      },
    },
  ]);
  // Riya left an hour ago: her tabs (Overview / Expenses / People / Memories) with the "You left on" banner, and Memories up to that day.
  await gshots(riya, [
    { name: "G10-leaver-view", path: `/groups/${gone.id}` },
    { name: "G10b-leaver-people", path: `/groups/${gone.id}?tab=balances` },
    { name: "G10c-leaver-memories", path: `/groups/${gone.id}?tab=memories` },
  ]);
  // Left groups, closed groups and someone else's move-out (the "people who left, and non-admin views" batch).
  {
    const hotel = await db.expense.findFirstOrThrow({ where: { groupId: gone.id, description: "Hotel in Koh Samui" }, select: { id: true } });
    // A trip Varu has closed, and a closed flat with a shopping list; plus an open flat where Nupur (not the admin) opens Riya's move-out.
    const shut = await trip("Goa 2025", undefined, "Goa");
    await db.group.update({ where: { id: shut.id }, data: { closed: true, closedAt: new Date() } });
    const flatOf = (name: string, closed: boolean) =>
      db.group.create({
        data: {
          name, type: "home", currency: "INR", inviteCode: `shotsfl${tag}${Math.random().toString(36).slice(2, 6)}`, ...(closed ? { closed: true, closedAt: new Date() } : {}),
          members: {
            create: [
              { name: "Varu", accountId: varu.id, claimedAt: new Date(), createdAt: new Date(Date.now() - 5000) },
              { name: "Nupur", accountId: nupur.id, claimedAt: new Date(), createdAt: new Date(Date.now() - 4000) },
              { name: "Riya", accountId: riya.id, claimedAt: new Date(), createdAt: new Date(Date.now() - 3000) },
            ],
          },
        },
        include: { members: true },
      });
    const shutFlat = await flatOf("Flat 402 (closed)", true);
    for (const [text, by] of [["Bread", "Nupur"], ["Eggs", "Riya"], ["Dish soap", "Varu"]] as const)
      await db.listItem.create({ data: { groupId: shutFlat.id, text, addedById: shutFlat.members.find((m) => m.name === by)!.id } });
    const liveFlat = await flatOf("Flat 402", false);
    const riyaIn = liveFlat.members.find((m) => m.name === "Riya")!.id;
    // Riya's "Groups you left" row folded, then tapped open (she left Koh Samui an hour ago).
    await gshots(riya, [
      { name: "L1-groups-left-folded", path: "/groups", full: false },
      {
        name: "L1b-groups-left-open",
        path: "/groups",
        full: false,
        prepare: async (p) => {
          await p.locator("[data-left-groups] summary").click();
          await p.locator("[data-left-group]").first().waitFor({ timeout: 10_000 });
        },
      },
      { name: "L2-leaver-expense-open", path: `/groups/${gone.id}?tab=activity&open=${hotel.id}` },
      { name: "L3-leaver-people", path: `/groups/${gone.id}/people` },
      { name: "L4-leaver-pay", path: `/groups/${gone.id}/pay`, full: false },
    ]);
    await gshots(varu, [
      { name: "L5-closed-pay", path: `/groups/${shut.id}/pay`, full: false },
      { name: "L6-closed-flat-list", path: `/groups/${shutFlat.id}?tab=list` },
    ]);
    await gshots(nupur, [{ name: "L7-move-out-not-admin", path: `/groups/${liveFlat.id}/people/${riyaIn}/move` }]);
    // "Settling up only" (24 Nov): Riya moved out on 10 Nov and was brought back to settle (her payment was marked "Not received"). Her old balance
    // stays; she is tagged on People, and "Riya has moved back in" is the way back. Seeded the way the app writes it: the row is back in the flat and
    // the bring-back line carries the hidden `settling` flag and her old last day.
    const settleFlat = await flatOf("Flat 402 (settling)", false);
    const settleId = (n: string) => settleFlat.members.find((m) => m.name === n)!.id;
    const rent = 9000000;
    await db.expense.create({
      data: {
        groupId: settleFlat.id, description: "Rent", amount: rent, splitType: "equal", forMode: "everyone", category: guessCategory("Rent"), paidById: settleId("Varu"),
        originalAmount: rent, originalCurrency: "INR", baseCurrency: "INR", convertedAmount: rent, createdById: settleId("Varu"),
        shares: { create: settleFlat.members.map((m) => ({ memberId: m.id, amount: rent / 3 })) },
      },
    });
    const lastDay = new Date("2026-11-10T12:00:00Z");
    // Settling up only needs a move-out line right before the bring-back (a trip leaver or a removal is just a member again).
    const moveOutLine = (groupId: string, who: string, by: string) =>
      db.groupEvent.create({
        data: { groupId, actorId: by, kind: "member_left", touches: who, text: "marked Riya as moved out (last day 10 Nov 2026)", undo: JSON.stringify({ type: "member_set", memberId: who, data: { leftAt: null }, moveOut: { bills: [] } }) },
      });
    await moveOutLine(settleFlat.id, settleId("Riya"), settleId("Varu"));
    await db.groupEvent.create({
      data: {
        groupId: settleFlat.id, actorId: settleId("Varu"), kind: "member_rejoined", touches: settleId("Riya"),
        text: "brought Riya back into Flat 402 (settling) until the ₹30,000 is sorted",
        undo: JSON.stringify({ type: "member_set", memberId: settleId("Riya"), data: { leftAt: lastDay.toISOString() }, settling: true }),
      },
    });
    const settlePeople = `/groups/${settleFlat.id}/people`;
    const openRiya = async (p: Page) => {
      await p.locator("[data-settling-only]").first().waitFor({ timeout: 10_000 });
      // The tag sits in the row's own summary (a row can hold a second, inner details), so tap that summary itself.
      await p.locator("summary", { has: p.locator("[data-settling-only]") }).first().click();
      await p.locator("[data-moved-back-in]").first().waitFor({ timeout: 10_000 });
    };
    // The People page with the tag and the "has moved back in" button; then the question asked when the button is tapped (a phone's own
    // confirm box, which a picture can't hold: its words are saved next to the pictures instead).
    await gshots(varu, [
      { name: "S1-people-settling-only", path: settlePeople, prepare: openRiya, widths: [390, 320], strict: true, marker: "[data-settling-only]" },
      {
        // The picture is People after the question was dismissed (nothing changed); the words asked are checked against the app's own text.
        name: "S2-moved-back-in-after-cancel",
        path: settlePeople,
        strict: true,
        marker: "[data-settling-only]",
        prepare: async (p) => {
          await openRiya(p);
          let said = "";
          p.once("dialog", async (d) => {
            said = d.message();
            await d.dismiss();
          });
          await p.locator("[data-moved-back-in] button").first().click();
          await p.waitForTimeout(400);
          writeFileSync(`${out}/S2-moved-back-in-confirm-words.txt`, `${said}\n`);
          console.log("  confirm question:", said);
          const { confirmMovedBack } = await import("../src/lib/settling");
          if (said !== confirmMovedBack("Riya")) throw new Error(`the confirm question was "${said}", not the app's own words`);
        },
      },
    ]);
    // The same People page seen by someone who is settling up only too: a flat where Nupur and Riya are both settling (Varu is the only full
    // member). Riya sees Nupur tagged, and is NOT offered "moved back in" for her (only a full member can mark that).
    const twoFlat = await flatOf("Flat 402 (two settling)", false);
    const twoId = (n: string) => twoFlat.members.find((m) => m.name === n)!.id;
    for (const who of ["Nupur", "Riya"]) {
      await moveOutLine(twoFlat.id, twoId(who), twoId("Varu"));
      await db.groupEvent.create({
        data: {
          groupId: twoFlat.id, actorId: twoId("Varu"), kind: "member_rejoined", touches: twoId(who),
          text: `brought ${who} back into Flat 402 (two settling) until the money is sorted`,
          undo: JSON.stringify({ type: "member_set", memberId: twoId(who), data: { leftAt: lastDay.toISOString() }, settling: true }),
        },
      });
    }
    await gshots(riya, [
      {
        name: "S1b-people-as-settling-viewer",
        path: `/groups/${twoFlat.id}/people`,
        strict: true,
        marker: "[data-settling-only]",
        prepare: async (p) => {
          await p.locator("[data-settling-only]").first().waitFor({ timeout: 10_000 });
          await p.locator("summary", { has: p.locator("[data-settling-only]") }).first().click();
          if (await p.locator("[data-moved-back-in]").count()) throw new Error("a settling person was offered the moved-back-in button");
        },
      },
    ]);
    // A flat of Varu, Nupur, Dev and Riya, with Riya settling up only (owing her quarter of the rent): used for the move-out pictures below.
    // `joined`: Nupur and Dev have accounts (can be asked); otherwise they are only names (nobody staying has joined).
    const settlingFour = async (name: string, joined: boolean) => {
      const dev = joined ? await acct("Dev") : null;
      const when = (ms: number) => new Date(Date.now() - ms);
      const g4 = await db.group.create({
        data: {
          name, type: "home", currency: "INR", inviteCode: `shotsfl${tag}${Math.random().toString(36).slice(2, 6)}`,
          members: {
            create: [
              { name: "Varu", accountId: varu.id, claimedAt: new Date(), createdAt: when(5000) },
              { name: "Nupur", ...(joined ? { accountId: nupur.id, claimedAt: new Date() } : {}), createdAt: when(4000) },
              { name: "Dev", ...(dev ? { accountId: dev.id, claimedAt: new Date() } : {}), createdAt: when(3500) },
              { name: "Riya", accountId: riya.id, claimedAt: new Date(), createdAt: when(3000) },
            ],
          },
        },
        include: { members: true },
      });
      const id4 = (n: string) => g4.members.find((m) => m.name === n)!.id;
      const rent4 = 12000000; // Varu paid; 3,000,000 each. Varu +9,000,000; the others -3,000,000.
      await db.expense.create({
        data: {
          groupId: g4.id, description: "Rent", amount: rent4, splitType: "equal", forMode: "everyone", category: guessCategory("Rent"), paidById: id4("Varu"),
          originalAmount: rent4, originalCurrency: "INR", baseCurrency: "INR", convertedAmount: rent4, createdById: id4("Varu"),
          shares: { create: g4.members.map((m) => ({ memberId: m.id, amount: rent4 / 4 })) },
        },
      });
      await moveOutLine(g4.id, id4("Riya"), id4("Varu"));
      await db.groupEvent.create({
        data: {
          groupId: g4.id, actorId: id4("Varu"), kind: "member_rejoined", touches: id4("Riya"), text: `brought Riya back into ${name} until the ₹30,000 is sorted`,
          undo: JSON.stringify({ type: "member_set", memberId: id4("Riya"), data: { leftAt: lastDay.toISOString() }, settling: true }),
        },
      });
      return { g4, id4 };
    };
    // "A flatmate covers it" (24 Nov): Varu (owed 90,000) moves out while Riya, who owes 30,000 of it, is only settling up. Nupur and Dev, who stay, pay Varu
    // their own 60,000; one of them covers Riya's 30,000 (Nupur by default, Dev can be picked), and Riya then owes them. The line and the "Who covers it"
    // picker are on the move-out page.
    const covers = await settlingFour("Flat 402 (covers)", true);
    await gshots(varu, [
      {
        name: "S4-move-out-flatmate-covers",
        path: `/groups/${covers.g4.id}/people/${covers.id4("Varu")}/move`,
        widths: [390, 320],
        strict: true,
        prepare: async (p) => {
          await p.locator("[data-cover-pick]").waitFor({ timeout: 10_000 });
          await p.locator("[data-cover-line]").first().waitFor({ timeout: 10_000 });
        },
      },
    ]);
    // The same move-out where nobody staying has joined Loopin (Nupur and Dev are only names): no one is chosen, the picker shows with the staying names,
    // and the payments and the confirm button appear only once one is picked. (The first picture is the state before picking.)
    const nobody = await settlingFour("Flat 402 (nobody joined)", false);
    await gshots(varu, [
      {
        name: "S8-move-out-pick-who-covers",
        path: `/groups/${nobody.g4.id}/people/${nobody.id4("Varu")}/move`,
        widths: [390, 320],
        strict: true,
        prepare: async (p) => {
          await p.locator("[data-cover-needed]").waitFor({ timeout: 10_000 });
          await p.locator("[data-cover-pick]").waitFor({ timeout: 10_000 });
          if (await p.getByRole("button", { name: /mark as moved out/i }).count()) throw new Error("the confirm button should not show before someone is picked");
        },
      },
    ]);
    // "Can you cover this?" (24 Nov): Varu moved out of a flat where Riya, still settling up, owed part of what Varu was owed. Nupur, who stays, was set to
    // cover it, but Varu was the one confirming, so Nupur is asked on her Settle screen. Seeded the way the move-out writes it (a payment that asks Nupur, and the
    // move-out line that names it as a covering payment).
    const coverFlat = await flatOf("Flat 402 (cover)", false);
    const coverId = (n: string) => coverFlat.members.find((m) => m.name === n)!.id;
    const coverPay = await db.payment.create({ data: { groupId: coverFlat.id, fromId: coverId("Nupur"), toId: coverId("Varu"), amount: 3000000, createdById: coverId("Varu"), needsOk: true } });
    await db.member.update({ where: { id: coverId("Varu") }, data: { leftAt: new Date("2026-11-24T12:00:00Z") } });
    await db.groupEvent.create({
      data: {
        groupId: coverFlat.id, actorId: coverId("Varu"), kind: "member_left", touches: coverId("Varu"), text: "moved out (last day 24 Nov 2026)",
        undo: JSON.stringify({ type: "member_set", memberId: coverId("Varu"), data: { leftAt: null }, moveOut: { bills: [], money: { currency: "INR", shares: [], payments: [{ id: coverPay.id, fromId: coverId("Nupur"), toId: coverId("Varu"), amount: 3000000 }], coverIds: [coverPay.id], eventIds: [] } } }),
      },
    });
    await gshots(nupur, [
      {
        name: "S5-settle-can-you-cover", path: `/groups/${coverFlat.id}/settle`, full: false, widths: [390, 320], strict: true,
        prepare: async (p) => {
          await p.locator("[data-waiting-cover]").first().waitFor({ timeout: 10_000 });
        },
      },
      // "Needs you" (the notifications page, from the bell on Home) shows the same question to Nupur (the one asked), and not to Varu (who is owed).
      {
        name: "S7-home-needs-you-cover", path: "/notifications", full: false, widths: [390, 320], strict: true,
        prepare: async (p) => {
          await p.getByText(/Can you cover this\?/).first().waitFor({ timeout: 10_000 });
          await p.getByText(/Can you cover this\?/).first().scrollIntoViewIfNeeded();
        },
      },
    ]);
    // "Can you take this on?" (24 Nov), the other way round: Varu moved out owing Riya (who is still settling up). Nupur, who stays, takes it on: Varu pays her
    // now, and she then owes Riya. Seeded as the move-out writes it (a payment that asks Nupur, named in the move-out line as `coverToIds`).
    const takeFlat = await flatOf("Flat 402 (take on)", false);
    const takeId = (n: string) => takeFlat.members.find((m) => m.name === n)!.id;
    const takePay = await db.payment.create({ data: { groupId: takeFlat.id, fromId: takeId("Varu"), toId: takeId("Nupur"), amount: 3000000, createdById: takeId("Varu"), needsOk: true } });
    await db.member.update({ where: { id: takeId("Varu") }, data: { leftAt: new Date("2026-11-24T12:00:00Z") } });
    await db.groupEvent.create({
      data: {
        groupId: takeFlat.id, actorId: takeId("Varu"), kind: "member_left", touches: takeId("Varu"), text: "moved out (last day 24 Nov 2026)",
        undo: JSON.stringify({ type: "member_set", memberId: takeId("Varu"), data: { leftAt: null }, moveOut: { bills: [], money: { currency: "INR", shares: [], payments: [{ id: takePay.id, fromId: takeId("Varu"), toId: takeId("Nupur"), amount: 3000000 }], coverToIds: [takePay.id], eventIds: [] } } }),
      },
    });
    await gshots(nupur, [
      {
        name: "S6-settle-can-you-take-this-on", path: `/groups/${takeFlat.id}/settle`, full: false, widths: [390, 320], strict: true,
        prepare: async (p) => {
          await p.locator("[data-waiting-take-on]").first().waitFor({ timeout: 10_000 });
        },
      },
    ]);
    // Refusal when naming her on a new expense: the Add page is opened while Riya is still a member (a page left open), she is then brought back
    // to settle, and the person saves an expense paid by Riya.
    // (One flat per picture width: once Riya is brought back, the Add page no longer offers her, so each width needs its own page left open.)
    for (const w of [390, 320] as const) {
      const staleFlat = await flatOf(`Flat 402 (page left open ${w})`, false);
      const staleId = (n: string) => staleFlat.members.find((m) => m.name === n)!.id;
      await gshots(varu, [
        {
          name: "S3-add-expense-names-settling",
          path: `/groups/${staleFlat.id}/add`,
          full: false,
          widths: [w],
          strict: true,
          prepare: async (p) => {
            // The real Add expense form: the name box (#expense-name), the "Amount" box, and the payer chips under "Who paid?".
            await p.locator("#expense-name").fill("Dinner");
            await p.getByLabel("Amount", { exact: true }).fill("900");
            await p.locator("[data-payer-row]").getByRole("button", { name: "Riya", exact: true }).click(); // Riya as the payer
            await p.locator('[data-payer-row] button[aria-pressed="true"]').filter({ hasText: "Riya" }).waitFor({ timeout: 5_000 });
            // Riya is brought back to settle only after the page was opened (so it is a page left open).
            await moveOutLine(staleFlat.id, staleId("Riya"), staleId("Varu"));
            await db.groupEvent.create({
              data: {
                groupId: staleFlat.id, actorId: staleId("Varu"), kind: "member_rejoined", touches: staleId("Riya"),
                text: `brought Riya back into Flat 402 (page left open ${w}) until the ₹900 is sorted`,
                undo: JSON.stringify({ type: "member_set", memberId: staleId("Riya"), data: { leftAt: lastDay.toISOString() }, settling: true }),
              },
            });
            await p.getByRole("button", { name: /^Save expense$/ }).click();
            // The refusal must be on the screen in the picture: wait for it (fail if it never comes), then bring it into view.
            const refusal = p.locator("[role=alert]").filter({ hasText: "only settling up" }).first();
            await refusal.waitFor({ timeout: 15_000 });
            await refusal.scrollIntoViewIfNeeded();
            if (!(await refusal.isVisible())) throw new Error("the refusal is not visible");
            await p.waitForTimeout(300);
          },
        },
      ]);
    }
  }
}
// The "I've paid" link from a Remind, as the person who owes sees it (no sign-in).
let payPath = "";
try {
  await page.goto(`${base}${g}/settle`, { waitUntil: "load" });
  const href = await page.locator("[data-remind]").first().getAttribute("href", { timeout: 5000 });
  const res = href ? await page.request.get(base + href, { maxRedirects: 0 }) : null;
  payPath = res ? new URL(res.headers()["x-pay-link"] ?? "", base).pathname : "";
} catch (e) {
  console.log("  (no pay link:", String(e).split("\n")[0], ")");
}
await shot("85b-invite-card", `${g}/invite`, undefined, false);
await context.clearCookies();
await shot("16-join", `/join/${demo.trip.invite}`);
// The share picture is fetched as a picture (never opened as a page, where the offline page could stand in): it must answer 200, as a PNG, with bytes.
try {
  const res = await page.request.get(`${base}/join/${demo.trip.invite}/card`);
  const bytes = await res.body();
  const type = res.headers()["content-type"] ?? "";
  if (res.status() !== 200 || !type.startsWith("image/png") || bytes.length === 0) throw new Error(`status ${res.status()}, ${type || "no content-type"}, ${bytes.length} bytes`);
  writeFileSync(`${out}/16b-join-preview.png`, bytes);
  console.log("✓ 16b-join-preview");
} catch (e) {
  console.log("✗ 16b-join-preview (STRICT: not saved)", String(e).split("\n")[0]);
  process.exitCode = 1;
}
if (payPath.startsWith("/p/")) {
  await shot("126-paid-link", payPath);
  await shot("127-paid-link-gone", "/p/AAAAAAAAAAAAAAAAAAAAAA", undefined, false);
}
await shot("24-tour-1", "/", undefined, false);
if (collectCode) {
  await shot("73-collect-payer", `/c/${collectCode}`);
  await shot("74-collect-signin-first", "/collect/new", undefined, false);
  await context.addCookies([{ name: "lp_payer", value: "shotsPayerKey0000000001", url: `${base}/c/` }]);
  await shot("75-collect-payer-ticked", `/c/${collectCode}`);
}
for (const n of [2, 3, 4, 5, 6]) {
  await shot(`24-tour-${n}`, "/", async (p) => {
    for (let k = 1; k < n; k++) {
      await p.getByRole("button", { name: /Next/ }).click();
      await p.waitForTimeout(450);
    }
    await p.waitForTimeout(900);
  }, false);
}

await context.addCookies([{ name: "lp_tour", value: "1", url: base }]);
await shot("33-start", "/");
await shot("34-signup", "/signin?mode=signup", undefined, false);

// ===== Founder sign-off batch (mockups s1 to s6), at 390 and 320 wide: AS-3 sign-in check, sign-up heading, start screen in a visitor's own money,
// plain category labels, 44 px taps on the collection page. Phones only. =====
if (!desktop) {
  const widths = [390, 320] as const;
  const dims = (w: number) => ({ width: w, height: w === 320 ? 640 : 844 });
  const fresh = async (opts: { locale: string; cookies?: { name: string; value: string }[] }) => {
    const c = await browser.newContext({
      viewport: screen,
      deviceScaleFactor: 2,
      ...(ios ? { isMobile: true, hasTouch: true } : {}),
      colorScheme: "dark",
      reducedMotion: "reduce",
      locale: opts.locale,
      extraHTTPHeaders: { "accept-language": `${opts.locale},en;q=0.9` },
    });
    if (opts.cookies?.length) await c.addCookies(opts.cookies.map((k) => ({ ...k, url: base })));
    return c;
  };
  const snapAt = async (c: Awaited<ReturnType<typeof fresh>>, name: string, path: string, prepare?: (p: Page) => Promise<void>, fullPage = true) => {
    const p = await c.newPage();
    try {
      for (const w of widths) {
        await p.setViewportSize(dims(w));
        await gotoQuiet(p, base + path, hosted);
        await p.waitForTimeout(700);
        if (prepare && !(await prepared(`${name}-${w}`, () => prepare(p)))) continue;
        await p.screenshot({ path: `${out}/${name}-${w}.png`, fullPage });
        console.log("✓", `${name}-${w}`);
      }
    } catch (e) {
      console.log("✗", name, String(e).split("\n")[0]);
    } finally {
      await p.close();
    }
  };

  // VA2-3 / VD2-4 / VI2-36: the start screen in the visitor's own money (dollars here, rupees for India), one footer, a world photo.
  for (const [tag, locale] of [["us", "en-US"], ["in", "en-IN"]] as const) {
    const c = await fresh({ locale, cookies: [{ name: "lp_tour", value: "1" }] });
    await snapAt(c, `SO-start-${tag}`, "/");
    await c.close();
  }
  // VI2-36: sign-in with its new "Create an account" link, and the sign-up page with its own heading.
  {
    const c = await fresh({ locale: "en-US", cookies: [{ name: "lp_tour", value: "1" }] });
    await snapAt(c, "SO-signin", "/signin", undefined, false);
    await snapAt(c, "SO-signup", "/signin?mode=signup", undefined, false);
    await c.close();
  }
  // VA4-5: the page the service worker shows when there is no connection and no saved offline screen. It is drawn from the very text in
  // public/sw.js (so the picture can never differ from what a phone gets), without needing the browser to go offline.
  {
    const sw = readFileSync("public/sw.js", "utf8");
    const m = /const OFFLINE_MESSAGE =([\s\S]*?);\n/.exec(sw);
    if (m) {
      const html = new Function(`return (${m[1]});`)() as string;
      const c = await fresh({ locale: "en-US" });
      const p = await c.newPage();
      try {
        for (const w of widths) {
          await p.setViewportSize(dims(w));
          await p.setContent(html);
          await p.waitForTimeout(300);
          await p.screenshot({ path: `${out}/offline-page-${w}.png` });
          console.log("✓", `offline-page-${w}`);
        }
      } catch (e) {
        console.log("✗", "offline-page", String(e).split("\n")[0]);
      } finally {
        await p.close();
        await c.close();
      }
    }
  }

  // AS-3: a phone that holds three guest groups. The check shows when the typed code is sent (the same sheet shows before Google and
  // fingerprint or face). Local copy only: it makes three small groups and removes them again.
  if (!hosted) {
    const db = patient((await import("../src/lib/db")).db);
    const stamp = Date.now();
    const made: string[] = [];
    const held: Record<string, string> = {};
    try {
      for (const [name, type, others] of [["Flat 402", "home", 2], ["Thailand trip", "trip", 3], ["Us", "couple", 1]] as const) {
        const g = await dbRetry("AS3 group", () => db.group.create({
          data: { name, type, inviteCode: `so-${stamp}-${made.length}-${Math.random().toString(36).slice(2, 7)}`, members: { create: [{ name: "Dev" }, ...Array.from({ length: others }, (_, i) => ({ name: `Friend ${i + 1}` }))] } },
          include: { members: true },
        }));
        made.push(g.id);
        held[g.id] = `${g.members.find((m) => m.name === "Dev")!.id}~0`;
      }
      const c = await fresh({ locale: "en-IN", cookies: [{ name: SESSION_COOKIE, value: await encodeSession({ m: held }) }] });
      await snapAt(c, "AS3-guest-sheet", "/signin?e=dev@example.test&sent=1", async (p) => {
        await p.locator('input[name="code"]').fill("123456");
        await p.getByRole("button", { name: "Sign in", exact: true }).click();
        await p.locator("[data-guest-sheet]").waitFor({ timeout: 5000 });
        await p.waitForTimeout(500);
      }, false);
      // The email link page with guest groups: the account named big, then two plain choices.
      await snapAt(c, "AS3-email-link", "/signin/verify?e=dev@example.test&c=123456", undefined, false);
      await c.close();
      // Signed in, with the groups still only on this phone: the quiet notice on Home, and the sign-out page that lists them first.
      const acc = await dbRetry("AS3 account", () => db.account.create({ data: { email: `as3-notice-${stamp}@uat.loopin.test`, name: "Asha" } }));
      try {
        const c2 = await fresh({ locale: "en-IN", cookies: [{ name: SESSION_COOKIE, value: await encodeSession({ m: held, a: acc.id, v: 0 }) }, { name: "lp_tour", value: "1" }] });
        await snapAt(c2, "AS3-only-here-home", "/", undefined, false);
        await snapAt(c2, "AS3-only-here-signout", "/account/sign-in#other-phones", undefined, true);
        await snapAt(c2, "AS3-only-here-sheet", "/", async (p) => {
          await p.locator("[data-guest-open]").first().click();
          await p.locator("[data-guest-sheet]").waitFor({ timeout: 5000 });
          await p.waitForTimeout(400);
        }, false);
        await c2.close();
        // New: the same phone with nobody signed in (a guest): the postcard and passport cards say they need sign-in, "All square" once.
        const c3 = await fresh({ locale: "en-IN", cookies: [{ name: SESSION_COOKIE, value: await encodeSession({ m: held }) }, { name: "lp_tour", value: "1" }] });
        await snapAt(c3, "AS3-guest-home", "/", undefined, false);
        await c3.close();
      } finally {
        await dbRetry("AS3 clean-up", () => db.account.delete({ where: { id: acc.id } })).catch(() => undefined);
      }
    } catch (e) {
      console.log("✗ AS3-guest-sheet (set-up failed)", String(e).split("\n").filter((l) => l.trim()).slice(-2).join(" | ").slice(0, 300));
    } finally {
      if (made.length) await db.group.deleteMany({ where: { id: { in: made } } }).catch(() => undefined);
    }
  }

  // GJ: joining without an account (the founder's four screens), at 320, 360 and 390 wide. Local copy only: it makes one small trip group
  // (Varun with an account, Asha K. a name nobody has taken, Ben a guest holding the name on this phone) and removes it again.
  //   GJ-join-1       signed out, the invite link: Join, "Have a Loopin account? Sign in"
  //   GJ-join-2       after tapping Join: "Which one is you?" (names as "Asha K."), "Not on the list?"
  //   GJ-guest-card   the group as Ben sees it: the quiet card "You're Ben, on this phone"
  //   GJ-signin-sheet Ben taps Edit or delete on Asha's expense: "Sign in to change Asha's expense"
  // To compare against: 16-join (the signed-in join page), AS3-only-here-sheet (the sheet this one shares its shell with), 26-signin,
  // and the group overview without the card (n320-activity, n360-activity).
  if (!hosted) {
    const db = patient((await import("../src/lib/db")).db);
    const stamp = Date.now();
    let groupId = "";
    const gjWidths = [320, 360, 390] as const;
    const gjDims = (w: number) => ({ width: w, height: w === 320 ? 640 : w === 360 ? 780 : 844 });
    const gjSnap = async (c: Awaited<ReturnType<typeof fresh>>, name: string, path: string, prepare?: (p: Page) => Promise<void>, fullPage = true) => {
      const p = await c.newPage();
      try {
        for (const w of gjWidths) {
          await p.setViewportSize(gjDims(w));
          await gotoQuiet(p, base + path, hosted);
          await p.waitForTimeout(700);
          if (prepare && !(await prepared(`${name}-${w}`, () => prepare(p)))) continue;
          await p.screenshot({ path: `${out}/${name}-${w}.png`, fullPage });
          console.log("✓", `${name}-${w}`);
        }
      } catch (e) {
        console.log("✗", name, String(e).split("\n")[0]);
      } finally {
        await p.close();
      }
    };
    try {
      const varun = await dbRetry("GJ account", () => db.account.create({ data: { email: `gj-varun-${stamp}@uat.loopin.test`, name: "Varun Batra" } }));
      const g = await dbRetry("GJ group", () => db.group.create({
        data: {
          name: "Goa trip", type: "trip", inviteCode: `gj-${stamp}`, currency: "INR",
          members: {
            create: [
              { name: "Varun Batra", accountId: varun.id, claimedAt: new Date(), createdAt: new Date(stamp - 5000) },
              { name: "Asha Kumar", createdAt: new Date(stamp - 4000) },
              { name: "Ben", claimedAt: new Date(), seenAt: new Date(), createdAt: new Date(stamp - 3000) },
            ],
          },
        },
        include: { members: true },
      }));
      groupId = g.id;
      const id = (name: string) => g.members.find((m) => m.name === name)!.id;
      // Dinner 1,200.00 added by Asha, split three ways (40000 paise each): Asha's expense for the sheet.
      const dinner = await dbRetry("GJ expense", () => db.expense.create({
        data: { groupId: g.id, description: "Dinner", amount: 120000, originalAmount: 120000, convertedAmount: 120000, splitType: "equal", forMode: "everyone", paidById: id("Asha Kumar"), createdById: id("Asha Kumar"), shares: { create: ["Varun Batra", "Asha Kumar", "Ben"].map((n) => ({ memberId: id(n), amount: 40000 })) } },
      }));
      const signedOut = await fresh({ locale: "en-IN", cookies: [{ name: "lp_tour", value: "1" }] });
      await gjSnap(signedOut, "GJ-join-1", `/join/${g.inviteCode}`);
      await gjSnap(signedOut, "GJ-join-2", `/join/${g.inviteCode}?step=name`);
      await signedOut.close();
      const guest = await fresh({ locale: "en-IN", cookies: [{ name: "lp_tour", value: "1" }, { name: SESSION_COOKIE, value: await encodeSession({ m: { [g.id]: `${id("Ben")}~0` } }) }] });
      await gjSnap(guest, "GJ-guest-card", `/groups/${g.id}`);
      await gjSnap(guest, "GJ-signin-sheet", `/groups/${g.id}?tab=activity&open=${dinner.id}`, async (p) => {
        await p.locator('[data-signin-open="edit"]').first().click();
        await p.locator("[data-signin-sheet]").waitFor({ timeout: 5000 });
        await p.waitForTimeout(400);
      }, false);
      await guest.close();
      await dbRetry("GJ clean-up account", () => db.group.deleteMany({ where: { id: g.id } }));
      await db.account.delete({ where: { id: varun.id } }).catch(() => undefined);
      groupId = "";
    } catch (e) {
      console.log("✗ GJ- shots (set-up failed)", String(e).split("\n").filter((l) => l.trim()).slice(-2).join(" | ").slice(0, 300));
      if (groupId) await db.group.deleteMany({ where: { id: groupId } }).catch(() => undefined);
    }
  }

  // VA1-48 and CB-17 / VA2-37: the trip report with its plain labels, and the organiser's collection page with 44 px taps (demo person's phone).
  await signBackIn(); // the main browser was signed out above (clearCookies): the report needs the demo person
  for (const w of widths) {
    await page.setViewportSize(dims(w));
    await shot(`SO-trip-report-${w}`, `${g}/report`);
    if (collectCode) await shot(`SO-collect-organiser-${w}`, `/c/${collectCode}`);
  }
  await page.setViewportSize(screen);
}

// A visitor from the US, as a person would: the tour, then signed in, a new
// group in dollars, an expense, the profile and Home. (Local copy only.)
if (!hosted) {
  const db = patient((await import("@/lib/db")).db);
  const email = "shots-us@example.com";
  const old = await dbRetry("US account", () => db.account.findUnique({ where: { email } }));
  if (old) await dbRetry("US account", () => db.member.updateMany({ where: { accountId: old.id }, data: { accountId: null } }));
  const acc = await dbRetry("US account", () => db.account.upsert({ where: { email }, update: { name: "Varu" }, create: { email, name: "Varu" } }));
  const us = await browser.newContext({
    viewport: screen,
    deviceScaleFactor: desktop ? 1 : 2,
    ...(ios ? { isMobile: true, hasTouch: true } : {}),
    colorScheme: "dark",
    locale: "en-US",
    timezoneId: "America/New_York",
    extraHTTPHeaders: { "accept-language": "en-US,en;q=0.9" },
  });
  const p = await us.newPage();
  const snap = async (name: string, fullPage = true) => {
    await p.waitForTimeout(700);
    await fullShot(p, `${out}/${name}.png`, fullPage);
    console.log("✓", name);
  };
  const step = async (name: string, run: () => Promise<void>, fullPage = true) => {
    try {
      await run();
      await snap(name, fullPage);
    } catch (e) {
      // Say what the page was showing, so a failed step explains itself (signed-out gate, error page, or a changed label).
      const seen = await p.locator("h1, h2").first().innerText({ timeout: 2000 }).catch(() => "(no heading)");
      console.log("✗", name, String(e).split("\n")[0], `[at ${p.url().replace(base, "") || "/"}, heading: ${seen.replace(/\s+/g, " ").slice(0, 80)}]`);
    }
  };
  await step("80-us-tour-2", async () => {
    await gotoQuiet(p, base + "/");
    await p.getByRole("button", { name: /Next/ }).click();
  }, false);
  await step("81-us-tour-6", async () => {
    for (let k = 0; k < 4; k++) { // already on slide 2: four more taps reach slide 6 (the last)
      await p.getByRole("button", { name: /Next/ }).click();
      await p.waitForTimeout(450);
    }
  }, false);
  await us.addCookies([
    { name: SESSION_COOKIE, value: await encodeSession({ m: {}, a: acc.id }), url: base },
    { name: "lp_tour", value: "1", url: base },
  ]);
  // Make sure the app sees the US account as signed in before the signed-in shots. A busy test database can make the first look-up
  // of a brand-new account fail, which shows the signed-out page; wait and look again (this is the shared test file, never live).
  for (let n = 0; n < 8; n++) {
    await p.goto(base + "/account", { waitUntil: "load" }).catch(() => undefined);
    if (!/\/signin/.test(p.url()) && (await p.getByText("Varu").first().isVisible().catch(() => false))) break;
    if (n === 7) console.log("  (the US account still looks signed out; the next shots will say so)");
    await p.waitForTimeout(1500 + 500 * n);
  }
  await step("82-us-home-new", async () => {
    await gotoQuiet(p, base + "/");
  });
  let groupPath = "";
  await step("83-us-new-group", async () => {
    // New group needs a signed-in account (signed out it shows "First, a quick sign-in"). If the account was not seen yet (the database
    // was busy a moment ago), open the page again a few times before giving up.
    for (let n = 0; n < 4; n++) {
      await gotoQuiet(p, base + "/groups/new");
      if (await p.getByRole("button", { name: /^Trip/ }).first().isVisible().catch(() => false)) break;
      if (n === 3) throw new Error("New group did not show its choices: the US account is not signed in on this page");
      await p.waitForTimeout(1500);
    }
    await p.getByRole("button", { name: /^Trip/ }).click();
    await p.locator('input[name="groupName"]').fill("NYC weekend");
  });
  await step("84-us-group-created", async () => {
    await p.getByRole("button", { name: /Create group/ }).click();
    await p.waitForURL(/\/invite\?new=1/);
    groupPath = new URL(p.url()).pathname.replace(/\/invite$/, "");
  });
  await step("85-us-add-expense", async () => {
    await gotoQuiet(p, base + groupPath + "/add");
    await p.locator("#expense-name").fill("Pizza dinner");
    await p.getByLabel("Amount", { exact: true }).fill("48.50");
  });
  await step("86-us-group", async () => {
    await p.getByRole("button", { name: "Save expense" }).click();
    await p.waitForURL(/tab=activity/);
  });
  await step("87-us-profile", async () => {
    await gotoQuiet(p, base + "/account");
  });
  await step("88-us-profile-edit", async () => {
    await p.getByText("Edit name").click();
  }, false);
  await step("89-us-home", async () => {
    await gotoQuiet(p, base + "/");
  });
  await step("90-us-group-settings", async () => {
    await gotoQuiet(p, base + groupPath + "/settings");
  }, false);
  await us.close();
}
// ===== GUIDE SOURCE SHOTS (GD-*): the pictures on /how-it-works, one per public/guide/*.webp, same names =====
// Phone only (390×844, the visible screen only, tab bar showing). The trip pictures come from a "Tokyo trip" that belongs to its own
// throwaway demo account, so no other shot (and nothing in the UAT) sees one more group. Flat and couple month reuse the demo data.
// Every shot is wrapped on its own: if one fails it logs "✗ GD-…" and the rest carry on. (Local copy only.)
// Guide pictures come from the Android pass only (the iPhone pass shares the same database and doesn't need them).
if (!hosted && !desktop && !ios) {
  try {
    const db = patient((await import("../src/lib/db")).db);
    const { startGame, recordMove, finishGame } = await import("../src/lib/pot-db");
    const tag = Date.now().toString(36);
    const ist = (plus: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(Date.now() + plus * 86_400_000));
    // Four friends with their own accounts, so Friends' passports has people in it. The viewer is Aarav.
    const mk = (n: string, places: string[]) =>
      dbRetry("GD account", () => db.account.create({ data: { email: `shots-gd-${n.toLowerCase()}-${tag}@uat.loopin.test`, name: n, passportChoiceAt: new Date(), places: JSON.stringify(places.map((c) => ({ c }))) } }));
    const aarav = await mk("Aarav", ["JP", "TH", "AE"]);
    const friends = [await mk("Meera", ["JP", "FR", "GR"]), await mk("Kabir", ["JP", "ID", "TH"]), await mk("Isha", ["JP", "IT", "SG"])];
    // The trip ended 5 days ago, so Wrapped and the recap are ready. (Dates are set again for the "coming up" story below.)
    const tokyo = await dbRetry("GD group", () => db.group.create({
      data: {
        name: "Tokyo trip", type: "trip", currency: "INR", inviteCode: `shotsgd${tag}`, tripStart: ist(-9), tripEnd: ist(-5), tripPlace: "Tokyo", tripCountry: "JP",
        members: { create: [{ name: "Aarav", accountId: aarav.id, claimedAt: new Date(), createdAt: new Date(Date.now() - 5000) }, ...friends.map((a, i) => ({ name: a.name!, accountId: a.id, claimedAt: new Date(), createdAt: new Date(Date.now() - 4000 + i * 500) }))] },
      },
      include: { members: true },
    }));
    const ids = tokyo.members.map((m) => m.id);
    const who = (n: string) => tokyo.members.find((m) => m.name === n)!.id;
    // Same expense shape as the Pune shots above: equal split among all four, amounts in paise that divide by 4 so shares add up exactly.
    // [what, paise, paid by, days ago]: ₹32,000 + 6,400 + 12,000 + 48,000 + 9,600 + 2,800 + 16,000 + 1,200 + 8,800 + 5,200 = ₹1,42,000 in all.
    const bills: [string, number, string, number][] = [
      ["Shinkansen tickets", 3200000, "Kabir", 9],
      ["Airbnb Shibuya", 4800000, "Isha", 9],
      ["Ramen in Shinjuku", 640000, "Aarav", 8],
      ["teamLab", 1200000, "Meera", 8],
      ["Sushi at Tsukiji", 960000, "Kabir", 7],
      ["Taxi", 280000, "Aarav", 7],
      ["Onsen day trip", 1600000, "Meera", 6],
      ["Konbini snacks", 120000, "Isha", 6],
      ["Dinner in Golden Gai", 880000, "Aarav", 5],
      ["Souvenirs at Don Quijote", 520000, "Kabir", 5],
    ];
    for (const [d, amount, by, ago] of bills) {
      const spentAt = new Date(`${ist(-ago)}T12:00:00Z`);
      await db.expense.create({
        data: {
          groupId: tokyo.id, description: d, amount, splitType: "equal", forMode: "everyone", category: guessCategory(d), paidById: who(by),
          originalAmount: amount, originalCurrency: "INR", baseCurrency: "INR", convertedAmount: amount, createdById: who(by), spentAt, createdAt: spentAt,
          shares: { create: ids.map((memberId) => ({ memberId, amount: amount / ids.length })) },
        },
      });
    }
    // A game night for the same account, for the game-night story (same calls as "Diwali game night" above).
    const pot = await db.group.create({
      data: { name: "Diwali game night", type: "pot", currency: "INR", inviteCode: `shotsgdpot${tag}`, members: { create: [{ name: "Aarav", accountId: aarav.id, claimedAt: new Date() }, { name: "Meera" }, { name: "Kabir" }, { name: "Isha" }] } },
      include: { members: { orderBy: { createdAt: "asc" } } },
    });
    const [pa, pm, pk, pi] = ["Aarav", "Meera", "Kabir", "Isha"].map((n) => pot.members.find((x) => x.name === n)!.id);
    const game = await startGame(pot.id, pa, { name: "Round 1", game: "cards", players: [pa, pm, pk, pi] });
    if (game.ok) {
      for (const [w, a] of [[pa, "1000"], [pm, "2000"], [pk, "500"], [pi, "1000"]] as const) await recordMove(game.id, pa, { memberId: w, kind: "take", amount: a });
      for (const [w, a] of [[pa, "1600"], [pm, "1600"], [pk, "300"], [pi, "1000"]] as const) await recordMove(game.id, pa, { memberId: w, kind: "return", amount: a });
      // Chips back must add up to chips in (₹4,500), or the game can't finish and there is no game-night story.
      const done = await finishGame(game.id, pa);
      if (done && typeof done === "object" && "ok" in done && !done.ok) console.log("✗ GD game night didn't finish", JSON.stringify(done));
    }
    await db.account.update({ where: { id: aarav.id }, data: { homeCountry: "IN" } });

    // One browser window per person; the same size and sharpness as the other shots, the visible screen only (fullPage false).
    const gd = async (cookie: Record<string, unknown>, list: [string, string, ((p: Page) => Promise<void>)?][]) => {
      const c = await browser.newContext({ viewport: screen, deviceScaleFactor: 2, ...(ios ? { isMobile: true, hasTouch: true } : {}), colorScheme: "dark", reducedMotion: "reduce", locale: "en-IN", timezoneId: "Asia/Kolkata" });
      await c.addCookies([{ name: SESSION_COOKIE, value: await encodeSession(cookie as Parameters<typeof encodeSession>[0]), url: base }]);
      const p = await c.newPage();
      for (const [name, path, prepare] of list) {
        try {
          await gotoQuiet(p, base + path);
          await p.waitForTimeout(900);
          if (prepare) await prepare(p); // unlike the numbered shots, a step that fails fails the picture: a wrong screen must not be saved as a guide image
          await fullShot(p, `${out}/${name}.png`, false);
          console.log("✓", name);
        } catch (e) {
          console.log("✗", name, String(e).split("\n")[0]);
        }
      }
      await c.close();
    };
    const t = `/groups/${tokyo.id}`;
    // Opens Wrapped and taps Next until the wanted slide is on screen (as shots 114 and 117 do).
    const wrappedAt = (kind: string) => async (p: Page) => {
      for (let k = 0; k < 8; k++) {
        if ((await p.locator(`[data-wrapped-slide='${kind}']`).count()) > 0) break;
        await p.getByRole("button", { name: "Next" }).click();
        await p.waitForTimeout(250);
      }
      await p.locator(`[data-wrapped-slide='${kind}']`).waitFor({ timeout: 5000 });
      await p.waitForTimeout(1000);
    };
    const book = (extra?: (p: Page) => Promise<void>) => async (p: Page) => {
      await p.getByRole("button", { name: "Open your passport" }).click();
      await p.waitForTimeout(800);
      if (extra) await extra(p);
    };
    await gd({ m: {}, a: aarav.id, v: 0 }, [
      ["GD-spin", `${t}/add`, async (p) => {
        await p.locator("[data-more] > button").click();
        await p.getByRole("button", { name: /Spin for it/ }).click();
        await p.getByRole("dialog", { name: "Spin the wheel" }).getByRole("button", { name: "Spin", exact: true }).click();
        await p.waitForTimeout(4900);
      }],
      ["GD-titles", `${t}?tab=balances`],
      ["GD-trip-report", `${t}/report`],
      ["GD-wrapped-total", `${t}/wrapped`, wrappedAt("total")],
      ["GD-wrapped-receipt", `${t}/wrapped`, wrappedAt("splurge")],
      // Turn pages until the first page of stamps is the one on screen (the map and badges come first).
      ["GD-passport-stamps", "/passport?book=1", book(async (p) => {
        const onScreen = async () => {
          const b = await p.locator("[data-stamp-page]").first().boundingBox();
          return Boolean(b && b.x >= 0 && b.x + b.width <= (p.viewportSize()?.width ?? 390) + 1);
        };
        for (let k = 0; k < 6 && !(await onScreen()); k++) {
          await p.getByRole("button", { name: "Next page" }).click();
          await p.waitForTimeout(700);
        }
        if (!(await onScreen())) throw new Error("no page of stamps came on screen");
      })],
      ["GD-friends-passports", "/passport/friends"],
      ["GD-story-pot", "/", async (p) => {
        await p.locator("[data-stories] [data-story='pot'] button").first().click();
        await p.waitForTimeout(900);
      }],
    ]);
    // The trip story is only told for a trip that is coming up or under way, so the dates move to next week for this one picture
    // (the expenses keep their past dates) and go back straight after.
    await db.group.update({ where: { id: tokyo.id }, data: { tripStart: ist(5), tripEnd: ist(9) } });
    try {
      await gd({ m: {}, a: aarav.id, v: 0 }, [
        ["GD-story-trip", "/", async (p) => {
          await p.locator("[data-stories] [data-story='trip'] button").first().click();
          await p.waitForTimeout(900);
        }],
      ]);
    } finally {
      await db.group.update({ where: { id: tokyo.id }, data: { tripStart: ist(-9), tripEnd: ist(-5) } });
    }
    // Flat and couple month are the demo data's own groups, seen as the demo person.
    await gd({ m: demo.memberships }, [
      ["GD-flat-month", `/groups/${demo.flat.id}`],
      ["GD-couple-month", `/groups/${demo.couple.id}`],
    ]);
  } catch (e) {
    console.log("✗ GD- shots (set-up failed)", String(e).split("\n").filter((l) => l.trim()).slice(-2).join(" | ").slice(0, 300));
  }
}
// This batch's screens (phones only), at 390 and 320: Settle with someone you are even with across two groups ("Clear both"), the People tab in
// money colours, a flat's deposit and a savings goal with someone who left, and a card-paid expense with its "incl. 3% card fee" line.
// A throwaway account on the local database only.
if (!desktop && !hosted) {
  const db = patient((await import("../src/lib/db")).db);
  const stamp = Date.now();
  const me = await dbRetry("b11b account", () => db.account.create({ data: { email: `shots-b11b-${stamp}@uat.loopin.test`, name: "Varun" } }));
  const asha = await dbRetry("b11b account", () => db.account.create({ data: { email: `shots-b11b-asha-${stamp}@uat.loopin.test`, name: "Asha" } }));
  const mk = async (name: string, type: string, currency: string, others: string[]) =>
    dbRetry("b11b group", () => db.group.create({
      data: {
        name, type, currency, cardMarkupBp: 300, inviteCode: `b11b${name.replace(/\W/g, "").toLowerCase()}${stamp.toString(36)}`,
        members: { create: [{ name: "Varun", accountId: me.id, claimedAt: new Date() }, { name: "Asha", accountId: asha.id, claimedAt: new Date() }, ...others.map((n) => ({ name: n })), ...(type === "home" ? [{ name: "Dev", leftAt: new Date() }] : [])] },
      },
      include: { members: true },
    }));
  const flat = await mk("Flat 402", "home", "INR", ["Kabir"]);
  const trip = await mk("Thailand trip", "trip", "INR", ["Ravi"]);
  const id = (g: typeof flat, n: string) => g.members.find((m) => m.name === n)!.id;
  const spend = (g: typeof flat, description: string, amount: number, paid: string, who: string[], extra: Record<string, unknown> = {}) =>
    dbRetry("b11b expense", () => db.expense.create({
      data: { groupId: g.id, description, splitType: "equal", amount, originalAmount: amount, convertedAmount: amount, originalCurrency: g.currency, baseCurrency: g.currency, paidById: id(g, paid), createdById: id(g, paid), ...extra,
        shares: { create: who.map((n) => ({ memberId: id(g, n), amount: amount / who.length })) } },
    }));
  // Asha owes Varun 4200 in the flat; Varun owes Asha 4200 on the trip: even across groups.
  await spend(flat, "Groceries", 840000, "Varun", ["Varun", "Asha"]);
  await spend(trip, "Hotel", 840000, "Asha", ["Varun", "Asha"]);
  // A card-paid dinner in baht (3% card fee) on the trip.
  await spend(trip, "Dinner at Jay Fai", 193004, "Ravi", ["Varun", "Ravi"], { originalAmount: 75000, originalCurrency: "THB", exchangeRate: "2.5", convertedAmount: 187383, markupBp: 300, markupAmount: 5622 });
  // Money for the flat's deposit and a goal, including Dev who left.
  const dep = await db.deposit.create({ data: { groupId: flat.id, heldBy: "Mr. Iyer (landlord)" } });
  for (const [n, amount] of [["Varun", 5000000], ["Asha", 4200000], ["Kabir", 4200000], ["Dev", 3000000]] as const) await db.depositShare.create({ data: { depositId: dep.id, memberId: id(flat, n), amount } });
  const goal = await db.goal.create({ data: { groupId: flat.id, name: "Sofa", target: 6000000, createdById: id(flat, "Varun") } });
  for (const [n, amount] of [["Varun", 2000000], ["Asha", 2000000], ["Kabir", 1500000], ["Dev", 500000]] as const) await db.goalEntry.create({ data: { goalId: goal.id, memberId: id(flat, n), amount } });
  // The entries add up to the target, so the app would have marked it reached (goals-db does when an entry gets there); say so here too.
  await db.goal.update({ where: { id: goal.id }, data: { reachedAt: new Date() } });
  const c = await browser.newContext({ viewport: screen, deviceScaleFactor: 2, ...(ios ? { isMobile: true, hasTouch: true } : {}), colorScheme: "dark", reducedMotion: "reduce", locale: "en-IN", timezoneId: "Asia/Kolkata" });
  await c.addCookies([{ name: SESSION_COOKIE, value: await encodeSession({ m: { [flat.id]: id(flat, "Varun"), [trip.id]: id(trip, "Varun") }, a: me.id, v: 0 }), url: base }]);
  const p = await c.newPage();
  for (const w of [390, 320] as const) {
    await p.setViewportSize({ width: w, height: w === 320 ? 640 : 844 });
    for (const [n, path] of [
      ["settle-even", "/settle"],
      ["people", `/groups/${trip.id}/people`],
      ["expenses-card-fee", `/groups/${trip.id}?tab=activity`],
      ["deposit-left", `/groups/${flat.id}/deposit`],
      ["goal-left", `/groups/${flat.id}/goals/${goal.id}`],
      ["recap", "/search"],
    ] as const) {
      try {
        await gotoQuiet(p, base + path);
        await p.waitForTimeout(500);
        if (n === "settle-even") await p.getByRole("button", { name: "Clear both" }).first().click().catch(() => undefined);
        await p.waitForTimeout(300);
        await p.screenshot({ path: `${out}/b11b${w}-${n}.png`, fullPage: true });
        console.log(`  ✓ b11b${w}-${n}`);
      } catch (e) {
        console.log(`  ✗ b11b${w}-${n}`, String(e).split("\n")[0]);
      }
    }
  }
  await c.close();
}

// 16 Nov (founder-approved mockups s1 to s5): the one split row, grouped digits as you type, "Add expense" on every group overview, and the
// Home month card. Each is taken at 390 and 320 wide; the page is put back to normal after.
await signBackIn(); // as a member of the trip and the flat, not the signed-out visitor the earlier join / tour shots leave behind
for (const width of [390, 320]) {
  await page.setViewportSize({ width, height: 844 });
  const w = `b11c-${width}`;
  await shot(`${w}-add-split-only-some`, `${g}/add`, async (p) => {
    await p.getByRole("button", { name: "Only some" }).click();
    await p.locator("[data-split-row]").scrollIntoViewIfNeeded();
  }, false);
  await shot(`${w}-add-split-shares`, `${g}/add`, async (p) => {
    await p.getByRole("button", { name: "Shares", exact: true }).click();
    await p.locator("[data-split-row]").scrollIntoViewIfNeeded();
  }, false);
  await shot(`${w}-add-date-open`, `${g}/add`, async (p) => {
    await p.getByRole("button", { name: /Today.*Change/ }).first().click();
  }, false);
  await shot(`${w}-add-amount-grouped`, `${g}/add`, async (p) => {
    await p.getByLabel("Amount", { exact: true }).pressSequentially("123456.5");
  }, false);
  await shot(`${w}-add-amount-huge`, `${g}/add`, async (p) => {
    await p.getByLabel("Amount", { exact: true }).pressSequentially("123456789012.50");
  }, false);
  await shot(`${w}-pay-amount-grouped`, `${g}/pay`, async (p) => {
    const box = p.getByLabel(/^Amount \(/);
    await box.fill("");
    await box.pressSequentially("1234567.5");
  }, false);
  await shot(`${w}-group-overview-add-expense`, g, undefined, false);
  await shot(`${w}-flat-overview-add-expense`, `/groups/${demo.flat.id}`, undefined, false);
  await shot(`${w}-moment-caption-placeholder`, `${g}/moments/new`, async (p) => {
    await p.locator("textarea").first().waitFor({ timeout: 15_000 }); // the form, not its loading skeleton
    await p.waitForTimeout(300);
  }, false);
  await shot(`${w}-budgets-grouped`, `${g}/budgets`);
  await rowCard(`${w}-home-month-card`, 2);
}
await page.setViewportSize(screen);
// Signed out, with no groups: the tour (Next is the main button; the last step has "Create your first group" and the sign-in line) and the You page
// with Passport, Postcards, Notifications and Privacy shown locked. A phone with no cookies, so nothing here comes from the demo person.
if (!hosted) {
  const widths = desktop ? ([[screen.width, screen.height, ""]] as const) : ([[390, 844, ""], [320, 640, "n320-"]] as const);
  for (const [w, h, pre] of widths) {
    const anon = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: desktop ? 1 : 2, colorScheme: "dark", locale: "en-IN", timezoneId: "Asia/Kolkata", reducedMotion: "reduce" });
    const p = await anon.newPage();
    const snap = async (name: string, fullPage = true) => {
      await p.waitForTimeout(700);
      await fullShot(p, `${out}/${pre}${name}.png`, fullPage);
      console.log("✓", `${pre}${name}`);
    };
    try {
      await gotoQuiet(p, base + "/");
      await snap("B11-tour-1", false);
      for (let k = 1; k < 7; k++) {
        await p.locator("[data-tour-next]").click();
        await p.waitForTimeout(450);
      }
      await snap("B11-tour-last", false);
      await gotoQuiet(p, base + "/account");
      await snap("B11-you-signed-out");
    } catch (e) {
      console.log("✗ signed-out screens", String(e).split("\n")[0]);
    }
    await anon.close();
  }
}
await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
