-- First set PASSKEY_LOCK to "0": without these tables the private routes stay closed.
DROP TABLE IF EXISTS passkey_sessions;
DROP TABLE IF EXISTS passkey_challenges;
DROP TABLE IF EXISTS passkeys;
DROP TABLE IF EXISTS passkey_codes;
