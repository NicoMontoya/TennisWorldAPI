-- Roll back the Worker first. This removes saved confidence values.
ALTER TABLE picks DROP COLUMN confidence;
