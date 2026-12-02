CREATE TABLE xunji_cache (
    data_type TEXT NOT NULL,
    data_date TEXT NOT NULL,
    params_key TEXT NOT NULL,
    business_data TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    PRIMARY KEY (data_type, data_date, params_key)
);
