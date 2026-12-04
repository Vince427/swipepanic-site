-- Swipe Panic D1 Votes & Consensus Schema (v2 contract)
-- Apply with:
--   npx wrangler d1 execute swipepanic-votes --file=./migrations/0001_init_votes.sql --remote

CREATE TABLE IF NOT EXISTS card_tallies (
  card_id TEXT PRIMARY KEY,
  accept_count INTEGER NOT NULL DEFAULT 0,
  reject_count INTEGER NOT NULL DEFAULT 0,
  last_voted_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS card_country_tallies (
  card_id TEXT NOT NULL,
  country TEXT NOT NULL,
  accept_count INTEGER NOT NULL DEFAULT 0,
  reject_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (card_id, country)
);

CREATE TABLE IF NOT EXISTS card_daily_caps (
  card_id TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  vote_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (card_id, day_utc)
);

CREATE TABLE IF NOT EXISTS ip_rate_limits (
  ip_hash TEXT NOT NULL,
  hour_bucket TEXT NOT NULL,
  vote_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ip_hash, hour_bucket)
);

CREATE INDEX IF NOT EXISTS idx_card_daily_caps_day ON card_daily_caps(day_utc);
CREATE INDEX IF NOT EXISTS idx_ip_rate_limits_bucket ON ip_rate_limits(hour_bucket);
