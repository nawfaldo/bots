// Runs a Miracle and Sleeper check right now (ignores the schedule and the busy check).
// Run: bun run lms:check — posts a reminder only if tasks are due. Add --dry to just print them.
import { readTimeline } from '../src/lib/server/lms.ts';
import { runCheck } from '../src/lib/server/miracleAndSleeper.ts';

if (process.argv.includes('--dry')) {
	const tasks = await readTimeline(7);
	console.log(tasks.length ? tasks : 'nothing due in the next 7 days');
} else {
	await runCheck();
}
process.exit(0);
