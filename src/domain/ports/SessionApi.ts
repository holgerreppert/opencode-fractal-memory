/**
 * Session access port.
 *
 * The application needs a few things from the runtime: the current session's
 * messages, a way to add a message, and a one-shot text generation for the
 * memory reranker. They are declared here in runtime terms so no caller has to
 * know the request shape — the plugin adapter (`src/plugin/session-api.ts`)
 * builds the implementation. Domain owns the contract so application/tools/
 * storage/infrastructure never import the plugin layer.
 */

import type { SessionMessage } from "./Messages";

/** A model reference, as the runtime names models. */
export interface ModelRef {
  providerID: string;
  id: string;
}

export interface SessionApi {
  /** The messages of a session, normalized for the plugin. */
  messages(input: { sessionID: string }): Promise<SessionMessage[]>;
  /** Add a message to a session. */
  prompt(input: { sessionID: string; text: string }): Promise<unknown>;
  /** Add a message to a session without triggering an agent reply. */
  synthetic(input: { sessionID: string; text: string }): Promise<unknown>;
  /** Generate text with a model, without creating a session or using tools. */
  generate(input: { model: ModelRef; prompt: string }): Promise<string | undefined>;
  /**
   * The model a session most recently replied with.
   *
   * Scans the session's messages newest-first for the first message that
   * records a model — the same model the session itself is using — so one-shot
   * summarization calls (work capture, lessons, distillation) need no model
   * config. Undefined when the session has no assistant message yet or the id
   * is unusable, in which case callers skip the LLM pass gracefully.
   */
  lastModel(sessionID: string): Promise<ModelRef | undefined>;
}
