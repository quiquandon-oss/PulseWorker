-- Second, detailed reading of a Foufi video (cpx-foufi-detail.js). One row per video; foufi_digest does not change.
CREATE TABLE IF NOT EXISTS foufi_detail (
  video_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  model TEXT NOT NULL,
  detail_json TEXT,
  error_message TEXT,
  updated_ts INTEGER NOT NULL
);
