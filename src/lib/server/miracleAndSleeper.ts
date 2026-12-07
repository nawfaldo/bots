import { addMessage } from './conversations.ts';
import { db } from './db/index.ts';
import { conversations } from './db/schema.ts';
import { readTimeline, type Task } from './lms.ts';
import { HOUR, JAKARTA, runTwiceDaily } from './schedule.ts';

// Miracle and Sleeper: a bot conversation that checks the campus LMS timeline at 9:00 and 17:00
// Jakarta time and reminds you of tasks due in the next 7 days. Posts nothing when there are none.
// Holds while you're gaming or the PC is busy, like November Rain.

export const BOT_ID = 'miracle-and-sleeper';

const log = (...args: unknown[]) => console.log('[Miracle and Sleeper]', ...args);

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Saturday 7 Nov, 23:59 (in 3 days)" in Jakarta time. */
function due(t: number, now: number) {
	const d = new Date(t + JAKARTA);
	const time = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
	const dayNumber = (x: number) => Math.floor((x + JAKARTA) / (24 * HOUR));
	const days = dayNumber(t) - dayNumber(now);
	const when = days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`;
	return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${time} (${when})`;
}

function taskLine(task: Task, now: number) {
	const details = [task.course, task.status].filter(Boolean).join(' — ');
	return `• ${task.name}\n  ${details ? `${details}\n  ` : ''}Due ${due(task.due, now)}`;
}

/** Check the LMS timeline and post a reminder if anything is due. */
export async function runCheck(slot = Date.now()) {
	log('reading the LMS timeline');
	let tasks: Task[];
	try {
		tasks = await readTimeline(7);
	} catch (e) {
		// Signed out: say so (retrying won't help). Other errors are retried in 30 minutes.
		if (!(e instanceof Error) || !e.message.includes('lms:login')) throw e;
		await addMessage(BOT_ID, 'assistant', `I couldn't check your campus tasks: ${e.message}.`);
		log(e.message);
		return;
	}
	if (tasks.length === 0) {
		log('nothing due in the next 7 days');
		return;
	}
	const now = Date.now();
	const greeting = new Date(slot + JAKARTA).getUTCHours() < 12 ? 'Good morning' : 'Good evening';
	const count = tasks.length === 1 ? '1 campus task' : `${tasks.length} campus tasks`;
	await addMessage(
		BOT_ID,
		'assistant',
		`${greeting}! ${count} due in the next 7 days:\n\n${tasks.map((t) => taskLine(t, now)).join('\n\n')}`
	);
	log(`reminder posted (${tasks.length} tasks)`);
}

/** Create the conversation and start the schedule (once per server process). */
export async function startMiracleAndSleeper() {
	const g = globalThis as { miracleAndSleeper?: boolean };
	if (g.miracleAndSleeper) return;
	g.miracleAndSleeper = true;
	await db.insert(conversations).values({ id: BOT_ID, title: 'Miracle and Sleeper' }).onConflictDoNothing();
	log('scheduled for 9:00 and 17:00 Jakarta time');
	// If the LMS can't be read (e.g. signed out), the run fails and is retried in 30 minutes.
	void runTwiceDaily(BOT_ID, log, runCheck);
}
