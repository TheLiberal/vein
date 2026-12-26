-- Install separately on each independent voter. Never reset a voter in place.
CREATE TABLE votes (
 tenant uuid PRIMARY KEY, epoch integer NOT NULL, host text NOT NULL,
 session uuid NOT NULL, expires timestamptz NOT NULL, sealed boolean NOT NULL
);
