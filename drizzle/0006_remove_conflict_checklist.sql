-- The conflict check was retired. Drop the open "Conflict check completed" item
-- from existing checklists; items already ticked stay as history.
DELETE FROM "checklist_items" WHERE "label" = 'Conflict check completed' AND "done_at" IS NULL;
