import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { busyReason } from './busy.ts';
import { db } from './db/index.ts';
import { generate } from './llm.ts';
import { memoryChangedAt, readMemory, replaceMemory } from './memory.ts';

// Once a day, when the memory has changed, you are not chatting and the PC is idle, the model tidies
// memory/MEMORY.md: merges duplicates, keeps the newest of conflicting facts, drops trivia.
// The previous version is kept as memory/MEMORY.bak.md.

const MINUTE = 60_000;
const CHECK_EVERY = 30 * MINUTE;
const MIN_GAP = 20 * 60 * MINUTE;
/** Don't run while a conversation is going on. */
const QUIET_FOR = 15 * MINUTE;
const STATE_FILE = join(process.cwd(), 'data', 'memory-cleanup.json');

const log = (...args: unknown[]) => console.log('[memory]', ...args);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PROMPT = [
	'You maintain a memory file about a user. Rewrite it cleanly:',
	'- Merge duplicates and facts that say the same thing.',
	'- When facts conflict, keep the newest one (each fact ends with its date).',
	'- Drop trivia: one-off requests, small talk, moods, how the user phrased things.',
	'- Keep everything else. Never invent or embellish facts.',
	'Output only the list, one fact per line exactly like "- fact _(YYYY-MM-DD)_", keeping each fact\'s',
	'date (the newest one when merging). Put related facts next to each other.'
].join('\n');

const factLines = (text: string) => text.split('\n').filter((l) => /^\s*-\s+\S/.test(l));

async function lastRun(): Promise<number> {
	try {
		return JSON.parse(await readFile(STATE_FILE, 'utf8')).lastRun ?? 0;
	} catch {
		return 0;
	}
}

async function lastChatAt(): Promise<number> {
	const [row] = await db.all<{ at: number | null }>(sql`select max(created_at) as at from messages`);
	return row?.at ?? 0;
}

/** Rewrite the memory file once. Returns false if the result looked wrong and was not used. */
export async function cleanUpMemory(): Promise<boolean> {
	const before = await readMemory();
	const changedAt = await memoryChangedAt();
	const input = factLines(before);
	if (input.length === 0) return true;

	let output = '';
	const prompt = [
		{ role: 'system' as const, content: PROMPT },
		{ role: 'user' as const, content: before }
	];
	for await (const evt of generate(prompt, true, new AbortController().signal)) {
		if (evt.type === 'text') output += evt.text;
	}
	const facts = factLines(output);

	// Guard against a bad rewrite: it must look like a list and must not lose most of the memory.
	if (facts.length === 0 || (input.length >= 5 && facts.length < input.length * 0.4)) {
		log(`cleanup rejected: ${input.length} facts became ${facts.length}`);
		return false;
	}
	// A fact may have been saved while the model was working; try again next time instead.
	if ((await memoryChangedAt()) !== changedAt) return false;

	await replaceMemory(facts.map((l) => l.trim()).join('\n'));
	log(`cleaned up: ${input.length} facts -> ${facts.length}`);
	return true;
}

async function loop() {
	for (;;) {
		await sleep(CHECK_EVERY);
		try {
			const last = await lastRun();
			const now = Date.now();
			if (now - last < MIN_GAP || (await memoryChangedAt()) <= last) continue;
			if (now - (await lastChatAt()) < QUIET_FOR || (await busyReason())) continue;
			if (await cleanUpMemory()) await writeFile(STATE_FILE, JSON.stringify({ lastRun: Date.now() }));
		} catch (e) {
			log('cleanup failed, will retry later:', e);
		}
	}
}

/** Start the daily cleanup (once per server process). */
export function startMemoryCleanup() {
	const g = globalThis as { memoryCleanup?: boolean };
	if (g.memoryCleanup) return;
	g.memoryCleanup = true;
	void loop();
}
