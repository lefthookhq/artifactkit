/**
 * Type-level parity fixture. NOT part of `npm test` or `npm run typecheck`: it needs Anthropic's
 * published runtime typings (`claude.d.ts`, `db.d.ts`, ...), which are not vendored here because their
 * licence is not ours to redistribute. `scripts/check-contract.ts` compiles this file together with
 * those typings when `ARTIFACTKIT_CONTRACT_DIR` points at them, and skips cleanly otherwise.
 *
 * Every assignment below is a claim that our page-side namespace is a valid implementation of the
 * contract's namespace: same call shapes, same result shapes, same error vocabulary. A deviation shows
 * up as a compile error here rather than as a page that breaks in production.
 */

import type { CapBridge } from '../src/browser/cap-bridge.ts';
import { createAssetsNamespace } from '../src/browser/namespaces/assets.ts';
import { createFilesNamespace } from '../src/browser/namespaces/files.ts';
import { createDictationNamespace } from '../src/browser/namespaces/dictation.ts';
import { createMcpNamespace } from '../src/browser/namespaces/mcp.ts';
import { createRoomNamespace } from '../src/browser/namespaces/room.ts';
import { createSampleNamespace } from '../src/browser/namespaces/sample.ts';
import {
  createArtifactNamespace,
  createCommentsNamespace,
  createDbNamespace,
  createDownloadsNamespace,
  createPermissionsNamespace,
  createUserNamespace,
  installClaudeCompat,
} from '../src/browser/compat.ts';

declare const bridge: CapBridge;

export const user: typeof Claude.user = createUserNamespace(bridge);
export const db: DB = createDbNamespace(bridge);
export const artifact: typeof Claude.artifact = createArtifactNamespace(bridge);
export const permissions: typeof Claude.permissions = createPermissionsNamespace(bridge);
export const downloads: typeof Claude.downloads = createDownloadsNamespace(bridge);
export const comments: Claude.Comments = createCommentsNamespace(bridge);
export const assets: Claude.Assets = createAssetsNamespace(bridge);
export const files: typeof Claude.files = createFilesNamespace(bridge);
export const room: typeof Claude.room = createRoomNamespace(bridge);
export const sample: typeof Claude.sample = createSampleNamespace(bridge);
export const mcp: typeof Claude.mcp = createMcpNamespace(bridge);
export const dictation: typeof Claude.dictation = createDictationNamespace(bridge);

// `claude.use` resolves a namespace or null; ours is a looser `use(name: string)`, which the typed
// `use<K>` signature must still accept as an implementation.
declare const compat: ReturnType<typeof installClaudeCompat>;
export const use: <K extends keyof ClaudeCapabilityMap & string>(name: K) => Promise<ClaudeCapabilityMap[K] | null> = compat.claude.use as never;
