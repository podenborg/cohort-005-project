import { describe, it, expect, beforeEach } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import {
  getNote,
  isLessonBookmarked,
  lessonBelongsToCourse,
  listSavedBookmarks,
  listSavedNotes,
  MAX_NOTE_LENGTH,
  saveNote,
  toggleBookmark,
} from "./bookmarks-notes.server";
import { approveRefundRequest } from "./refunds.server";
import { fakeNotifications } from "./notifications.fake.server";

type TestDb = ReturnType<typeof createTestDb>;

const T1 = new Date("2026-10-06T12:00:00.000Z");
const T2 = new Date("2026-10-06T13:00:00.000Z");

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;
let lesson1Id: number;
let lesson2Id: number;

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);

  const mod = db
    .insert(schema.modules)
    .values({ courseId: base.course.id, title: "Module 1", position: 1 })
    .returning()
    .get();

  lesson1Id = db
    .insert(schema.lessons)
    .values({ moduleId: mod.id, title: "Lesson 1", position: 1 })
    .returning()
    .get().id;

  lesson2Id = db
    .insert(schema.lessons)
    .values({ moduleId: mod.id, title: "Lesson 2", position: 2 })
    .returning()
    .get().id;
});

describe("bookmarks", () => {
  it("toggles a bookmark on and off for a Lesson", () => {
    expect(isLessonBookmarked(db, base.user.id, lesson1Id)).toBe(false);

    expect(toggleBookmark(db, base.user.id, lesson1Id, T1)).toBe(true);
    expect(isLessonBookmarked(db, base.user.id, lesson1Id)).toBe(true);

    expect(toggleBookmark(db, base.user.id, lesson1Id, T2)).toBe(false);
    expect(isLessonBookmarked(db, base.user.id, lesson1Id)).toBe(false);
  });

  it("enforces at most one Bookmark per Student per Lesson at the database level", () => {
    toggleBookmark(db, base.user.id, lesson1Id, T1);

    expect(() =>
      db
        .insert(schema.bookmarks)
        .values({ userId: base.user.id, lessonId: lesson1Id })
        .run()
    ).toThrow();
  });
});

describe("notes", () => {
  it("creates a Note, then replaces its body and advances updatedAt while keeping createdAt", () => {
    const first = saveNote(db, base.user.id, lesson1Id, "  First thought  ", T1);
    expect(first).toMatchObject({
      ok: true,
      note: {
        userId: base.user.id,
        lessonId: lesson1Id,
        body: "First thought",
        createdAt: T1.toISOString(),
        updatedAt: T1.toISOString(),
      },
    });

    const second = saveNote(db, base.user.id, lesson1Id, "Updated thought", T2);
    expect(second).toMatchObject({
      ok: true,
      note: {
        userId: base.user.id,
        lessonId: lesson1Id,
        body: "Updated thought",
        createdAt: T1.toISOString(),
        updatedAt: T2.toISOString(),
      },
    });

    expect(getNote(db, base.user.id, lesson1Id)?.body).toBe("Updated thought");
  });

  it("enforces at most one Note per Student per Lesson at the database level", () => {
    saveNote(db, base.user.id, lesson1Id, "One note", T1);

    expect(() =>
      db
        .insert(schema.notes)
        .values({
          userId: base.user.id,
          lessonId: lesson1Id,
          body: "Duplicate note",
        })
        .run()
    ).toThrow();
  });

  it("accepts a Note at exactly 2,000 characters and refuses one at 2,001", () => {
    const atLimit = "a".repeat(MAX_NOTE_LENGTH);
    const okResult = saveNote(db, base.user.id, lesson1Id, atLimit, T1);
    expect(okResult.ok).toBe(true);
    expect(getNote(db, base.user.id, lesson1Id)?.body).toHaveLength(
      MAX_NOTE_LENGTH
    );

    const overLimit = "a".repeat(MAX_NOTE_LENGTH + 1);
    const failResult = saveNote(db, base.user.id, lesson1Id, overLimit, T2);
    expect(failResult).toEqual({
      ok: false,
      error: "Notes must be 2,000 characters or fewer.",
    });
    // Existing note is untouched when an over-long save is refused.
    expect(getNote(db, base.user.id, lesson1Id)?.body).toHaveLength(
      MAX_NOTE_LENGTH
    );
  });
});

describe("saved lists", () => {
  it("returns only the Student's own rows, newest first, with Lesson and Course details", () => {
    const otherStudent = db
      .insert(schema.users)
      .values({
        name: "Other Student",
        email: "other@example.com",
        role: schema.UserRole.Student,
      })
      .returning()
      .get();

    toggleBookmark(db, base.user.id, lesson1Id, T1);
    toggleBookmark(db, base.user.id, lesson2Id, T2);
    toggleBookmark(db, otherStudent.id, lesson1Id, T2);

    saveNote(db, base.user.id, lesson1Id, "Note on lesson 1", T1);
    saveNote(db, base.user.id, lesson2Id, "Note on lesson 2", T2);
    saveNote(db, otherStudent.id, lesson1Id, "Other student's private note", T2);

    const savedBookmarks = listSavedBookmarks(db, base.user.id);
    expect(savedBookmarks).toHaveLength(2);
    expect(savedBookmarks.map((b) => b.lessonTitle)).toEqual([
      "Lesson 2",
      "Lesson 1",
    ]);
    expect(savedBookmarks[0]).toMatchObject({
      lessonId: lesson2Id,
      lessonTitle: "Lesson 2",
      courseTitle: base.course.title,
      courseSlug: base.course.slug,
    });

    const savedNotes = listSavedNotes(db, base.user.id);
    expect(savedNotes).toHaveLength(2);
    expect(savedNotes.map((n) => n.body)).toEqual([
      "Note on lesson 2",
      "Note on lesson 1",
    ]);
    expect(savedNotes[0]).toMatchObject({
      lessonId: lesson2Id,
      lessonTitle: "Lesson 2",
      courseTitle: base.course.title,
      courseSlug: base.course.slug,
    });
  });

  it("checks whether a Lesson belongs to a Course", () => {
    const otherCourse = db
      .insert(schema.courses)
      .values({
        title: "Other Course",
        slug: "other-course",
        description: "Another course",
        salesCopy: "Sales copy",
        status: schema.CourseStatus.Published,
        instructorId: base.instructor.id,
        categoryId: base.category.id,
        price: 5000,
      })
      .returning()
      .get();

    expect(lessonBelongsToCourse(db, lesson1Id, base.course.id)).toBe(true);
    expect(lessonBelongsToCourse(db, lesson1Id, otherCourse.id)).toBe(false);
  });
});

describe("refund retention", () => {
  it("keeps a Student's Bookmarks and Notes when their Refund is approved", async () => {
    const platformAdmin = db
      .insert(schema.users)
      .values({
        name: "Admin",
        email: "admin@example.com",
        role: schema.UserRole.Admin,
      })
      .returning()
      .get();

    const purchase = db
      .insert(schema.purchases)
      .values({
        userId: base.user.id,
        courseId: base.course.id,
        amountPaid: 7900,
        createdAt: T1.toISOString(),
        country: "US",
      })
      .returning()
      .get();

    db.insert(schema.enrollments)
      .values({
        userId: base.user.id,
        courseId: base.course.id,
        enrolledAt: T1.toISOString(),
      })
      .run();

    toggleBookmark(db, base.user.id, lesson1Id, T1);
    saveNote(db, base.user.id, lesson1Id, "My study notes", T1);

    const refundRequest = db
      .insert(schema.refunds)
      .values({
        purchaseId: purchase.id,
        reason: "Changed my mind",
      })
      .returning()
      .get();

    const approved = await approveRefundRequest(
      db,
      refundRequest.id,
      platformAdmin.id,
      null,
      T2,
      fakeNotifications()
    );
    expect(approved.ok).toBe(true);

    expect(isLessonBookmarked(db, base.user.id, lesson1Id)).toBe(true);
    expect(getNote(db, base.user.id, lesson1Id)?.body).toBe("My study notes");
  });
});
