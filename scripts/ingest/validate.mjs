import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

const CJK_RE = /[\u4e00-\u9fff]/;

function isIsoDateTime(value) {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function isValidUri(value) {
  if (typeof value !== "string") return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function checkType(value, expectedType) {
  const types = Array.isArray(expectedType) ? expectedType : [expectedType];
  return types.some((t) => {
    if (t === "null") return value === null;
    if (t === "array") return Array.isArray(value);
    if (t === "integer") return typeof value === "number" && Number.isInteger(value);
    if (t === "number") return typeof value === "number" && !Number.isNaN(value);
    if (t === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
    return typeof value === t;
  });
}

function resolveRef(ref, rootSchema) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) return null;
  const parts = ref.slice(2).split("/");
  let curr = rootSchema;
  for (const part of parts) {
    if (curr && typeof curr === "object" && part in curr) {
      curr = curr[part];
    } else {
      return null;
    }
  }
  return curr;
}

export function validateAgainstSchema(data, schema, pointer = "$", rootSchema = schema) {
  const errors = [];

  if (schema.$ref) {
    const targetSchema = resolveRef(schema.$ref, rootSchema);
    if (!targetSchema) {
      errors.push(`${pointer}: unresolved $ref "${schema.$ref}"`);
      return errors;
    }
    return validateAgainstSchema(data, targetSchema, pointer, rootSchema);
  }

  if (schema.type && !checkType(data, schema.type)) {
    errors.push(`${pointer}: expected type ${JSON.stringify(schema.type)}, got ${data === null ? "null" : Array.isArray(data) ? "array" : typeof data}`);
    return errors;
  }

  if (schema.const !== undefined && data !== schema.const) {
    errors.push(`${pointer}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(data)}`);
  }

  if (schema.enum && !schema.enum.includes(data)) {
    errors.push(`${pointer}: value ${JSON.stringify(data)} not in enum ${JSON.stringify(schema.enum)}`);
  }

  if (typeof data === "string") {
    if (schema.pattern && !(new RegExp(schema.pattern).test(data))) {
      errors.push(`${pointer}: string "${data}" does not match pattern ${schema.pattern}`);
    }
    if (schema.format === "uri" && !isValidUri(data)) {
      errors.push(`${pointer}: invalid URI "${data}"`);
    }
    if (schema.format === "date-time" && !isIsoDateTime(data)) {
      errors.push(`${pointer}: invalid date-time "${data}"`);
    }
  }

  if (typeof data === "number") {
    if (schema.minimum !== undefined && data < schema.minimum) {
      errors.push(`${pointer}: ${data} < minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && data > schema.maximum) {
      errors.push(`${pointer}: ${data} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(data)) {
    if (schema.minItems !== undefined && data.length < schema.minItems) {
      errors.push(`${pointer}: array length ${data.length} < minItems ${schema.minItems}`);
    }
    if (schema.items) {
      data.forEach((item, idx) => {
        errors.push(...validateAgainstSchema(item, schema.items, `${pointer}[${idx}]`, rootSchema));
      });
    }
  }

  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    if (schema.required) {
      for (const reqKey of schema.required) {
        if (!(reqKey in data)) {
          errors.push(`${pointer}: missing required property "${reqKey}"`);
        }
      }
    }
    const patternEntries = schema.patternProperties
      ? Object.entries(schema.patternProperties).map(([pat, subSchema]) => [new RegExp(pat), subSchema])
      : [];

    if (schema.additionalProperties === false && (schema.properties || patternEntries.length > 0)) {
      for (const key of Object.keys(data)) {
        const inProps = Boolean(schema.properties && key in schema.properties);
        const inPatterns = patternEntries.some(([re]) => re.test(key));
        if (!inProps && !inPatterns) {
          errors.push(`${pointer}: unexpected property "${key}"`);
        }
      }
    }
    if (schema.properties) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (key in data) {
          errors.push(...validateAgainstSchema(data[key], propSchema, `${pointer}.${key}`, rootSchema));
        }
      }
    }
    if (patternEntries.length > 0) {
      for (const [key, val] of Object.entries(data)) {
        for (const [re, subSchema] of patternEntries) {
          if (re.test(key)) {
            errors.push(...validateAgainstSchema(val, subSchema, `${pointer}.${key}`, rootSchema));
          }
        }
      }
    }
  }

  return errors;
}

export async function validateJsonFile(dataPath, schemaPath) {
  const [rawData, rawSchema] = await Promise.all([
    readFile(dataPath, "utf8"),
    readFile(schemaPath, "utf8")
  ]);
  const data = JSON.parse(rawData);
  const schema = JSON.parse(rawSchema);
  const errors = validateAgainstSchema(data, schema);

  if (schemaPath.endsWith("models.schema.json") && Array.isArray(data?.models)) {
    const seenIds = new Set();
    const knownKeys = new Set();
    for (const m of data.models) {
      if (m.id) {
        if (seenIds.has(m.id)) {
          errors.push(`$.models: duplicate model id "${m.id}"`);
        }
        seenIds.add(m.id);
        knownKeys.add(m.id);
      }
      if (m.api_model_id) knownKeys.add(m.api_model_id);
      if (Array.isArray(m.aliases)) {
        for (const a of m.aliases) knownKeys.add(a);
      }
    }
    const enumMap = data.normalization_rules?.enum_mappings;
    if (enumMap && typeof enumMap === "object") {
      for (const [enumKey, targetId] of Object.entries(enumMap)) {
        if (!knownKeys.has(targetId)) {
          errors.push(`$.normalization_rules.enum_mappings.${enumKey}: target "${targetId}" not found in models`);
        }
      }
    }
  }

  const isUpdatesSchema = schemaPath.endsWith("updates.schema.json");
  const exemptCjk = isUpdatesSchema ? (pointer) => /^\$\.items\[\d+\]\.(title|summary)$/.test(pointer) : null;
  validateNoCjkInPrimaryFields(data, "$", errors, false, exemptCjk);

  return errors;
}

export function validateNoCjkInPrimaryFields(
  value,
  pointer = "$",
  errors = [],
  inZhField = false,
  exemptFn = null
) {
  if (typeof value === "string") {
    if (!inZhField && !(exemptFn && exemptFn(pointer)) && CJK_RE.test(value)) {
      errors.push(`${pointer}: non-*_zh primary field contains CJK characters`);
    }
    return errors;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      validateNoCjkInPrimaryFields(value[i], `${pointer}[${i}]`, errors, inZhField, exemptFn);
    }
    return errors;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, val] of Object.entries(value)) {
      const childInZh = inZhField || key.endsWith("_zh");
      validateNoCjkInPrimaryFields(val, `${pointer}.${key}`, errors, childInZh, exemptFn);
    }
  }
  return errors;
}

export async function validateAtomFile(atomPath) {
  const xml = await readFile(atomPath, "utf8");
  const errors = [];
  if (!xml.startsWith('<?xml version="1.0"')) {
    errors.push("feed.atom missing XML declaration");
  }
  if (!xml.includes('<feed xmlns="http://www.w3.org/2005/Atom">') || !xml.trimEnd().endsWith("</feed>")) {
    errors.push("feed.atom missing valid <feed> root element");
  }
  const openEntries = (xml.match(/<entry>/g) ?? []).length;
  const closeEntries = (xml.match(/<\/entry>/g) ?? []).length;
  if (openEntries !== closeEntries) {
    errors.push(`feed.atom mismatched <entry> tags (${openEntries} open vs ${closeEntries} close)`);
  }
  // Check for unescaped ampersands
  const badAmp = xml.match(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/);
  if (badAmp) {
    errors.push(`feed.atom contains unescaped ampersand near "${badAmp[0]}"`);
  }
  return errors;
}

export async function validateAll({ target = "public" } = {}) {
  const schemasDir = path.join(REPO_ROOT, "data/schemas/v1");
  const pairs =
    target === "curated"
      ? [
          ["data/curated/channels.json", "channels.schema.json"],
          ["data/curated/models.json", "models.schema.json"],
          ["data/curated/chronicle.json", "chronicle.schema.json"],
          ["data/curated/diagnosis.json", "diagnosis.schema.json"],
          ["data/curated/quotas.json", "quotas.schema.json"]
        ]
      : [
          ["data/v1/channels.json", "channels.schema.json"],
          ["data/v1/models.json", "models.schema.json"],
          ["data/v1/providers/google/models.json", "models.schema.json"],
          ["data/v1/chronicle.json", "chronicle.schema.json"],
          ["data/v1/diagnosis.json", "diagnosis.schema.json"],
          ["data/v1/quotas.json", "quotas.schema.json"],
          ["data/v1/status.json", "status.schema.json"],
          ["data/v1/updates.json", "updates.schema.json"]
        ];

  const allErrors = [];
  for (const [relData, schemaName] of pairs) {
    const errs = await validateJsonFile(
      path.join(REPO_ROOT, relData),
      path.join(schemasDir, schemaName)
    );
    for (const err of errs) {
      allErrors.push(`${relData}: ${err}`);
    }
  }

  // Cross-file referential integrity check against channels.json
  const channelsRel = target === "curated" ? "data/curated/channels.json" : "data/v1/channels.json";
  const modelsRel = target === "curated" ? "data/curated/models.json" : "data/v1/models.json";
  const diagnosisRel = target === "curated" ? "data/curated/diagnosis.json" : "data/v1/diagnosis.json";
  try {
    const [channelsData, modelsData, diagnosisData] = await Promise.all([
      readFile(path.join(REPO_ROOT, channelsRel), "utf8").then(JSON.parse),
      readFile(path.join(REPO_ROOT, modelsRel), "utf8").then(JSON.parse),
      readFile(path.join(REPO_ROOT, diagnosisRel), "utf8").then(JSON.parse)
    ]);
    const validChannelIds = new Set();
    for (const ch of channelsData.auth_channels ?? []) {
      if (ch.channel_id) validChannelIds.add(ch.channel_id);
      if (Array.isArray(ch.aliases)) {
        for (const alias of ch.aliases) validChannelIds.add(alias);
      }
    }
    const activeAgyModels = (modelsData.models ?? []).filter(
      (m) => m.lifecycle === "active" && Array.isArray(m.availability?.products) && m.availability.products.includes("agy")
    );
    if (activeAgyModels.length < 1) {
      allErrors.push(`${modelsRel}: expected at least 1 active model with availability.products including "agy"`);
    }
    for (const m of modelsData.models ?? []) {
      if (m.channels && typeof m.channels === "object") {
        for (const chKey of Object.keys(m.channels)) {
          if (!validChannelIds.has(chKey)) {
            allErrors.push(`${modelsRel}: model "${m.id}" references unregistered channel "${chKey}"`);
          }
        }
      }
    }
    for (const entry of diagnosisData.entries ?? []) {
      for (const mode of entry.applicable_auth_modes ?? []) {
        if (!validChannelIds.has(mode)) {
          allErrors.push(`${diagnosisRel}: entry "${entry.id}" applicable_auth_modes references unregistered channel "${mode}"`);
        }
      }
      if (entry.channel_variants && typeof entry.channel_variants === "object") {
        for (const chKey of Object.keys(entry.channel_variants)) {
          if (!validChannelIds.has(chKey)) {
            allErrors.push(`${diagnosisRel}: entry "${entry.id}" channel_variants references unregistered channel "${chKey}"`);
          }
        }
      }
    }
  } catch (err) {
    allErrors.push(`cross-file channel validation failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (target !== "curated") {
    const atomErrs = await validateAtomFile(path.join(REPO_ROOT, "feed.atom"));
    allErrors.push(...atomErrs);
  }

  return allErrors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv.includes("--curated") ? "curated" : "public";
  const errors = await validateAll({ target: mode });
  if (errors.length > 0) {
    console.error(`[validate] FAILED (${errors.length} error(s)):\n` + errors.map((e) => `  - ${e}`).join("\n"));
    process.exit(1);
  }
  console.log(`[validate] PASSED (${mode})`);
}
