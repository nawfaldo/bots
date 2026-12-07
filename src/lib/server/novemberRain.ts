import { addMessage } from './conversations.ts';
import { db } from './db/index.ts';
import { conversations } from './db/schema.ts';
import { gmailAccounts, readInboxes, type Inbox } from './gmail.ts';
import { generate, waitForLlm } from './llm.ts';
import { readMemory } from './memory.ts';
import { clock, JAKARTA, runTwiceDaily, slotsAround } from './schedule.ts';

// November Rain: a bot conversation that checks Gmail at 9:00 and 17:00 Jakarta time and posts the
// important emails. If you are gaming or the PC is busy, it holds and checks again every 30 minutes.

export const BOT_ID = 'november-rain';

const log = (...args: unknown[]) => console.log('[November Rain]', ...args);

/** Keep only unread emails that arrived in [from, to): since the previous check, up to this one. */
function inWindow(inbox: Inbox, from: number, to: number): Inbox & { partial: boolean } {
	// Gmail's feed lists only the newest 20 unread; if even the oldest of those is inside the window,
	// earlier ones in the window were cut off.
	const oldest = Math.min(...inbox.emails.map((e) => Date.parse(e.date) || Infinity));
	return {
		...inbox,
		partial: inbox.emails.length >= 20 && oldest >= from,
		emails: inbox.emails.filter((e) => {
			const t = Date.parse(e.date);
			return Number.isNaN(t) || (t >= from && t < to);
		})
	};
}

function emailList(inbox: Inbox & { partial?: boolean }) {
	if (inbox.error) return `${inbox.account}: could not read (${inbox.error})`;
	if (inbox.emails.length === 0) return `${inbox.account}: no new unread emails`;
	return [
		`${inbox.account} (${inbox.emails.length} new unread${inbox.partial ? '; Gmail only showed the newest 20, so older ones in this window are missing — say so' : ''}):`,
		...inbox.emails.map((e) => `- From: ${e.from} | Date: ${e.date} | Subject: ${e.subject} | Preview: ${e.snippet}`)
	].join('\n');
}

const TRIAGE = [
	'You triage email for your user. From the unread emails below, pick the ones that matter: messages',
	'from real people, money and bills, security alerts, deadlines, work or school, appointments, and',
	'anything that needs action. Skip newsletters, promotions, social media notifications and automated',
	'noise unless they are urgent.',
	'',
	'Write plain text without Markdown symbols (no **, #, or backticks). For each account, write the',
	'account address on its own line, then one line per important email:',
	'• Sender — Subject: what it is about and what to do, if anything',
	'If an account has nothing important, write "Nothing important." under it.',
	'If an account could not be read, say so in one line. Keep it short.'
].join('\n');

/** Read the inboxes and post the important emails to the November Rain conversation. */
export async function runBriefing(slot = Date.now()) {
	// 9:00 covers 17:00 yesterday → 9:00; 17:00 covers 9:00 → 17:00. A late run still ends at its slot,
	// so whatever arrives meanwhile goes to the next check.
	const from = slotsAround(slot - 1).previous;
	const hour = new Date(slot + JAKARTA).getUTCHours();
	const ACCOUNTS = gmailAccounts();
	log(`reading ${ACCOUNTS.length} inboxes, unread from ${clock(from)} to ${clock(slot)}`);
	const inboxes = (await readInboxes(ACCOUNTS)).map((i) => inWindow(i, from, slot));

	let body: string;
	if (inboxes.every((i) => i.error)) {
		body = inboxes.map((i) => `${i.account}: could not read (${i.error})`).join('\n');
	} else if (inboxes.every((i) => i.error || i.emails.length === 0)) {
		body = inboxes.map(emailList).join('\n');
	} else {
		body = '';
		// What you've told the assistant (e.g. "Stockbit statements matter") shapes what counts as important.
		const memory = await readMemory();
		const prompt = [
			{
				role: 'system' as const,
				content:
					TRIAGE +
					(memory
						? `\n\nWhat you know about the user. Use it to judge what matters to them, and follow any email preferences in it:\n${memory}`
						: '')
			},
			{ role: 'user' as const, content: inboxes.map(emailList).join('\n\n') }
		];
		for await (const evt of generate(prompt, true, new AbortController().signal)) {
			if (evt.type === 'text') body += evt.text;
		}
		body = body.trim();
	}

	const greeting = hour < 12 ? 'Good morning' : 'Good evening';
	await addMessage(
		BOT_ID,
		'assistant',
		`${greeting}! Important unread emails from ${clock(from)} to ${clock(slot)}:\n\n${body}`
	);
	log('briefing posted');
}

/** Create the conversation and start the schedule (once per server process). */
export async function startNovemberRain() {
	const g = globalThis as { novemberRain?: boolean };
	if (g.novemberRain) return;
	g.novemberRain = true;
	await db.insert(conversations).values({ id: BOT_ID, title: 'November Rain' }).onConflictDoNothing();
	log('scheduled for 9:00 and 17:00 Jakarta time');
	// start_web.bat starts llama-server alongside this server: wait for the model to load, so a missed
	// 9:00/17:00 check runs as soon as it is ready instead of failing and retrying 30 minutes later.
	void waitForLlm().then(() => runTwiceDaily(BOT_ID, log, runBriefing));
}
