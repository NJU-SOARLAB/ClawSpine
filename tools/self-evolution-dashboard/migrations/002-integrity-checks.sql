CREATE TABLE IF NOT EXISTS integrity_checks(epoch_id TEXT PRIMARY KEY, token TEXT NOT NULL, owner_pid INTEGER NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS integrity_excluded_observations(id TEXT PRIMARY KEY, reason TEXT NOT NULL);
