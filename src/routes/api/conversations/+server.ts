import { json } from '@sveltejs/kit';
import { listConversations } from '#lib/server/conversations.ts';
import type { RequestHandler } from './$types';

/** The sidebar list with unread counts; the page polls it to notice bot messages. */
export const GET: RequestHandler = async () => json(await listConversations());
