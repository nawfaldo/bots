import { asc, desc, eq, sql } from 'drizzle-orm';
import { db } from './db/index.ts';
import { conversations, messages } from './db/schema.ts';
import { ROLEPLAY_IDS } from './roleplay.ts';

/** All conversations, most recent first, each with its last message as a preview. */
export async function listConversations() {
	return db
		.select({
			id: conversations.id,
			title: conversations.title,
			updatedAt: conversations.updatedAt,
			// Raw SQL: drizzle would print conversations.id unqualified, which means messages.id in here.
			preview: sql<string | null>`(
				select m.text from messages m
				where m.conversation_id = conversations.id
				order by m.created_at desc limit 1
			)`,
			unread: sql<number>`(
				select count(*) from messages m
				where m.conversation_id = conversations.id and m.role = 'assistant'
					and m.created_at > coalesce(conversations.read_at, 0)
			)`
		})
		.from(conversations)
		.orderBy(desc(conversations.updatedAt));
}

/** Words too common to search on (English and Indonesian). */
const STOPWORDS = new Set(
	('the and for are but not you your yours with this that what when where which who how why was were have has had ' +
		'can could would should will just about from into than then them they there their its it\'s i\'m dont don\'t ' +
		'yang dan ini itu aku saya kamu apa ada untuk dengan dari juga atau tidak bisa akan sudah belum lagi mau ' +
		'gimana bagaimana kenapa kapan dimana siapa dong nih sih aja kok')
		.split(' ')
);

/**
 * Messages from other conversations that share words with `query`, best matches first.
 * Uses the full-text index (migration 0003). Roleplay chats are left out: they are fiction.
 */
export async function searchMessages(query: string, excludeConversationId: string | null, limit = 6) {
	const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])]
		.filter((w) => !STOPWORDS.has(w))
		.slice(0, 12);
	if (terms.length === 0) return [];
	const match = terms.map((t) => `"${t}"`).join(' OR ');
	return db.all<{ role: 'user' | 'assistant'; text: string; createdAt: number; title: string }>(sql`
		select m.role, m.text, m.created_at as createdAt, c.title
		from messages_fts f
		join messages m on m.rowid = f.rowid
		join conversations c on c.id = m.conversation_id
		where messages_fts match ${match} and m.error = 0 and c.id not in (${sql.join(ROLEPLAY_IDS.map((id) => sql`${id}`), sql`, `)}) and m.conversation_id != ${excludeConversationId ?? ''}
		order by bm25(messages_fts)
		limit ${limit}
	`);
}

export async function getConversation(id: string) {
	return db.query.conversations.findFirst({ where: eq(conversations.id, id) });
}

export async function createConversation(firstMessage: string) {
	const title = firstMessage.length > 60 ? firstMessage.slice(0, 57) + '…' : firstMessage;
	const [row] = await db.insert(conversations).values({ title }).returning();
	return row;
}

/** The owner has seen everything in this conversation up to now. */
export async function markRead(conversationId: string) {
	await db.update(conversations).set({ readAt: new Date() }).where(eq(conversations.id, conversationId));
}

export async function listMessages(conversationId: string) {
	return db
		.select({
			id: messages.id,
			role: messages.role,
			text: messages.text,
			error: messages.error,
			createdAt: messages.createdAt
		})
		.from(messages)
		.where(eq(messages.conversationId, conversationId))
		.orderBy(asc(messages.createdAt));
}

export async function addMessage(
	conversationId: string,
	role: 'user' | 'assistant',
	text: string,
	error = false
) {
	await db.insert(messages).values({ conversationId, role, text, error });
	await db.update(conversations).set({ updatedAt: new Date() }).where(eq(conversations.id, conversationId));
}
