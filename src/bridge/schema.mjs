// Lightweight zero-dependency JSON Schema validator for MCP and Codex dynamic tools.
// Supports standard JSON Schema Draft 2020-12 subsets commonly used by tool specs:
// type, properties, required, additionalProperties, enum, items, minLength, maxLength,
// minimum, maximum, and nullable arrays like ["string", "null"].

function normalizeSchema(schema) {
  if (!schema || typeof schema !== 'object') {
    return { type: 'object', properties: {}, additionalProperties: true };
  }
  if (schema.type || schema.properties || schema.anyOf || schema.oneOf) {
    const { $schema, ...rest } = schema;
    return rest.type ? rest : { type: 'object', ...rest };
  }
  // Shorthand map of propertyName -> propertySchema
  return { type: 'object', properties: schema, additionalProperties: false };
}

function matchesType(val, type) {
  if (Array.isArray(type)) return type.some((t) => matchesType(val, t));
  switch (type) {
    case 'null':
      return val === null;
    case 'boolean':
      return typeof val === 'boolean';
    case 'string':
      return typeof val === 'string';
    case 'number':
      return typeof val === 'number' && Number.isFinite(val);
    case 'integer':
      return typeof val === 'number' && Number.isInteger(val);
    case 'array':
      return Array.isArray(val);
    case 'object':
      return val !== null && typeof val === 'object' && !Array.isArray(val);
    default:
      return true;
  }
}

function validateValue(schema, value, path = '$', strictObjects = false) {
  if (!schema || typeof schema !== 'object') return null;

  if (schema.type && !matchesType(value, schema.type)) {
    return `${path}: expected ${Array.isArray(schema.type) ? schema.type.join('|') : schema.type}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `${path}: must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`;
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      return `${path}: string shorter than minLength ${schema.minLength}`;
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      return `${path}: string longer than maxLength ${schema.maxLength}`;
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      return `${path}: number below minimum ${schema.minimum}`;
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      return `${path}: number above maximum ${schema.maximum}`;
    }
  }

  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      const err = validateValue(schema.items, value[i], `${path}[${i}]`, strictObjects);
      if (err) return err;
    }
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const props = schema.properties || {};
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
          return `${path}.${reqKey}: required`;
        }
      }
    }
    const disallowExtra = schema.additionalProperties === false || (strictObjects && schema.additionalProperties !== true);
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (Object.hasOwn(props, k)) {
        const err = validateValue(props[k], v, `${path}.${k}`, strictObjects);
        if (err) return err;
      } else if (disallowExtra) {
        return `${path}.${k}: unexpected property`;
      }
    }
  }

  return null;
}

export function toToolJsonSchema(inputSchema) {
  return normalizeSchema(inputSchema);
}

export function validateToolArgs(inputSchema, args, { strict = false } = {}) {
  const normalized = normalizeSchema(inputSchema);
  const data = args === undefined || args === null ? {} : args;
  const err = validateValue(normalized, data, '$', strict);
  if (err) return { ok: false, error: err };
  return { ok: true, data };
}
