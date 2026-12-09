-- recentIncidents() filters/sorts on started_at alone; without this index every
-- status refresh scanned the whole incidents table.
-- Already applied to the remote DB on 2026-12-09.
CREATE INDEX IF NOT EXISTS idx_incidents_started ON incidents(started_at);
