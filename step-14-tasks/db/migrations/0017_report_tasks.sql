-- Step 14: the report Workflow is also an MCP task. Two new statuses (a very large report waits
-- for its starter's confirmation; a task can be cancelled) and the numbers a progress bar needs.
ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_status_check;
ALTER TABLE reports ADD CONSTRAINT reports_status_check
  CHECK (status IN ('running', 'awaiting_confirmation', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled'));

-- Months read so far, and months in all. The progress of a run is real: one more month per step.
ALTER TABLE reports ADD COLUMN IF NOT EXISTS steps_done integer NOT NULL DEFAULT 0 CHECK (steps_done >= 0);
ALTER TABLE reports ADD COLUMN IF NOT EXISTS steps_total integer NOT NULL DEFAULT 0 CHECK (steps_total >= 0);
