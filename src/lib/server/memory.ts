import { appendFile, copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const MEMORY_DIR = join(process.cwd(), 'memory');
const MEMORY_FILE = join(MEMORY_DIR, 'MEMORY.md');
/** The file as it was before the last cleanup rewrote it. */
const BACKUP_FILE = join(MEMORY_DIR, 'MEMORY.bak.md');

const REMEMBER_TAG = /<remember>([\s\S]*?)<\/remember>/g;
const FORGET_TAG = /<forget>([\s\S]*?)<\/forget>/g;

/** A fact without its list marker and date, lowercased, for comparing. */
const normalize = (line: string) =>
	line
		.replace(/^\s*-\s*/, '')
		.replace(/\s*_\(\d{4}-\d{2}-\d{2}\)_\s*$/, '')
		.replace(/\s+/g, ' ')
		.trim()
		.toLowerCase();

export async function readMemory(file = MEMORY_FILE): Promise<string> {
	try {
		return (await readFile(file, 'utf8')).trim();
	} catch {
		return '';
	}
}

/** The memory as numbered facts, as shown to the model; `<forget>N</forget>` refers to these numbers. */
export async function numberedMemory(file = MEMORY_FILE): Promise<string> {
	const lines = (await readMemory(file)).split('\n').filter((l) => l.trim());
	return lines.map((l, i) => `${i + 1}. ${l.replace(/^\s*-\s*/, '')}`).join('\n');
}

/**
 * Apply a reply's memory tags: `<forget>` removes facts by number (as in numberedMemory) or by text
 * they contain, then `<remember>` appends new facts (skipping ones already known). Returns what changed.
 * `file` defaults to MEMORY.md; the Roleplay character keeps its own file (roleplay.ts).
 */
export async function applyMemoryTags(
	reply: string,
	file = MEMORY_FILE
): Promise<{ saved: string[]; forgotten: string[] }> {
	const clean = (m: RegExpMatchArray) => m[1].trim().replace(/\s+/g, ' ');
	const remember = [...reply.matchAll(REMEMBER_TAG)].map(clean).filter(Boolean);
	const forget = [...reply.matchAll(FORGET_TAG)].map(clean).filter(Boolean);
	if (remember.length === 0 && forget.length === 0) return { saved: [], forgotten: [] };

	await mkdir(dirname(file), { recursive: true });
	let lines = (await readMemory(file)).split('\n').filter((l) => l.trim());
	const forgotten: string[] = [];
	if (forget.length) {
		const numbers = new Set(forget.filter((f) => /^\d+$/.test(f)).map(Number));
		const targets = forget.filter((f) => !/^\d+$/.test(f)).map(normalize);
		lines = lines.filter((l, i) => {
			const drop = numbers.has(i + 1) || targets.some((t) => normalize(l).includes(t));
			if (drop) forgotten.push(l);
			return !drop;
		});
	}

	const known = new Set(lines.map(normalize));
	const date = new Date().toISOString().slice(0, 10);
	const saved = remember.filter((f) => !known.has(normalize(f)));
	lines.push(...saved.map((f) => `- ${f} _(${date})_`));

	if (forgotten.length) await writeFile(file, lines.join('\n') + '\n', 'utf8');
	else if (saved.length) await appendFile(file,saved.map((f) => `- ${f} _(${date})_\n`).join(''), 'utf8');
	return { saved, forgotten };
}

/** When the memory file last changed (0 if there is none). */
export async function memoryChangedAt(): Promise<number> {
	return (await stat(MEMORY_FILE).catch(() => null))?.mtimeMs ?? 0;
}

/** Replace the memory file with a cleaned-up version, keeping the previous one as MEMORY.bak.md. */
export async function replaceMemory(content: string) {
	await mkdir(MEMORY_DIR, { recursive: true });
	await copyFile(MEMORY_FILE, BACKUP_FILE).catch(() => {});
	await writeFile(MEMORY_FILE, content.trim() + '\n', 'utf8');
}
