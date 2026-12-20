-- Google sign-in (#434): a targeted invite can pin a verified email address
-- instead of a provider subject. Google's subject is opaque and the operator
-- cannot look it up ahead of time, so an `invite create --self|--human
-- --provider google --email <address>` pin stores the address; redemption
-- requires email_verified and a case-insensitive match, then records the
-- token's `sub` as the identity. A targeted invite carries exactly one of
-- target_subject and target_email.

ALTER TABLE room_invites ADD COLUMN target_email TEXT;

ALTER TABLE room_invites DROP CONSTRAINT room_invites_target_all_or_none_check;
ALTER TABLE room_invites ADD CONSTRAINT room_invites_target_all_or_none_check CHECK (
  (target_human_id IS NULL AND target_endpoint_id IS NULL AND target_issuer IS NULL AND target_subject IS NULL AND target_email IS NULL)
  OR (target_human_id IS NOT NULL AND target_endpoint_id IS NOT NULL AND target_issuer IS NOT NULL
      AND ((target_subject IS NULL) <> (target_email IS NULL))));
