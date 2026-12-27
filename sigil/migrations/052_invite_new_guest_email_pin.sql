-- Admin invites for new guests: pin a provider and an email address with no
-- existing human behind it. A pin is now one of: none, a targeted human
-- (human, endpoint, issuer and one of subject or email), or a new guest
-- (issuer and email only).

ALTER TABLE room_invites DROP CONSTRAINT room_invites_target_all_or_none_check;
ALTER TABLE room_invites ADD CONSTRAINT room_invites_target_all_or_none_check CHECK (
  (target_human_id IS NULL AND target_endpoint_id IS NULL AND target_issuer IS NULL AND target_subject IS NULL AND target_email IS NULL)
  OR (target_human_id IS NOT NULL AND target_endpoint_id IS NOT NULL AND target_issuer IS NOT NULL
      AND ((target_subject IS NULL) <> (target_email IS NULL)))
  OR (target_human_id IS NULL AND target_endpoint_id IS NULL AND target_issuer IS NOT NULL
      AND target_subject IS NULL AND target_email IS NOT NULL));
