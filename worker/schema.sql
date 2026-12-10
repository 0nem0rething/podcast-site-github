-- Run once:  npx wrangler d1 execute podcast-stats --remote --file=schema.sql
CREATE TABLE IF NOT EXISTS listens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  day TEXT NOT NULL,            -- UTC date, YYYY-MM-DD
  lid TEXT NOT NULL,            -- random anonymous listener id (made in the listener's browser)
  sid TEXT NOT NULL,            -- random id for one visit to the site
  ep TEXT NOT NULL,             -- episode id from episodes.json
  sec REAL NOT NULL DEFAULT 0,  -- seconds listened since the previous event
  started INTEGER NOT NULL DEFAULT 0,
  completed INTEGER NOT NULL DEFAULT 0,
  pos REAL NOT NULL DEFAULT 0,  -- playhead position at the time of the event
  dur REAL NOT NULL DEFAULT 0,
  country TEXT,
  os TEXT,
  browser TEXT,
  installed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_listens_day ON listens(day);
CREATE INDEX IF NOT EXISTS idx_listens_ep_day ON listens(ep, day);
CREATE INDEX IF NOT EXISTS idx_listens_lid ON listens(lid);

CREATE TABLE IF NOT EXISTS subs (
  endpoint TEXT PRIMARY KEY,
  p256dh TEXT,
  auth TEXT,
  created INTEGER NOT NULL,
  day TEXT NOT NULL,
  country TEXT,
  os TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  removed_day TEXT
);
CREATE INDEX IF NOT EXISTS idx_subs_active ON subs(active);

CREATE TABLE IF NOT EXISTS announced (
  ep TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  silent INTEGER NOT NULL DEFAULT 0
);
