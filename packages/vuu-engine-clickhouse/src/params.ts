/**
 * Named parameters for one statement. Values never appear in SQL text: each
 * is added here and referenced as {pN:Type}, which @clickhouse/client sends
 * as query_params.
 */
export class QueryParams {
  #count = 0;
  readonly values: Record<string, unknown> = {};

  /** returns the placeholder, e.g. {p0:String} */
  add(value: unknown, type: string): string {
    const name = `p${this.#count++}`;
    this.values[name] = value;
    return `{${name}:${type}}`;
  }
}

/** a SQL statement and the values of its parameters */
export interface Statement {
  sql: string;
  params: Record<string, unknown>;
}
