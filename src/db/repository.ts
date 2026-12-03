import { and, asc, desc, eq } from 'drizzle-orm';
import { db } from './index.ts';
import { chatMessages, deepResearchJobs, playbooks, searchRuns, users } from './schema.ts';

export async function getOrCreateUser(uid: string, email: string, displayName?: string | null) {
  try {
    const result = await db
      .insert(users)
      .values({
        uid,
        email,
        displayName: displayName ?? null,
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          email,
          displayName: displayName ?? null,
        },
      })
      .returning();

    return result[0];
  } catch (error) {
    console.error('Database user upsert failed:', error);
    throw new Error('Failed to synchronize user account.', { cause: error });
  }
}

export async function saveSearchRunForUser(
  uid: string,
  email: string,
  displayName: string | null | undefined,
  run: {
    id: string;
    parentRunId?: string | null;
    title: string;
    configFingerprint: string;
    model: string;
    executionMode: string;
    prompt: string;
    configJson: unknown;
    resultJson: unknown;
    durationMs: number;
  }
) {
  try {
    const user = await getOrCreateUser(uid, email, displayName);
    const inserted = await db
      .insert(searchRuns)
      .values({
        id: run.id,
        userId: user.id,
        parentRunId: run.parentRunId ?? null,
        title: run.title,
        configFingerprint: run.configFingerprint,
        model: run.model,
        executionMode: run.executionMode,
        prompt: run.prompt,
        configJson: run.configJson,
        resultJson: run.resultJson,
        durationMs: run.durationMs,
      })
      .onConflictDoUpdate({
        target: searchRuns.id,
        set: {
          resultJson: run.resultJson,
          durationMs: run.durationMs,
          title: run.title,
        },
      })
      .returning();

    return inserted[0];
  } catch (error) {
    console.error('Database saveSearchRun failed:', error);
    throw new Error('Failed to save search run.', { cause: error });
  }
}

export async function listSearchRunsForUser(uid: string) {
  try {
    const rows = await db
      .select({
        id: searchRuns.id,
        parentRunId: searchRuns.parentRunId,
        title: searchRuns.title,
        configFingerprint: searchRuns.configFingerprint,
        model: searchRuns.model,
        executionMode: searchRuns.executionMode,
        prompt: searchRuns.prompt,
        configJson: searchRuns.configJson,
        resultJson: searchRuns.resultJson,
        durationMs: searchRuns.durationMs,
        createdAt: searchRuns.createdAt,
      })
      .from(searchRuns)
      .innerJoin(users, eq(searchRuns.userId, users.id))
      .where(eq(users.uid, uid))
      .orderBy(desc(searchRuns.createdAt))
      .limit(100);

    return rows;
  } catch (error) {
    console.error('Database listSearchRuns failed:', error);
    throw new Error('Failed to load search runs.', { cause: error });
  }
}

export async function deleteSearchRunForUser(uid: string, runId: string) {
  try {
    const userRows = await db.select().from(users).where(eq(users.uid, uid)).limit(1);
    if (!userRows.length) return false;
    await db
      .delete(searchRuns)
      .where(and(eq(searchRuns.id, runId), eq(searchRuns.userId, userRows[0].id)));
    return true;
  } catch (error) {
    console.error('Database deleteSearchRun failed:', error);
    throw new Error('Failed to delete search run.', { cause: error });
  }
}

export async function saveChatMessagesForUser(
  uid: string,
  email: string,
  displayName: string | null | undefined,
  sessionId: string,
  entries: Array<{
    role: 'user' | 'model';
    model: string;
    systemInstruction: string;
    content: string;
  }>
) {
  try {
    const user = await getOrCreateUser(uid, email, displayName);
    if (entries.length === 0) return [];
    return await db
      .insert(chatMessages)
      .values(
        entries.map((entry) => ({
          userId: user.id,
          sessionId,
          role: entry.role,
          model: entry.model,
          systemInstruction: entry.systemInstruction,
          content: entry.content,
        }))
      )
      .returning();
  } catch (error) {
    console.error('Database saveChatMessages failed:', error);
    throw new Error('Failed to save chat messages.', { cause: error });
  }
}

export async function listChatMessagesForUser(uid: string, sessionId?: string) {
  try {
    const baseQuery = db
      .select({
        id: chatMessages.id,
        sessionId: chatMessages.sessionId,
        role: chatMessages.role,
        model: chatMessages.model,
        systemInstruction: chatMessages.systemInstruction,
        content: chatMessages.content,
        createdAt: chatMessages.createdAt,
      })
      .from(chatMessages)
      .innerJoin(users, eq(chatMessages.userId, users.id));

    if (sessionId) {
      return await baseQuery
        .where(and(eq(users.uid, uid), eq(chatMessages.sessionId, sessionId)))
        .orderBy(asc(chatMessages.createdAt))
        .limit(200);
    }

    return await baseQuery
      .where(eq(users.uid, uid))
      .orderBy(asc(chatMessages.createdAt))
      .limit(200);
  } catch (error) {
    console.error('Database listChatMessages failed:', error);
    throw new Error('Failed to load chat history.', { cause: error });
  }
}

export async function clearChatSessionForUser(uid: string, sessionId: string) {
  try {
    const userRows = await db.select().from(users).where(eq(users.uid, uid)).limit(1);
    if (!userRows.length) return false;
    await db
      .delete(chatMessages)
      .where(and(eq(chatMessages.userId, userRows[0].id), eq(chatMessages.sessionId, sessionId)));
    return true;
  } catch (error) {
    console.error('Database clearChatSession failed:', error);
    throw new Error('Failed to clear chat session.', { cause: error });
  }
}

export async function listPlaybooksForUser(uid: string) {
  try {
    return await db
      .select({
        id: playbooks.id,
        name: playbooks.name,
        description: playbooks.description,
        category: playbooks.category,
        configJson: playbooks.configJson,
        createdAt: playbooks.createdAt,
        updatedAt: playbooks.updatedAt,
      })
      .from(playbooks)
      .innerJoin(users, eq(playbooks.userId, users.id))
      .where(eq(users.uid, uid))
      .orderBy(desc(playbooks.updatedAt))
      .limit(100);
  } catch (error) {
    console.error('Database listPlaybooks failed:', error);
    throw new Error('Failed to load playbooks.', { cause: error });
  }
}

export async function upsertPlaybookForUser(
  uid: string,
  email: string,
  displayName: string | null | undefined,
  playbook: {
    id: string;
    name: string;
    description: string;
    category: string;
    configJson: unknown;
  }
) {
  try {
    const user = await getOrCreateUser(uid, email, displayName);
    const existing = await db
      .select({ id: playbooks.id, userId: playbooks.userId })
      .from(playbooks)
      .where(eq(playbooks.id, playbook.id))
      .limit(1);

    if (existing.length > 0 && existing[0].userId !== user.id) {
      throw new Error('Forbidden: playbook belongs to another account.');
    }

    const now = new Date();
    const result = await db
      .insert(playbooks)
      .values({
        id: playbook.id,
        userId: user.id,
        name: playbook.name,
        description: playbook.description,
        category: playbook.category,
        configJson: playbook.configJson,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: playbooks.id,
        set: {
          name: playbook.name,
          description: playbook.description,
          category: playbook.category,
          configJson: playbook.configJson,
          updatedAt: now,
        },
      })
      .returning();

    return result[0];
  } catch (error) {
    console.error('Database upsertPlaybook failed:', error);
    throw new Error('Failed to save playbook.', { cause: error });
  }
}

export async function deletePlaybookForUser(uid: string, playbookId: string) {
  try {
    const userRows = await db.select().from(users).where(eq(users.uid, uid)).limit(1);
    if (!userRows.length) return false;
    await db
      .delete(playbooks)
      .where(and(eq(playbooks.id, playbookId), eq(playbooks.userId, userRows[0].id)));
    return true;
  } catch (error) {
    console.error('Database deletePlaybook failed:', error);
    throw new Error('Failed to delete playbook.', { cause: error });
  }
}

export async function createDeepResearchJob(params: {
  id: string;
  user?: { uid: string; email?: string; name?: string | null };
  status?: string;
  resolvedPrompt: string;
  configJson: unknown;
  requestPayloadJson: unknown;
}) {
  try {
    let userId: number | null = null;
    if (params.user?.uid) {
      const user = await getOrCreateUser(
        params.user.uid,
        params.user.email || 'machine@grounding-lab.local',
        params.user.name ?? null
      );
      userId = user.id;
    }

    const now = new Date();
    const inserted = await db
      .insert(deepResearchJobs)
      .values({
        id: params.id,
        userId,
        status: params.status || 'in_progress',
        resolvedPrompt: params.resolvedPrompt,
        configJson: params.configJson,
        requestPayloadJson: params.requestPayloadJson,
        startedAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: deepResearchJobs.id,
        set: {
          status: params.status || 'in_progress',
          updatedAt: now,
        },
      })
      .returning();

    return inserted[0];
  } catch (error) {
    console.error('Database createDeepResearchJob failed:', error);
    throw new Error('Failed to persist Deep Research job.', { cause: error });
  }
}

export async function getDeepResearchJob(id: string) {
  try {
    const rows = await db
      .select()
      .from(deepResearchJobs)
      .where(eq(deepResearchJobs.id, id))
      .limit(1);
    return rows[0] ?? null;
  } catch (error) {
    console.error('Database getDeepResearchJob failed:', error);
    throw new Error('Failed to load Deep Research job.', { cause: error });
  }
}

export async function updateDeepResearchJob(
  id: string,
  updates: {
    status?: string;
    completedRunId?: string | null;
    resultJson?: unknown;
    errorMessage?: string | null;
    completedAt?: Date | null;
  }
) {
  try {
    const now = new Date();
    const updated = await db
      .update(deepResearchJobs)
      .set({
        ...(updates.status !== undefined ? { status: updates.status } : {}),
        ...(updates.completedRunId !== undefined ? { completedRunId: updates.completedRunId } : {}),
        ...(updates.resultJson !== undefined ? { resultJson: updates.resultJson } : {}),
        ...(updates.errorMessage !== undefined ? { errorMessage: updates.errorMessage } : {}),
        ...(updates.completedAt !== undefined ? { completedAt: updates.completedAt } : {}),
        updatedAt: now,
      })
      .where(eq(deepResearchJobs.id, id))
      .returning();

    return updated[0] ?? null;
  } catch (error) {
    console.error('Database updateDeepResearchJob failed:', error);
    throw new Error('Failed to update Deep Research job.', { cause: error });
  }
}

export async function listDeepResearchJobs(uid?: string, limit = 50) {
  try {
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 200);
    if (uid) {
      return await db
        .select({
          id: deepResearchJobs.id,
          status: deepResearchJobs.status,
          resolvedPrompt: deepResearchJobs.resolvedPrompt,
          completedRunId: deepResearchJobs.completedRunId,
          errorMessage: deepResearchJobs.errorMessage,
          startedAt: deepResearchJobs.startedAt,
          updatedAt: deepResearchJobs.updatedAt,
          completedAt: deepResearchJobs.completedAt,
        })
        .from(deepResearchJobs)
        .innerJoin(users, eq(deepResearchJobs.userId, users.id))
        .where(eq(users.uid, uid))
        .orderBy(desc(deepResearchJobs.startedAt))
        .limit(safeLimit);
    }

    return await db
      .select({
        id: deepResearchJobs.id,
        status: deepResearchJobs.status,
        resolvedPrompt: deepResearchJobs.resolvedPrompt,
        completedRunId: deepResearchJobs.completedRunId,
        errorMessage: deepResearchJobs.errorMessage,
        startedAt: deepResearchJobs.startedAt,
        updatedAt: deepResearchJobs.updatedAt,
        completedAt: deepResearchJobs.completedAt,
      })
      .from(deepResearchJobs)
      .orderBy(desc(deepResearchJobs.startedAt))
      .limit(safeLimit);
  } catch (error) {
    console.error('Database listDeepResearchJobs failed:', error);
    throw new Error('Failed to list Deep Research jobs.', { cause: error });
  }
}
