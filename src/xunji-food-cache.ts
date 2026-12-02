import { cacheEligible, writeCacheBatch } from './xunji-cache.ts';
import { z } from 'zod';

type FoodInput = { start_date: string; end_date: string; include_detail: boolean };
type FoodResult = { res: unknown } | { isError: boolean; content: { type: 'text'; text: string }[] };
type ObjectData = Record<string, unknown>;
const object = (value: unknown): value is ObjectData => value !== null && typeof value === 'object' && !Array.isArray(value);
const dateSchema = z.iso.date();

function validDay(value: unknown, date: string, detail: boolean): boolean {
	return object(value) && value.datestr === date && value.date === date
		&& object(value.totals) && typeof value.item_count === 'number'
		&& (!detail || (object(value.foods) && Array.isArray(value.foods.records)));
}

/** Only the observed v1 envelope can be rebuilt. Unknown range metadata must go through unchanged. */
function dailyResponse(res: unknown, input: FoodInput, window: ObjectData): res is ObjectData & { days: ObjectData[] } {
	if (!object(res) || res.schema !== 'food_open_api_v1' || res.schema_version !== 'food_open_api_v1'
		|| res.start_date !== input.start_date || res.end_date !== input.end_date
		|| !object(res.window) || Object.keys(res.window).length !== 2
		|| res.window.minDate !== window.minDate || res.window.maxDate !== window.maxDate
		|| Object.keys(res).length !== 6 || !Array.isArray(res.days)) return false;
	let previous = '';
	for (const day of res.days) {
		if (!object(day) || typeof day.date !== 'string' || !dateSchema.safeParse(day.date).success || day.date <= previous
			|| day.date < input.start_date || day.date > input.end_date
			|| !validDay(day, day.date, input.include_detail)) return false;
		previous = day.date;
	}
	return true;
}

export async function cachedFood(
	db: D1Database | undefined, input: FoodInput, now: Date,
	query: (input: FoodInput) => Promise<FoodResult>, window: { minDate: string; maxDate: string },
): Promise<FoodResult> {
	if (!db || !cacheEligible(input.start_date, now)) return query(input);
	const dates: string[] = [];
	for (const date = new Date(`${input.start_date}T00:00:00Z`); date.toISOString().slice(0, 10) <= input.end_date; date.setUTCDate(date.getUTCDate() + 1)) {
		dates.push(date.toISOString().slice(0, 10));
	}
	const params = JSON.stringify({ schema_version: 'food_open_api_v1', include_detail: input.include_detail });
	const days = new Map<string, ObjectData | null>();
	try {
		const rows = await db.prepare(`SELECT data_date, business_data FROM xunji_cache
			WHERE data_type = ? AND data_date BETWEEN ? AND ? AND params_key = ?`)
			.bind('food', input.start_date, input.end_date, params).all<{ data_date: string; business_data: string }>();
		for (const row of rows.results) {
			if (!dates.includes(row.data_date) || !cacheEligible(row.data_date, now)) continue;
			try {
				const value: unknown = JSON.parse(row.business_data);
				if (value === null || validDay(value, row.data_date, input.include_detail)) days.set(row.data_date, value as ObjectData | null);
			} catch { /* Corrupt rows are misses, never successful empty records. */ }
		}
	} catch { /* D1 failures fall back to the original range query. */ }

	const writes: { type: string; date: string; params: string; value: unknown }[] = [];
	for (let index = 0; index < dates.length;) {
		if (days.has(dates[index])) { index++; continue; }
		const start = index++;
		while (index < dates.length && !days.has(dates[index])) index++;
		const request = { ...input, start_date: dates[start], end_date: dates[index - 1] };
		const result = await query(request);
		if (!('res' in result)) return result;
		if (!dailyResponse(result.res, request, window)) {
			// Preserve unrecognized envelopes rather than discarding range fields or guessing totals.
			return request.start_date === input.start_date && request.end_date === input.end_date ? result : query(input);
		}
		const returned = new Map(result.res.days.map(day => [day.date as string, day]));
		for (let offset = start; offset < index; offset++) {
			const date = dates[offset];
			const value = returned.get(date) ?? null;
			days.set(date, value);
			if (cacheEligible(date, now)) writes.push({ type: 'food', date, params, value });
		}
	}
	await writeCacheBatch(db, writes, now);
	return { res: {
		schema: 'food_open_api_v1', schema_version: 'food_open_api_v1',
		start_date: input.start_date, end_date: input.end_date, window,
		days: dates.flatMap(date => { const day = days.get(date); return day ? [day] : []; }),
	} };
}
