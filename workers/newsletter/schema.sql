-- D1 database "amernews-newsletter"
CREATE TABLE IF NOT EXISTS subscribers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',      -- pending | active | unsubscribed
  frequency TEXT NOT NULL DEFAULT 'daily',     -- daily | weekly
  language TEXT NOT NULL DEFAULT 'All',        -- All | English | Bangla
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  confirm_sent_at TEXT,
  confirm_sends INTEGER NOT NULL DEFAULT 0,
  confirmed_at TEXT,
  unsubscribed_at TEXT,
  last_sent_at TEXT,
  ip_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_sub_status ON subscribers(status, frequency);
CREATE TABLE IF NOT EXISTS sends (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscriber_id INTEGER,
  email TEXT,
  kind TEXT,                                   -- confirm | daily | weekly
  provider TEXT,
  ok INTEGER,
  error TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS rate (
  k TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  window_start TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS sends_mark_sent AFTER INSERT ON sends
WHEN NEW.ok = 1 AND NEW.kind IN ('daily','weekly')
BEGIN UPDATE subscribers SET last_sent_at = NEW.at WHERE id = NEW.subscriber_id; END;
