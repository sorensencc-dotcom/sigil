-- A bridge send claims the wake before it leaves the process.
-- dispatch_claimed_at is set for that attempt and cleared when the attempt
-- ends. A claim older than 30 minutes has expired, so a crashed relay does
-- not block the owner forever. The relay does not hold a connection while
-- the send is in flight.

ALTER TABLE board_wakes
  ADD COLUMN dispatch_claimed_at TIMESTAMPTZ NULL;
