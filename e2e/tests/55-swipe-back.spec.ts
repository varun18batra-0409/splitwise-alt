import { test, expect } from "../fixtures";
import { testEmail, groupName } from "../env";
import { signUp } from "../helpers/auth";
import { contextFor, createGroup, joinGroup, openSplit, settled } from "../helpers/app";

// Swipe back never walks through a page again (founder, 25 Dec 2026: "back repeats pages").
// page.goBack() is the phone's swipe back / back button. Every step after the first page is a tap,
// as a person would do it (a page.goto would start a new visit).
test("swipe back: after the Back arrow, and after Save, no page comes back twice", async ({ browser }) => {
  test.setTimeout(150_000);
  const asha = await signUp("Asha", testEmail("swipe-asha"));
  const ravi = await signUp("Ravi", testEmail("swipe-ravi"));
  const A = await (await contextFor(browser, asha)).newPage();
  const R = await (await contextFor(browser, ravi)).newPage();
  const g = await createGroup(A, groupName("Swipe back"), "Trip");
  await joinGroup(R, g.invite, g.path);
  const path = () => new URL(A.url()).pathname;

  // 1. Your groups → the group → Add expense → the Back arrow → swipe back.
  //    Before: the arrow opened the group as a new page, so the swipe went to Add expense again.
  await A.goto("/groups");
  await settled(A);
  await A.locator(`a[href="${g.path}"]`).first().click();
  await A.waitForURL((u) => u.pathname === g.path);
  await settled(A);
  await A.locator(`a[href="${g.path}/add"]`).first().click();
  await A.waitForURL((u) => u.pathname === `${g.path}/add`);
  await settled(A);
  await A.getByRole("link", { name: "Back", exact: true }).first().click();
  await A.waitForURL((u) => u.pathname === g.path);
  await settled(A);
  await A.goBack();
  await A.waitForURL((u) => u.pathname === "/groups");
  expect(path()).toBe("/groups");

  // 2. The group → Add expense → Save (opens the group's Activity) → swipe back.
  //    Before: the swipe went back to the filled-in form.
  await settled(A);
  await A.locator(`a[href="${g.path}"]`).first().click();
  await A.waitForURL((u) => u.pathname === g.path);
  await settled(A);
  await A.locator(`a[href="${g.path}/add"]`).first().click();
  await A.waitForURL((u) => u.pathname === `${g.path}/add`);
  await settled(A);
  await A.locator("#expense-name").fill("Ferry tickets");
  await A.getByLabel("Amount", { exact: true }).fill("800");
  await openSplit(A);
  await A.getByRole("button", { name: "Everyone equally" }).click();
  await A.getByRole("button", { name: "Save expense" }).click();
  await A.waitForURL(/tab=activity/);
  await settled(A);
  await expect(A.getByText("Ferry tickets").first()).toBeVisible();
  await A.goBack();
  await A.waitForURL((u) => u.pathname === "/groups");
  await settled(A);
  expect(path()).toBe("/groups");

  // 3. An ordinary trail is untouched: the group → Add expense → swipe back lands on the group.
  await A.locator(`a[href="${g.path}"]`).first().click();
  await A.waitForURL((u) => u.pathname === g.path);
  await settled(A);
  await A.locator(`a[href="${g.path}/add"]`).first().click();
  await A.waitForURL((u) => u.pathname === `${g.path}/add`);
  await settled(A);
  await A.goBack();
  await A.waitForURL((u) => u.pathname === g.path);
  await settled(A);
  // Opened from a link (a new visit, nothing of ours behind): the arrow still opens the screen above.
  await A.goto(`${g.path}/add`);
  await settled(A);
  await A.getByRole("link", { name: "Back", exact: true }).first().click();
  await A.waitForURL((u) => u.pathname === g.path);
});
