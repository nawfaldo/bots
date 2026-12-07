import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';

const id = () => text('id').primaryKey().$defaultFn(() => crypto.randomUUID());
const createdAt = () => integer('created_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(() => new Date());

export const conversations = sqliteTable('conversations', {
	id: id(),
	title: text('title').notNull(),
	createdAt: createdAt(),
	updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(() => new Date()),
	/** When the owner last saw this conversation; assistant messages after it are unread. */
	readAt: integer('read_at', { mode: 'timestamp_ms' })
});

export const messages = sqliteTable(
	'messages',
	{
		id: id(),
		conversationId: text('conversation_id')
			.notNull()
			.references(() => conversations.id, { onDelete: 'cascade' }),
		role: text('role', { enum: ['user', 'assistant'] }).notNull(),
		text: text('text').notNull(),
		error: integer('error', { mode: 'boolean' }).notNull().default(false),
		createdAt: createdAt()
	},
	(t) => [index('messages_conversation_idx').on(t.conversationId, t.createdAt)]
);

/** Login sessions. Only a SHA-256 hash of the cookie token is stored. The users are Quant's (see auth.ts). */
export const sessions = sqliteTable('sessions', {
	tokenHash: text('token_hash').primaryKey(),
	userId: integer('user_id').notNull(),
	userName: text('user_name').notNull(),
	expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull()
});

export type Conversation = typeof conversations.$inferSelect;
export type Message = typeof messages.$inferSelect;
