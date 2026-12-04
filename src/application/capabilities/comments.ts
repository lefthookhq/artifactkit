/**
 * `comments`: the page's door to the comment store. Anchoring and the composer are chrome work (the
 * page cannot read the shell's DOM nor open its UI), so the chrome answers `openComposer`, `anchorFor`
 * and `customAnchors` itself; this module serves what needs the store: `create`, `reply`, `resolve`.
 *
 * `composer_only` is the no-consent grant: the page may open the shell's composer, and the person
 * types and submits there. It may NOT create, reply or resolve on its own, so a page that holds only
 * this cannot write a comment as the viewer.
 *
 * Not served: `sendToClaude`/`onSendToClaude` (there is no Claude in this runtime) and `delete`.
 */

import { forbidden, invalid, unsupported } from '../../domain/errors.ts';
import { listThreads, openThread, replyToThread, setThreadStatus } from '../comments.ts';
import type { CapabilityModule } from './types.ts';

export const commentsModule: CapabilityModule = {
  name: 'comments',
  async call(ctx, op, args) {
    const composerOnly = ctx.config.composer_only === true;
    switch (op) {
      case 'canSendToClaude':
        return 'off';
      case 'sendToClaude':
      case 'delete':
        throw unsupported(`comments.${op} is not served by this kit version`);
      case 'openComposer':
      case 'anchorFor':
      case 'customAnchors':
        throw unsupported(`comments.${op} runs in the viewer chrome, which owns the DOM and the composer`);
      case 'list':
        return { threads: await listThreads(ctx.deps, { artifactId: ctx.artifactId, anchors: null }) };
      case 'create':
      case 'reply':
      case 'resolve': {
        if (composerOnly) throw invalid('This page holds composer_only: it may open the composer, not write comments itself');
        const principal = ctx.principal;
        if (!principal) throw invalid('Commenting needs a signed-in viewer');
        // ADR 0006: seeing the page is not the right to add to it. A plain viewer comments only where the
        // owner turned on verified-email comments and the reader's email is verified.
        if (!ctx.comment) throw forbidden('Your access to this artifact does not include commenting');
        if (op === 'create') {
          const anchor = (args.anchor ?? {}) as { path?: unknown };
          if (typeof args.text !== 'string' || args.text.trim() === '') throw invalid('A comment needs text');
          const thread = await openThread(ctx.deps, {
            artifactId: ctx.artifactId,
            anchorId: typeof anchor.path === 'string' ? anchor.path.slice(0, 200) : null,
            anchorText: null,
            version: ctx.meta.version,
            authorId: principal.id,
            authorName: principal.id,
            body: args.text,
          });
          return { threadId: thread.id, commentId: thread.comments[0]?.id ?? '' };
        }
        if (op === 'reply') {
          if (typeof args.threadId !== 'string' || typeof args.text !== 'string') throw invalid('reply needs threadId and text');
          const thread = await replyToThread(ctx.deps, { artifactId: ctx.artifactId, threadId: args.threadId, authorId: principal.id, authorName: principal.id, body: args.text });
          return { commentId: thread.comments[thread.comments.length - 1]?.id ?? '' };
        }
        if (typeof args.threadId !== 'string') throw invalid('resolve needs threadId');
        await setThreadStatus(ctx.deps, { artifactId: ctx.artifactId, threadId: args.threadId, status: args.resolved === false ? 'open' : 'resolved' });
        return null;
      }
      default:
        throw invalid(`comments has no operation "${op}"`);
    }
  },
};
