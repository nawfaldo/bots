import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sleep, withHeadlessChrome, withPage, type Send } from './chrome.ts';

// Reads Gmail through headless Chrome using a profile of its own, signed in once with
// `bun run gmail:login`. Chrome won't automate your everyday profile, and Google sessions can't be
// moved between profiles.

export const PROFILE_DIR = join(process.cwd(), 'data', 'chrome-profile');

/** The Gmail accounts to read: GMAIL_ACCOUNTS in .env (gitignored), comma-separated. Read from the
 * file itself because the dev server does not put .env into process.env. */
export function gmailAccounts(): string[] {
	let value = process.env.GMAIL_ACCOUNTS ?? '';
	try {
		value = readFileSync(join(process.cwd(), '.env'), 'utf8').match(/^GMAIL_ACCOUNTS=(.*)$/m)?.[1] ?? value;
	} catch {}
	return value.split(',').map((a) => a.trim()).filter(Boolean);
}

export type Email = { from: string; subject: string; snippet: string; date: string };
export type Inbox = { account: string; unread: number; emails: Email[]; error?: string };

const entities: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&amp;': '&' };
const decode = (s: string) => s.replace(/&(lt|gt|quot|#39|apos|amp);/g, (m) => entities[m]);
const tag = (xml: string, name: string) =>
	decode(xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1] ?? '').trim();

/** Gmail's Atom feed: the newest unread inbox emails (up to 20) and the unread count. */
function parseFeed(xml: string) {
	const emails = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => {
		const author = e.match(/<author>([\s\S]*?)<\/author>/)?.[1] ?? '';
		return {
			from: `${tag(author, 'name')} <${tag(author, 'email')}>`,
			subject: tag(e, 'title'),
			snippet: tag(e, 'summary'),
			date: tag(e, 'issued') || tag(e, 'modified')
		};
	});
	return { title: tag(xml, 'title'), unread: Number(tag(xml, 'fullcount')) || emails.length, emails };
}

function readInbox(send: Send, account: string): Promise<Inbox> {
	return withPage(send, async ({ evaluate, navigate }) => {
		await navigate(`https://mail.google.com/mail/u/?authuser=${encodeURIComponent(account)}`);

		// Wait for Gmail (signed in) or a Google sign-in page (not signed in).
		let href = '';
		for (let i = 0; i < 60 && !/mail\.google\.com\/mail\/u\/\d+|accounts\.google\.com/.test(href); i++) {
			await sleep(500);
			href = await evaluate('location.href').catch(() => '');
		}
		const n = href.match(/mail\.google\.com\/mail\/u\/(\d+)/)?.[1];
		if (n === undefined) throw new Error('not signed in — run "bun run gmail:login"');

		const res = await evaluate(
			`fetch('/mail/u/${n}/feed/atom', { credentials: 'include' }).then(async (r) => ({ ok: r.ok, status: r.status, text: await r.text() }))`
		);
		if (!res.ok) throw new Error(`Gmail feed returned ${res.status}`);
		const feed = parseFeed(res.text);
		if (!feed.title.toLowerCase().includes(account.toLowerCase())) {
			throw new Error('not signed in — run "bun run gmail:login"');
		}
		return { account, unread: feed.unread, emails: feed.emails };
	});
}

/** Read the unread inbox of each account in a headless Chrome, then close it. */
export function readInboxes(accounts: string[]): Promise<Inbox[]> {
	return withHeadlessChrome(PROFILE_DIR, async (send) => {
		const inboxes: Inbox[] = [];
		for (const account of accounts) {
			inboxes.push(
				await readInbox(send, account).catch((e) => ({ account, unread: 0, emails: [], error: e.message }))
			);
		}
		return inboxes;
	});
}
