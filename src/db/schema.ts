import { relations } from 'drizzle-orm';
import { integer, jsonb, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  displayName: text('display_name'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const searchRuns = pgTable('search_runs', {
  id: text('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  parentRunId: text('parent_run_id'),
  title: text('title').notNull(),
  configFingerprint: text('config_fingerprint').notNull(),
  model: text('model').notNull(),
  executionMode: text('execution_mode').notNull(),
  prompt: text('prompt').notNull(),
  configJson: jsonb('config_json').notNull(),
  resultJson: jsonb('result_json').notNull(),
  durationMs: integer('duration_ms').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const chatMessages = pgTable('chat_messages', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  sessionId: text('session_id').notNull(),
  role: text('role').notNull(),
  model: text('model').notNull(),
  systemInstruction: text('system_instruction').notNull(),
  content: text('content').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const playbooks = pgTable('playbooks', {
  id: text('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  category: text('category').notNull().default('General'),
  configJson: jsonb('config_json').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const deepResearchJobs = pgTable('deep_research_jobs', {
  id: text('id').primaryKey(),
  userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
  status: text('status').notNull().default('in_progress'),
  resolvedPrompt: text('resolved_prompt').notNull(),
  configJson: jsonb('config_json').notNull(),
  requestPayloadJson: jsonb('request_payload_json').notNull(),
  completedRunId: text('completed_run_id'),
  resultJson: jsonb('result_json'),
  errorMessage: text('error_message'),
  startedAt: timestamp('started_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  completedAt: timestamp('completed_at'),
});

export const usersRelations = relations(users, ({ many }) => ({
  searchRuns: many(searchRuns),
  chatMessages: many(chatMessages),
  playbooks: many(playbooks),
  deepResearchJobs: many(deepResearchJobs),
}));

export const searchRunsRelations = relations(searchRuns, ({ one }) => ({
  user: one(users, {
    fields: [searchRuns.userId],
    references: [users.id],
  }),
}));

export const chatMessagesRelations = relations(chatMessages, ({ one }) => ({
  user: one(users, {
    fields: [chatMessages.userId],
    references: [users.id],
  }),
}));

export const playbooksRelations = relations(playbooks, ({ one }) => ({
  user: one(users, {
    fields: [playbooks.userId],
    references: [users.id],
  }),
}));

export const deepResearchJobsRelations = relations(deepResearchJobs, ({ one }) => ({
  user: one(users, {
    fields: [deepResearchJobs.userId],
    references: [users.id],
  }),
}));
