/** Persistent single-account history; errors always fall back to the upstream. */
export function cacheEligible(date: string, now: Date): boolean {
	const shanghai = new Date(now.getTime() + 8 * 60 * 60 * 1000);
	shanghai.setUTCDate(shanghai.getUTCDate() - 3);
	return date <= shanghai.toISOString().slice(0, 10);
}

export function trainingParamsKey(includeFullData: boolean): string {
	return JSON.stringify({ schema_version: "train_open_api_v2", include_full_data: includeFullData });
}

export function validTraining(value: unknown, date: string, full: boolean): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const res = value as Record<string, unknown>;
	return Array.isArray(res.trains)
		&& (res.schema_version === undefined || res.schema_version === "train_open_api_v2")
		&& (res.schema === undefined || res.schema === "train_open_api_v2")
		&& (res.datestr === undefined || res.datestr === date)
		&& (res.include_full_data === undefined || res.include_full_data === full)
		&& (res.includeFullData === undefined || res.includeFullData === full);
}

export async function readCache(
	db: D1Database | undefined, type: string, date: string, params: string,
	valid: (value: unknown) => boolean,
): Promise<unknown | undefined> {
	if (!db) return undefined;
	try {
		const row = await db.prepare(
			"SELECT business_data FROM xunji_cache WHERE data_type = ? AND data_date = ? AND params_key = ?",
		).bind(type, date, params).first<{ business_data: string }>();
		if (!row) return undefined;
		const value: unknown = JSON.parse(row.business_data);
		return valid(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export async function writeCache(
	db: D1Database | undefined, type: string, date: string, params: string, value: unknown, now: Date,
) {
	await writeCacheBatch(db, [{ type, date, params, value }], now);
}

export async function writeCacheBatch(
	db: D1Database | undefined,
	entries: { type: string; date: string; params: string; value: unknown }[], now: Date,
) {
	if (!db) return;
	try {
		const statements = entries.flatMap(({ type, date, params, value }) => {
			const text = JSON.stringify(value);
			// Include key columns and room for SQLite row overhead in D1's 2,000,000-byte limit.
			if (new TextEncoder().encode(text + type + date + params).byteLength + 128 > 2_000_000) return [];
			return [db.prepare(`INSERT INTO xunji_cache (data_type, data_date, params_key, business_data, fetched_at)
				VALUES (?, ?, ?, ?, ?) ON CONFLICT (data_type, data_date, params_key)
				DO UPDATE SET business_data = excluded.business_data, fetched_at = excluded.fetched_at`)
				.bind(type, date, params, text, now.getTime())];
		});
		if (statements.length) await db.batch(statements);
	} catch {
		// Cache storage must never turn a successful upstream query into an error.
	}
}

/** Redact before persistence as well as before returning data to the client. */
export function redactCredentials(value: unknown, secrets: (string | undefined)[]): unknown {
	if (typeof value === "string") {
		for (const secret of secrets) {
			if (secret?.trim()) value = (value as string).split(secret.trim()).join("[REDACTED]");
		}
		return value;
	}
	if (Array.isArray(value)) return value.map(entry => redactCredentials(entry, secrets));
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
			redactCredentials(key, secrets) as string,
			/^(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret)$/i.test(key)
				? "[REDACTED]" : redactCredentials(entry, secrets),
		]));
	}
	return value;
}
