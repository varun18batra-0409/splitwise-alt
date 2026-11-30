import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Record a payment: the amount is an input that looks like a printed number, so "Tap to edit" sits under it (founder, 30 Nov:
// "very difficult to know that the value is editable"; option A approved). Tapping the words focuses the amount box.
describe("Record a payment: the amount says it can be edited", () => {
  const form = readFileSync("src/components/RecordPaymentForm.tsx", "utf8");

  it("shows 'Tap to edit' under the amount, above the full-or-part line", () => {
    const hint = form.indexOf("Tap to edit");
    expect(hint).toBeGreaterThan(form.indexOf("<AmountInput"));
    expect(hint).toBeLessThan(form.indexOf("Full or part. You can record the rest later."));
  });

  it("the words are a label for the amount box, so tapping them opens the keyboard on it", () => {
    expect(form).toContain('id="pay-amount"');
    expect(form).toMatch(/<label htmlFor="pay-amount"[^>]*data-amount-edit-hint/);
  });

  it("the pencil is decoration only: screen readers still hear the box's own name", () => {
    expect(form).toMatch(/aria-label=\{`Amount \(\$\{currency\}\)`\}/);
    const label = form.slice(form.indexOf('<label htmlFor="pay-amount"'), form.indexOf("Tap to edit"));
    expect(label).toContain("aria-hidden");
  });
});
