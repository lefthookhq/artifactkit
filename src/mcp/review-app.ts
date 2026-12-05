import { App } from '@modelcontextprotocol/ext-apps';
import { snapshotDocument } from './review-snapshot.ts';

interface Thread {
  id: string;
  status: 'open' | 'resolved';
  anchor: { anchorText: string | null; version: number };
  comments: { authorName: string; body: string }[];
  commentCount: number;
}

const app = new App({ name: 'ArtifactKit Review', version: '1.0.0' });
const heading = document.querySelector<HTMLHeadingElement>('h1')!;
const version = document.querySelector<HTMLElement>('#version')!;
const frame = document.querySelector<HTMLIFrameElement>('iframe')!;
const unavailable = document.querySelector<HTMLParagraphElement>('#unavailable')!;
const list = document.querySelector<HTMLElement>('#threads')!;
const status = document.querySelector<HTMLElement>('#status')!;
const more = document.querySelector<HTMLButtonElement>('#more')!;
let currentArtifact = '';
let nextOffset: number | null = null;

function element<K extends keyof HTMLElementTagNameMap>(name: K, text: string) {
  const node = document.createElement(name);
  node.textContent = text;
  return node;
}

function displayComments(parent: HTMLElement, comments: Thread['comments']) {
  for (const comment of comments) {
    const row = document.createElement('div');
    row.className = 'comment';
    row.append(element('strong', comment.authorName), element('p', comment.body));
    parent.append(row);
  }
}

async function readComments(id: string, offset: number, threadId?: string) {
  const result = await app.callServerTool({
    name: 'artifact_comments', arguments: { id, offset, ...(threadId ? { threadId } : {}) },
  });
  if (result.isError || !result.structuredContent) throw new Error('Comments could not be loaded.');
  return result.structuredContent as { threads: Thread[]; nextOffset: number | null };
}

function renderThread(id: string, thread: Thread) {
  const article = document.createElement('article');
  const replies = document.createElement('div');
  article.append(element('h3', thread.status === 'resolved' ? 'Resolved thread' : 'Open thread'));
  if (thread.anchor.anchorText) {
    article.append(element('blockquote', thread.anchor.anchorText), element('small', `Anchored in version ${thread.anchor.version}`));
  }
  if (thread.commentCount > thread.comments.length) {
    const older = element('button', 'Read earlier replies');
    older.type = 'button';
    let offset = 0;
    const history = document.createElement('div');
    article.append(older, history);
    older.onclick = async () => {
      older.disabled = true;
      try {
        const page = await readComments(id, offset, thread.id);
        const remaining = thread.commentCount - thread.comments.length - offset;
        displayComments(history, page.threads[0]?.comments.slice(0, Math.max(0, remaining)) ?? []);
        older.hidden = page.nextOffset === null || page.nextOffset >= thread.commentCount - thread.comments.length;
        offset = page.nextOffset ?? offset;
      } catch {
        status.textContent = 'Could not load earlier replies. Try again.';
      } finally {
        older.disabled = false;
      }
    };
  }
  displayComments(replies, thread.comments);
  article.append(replies);
  if (thread.status === 'resolved') return article;

  const composer = document.createElement('div');
  composer.className = 'reply';
  const label = element('label', 'Your reply');
  const field = document.createElement('textarea');
  field.required = true;
  field.maxLength = 4000;
  field.rows = 2;
  label.append(field);
  const submit = element('button', 'Post reply');
  submit.type = 'button';
  const feedback = element('p', '');
  feedback.setAttribute('role', 'status');
  composer.append(label, submit, feedback);
  article.append(composer);
  submit.onclick = async () => {
    const body = field.value.trim();
    if (!body || submit.disabled) return;
    submit.disabled = true;
    field.readOnly = true;
    feedback.textContent = 'Posting reply…';
    try {
      const result = await app.callServerTool({ name: 'artifact_comment_reply', arguments: { id, threadId: thread.id, body } });
      const content = result.structuredContent as { comment?: Thread['comments'][number] } | undefined;
      if (result.isError || !content?.comment) throw new Error('Could not post');
      displayComments(replies, [content.comment]);
      field.value = '';
      feedback.textContent = 'Reply posted.';
    } catch {
      feedback.textContent = 'Reply could not be confirmed. Check the thread before posting again.';
    } finally {
      submit.disabled = false;
      field.readOnly = false;
    }
  };
  return article;
}

async function loadThreads(id: string, offset: number) {
  more.disabled = true;
  status.textContent = 'Loading comments…';
  try {
    const page = await readComments(id, offset);
    if (currentArtifact !== id) return;
    list.append(...page.threads.map((thread) => renderThread(id, thread)));
    nextOffset = page.nextOffset;
    more.hidden = nextOffset === null;
    status.textContent = !list.childElementCount ? 'No comments yet.' : '';
  } catch {
    if (currentArtifact !== id) return;
    status.textContent = 'Could not load comments. Try again.';
    nextOffset = offset;
    more.textContent = 'Retry';
    more.hidden = false;
  } finally {
    if (currentArtifact === id) more.disabled = false;
  }
}

more.onclick = () => {
  if (nextOffset === null) return;
  more.textContent = 'Load more threads';
  void loadThreads(currentArtifact, nextOffset);
};
app.ontoolresult = (result) => {
  const summary = result.structuredContent as { id?: string; title?: string; version?: number } | undefined;
  if (result.isError || typeof summary?.id !== 'string' || typeof summary.title !== 'string') {
    heading.textContent = 'Preview unavailable';
    return;
  }
  currentArtifact = summary.id;
  heading.textContent = summary.title;
  version.textContent = `Version ${summary.version}`;
  const html = result._meta?.previewHtml;
  frame.hidden = typeof html !== 'string';
  unavailable.hidden = !frame.hidden;
  frame.srcdoc = typeof html === 'string' ? snapshotDocument(document, html) : '';
  list.replaceChildren();
  more.hidden = true;
  void loadThreads(currentArtifact, 0);
};
void app.connect().catch(() => { heading.textContent = 'Could not connect to the review tools'; });
