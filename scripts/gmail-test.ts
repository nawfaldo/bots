// Read-only test for November Rain: reads both inboxes and shows which unread emails fall in the
// current window. Posts nothing. Run: bun scripts/gmail-test.ts
import { gmailAccounts, readInboxes } from '../src/lib/server/gmail.ts';

const H = 3600_000;
const J = 7 * H; // Jakarta, UTC+7
const now = Date.now();
const local = new Date(now + J);
const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - J;
const from = Math.max(
	...[-1, 0].flatMap((d) => [9, 17].map((h) => midnight + d * 24 * H + h * H)).filter((t) => t <= now)
);
const fmt = (t: number) => new Date(t + J).toISOString().slice(0, 16).replace('T', ' ');

console.log(`window (Jakarta): ${fmt(from)} -> ${fmt(now)}`);
const t0 = performance.now();
for (const i of await readInboxes(gmailAccounts())) {
	console.log(`\n${i.account}: ${i.error ?? `${i.unread} unread total, feed gave ${i.emails.length}`}`);
	for (const e of i.emails) {
		const t = Date.parse(e.date);
		console.log(`  ${t >= from && t < now ? 'IN ' : 'out'}  ${fmt(t)}  ${e.from.slice(0, 32).padEnd(32)}  ${e.subject.slice(0, 50)}`);
	}
}
console.log(`\n(${((performance.now() - t0) / 1000).toFixed(1)}s)`);
