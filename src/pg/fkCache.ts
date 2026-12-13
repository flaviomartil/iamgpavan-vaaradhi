import type { SessionClient } from "../session";
import type { GraphEdge, SchemaGraph } from "./diagram/graph";

/** Declared foreign keys per session and schema, from the `schemaGraph` op (fetched once). */
const cache = new WeakMap<SessionClient, Map<string, Promise<GraphEdge[]>>>();

export function edgesFor(client: SessionClient, schema: string): Promise<GraphEdge[]> {
  let bySchema = cache.get(client);
  if (!bySchema) cache.set(client, (bySchema = new Map()));
  let p = bySchema.get(schema);
  if (!p) {
    p = client
      .call<SchemaGraph>({ op: "schemaGraph", schema })
      .then((g) => g.edges.filter((e) => !e.inferred))
      .catch(() => {
        // Try again next time (the session may have been reconnecting).
        bySchema!.delete(schema);
        return [];
      });
    bySchema.set(schema, p);
  }
  return p;
}

/** Forget a session's foreign keys (after DDL). */
export function invalidateEdges(client: SessionClient) {
  cache.delete(client);
}
