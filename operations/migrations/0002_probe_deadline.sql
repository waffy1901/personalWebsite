-- D1 applies each numbered migration in one transaction. Repair historical
-- late successes without changing their durations, timestamps, or foreign keys.
-- Keep the 10000 ms limit aligned with PROBE_TIMEOUT_MS in src/metrics.mjs.
DROP TRIGGER observations_immutable;
UPDATE observations SET outcome = 'timeout', http_status = NULL
  WHERE outcome = 'success' AND duration_ms > 10000;
CREATE TRIGGER observations_immutable BEFORE UPDATE ON observations BEGIN
  SELECT RAISE(ABORT, 'Primary observations are immutable');
END;
CREATE TRIGGER observations_success_deadline BEFORE INSERT ON observations
  WHEN NEW.outcome = 'success' AND NEW.duration_ms > 10000 BEGIN
  SELECT RAISE(ABORT, 'Successful observations must meet the probe deadline');
END;

DROP TRIGGER confirmations_immutable;
UPDATE confirmation_observations SET outcome = 'timeout', http_status = NULL
  WHERE outcome = 'success' AND duration_ms > 10000;
CREATE TRIGGER confirmations_immutable BEFORE UPDATE ON confirmation_observations BEGIN
  SELECT RAISE(ABORT, 'Confirmation observations are immutable');
END;
CREATE TRIGGER confirmations_success_deadline BEFORE INSERT ON confirmation_observations
  WHEN NEW.outcome = 'success' AND NEW.duration_ms > 10000 BEGIN
  SELECT RAISE(ABORT, 'Successful confirmations must meet the probe deadline');
END;
