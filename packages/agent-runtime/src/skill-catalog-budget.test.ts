import { describe, expect, it } from "vitest";
import {
  SKILL_CATALOG_BUDGET_CHARS,
  skillCatalogBudget,
  skillCatalogChars,
} from "./skill-catalog-budget.js";
import { SKILL_DESCRIPTION_INDEX_CHARS, skillEntry } from "./plugin-skills-prompt.js";

const entry = (id: string, description = "", name = id) => ({ id, name, description });

describe("skillCatalogChars", () => {
  it("counts the line the prompt actually shows", () => {
    const one = entry("abcd", "123456");
    expect(skillCatalogChars([one])).toBe(skillEntry(one).length);
  });

  it("treats a missing description as empty rather than an error", () => {
    expect(skillCatalogChars([{ id: "abcd", name: "abcd" }])).toBe(
      skillCatalogChars([entry("abcd", "")]),
    );
  });

  it("is zero for an empty library", () => {
    expect(skillCatalogChars([])).toBe(0);
  });

  it("pays the description cap, not the raw description", () => {
    // The renderer cuts at the index cap, so a 400-character description costs the same
    // as a 60-character one. Counting it in full made a real library of 79 skills report
    // 9,090 characters on every turn while the prompt carried far less.
    const long = entry("a", "x".repeat(400));
    const capped = entry("a", "x".repeat(SKILL_DESCRIPTION_INDEX_CHARS));
    expect(skillCatalogChars([long])).toBe(skillCatalogChars([capped]));
    expect(skillCatalogChars([long])).toBeLessThan(200);
  });
});

describe("skillCatalogBudget", () => {
  it("matches the measured cost of a real entry", () => {
    const library = [
      entry("add-npm-script", "Use when asked to add an npm script to a package."),
      entry("loadbox-log-triage", "Use when a loadbox run fails and the log is the only evidence."),
    ];
    const budget = skillCatalogBudget(library);
    expect(budget.skills).toBe(2);
    expect(budget.chars / budget.skills).toBeGreaterThan(40);
    expect(budget.chars / budget.skills).toBeLessThan(180);
    expect(budget.over).toBe(false);
  });

  it("goes over once the rendered entries pass the limit", () => {
    const library = Array.from({ length: 200 }, (_, index) =>
      entry(`skill-${index}`, "x".repeat(80)),
    );
    const budget = skillCatalogBudget(library);
    expect(budget.over).toBe(true);
    expect(budget.chars).toBeGreaterThan(SKILL_CATALOG_BUDGET_CHARS);
  });

  it("does not go over just below the limit", () => {
    const library = [entry("a", "x".repeat(SKILL_CATALOG_BUDGET_CHARS - 10))];
    expect(skillCatalogBudget(library).over).toBe(false);
  });

  it("accepts an explicit limit so a caller can preview a tighter budget", () => {
    const one = entry("abcd", "123456");
    const budget = skillCatalogBudget([one], skillEntry(one).length);
    expect(budget).toEqual({
      chars: skillEntry(one).length,
      limit: skillEntry(one).length,
      skills: 1,
      over: false,
    });
  });
});
