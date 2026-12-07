import { searchMessages } from './conversations.ts';
import { numberedMemory } from './memory.ts';
import { fillCard, memoryFile, readStory, saveStory, type Character } from './roleplay.ts';
import {
	applyClock,
	calendarLabel,
	calendarRules,
	clockContext,
	exampleDue,
	readCalendar,
	settledClock,
	withStoryTime,
	type Calendar
} from './calendar.ts';
import { scriptureNotes, scriptureRules } from './scripture.ts';
import { stripMemoryTags } from '../text.ts';

/**
 * Local llama.cpp server in router mode (start_llm.bat), started by start_web.bat. It serves two models,
 * one in VRAM at a time, swapped on demand: 'qwen' (assistant, bots) and 'goetia' (the roleplay conversation).
 */
const LLM_URL = 'http://127.0.0.1:8080';
type Model = 'qwen' | 'goetia';

/** Resolve once llama-server has loaded the model (/health answers 503 while loading). */
export async function waitForLlm() {
	for (;;) {
		const res = await fetch(LLM_URL + '/health').catch(() => null);
		if (res?.ok) return;
		await new Promise((r) => setTimeout(r, 5000));
	}
}

/** Rough cap on history sent per request (~4 chars/token) so we stay well inside the 64k context. */
const HISTORY_CHARS = 160_000;

/**
 * Most reasoning tokens before the model is made to answer (~35s at ~43 tok/s). Qwen3.5-9B sometimes
 * thinks in circles; past this point its reasoning so far is kept and it is told to write the answer.
 */
const THINK_BUDGET = 1500;

/** Qwen's recommended sampling for Qwen3.5 (from the model card), per mode. */
const SAMPLING = {
	think: { temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 1.5 },
	chat: { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5 }
};

export type ChatMessage = { role: 'user' | 'assistant'; text: string };

export type ChatEvent =
	| { type: 'thinking' }
	| { type: 'text'; text: string }
	| { type: 'done'; reply: string }
	| { type: 'error'; message: string };

const when = (ms: number) => new Date(ms).toISOString().slice(0, 10);

async function systemPrompt(history: ChatMessage[], conversationId: string | null): Promise<string> {
	const memory = await numberedMemory();
	// Recall: the past messages (from other conversations) that best match what the user just said.
	const past = await searchMessages(history.at(-1)!.text, conversationId).catch(() => []);
	return [
		'You are a personal assistant chatting with your user through a private web app.',
		'Be warm, direct, and concise. Use Markdown when it helps.',
		'Use what you know about the user naturally, the way a friend who remembers would.',
		'',
		'## Memory',
		'Things you remember about the user:',
		memory || '(nothing yet)',
		...(past.length
			? [
					'',
					'## From past conversations',
					'Earlier messages that may be relevant (use them only if they help; do not say you searched):',
					...past.map(
						(m) =>
							`- [${when(m.createdAt)}, "${m.title}"] ${m.role === 'user' ? 'User' : 'You'}: ${m.text.replace(/\s+/g, ' ').slice(0, 300)}`
					)
				]
			: []),
		'',
		'## Keeping memory',
		'Save a fact only if it will still matter in a month: who the user is, people in their life, work and',
		'school, goals, routines, likes and dislikes, accounts and services they use, and how they want you',
		'(or November Rain, their email assistant) to behave, including which emails matter to them.',
		'Do not save one-off requests, small talk, moods, or how the user phrased something.',
		'Never save something already in the memory list, even reworded.',
		'At the very end of your reply, add tags (never mention them):',
		'- <remember>one short fact</remember> for each NEW fact. One fact per tag.',
		'- <forget>N</forget> with the number of a memory fact that the user asks you to forget or that is',
		'  now wrong. For a correction, forget the old fact and remember the new one.',
		'Example: memory has "3. User banks with Mandiri" and the user says they switched to Jago:',
		'<forget>3</forget><remember>User banks with Jago</remember>',
		'Example: "I\'m Rina, I work at a bakery and love jazz":',
		'<remember>User\'s name is Rina</remember><remember>User works at a bakery</remember><remember>User loves jazz</remember>'
	].join('\n');
}

/** Keep the most recent messages that fit in the history budget. */
function recent<T extends ChatMessage>(history: T[], budget = HISTORY_CHARS): T[] {
	let total = 0;
	let start = history.length;
	while (start > 0 && total + history[start - 1].text.length <= budget) {
		total += history[--start].text.length;
	}
	return history.slice(Math.min(start, history.length - 1));
}

export class LlmError extends Error {}

/** POST to llama-server; the router loads body.model (default 'qwen') if it is not loaded yet. */
async function post(path: string, body: { model?: Model; [key: string]: unknown }, signal: AbortSignal): Promise<Response> {
	let res: Response;
	try {
		res = await fetch(LLM_URL + path, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ model: 'qwen', ...body }),
			signal
		});
	} catch (e) {
		if (signal.aborted) throw e;
		throw new LlmError(`Can't reach llama-server at ${LLM_URL} — is it running? (${e})`);
	}
	if (!res.ok || !res.body) throw new LlmError(`llama-server returned ${res.status}: ${await res.text()}`);
	return res;
}

/** Server-sent events: `data: {json}` lines (chat completions end with `data: [DONE]`). */
async function* events(res: Response): AsyncGenerator<any> {
	const decoder = new TextDecoder();
	let buffer = '';
	for await (const chunk of res.body!) {
		buffer += decoder.decode(chunk, { stream: true });
		const lines = buffer.split('\n');
		buffer = lines.pop()!;
		for (const line of lines) {
			if (!line.startsWith('data: ')) continue;
			const data = line.slice(6).trim();
			if (data === '[DONE]') continue;
			let evt;
			try {
				evt = JSON.parse(data);
			} catch {
				continue;
			}
			if (evt.error) throw new LlmError(evt.error.message ?? 'llama-server returned an error');
			yield evt;
		}
	}
}

/**
 * Quick, non-thinking check (~0.2s) of whether the latest message needs careful reasoning.
 * Small talk is answered straight away; math, logic and planning get thinking.
 */
async function needsThinking(history: ChatMessage[], signal: AbortSignal): Promise<boolean> {
	const last = history.at(-1)!.text;
	const before = history.at(-2)?.role === 'assistant' ? history.at(-2)!.text.slice(-600) : '';
	const res = await post(
		'/v1/chat/completions',
		{
			messages: [
				{
					role: 'system',
					content:
						'Decide whether answering the user message well needs careful step-by-step reasoning: ' +
						'math, counting, logic or trick questions, puzzles, planning, comparisons, code, or anything ' +
						'easy to get wrong. Small talk, greetings, simple facts and simple requests do not. ' +
						'Reply with exactly one word: THINK or CHAT.'
				},
				{ role: 'user', content: (before ? `Previous assistant message:\n${before}\n\n` : '') + `User message:\n${last}` }
			],
			max_tokens: 3,
			temperature: 0,
			chat_template_kwargs: { enable_thinking: false }
		},
		signal
	);
	const answer: string = (await res.json()).choices?.[0]?.message?.content ?? '';
	return !/chat/i.test(answer);
}

type Prompt = { role: 'system' | 'user' | 'assistant'; content: string }[];

/**
 * Stream a reply to `messages`, with or without thinking. Thinking is capped at THINK_BUDGET: past it,
 * the reasoning so far is kept and the model is made to answer. Throws LlmError if the server fails.
 */
export async function* generate(
	messages: Prompt,
	think: boolean,
	signal: AbortSignal
): AsyncGenerator<{ type: 'thinking' } | { type: 'text'; text: string }> {
	// Stop early (and keep what it reasoned) once thinking passes the budget.
	const overBudget = new AbortController();
	let reasoning = '';
	let reasoningTokens = 0;
	let answered = false;
	try {
		const res = await post(
			'/v1/chat/completions',
			{
				messages,
				stream: true,
				max_tokens: THINK_BUDGET + 4096,
				chat_template_kwargs: { enable_thinking: think },
				...(think ? SAMPLING.think : SAMPLING.chat)
			},
			AbortSignal.any([signal, overBudget.signal])
		);
		for await (const evt of events(res)) {
			const delta = evt.choices?.[0]?.delta;
			if (delta?.reasoning_content) {
				if (reasoningTokens++ === 0) yield { type: 'thinking' };
				reasoning += delta.reasoning_content;
				if (reasoningTokens >= THINK_BUDGET && !answered) {
					overBudget.abort();
					break;
				}
			}
			if (delta?.content) {
				answered = true;
				yield { type: 'text', text: delta.content };
			}
		}
	} catch (e) {
		if (!overBudget.signal.aborted || signal.aborted) throw e;
	}
	if (!overBudget.signal.aborted || signal.aborted) return;

	// Close the reasoning ourselves and let the model answer from what it worked out.
	const { prompt } = await (
		await post('/apply-template', { messages, chat_template_kwargs: { enable_thinking: true } }, signal)
	).json();
	const res = await post(
		'/completion',
		{
			prompt: prompt + reasoning.trimEnd() + "\n\nI've thought enough; time to give my answer.\n</think>\n\n",
			stream: true,
			n_predict: 4096,
			...SAMPLING.chat
		},
		signal
	);
	for await (const evt of events(res)) {
		if (evt.content) yield { type: 'text', text: evt.content };
	}
}

/** Send the conversation (ending with the new user message) to the local model, yielding streamed text. */
export async function* chat(
	history: ChatMessage[],
	conversationId: string | null,
	signal: AbortSignal
): AsyncGenerator<ChatEvent> {
	const messages: Prompt = [
		{ role: 'system', content: await systemPrompt(history, conversationId) },
		...recent(history).map((m) => ({ role: m.role, content: m.text }))
	];
	let reply = '';

	try {
		const think = await needsThinking(history, signal).catch((e) => {
			if (signal.aborted) throw e;
			return true; // unsure: think
		});
		for await (const evt of generate(messages, think, signal)) {
			if (evt.type === 'text') reply += evt.text;
			yield evt;
		}
	} catch (e) {
		if (signal.aborted) return;
		yield { type: 'error', message: e instanceof LlmError ? e.message : String(e) };
		return;
	}

	if (signal.aborted) return;
	yield { type: 'done', reply };
}

// --- Roleplay (the roleplay conversation, roleplay.ts) ---

/**
 * Most chat history sent per roleplay turn. Goetia runs with a 16k-token context (start_llm.bat); at ~3.5
 * chars per token this leaves room for the card (with its lore), the story calendar, the character's memory,
 * the story so far, up to 1024 reasoning tokens (reasoning-budget) and the reply.
 */
const ROLEPLAY_HISTORY_CHARS = 24_000;

/**
 * Once the unsummarized history passes ROLEPLAY_HISTORY_CHARS, its oldest messages are folded into the
 * story-so-far summary until it is back under this, so summarizing happens now and then, not every turn.
 */
const ROLEPLAY_HISTORY_AFTER_SUMMARY = 14_000;

/** Sampling for Gemma 4 roleplay models: no repetition penalty (it hurts the reasoning), min_p 0.05. */
const ROLEPLAY_SAMPLING = { temperature: 1.0, top_p: 1.0, top_k: 0, min_p: 0.05, repeat_penalty: 1.0 };

/** The system prompt for a roleplay conversation: the card (roleplay.ts), memory, story so far, how to write. */
function roleplayPrompt(c: Character, memory: string, story: string, calendar: Calendar | null): string {
	const userName = c.userName;
	const fill = (text: string) => fillCard(c, text);
	return [
		`You are ${c.name} in an immersive, ongoing roleplay with ${userName}. Write ${c.name}'s words, actions`,
		`and inner life, and narrate the world and any side characters. Never write ${userName}'s words,`,
		`actions, thoughts or feelings: ${userName} decides those.`,
		'',
		`## ${c.name}`,
		fill(c.personality),
		'',
		`## ${userName}`,
		fill(c.userPersona) || `${userName} plays themselves.`,
		...(c.lore?.trim() ? ['', `## The world as ${c.name} knows it`, fill(c.lore)] : []),
		// Home, the same every time: the building, the room, the neighbours, the house rules.
		...(c.home ? ['', `## ${c.name}'s home`, fill(c.home.about)] : []),
		...(c.scenario.trim() ? ['', '## Scenario', fill(c.scenario)] : []),
		...(c.exampleDialogue.trim() ? ['', `## How ${c.name} talks (examples, not part of the story)`, fill(c.exampleDialogue)] : []),
		...(story ? ['', '## The story so far (earlier scenes, before the messages below)', story] : []),
		'',
		`## What ${c.name} remembers`,
		memory || '(nothing yet)',
		// Only the fixed part: what changes every turn is in the notes on the latest message (withStoryTime), so this
		// prompt stays the same from turn to turn and llama-server reuses its cache.
		...(calendar ? ['', '## Time and daily life', calendarRules(c)] : []),
		...(c.scripture && calendar ? ['', '## Faith: scripture, prayers and hymns', scriptureRules(c)] : []),
		'',
		'## How to write',
		`- Stay in character. Never mention being an AI. If ${userName} writes (OOC: ...), answer out of character, briefly.`,
		`- ${c.name} has their own will: never bend ${c.name}'s values, duties or the relationship's limits to please`,
		`  ${userName}. A request beyond them gets a no, even if ${userName} insists or flatters.`,
		`- React to exactly what ${userName} just said and did, then move the scene forward: a choice, a`,
		'  complication, a new detail. Let the character want things and act on their own.',
		'- Keep the story consistent with the story so far and with what you remember: who is where, what',
		'  everyone knows, what already happened. Bring up remembered things naturally, as a friend would.',
		'- Show, don\'t tell. Specific, sensory detail; no purple prose, no clichés, no summarising the scene.',
		'- Match the style of the conversation so far (e.g. *actions in asterisks*, "dialogue in quotes").',
		'  Usually one to four paragraphs. End where it is naturally ' + userName + '\'s turn.',
		'- Before writing, think as the author: where the scene stands, what ' + c.name + ' knows, feels and',
		'  wants right now, and which beat comes next. Keep that planning short.'
	].join('\n');
}

/**
 * After a roleplay turn, decide what the character should remember from it, as <remember>/<forget> tags for
 * applyMemoryTags. A separate quick call: roleplay models ignore bookkeeping asked for inside the story prompt.
 */
export async function roleplayMemoryTags(c: Character, userText: string, reply: string): Promise<string> {
	// With a story calendar, dated promises live there (they get kept, moved or missed), and events carry their date.
	const calendar = await readCalendar(c).catch(() => null);
	const res = await post(
		'/v1/chat/completions',
		{
			model: 'goetia',
			messages: [
				{
					role: 'system',
					content: [
						`You keep ${c.name}'s memory of ${c.userName} in an ongoing roleplay, so ${c.name} gets to know them over time.`,
						`Save only NEW lasting things: what ${c.userName} reveals about themselves (likes, habits, worries,`,
						`people in their life), promises and plans, and story events that change things between them.`,
						'Skip small talk, passing moods, opinions or observations about this one moment, scene details, and',
						`anything already in the memory. Never save facts about ${c.name}'s own personality or habits: those`,
						`are already known. Every fact must be about ${c.userName}, or about something that happened between them.`,
						...(calendar
							? [
									`Story time: ${calendarLabel(c, calendar).replace(/^\S+ /, '')}. A story event worth keeping gets its date`,
									`(e.g. <remember>On Apr 15, ${c.userName} ...</remember>). Promises, plans and appointments with a day or a`,
									'time are kept in the story calendar: do not save those here (an undated one, like "someday", is fine).'
								]
							: []),
						`${c.userName} has no stated gender: write "${c.userName}" and "${c.userName}'s", never he, his, she or her.`,
						'',
						`Memory so far:\n${(await numberedMemory(memoryFile(c))) || '(nothing yet)'}`,
						'',
						`Reply with one <remember>short fact in third person</remember> per new fact (e.g. <remember>${c.userName}`,
						'drinks canned coffee</remember>) and <forget>N</forget> for any fact N that is now wrong. If nothing is',
						'worth saving, reply NONE. Output only the tags or NONE: never continue or comment on the story.'
					].join('\n')
				},
				{
					role: 'user',
					content:
						`The latest exchange, to review (not to continue):\n\n${c.userName}: ${userText}\n\n` +
						`${c.name}: ${stripMemoryTags(reply)}\n\nNow output the tags, or NONE.`
				}
			],
			max_tokens: 300,
			temperature: 0.2,
			chat_template_kwargs: { enable_thinking: false }
		},
		AbortSignal.timeout(120_000)
	);
	return (await res.json()).choices?.[0]?.message?.content ?? '';
}

/**
 * After a roleplay turn, move the character's story calendar (calendar.ts) on: how much story time the exchange
 * took (or the new time, for a skip), what happened worth a line in the day's diary or a milestone, which promises
 * or plans were made, kept, moved or cancelled, and yearly dates learned. A quick non-thinking call, like
 * roleplayMemoryTags; returns the updated calendar (saved), or null for a character without one. `at` is the
 * owner's message's createdAt (ms): the exchange's story time is logged under it, for the chat and the prompt.
 */
export async function roleplayClock(c: Character, userText: string, reply: string, at: number): Promise<Calendar | null> {
	const cal = await readCalendar(c);
	if (!cal) return null;
	const res = await post(
		'/v1/chat/completions',
		{
			model: 'goetia',
			messages: [
				{
					role: 'system',
					content: [
						`You keep the story clock and calendar of a roleplay between ${c.name} and ${c.userName}.`,
						clockContext(cal),
						'',
						'Read the latest exchange and answer with these lines:',
						'TIME: where the story clock stands at the end of the exchange.',
						'  - If the exchange names or implies a clock time or a later day ("at noon", "after class", "that',
						'    evening", "the next morning", "on Saturday"), give that date and time: TIME: YYYY-MM-DD HH:MM.',
						'  - Otherwise, how long the exchange took: +Nm, +Nh, +Nh Nm or +Nd. Count what actually happens, not',
						'    the length of the text: a few spoken lines take 1-3 minutes, a longer talk 5-15, a meal or a walk',
						'    across campus 20-45.',
						'EVENT: one short line for the diary of the day, if something worth remembering happened (a meaningful',
						'  talk, a place they went, a gift, a secret shared, a quarrel). At most 2; none for small talk.',
						'MOMENT: a true milestone of their relationship, remembered for good: a first date, a confession, a first',
						'  kiss, a serious quarrel or making up. Almost never: a handful in a whole story.',
						'PLAN: YYYY-MM-DD HH:MM | who promised or planned what, for each NEW promise, plan, appointment or',
						'  deadline (the date alone if no hour was set). Turn "tomorrow", "next Sunday", "after class" into a',
						'  date and time from the story time above. Only what both agreed to, with a day or time set: a declined',
						'  invitation is no plan, nor is "another day" or "someday". Never repeat a plan already in the list above.',
						'MOVE: N | YYYY-MM-DD HH:MM when open plan N was moved to another time (not a new PLAN).',
						'DONE: N for each open plan N that happened (was kept) in this exchange.',
						'CANCEL: N for each open plan N that was called off.',
						'YEARLY: MM-DD | what, for a newly learned date that comes back every year, like a birthday.',
						`CONTACT: in person, phone call or MomoTalk: how ${c.userName} and ${c.name} are talking at the end of the`,
						'  exchange (MomoTalk is the text messaging app).',
						`PLACE: where ${c.name} is at the end of the exchange, in a few words (e.g. the cathedral, the classroom,`,
						'  the dormitory, the cafeteria). The same place gets the same name every time.',
						...(c.home
							? [
									`  At home ${c.name} is in "${c.home.place}"; elsewhere in that building, name the part (its dining`,
									'  hall, its bath, its parlor) and the building.'
								]
							: []),
						`MOOD: ${c.name}'s mood at the end, a few words with its cause (e.g. "shy but happy after praise from ${c.userName}").`,
						`CLOSENESS: how this exchange changed ${c.name}'s closeness to ${c.userName}, from -10 to +3. Be strict, like real`,
						'  life: most exchanges are 0; +1 for real warmth or attention; +2 or +3 only for something that truly',
						'  touched them. Negative for pushiness, rudeness, ignoring a no, or crossing their values or boundaries.',
						`TRUST: from -15 to +3: kept promises and honesty raise it; lies and broken or careless promises lower it.`,
						`REFUSED: yes, if ${c.name} said no to something ${c.userName} asked or pushed for in this exchange.`,
						`ATE: yes, if ${c.name} ate a meal or a real snack in this exchange.`,
						`BATHED: yes, if ${c.name} bathed or showered in this exchange.`,
						`SWEATY: yes, if ${c.name} got sweaty, soaked or dirty in this exchange (sport, running, rain, a fall).`,
						`SLEPT: N hours, if ${c.name} slept or napped in this exchange.`,
						`STATUS: dating, only if ${c.name} clearly agreed in this exchange to be in a relationship; or not dating, if`,
						'  they broke up. Otherwise leave it out.',
						`${c.userName} has no stated gender: write "${c.userName}" and "${c.userName}'s", never he, his, she or her`,
						`(e.g. "${c.userName} told ${c.name} about ${c.userName}'s birthday").`,
						'',
						'Three examples, for the format only:',
						'TIME: +25m',
						`EVENT: ${c.name} showed ${c.userName} the cathedral garden`,
						`PLAN: ${exampleDue(cal, '15:45')} | ${c.userName} promised to walk ${c.name} back to the dormitory after class`,
						'CONTACT: in person',
						'PLACE: the cathedral garden',
						`MOOD: content, glad ${c.userName} stayed to listen`,
						'CLOSENESS: +1',
						'TRUST: 0',
						'',
						`TIME: ${exampleDue(cal, '12:00')}`,
						`EVENT: ${c.userName} and ${c.name} had lunch together at the cafeteria`,
						'DONE: 1',
						'ATE: yes',
						`YEARLY: 06-03 | ${c.userName}'s birthday`,
						'CONTACT: in person',
						'PLACE: the cafeteria',
						`MOOD: happy, ${c.userName} kept the promise`,
						'CLOSENESS: 0',
						'TRUST: +2',
						'',
						'TIME: +3m',
						`EVENT: ${c.userName} pressed ${c.name} to skip evening prayer for a late date; ${c.name} declined`,
						'CONTACT: in person',
						'PLACE: the chapel',
						'MOOD: flustered and a little uneasy',
						'CLOSENESS: -2',
						'TRUST: 0',
						'REFUSED: yes',
						'',
						'TIME, CONTACT, PLACE, MOOD, CLOSENESS and TRUST always; the other lines only when they apply. Output only these lines: never continue or comment on',
						'the story.'
					].join('\n')
				},
				{
					role: 'user',
					content:
						`The latest exchange, to measure (not to continue):\n\n${c.userName}: ${userText}\n\n` +
						`${c.name}: ${stripMemoryTags(reply)}\n\nNow output the lines.`
				}
			],
			max_tokens: 450,
			temperature: 0.2,
			chat_template_kwargs: { enable_thinking: false }
		},
		AbortSignal.timeout(120_000)
	);
	const answer: string = (await res.json()).choices?.[0]?.message?.content ?? '';
	return applyClock(c, cal, answer, at);
}

/**
 * How each spoken line of a reply should sound, for the character's voice (tts.ts): one of `moods` per line,
 * picked from the character and the scene, and with `japanese` the line as the character would say it in
 * Japanese (the voice is a Japanese voice actor's). A quick non-thinking call; a line it can't place keeps
 * moods[0] and its English text.
 */
export async function deliveryMoods(
	c: Character,
	reply: string,
	lines: string[],
	moods: string[],
	japanese: boolean,
	/** Called with each line as soon as the model has written it (streamed), so its voice can be made early. */
	onLine?: (i: number, line: { mood: string; text: string }) => void
): Promise<{ mood: string; text: string }[]> {
	const res = await post(
		'/v1/chat/completions',
		{
			model: 'goetia',
			messages: [
				{
					role: 'system',
					content: [
						`You direct the voice actor of ${c.name} in a roleplay. ${c.name}: ${fillCard(c, c.personality).slice(0, 1500)}`,
						'',
						`For each numbered spoken line, pick how ${c.name} says it, from: ${moods.join(', ')}.`,
						'Judge by what is happening in the scene (the actions around the line) and how she would feel.',
						`"${moods[0]}" is her usual tone: pick another mood only when the line clearly calls for it.`,
						...(japanese
							? [
									`Then write the line in natural spoken Japanese, the way ${c.name} herself talks in the original game:`,
									`polite and gentle (丁寧語), "${c.userName}" as 先生, keeping her hesitations, stutters (せ、先生……) and`,
									'trailing pauses (……). Kana and kanji only, no romaji or English.',
									'A line comes split into parts by " / " (its sentences, and long sentences at their commas): write its',
									'Japanese split the same way, exactly one Japanese part for each English part, in the same order, each',
									'part saying what its English part says (the page highlights each part as it is said). Together the parts',
									'must still read as natural Japanese. Examples: "Yes... / Thank you, Sensei." → "はい…… / ありがとうございます、先生。";',
									'"If something is troubling you, / you can confide in me." → "もし何かお悩みでしたら、 / 私に話してください。"',
									'Reply with one line per spoken line, as "N: mood | Japanese line", and nothing else.'
								]
							: ['Reply with one line per spoken line, as "N: mood", and nothing else.'])
					].join('\n')
				},
				{
					role: 'user',
					content:
						`The scene:\n${stripMemoryTags(reply)}\n\nSpoken lines:\n` +
						lines.map((l, i) => `${i + 1}: "${l}"`).join('\n')
				}
			],
			max_tokens: (japanese ? 160 : 20) * lines.length + 40,
			temperature: 0.3,
			stream: true,
			chat_template_kwargs: { enable_thinking: false }
		},
		AbortSignal.timeout(90_000)
	);
	const picked = lines.map((text) => ({ mood: moods[0], text }));
	const take = (row: string) => {
		const m = row.match(/^\s*(\d+)\s*[:.)-]\s*([a-zA-Z]+)\s*(?:\|\s*(.+))?$/);
		if (!m) return;
		const i = Number(m[1]) - 1;
		if (i < 0 || i >= lines.length) return;
		const mood = m[2].toLowerCase();
		if (moods.includes(mood)) picked[i].mood = mood;
		const ja = m[3]?.trim().replace(/^["「]|["」]$/g, '');
		// Only take a translation that is actually Japanese.
		if (japanese && ja && /[぀-ヿ一-鿿]/.test(ja) && !/[A-Za-z]{3,}/.test(ja)) picked[i].text = ja;
		onLine?.(i, { ...picked[i] });
	};
	// Streamed: each line is used as soon as it is complete (its newline has come).
	let pending = '';
	for await (const evt of events(res)) {
		pending += evt.choices?.[0]?.delta?.content ?? '';
		let nl;
		while ((nl = pending.indexOf('\n')) >= 0) {
			take(pending.slice(0, nl));
			pending = pending.slice(nl + 1);
		}
	}
	take(pending);
	return picked;
}

/**
 * A roleplay reply in Japanese, for the page's EN/JP switch: *actions* stay in asterisks (so they show the same
 * way) and speech goes in 「」. `spoken` are the Japanese lines the voice already says (in order; null for
 * a line it says in English): they are used as they are, so the text matches what is heard. Non-thinking call.
 */
export async function translateReply(c: Character, reply: string, spoken: (string | null)[]): Promise<string> {
	const given = spoken.map((l, i) => (l ? `${i + 1}: "${l}"` : null)).filter(Boolean);
	const res = await post(
		'/v1/chat/completions',
		{
			model: 'goetia',
			messages: [
				{
					role: 'system',
					content: [
						`You translate a roleplay reply by ${c.name} into natural Japanese, the way the original game's`,
						`Japanese script would read. ${c.name} speaks politely (丁寧語) and calls ${c.userName} 先生.`,
						'Keep the layout exactly: narration and actions stay inside *asterisks*, spoken lines go inside 「」,',
						'same order, same paragraphs. Translate everything; no English left, no notes.',
						...(given.length
							? ['Use these Japanese versions of the spoken lines word for word (numbered in order of appearance):', ...given]
							: []),
						'Reply with the translation only.'
					].join('\n')
				},
				{ role: 'user', content: stripMemoryTags(reply) }
			],
			max_tokens: 3000,
			temperature: 0.3,
			chat_template_kwargs: { enable_thinking: false }
		},
		AbortSignal.timeout(180_000)
	);
	const out: string = ((await res.json()).choices?.[0]?.message?.content ?? '').trim();
	if (!/[぀-ヿ一-鿿]/.test(out)) throw new Error('no Japanese in the translation');
	return out;
}

/** Fold `older` messages (and the previous summary) into a new story-so-far summary. Non-thinking call. */
async function summarizeStory(
	c: Character,
	previous: string,
	older: ChatMessage[],
	signal: AbortSignal
): Promise<string> {
	const transcript = older.map((m) => `${m.role === 'user' ? c.userName : c.name}: ${m.text}`).join('\n\n');
	const res = await post(
		'/v1/chat/completions',
		{
			model: 'goetia',
			messages: [
				{
					role: 'system',
					content:
						`You keep the running summary of a roleplay between ${c.name} and ${c.userName}. Rewrite the summary so ` +
						'it covers the previous summary plus the new scenes: what happened, in order; where things stand now; ' +
						'open threads, promises and plans; how the relationship has developed. Keep names, places and ' +
						'concrete details that may matter later. Messages may start with the story date and time in ' +
						'[brackets]: date the events with them ("On Wednesday, April 15, ..."), so it stays clear what ' +
						'happened when. Past tense, plain prose, at most 400 words. Reply with the summary only.'
				},
				{
					role: 'user',
					content: `Previous summary:\n${previous || '(none, this is the start of the story)'}\n\nNew scenes:\n${transcript}`
				}
			],
			max_tokens: 900,
			temperature: 0.3,
			chat_template_kwargs: { enable_thinking: false }
		},
		signal
	);
	const summary: string = (await res.json()).choices?.[0]?.message?.content ?? '';
	if (!summary.trim()) throw new LlmError('the story summary came back empty');
	return summary.trim();
}

/**
 * Stream the character's next turn in its roleplay conversation (Goetia v1.3, thinking on). It uses the
 * character's own memory and story-so-far summary (roleplay.ts), never the assistant's MEMORY.md.
 * When the unsummarized history gets too long, its oldest messages are summarized first.
 */
export async function* roleplay(
	c: Character,
	history: (ChatMessage & { createdAt: Date })[],
	signal: AbortSignal
): AsyncGenerator<ChatEvent> {
	let reply = '';
	try {
		const story = await readStory(c);
		// The last turn's clock update may still be running: wait for it, so the time shown is current.
		await settledClock(c, 60_000);
		// A calendar that can't be read must not stop the story: go on without it (the clock update logs the error).
		const calendar = await readCalendar(c).catch((e) => {
			console.error('[Roleplay] calendar unreadable:', e);
			return null;
		});
		// Scripture and prayers that fit what was just said and the hour (a card with `scripture`). A missing or
		// broken Bible file must not stop the story either.
		const lastUser = history.findLast((m) => m.role === 'user')?.text ?? '';
		const lastReply = history.findLast((m) => m.role === 'assistant')?.text ?? '';
		const scripture = c.scripture
			? await scriptureNotes(c, calendar, lastUser, lastReply).catch((e) => {
					console.error('[Roleplay] scripture unavailable:', e);
					return '';
				})
			: '';
		// Story times in the messages the model reads: when each happened, and the time now on the latest.
		const dated = <T extends ChatMessage & { createdAt: Date }>(ms: T[], latest: boolean) =>
			calendar ? withStoryTime(c, calendar, ms, latest, latest ? scripture : '') : ms;
		let pending = history.filter((m) => +m.createdAt > story.through);
		const size = (ms: ChatMessage[]) => ms.reduce((n, m) => n + m.text.length, 0);
		if (size(pending) > ROLEPLAY_HISTORY_CHARS) {
			// Summarize the oldest messages, always keeping the last few verbatim.
			let cut = 0;
			while (cut < pending.length - 4 && size(pending.slice(cut)) > ROLEPLAY_HISTORY_AFTER_SUMMARY) cut++;
			if (cut > 0) {
				yield { type: 'thinking' };
				const summary = await summarizeStory(c, story.summary, dated(pending.slice(0, cut), false), signal);
				Object.assign(story, { summary, through: +pending[cut - 1].createdAt });
				await saveStory(c, story);
				pending = pending.slice(cut);
			}
		}

		const messages: Prompt = [
			{
				role: 'system',
				content: roleplayPrompt(c, await numberedMemory(memoryFile(c)), story.summary, calendar)
			},
			...dated(recent(pending, ROLEPLAY_HISTORY_CHARS), true).map((m) => ({ role: m.role, content: m.text }))
		];
		const res = await post(
			'/v1/chat/completions',
			{
				model: 'goetia',
				messages,
				stream: true,
				max_tokens: 2048,
				chat_template_kwargs: { enable_thinking: true },
				...ROLEPLAY_SAMPLING
			},
			signal
		);
		let thinking = false;
		for await (const evt of events(res)) {
			const delta = evt.choices?.[0]?.delta;
			if (delta?.reasoning_content && !thinking) {
				thinking = true;
				yield { type: 'thinking' };
			}
			if (delta?.content) {
				reply += delta.content;
				yield { type: 'text', text: delta.content };
			}
		}
	} catch (e) {
		if (signal.aborted) return;
		yield { type: 'error', message: e instanceof LlmError ? e.message : String(e) };
		return;
	}
	if (signal.aborted) return;
	yield { type: 'done', reply };
}
