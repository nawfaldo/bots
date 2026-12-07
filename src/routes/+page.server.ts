import { redirect } from '@sveltejs/kit';
import { getConversation, listConversations, listMessages, markRead } from '#lib/server/conversations.ts';
import { characterFor } from '#lib/server/roleplay.ts';
import { calendarView, clockPending, readCalendar, settledClock, storyMarks } from '#lib/server/calendar.ts';
import { prepareSpeech } from '#lib/server/tts.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url, locals, cookies }) => {
	// Logged out: the layout shows the fake 522 page instead; send nothing.
	if (!locals.user)
		return {
			conversations: [],
			conversationId: null,
			messages: [],
			composing: false,
			voice: false,
			calendar: null,
			calendarOpen: false,
			story: null,
			storyPending: false
		};

	// The open conversation lives in the `c` cookie (set by the page) so the address bar stays at /.
	// Old /?c=<id> links still work: remember the id and drop it from the URL.
	const fromUrl = url.searchParams.get('c');
	if (fromUrl !== null) {
		cookies.set('c', fromUrl, { path: '/', httpOnly: false, secure: false, sameSite: 'lax', maxAge: 31_536_000 });
		redirect(303, '/');
	}

	// No conversation picked (or an unknown one): just the sidebar, with a blank chat area.
	// c=new: an empty conversation to write the first message in.
	const id = cookies.get('c');
	const conversation = id ? await getConversation(id) : null;
	if (!conversation)
		return {
			conversations: await listConversations(),
			conversationId: null,
			messages: [],
			composing: id === 'new',
			voice: false,
			calendar: null,
			calendarOpen: false,
			story: null,
			storyPending: false
		};

	// Opening a conversation reads it, so mark it before listing (its badge goes away).
	await markRead(conversation.id);
	const messages = await listMessages(conversation.id);
	// Her chat opened: get her last reply ready to be heard, so ▶ plays at once.
	const character = characterFor(conversation.id);
	const last = messages.findLast((m) => m.role === 'assistant' && !m.error);
	const voiceLang = cookies.get('voice') === 'ja' ? 'ja' : 'en';
	if (character?.voice && last) prepareSpeech(character, last.text, voiceLang);
	// The page reloads right after a reply: give that reply's clock update a moment to land. It can take longer
	// (the model also writes memory and plans the voice): then the page asks again until it has (storyPending).
	if (character) await settledClock(character, 3000);
	// An unreadable calendar file must not take the page down (the chat logs it on the next reply).
	const calendar = character ? await readCalendar(character).catch(() => null) : null;
	return {
		/** The story calendar for the right bar, and whether that bar is open (the `calendar` cookie). */
		calendar: calendar && character ? calendarView(character, calendar) : null,
		/** Story times in the chat: a date line where the story day changes, the time under each reply. */
		story: calendar && character ? storyMarks(character, calendar) : null,
		/** The story clock is still being moved on after the last reply: the page reloads shortly to show it. */
		storyPending: !!character && clockPending(character),
		calendarOpen: cookies.get('calendar') === 'open',
		conversations: await listConversations(),
		conversationId: conversation.id,
		messages,
		composing: false,
		/** A roleplay character with a speaking voice: its replies get a play button and are read aloud. */
		voice: !!character?.voice,
		/** The language she speaks in (the EN/JP switch, one for all bubbles). */
		voiceLang
	};
};
