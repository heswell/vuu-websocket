import { toProtocolValue } from "@heswell/vuu-viewport";
import type { VuuRowDataItemType } from "@vuu-ui/vuu-protocol-types";
import type { MappedColumn } from "./mapping.ts";

/** A cell value in protocol form; null for a NULL or an unknown column */
export type CellValue = VuuRowDataItemType | null;

/** Converts one value of a JSONCompactEachRow result to its protocol form */
export type Decoder = (value: unknown) => CellValue;

const INTEGER = /^-?\d+$/;

/**
 * 64-bit integers arrive quoted (output_format_json_quote_64bit_integers):
 * a number when it is exact, else its decimal string, as toProtocolValue
 * emits a bigint.
 */
const decodeInteger: Decoder = (value) => {
  if (typeof value === "string" && INTEGER.test(value)) {
    return toProtocolValue(BigInt(value));
  }
  return value as CellValue;
};

const decodeBoolean: Decoder = (value) => {
  if (value === null || typeof value === "boolean") return value;
  // UInt8 columns mapped as boolean
  return value === 1 || value === "1" || value === "true";
};

const decodePlain: Decoder = (value) => value as CellValue;

/** The decoder for a column's value, as valueSql selects it */
export const decoderFor = (column: MappedColumn): Decoder => {
  switch (column.kind) {
    case "int":
    case "long":
    case "epochMillis":
    case "epochNanos":
    case "scaledDecimal":
      return decodeInteger;
    case "boolean":
      return decodeBoolean;
    default:
      return decodePlain;
  }
};
