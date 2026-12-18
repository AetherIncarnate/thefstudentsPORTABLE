-- Illustrative first-party feature-store schema (PostgreSQL).
-- Keep raw identity/PII outside the model feature tables; enforce retention and consent.
CREATE TABLE users (
    user_id BIGINT PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL,
    locale TEXT NOT NULL DEFAULT 'und',
    device_preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
    consent_personalization BOOLEAN NOT NULL DEFAULT TRUE,
    feature_version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE videos (
    video_id BIGINT PRIMARY KEY,
    creator_id BIGINT NOT NULL,
    category_id INTEGER NOT NULL,
    title_tokens INTEGER[] NOT NULL DEFAULT '{}',
    duration_seconds REAL NOT NULL CHECK (duration_seconds >= 0),
    uploaded_at TIMESTAMPTZ NOT NULL,
    availability TEXT NOT NULL DEFAULT 'public',
    quality_score REAL NOT NULL DEFAULT 0.5 CHECK (quality_score BETWEEN 0 AND 1),
    embedding_version INTEGER,
    embedding BYTEA,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX videos_creator_upload_idx ON videos (creator_id, uploaded_at DESC);
CREATE INDEX videos_category_upload_idx ON videos (category_id, uploaded_at DESC);

CREATE TABLE interaction_events (
    event_id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(user_id),
    video_id BIGINT NOT NULL REFERENCES videos(video_id),
    session_id UUID NOT NULL,
    occurred_at TIMESTAMPTZ NOT NULL,
    surface TEXT NOT NULL CHECK (surface IN ('home', 'up_next', 'shorts', 'search', 'subscription')),
    event_type TEXT NOT NULL,
    impression_position INTEGER,
    clicked BOOLEAN,
    watch_seconds REAL NOT NULL DEFAULT 0 CHECK (watch_seconds >= 0),
    completion_ratio REAL CHECK (completion_ratio BETWEEN 0 AND 1),
    liked BOOLEAN,
    shared BOOLEAN,
    survey_score SMALLINT CHECK (survey_score BETWEEN 1 AND 5),
    explicit_feedback TEXT CHECK (explicit_feedback IN ('not_interested', 'dont_recommend_channel', 'report', 'none')),
    device_type TEXT NOT NULL DEFAULT 'unknown',
    session_depth INTEGER NOT NULL DEFAULT 0,
    request_hour SMALLINT CHECK (request_hour BETWEEN 0 AND 23),
    label_window_end TIMESTAMPTZ
);
CREATE INDEX interaction_user_time_idx ON interaction_events (user_id, occurred_at DESC);
CREATE INDEX interaction_video_time_idx ON interaction_events (video_id, occurred_at DESC);
CREATE INDEX interaction_session_time_idx ON interaction_events (session_id, occurred_at);

-- Token IDs are preferable to raw query text in model-facing stores.
CREATE TABLE user_search_events (
    search_event_id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(user_id),
    session_id UUID NOT NULL,
    occurred_at TIMESTAMPTZ NOT NULL,
    query_token_ids INTEGER[] NOT NULL DEFAULT '{}',
    clicked_video_id BIGINT REFERENCES videos(video_id),
    device_type TEXT NOT NULL DEFAULT 'unknown',
    surface TEXT NOT NULL DEFAULT 'search'
);
CREATE INDEX user_search_time_idx ON user_search_events (user_id, occurred_at DESC);

-- Materialized/streaming aggregates. Raw events remain the source of truth.
CREATE TABLE user_video_features (
    user_id BIGINT NOT NULL REFERENCES users(user_id),
    video_id BIGINT NOT NULL REFERENCES videos(video_id),
    last_impression_at TIMESTAMPTZ,
    last_watch_at TIMESTAMPTZ,
    impression_count INTEGER NOT NULL DEFAULT 0,
    click_count INTEGER NOT NULL DEFAULT 0,
    watch_seconds_7d REAL NOT NULL DEFAULT 0,
    watch_seconds_90d REAL NOT NULL DEFAULT 0,
    completion_ewma REAL,
    like_count INTEGER NOT NULL DEFAULT 0,
    share_count INTEGER NOT NULL DEFAULT 0,
    negative_feedback_count INTEGER NOT NULL DEFAULT 0,
    feature_version INTEGER NOT NULL,
    PRIMARY KEY (user_id, video_id)
);

CREATE TABLE co_watch_edges (
    source_video_id BIGINT NOT NULL REFERENCES videos(video_id),
    target_video_id BIGINT NOT NULL REFERENCES videos(video_id),
    weighted_transitions REAL NOT NULL CHECK (weighted_transitions >= 0),
    updated_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (source_video_id, target_video_id)
);
CREATE INDEX co_watch_source_weight_idx ON co_watch_edges (source_video_id, weighted_transitions DESC);

-- Consent-aware deletion jobs must cascade user aggregates and remove user ids from
-- training snapshots according to the product's retention / legal requirements.
