export * from './comment-protocol.ts';
export * from './comment-picker.ts';
export * from './comment-host.ts';
export * from './comment-client.ts';
export * from './comment-viewer.ts';
export * from './comment-styles.ts';
export { visibleText, type CommentSuggestionOptions, type SuggestionClient } from './comment-suggestions.ts';
// Artifact-side component bridge (geometry-bearing anchors). It shares the channel constants above, but its
// anchor guard and anchor type are distinct from the host-injected picker's, so those two are re-exported under
// Component* names instead of shadowing `CommentAnchor`/`isCommentAnchor`.
export {
  bindAnchor, commentAnchorId, installCommentBridge, isCommentMessage,
  type CommentMessage, type CommentPoint, type ThreadAnchor,
  type CommentAnchor as ComponentAnchor, isCommentAnchor as isComponentAnchor,
} from './component-bridge.ts';
export * from './viewer-controls.ts';
