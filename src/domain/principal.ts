/**
 * Who is looking. Identity stays outside the kit (ADR 0005): a deployment's `PrincipalDirectory`
 * resolves a session into this, and the kit never learns how. `guest` is the directory's own
 * statement that the person was invited from outside; it is display data, never authority.
 */

export interface Principal {
  readonly id: string;
  readonly guest: boolean;
  /** Verified by the directory, or absent. Email grants match on this and nothing else. */
  readonly email?: string;
}

/** Whatever the transport has: a header, a cookie, a share token. Opaque to the kit. */
export interface ViewerSession {
  readonly authorization?: string;
  readonly cookie?: string;
  /** The share link the visitor arrived by, when they did. */
  readonly shareToken?: string;
}

export type UserScope = 'profile' | 'email';
export const USER_SCOPES: readonly UserScope[] = ['profile', 'email'];

/** What a directory knows about a person. Fields the declared scopes do not allow are dropped by the `user` capability. */
export interface DirectoryEntry {
  readonly id: string;
  readonly guest: boolean;
  readonly name?: string;
  readonly email?: string;
  readonly avatarUrl?: string;
}
