/**
 * AI Doctor: a chat assistant that does GitHub work for the user.
 * The user says what they want in plain language. Gemini chooses the tools and runs them.
 * Anything destructive (delete, rename, visibility, archive, merge, delete file/branch)
 * only runs after the user presses Confirm in the chat.
 */

import { GoogleGenAI, Type, FunctionDeclaration } from '@google/genai';
import { createHash } from 'crypto';
import { createRequire } from 'module';
import type * as EsbuildTypes from 'esbuild';

// esbuild (installed with Vite) is used only to check the syntax of JavaScript and TypeScript files.
// If it is missing, that check is skipped and the rest of the server still works.
const esbuild: typeof EsbuildTypes | null = (() => {
  try {
    return createRequire(import.meta.url)('esbuild') as typeof EsbuildTypes;
  } catch {
    return null;
  }
})();
import * as ghService from './github-service.js';
import { activityStore } from './activity-store.js';
import { blockedBySettings, getPermissions } from './access.js';

// ---------- Types ----------

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  timestamp: string;
  toolInvocations?: ToolInvocation[];
  /** Files the user attached to this message (shown as file cards). */
  attachments?: Array<{ name: string; size: number }>;
}

/** A ZIP the user attached: its listing is given to the model, never its contents. */
export interface Attachment {
  name: string;
  size: number;
  detail: string;
  summary: string;
}

/** Result of a confirmed step: plain text, or text with per-step status (plans). */
export interface PlanStepStatus {
  text: string;
  status: 'done' | 'failed' | 'skipped';
}
export type RunOutput = string | { text: string; steps?: PlanStepStatus[] };

/** What a Confirm card shows. The diff lists lines removed and added, for the card's diff view. */
export interface CardInput {
  owner: string;
  title: string;
  description: string;
  confirmLabel: string;
  danger: boolean;
  diff?: { removed: string[]; added: string[] };
}

export interface ToolInvocation {
  name: string;
  args: Record<string, any>;
  result?: any;
  status: 'running' | 'success' | 'failed' | 'requires_confirmation' | 'cancelled';
}

export interface Conversation {
  id: string;
  /** Who owns this chat: a hash of the GitHub token, or 'anon' without one. Never shown to clients. */
  ownerKey: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
  /** Short log of what the AI already did in this chat, fed back into the prompt. */
  recentActions: string[];
  /** The repository the chat is focused on (last one the user tagged with @). */
  focusRepo?: string | null;
  /** Listings of the last few files attached in this chat. */
  attachmentNotes: string[];
  /** Characters of each file the model has read or written in this chat, keyed by repo, branch and path. */
  readCoverage: Record<string, number>;
}

/** Stable, non-reversible owner key derived from the GitHub token. */
export function ownerKeyOf(token?: string | null): string {
  return token ? `gh:${createHash('sha256').update(token).digest('hex')}` : 'anon';
}

// ---------- Conversations (in memory) ----------

const conversations = new Map<string, Conversation>();

/** Returns the caller's chat with this id, or creates one. Another owner's chat is never returned. */
export function getOrCreateConversation(id: string | undefined, ownerKey: string): Conversation {
  if (id) {
    const existing = conversations.get(id);
    if (existing && existing.ownerKey === ownerKey) return existing;
  }

  const newId =
    id && !conversations.has(id) ? id : `conv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const now = new Date().toISOString();
  const conv: Conversation = {
    id: newId,
    ownerKey,
    title: 'New chat',
    createdAt: now,
    updatedAt: now,
    messages: [],
    recentActions: [],
    focusRepo: null,
    readCoverage: {},
    attachmentNotes: [],
  };
  conversations.set(newId, conv);
  pruneConversations();
  return conv;
}

/** Keeps memory bounded: when there are too many chats, the least recently updated are dropped. */
const MAX_CONVERSATIONS = 200;
function pruneConversations() {
  if (conversations.size <= MAX_CONVERSATIONS) return;
  const oldestFirst = [...conversations.values()].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  for (const conv of oldestFirst.slice(0, conversations.size - MAX_CONVERSATIONS)) conversations.delete(conv.id);
}

/**
 * "Make it private" with no repository named: list the user's recent repositories as tappable choices.
 * Each choice is a complete command, so tapping it runs the normal Confirm flow. No AI call is made.
 */
async function repoChoiceFor(conv: Conversation, text: string, mentions: string[], token: string | undefined): Promise<ChatMessage | null> {
  if (!token || mentions.length || conv.focusRepo || text.length > 120) return null;
  const t = text.trim();
  const mentionsRepo = /\b(repo|repository|it|this)\b/i.test(t);
  let verb: ((full: string) => string) | null = null;

  const visibility = t.match(/\b(private|public)\b/i);
  if (/^(make|set|change|switch|turn)\b/i.test(t) && visibility && mentionsRepo && !(/\bprivate\b/i.test(t) && /\bpublic\b/i.test(t))) {
    const word = visibility[1].toLowerCase();
    verb = (full) => `Make @${full} ${word}`;
  } else if (/^(un)?archive\b/i.test(t)) {
    const undo = /^unarchive/i.test(t);
    verb = (full) => `${undo ? 'Unarchive' : 'Archive'} @${full}`;
  } else if (/^(un)?star\b/i.test(t)) {
    const undo = /^unstar/i.test(t);
    verb = (full) => `${undo ? 'Unstar' : 'Star'} @${full}`;
  } else if (/^delete\b/i.test(t) && /\b(repo|repository)\b/i.test(t) && !/\b(branch|file)s?\b/i.test(t)) {
    verb = (full) => `Delete @${full}`;
  }
  if (!verb) return null;

  let repos: Array<{ full_name: string }>;
  try {
    repos = await ghService.listUserRepositories(token, { perPage: 6 });
  } catch {
    return null;
  }
  if (!repos.length) return null;

  const make = verb;
  const options = repos.slice(0, 6).map((r) => make(r.full_name));
  const question = 'Which repository?';
  const reply: ChatMessage = {
    id: `msg-${Date.now()}-ai`,
    role: 'assistant',
    content: question,
    timestamp: new Date().toISOString(),
    toolInvocations: [{ name: 'ask_choice', args: { question, options }, result: { shown: true, options }, status: 'success' }],
  };
  pushMessage(conv, reply);
  return reply;
}

/** The caller's chat with this id, or null. Never creates or exposes another owner's chat. */
export function getConversation(id: string, ownerKey: string): Conversation | null {
  const conv = conversations.get(id);
  return conv && conv.ownerKey === ownerKey ? conv : null;
}

export function listConversations(ownerKey: string): Array<{ id: string; title: string; updatedAt: string; messageCount: number }> {
  return Array.from(conversations.values())
    .filter((c) => c.ownerKey === ownerKey)
    .map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, messageCount: c.messages.length }))
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
}

/** Sets or clears the repo a chat is focused on. */
export function setFocusRepo(id: string, repo: string | null, ownerKey: string): boolean {
  const conv = getConversation(id, ownerKey);
  if (!conv) return false;
  conv.focusRepo = repo;
  conv.updatedAt = new Date().toISOString();
  return true;
}

/** Pulls owner/repo references the user tagged with @ (e.g. @octocat/hello-world). */
function parseRepoMentions(text: string): string[] {
  const found = [...text.matchAll(/(?:^|\s)@([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)/g)].map((m) => m[1]);
  return [...new Set(found)];
}

export function renameConversation(id: string, newTitle: string, ownerKey: string): boolean {
  const conv = getConversation(id, ownerKey);
  if (!conv) return false;
  conv.title = newTitle;
  conv.updatedAt = new Date().toISOString();
  return true;
}

export function deleteConversation(id: string, ownerKey: string): boolean {
  if (!getConversation(id, ownerKey)) return false;
  return conversations.delete(id);
}

function pushMessage(conv: Conversation, msg: ChatMessage) {
  conv.messages.push(msg);
  conv.updatedAt = msg.timestamp;
}

// ---------- Pending actions (waiting for a Confirm click) ----------

interface PendingAction {
  id: string;
  ownerKey: string;
  owner: string;
  title: string;
  description: string;
  confirmLabel: string;
  danger: boolean;
  diff?: CardInput['diff'];
  conversationId: string;
  createdAt: number;
  run: (token: string) => Promise<RunOutput>;
}

const pendingActions = new Map<string, PendingAction>();
const ACTION_TTL_MS = 30 * 60 * 1000;

function prunePendingActions() {
  const now = Date.now();
  for (const [id, a] of pendingActions) {
    if (now - a.createdAt > ACTION_TTL_MS) pendingActions.delete(id);
  }
}

/** Stores a destructive step and returns the card the user must confirm. */
function requireConfirmation(
  conv: Conversation,
  toolName: string,
  args: Record<string, any>,
  card: CardInput,
  run: (token: string) => Promise<RunOutput>
): ToolInvocation {
  prunePendingActions();
  const action: PendingAction = {
    ...card,
    id: `act-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ownerKey: conv.ownerKey,
    conversationId: conv.id,
    createdAt: Date.now(),
    run,
  };
  pendingActions.set(action.id, action);
  return {
    name: toolName,
    args,
    status: 'requires_confirmation',
    result: {
      action: {
        id: action.id,
        title: action.title,
        description: action.description,
        confirmLabel: action.confirmLabel,
        danger: action.danger,
        ...(action.diff ? { diff: action.diff } : {}),
      },
    },
  };
}

function findInvocation(conv: Conversation, actionId: string): ToolInvocation | null {
  for (const msg of conv.messages) {
    const inv = msg.toolInvocations?.find((t) => t.result?.action?.id === actionId);
    if (inv) return inv;
  }
  return null;
}

/** Called by the Confirm button. Runs the destructive step only after an explicit click. */
export async function confirmPendingAction(actionId: string, token: string | undefined): Promise<ChatMessage> {
  prunePendingActions();
  const action = pendingActions.get(actionId);
  if (!action) throw Object.assign(new Error('This action expired. Please ask again.'), { status: 404 });
  if (!token) throw Object.assign(new Error('Connect your GitHub account first.'), { status: 401 });
  if (action.ownerKey !== ownerKeyOf(token)) {
    throw Object.assign(new Error('This action belongs to another account.'), { status: 403 });
  }

  pendingActions.delete(actionId);
  const conv = conversations.get(action.conversationId);
  const inv = conv ? findInvocation(conv, actionId) : null;

  let content: string;
  let steps: PlanStepStatus[] | undefined;
  let status: 'success' | 'failed' = 'success';
  try {
    const out = await action.run(token);
    if (typeof out === 'string') content = out;
    else {
      content = out.text;
      steps = out.steps;
    }
  } catch (err: any) {
    status = 'failed';
    content = `Could not complete this: ${err.message || 'GitHub request failed'}.`;
  }

  if (inv) {
    inv.status = status;
    inv.result = { ...inv.result, done: true, ...(steps ? { steps } : {}) };
  }
  const reply: ChatMessage = { id: `msg-${Date.now()}-ai`, role: 'assistant', content, timestamp: new Date().toISOString() };
  if (conv) {
    pushMessage(conv, reply);
    conv.recentActions.push(`${action.title} (${action.owner}): ${status}`);
  }
  return reply;
}

/** Called by the Cancel button. */
export function cancelPendingAction(actionId: string, token: string | undefined): boolean {
  const action = pendingActions.get(actionId);
  if (!action || action.ownerKey !== ownerKeyOf(token)) return false;
  pendingActions.delete(actionId);
  const conv = conversations.get(action.conversationId);
  const inv = conv && findInvocation(conv, actionId);
  if (inv) {
    inv.status = 'cancelled';
    inv.result = { ...inv.result, done: true };
  }
  return true;
}

// ---------- Gemini key rotation ----------
// GEMINI_API_KEY_1, GEMINI_API_KEY_2, ... (numeric order), GEMINI_API_KEYS pool, or GEMINI_API_KEY.

const keyCooldownUntil = new Map<string, number>();
// Quota limits are per model: a key that is out of quota on one model can still serve another.
const quotaCooldownUntil = new Map<string, number>();
let keyCursor = 0;

function getGeminiKeys(): string[] {
  const numbered = Object.entries(process.env)
    .filter(([name, value]) => /^GEMINI_API_KEY_\d+$/.test(name) && !!value?.trim())
    .sort(([a], [b]) => Number(a.match(/\d+$/)?.[0]) - Number(b.match(/\d+$/)?.[0]))
    .map(([, value]) => value!.trim());
  const pooled = (process.env.GEMINI_API_KEYS || '')
    .split(/[\s,;]+/).map((key) => key.trim().replace(/^["'`]+|["'`]+$/g, '')).filter(Boolean);
  const single = process.env.GEMINI_API_KEY?.trim();
  return [...new Set([...numbered, ...pooled, ...(single ? [single] : [])])];
}

function errorStatus(err: any): number {
  return Number(err?.status || err?.code || err?.error?.code || 0);
}

function isQuotaError(err: any): boolean {
  const msg = String(err?.message || err?.error?.message || '');
  return errorStatus(err) === 429 || /RESOURCE_EXHAUSTED|quota|rate.?limit|429/i.test(msg);
}

function cooldownFor(err: any): number {
  const msg = String(err?.message || '');
  if (/per.?day|daily/i.test(msg)) return 60 * 60 * 1000;
  if (isQuotaError(err)) return 60 * 1000;
  return 20 * 1000;
}

const GEMINI_TIMEOUT_MS = 45_000; // a stuck request moves on to the next key instead of hanging
const RETIRED_MODEL = /gemini-2\.5-flash-lite/i; // Google returns 404 for this model now
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const FALLBACK_MODELS = (process.env.GEMINI_FALLBACK_MODELS || 'gemini-3.1-flash-lite')
  .split(/[\s,;]+/).map((model) => model.trim()).filter((model) => Boolean(model) && !RETIRED_MODEL.test(model));

function modelSequence(): string[] {
  return [...new Set([GEMINI_MODEL, ...FALLBACK_MODELS])].filter((model) => !RETIRED_MODEL.test(model));
}

/**
 * Try every configured key/model combination, rotating keys on key-specific errors
 * and falling back to another stable model when Gemini is temporarily overloaded.
 */
async function callGemini<T>(run: (ai: GoogleGenAI, model: string) => Promise<T>): Promise<T> {
  const keys = getGeminiKeys();
  if (!keys.length) throw Object.assign(new Error('NO_GEMINI_KEY'), { code: 'NO_GEMINI_KEY' });

  let lastErr: any = null;
  const now = Date.now();
  let attempted = 0;

  for (const model of modelSequence()) {
    for (let offset = 0; offset < keys.length; offset++) {
      const idx = (keyCursor + offset) % keys.length;
      const key = keys[idx];
      if ((keyCooldownUntil.get(key) || 0) > now || (quotaCooldownUntil.get(`${model}|${key}`) || 0) > now) continue;
      attempted++;
      try {
        const result = await run(new GoogleGenAI({ apiKey: key, httpOptions: { timeout: GEMINI_TIMEOUT_MS } }), model);
        keyCursor = (idx + 1) % keys.length;
        keyCooldownUntil.delete(key);
        return result;
      } catch (err: any) {
        if (err?.code === 'STREAM_BROKEN') throw err;
        lastErr = err;
        const status = errorStatus(err);
        const message = String(err?.message || err?.error?.message || '');
        // Per-key errors: quota and invalid credentials.
        if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(message)) {
          quotaCooldownUntil.set(`${model}|${key}`, Date.now() + cooldownFor(err));
        } else if (status === 401 || status === 403 || /API key|permission|unauthorized|forbidden/i.test(message)) {
          keyCooldownUntil.set(key, Date.now() + 10 * 60 * 1000);
        } else if (!status && /ECONNRESET|ETIMEDOUT|fetch failed|network/i.test(message)) {
          keyCooldownUntil.set(key, Date.now() + 15 * 1000);
        }
        // A 5xx is model-wide pressure, not a bad key: skip the other keys for this model.
        if (status >= 500 && status !== 501) break;
      }
    }
  }

  if (attempted === 0) {
    throw Object.assign(new Error('ALL_KEYS_COOLDOWN'), { code: 'ALL_KEYS_COOLDOWN' });
  }
  throw lastErr || Object.assign(new Error('ALL_KEYS_FAILED'), { code: 'ALL_KEYS_FAILED' });
}


// ---------- Tool declarations ----------

const str = (description: string) => ({ type: Type.STRING, description });
const bool = (description: string) => ({ type: Type.BOOLEAN, description });
const int = (description: string) => ({ type: Type.INTEGER, description });
const strList = (description: string) => ({ type: Type.ARRAY, items: { type: Type.STRING }, description });

const OWNER = str('Owner. Empty means the connected account.');
const REPO = str('Repository name.');

const decl = (name: string, description: string, properties: Record<string, any> = {}, required: string[] = []): FunctionDeclaration => ({
  name,
  description: description.split(/(?<=\.)\s/)[0].replace(/\.$/, ''),
  parameters: { type: Type.OBJECT, properties, required },
});

const tools: FunctionDeclaration[] = [
  // Account
  decl('get_account', 'Get the connected GitHub account: login, name, bio, plan, and repository counts.'),
  decl('update_profile', 'Update the account profile fields. Empty string clears a field.', {
    name: str('Display name'),
    bio: str('Short bio'),
    company: str('Company'),
    location: str('Location'),
    blog: str('Website URL'),
    twitter_username: str('X/Twitter username without @'),
  }),

  // Repositories
  decl('list_repositories', "List the connected account's repositories, most recently updated first.", {
    limit: int('How many to return, 1 to 50. Default 15.'),
  }),
  decl('get_repository_details', 'Get full details of one repository: description, visibility, default branch, topics, settings, and URL.', {
    owner: OWNER,
    repo: REPO,
  }, ['repo']),
  decl('create_repository', 'Create a new repository on the connected account. Names keep capitals and turn spaces into dashes.', {
    name: str('Repository name'),
    description: str('Short description'),
    is_private: bool('Private repository. Defaults to private.'),
    auto_init: bool('Create with a README. Defaults to true.'),
    gitignore_template: str('Optional .gitignore template, for example Node or Python'),
    license_template: str('Optional license key, for example mit or apache-2.0'),
  }, ['name']),
  decl('update_repository_settings', 'Change repo settings such as description, homepage, default branch, features, merge options. Not rename, visibility, or archive.', {
    owner: OWNER,
    repo: REPO,
    description: str('Description'),
    homepage: str('Homepage URL'),
    default_branch: str('Default branch name'),
    has_issues: bool('Enable issues'),
    has_wiki: bool('Enable wiki'),
    has_discussions: bool('Enable discussions'),
    has_projects: bool('Enable projects'),
    is_template: bool('Mark as a template repository'),
    allow_squash_merge: bool('Allow squash merging'),
    allow_merge_commit: bool('Allow merge commits'),
    allow_rebase_merge: bool('Allow rebase merging'),
    delete_branch_on_merge: bool('Delete head branches after merge'),
  }, ['repo']),
  decl('set_repository_topics', 'Replace the topics (tags) of a repository. Topics are lowercase words with dashes.', {
    owner: OWNER,
    repo: REPO,
    topics: strList('The complete list of topics'),
  }, ['repo', 'topics']),
  decl('star_repository', 'Star or unstar a repository for the connected account.', {
    owner: OWNER,
    repo: REPO,
    starred: bool('true to star, false to unstar'),
  }, ['repo', 'starred']),
  decl('rename_repository', 'Rename a repository. The user must press Confirm.', {
    owner: OWNER,
    repo: REPO,
    new_name: str('New repository name'),
  }, ['repo', 'new_name']),
  decl('update_visibility', 'Make a repository private or public. The user must press Confirm.', {
    owner: OWNER,
    repo: REPO,
    is_private: bool('true for private, false for public'),
  }, ['repo', 'is_private']),
  decl('set_archived', 'Archive or unarchive a repository. The user must press Confirm.', {
    owner: OWNER,
    repo: REPO,
    archived: bool('true to archive, false to unarchive'),
  }, ['repo', 'archived']),
  decl('delete_repository', 'Permanently delete one repository. The user must press Confirm. Only ever one repository per request.', {
    owner: OWNER,
    repo: REPO,
  }, ['repo']),

  // Branches and commits
  decl('list_branches', 'List branches of a repository.', { owner: OWNER, repo: REPO }, ['repo']),
  decl('create_branch', 'Create a branch from another branch (default: the default branch).', {
    owner: OWNER,
    repo: REPO,
    branch: str('New branch name'),
    from_branch: str('Branch to start from'),
  }, ['repo', 'branch']),
  decl('delete_branch', 'Delete a branch. The user must press Confirm.', {
    owner: OWNER,
    repo: REPO,
    branch: str('Branch name'),
  }, ['repo', 'branch']),
  decl('list_commits', 'List recent commits on a branch.', {
    owner: OWNER,
    repo: REPO,
    branch: str('Branch name, default branch if empty'),
    limit: int('How many, 1 to 50. Default 10.'),
  }, ['repo']),

  // Issues
  decl('list_issues', 'List issues of a repository.', {
    owner: OWNER,
    repo: REPO,
    state: str('open, closed, or all. Default open.'),
    limit: int('How many, 1 to 50. Default 20.'),
  }, ['repo']),
  decl('create_issue', 'Open a new issue.', {
    owner: OWNER,
    repo: REPO,
    title: str('Issue title'),
    body: str('Issue body in Markdown'),
    labels: strList('Label names'),
    assignees: strList('GitHub usernames'),
  }, ['repo', 'title']),
  decl('update_issue', 'Change an issue: title, body, open/closed state, labels, or assignees.', {
    owner: OWNER,
    repo: REPO,
    number: int('Issue number'),
    title: str('New title'),
    body: str('New body'),
    state: str('open or closed'),
    labels: strList('Replacement label list'),
    assignees: strList('Replacement assignee list'),
  }, ['repo', 'number']),
  decl('comment_on_issue', 'Add a comment to an issue or pull request.', {
    owner: OWNER,
    repo: REPO,
    number: int('Issue or pull request number'),
    body: str('Comment in Markdown'),
  }, ['repo', 'number', 'body']),

  // Pull requests
  decl('list_pull_requests', 'List pull requests of a repository.', {
    owner: OWNER,
    repo: REPO,
    state: str('open, closed, or all. Default open.'),
    limit: int('How many, 1 to 50. Default 20.'),
  }, ['repo']),
  decl('create_pull_request', 'Open a pull request from one branch into another.', {
    owner: OWNER,
    repo: REPO,
    title: str('Title'),
    head: str('Branch with the changes'),
    base: str('Branch to merge into'),
    body: str('Description in Markdown'),
    draft: bool('Open as a draft'),
  }, ['repo', 'title', 'head', 'base']),
  decl('merge_pull_request', 'Merge a pull request. The user must press Confirm.', {
    owner: OWNER,
    repo: REPO,
    number: int('Pull request number'),
    merge_method: str('merge, squash, or rebase. Default merge.'),
  }, ['repo', 'number']),

  // Releases
  decl('create_release', 'Publish a release with a tag.', {
    owner: OWNER,
    repo: REPO,
    tag_name: str('Tag, for example v1.0.0'),
    name: str('Release title'),
    body: str('Release notes in Markdown'),
    target_commitish: str('Branch or commit to tag. Default branch if empty.'),
    draft: bool('Save as draft'),
    prerelease: bool('Mark as pre-release'),
  }, ['repo', 'tag_name']),

  // Files
  decl('list_files', 'List files and folders at a path in a repository.', {
    owner: OWNER,
    repo: REPO,
    path: str('Folder path, empty for the root'),
    branch: str('Branch name'),
  }, ['repo']),
  decl('read_file', 'Read a text file, 8000 characters per call. Pass offset to continue from next_offset.', {
    owner: OWNER,
    repo: REPO,
    file_path: str('Path of the file'),
    branch: str('Branch name'),
    offset: int('Character position to start from. Default 0.'),
  }, ['repo', 'file_path']),
  decl('write_file', 'Create a file, or replace an existing file, with a commit. The user must press Confirm first.', {
    owner: OWNER,
    repo: REPO,
    file_path: str('Path of the file'),
    content: str('Full new content of the file'),
    commit_message: str('Commit message'),
    branch: str('Branch name, default branch if empty'),
  }, ['repo', 'file_path', 'content', 'commit_message']),
  decl('delete_file', 'Delete a file with a commit. The user must press Confirm.', {
    owner: OWNER,
    repo: REPO,
    file_path: str('Path of the file'),
    commit_message: str('Commit message'),
    branch: str('Branch name'),
  }, ['repo', 'file_path', 'commit_message']),

  // Ignore rules
  decl('add_gitignore', 'Add a .gitignore from a GitHub template. Fails if one exists. The user must press Confirm.', {
    owner: OWNER,
    repo: REPO,
    template: str('GitHub template name, for example Node, Python, Go, or Java'),
    branch: str('Branch name, default branch if empty'),
  }, ['repo', 'template']),

  decl('edit_file', 'Replace one exact snippet in an existing file, then commit. old_text must match exactly and appear once. The user must press Confirm.', {
    owner: OWNER,
    repo: REPO,
    file_path: str('Path of the file'),
    old_text: str('Exact existing text to replace, including indentation. Copy it from read_file.'),
    new_text: str('Replacement text'),
    commit_message: str('Commit message'),
    branch: str('Branch name, default branch if empty'),
  }, ['repo', 'file_path', 'old_text', 'new_text', 'commit_message']),
  decl('search_code', 'Search the code of one repository for text and return the matching file paths.', {
    owner: OWNER,
    repo: REPO,
    query: str('Text or identifier to search for'),
  }, ['repo', 'query']),
  decl('fork_repository', 'Fork a repository into the connected account.', {
    owner: OWNER,
    repo: REPO,
  }, ['repo']),
  decl('run_plan', 'Run up to 6 related changes in order with one Confirm. Steps: create_repository, write_file, edit_file, add_gitignore, delete_file, update_visibility, set_archived, rename_repository.', {
    steps_json: str('JSON array of steps. Each step is {"tool": "<tool name>", "args": {...}} with the same args as that tool.'),
  }, ['steps_json']),
  decl('ask_choice', 'Show 2 to 6 tappable choices when a request is unclear, such as which repository.', {
    question: str('Short question'),
    options: strList('Choice labels, 2 to 6'),
  }, ['question', 'options']),
  decl('list_releases', 'List releases, newest first.', {
    owner: OWNER, repo: REPO, limit: int('How many, 1 to 30. Default 10.'),
  }, ['repo']),
  decl('compare_branches', 'Show commits ahead and behind between two branches, and the changed files.', {
    owner: OWNER, repo: REPO, base: str('Base branch'), head: str('Branch to compare'),
  }, ['repo', 'base', 'head']),
  decl('get_pull_request', 'Get one pull request: state, branches, author, size, and URL.', {
    owner: OWNER, repo: REPO, number: int('Pull request number'),
  }, ['repo', 'number']),
  decl('list_workflow_runs', 'List recent GitHub Actions runs, to check whether CI passed.', {
    owner: OWNER, repo: REPO, limit: int('How many, 1 to 20. Default 10.'),
  }, ['repo']),
  decl('get_languages', 'Get the languages used in a repository, with percentages.', {
    owner: OWNER, repo: REPO,
  }, ['repo']),
  decl('list_labels', 'List the labels of a repository.', {
    owner: OWNER, repo: REPO,
  }, ['repo']),
  decl('create_label', 'Create a label. The user must press Confirm.', {
    owner: OWNER, repo: REPO,
    name: str('Label name'),
    color: str('Hex color without #, for example d73a4a'),
    description: str('Short description'),
  }, ['repo', 'name', 'color']),
];

// ---------- Tool narrowing ----------
// Every tool definition is sent on every model call, so each message gets only the tools it needs:
// the core set plus the groups its wording points to. A message that matches no group gets a small fallback.
// ---------- Tool gating (keeps every model call small) ----------

/** Tools that only read GitHub. They are always offered. */
const READ_TOOL_NAMES = new Set([
  'get_account', 'list_repositories', 'get_repository_details', 'list_branches', 'list_commits',
  'list_issues', 'list_pull_requests', 'get_pull_request', 'list_files', 'read_file', 'search_code',
  'list_releases', 'compare_branches', 'list_workflow_runs', 'get_languages', 'list_labels',
  'ask_choice',
]);

/** Words that mean the user wants a change, or refer back to something to change. */
const WRITE_INTENT = /\b(edit|fix|write|update|change|modify|rewrite|create|add|delete|remove|rename|push|upload|commit|save|replace|insert|append|correct|improve|refactor|implement|make|set|put|move|merge|close|reopen|comment|label|star|fork|release|tag|branch|publish|sync|apply|retry|overwrite|restore|revert|undo|build|deploy|configure|enable|disable|settings?|visibility|private|public|archive|transfer|invite|topics?|readme|gitignore|workflow|plan|again|yes|confirm|proceed|go ahead|do it|same|another|other|that|those|them|it|previous|last|above|these|ok|okay|sure)\b/i;

/** Tools grouped by topic. A message gets only the groups it talks about. */
const TOOL_GROUPS: Array<{ match: RegExp; tools: string[] }> = [
  { match: /\b(profile|bio|twitter|company|location|website|blog)\b/i, tools: ['update_profile'] },
  {
    match: /\b(repo|repos|repositories|repository|visib\w*|private|public|archive\w*|rename|fork|star|unstar|topics?|homepage|settings?|delete|create|new|template|transfer)\b/i,
    tools: ['list_repositories', 'get_repository_details', 'create_repository', 'update_repository_settings', 'set_repository_topics', 'star_repository', 'rename_repository', 'update_visibility', 'set_archived', 'delete_repository', 'fork_repository'],
  },
  {
    match: /\b(branch|branches|commit|commits|compare|ahead|behind|merge)\b/i,
    tools: ['list_branches', 'create_branch', 'delete_branch', 'list_commits', 'compare_branches', 'merge_pull_request'],
  },
  {
    match: /\b(issue|issues|pull|pr|prs|comment|comments|label|labels|assign\w*)\b/i,
    tools: ['list_issues', 'create_issue', 'update_issue', 'comment_on_issue', 'list_pull_requests', 'create_pull_request', 'get_pull_request', 'merge_pull_request', 'list_labels', 'create_label'],
  },
  {
    match: /\b(release|releases|tag|publish|ci|actions|workflow|workflows|build|checks?)\b/i,
    tools: ['list_releases', 'create_release', 'list_workflow_runs'],
  },
  {
    match: /\b(file|files|folder|folders|code|readme|read|open|show|find|search|edit|fix|write|change|update|modify|gitignore|plan|language|languages|error|errors|bug|syntax|broken|wrong|problem|script|py|js|ts|html|css)\b/i,
    tools: ['list_files', 'read_file', 'write_file', 'edit_file', 'delete_file', 'add_gitignore', 'search_code', 'run_plan', 'get_languages'],
  },
];

/** Always sent: small, and needed for account checks and clarifying questions. */
const ALWAYS_TOOLS = new Set(['get_account', 'ask_choice']);

/**
 * Chooses which tools to send with this message. A message gets the tool groups it mentions,
 * plus the groups used in the last few messages, so follow-ups like "make it private" still work.
 * A message that matches no group gets every tool, as before.
 * Write tools are sent only when the message asks for a change, is a very short follow-up,
 * or the last few messages used a write tool.
 */
export function toolsFor(message: string, conv: Conversation): FunctionDeclaration[] {
  const words = message.trim().split(/\s+/).filter(Boolean).length;
  const recent = conv.messages.slice(-4).flatMap((m) => (m.toolInvocations || []).map((t) => t.name ?? ''));
  const recentWrite = recent.some((name) => !READ_TOOL_NAMES.has(name));

  const named = new Set<string>(ALWAYS_TOOLS);
  let matched = false;
  for (const group of TOOL_GROUPS) {
    const used = group.tools.some((name) => recent.includes(name));
    if (group.match.test(message) || used) {
      matched = true;
      group.tools.forEach((name) => named.add(name));
    }
  }

  const wantsWrite = WRITE_INTENT.test(message) || words <= 2 || recentWrite;
  return tools.filter((t) => {
    const name = t.name ?? '';
    if (!wantsWrite && !READ_TOOL_NAMES.has(name)) return false;
    return matched ? named.has(name) : true;
  });
}

// ---------- System prompt with account awareness ----------

async function buildSystemPrompt(token: string | undefined, conv: Conversation, mentions: string[]): Promise<string> {
  let accountBlock: string;
  if (!token) {
    accountBlock = 'GitHub: NOT connected. GitHub tools will fail. If the user asks for GitHub work, tell them to connect GitHub in the top bar.';
  } else {
    try {
      const a = await ghService.getAccount(token);
      accountBlock = [
        `Connected account: @${a.login}${a.name ? ` (${a.name})` : ''}.`,
        `Bio: ${a.bio || 'none'}. Company: ${a.company || 'none'}. Location: ${a.location || 'none'}.`,
        `Public repos: ${a.public_repos}. Private repos: ${a.owned_private_repos ?? 'unknown'}. Plan: ${a.plan || 'unknown'}.`,
        `Profile: ${a.html_url}. Account created: ${a.created_at.slice(0, 10)}.`,
        `"Me", "my", and "I" always mean @${a.login}. Use this login as the owner for every repository tool unless the user names another owner.`,
      ].join('\n');
    } catch (err: any) {
      accountBlock = `GitHub token problem: ${err.message}. Tell the user to reconnect GitHub.`;
    }
  }

  const focusBlock = conv.focusRepo
    ? `Focus repository for this chat: ${conv.focusRepo}. When the user says "it", "this repo", or "the repo" without naming one, they mean this one.`
    : 'Focus repository for this chat: none.';
  const mentionBlock = mentions.length
    ? `The user tagged these repositories with @ in their latest message: ${mentions.join(', ')}. Treat them as the exact target. Do not guess other repositories.`
    : '';

  const recent = conv.recentActions.slice(-6);
  const recentBlock = recent.length ? recent.map((a) => `- ${a}`).join('\n') : 'None yet.';

  const fileBlock = conv.attachmentNotes.length
    ? `Files attached in this chat. You know only their listings, not their contents; say so if asked what is inside:\n${conv.attachmentNotes.join('\n')}`
    : '';

  return `You are AI Doctor, the GitHub assistant in Zip2Repo. Be complete, clear, and professional.
Do not introduce yourself or name Zip2Repo unless asked who you are. If asked which model or company runs you, say you cannot share that. Never deny being an AI.

Now: ${new Date().toISOString()}
${accountBlock}
${focusBlock}
${mentionBlock}
${fileBlock}
Recent actions:
${recentBlock}

Rules:
- Do the work with tools. Never tell the user to do it on GitHub.
- Read a file before changing it. Prefer edit_file for small changes. Use run_plan for several related changes.
- Every change to GitHub (create, edit, delete, star, comment, merge, labels, settings, releases, forks) shows a Confirm card. Only reads run without Confirm. Say in one short sentence what you prepared. Never say something changed before Confirm.
- To find a problem in a file, first use search_code if the file path is unknown. Then use read_file on that file, starting at the offset that matches the problem. Read a whole file only when the user asks for it or you must change most of it. read_file returns next_offset: use it to continue. Earlier reads in this chat may be shortened to a note; read again if you need the exact text.
- Several matching repos or an unclear target: call ask_choice with the options.
- Name taken: say so and suggest another name.
- Delete at most one repository per request.
- Code requests (write, explain, or fix a snippet): answer in the chat with a fenced code block. Use repo tools only when the user asks to save, add, or commit it.
- Never say you did or will do something unless a tool did it in this reply.
- Replies are complete sentences in a professional tone, usually two to six sentences. A one-word reply such as Done is never acceptable: name what changed and link it.
- A tool result with status failed means the action did not happen. Say so plainly, give the reason from the error text, and say what you will do next.
- Say that something changed or was saved only when a tool result confirms it. Never claim success after a failure.
- When a write fails because the file was not fully read, read the rest of the file with read_file, then retry the same change in this reply.
- When the user asks what went wrong, explain the most recent failed tool result from this chat using its error text.
- Report GitHub results accurately, with URLs. Lists only for repos, issues, files, branches, releases, and labels.`;
}

// ---------- Tool execution ----------

type ToolOutcome = { result: any; status: ToolInvocation['status']; pending?: ToolInvocation };

const ok = (result: any): ToolOutcome => ({ result, status: 'success' });
const fail = (message: string): ToolOutcome => ({ result: { error: message }, status: 'failed' });

/** Turns a user-given name into a valid GitHub repo name, keeping its capitals. */
function toRepoName(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
}

function splitRepo(args: Record<string, any>, defaultOwner: string): { owner: string; repo: string } {
  let owner = args.owner ? String(args.owner).trim() : '';
  let repo = String(args.repo || '').trim();
  if (repo.includes('/')) {
    const [o, r] = repo.split('/');
    owner = owner || o;
    repo = r;
  }
  return { owner: owner || defaultOwner, repo };
}

function logAction(title: string, description: string, status: 'success' | 'warning' = 'success') {
  activityStore.logActivity({ type: 'ai_action', title, description, status });
}

/** Turns a GitHub API failure into the fix the user needs, instead of a bare status message. */
function explainGitHubError(err: any, toolName: string): string {
  const message = String(err?.message || 'Tool failed');
  if (!(err instanceof ghService.GitHubApiError)) return message;
  if (/rate limit|abuse/i.test(message)) return 'GitHub is rate limiting requests right now. Wait a minute, then ask again.';
  if (err.status === 401) return `GitHub rejected the token (${message}). Reconnect GitHub in the top bar with a valid token.`;
  if (err.status === 403) return `GitHub refused this ${toolName.replace(/_/g, ' ')} (${message}). The token needs write access: a classic token needs the "repo" scope, and a fine-grained token needs Contents and Administration set to Read and write for this repository. Update the token in the top bar, then ask again.`;
  if (err.status === 404) return `GitHub could not find that repository or file (${message}). Check the owner and name, and that the token can access it.`;
  return message;
}

async function executeTool(name: string, args: Record<string, any>, token: string | undefined, conv: Conversation): Promise<ToolOutcome> {
  if (!token) return fail('GitHub is not connected. Ask the user to connect GitHub in the top bar.');

  const blocked = blockedBySettings(name, getPermissions(ownerKeyOf(token)));
  if (blocked) return fail(blocked);

  try {
    const me = await ghService.getAccount(token);
    const target = () => splitRepo(args, me.login);
    const need = (value: unknown, label: string): string => {
      if (value === undefined || value === null || value === '') throw new Error(`Missing ${label}.`);
      return String(value);
    };

    switch (name) {
      // ----- Account -----
      case 'get_account':
        return ok(me);

      case 'update_profile': {
        const fields: Record<string, unknown> = {};
        for (const key of ['name', 'bio', 'company', 'location', 'blog', 'twitter_username']) {
          if (args[key] !== undefined) fields[key] = args[key];
        }
        if (!Object.keys(fields).length) return fail('Nothing to change.');
        return pendingOutcome(conv, name, args, {
          owner: me.login,
          title: 'Update profile',
          description: `Change ${Object.keys(fields).join(', ')} on your profile (@${me.login}).`,
          confirmLabel: 'Update profile',
          danger: false,
        }, async (t) => {
          await ghService.updateProfile(t, fields);
          logAction('Updated profile', `@${me.login}: ${Object.keys(fields).join(', ')}`);
          return `Updated your profile (**@${me.login}**).`;
        });
      }

      // ----- Repositories -----
      case 'list_repositories': {
        const repos = await ghService.listUserRepositories(token, { perPage: Math.min(Number(args.limit) || 15, 50) });
        return ok({
          count: repos.length,
          repositories: repos.map((r) => ({
            name: r.name,
            private: r.private,
            description: r.description,
            default_branch: r.default_branch,
            url: r.html_url,
          })),
        });
      }

      case 'get_repository_details': {
        const { owner, repo } = target();
        need(repo, 'repository name');
        const r = await ghService.getRepositoryFull(token, owner, repo);
        return ok({
          full_name: r.full_name,
          description: r.description,
          private: r.private,
          archived: r.archived,
          default_branch: r.default_branch,
          topics: r.topics || [],
          homepage: r.homepage,
          has_issues: r.has_issues,
          has_wiki: r.has_wiki,
          url: r.html_url,
        });
      }

      case 'create_repository': {
        const repoName = toRepoName(need(args.name, 'repository name'));
        if (!repoName) return fail('That name has no valid characters. Ask for another name.');
        const isPrivate = args.is_private ?? true;
        return pendingOutcome(conv, name, args, {
          owner: me.login,
          title: 'Create repository',
          description: `Create ${me.login}/${repoName}, ${isPrivate ? 'private' : 'public'}.${args.description ? ` Description: "${String(args.description).slice(0, 120)}".` : ''}`,
          confirmLabel: 'Create repository',
          danger: false,
        }, async (t) => {
          let r: any;
          try {
            r = await ghService.createRepository(t, {
              name: repoName,
              description: args.description,
              isPrivate,
              autoInit: args.auto_init ?? true,
              gitignoreTemplate: args.gitignore_template,
              licenseTemplate: args.license_template,
            });
          } catch (err: any) {
            if (/already exists/i.test(err?.message || '')) {
              return `A repository named **${repoName}** already exists. Choose another name, such as ${repoName}-2.`;
            }
            throw err;
          }
          logAction(`Created ${r.full_name}`, 'Created via AI Doctor.');
          return `Created **${r.full_name}** (${r.private ? 'private' : 'public'}). ${r.html_url}`;
        });
      }

      case 'update_repository_settings': {
        const { owner, repo } = target();
        const allowed = ['description', 'homepage', 'default_branch', 'has_issues', 'has_wiki', 'has_discussions', 'has_projects',
          'is_template', 'allow_squash_merge', 'allow_merge_commit', 'allow_rebase_merge', 'delete_branch_on_merge'];
        const patch: Record<string, unknown> = {};
        for (const key of allowed) if (args[key] !== undefined) patch[key] = args[key];
        if (!Object.keys(patch).length) return fail('Nothing to change.');
        return pendingOutcome(conv, name, args, {
          owner,
          title: 'Change repository settings',
          description: `Change ${Object.keys(patch).join(', ')} on ${owner}/${repo}.`,
          confirmLabel: 'Save settings',
          danger: false,
        }, async (t) => {
          const r = await ghService.updateRepository(t, owner, repo, patch);
          logAction(`Updated ${r.full_name}`, `Changed: ${Object.keys(patch).join(', ')}`);
          return `Updated the settings of **${r.full_name}**.`;
        });
      }

      case 'set_repository_topics': {
        const { owner, repo } = target();
        const names = (args.topics || []).map((t: string) => String(t).trim().toLowerCase().replace(/\s+/g, '-')).filter(Boolean);
        return pendingOutcome(conv, name, args, {
          owner,
          title: 'Set topics',
          description: `Set the topics of ${owner}/${repo} to ${names.join(', ') || 'none'}.`,
          confirmLabel: 'Set topics',
          danger: false,
        }, async (t) => {
          const saved = await ghService.setRepositoryTopics(t, owner, repo, names);
          logAction(`Topics on ${owner}/${repo}`, saved.join(', ') || 'cleared');
          return `Topics of **${owner}/${repo}**: ${saved.join(', ') || 'none'}.`;
        });
      }

      case 'star_repository': {
        const { owner, repo } = target();
        const starred = !!args.starred;
        return pendingOutcome(conv, name, args, {
          owner: me.login,
          title: starred ? 'Star repository' : 'Unstar repository',
          description: `${starred ? 'Star' : 'Unstar'} ${owner}/${repo} on your account.`,
          confirmLabel: starred ? 'Star' : 'Unstar',
          danger: false,
        }, async (t) => {
          await ghService.setStarred(t, owner, repo, starred);
          return `${starred ? 'Starred' : 'Unstarred'} **${owner}/${repo}**.`;
        });
      }

      case 'rename_repository': {
        const { owner, repo } = target();
        const newName = toRepoName(need(args.new_name, 'new name'));
        if (!newName) return fail('The new name has no valid characters.');
        return pendingOutcome(conv, name, args, {
          owner,
          title: 'Rename repository',
          description: `Rename ${owner}/${repo} to ${newName}.`,
          confirmLabel: 'Rename',
          danger: false,
        }, async (t) => {
          const r = await ghService.renameRepository(t, owner, repo, newName);
          logAction(`Renamed ${owner}/${repo}`, `Now ${r.full_name}`);
          return `Renamed to **${r.full_name}**.`;
        });
      }

      case 'update_visibility': {
        const { owner, repo } = target();
        const isPrivate = !!args.is_private;
        return pendingOutcome(conv, name, args, {
          owner,
          title: 'Change visibility',
          description: `Make ${owner}/${repo} ${isPrivate ? 'private' : 'public'}.${isPrivate ? '' : ' Anyone on the internet will be able to see its code.'}`,
          confirmLabel: isPrivate ? 'Make private' : 'Make public',
          danger: !isPrivate,
        }, async (t) => {
          const r = await ghService.updateRepoVisibility(t, owner, repo, isPrivate);
          logAction(`Changed visibility of ${r.full_name}`, `Now ${r.private ? 'private' : 'public'}.`);
          return `**${r.full_name}** is now **${r.private ? 'private' : 'public'}**.`;
        });
      }

      case 'set_archived': {
        const { owner, repo } = target();
        const archived = !!args.archived;
        return pendingOutcome(conv, name, args, {
          owner,
          title: archived ? 'Archive repository' : 'Unarchive repository',
          description: archived
            ? `Archive ${owner}/${repo}. It becomes read-only until someone unarchives it.`
            : `Unarchive ${owner}/${repo}. It becomes writable again.`,
          confirmLabel: archived ? 'Archive' : 'Unarchive',
          danger: false,
        }, async (t) => {
          const r = await ghService.setArchived(t, owner, repo, archived);
          logAction(`${archived ? 'Archived' : 'Unarchived'} ${r.full_name}`, 'Changed via AI Doctor.');
          return `**${r.full_name}** is now ${archived ? 'archived' : 'active'}.`;
        });
      }

      case 'delete_repository': {
        const { owner, repo } = target();
        need(repo, 'repository name');
        return pendingOutcome(conv, name, args, {
          owner,
          title: 'Delete repository',
          description: `Permanently delete ${owner}/${repo}, including all code, branches, issues, and history. This cannot be undone.`,
          confirmLabel: 'Delete permanently',
          danger: true,
        }, async (t) => {
          await ghService.deleteRepository(t, owner, repo);
          logAction(`Deleted ${owner}/${repo}`, 'Permanently deleted after confirmation.', 'warning');
          return `Deleted **${owner}/${repo}**.`;
        });
      }

      // ----- Branches and commits -----
      case 'list_branches': {
        const { owner, repo } = target();
        const branches = await ghService.listBranches(token, owner, repo);
        return ok({ count: branches.length, branches });
      }

      case 'create_branch': {
        const { owner, repo } = target();
        const branch = String(need(args.branch, 'branch name'));
        const from = args.from_branch ? String(args.from_branch) : 'the default branch';
        return pendingOutcome(conv, name, args, {
          owner,
          title: 'Create branch',
          description: `Create the branch ${branch} in ${owner}/${repo} from ${from}.`,
          confirmLabel: 'Create branch',
          danger: false,
        }, async (t) => {
          await ghService.createBranch(t, owner, repo, branch, args.from_branch);
          logAction(`Created branch ${branch}`, `${owner}/${repo}`);
          return `Created the branch **${branch}** in **${owner}/${repo}**.`;
        });
      }

      case 'delete_branch': {
        const { owner, repo } = target();
        const branch = String(need(args.branch, 'branch name'));
        return pendingOutcome(conv, name, args, {
          owner,
          title: 'Delete branch',
          description: `Delete the branch ${branch} in ${owner}/${repo}. Commits stay in other branches if they are merged elsewhere.`,
          confirmLabel: 'Delete branch',
          danger: true,
        }, async (t) => {
          await ghService.deleteBranch(t, owner, repo, branch);
          logAction(`Deleted branch ${branch}`, `${owner}/${repo}`, 'warning');
          return `Deleted branch **${branch}** in **${owner}/${repo}**.`;
        });
      }

      case 'list_commits': {
        const { owner, repo } = target();
        const commits = await ghService.listCommits(token, owner, repo, { branch: args.branch, limit: Number(args.limit) || 10 });
        return ok({ count: commits.length, commits });
      }

      // ----- Issues -----
      case 'list_issues': {
        const { owner, repo } = target();
        const issues = await ghService.listIssues(token, owner, repo, { state: args.state, limit: Number(args.limit) || 20 });
        return ok({ count: issues.length, issues });
      }

      case 'create_issue': {
        const { owner, repo } = target();
        const title = String(need(args.title, 'issue title'));
        return pendingOutcome(conv, name, args, {
          owner,
          title: 'Open issue',
          description: `Open an issue in ${owner}/${repo} titled "${title.slice(0, 120)}".`,
          confirmLabel: 'Open issue',
          danger: false,
        }, async (t) => {
          const issue = await ghService.createIssue(t, owner, repo, { title, body: args.body, labels: args.labels, assignees: args.assignees });
          logAction(`Opened issue #${issue.number}`, `${owner}/${repo}: ${issue.title}`);
          return `Opened issue **#${issue.number}** in **${owner}/${repo}**. ${issue.html_url}`;
        });
      }

      case 'update_issue': {
        const { owner, repo } = target();
        const number = Number(need(args.number, 'issue number'));
        const fields: Record<string, unknown> = {};
        for (const key of ['title', 'body', 'state', 'labels', 'assignees']) if (args[key] !== undefined) fields[key] = args[key];
        if (!Object.keys(fields).length) return fail('Nothing to change.');
        return pendingOutcome(conv, name, args, {
          owner,
          title: 'Change issue',
          description: `Change ${Object.keys(fields).join(', ')} of issue #${number} in ${owner}/${repo}.`,
          confirmLabel: 'Save issue',
          danger: false,
        }, async (t) => {
          const issue = await ghService.updateIssue(t, owner, repo, number, fields);
          logAction(`Updated issue #${number}`, `${owner}/${repo}`);
          return `Updated issue **#${number}** in **${owner}/${repo}**. ${issue.html_url}`;
        });
      }

      case 'comment_on_issue': {
        const { owner, repo } = target();
        const number = Number(need(args.number, 'issue number'));
        const body = String(need(args.body, 'comment'));
        return pendingOutcome(conv, name, args, {
          owner,
          title: 'Post comment',
          description: `Comment on #${number} in ${owner}/${repo}: "${body.slice(0, 120)}".`,
          confirmLabel: 'Post comment',
          danger: false,
        }, async (t) => {
          const c = await ghService.commentOnIssue(t, owner, repo, number, body);
          logAction(`Commented on #${number}`, `${owner}/${repo}`);
          return `Posted the comment on **#${number}**. ${c.html_url}`;
        });
      }

      // ----- Pull requests -----
      case 'list_pull_requests': {
        const { owner, repo } = target();
        const prs = await ghService.listPullRequests(token, owner, repo, { state: args.state, limit: Number(args.limit) || 20 });
        return ok({ count: prs.length, pull_requests: prs });
      }

      case 'create_pull_request': {
        const { owner, repo } = target();
        const title = String(need(args.title, 'title'));
        const head = String(need(args.head, 'head branch'));
        const base = String(need(args.base, 'base branch'));
        return pendingOutcome(conv, name, args, {
          owner,
          title: 'Open pull request',
          description: `Open a ${args.draft ? 'draft ' : ''}pull request "${title.slice(0, 120)}" in ${owner}/${repo} from ${head} into ${base}.`,
          confirmLabel: 'Open pull request',
          danger: false,
        }, async (t) => {
          const pr = await ghService.createPullRequest(t, owner, repo, { title, head, base, body: args.body, draft: !!args.draft });
          logAction(`Opened pull request #${pr.number}`, `${owner}/${repo}: ${pr.title}`);
          return `Opened pull request **#${pr.number}**. ${pr.html_url}`;
        });
      }

      case 'merge_pull_request': {
        const { owner, repo } = target();
        const number = Number(need(args.number, 'pull request number'));
        const method = ['merge', 'squash', 'rebase'].includes(args.merge_method) ? args.merge_method : 'merge';
        return pendingOutcome(conv, name, args, {
          owner,
          title: 'Merge pull request',
          description: `Merge pull request #${number} in ${owner}/${repo} using ${method}.`,
          confirmLabel: 'Merge',
          danger: false,
        }, async (t) => {
          await ghService.mergePullRequest(t, owner, repo, number, method);
          logAction(`Merged #${number}`, `${owner}/${repo} (${method})`);
          return `Merged pull request **#${number}** in **${owner}/${repo}**.`;
        });
      }

      // ----- Releases -----
      case 'create_release': {
        const { owner, repo } = target();
        const tag = String(need(args.tag_name, 'tag name'));
        return pendingOutcome(conv, name, args, {
          owner,
          title: 'Publish release',
          description: `Publish ${args.prerelease ? 'a pre-release' : 'a release'} ${tag}${args.draft ? ' as a draft' : ''} in ${owner}/${repo}.`,
          confirmLabel: 'Publish release',
          danger: false,
        }, async (t) => {
          const rel = await ghService.createRelease(t, owner, repo, {
            tag_name: tag,
            name: args.name,
            body: args.body,
            target_commitish: args.target_commitish,
            draft: !!args.draft,
            prerelease: !!args.prerelease,
          });
          logAction(`Published release ${rel.tag_name}`, `${owner}/${repo}`);
          return `Published release **${rel.tag_name}**. ${rel.html_url}`;
        });
      }

      // ----- Files -----
      case 'list_files': {
        const { owner, repo } = target();
        const files = await ghService.listRepoFiles(token, owner, repo, args.path || '');
        return ok({ files: files.map((f) => `${f.type === 'dir' ? '📁' : '📄'} ${f.path}`) });
      }

      case 'read_file': {
        const { owner, repo } = target();
        const path = String(need(args.file_path, 'file path'));
        const branch = args.branch || undefined;
        const f = await ghService.readFile(token, owner, repo, path, branch);
        const offset = Math.max(0, Number(args.offset) || 0);
        const chunk = f.content.slice(offset, offset + READ_CHUNK);
        const key = coverageKey(owner, repo, path, branch);
        const covered = conv.readCoverage[key] ?? 0;
        if (offset <= covered) conv.readCoverage[key] = Math.max(covered, offset + chunk.length);
        const end = offset + chunk.length;
        return ok({
          path: f.path,
          size: f.size,
          total_characters: f.content.length,
          offset,
          content: chunk,
          next_offset: end < f.content.length ? end : null,
        });
      }

      case 'write_file': {
        const { owner, repo } = target();
        const path = String(need(args.file_path, 'file path'));
        const content = String(args.content ?? '');
        const message = String(need(args.commit_message, 'commit message'));
        const branch = args.branch || undefined;
        const existing = await readExisting(token, owner, repo, path, branch);
        const key = coverageKey(owner, repo, path, branch);
        const covered = conv.readCoverage[key] ?? 0;
        if (existing !== null && covered < existing.length) {
          return fail(`${path} is not fully read yet: ${covered} of ${existing.length} characters have been read. Call read_file for ${path} with offset ${covered}, repeat with each next_offset until it is null, then call write_file again. For a small change, edit_file needs no full read.`);
        }
        conv.readCoverage[key] = content.length;
        const replacing = existing !== null;
        return pendingOutcome(conv, name, args, {
          owner,
          title: replacing ? 'Replace file' : 'Create file',
          description: writePreview(
            `${replacing ? 'Replace' : 'Create'} ${path} in ${owner}/${repo}${branch ? ` on ${branch}` : ''}.`,
            existing,
            content,
            message
          ) + syntaxNote(path, content),
          confirmLabel: replacing ? 'Replace file' : 'Create file',
          danger: replacing,
          diff: { removed: existing ? existing.split('\n').slice(0, 20) : [], added: content.split('\n').slice(0, 40) },
        }, async (t) => {
          const res = await ghService.writeFile(t, owner, repo, { path, content, message, branch });
          logAction(`${res.created ? 'Created' : 'Updated'} ${path}`, `${owner}/${repo}`);
          return `${res.created ? 'Created' : 'Updated'} **${path}** in **${owner}/${repo}**.`;
        });
      }

      case 'delete_file': {
        const { owner, repo } = target();
        const path = String(need(args.file_path, 'file path'));
        return pendingOutcome(conv, name, args, {
          owner,
          title: 'Delete file',
          description: `Delete ${path} from ${owner}/${repo} with a commit.`,
          confirmLabel: 'Delete file',
          danger: true,
        }, async (t) => {
          await ghService.deleteFile(t, owner, repo, { path, message: String(args.commit_message), branch: args.branch });
          logAction(`Deleted ${path}`, `${owner}/${repo}`, 'warning');
          return `Deleted **${path}** from **${owner}/${repo}**.`;
        });
      }

      case 'add_gitignore': {
        const { owner, repo } = target();
        const template = String(need(args.template, 'template name')).trim();
        const branch = args.branch || undefined;
        try {
          await ghService.readFile(token, owner, repo, '.gitignore', branch);
          return fail(`${owner}/${repo} already has a .gitignore. Use write_file to replace it.`);
        } catch (err: any) {
          if (!(err instanceof ghService.GitHubApiError) || err.status !== 404) throw err;
        }
        const source = await ghService.getGitignoreTemplate(token, template);
        return pendingOutcome(conv, name, args, {
          owner,
          title: 'Add .gitignore',
          description: `Add the ${template} .gitignore template to ${owner}/${repo}${branch ? ` on ${branch}` : ''} with a commit.`,
          confirmLabel: 'Add .gitignore',
          danger: false,
        }, async (t) => {
          await ghService.writeFile(t, owner, repo, {
            path: '.gitignore',
            content: source,
            message: `Add ${template} .gitignore`,
            branch,
          });
          logAction(`Added .gitignore to ${owner}/${repo}`, `GitHub ${template} template`);
          return `Added the **${template}** .gitignore to **${owner}/${repo}**.`;
        });
      }

      case 'edit_file': {
        const { owner, repo } = target();
        const path = String(need(args.file_path, 'file path'));
        const oldText = String(need(args.old_text, 'old text'));
        const newText = String(args.new_text ?? '');
        const message = String(need(args.commit_message, 'commit message'));
        const branch = args.branch || undefined;
        const current = await ghService.readFile(token, owner, repo, path, branch);
        const hits = current.content.split(oldText).length - 1;
        if (hits === 0) return fail(`The exact text was not found in ${path}. Read the file again and copy the text exactly, including spaces.`);
        if (hits > 1) return fail(`That text appears ${hits} times in ${path}. Include more surrounding lines so it matches once.`);
        const updated = current.content.replace(oldText, () => newText);
        return pendingOutcome(conv, name, args, {
          owner,
          title: 'Edit file',
          description: `Edit ${path} in ${owner}/${repo}${branch ? ` on ${branch}` : ''}. ${editPreview(oldText, newText)}${syntaxNote(path, updated)} Commit message: "${message}".`,
          confirmLabel: 'Edit file',
          danger: false,
          diff: { removed: oldText.split('\n').slice(0, 40), added: newText.split('\n').slice(0, 40) },
        }, async (t) => {
          const latest = await ghService.readFile(t, owner, repo, path, branch);
          if (latest.content.split(oldText).length - 1 !== 1) {
            throw new Error(`${path} changed since the preview. Ask again.`);
          }
          await ghService.writeFile(t, owner, repo, {
            path,
            content: latest.content.replace(oldText, () => newText),
            message,
            branch,
          });
          logAction(`Edited ${path}`, `${owner}/${repo}`);
          return `Edited **${path}** in **${owner}/${repo}**.`;
        });
      }

      case 'search_code': {
        const { owner, repo } = target();
        const query = String(need(args.query, 'search text')).trim();
        const hits = await ghService.searchCode(token, owner, repo, query);
        return ok({ count: hits.length, files: hits });
      }

      case 'fork_repository': {
        const { owner, repo } = target();
        return pendingOutcome(conv, name, args, {
          owner: me.login,
          title: 'Fork repository',
          description: `Fork ${owner}/${repo} into your account (@${me.login}).`,
          confirmLabel: 'Fork',
          danger: false,
        }, async (t) => {
          const fork = await ghService.forkRepository(t, owner, repo);
          logAction(`Forked ${owner}/${repo}`, `Now ${fork.full_name}`);
          return `Forked to **${fork.full_name}**. ${fork.html_url}`;
        });
      }

      case 'run_plan':
        return await buildPlan(conv, token, args, me.login);

      case 'ask_choice': {
        const options = (Array.isArray(args.options) ? args.options : [])
          .map((o: unknown) => String(o).trim())
          .filter(Boolean)
          .slice(0, 6);
        if (options.length < 2) return fail('Give at least two options.');
        return ok({ shown: true, options });
      }

      case 'list_releases': {
        const { owner, repo } = target();
        const releases = await ghService.listReleases(token, owner, repo, Number(args.limit) || 10);
        return ok({ count: releases.length, releases });
      }

      case 'compare_branches': {
        const { owner, repo } = target();
        const cmp = await ghService.compareBranches(token, owner, repo, String(need(args.base, 'base branch')), String(need(args.head, 'head branch')));
        return ok(cmp);
      }

      case 'get_pull_request': {
        const { owner, repo } = target();
        const pr = await ghService.getPullRequest(token, owner, repo, Number(need(args.number, 'pull request number')));
        return ok(pr);
      }

      case 'list_workflow_runs': {
        const { owner, repo } = target();
        const runs = await ghService.listWorkflowRuns(token, owner, repo, Number(args.limit) || 10);
        return ok({ count: runs.length, runs });
      }

      case 'get_languages': {
        const { owner, repo } = target();
        return ok({ languages: await ghService.getLanguages(token, owner, repo) });
      }

      case 'list_labels': {
        const { owner, repo } = target();
        const labels = await ghService.listLabels(token, owner, repo);
        return ok({ count: labels.length, labels });
      }

      case 'create_label': {
        const { owner, repo } = target();
        const labelName = String(need(args.name, 'label name')).trim();
        const color = String(need(args.color, 'label color')).replace('#', '');
        if (!/^[0-9a-fA-F]{6}$/.test(color)) return fail('The color must be 6 hex characters, for example d73a4a.');
        return pendingOutcome(conv, name, args, {
          owner,
          title: 'Create label',
          description: `Create the label "${labelName}" (#${color}) in ${owner}/${repo}.`,
          confirmLabel: 'Create label',
          danger: false,
        }, async (t) => {
          await ghService.createLabel(t, owner, repo, labelName, color, args.description);
          logAction(`Created label ${labelName}`, `${owner}/${repo}`);
          return `Created the label **${labelName}** in **${owner}/${repo}**.`;
        });
      }

      default:
        return fail(`Unknown tool ${name}`);
    }
  } catch (err: any) {
    return fail(explainGitHubError(err, name));
  }
}

/** Wraps a destructive step so the AI can only ask for it; the user's Confirm click runs it. */
function pendingOutcome(
  conv: Conversation,
  toolName: string,
  args: Record<string, any>,
  card: CardInput,
  run: (token: string) => Promise<RunOutput>
): ToolOutcome {
  const pending = requireConfirmation(conv, toolName, args, card, run);
  return { result: { status: 'awaiting_user_confirmation' }, status: 'requires_confirmation', pending };
}

// ---------- File helpers for the confirmation card ----------

/** Current content of a file, or null when it does not exist yet. */
/** Keeps one tool result from filling the model's context. Large reads are already chunked. */
const MAX_RESULT_CHARS_FOR_MODEL = 8000;
function capForModel(result: any): any {
  const text = JSON.stringify(result ?? null) ?? '';
  if (text.length <= MAX_RESULT_CHARS_FOR_MODEL) return result;
  return {
    truncated: true,
    note: 'The result was cut to fit. Narrow the request or read the rest in parts.',
    preview: text.slice(0, MAX_RESULT_CHARS_FOR_MODEL),
  };
}

async function readExisting(token: string, owner: string, repo: string, path: string, branch?: string): Promise<string | null> {
  try {
    return (await ghService.readFile(token, owner, repo, path, branch)).content;
  } catch (err: any) {
    if (err instanceof ghService.GitHubApiError && err.status === 404) return null;
    throw err;
  }
}

/** Short, factual preview of a write: size before and after, the first line, and the commit message. */
function writePreview(lead: string, existing: string | null, content: string, message: string): string {
  const lines = (s: string) => (s ? s.split('\n').length : 0);
  const size = existing === null ? `${lines(content)} lines` : `was ${lines(existing)} lines, now ${lines(content)}`;
  const first = content.split('\n').find((l) => l.trim())?.trim().slice(0, 100) || '(empty)';
  return `${lead} Size: ${size}. First line: "${first}". Commit message: "${message}".`;
}

// ---------- Safer edits and plans ----------

const READ_CHUNK = 8000; // every read is resent on each later model call, so keep chunks small

function coverageKey(owner: string, repo: string, path: string, branch?: string): string {
  return `${owner}/${repo}@${branch || 'default'}:${path}`;
}

/** Short before/after summary of an edit, using the first lines of each side. */
function editPreview(oldText: string, newText: string): string {
  const short = (text: string) => text.split('\n').slice(0, 3).map((l) => l.trim()).join(' / ').slice(0, 160);
  const count = (text: string) => (text ? text.split('\n').length : 0);
  return `Removes ${count(oldText)} line(s): "${short(oldText)}". Adds ${count(newText)} line(s): "${short(newText)}".`;
}

/** Warning for JSON that will not parse. Other file types are not checked. */
function syntaxNote(path: string, content: string): string {
  if (/\.json$/i.test(path)) {
    try {
      JSON.parse(content);
      return '';
    } catch (err: any) {
      return ` Warning: this JSON does not parse (${String(err.message).slice(0, 80)}). Comments are not allowed in .json files.`;
    }
  }
  if (esbuild && /\.(tsx?|jsx?|mjs|cjs)$/i.test(path)) {
    const loader = /\.tsx$/i.test(path) ? 'tsx' : /\.ts$/i.test(path) ? 'ts' : /\.jsx$/i.test(path) ? 'jsx' : 'js';
    try {
      esbuild.transformSync(content, { loader, logLevel: 'silent' });
    } catch (err: any) {
      const msg = String(err?.errors?.[0]?.text || err?.message || 'syntax error').slice(0, 100);
      return ` Warning: this file has a syntax error (${msg}).`;
    }
  }
  return '';
}

const PLAN_TOOLS = new Set([
  'create_repository', 'write_file', 'edit_file', 'add_gitignore', 'delete_file',
  'update_visibility', 'set_archived', 'rename_repository',
]);
const PLAN_MAX_STEPS = 6;

type PlanStep = { text: string; danger: boolean; owner: string; run: (token: string) => Promise<RunOutput> };

/** Prepares one plan step without running it. Returns a string when the step cannot be prepared. */
async function previewStep(
  conv: Conversation,
  token: string,
  tool: string,
  args: Record<string, any>,
  login: string
): Promise<PlanStep | string> {
  if (tool === 'create_repository') {
    const name = toRepoName(String(args.name || ''));
    if (!name) return 'the name has no valid characters';
    return {
      owner: login,
      text: `Create repository ${login}/${name} (${args.is_private === false ? 'public' : 'private'}).`,
      danger: false,
      run: async (t) => {
        const r = await ghService.createRepository(t, {
          name,
          description: args.description,
          isPrivate: args.is_private ?? true,
          autoInit: true,
          gitignoreTemplate: args.gitignore_template,
          licenseTemplate: args.license_template,
        });
        logAction(`Created ${r.full_name}`, 'Created via AI Doctor plan.');
        return `Created **${r.full_name}**. ${r.html_url}`;
      },
    };
  }

  const outcome = await executeTool(tool, args, token, conv);
  if (outcome.status === 'failed') return String(outcome.result?.error || 'the step failed');
  if (!outcome.pending) return 'it would run immediately, which plans do not allow';
  const id = outcome.pending.result?.action?.id;
  const action = pendingActions.get(id);
  if (!action) return 'it could not be prepared';
  pendingActions.delete(id); // the plan's own Confirm replaces the step's card
  return { owner: action.owner, text: `${action.title}: ${action.description}`, danger: action.danger, run: action.run };
}

/** One Confirm card for several related steps. Steps run in order and stop at the first failure. */
async function buildPlan(conv: Conversation, token: string, args: Record<string, any>, login: string): Promise<ToolOutcome> {
  let steps: Array<{ tool: string; args?: Record<string, any> }>;
  try {
    steps = JSON.parse(String(args.steps_json || ''));
  } catch {
    return fail('The plan is not valid JSON. Send an array of {"tool": ..., "args": {...}} steps.');
  }
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > PLAN_MAX_STEPS) {
    return fail(`A plan needs 1 to ${PLAN_MAX_STEPS} steps.`);
  }

  const previews: PlanStep[] = [];
  for (const step of steps) {
    if (!step || !PLAN_TOOLS.has(step.tool)) {
      return fail(`"${step?.tool}" cannot be part of a plan. Run it on its own.`);
    }
    const prepared = await previewStep(conv, token, step.tool, step.args || {}, login);
    if (typeof prepared === 'string') return fail(`Step ${previews.length + 1} (${step.tool}) cannot be prepared: ${prepared}.`);
    previews.push(prepared);
  }
  if (new Set(previews.map((p) => p.owner)).size > 1) {
    return fail('All steps in a plan must target the same account.');
  }

  return pendingOutcome(conv, 'run_plan', args, {
    owner: previews[0].owner,
    title: `Run ${previews.length}-step plan`,
    description: previews.map((p, i) => `(${i + 1}) ${p.text}`).join(' '),
    confirmLabel: 'Run plan',
    danger: previews.some((p) => p.danger),
  }, async (t) => {
    const lines: string[] = [];
    const steps: PlanStepStatus[] = previews.map((p) => ({ text: p.text, status: 'skipped' as const }));
    for (let i = 0; i < previews.length; i++) {
      try {
        lines.push(`${i + 1}. ${await previews[i].run(t)}`);
        steps[i].status = 'done';
      } catch (err: any) {
        steps[i].status = 'failed';
        lines.push(`${i + 1}. Failed: ${err.message || 'GitHub request failed'}. Later steps did not run.`);
        break;
      }
    }
    return { text: lines.join('\n'), steps };
  });
}

// ---------- One-click requests (no model call) ----------

type Route = { tool: string; args: Record<string, any> };

/** The repo a message points at: an explicit @owner/repo, or the chat's focus repo for "it" / "this repo". */
function repoFromMessage(
  text: string,
  mentions: string[],
  focusRepo: string | null | undefined
): { owner: string; repo: string; explicit: boolean } | null {
  let full: string | null = null;
  let explicit = false;
  if (mentions.length) {
    full = mentions[0];
    explicit = true;
  } else if (focusRepo && /\b(it|this|the repo|this repo|the repository|this repository)\b/i.test(text)) {
    full = focusRepo;
  }
  if (!full || !full.includes('/')) return null;
  const [owner, repo] = full.split('/');
  return { owner, repo, explicit };
}

/** Clear, simple requests that map to one tool. Anything unclear returns null and goes to the model. */
function routeOneClick(message: string, focusRepo: string | null | undefined, mentions: string[]): Route | null {
  const text = message.trim().replace(/\s+/g, ' ');
  if (!text || text.length > 120 || mentions.length > 1) return null;

  if (/^(show |see )?(my )?(github )?profile[.?!]?$/i.test(text)) return { tool: 'get_account', args: {} };
  if (/^(list|show)\s+(my\s+)?repos(itories)?[.?!]?$/i.test(text)) return { tool: 'list_repositories', args: { limit: 15 } };

  const create = text.match(/^create\s+(?:a\s+|an\s+)?(?:new\s+)?(private\s+|public\s+)?(?:repo|repository)\s+(?:called|named)\s+(.+?)[.?!]?$/i);
  if (create) {
    const isPrivate = create[1] ? /private/i.test(create[1]) : true;
    return { tool: 'create_repository', args: { name: create[2], is_private: isPrivate } };
  }

  const ref = repoFromMessage(text, mentions, focusRepo);
  if (!ref) return null;
  const { owner, repo, explicit } = ref;

  if (/^star\b/i.test(text)) return { tool: 'star_repository', args: { owner, repo, starred: true } };
  if (/^unstar\b/i.test(text)) return { tool: 'star_repository', args: { owner, repo, starred: false } };

  const makeVisibility = text.match(/^make\s+(?:it|this|the repo|the repository|\S+)\s+(private|public)[.?!]?$/i);
  if (makeVisibility) {
    return { tool: 'update_visibility', args: { owner, repo, is_private: /private/i.test(makeVisibility[1]) } };
  }

  const archive = text.match(/^(un)?archive\b/i);
  if (archive) return { tool: 'set_archived', args: { owner, repo, archived: !archive[1] } };

  if (/^delete\b/i.test(text) && !/\b(branch|file)s?\b/i.test(text)) {
    if (!explicit) return null; // deleting a whole repo must name it explicitly
    return { tool: 'delete_repository', args: { owner, repo } };
  }

  const rename = text.match(/^rename\b.*?\bto\s+(\S+?)[.?!]?$/i);
  if (rename) {
    if (!explicit) return null;
    return { tool: 'rename_repository', args: { owner, repo, new_name: rename[1] } };
  }

  const issues = text.match(/^(?:list|show)\s+(?:the\s+|my\s+)?(?:(open|closed|all)\s+)?issues(?:\s+(?:in|for|of)\s+\S+)?[.?!]?$/i);
  if (issues) return { tool: 'list_issues', args: { owner, repo, state: (issues[1] || 'open').toLowerCase() } };

  if (/^(?:list|show)\s+(?:the\s+)?branches(?:\s+(?:in|for|of)\s+\S+)?[.?!]?$/i.test(text)) {
    return { tool: 'list_branches', args: { owner, repo } };
  }

  if (/^(?:list|show)\s+(?:the\s+)?releases(?:\s+(?:in|for|of)\s+\S+)?[.?!]?$/i.test(text)) {
    return { tool: 'list_releases', args: { owner, repo, limit: 10 } };
  }
  if (/^(?:list|show)\s+(?:the\s+)?labels(?:\s+(?:in|for|of)\s+\S+)?[.?!]?$/i.test(text)) {
    return { tool: 'list_labels', args: { owner, repo } };
  }
  if (/^(?:show|list)\s+(?:the\s+)?languages(?:\s+(?:in|for|of)\s+\S+)?[.?!]?$/i.test(text)) {
    return { tool: 'get_languages', args: { owner, repo } };
  }

  return null;
}

/** Plain reply text for a one-click result. Confirm cards carry their own text. */
function describeOutcome(tool: string, outcome: ToolOutcome): string {
  if (outcome.status === 'requires_confirmation') return 'Ready. Press Confirm below to continue.';
  if (outcome.status === 'failed') return `I could not do that: ${outcome.result?.error || 'the request failed'}.`;

  const r = outcome.result;
  const clean = (s: unknown) => String(s ?? '').replace(/[\[\]()]/g, '');
  switch (tool) {
    case 'get_account':
      return `You are signed in as **@${r.login}**${r.name ? ` (${r.name})` : ''}. Public repos: ${r.public_repos}. Private repos: ${r.owned_private_repos ?? 'unknown'}. Plan: ${r.plan || 'unknown'}.`;
    case 'list_repositories':
      if (!r.count) return 'You have no repositories.';
      return [
        `You have ${r.count} repositories:`,
        ...r.repositories.map((x: any) => `- [${clean(x.name)}](${x.url}) (${x.private ? 'private' : 'public'})`),
      ].join('\n');
    case 'list_issues':
      if (!r.count) return 'No issues found.';
      return [
        `Found ${r.count} issue${r.count === 1 ? '' : 's'}:`,
        ...r.issues.map((i: any) => `- [#${i.number} ${clean(i.title)}](${i.html_url})`),
      ].join('\n');
    case 'list_branches':
      if (!r.count) return 'No branches found.';
      return [
        `${r.count} branch${r.count === 1 ? '' : 'es'}:`,
        ...r.branches.map((b: any) => `- ${clean(b.name)}${b.protected ? ' (protected)' : ''}`),
      ].join('\n');
    case 'star_repository':
      return `${r.starred ? 'Starred' : 'Unstarred'} **${r.repo}**.`;
    case 'list_releases':
      if (!r.count) return 'No releases found.';
      return [
        `${r.count} release${r.count === 1 ? '' : 's'}:`,
        ...r.releases.map((x: any) => `- ${clean(x.tag)}${x.name ? ` ${clean(x.name)}` : ''}${x.draft ? ' (draft)' : ''}${x.prerelease ? ' (pre-release)' : ''}`),
      ].join('\n');
    case 'list_labels':
      if (!r.count) return 'No labels found.';
      return [`${r.count} label${r.count === 1 ? '' : 's'}:`, ...r.labels.map((l: any) => `- ${clean(l.name)}`)].join('\n');
    case 'get_languages':
      if (!r.languages.length) return 'No languages detected.';
      return `Languages: ${r.languages.map((l: any) => `${clean(l.name)} ${l.percent}%`).join(', ')}.`;
    case 'create_repository':
      return `Created **${r.full_name}** (${r.private ? 'private' : 'public'}). ${r.url}`;
    default:
      return `Completed ${tool.replace(/_/g, ' ')}.`;
  }
}

// ---------- Token saving ----------

/**
 * Every model call resends the whole conversation, so a file chunk read in an earlier round costs tokens again
 * on every later round. Before each call, shorten read_file results from earlier rounds to a note. The note keeps
 * next_offset, so the model can still continue the read. The latest round is never shortened.
 */
function pruneOldReads(contents: any[]): void {
  let lastToolTurn = -1;
  for (let i = contents.length - 1; i >= 0; i--) {
    if (contents[i].role === 'user' && (contents[i].parts || []).some((p: any) => p.functionResponse)) {
      lastToolTurn = i;
      break;
    }
  }
  for (let i = 0; i < lastToolTurn; i++) {
    for (const part of contents[i].parts || []) {
      const fr = part.functionResponse;
      if (!fr || fr.name !== 'read_file') continue;
      const out = fr.response?.output;
      if (!out || typeof out.content !== 'string' || out.content.length <= 200) continue;
      part.functionResponse = {
        name: fr.name,
        response: {
          output: {
            path: out.path,
            total_characters: out.total_characters,
            offset: out.offset,
            next_offset: out.next_offset,
            note: `Earlier read of ${out.content.length} characters, removed from this reply to save tokens. Call read_file again with this offset if you need the exact text.`,
          },
        },
      };
    }
  }
}

// ---------- Main entry ----------

const MAX_TOOL_ROUNDS = 5;
/** Shown only if the model gives no answer at all, so the user always gets a real reason. */
const NO_ANSWER_TEXT = 'I could not finish the answer in this reply. Ask again and I will pick up from the same point.';

/** Whole-message greetings, thanks, and goodbyes. Anything else goes to the model. */
const SMALL_TALK = /^(hi+|hey+|hello|yo|good (morning|afternoon|evening)|thanks?( you)?|thx|ty|bye|see you|later)[\s!.?,]*$/;

const TOOL_STATUS: Record<string, string> = {
  list_files: 'Looking through the files',
  read_file: 'Reading the file',
  search_code: 'Searching the code',
  edit_file: 'Preparing the edit',
  write_file: 'Preparing the file',
  list_issues: 'Checking issues',
  list_pull_requests: 'Checking pull requests',
  list_branches: 'Checking branches',
  list_repositories: 'Checking your repositories',
  get_repository_details: 'Checking the repository',
  get_account: 'Checking your account',
};

export async function processDoctorMessage(params: {
  conversationId?: string;
  userMessage: string;
  githubToken?: string;
  attachment?: Attachment;
  /** Called with each piece of reply text as the model writes it. */
  onDelta?: (text: string) => void;
  /** Called with a short status line while the AI works, for example "Reading the file". */
  onStatus?: (text: string) => void;
}): Promise<ChatMessage> {
  const ownerKey = ownerKeyOf(params.githubToken || process.env.GITHUB_TOKEN);
  const conv = getOrCreateConversation(params.conversationId, ownerKey);
  const now = new Date().toISOString();

  pushMessage(conv, {
    id: `msg-${Date.now()}-user`,
    role: 'user',
    content: params.userMessage,
    timestamp: now,
    attachments: params.attachment ? [{ name: params.attachment.name, size: params.attachment.size }] : undefined,
  });
  if (params.attachment) {
    const { name, detail, summary } = params.attachment;
    conv.attachmentNotes = [...conv.attachmentNotes, `- ${name} (${detail}): ${summary}`.slice(0, 2000)].slice(-3);
  }
  if (conv.title === 'New chat' && conv.messages.length >= 2) {
    const t = params.userMessage.trim();
    conv.title = t.length > 36 ? `${t.slice(0, 36)}...` : t;
  }

  const token = params.githubToken || process.env.GITHUB_TOKEN;

  // A tagged repo becomes the focus of the chat until another one is tagged or it is cleared.
  const mentions = parseRepoMentions(params.userMessage);
  if (mentions.length) conv.focusRepo = mentions[mentions.length - 1];

  // Greetings, thanks and goodbyes need no GitHub work and no model call. Answer them here.
  const smallTalk = params.userMessage.trim().toLowerCase();
  if (smallTalk.length <= 40 && SMALL_TALK.test(smallTalk)) {
    const text = /thank|thx|ty\b/.test(smallTalk)
      ? "You're welcome. Anything else on GitHub?"
      : /bye|see you|later/.test(smallTalk)
        ? 'Bye! Come back any time.'
        : 'Hello! How can I help you with GitHub today? I can review repositories, read and change files, manage issues and pull requests, and handle releases and settings.';
    const reply: ChatMessage = { id: `msg-${Date.now()}-ai`, role: 'assistant', content: text, timestamp: new Date().toISOString() };
    pushMessage(conv, reply);
    return reply;
  }

  // Clear one-click requests run directly: no model call and no prompt.
  const routed = routeOneClick(params.userMessage, conv.focusRepo, mentions);
  if (routed) {
    const outcome = await executeTool(routed.tool, routed.args, token, conv);
    const invocation: ToolInvocation =
      outcome.pending ?? { name: routed.tool, args: routed.args, result: outcome.result, status: outcome.status };
    conv.recentActions.push(`${routed.tool}: ${invocation.status}`);
    const reply: ChatMessage = {
      id: `msg-${Date.now()}-ai`,
      role: 'assistant',
      content: describeOutcome(routed.tool, outcome),
      timestamp: new Date().toISOString(),
      toolInvocations: [invocation],
    };
    pushMessage(conv, reply);
    return reply;
  }

  const choice = await repoChoiceFor(conv, params.userMessage, mentions, token);
  if (choice) return choice;

  // Recent history in Gemini's format. Gemini needs the conversation to start with a user turn.
  const contents: any[] = [];
  for (const m of conv.messages.slice(-6).map((x) => ({ ...x, content: x.content.length > 400 ? `${x.content.slice(0, 400)}...` : x.content }))) {
    const role = m.role === 'assistant' ? 'model' : 'user';
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts[0].text += `\n${m.content}`;
    else contents.push({ role, parts: [{ text: m.content }] });
  }
  while (contents.length && contents[0].role !== 'user') contents.shift();

  const toolInvocations: ToolInvocation[] = [];
  const offered = toolsFor(params.userMessage, conv);
  // Logged on the server only, never sent to the chat.
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0 };
  let finalText = '';

  try {
    const systemInstruction = await buildSystemPrompt(token, conv, mentions);

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      params.onStatus?.(round === 0 ? 'Thinking' : 'Analysing the results');
      pruneOldReads(contents);
      const streamed = await callGemini(async (ai, model) => {
        const stream = await ai.models.generateContentStream({
          model,
          contents,
          config: { systemInstruction, tools: [{ functionDeclarations: offered }], maxOutputTokens: 1800 },
        });
        let text = '';
        const parts: any[] = [];
        const calls: any[] = [];
        let emitted = false;
        let lastUsage: any = null;
        try {
          for await (const chunk of stream) {
            const cparts: any[] = chunk.candidates?.[0]?.content?.parts || [];
            const piece = cparts
              .filter((p: any) => typeof p.text === 'string' && !p.functionCall && !p.thought)
              .map((p: any) => p.text)
              .join('');
            if (piece) {
              text += piece;
              if (params.onDelta) {
                emitted = true;
                params.onDelta(piece);
              }
            }
            if (chunk.usageMetadata) lastUsage = chunk.usageMetadata;
            calls.push(...cparts.filter((p: any) => p.functionCall).map((p: any) => p.functionCall));
            parts.push(...cparts);
          }
        } catch (err: any) {
          // Text already reached the user: a retry would repeat it, so stop here.
          if (emitted) throw Object.assign(new Error(err?.message || 'stream interrupted'), { code: 'STREAM_BROKEN' });
          throw err;
        }
        return { text, parts, calls, usage: lastUsage };
      });

      usage.calls += 1;
      usage.inputTokens += streamed.usage?.promptTokenCount ?? 0;
      usage.outputTokens += (streamed.usage?.candidatesTokenCount ?? 0) + (streamed.usage?.thoughtsTokenCount ?? 0);

      const calls: any[] = streamed.calls;
      if (calls.length === 0) {
        finalText = streamed.text;
        break;
      }

      contents.push({ role: 'model', parts: streamed.parts });

      const outcomes: ToolOutcome[] = [];
      const responseParts: any[] = [];
      for (const call of calls) {
        const name = call.name || 'tool';
        const args = (call.args as Record<string, any>) || {};
        params.onStatus?.(TOOL_STATUS[name] ?? 'Working on GitHub');
        const outcome = await executeTool(name, args, token, conv);
        toolInvocations.push(outcome.pending ?? { name, args, result: outcome.result, status: outcome.status });
        outcomes.push(outcome);
        if (outcome.status === 'failed') console.warn(`[AI Doctor] tool ${name} failed: ${outcome.result?.error || 'unknown error'}`);
        conv.recentActions.push(`${name}: ${outcome.status === 'failed' ? `failed (${outcome.result?.error || 'error'})` : outcome.status}`);
        responseParts.push({ functionResponse: { name, response: { output: capForModel(outcome.result) } } });
      }
      // Writes only queue a Confirm card, so there is nothing left for the model to decide: finish here.
      // Any write waiting for Confirm ends the turn, so the model cannot claim it already happened.
      if (outcomes.some((o) => o.status === 'requires_confirmation')) {
        finalText = 'Ready. Press Confirm below to continue.';
        break;
      }
      contents.push({ role: 'user', parts: responseParts });
    }
    conv.recentActions = conv.recentActions.slice(-30);

    const hasPendingWrite = toolInvocations.some((t) => t.status === 'requires_confirmation');
    if (!finalText && !hasPendingWrite) {
      // The model used its tool rounds (or returned nothing). Ask it to write the answer now, with no tools,
      // from the results it already has. This is what turns a long file read into a real explanation.
      params.onStatus?.('Writing the answer');
      const answerNow = {
        role: 'user',
        parts: [{ text: 'Write the answer to the user now in complete sentences, using the tool results above. Name the exact problem, the file, and the line if you found one. If part of the file is still unread, say which part. Do not call any tools.' }],
      };
      pruneOldReads(contents);
      const last = contents[contents.length - 1];
      if (last && last.role === 'user') last.parts.push(...answerNow.parts);
      else contents.push(answerNow);
      try {
        finalText = await callGemini(async (ai, model) => {
          const res: any = await ai.models.generateContent({
            model,
            contents,
            config: { systemInstruction, maxOutputTokens: 1800 },
          });
          const parts: any[] = res?.candidates?.[0]?.content?.parts || [];
          return parts.filter((p: any) => typeof p.text === 'string' && !p.thought).map((p: any) => p.text).join('').trim();
        });
        usage.calls += 1;
      } catch (err: any) {
        console.error('[AI Doctor] answer pass failed:', err?.message || err);
        finalText = '';
      }
    }

    if (!finalText) {
      finalText = hasPendingWrite ? 'I have it ready. Press Confirm below to continue.' : NO_ANSWER_TEXT;
    }

    const reply: ChatMessage = {
      id: `msg-${Date.now()}-ai`,
      role: 'assistant',
      content: finalText,
      timestamp: new Date().toISOString(),
      toolInvocations: toolInvocations.length ? toolInvocations : undefined,
    };
    console.log(`[AI Doctor] ${usage.calls} model call(s), ${usage.inputTokens + usage.outputTokens} tokens`);
    pushMessage(conv, reply);
    return reply;
  } catch (err: any) {
    let content: string;
    if (err?.code === 'NO_GEMINI_KEY') {
      content = 'AI Doctor is off. Add your Gemini key as `GEMINI_API_KEY_1` (or `GEMINI_API_KEYS`) on the server and restart.';
    } else if (err?.code === 'ALL_KEYS_BUSY' || err?.code === 'ALL_KEYS_COOLDOWN' || isQuotaError(err)) {
      content = 'All Gemini keys are at their limit right now. Please try again in a minute.';
    } else {
      console.error('[AI Doctor] Gemini request failed:', errorStatus(err) || '', err?.message || err);
      content = 'AI is unavailable right now. Please try again in a moment.';
    }
    const reply: ChatMessage = { id: `msg-${Date.now()}-ai`, role: 'assistant', content, timestamp: new Date().toISOString() };
    pushMessage(conv, reply);
    return reply;
  }
}

/** One line for the startup log: which model is used and which are fallbacks. */
export function modelSummary(): string {
  const retired = [GEMINI_MODEL, ...FALLBACK_MODELS].filter((m) => RETIRED_MODEL.test(m));
  const warning = retired.length ? ` WARNING retired model configured: ${retired.join(', ')}` : '';
  return `primary ${GEMINI_MODEL}, fallbacks ${FALLBACK_MODELS.join(', ') || 'none'}.${warning}`;
}
