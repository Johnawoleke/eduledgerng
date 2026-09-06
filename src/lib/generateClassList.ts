// The class register a school prints, class by class, and hands to a teacher.
//
// This is NOT the credential slips. Slips carry a password, so they cover only
// pupils who have not yet set their own, must be cut up, and are sensitive
// until they are distributed. This is the other half of the same problem the
// school actually asked for: one sheet per class listing every pupil in it with
// their full name and their login id, safe to photocopy, pin to a noticeboard
// or read out, because it contains no password and nothing about money.
//
// A school with 300 pupils cannot read 300 ids off a dashboard, and the pupils
// who have already changed their password — the ones no slip is printed for —
// still forget their id. This is the list that answers "what is my ID".
//
// One class per page, always, even when a class is four pupils. A page per
// class is what makes the stack shareable: the Primary 3 teacher gets the
// Primary 3 sheet.
import jsPDF from "jspdf";
import { classRank } from "./classes";

export interface ClassListStudent {
  student_id: string;
  name: string;
  class: string | null;
}

export interface ClassListOptions {
  schoolName: string;
  /** e.g. "2026/2027 · Term 1". Shown as context; the list itself is not period-scoped. */
  periodLabel?: string | null;
  generatedAt?: Date;
}

export interface ClassGroup {
  className: string;
  students: ClassListStudent[];
}

/**
 * Group a roster into printable classes, in ladder order.
 *
 * Classes with nobody in them are dropped: the roster on screen lists every
 * class so a school can see what it has not set up yet, but a printed page
 * naming a class and then listing nobody is just paper. A class the ladder does
 * not know (an old free-text value from before the class list was fixed) still
 * gets its page, after the known ones, rather than being silently lost.
 */
export const groupByClass = (
  students: ClassListStudent[],
  only?: string | null
): ClassGroup[] => {
  const groups = new Map<string, ClassListStudent[]>();
  for (const s of students) {
    const name = (s.class || "").trim() || "No class set";
    if (only && name !== only) continue;
    const hit = groups.get(name);
    if (hit) hit.push(s);
    else groups.set(name, [s]);
  }

  return Array.from(groups.entries())
    .map(([className, list]) => ({
      className,
      students: [...list].sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => {
      const ra = classRank(a.className);
      const rb = classRank(b.className);
      // classRank returns -1 for anything off the ladder; those sort last,
      // alphabetically, instead of jumping to the front of the stack.
      if (ra !== rb) return (ra < 0 ? Infinity : ra) - (rb < 0 ? Infinity : rb);
      return a.className.localeCompare(b.className);
    });
};

const MARGIN = 15;
// Tight enough that a normal Nigerian class — up to about forty — lands on a
// single sheet, which is the whole point of the thing; loose enough to stay
// readable after the photocopier, which is how these actually travel.
const ROW_H = 5.8;

export const generateClassList = (
  groups: ClassGroup[],
  { schoolName, periodLabel, generatedAt = new Date() }: ClassListOptions
): jsPDF => {
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const bottom = pageH - 14;
  const COL = { sn: MARGIN, name: MARGIN + 14, id: pageW - MARGIN };
  const nameWidth = COL.id - COL.name - 34;

  const date = generatedAt.toLocaleDateString("en-NG", {
    day: "numeric", month: "long", year: "numeric",
  });

  let y = MARGIN;

  const columnHeader = () => {
    doc.setFont("helvetica", "bold");
    doc.setFontSize(8);
    doc.setTextColor(120);
    doc.text("S/N", COL.sn, y);
    doc.text("FULL NAME", COL.name, y);
    doc.text("STUDENT ID", COL.id, y, { align: "right" });
    doc.setTextColor(0);
    doc.setFont("helvetica", "normal");
    y += 2;
    doc.setDrawColor(190);
    doc.line(MARGIN, y, pageW - MARGIN, y);
    y += 5;
  };

  const classHeader = (g: ClassGroup, continued: boolean) => {
    y = MARGIN;
    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    doc.setTextColor(90);
    doc.text(doc.splitTextToSize(schoolName, pageW - MARGIN * 2 - 40)[0] || "", MARGIN, y);
    doc.text("Class list", pageW - MARGIN, y, { align: "right" });
    doc.setTextColor(0);
    y += 8;

    doc.setFont("helvetica", "bold");
    doc.setFontSize(17);
    doc.text(continued ? `${g.className} (continued)` : g.className, MARGIN, y);
    if (periodLabel) {
      doc.setFont("helvetica", "normal");
      doc.setFontSize(9);
      doc.setTextColor(90);
      doc.text(periodLabel, pageW - MARGIN, y, { align: "right" });
      doc.setTextColor(0);
    }
    y += 5.5;

    doc.setFont("helvetica", "normal");
    doc.setFontSize(9);
    doc.setTextColor(90);
    const count = g.students.length;
    doc.text(
      `${count} ${count === 1 ? "student" : "students"}  ·  Generated ${date}`,
      MARGIN, y
    );
    doc.setTextColor(0);
    y += 6;
    columnHeader();
  };

  const printable = groups.filter((g) => g.students.length > 0);

  if (printable.length === 0) {
    // Never hand back a blank sheet with no explanation — a school that prints
    // one assumes the download broke.
    doc.setFont("helvetica", "bold");
    doc.setFontSize(14);
    doc.text(schoolName, MARGIN, y + 4);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    doc.setTextColor(90);
    doc.text("No students on the roster yet.", MARGIN, y + 12);
    return doc;
  }

  printable.forEach((g, gi) => {
    if (gi > 0) doc.addPage();
    classHeader(g, false);

    doc.setFontSize(11);
    g.students.forEach((s, i) => {
      if (y + ROW_H > bottom) {
        doc.addPage();
        classHeader(g, true);
        doc.setFontSize(11);
      }
      // A faint band every other row: 40 names in one column is easy to slip a
      // line on when you are reading an id back to a parent over the phone.
      if (i % 2 === 1) {
        doc.setFillColor(246, 246, 246);
        doc.rect(MARGIN - 2, y - 4, pageW - MARGIN * 2 + 4, ROW_H, "F");
      }
      doc.setTextColor(120);
      doc.setFontSize(9);
      doc.text(String(i + 1), COL.sn, y);

      doc.setTextColor(0);
      doc.setFontSize(11);
      doc.text(doc.splitTextToSize(s.name, nameWidth)[0] || "", COL.name, y);

      // Monospaced, because the whole point of the sheet is that somebody types
      // this id in — and 0/O and 1/l are the two mistakes they will make.
      doc.setFont("courier", "bold");
      doc.text(s.student_id, COL.id, y, { align: "right" });
      doc.setFont("helvetica", "normal");
      y += ROW_H;
    });
  });

  const pages = doc.getNumberOfPages();
  for (let p = 1; p <= pages; p++) {
    doc.setPage(p);
    doc.setFontSize(8);
    doc.setTextColor(140);
    doc.text(
      "Student IDs only — no passwords. Safe to display or hand out.",
      MARGIN, pageH - 10
    );
    doc.text(`Page ${p} of ${pages}`, pageW - MARGIN, pageH - 10, { align: "right" });
    doc.setTextColor(0);
  }

  return doc;
};
