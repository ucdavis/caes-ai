import { Ajv2020 } from "ajv/dist/2020.js";
import type { SchemaEnv } from "ajv/dist/compile/index.js";
import addFormats from "ajv-formats";

/** Compile one independent schema without retaining a process-wide schema cache. */
export function compileToolSchema(schema: Record<string, unknown>): (value: unknown) => boolean {
  const schemas: SchemaEnv[] = [];
  const compiler = new Ajv2020({
    allErrors: true,
    strict: true,
    validateFormats: true,
    code: {
      process(source, schemaEnv) {
        if (schemaEnv) schemas.push(schemaEnv);
        return source;
      },
    },
  });
  (addFormats as unknown as (compiler: unknown) => void)(compiler);
  const validate = compiler.compile(schema);
  if ("$async" in validate) throw new Error("Tool schemas must validate synchronously.");
  const validators = schemas.map((entry) => entry.validate!);
  return (value) => {
    try {
      return validate(value);
    } finally {
      for (const validator of validators) {
        validator.errors = null;
        if (validator.evaluated?.dynamicProps) delete validator.evaluated.props;
        if (validator.evaluated?.dynamicItems) delete validator.evaluated.items;
      }
    }
  };
}
