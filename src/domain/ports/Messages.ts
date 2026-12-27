/**
 * Session-message contracts shared by the plugin adapters and the
 * application layer.
 *
 * These are pure data shapes (no runtime knowledge), so they live in domain:
 * application code must be able to type against them without importing the
 * plugin adapter. `src/plugin/messages.ts` (runtime projection) and
 * `src/plugin/hooks/types.ts` (hook events) re-export them for their own
 * historical importers.
 */

/** A message part as the plugin's message handlers see it. */
export interface MessagePart {
  type?: string | undefined;
  text?: string | undefined;
  tokens?: unknown;
  [key: string]: unknown;
}

/** A message as the plugin's message handlers see it. */
export interface MessageView {
  id?: string | undefined;
  role?: string | undefined;
  type?: string | undefined;
  tokens?: unknown;
  synthetic?: boolean | undefined;
  metadata?: Record<string, unknown> | undefined;
  parts: MessagePart[];
}

/** A normalized message part. */
export interface SessionMessagePart extends MessagePart {
  type: string;
  text?: string | undefined;
  name?: string | undefined;
  input?: unknown;
  isError?: boolean | undefined;
  /**
   * Tool-part state ({output, input, error}) — the payloads partPayloadText
   * sizes. The projection used to drop it, so tool outputs were invisible to
   * every consumer of session.messages() (archivecontext floors,
   * memory_session_messages) while the transform view measured them fine:
   * the two sides then disagreed about the same message (Bug 3/8, 2026-12-17
   * report). Passed through verbatim; consumers must type-narrow.
   */
  state?: { output?: unknown; input?: unknown; error?: unknown } | undefined;
}

/** A normalized session message. */
export interface SessionMessage {
  id: string;
  role: string;
  type?: string;
  /** Concatenated text of the message. */
  text: string;
  /** The runtime's token usage for the message, when it reports one. */
  tokens?: unknown;
  cost?: number | undefined;
  model?: string | undefined;
  agent?: string | undefined;
  created?: number | undefined;
  parts: SessionMessagePart[];
}
