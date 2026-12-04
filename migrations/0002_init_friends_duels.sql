-- Swipe Panic D1 Direct Friends & Duels Schema
CREATE TABLE IF NOT EXISTS social_profiles (
  friend_code TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS friendships (
  requester_code TEXT NOT NULL,
  addressee_code TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (requester_code, addressee_code)
);

CREATE TABLE IF NOT EXISTS direct_duels (
  id TEXT PRIMARY KEY,
  from_code TEXT NOT NULL,
  to_code TEXT NOT NULL,
  game TEXT NOT NULL,
  seed INTEGER NOT NULL,
  challenger_score INTEGER NOT NULL,
  responder_score INTEGER,
  challenge_code TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_friendships_addressee ON friendships(addressee_code, status);
CREATE INDEX IF NOT EXISTS idx_direct_duels_to ON direct_duels(to_code, status, created_at);
CREATE INDEX IF NOT EXISTS idx_direct_duels_from ON direct_duels(from_code, status, created_at);
