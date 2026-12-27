// Re-export shim: the canonical maps live in /shared/type-maps.ts (imported
// by the management backend too). Keep this path as the frontend import point
// so $lib/visualize/type-maps consumers never change.
export * from "../../../../src/shared/type-maps";
