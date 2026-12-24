-- Passkey login of the private V1 routes. No secret: public keys, and only the hash of a session.
CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, public_key TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS passkey_challenges (challenge TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS passkey_sessions (token_hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
-- A setup code works one time only.
CREATE TABLE IF NOT EXISTS passkey_codes (code_hash TEXT PRIMARY KEY, used INTEGER NOT NULL);
