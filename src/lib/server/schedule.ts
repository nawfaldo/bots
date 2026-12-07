import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { busyReason } from './busy.ts';

// The bots' shared schedule: run at 9:00 and 17:00 Jakarta time. If you are gaming or the PC is busy,
// hold and check again every 30 minutes. A slot not done within 6 hours is skipped for the next one.

const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
/** Jakarta is UTC+7 all year (no daylight saving). */
export const JAKARTA = 7 * HOUR;
const SLOT_HOURS = [9, 17];
const RETRY = 30 * MINUTE;
const GIVE_UP = 6 * HOUR;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The latest 9:00/17:00 Jakarta time at or before `now`, and the next one after it. */
export function slotsAround(now: number) {
	const local = new Date(now + JAKARTA);
	const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - JAKARTA;
	const times = [-1, 0, 1].flatMap((d) => SLOT_HOURS.map((h) => midnight + d * 24 * HOUR + h * HOUR));
	return { previous: Math.max(...times.filter((t) => t <= now)), next: Math.min(...times.filter((t) => t > now)) };
}

/** "9:05" in Jakarta time. */
export const clock = (t: number) => {
	const d = new Date(t + JAKARTA);
	return `${d.getUTCHours()}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
};

/** Run `job(slot)` at every 9:00/17:00 slot, holding while the PC is busy. State lives in data/<id>.json. */
export async function runTwiceDaily(id: string, log: (...args: unknown[]) => void, job: (slot: number) => Promise<void>) {
	const stateFile = join(process.cwd(), 'data', `${id}.json`);
	const lastDone = async (): Promise<number> => {
		try {
			return JSON.parse(await readFile(stateFile, 'utf8')).lastSlot ?? 0;
		} catch {
			return 0;
		}
	};
	for (;;) {
		try {
			const now = Date.now();
			const { previous, next } = slotsAround(now);
			if ((await lastDone()) >= previous || now - previous > GIVE_UP) {
				// Wake at the next slot, but at least every 30 minutes (sleep/hibernate can stall timers).
				await sleep(Math.min(RETRY, next - now + 1000));
				continue;
			}
			const busy = await busyReason();
			if (busy) {
				log(`holding: ${busy}; checking again in 30 minutes`);
				await sleep(RETRY);
				continue;
			}
			await job(previous);
			await writeFile(stateFile, JSON.stringify({ lastSlot: previous }));
		} catch (e) {
			log('failed, retrying in 30 minutes:', e);
			await sleep(RETRY);
		}
	}
}
