import { describe, it, expect } from "vitest";
import { generateClassList, groupByClass } from "./generateClassList";

const pupil = (name: string, className: string, n: number) => ({
  student_id: `GPC-${String(n).padStart(4, "0")}`,
  name,
  class: className,
});

const opts = { schoolName: "God's Pillar College", periodLabel: "2026/2027 · Term 1" };

describe("groupByClass", () => {
  it("groups in ladder order, not alphabetical or insertion order", () => {
    const groups = groupByClass([
      pupil("Zara Bello", "SSS1", 1),
      pupil("Ada Okoro", "Primary 1", 2),
      pupil("Emeka Nwosu", "Nursery 2", 3),
      pupil("Tunde Ade", "JSS1", 4),
    ]);
    expect(groups.map((g) => g.className)).toEqual([
      "Nursery 2", "Primary 1", "JSS1", "SSS1",
    ]);
  });

  it("sorts pupils by name inside a class", () => {
    const groups = groupByClass([
      pupil("Zara Bello", "Primary 3", 1),
      pupil("Ada Okoro", "Primary 3", 2),
      pupil("Musa Idris", "Primary 3", 3),
    ]);
    expect(groups[0].students.map((s) => s.name)).toEqual([
      "Ada Okoro", "Musa Idris", "Zara Bello",
    ]);
  });

  it("narrows to one class when asked, because a teacher wants their own sheet", () => {
    const groups = groupByClass(
      [pupil("Ada Okoro", "Primary 3", 1), pupil("Tunde Ade", "JSS1", 2)],
      "Primary 3"
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].students).toHaveLength(1);
  });

  // A pupil whose class is off the ladder (free-text left over from before the
  // class list was fixed) must still be printed. Dropping them means a child is
  // missing from the sheet their parent is reading, with nothing to say why.
  it("keeps unknown and blank classes, listing them after the ladder", () => {
    const groups = groupByClass([
      pupil("Ada Okoro", "Primary 3", 1),
      pupil("Chidi Eze", "Basic 4", 2),
      { student_id: "GPC-0003", name: "Ngozi Obi", class: null },
    ]);
    expect(groups.map((g) => g.className)).toEqual([
      "Primary 3", "Basic 4", "No class set",
    ]);
    expect(groups.flatMap((g) => g.students)).toHaveLength(3);
  });
});

describe("class list PDF", () => {
  it("gives every class its own page, so the stack can be handed out per class", () => {
    const groups = groupByClass([
      pupil("Ada Okoro", "Primary 1", 1),
      pupil("Tunde Ade", "Primary 2", 2),
      pupil("Musa Idris", "Primary 3", 3),
    ]);
    const doc = generateClassList(groups, opts);
    expect(doc.getNumberOfPages()).toBe(3);
  });

  // The pitch is the whole reason this is worth printing: a teacher wants ONE
  // sheet for their class, not a sheet and a stub. A normal Nigerian class runs
  // to around forty, so forty has to fit.
  it("fits a class of forty on a single sheet", () => {
    const groups = groupByClass(
      Array.from({ length: 40 }, (_, i) => pupil(`Pupil Number ${i + 1}`, "Primary 3", i + 1))
    );
    expect(generateClassList(groups, opts).getNumberOfPages()).toBe(1);
  });

  it("paginates a class too big for one sheet", () => {
    const groups = groupByClass(
      Array.from({ length: 90 }, (_, i) => pupil(`Pupil Number ${i + 1}`, "Primary 3", i + 1))
    );
    const doc = generateClassList(groups, opts);
    expect(doc.getNumberOfPages()).toBeGreaterThan(1);
    expect(doc.output("blob").size).toBeGreaterThan(0);
  });

  it("does not throw on a name far wider than the column", () => {
    const doc = generateClassList(
      groupByClass([pupil("Oluwaseunfunmi Adebayo-Ogundimu Chukwuemeka".repeat(4), "JSS1", 1)]),
      { schoolName: "A Very Long School Name ".repeat(6) }
    );
    expect(doc.getNumberOfPages()).toBe(1);
  });

  it("produces an explained sheet rather than a blank one for an empty roster", () => {
    const doc = generateClassList([], opts);
    expect(doc.getNumberOfPages()).toBe(1);
    expect(doc.output("blob").size).toBeGreaterThan(0);
  });
});
