// The Coach's answer on the Home Assistant path (contract §6.3): is there a JSON object in it,
// does it have the shape openGym asked for, and was it cut off. Home Assistant's AI Task takes
// no JSON schema the add-on can rely on (it differs per HA version and per AI integration), so
// the shape openGym's request names is checked here, by the add-on, and nowhere else.
//
// Nothing here changes an answer: it is either passed on as the model wrote it or as the JSON
// object found in it, never "fixed up".

/** The JSON object in `text`, found exactly the way upstream's api/coach/core/parse.js
 *  extractJSON finds it (no looser): <think> blocks dropped, then the whole text, then the first
 *  ``` fence, then first "{" to last "}". `{ value }` or `{ error }`. */
export function extractJson(text) {
  let body = String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  const closing = body.lastIndexOf('</think>');
  if (closing >= 0) body = body.slice(closing + '</think>'.length);
  const raw = body.trim();
  if (!raw) return { error: 'the answer was empty' };
  try { return { value: JSON.parse(raw) }; } catch { /* keep looking */ }
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) {
    try { return { value: JSON.parse(fenced[1]) }; } catch { /* keep looking */ }
  }
  const first = raw.indexOf('{'), last = raw.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return { value: JSON.parse(raw.slice(first, last + 1)) }; } catch { /* give up */ }
  }
  return { error: 'the answer was not JSON' };
}

/** True when the JSON object that starts at the first "{" never closes: an open string, or more
 *  brackets opened than closed. That is what an answer cut off at an output limit looks like. */
export function endsMidStructure(text) {
  let body = String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  const closing = body.lastIndexOf('</think>');
  if (closing >= 0) body = body.slice(closing + '</think>'.length);
  const start = body.indexOf('{');
  if (start < 0) return false;
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < body.length; i++) {
    const c = body[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      depth--;
      // Closed (or more closed than opened): whatever is wrong with it, it is not cut off.
      if (depth <= 0) return false;
    }
  }
  return inString || depth > 0;
}

// The JSON Schema keywords upstream's api/coach/core/schemas.js uses, and so all this checks.
// strictSchema (adapters/openai.js) only adds `additionalProperties: false`, also covered.
const KNOWN = new Set(['type', 'properties', 'required', 'items', 'maxItems', 'enum', 'additionalProperties']);
const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

/** The first thing in `schema` this validator cannot judge (a keyword, or a value of one), or
 *  null when it can judge all of it. A schema it cannot judge is not checked at all. */
export function unsupportedIn(schema, at = '$') {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return `${at} is not a schema`;
  for (const key of Object.keys(schema)) if (!KNOWN.has(key)) return `${at}.${key}`;
  const { type, properties, required, items, maxItems, additionalProperties } = schema;
  if (type !== undefined) {
    const list = Array.isArray(type) ? type : [type];
    if (!list.length || !list.every(t => TYPES.has(t))) return `${at}.type`;
  }
  if (properties !== undefined) {
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return `${at}.properties`;
    for (const [k, v] of Object.entries(properties)) {
      const bad = unsupportedIn(v, `${at}.properties.${k}`);
      if (bad) return bad;
    }
  }
  if (required !== undefined && !(Array.isArray(required) && required.every(r => typeof r === 'string'))) return `${at}.required`;
  if (items !== undefined) {
    const bad = unsupportedIn(items, `${at}.items`);
    if (bad) return bad;
  }
  if (maxItems !== undefined && !(Number.isInteger(maxItems) && maxItems >= 0)) return `${at}.maxItems`;
  if (schema.enum !== undefined && !Array.isArray(schema.enum)) return `${at}.enum`;
  if (additionalProperties !== undefined && typeof additionalProperties !== 'boolean') return `${at}.additionalProperties`;
  return null;
}

const typeOf = v => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const fits = (v, t) => (t === 'integer' ? Number.isInteger(v) : t === 'number' ? typeof v === 'number' && Number.isFinite(v) : typeOf(v) === t);
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const MAX_ERRORS = 20;

/** What is wrong with `value` against a schema unsupportedIn() accepted: a list of short
 *  messages naming the place ($.changes[0].why), empty when nothing is. */
export function validate(value, schema) {
  const errors = [];
  const walk = (v, s, at) => {
    if (errors.length >= MAX_ERRORS) return;
    if (s.type !== undefined) {
      const list = Array.isArray(s.type) ? s.type : [s.type];
      if (!list.some(t => fits(v, t))) { errors.push(`${at} must be ${list.join(' or ')}, not ${typeOf(v)}`); return; }
    }
    if (s.enum !== undefined && !s.enum.some(e => sameJson(e, v))) errors.push(`${at} must be one of ${s.enum.map(e => JSON.stringify(e)).join(', ')}`);
    if (typeOf(v) === 'object') {
      for (const r of s.required || []) if (!Object.hasOwn(v, r)) errors.push(`${at}.${r} is required`);
      const props = s.properties || {};
      for (const [k, child] of Object.entries(v)) {
        if (Object.hasOwn(props, k)) walk(child, props[k], `${at}.${k}`);
        else if (s.additionalProperties === false) errors.push(`${at}.${k} is not allowed`);
      }
    }
    if (typeOf(v) === 'array') {
      if (s.maxItems !== undefined && v.length > s.maxItems) errors.push(`${at} must have at most ${s.maxItems} items`);
      if (s.items) v.forEach((item, i) => walk(item, s.items, `${at}[${i}]`));
    }
  };
  walk(value, schema, '$');
  return errors.slice(0, MAX_ERRORS);
}

/**
 * One answer, judged. `format` is the request's response_format. `schema` is null when the
 * request names none or names one unsupportedIn() refuses.
 *   { text, extracted, value?, errors, truncated, valid }
 * `valid` is true when no shape was asked for, or the JSON object matches the schema.
 */
export function judge(text, { wantsJson, schema }) {
  if (!wantsJson) return { text, extracted: false, errors: [], truncated: false, valid: true };
  const found = extractJson(text);
  if (found.error) {
    return { text, extracted: false, errors: [found.error], truncated: endsMidStructure(text), valid: false };
  }
  const errors = schema ? validate(found.value, schema) : [];
  return { text, extracted: true, value: found.value, errors, truncated: false, valid: errors.length === 0 };
}
