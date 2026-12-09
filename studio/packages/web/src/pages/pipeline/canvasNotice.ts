/**
 * How long a canvas-gesture notice stays up — copy/paste/duplicate, and U9's
 * Arrange.
 *
 * Long enough to read a short sentence unhurriedly, short enough that it is
 * gone before the next thing the operator does — the point of the line is to
 * confirm a gesture landed, and nothing about it is worth going back to.
 *
 * ONE line for all of them, not one per feature. They are the same kind of fact
 * (a gesture that is already over), only one gesture can be the most recent, and
 * two live regions on one page can announce over each other — a collision this
 * canvas already has a ticket for (#960). Arrange reuses it rather than adding
 * the third.
 */
export const CANVAS_NOTICE_MS = 6_000;
