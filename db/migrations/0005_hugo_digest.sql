-- Digest of Hugo's long videos (cpx-hugo.js). One row per video; no Foufi table changes.
CREATE TABLE IF NOT EXISTS hugo_digest (
  video_id TEXT PRIMARY KEY,
  published_ts INTEGER,
  title TEXT,
  url TEXT,
  transcript_status TEXT NOT NULL,
  summary_json TEXT,
  overall_lean TEXT,
  fetched_ts INTEGER NOT NULL,
  error_message TEXT
);
