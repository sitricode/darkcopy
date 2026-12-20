-- Isolated from files so incomplete uploads cannot appear in feeds or downloads.
CREATE TABLE pending_uploads (
    slug varchar(12) PRIMARY KEY,
    storage_key varchar(512) NOT NULL UNIQUE,
    storage_provider varchar(50),
    filename varchar(255) NOT NULL,
    mime_type varchar(100) NOT NULL,
    size_bytes bigint NOT NULL CHECK (size_bytes > 0),
    visibility varchar(20) NOT NULL CHECK (visibility IN ('public','unlisted','password_protected')),
    password_hash varchar(72),
    CHECK ((visibility = 'password_protected') = (password_hash IS NOT NULL)),
    ttl_us bigint NOT NULL,
    attempts integer NOT NULL DEFAULT 0,
    next_check timestamptz NOT NULL DEFAULT now() + interval '2 seconds',
    deadline timestamptz NOT NULL DEFAULT now() + interval '24 hours'
);
CREATE INDEX pending_due ON pending_uploads(next_check);
CREATE INDEX pending_timeout ON pending_uploads(deadline);
