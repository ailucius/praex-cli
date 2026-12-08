import { Schema, SchemaGetter, SchemaTransformation } from "effect"

export const QueryBoolean = Schema.Literals(["true", "false"]).pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transform((value) => value === "true"),
    encode: SchemaGetter.transform((value) => (value ? "true" : "false")),
  }),
)

export const QueryBooleanOpenApi = {
  anyOf: [{ type: "boolean" }, { type: "string", enum: ["true", "false"] }],
}

// A number query field. `Schema.NumberFromString` decodes "abc" to NaN, "Infinity" to Infinity and
// "" or " " to 0, all as success; this rejects them, so a bad number is a 400 instead of a wrong answer.
export const QueryNumber = Schema.Trimmed.check(Schema.isNonEmpty())
  .annotate({ expected: "a string that will be decoded as a finite number" })
  .pipe(Schema.decodeTo(Schema.Finite, SchemaTransformation.numberFromString))
