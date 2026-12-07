import { error } from '@sveltejs/kit';
import { chat, roleplay, roleplayClock, roleplayMemoryTags } from '#lib/server/llm.ts';
import { queueClock } from '#lib/server/calendar.ts';
import { characterFor, memoryFile } from '#lib/server/roleplay.ts';
import { holdVoice, prepareSpeech } from '#lib/server/tts.ts';
import { applyMemoryTags } from '#lib/server/memory.ts';
import {
	addMessage,
	createConversation,
	getConversation,
	listMessages,
	markRead
} from '#lib/server/conversations.ts';
import { stripMemoryTags } from '#lib/text.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, cookies }) => {
	const body = await request.json().catch(() => null);
	const message = typeof body?.message === 'string' ? body.message.trim() : '';
	if (!message) error(400, 'message is required');

	const conversation =
		typeof body?.conversationId === 'string'
			? await getConversation(body.conversationId)
			: await createConversation(message);
	if (!conversation) error(404, 'conversation not found');

	await addMessage(conversation.id, 'user', message);
	const history = (await listMessages(conversation.id)).filter((m) => !m.error);
	// A roleplay conversation: the character model, with the character's own memory.
	const character = characterFor(conversation.id);
	// The voice stays off the GPU while the reply is written (the model is ~4x slower beside it); it starts again
	// when the reply is done, while her lines are being planned.
	const letVoiceGo = character?.voice ? holdVoice() : () => {};

	const encoder = new TextEncoder();
	const abort = new AbortController();

	const stream = new ReadableStream({
		async start(controller) {
			const send = (data: unknown) => controller.enqueue(encoder.encode(JSON.stringify(data) + '\n'));
			send({ type: 'start', conversationId: conversation.id });
			let partial = '';
			try {
				const events = character
					? roleplay(character, history, abort.signal)
					: chat(history, conversation.id, abort.signal);
				for await (const evt of events) {
					if (evt.type === 'thinking') {
						send(evt);
					} else if (evt.type === 'text') {
						partial += evt.text;
						send(evt);
					} else if (evt.type === 'done') {
						await addMessage(conversation.id, 'assistant', stripMemoryTags(evt.reply));
						letVoiceGo();
						// Her voice lines first: they need the roleplay model (planning) and the GPU (speaking), and the
						// owner is waiting to hear them. The memory and clock calls below wait for them, 90 s at most.
						const voiced = character?.voice
							? prepareSpeech(character, stripMemoryTags(evt.reply), cookies.get('voice') === 'ja' ? 'ja' : 'en')
							: Promise.resolve();
						const afterVoice = Promise.race([voiced, new Promise((r) => setTimeout(r, 90_000))]);
						if (!character) await applyMemoryTags(evt.reply);
						// A roleplay character keeps its own memory, apart from MEMORY.md, decided by a separate
						// call after the reply (in the background: the reply is already on screen).
						else {
							void afterVoice
								.then(() => roleplayMemoryTags(character, message, evt.reply))
								.then((tags) => applyMemoryTags(tags, memoryFile(character)))
								.then((r) => r.saved.length + r.forgotten.length && console.log('[Roleplay] memory', r))
								.catch((e) => console.error('[Roleplay] memory update failed:', e));
							// Her story clock moves on by however long this exchange took (calendar.ts); the exchange is
							// logged under the owner's message, the last one in the history.
							const at = +history.at(-1)!.createdAt;
							void queueClock(character, () => afterVoice.then(() => roleplayClock(character, message, evt.reply, at)))
								.then((cal) => cal && console.log('[Roleplay] story time', cal.now))
								.catch((e) => console.error('[Roleplay] clock update failed:', e));
						}
						send({ type: 'done' });
					} else {
						await addMessage(conversation.id, 'assistant', evt.message, true);
						send(evt);
					}
				}
			} catch (e) {
				if (!abort.signal.aborted) {
					await addMessage(conversation.id, 'assistant', String(e), true);
					send({ type: 'error', message: String(e) });
				}
			} finally {
				// Keep whatever was streamed if the client disconnected mid-reply.
				if (abort.signal.aborted && partial) {
					await addMessage(conversation.id, 'assistant', stripMemoryTags(partial));
				}
				letVoiceGo();
				// The owner watched this reply arrive, so it is not unread.
				await markRead(conversation.id);
				try { controller.close(); } catch {}
			}
		},
		cancel() {
			abort.abort();
		}
	});

	return new Response(stream, {
		headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache' }
	});
};
