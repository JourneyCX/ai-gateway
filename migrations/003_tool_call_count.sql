-- ============================================================
-- Migration 003 -- tool_call_count on usage_logs
-- Number of tool calls the model returned in the response (0 for plain
-- text answers, cache hits and errors). Adding the column on the
-- partitioned parent adds it to every partition. Safe to re-run; existing
-- rows get 0, and the old INSERT (without the column) keeps working.
-- ============================================================

ALTER TABLE usage_logs
    ADD COLUMN IF NOT EXISTS tool_call_count INTEGER NOT NULL DEFAULT 0;
