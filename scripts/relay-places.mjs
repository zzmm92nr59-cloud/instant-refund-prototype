// Where things live in the app, for the browser tests. The app's layout moved things around (Profile opens from your
// picture, its sections are grouped, Home is a feed of cards, Discover is Browse): the tests check the same behaviour,
// found here, so a later move only needs changing in one place.

// The tabs a shopper sees: Home, Ask (only while Relay's assistant is on), Browse and Receipts. Profile is not a tab.
export const TABS = ["Home", "Browse", "Receipts"];
export const TABS_WITH_ASK = ["Home", "Ask", "Browse", "Receipts"];

// The tab names as written on the tab bar (a phone shows only the drawings; the names are there for screen readers).
export const tabNames = (page) => page.locator(page.viewportSize().width < 760 ? "#foot button" : "#side button")
  .evaluateAll((bs) => bs.map((b) => (b.getAttribute("data-name") || b.innerText || "").trim()));
export const litTab = (page) => page.locator("#foot button[aria-current=page], #side button[aria-current=page]").first().getAttribute("data-name");
export const tab = (page, name) => page.locator(page.viewportSize().width < 760 ? "#foot" : "#side").locator('button[data-name="' + name + '"]');

// Home has drawn once it shows its feed (or what to do first).
export async function homeReady(page, opts) {
  await page.locator("#homePage .h2-feed > *, #homePage .h2-none, #homePage .rl-po, #homePage .rl-calm-none").first().waitFor(opts);
}
// The person's initials (or photo) on their picture at the top of Home: how Home shows who's signed in.
export async function homeShows(page, initial, opts) {
  await homeReady(page, opts);
  await page.locator(".h2-me .avatar", { hasText: initial }).waitFor(opts);
}
// Home is Wallet (photo squares) by default. Tests of the big cards, one per flick, ask for that layout on the device first;
// Wallet and Today have their own checks in test-home-look-ui.mjs.
export async function bigCards(ctx) { await ctx.addInitScript(() => { try { localStorage.setItem("relay-home-look", "cards"); } catch (e) {} }); }
// A card on Home, by any text on it. Tapping it opens what the old wallet card showed (its page, a sheet).
// (For you's cards since 25 Nov 2026: In progress cards, shelf squares and its rows, such as All receipts.)
// (No chips since 29 Nov 2026: All receipts is one of the rows at the end of Home, .hx-link.)
export const homeCard = (page, text) => page.locator("#homePage .h2-feed > .h2-item, #homePage .hx-live, #homePage .hx-sq, #homePage .hx > .hx-note, #homePage .h2-feed > .hx-note, #homePage .hx-link", { hasText: text });
// One of the rows at the end of Home (Returns, Watching, All receipts, Swap & resell, Auctions, Shops on Relay, Wrapped:
// Home's chips and its More sheet until 29 Nov 2026). Returns and Watching open as Home's inner screens.
export const homeLink = (page, name) => page.locator("#homePage .hx-link", { hasText: name }).first();
export async function openHomeView(page, name) {
  await homeLink(page, name).click();
  if (name === "Returns" || name === "Watching") await page.locator("#homePage h1.title", { hasText: name }).waitFor();
}
export async function openHomeCard(page, text) {
  await homeCard(page, text).first().click();
  await page.locator(".rl-back .rl-sheet").last().waitFor();
  return page.locator(".rl-back .rl-sheet").last();
}
// Closes the sheet on top, the way a person does: a tap on the dimmed page above it.
export async function closeSheet(page) {
  const back = page.locator(".rl-back").last();
  if (!(await back.count())) return;
  await back.click({ position: { x: 10, y: 10 } });
  await back.waitFor({ state: "detached" });
}

// Profile: opens from the picture. Its rows, and the rows one level down.
// (Connor, 17 Nov 2026: Profile like Shop's: everything but your inboxes and banks is in Settings, Sign out too.)
const UNDER = {
  "Settings": ["Delivery details", "Your interests", "Home layout", "Notifications", "Face ID & passkeys", "Phone number", "Two-step sign-in", "Devices", "Card for swaps",
    "Email permission", "Blocked members", "Download my data", "Delete my account", "Help", "Chat with us", "Contact us", "Show the tips again", "Terms of use", "Privacy policy",
    "Relay health", "Emails shoppers sent", "Review reports", "Sign-in for app reviewers", "Testers", "See getting started again", "Sign in again for team tools"]
};
// What used to be a section on Profile and is now part of Settings.
const SECTIONS = { "Security and privacy": "Settings", "Help and legal": "Settings" };
// The old names of things that were renamed.
const RENAMED = { "Email connection": "Inboxes" };
export async function openProfile(page) {
  await page.evaluate(() => window.go("me"));
  await page.locator("#mePage .rl-arow:visible", { hasText: "Settings" }).first().waitFor();
}
// The picture that opens Profile, as a person would tap it: top left on Home, top right on the other tabs.
// (Home's own picture comes after the page's top line in the page, so the last one showing is Home's when on Home.)
export const profileButton = (page) => page.locator(".topline .avatar, .h2-me").filter({ visible: true }).last();
// The picture itself (the round one with the initials or the photo), wherever it's showing: for checking what it shows.
export const picture = (page) => page.locator(".topline .avatar, .h2-me .avatar").filter({ visible: true }).last();
// Taps the picture to open Profile, as a person would: once the picture is drawn, and again if the tap landed just as the
// screen was being drawn (a busy machine can do that).
export async function tapPicture(page) {
  await page.waitForFunction(() => [...document.querySelectorAll(".h2-me, .topline .avatar")].some(e => { const r = e.getBoundingClientRect(), c = getComputedStyle(e); return r.width > 0 && r.height > 0 && c.visibility !== "hidden" && c.display !== "none"; }), null, { timeout: 20000 });
  for (let i = 0; ; i++) {
    try { await profileButton(page).click({ timeout: 8000 }); await page.locator("#mePage .rl-arow").first().waitFor({ timeout: 8000 }); return; }
    catch (e) { if (i === 2) throw e; await page.waitForTimeout(450); }
  }
}
// Opens a Profile row by name, going through its section first when it lives one level down.
export async function openAccountRow(page, name) {
  name = SECTIONS[name] || RENAMED[name] || name;
  const hub = Object.keys(UNDER).find((h) => UNDER[h].includes(name));
  if (!(await page.locator("#mePage .rl-arow:visible").count())) await openProfile(page);
  if (hub && !(await page.locator("#mePage .rl-arow:visible", { hasText: name }).count())) {
    // The app's double-tap guard ignores a second tap on the same spot within 400ms, so a test that has just tapped the
    // section (then gone back) waits as long as a person would.
    await waitOutDoubleTap(page);
    await page.locator("#mePage .rl-arow:visible", { hasText: hub }).first().click();
  }
  const row = page.locator("#mePage .rl-arow:visible", { hasText: name }).first();
  await row.waitFor();
  await waitOutDoubleTap(page);
  await row.click();
}
export const accountRow = (page, name) => page.locator("#mePage .rl-arow", { hasText: RENAMED[name] || name }).first();
export const sectionOf = (name) => Object.keys(UNDER).find((h) => UNDER[h].includes(RENAMED[name] || name)) || null;

// Browse: its first page has Wrapped, Swap & resell, Auctions and Shops on Relay. Products are under Shops on Relay.
export async function openShops(page) {
  await page.evaluate(() => { window.go("discover"); if (window.dcShow) window.dcShow("shops"); });
  await page.locator("#catalogResults").waitFor({ state: "attached" });
}
// The app ignores a second tap on the same button, in the same spot, within 400ms (the shell's double-tap guard: a
// double tap must never do the thing twice). A person never taps the same control twice that fast on purpose, but a
// test on a fast machine does: Filter, then a kind, then Filter again in under 400ms, and the second Filter is (rightly)
// ignored. So the helpers below wait that long before tapping a control a test may just have tapped.
export const GUARD_MS = 450;
export const waitOutDoubleTap = (page) => page.waitForTimeout(GUARD_MS);
// Receipts: a list by month. A kind (Fashion, Gifts, Shop orders…), a year or "Returns and swaps" is chosen from its
// filter sheet (the button at the top of the list); the receipts of that kind then show in the list.
export async function openReceiptKind(page, name) {
  if (!(await page.locator("#view .rl-calm-filter:visible").count()) && !(await page.locator("#view .rl-cat-back:visible").count())) {
    await page.evaluate(() => window.go("receipts"));
  }
  // A group already open: back to the whole list first.
  if (await page.locator("#view .rl-cat-back:visible").count()) await page.locator("#view .rl-cat-back").first().click();
  await waitOutDoubleTap(page);
  await page.locator("#view .rl-calm-filter").first().click();
  const sheet = page.locator(".rl-sheet[aria-label='Filter receipts']").last();
  await sheet.locator(".rl-arow").filter({ has: page.getByText(name, { exact: true }) }).first().click();
  await sheet.waitFor({ state: "detached" }).catch(() => {});
}
// Taps a tab. The tab bar steps aside while the keyboard is up (someone typing), so the keyboard goes first, as it
// would on a phone.
export async function goTab(page, name) {
  await page.evaluate(() => { const a = document.activeElement; if (a && a.blur) a.blur(); });
  await waitOutDoubleTap(page);
  await tab(page, name).click();
}
// For tests that aren't about the first-run prompts: this phone has already said "Not now" to "What do you shop for?"
// and seen the four first-run tips, for whoever is signed in, so neither the one-time sheet on Home, the sign-up step nor
// the tips get in the way. (scripts/test-signup-ui.mjs, scripts/test-layout-ui.mjs and scripts/test-tips-ui.mjs test those.)
// (Whoever signs in, whenever: also when the test signs in after the page has opened.)
const firstRunDone = (what) => {
  const mark = () => {
    try {
      const s = JSON.parse(localStorage.getItem("relay.session.v1") || "null");
      if (!s || !s.email) return;
      if (what.interests) {
        const k = "relay.interests-later.v1", l = JSON.parse(localStorage.getItem(k) || "[]");
        if (!l.includes(s.email)) { l.push(s.email); localStorage.setItem(k, JSON.stringify(l)); }
      }
      if (what.tips) {
        const t = JSON.parse(localStorage.getItem("relay.tips.v1") || "{}");
        if (!t[s.email]) { t[s.email] = ["home", "ask", "browse", "receipts"]; localStorage.setItem("relay.tips.v1", JSON.stringify(t)); }
      }
    } catch (e) { /* storage blocked: nothing to do */ }
  };
  mark();
  const set = Storage.prototype.setItem;
  Storage.prototype.setItem = function (k, v) { set.call(this, k, v); if (k === "relay.session.v1") mark(); };
};
export async function skipInterests(ctx) { await ctx.addInitScript(firstRunDone, { interests: true, tips: true }); }
// For tests about interests but not the tips: the tips have been seen.
export async function skipTips(ctx) { await ctx.addInitScript(firstRunDone, { tips: true }); }

// Opens a page. If the app was still finishing a step of its own (going back a step in history after a sheet closed)
// the browser can drop the test's own navigation ("net::ERR_ABORTED"): then it simply goes again, as a person would.
export async function goTo(page, url) {
  for (let i = 0; ; i++) {
    try { return await page.goto(url); } catch (e) { if (i === 2 || !/ERR_ABORTED/.test(String(e && e.message))) throw e; await page.waitForTimeout(300); }
  }
}

// Opens Settings (from Profile), where Sign out and most rows are.
export async function openSettings(page) {
  if (!(await page.locator("#mePage .rl-arow:visible", { hasText: "Settings" }).count())) await openProfile(page);
  await waitOutDoubleTap(page);
  await page.locator("#mePage .rl-arow:visible", { hasText: "Settings" }).first().click();
  await page.getByRole("button", { name: "Sign out" }).waitFor();
}
