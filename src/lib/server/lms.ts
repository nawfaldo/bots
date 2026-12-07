import { join } from 'node:path';
import { sleep, withHeadlessChrome, withPage, type Page } from './chrome.ts';

// Reads the Timeline (upcoming tasks) from Telkom University's Moodle LMS through headless Chrome, using
// a profile of its own. The LMS signs in through Microsoft; its own session cookie dies when Chrome closes,
// so each check goes through Microsoft again, which works silently once you've signed in with
// `bun run lms:login` and ticked "Stay signed in".

export const LMS = 'https://lms.telkomuniversity.ac.id';
export const PROFILE_DIR = join(process.cwd(), 'data', 'lms-profile');
const NOT_SIGNED_IN = 'not signed in to the LMS — run "bun run lms:login"';

export type Task = { name: string; course: string; status: string; due: number };

/** "in" / "out" once an LMS page has loaded, "away" on another site (e.g. Microsoft sign-in), else "loading". */
const STATE = `(() => {
	if (location.origin !== ${JSON.stringify(LMS)}) return 'away';
	if (document.readyState !== 'complete' || !window.M?.cfg?.sesskey) return 'loading';
	return document.body.classList.contains('notloggedin') || location.pathname.startsWith('/login') ? 'out' : 'in';
})()`;

async function waitFor(page: Page, want: string[], seconds: number): Promise<string> {
	let state = 'loading';
	for (let i = 0; i < seconds * 2; i++) {
		await sleep(500);
		state = await page.evaluate(STATE).catch(() => 'loading'); // throws mid-navigation
		if (want.includes(state)) break;
	}
	return state;
}

/** Ask Moodle for the timeline events (the same call its Timeline block makes). */
const FETCH_EVENTS = (days: number) => `(async () => {
	const now = Math.floor(Date.now() / 1000);
	const r = await fetch(M.cfg.wwwroot + '/lib/ajax/service.php?sesskey=' + M.cfg.sesskey +
		'&info=core_calendar_get_action_events_by_timesort', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify([{ index: 0, methodname: 'core_calendar_get_action_events_by_timesort',
			args: { timesortfrom: now, timesortto: now + ${days} * 86400, limitnum: 50, limittononsuspendedevents: true } }])
	});
	const json = await r.json();
	const res = Array.isArray(json) ? json[0] : json;
	if (res.error) throw new Error(res.exception?.message ?? res.error);
	return res.data.events.map((e) => ({
		name: e.activityname || e.name,
		course: e.course?.fullnamedisplay || e.course?.fullname || '',
		status: e.activitystr || '',
		due: e.timesort * 1000
	}));
})()`;

/** Tasks on the LMS timeline due in the next `days` days, soonest first. */
export function readTimeline(days = 7): Promise<Task[]> {
	return withHeadlessChrome(PROFILE_DIR, (send) =>
		withPage(send, async (page) => {
			await page.navigate(`${LMS}/my/`);
			let state = await waitFor(page, ['in', 'out'], 30);
			if (state === 'out') {
				// Signed out of the LMS: go through Microsoft, which returns straight away if it remembers you.
				await page.navigate(`${LMS}/auth/oidc/?source=loginpage`);
				state = await waitFor(page, ['in'], 45);
			}
			if (state !== 'in') throw new Error(NOT_SIGNED_IN);
			const tasks: Task[] = await page.evaluate(FETCH_EVENTS(days));
			return tasks.sort((a, b) => a.due - b.due);
		})
	);
}
