import type { VuuColumnDataType, VuuSort } from "@vuu-ui/vuu-protocol-types";

/**
 * How a Vuu column is read from ClickHouse. Every field is optional: by
 * default the remote column has the Vuu column's name and the ClickHouse type
 * in DEFAULT_REMOTE_TYPES.
 */
export interface ClickHouseColumnConfig {
  /** remote column name, default the Vuu column name */
  remote?: string;
  /**
   * A SQL expression to read instead of a column, e.g. "concat(a, b)".
   * Comes from server configuration, never from a client, and is used
   * verbatim. Takes precedence over remote.
   */
  expression?: string;
  /**
   * ClickHouse type of the remote column or expression, as DESCRIBE TABLE
   * reports it, e.g. "LowCardinality(String)" or "Nullable(DateTime64(3))".
   */
  remoteType?: string;
}

export interface ClickHouseTableColumn {
  name: string;
  serverDataType: VuuColumnDataType;
}

export interface ClickHouseTableConfig {
  /** table or view, optionally database qualified: "db.table" */
  remoteTable: string;
  keyField: string;
  columns: readonly ClickHouseTableColumn[];
  /** Vuu column name → remote column name, or full column config */
  columnMapping?: Record<string, string | ClickHouseColumnConfig>;
  /** used when the client sends no sort; the key is always appended */
  defaultSort?: VuuSort;
}

/** The kind of value a column holds, which decides how it is compared */
export type ColumnKind =
  | "string"
  | "int"
  | "long"
  | "double"
  | "boolean"
  | "epochMillis"
  | "epochNanos"
  | "scaledDecimal";

/**
 * How a value is stored in ClickHouse. A timestamp is either a DateTime or
 * DateTime64 ("datetime") or an integer of epoch millis or nanos
 * ("integer"); a scaled decimal is either a Decimal ("decimal") or an
 * integer already scaled ("integer").
 */
export type Storage = "plain" | "datetime" | "decimal" | "integer";

export interface MappedColumn {
  /** Vuu column name */
  readonly name: string;
  readonly dataType: VuuColumnDataType;
  readonly kind: ColumnKind;
  /** the remote type, as configured or defaulted */
  readonly remoteType: string;
  /** remoteType without Nullable(…) and LowCardinality(…) */
  readonly baseType: string;
  readonly nullable: boolean;
  readonly storage: Storage;
  /** decimal places, scaled decimals only */
  readonly scale: number;
  /**
   * SQL that reads the raw value: a quoted identifier or the configured
   * expression. Enum columns are read as toString(…), so that they
   * compare and sort as strings.
   */
  readonly sql: string;
}

export interface TableMapping {
  /** quoted table name */
  readonly table: string;
  readonly key: MappedColumn;
  readonly columns: ReadonlyMap<string, MappedColumn>;
  readonly defaultSort?: VuuSort;
}

const scaledDecimalScale: Partial<Record<VuuColumnDataType, number>> = {
  scaleddecimal2: 2,
  scaleddecimal4: 4,
  scaleddecimal6: 6,
  scaleddecimal8: 8,
};

export const DEFAULT_REMOTE_TYPES: Record<VuuColumnDataType, string> = {
  string: "String",
  char: "String",
  int: "Int32",
  long: "Int64",
  double: "Float64",
  boolean: "Bool",
  epochtimestamp: "DateTime64(3)",
  epochtimestampnano: "DateTime64(9)",
  scaleddecimal2: "Decimal64(2)",
  scaleddecimal4: "Decimal64(4)",
  scaleddecimal6: "Decimal64(6)",
  scaleddecimal8: "Decimal64(8)",
};

const kindOf = (dataType: VuuColumnDataType): ColumnKind => {
  switch (dataType) {
    case "string":
    case "char":
      return "string";
    case "int":
      return "int";
    case "long":
      return "long";
    case "double":
      return "double";
    case "boolean":
      return "boolean";
    case "epochtimestamp":
      return "epochMillis";
    case "epochtimestampnano":
      return "epochNanos";
    default:
      if (scaledDecimalScale[dataType] !== undefined) return "scaledDecimal";
      throw Error(`[ClickHouse] unsupported column type ${dataType}`);
  }
};

const WRAPPER = /^(Nullable|LowCardinality)\((.*)\)$/;

/** Strip Nullable(…) and LowCardinality(…), in any order and nesting */
export const unwrapType = (remoteType: string) => {
  let type = remoteType.trim();
  let nullable = false;
  let match: RegExpMatchArray | null;
  while ((match = type.match(WRAPPER)) !== null) {
    if (match[1] === "Nullable") nullable = true;
    type = match[2].trim();
  }
  return { baseType: type, nullable };
};

/** Backtick-quote an identifier, escaping backticks and backslashes */
export const quoteIdentifier = (name: string) =>
  `\`${name.replace(/\\/g, "\\\\").replace(/`/g, "\\`")}\``;

/** Quote a table name, treating "db.table" as database and table */
export const quoteTableName = (name: string) => {
  const parts = name.split(".");
  if (parts.length > 2 || parts.some((part) => part.length === 0)) {
    throw Error(`[ClickHouse] invalid table name ${name}`);
  }
  return parts.map(quoteIdentifier).join(".");
};

const storageOf = (kind: ColumnKind, baseType: string): Storage => {
  switch (kind) {
    case "epochMillis":
    case "epochNanos":
      return baseType.startsWith("DateTime") ? "datetime" : "integer";
    case "scaledDecimal":
      return baseType.startsWith("Decimal") ? "decimal" : "integer";
    case "double":
      return baseType.startsWith("Decimal") ? "decimal" : "plain";
    default:
      return "plain";
  }
};

const mapColumn = (
  { name, serverDataType }: ClickHouseTableColumn,
  mapping: string | ClickHouseColumnConfig | undefined,
): MappedColumn => {
  const config: ClickHouseColumnConfig =
    typeof mapping === "string" ? { remote: mapping } : (mapping ?? {});
  const kind = kindOf(serverDataType);
  const remoteType = config.remoteType ?? DEFAULT_REMOTE_TYPES[serverDataType];
  const { baseType, nullable } = unwrapType(remoteType);
  const raw =
    config.expression !== undefined
      ? `(${config.expression})`
      : quoteIdentifier(config.remote ?? name);
  const sql = baseType.startsWith("Enum") ? `toString(${raw})` : raw;
  return {
    name,
    dataType: serverDataType,
    kind,
    remoteType,
    baseType,
    nullable,
    storage: storageOf(kind, baseType),
    scale: scaledDecimalScale[serverDataType] ?? 0,
    sql,
  };
};

/**
 * Resolve the columns of a virtualized table to ClickHouse SQL, once per
 * table. Throws if the key field is not a column or a column type is not
 * supported.
 */
export const createTableMapping = ({
  remoteTable,
  keyField,
  columns,
  columnMapping = {},
  defaultSort,
}: ClickHouseTableConfig): TableMapping => {
  const mapped = new Map<string, MappedColumn>();
  for (const column of columns) {
    mapped.set(column.name, mapColumn(column, columnMapping[column.name]));
  }
  const key = mapped.get(keyField);
  if (key === undefined) {
    throw Error(`[ClickHouse] key field ${keyField} is not a column`);
  }
  return {
    table: quoteTableName(remoteTable),
    key,
    columns: mapped,
    defaultSort,
  };
};
