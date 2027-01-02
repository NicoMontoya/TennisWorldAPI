-- Optional member confidence in the side they picked. NULL means no confidence.
-- 0006 (predictions) and 0007 (corrections) are reserved.
ALTER TABLE picks ADD COLUMN confidence INTEGER DEFAULT NULL
    CHECK (confidence IS NULL OR (typeof(confidence) = 'integer' AND confidence BETWEEN 50 AND 99));
