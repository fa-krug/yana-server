import { z } from "zod";

export const timelineSchema = z.object({
  name: z.string().trim().min(1, "A name is required."),
  // Deduplicated because the action compares this list's length with the number
  // of matching rows, and inserts one `timeline_tags` row per entry.
  tagIds: z
    .array(z.number().int())
    .min(1, "At least one tag is required.")
    .transform((ids) => [...new Set(ids)]),
});
