-- The schema of a ledger created by tidegap 0.30.0 (sqlite_master, autoindexes left out).
-- The perf harness (--schema 0.30.0) drops every index of a seeded ledger that this file does not create,
-- to measure the first open after an upgrade; ledger migration tests load it as a 0.30.0 ledger.
CREATE TRIGGER task_events_retention AFTER DELETE ON tasks
BEGIN
  DELETE FROM task_events WHERE task_id = OLD.task_id;
END;
CREATE TABLE carbon_budget_alerts (
  window_kind   TEXT NOT NULL,
  window_start  TEXT NOT NULL,
  threshold_g   REAL NOT NULL,
  actual_g      REAL NOT NULL,
  task_id       TEXT,
  alerted_at    TEXT NOT NULL,
  PRIMARY KEY (window_kind, window_start, threshold_g)
);
CREATE TABLE channels (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 1,
  events_json  TEXT NOT NULL,
  config_json  TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
CREATE TABLE jobs (
  job_id               TEXT PRIMARY KEY,
  title                TEXT NOT NULL,
  status               TEXT NOT NULL,
  cadence              TEXT NOT NULL,
  cadence_hours        INTEGER,
  cadence_days         TEXT,
  window_start         TEXT,
  window_end           TEXT,
  time_zone            TEXT NOT NULL,
  runner               TEXT NOT NULL,
  template_json        TEXT NOT NULL,
  caps_json            TEXT NOT NULL,
  notify               TEXT NOT NULL DEFAULT 'every_run',
  origin_host          TEXT,
  origin_cwd           TEXT,
  created_by           TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  revision             INTEGER NOT NULL DEFAULT 1,
  next_seq             INTEGER NOT NULL DEFAULT 1,
  pending_task_id      TEXT,
  last_task_id         TEXT,
  last_run_started_at  TEXT,
  last_outcome         TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  retry_used           INTEGER NOT NULL DEFAULT 0,
  pause_reason         TEXT,
  paused_at            TEXT,
  pause_notified_at    TEXT,
  until                TEXT,
  runs_left            INTEGER,
  ended_at             TEXT,
  end_reason           TEXT,
  end_notified_at      TEXT,
  wake_json            TEXT,
  origin_session_id    TEXT,
  extra_task_id        TEXT
);
CREATE TABLE meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
CREATE TABLE task_events (
  id       INTEGER PRIMARY KEY,
  task_id  TEXT NOT NULL,
  at       TEXT NOT NULL,
  kind     TEXT NOT NULL,
  actor    TEXT NOT NULL,
  details  TEXT NOT NULL
);
CREATE TABLE tasks (
  task_id           TEXT PRIMARY KEY,
  status            TEXT NOT NULL,
  enqueued_at       TEXT NOT NULL,
  scheduled_for     TEXT,
  completed_at      TEXT,
  region            TEXT NOT NULL,
  carbon_budget_g   REAL,
  result_json       TEXT,
  error             TEXT,
  receipt_json      TEXT,
  intensity_source  TEXT,
  body_json         TEXT,
  estimated_carbon_g REAL,
  deadline          TEXT,
  batch_id          TEXT,
  routing_decision  TEXT,
  title             TEXT,
  origin_host       TEXT,
  origin_cwd        TEXT,
  read_at           TEXT,
  parent_task_id    TEXT,
  deadline_kind     TEXT,
  quota_provider    TEXT,
  series_id         TEXT,
  repeat            TEXT,
  origin_session_id TEXT,
  not_before        TEXT
, job_id TEXT);
CREATE INDEX jobs_status_idx ON jobs(status);
CREATE INDEX task_events_task_idx ON task_events(task_id, at);
CREATE INDEX tasks_enqueued_idx ON tasks(enqueued_at);
CREATE INDEX tasks_job_idx ON tasks(job_id);
CREATE INDEX tasks_job_status_idx ON tasks(job_id, status);
CREATE INDEX tasks_parent_idx ON tasks(parent_task_id);
CREATE INDEX tasks_series_idx ON tasks(series_id);
CREATE INDEX tasks_session_notice_idx ON tasks(origin_session_id, completed_at);
CREATE INDEX tasks_status_completed_idx ON tasks(status, completed_at);
CREATE INDEX tasks_status_idx ON tasks(status);
CREATE INDEX tasks_status_read_idx ON tasks(status, read_at);
