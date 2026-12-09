-- Partial expression index for lookupTaskResult (AG-UI history window, #373).
-- Optimizes:
-- SELECT message_id, room_seq FROM envelopes
-- WHERE conversation_id = $1 AND message_type = 'task.result'
--   AND body->>'task_id' = $2 AND envelope_status = 'accepted' AND room_seq IS NOT NULL
CREATE INDEX IF NOT EXISTS envelopes_task_result_lookup_idx
ON envelopes (conversation_id, (body->>'task_id'))
WHERE message_type = 'task.result' AND envelope_status = 'accepted' AND room_seq IS NOT NULL;
