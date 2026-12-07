/** Hide memory tags (<remember>, <forget>) from a reply, including a half-streamed one at the end. */
export const stripMemoryTags = (text: string) =>
	text
		.replace(/<(remember|forget)>[\s\S]*?(<\/\1>|$)/g, '')
		.replace(/<(r(e(m(e(m(b(e(r)?)?)?)?)?)?)?|f(o(r(g(e(t)?)?)?)?)?)?$/, '')
		.trim();

export type TextPart = { text: string; kind: 'plain' | 'action' | 'quote' };

/** Split message text into plain text, *action* (without *), and "quote" (without "; a Japanese 「quote」 keeps its brackets). */
export function formatParts(text: string): TextPart[] {
	const clean = stripMemoryTags(text);
	const parts: TextPart[] = [];
	const re = /\*([^*\n]+)\*|"([^"\n]+)"|(「[^」\n]+」)/g;
	let last = 0;
	for (const m of clean.matchAll(re)) {
		const idx = m.index ?? 0;
		if (idx > last) parts.push({ text: clean.slice(last, idx), kind: 'plain' });
		if (m[1] !== undefined) parts.push({ text: m[1], kind: 'action' });
		else parts.push({ text: m[2] ?? m[3], kind: 'quote' });
		last = idx + m[0].length;
	}
	if (last < clean.length) parts.push({ text: clean.slice(last), kind: 'plain' });
	return parts;
}

/** What a roleplay character says aloud: the "quoted" parts of a message, in order (actions and narration skipped). */
export const spokenLines = (text: string) =>
	formatParts(text)
		.filter((p) => p.kind === 'quote')
		.map((p) => p.text.trim())
		.filter(Boolean);

/** All of a message's spoken lines as one string ('' if it has none). */
export const speechOf = (text: string) => spokenLines(text).join(' ');
