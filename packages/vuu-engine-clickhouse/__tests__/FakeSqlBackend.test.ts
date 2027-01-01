import { describe, expect, it } from "bun:test";
import { FakeSqlBackend, isAbortError, type Statement } from "../src/index.ts";

const statement = (sql: string): Statement => ({ sql, params: {} });

describe("FakeSqlBackend", () => {
  it("records queries and leaves them pending without a responder", async () => {
    const backend = new FakeSqlBackend();
    const result = backend.query(statement("SELECT 1"), { tag: "vp-1" });
    expect(backend.pending).toHaveLength(1);
    expect(backend.last?.sql).toBe("SELECT 1");
    expect(backend.last?.options.tag).toBe("vp-1");
    backend.last?.resolve([[1]]);
    expect(await result).toEqual([[1]]);
    expect(backend.last?.state).toBe("resolved");
    expect(backend.pending).toHaveLength(0);
  });

  it("lets the test settle queries in any order", async () => {
    const backend = new FakeSqlBackend();
    const order: string[] = [];
    const a = backend.query(statement("a")).then(() => order.push("a"));
    const b = backend.query(statement("b")).then(() => order.push("b"));
    backend.queries[1].resolve([]);
    backend.queries[0].resolve([]);
    await Promise.all([a, b]);
    expect(order).toEqual(["b", "a"]);
  });

  it("answers from a responder, or leaves the query pending when it returns undefined", async () => {
    const backend = new FakeSqlBackend((query) =>
      query.sql.startsWith("SELECT count()") ? [["42"]] : undefined,
    );
    expect(await backend.query(statement("SELECT count() FROM t"))).toEqual([
      ["42"],
    ]);
    backend.query(statement("SELECT * FROM t"));
    expect(backend.pending.map((q) => q.sql)).toEqual(["SELECT * FROM t"]);
  });

  it("supports async responders and responders that throw", async () => {
    const backend = new FakeSqlBackend(async () => [[1]]);
    expect(await backend.query(statement("x"))).toEqual([[1]]);
    backend.responder = () => {
      throw new Error("no");
    };
    expect(await backend.query(statement("y")).catch((e) => e.message)).toBe(
      "no",
    );
  });

  it("rejects with an AbortError when the signal aborts, then ignores settling", async () => {
    const backend = new FakeSqlBackend();
    const controller = new AbortController();
    const result = backend.query(statement("x"), { signal: controller.signal });
    controller.abort();
    expect(isAbortError(await result.catch((e) => e))).toBe(true);
    expect(backend.last?.state).toBe("aborted");
    backend.last?.resolve([[1]]);
    expect(backend.last?.state).toBe("aborted");
  });

  it("rejects at once for a signal that has already aborted", async () => {
    const backend = new FakeSqlBackend(() => [[1]]);
    const controller = new AbortController();
    controller.abort();
    const err = await backend
      .query(statement("x"), { signal: controller.signal })
      .catch((e) => e);
    expect(isAbortError(err)).toBe(true);
    expect(backend.last?.state).toBe("aborted");
  });
});
