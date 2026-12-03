/**
 * Read-only Feishu Base metadata helpers.
 *
 * This module intentionally has no record or write APIs.  The value returned
 * by the SDK is reduced to the stable identifiers and display names that the
 * local workflow catalogue needs; credentials and SDK error text never leave
 * this process.
 */

const BASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u;
const FEISHU_LINK_HOST_SUFFIXES = ["feishu.cn"];

function fail(message, code = "INVALID_BASE_LINK") {
  const error = new Error(message);
  error.code = code;
  return error;
}

function identifier(value, name) {
  if (typeof value !== "string") {
    throw fail(`${name} is invalid`, "FEISHU_METADATA_INVALID_RESPONSE");
  }
  const result = value.trim();
  if (!BASE_ID_PATTERN.test(result)) {
    throw fail(`${name} is invalid`, "FEISHU_METADATA_INVALID_RESPONSE");
  }
  return result;
}

function displayName(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw fail(`${name} is invalid`, "FEISHU_METADATA_INVALID_RESPONSE");
  }
  const result = value.trim();
  if (/^[\u0000-\u001f\u007f]/u.test(result) || /[\u0000-\u001f\u007f]/u.test(result)) {
    throw fail(`${name} is invalid`, "FEISHU_METADATA_INVALID_RESPONSE");
  }
  return result;
}

function baseLinkError() {
  // Do not include the user-supplied URL in this error.  Apart from keeping
  // responses safe, this prevents a pasted token from being copied into logs.
  return fail("Base link is invalid", "INVALID_BASE_LINK");
}

function parseIdentifier(value, name) {
  if (typeof value !== "string" || !BASE_ID_PATTERN.test(value.trim())) {
    throw baseLinkError();
  }
  return value.trim();
}

function isFeishuLinkHost(hostname) {
  const normalized = typeof hostname === "string" ? hostname.toLowerCase() : "";
  return FEISHU_LINK_HOST_SUFFIXES.some((suffix) => (
    normalized === suffix || normalized.endsWith(`.${suffix}`)
  ));
}

/**
 * Parse a direct Base URL or a Wiki URL that may point to a Base. Wiki tokens
 * stay distinct until the official API confirms the node type and resolves
 * the real Base token.
 */
export function parseBaseLink(input) {
  if (typeof input !== "string" || input.trim() === "") throw baseLinkError();
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    throw baseLinkError();
  }
  if (url.protocol !== "https:"
    || url.username !== ""
    || url.password !== ""
    || !isFeishuLinkHost(url.hostname)) throw baseLinkError();

  const segments = url.pathname.split("/");
  if (segments.length !== 3
    || segments[0] !== ""
    || !["base", "wiki"].includes(segments[1])) {
    throw baseLinkError();
  }
  const sourceType = segments[1];
  const sourceToken = parseIdentifier(segments[2], `${sourceType} token`);

  const tableValues = url.searchParams.getAll("table");
  if (tableValues.length > 1 || tableValues.some((value) => value.trim() === "")) {
    throw baseLinkError();
  }
  const tableId = tableValues.length === 1
    ? parseIdentifier(tableValues[0], "table id")
    : undefined;
  const parsed = sourceType === "base"
    ? { baseToken: sourceToken }
    : { wikiToken: sourceToken };
  return tableId ? { ...parsed, tableId } : parsed;
}

function sdkMethod(client, path, method) {
  const value = client?.bitable?.v1?.[path]?.[method];
  if (typeof value !== "function") {
    const error = new Error("Feishu metadata client is unavailable");
    error.code = "FEISHU_METADATA_CLIENT_INVALID";
    throw error;
  }
  return value.bind(client.bitable.v1[path]);
}

function wikiNodeMethod(client) {
  const value = client?.wiki?.v2?.space?.getNode;
  if (typeof value !== "function") {
    const error = new Error("Feishu metadata client is unavailable");
    error.code = "FEISHU_METADATA_CLIENT_INVALID";
    throw error;
  }
  return value.bind(client.wiki.v2.space);
}

function assertSuccess(response) {
  if (!response || response.code !== 0) {
    const error = new Error("Feishu Base metadata request failed");
    error.code = "FEISHU_METADATA_READ_FAILED";
    error.status = 502;
    // Keep the SDK response only as a non-enumerable diagnostic cause.  The
    // HTTP layer serializes the safe error code and generic message instead.
    Object.defineProperty(error, "sdkCode", {
      value: response?.code,
      enumerable: false,
    });
    throw error;
  }
  return response;
}

async function callSdk(method, request) {
  let response;
  try {
    response = await method(request);
  } catch (cause) {
    const error = fail("Feishu Base metadata request failed", "FEISHU_METADATA_READ_FAILED");
    error.status = 502;
    Object.defineProperty(error, "cause", { value: cause, enumerable: false });
    throw error;
  }
  return assertSuccess(response);
}

function responseItems(response) {
  const data = response?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw fail("Feishu metadata response is invalid", "FEISHU_METADATA_INVALID_RESPONSE");
  }
  const items = data.items;
  if (!Array.isArray(items)) {
    throw fail("Feishu metadata response is invalid", "FEISHU_METADATA_INVALID_RESPONSE");
  }
  return items;
}

async function readAllPages(method, initialRequest) {
  const items = [];
  let request = initialRequest;
  const seenPageTokens = new Set();
  while (true) {
    const response = await callSdk(method, request);
    items.push(...responseItems(response));
    const data = response.data ?? {};
    if (!data.has_more) return items;
    const pageToken = typeof data.page_token === "string" ? data.page_token.trim() : "";
    if (!pageToken || seenPageTokens.has(pageToken)) {
      throw fail("Feishu metadata pagination is invalid", "FEISHU_METADATA_INVALID_RESPONSE");
    }
    seenPageTokens.add(pageToken);
    request = {
      path: initialRequest.path,
      params: { page_token: pageToken },
    };
  }
}

function normalizeOption(value, index) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw fail(`Feishu field option ${index} is invalid`, "FEISHU_METADATA_INVALID_RESPONSE");
  }
  const id = identifier(value.id ?? value.option_id, `field option ${index} id`);
  const rawName = value.name ?? value.option_name;
  if (typeof rawName === "string" && /[\u0000-\u001f\u007f-\u009f]/u.test(rawName)) {
    throw fail(`field option ${index} name is invalid`, "FEISHU_METADATA_INVALID_RESPONSE");
  }
  if (typeof rawName === "string" && rawName.trim() === "") {
    return null;
  }
  const name = displayName(rawName, `field option ${index} name`);
  const option = { id, name };
  if (Number.isInteger(value.color)) option.color = value.color;
  return option;
}

function normalizeField(value, index) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw fail(`Feishu field ${index} is invalid`, "FEISHU_METADATA_INVALID_RESPONSE");
  }
  const fieldId = identifier(value.field_id ?? value.fieldId ?? value.id, `field ${index} id`);
  const fieldName = displayName(
    value.field_name ?? value.fieldName ?? value.name,
    `field ${index} name`,
  );
  const optionsSource = value.property?.options ?? value.options ?? [];
  if (!Array.isArray(optionsSource)) {
    throw fail(`Feishu field ${index} options are invalid`, "FEISHU_METADATA_INVALID_RESPONSE");
  }
  return {
    fieldId,
    fieldName,
    type: value.type ?? null,
    uiType: value.ui_type ?? value.uiType ?? null,
    options: optionsSource.map(normalizeOption).filter((option) => option !== null),
  };
}

function normalizeTable(value, index) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw fail(`Feishu table ${index} is invalid`, "FEISHU_METADATA_INVALID_RESPONSE");
  }
  return {
    tableId: identifier(value.table_id ?? value.tableId ?? value.id, `table ${index} id`),
    tableName: displayName(value.name ?? value.table_name ?? value.tableName, `table ${index} name`),
  };
}

function normalizeApp(response, baseToken) {
  const data = response?.data;
  const app = data?.app && typeof data.app === "object" ? data.app : data;
  if (!app || typeof app !== "object" || Array.isArray(app)) {
    throw fail("Feishu Base response is invalid", "FEISHU_METADATA_INVALID_RESPONSE");
  }
  const responseToken = app.app_token ?? app.appToken ?? app.base_token ?? app.baseToken;
  if (responseToken !== undefined && identifier(responseToken, "Base token") !== baseToken) {
    throw fail("Feishu Base response does not match the requested Base", "FEISHU_METADATA_INVALID_RESPONSE");
  }
  return {
    baseToken,
    baseName: displayName(app.name ?? app.app_name ?? app.base_name, "Base name"),
  };
}

function normalizeWikiBase(response, wikiToken) {
  const node = response?.data?.node;
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    throw fail("Feishu Wiki response is invalid", "FEISHU_METADATA_INVALID_RESPONSE");
  }
  if (node.node_token !== undefined
    && identifier(node.node_token, "Wiki node token") !== wikiToken) {
    throw fail(
      "Feishu Wiki response does not match the requested node",
      "FEISHU_METADATA_INVALID_RESPONSE",
    );
  }
  if (node.obj_type !== "bitable") {
    const error = fail("Feishu Wiki node is not a Base", "FEISHU_WIKI_NOT_BASE");
    error.status = 400;
    throw error;
  }
  return identifier(node.obj_token, "Base token");
}

/**
 * Build an adapter around the official SDK client. Direct Base previews only
 * invoke bitable read APIs; Wiki previews first invoke `wiki.v2.space.getNode`
 * to resolve the real Base token.
 */
export function createFeishuBaseMetadataReader({ client } = {}) {
  const getApp = sdkMethod(client, "app", "get");
  const listTable = sdkMethod(client, "appTable", "list");
  const listField = sdkMethod(client, "appTableField", "list");

  async function resolveSource(parsed) {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw baseLinkError();
    const tableId = parsed.tableId === undefined
      ? undefined
      : parseIdentifier(parsed.tableId, "table id");
    if (parsed.baseToken !== undefined) {
      const baseToken = parseIdentifier(parsed.baseToken, "Base token");
      return tableId ? { baseToken, tableId } : { baseToken };
    }
    if (parsed.wikiToken !== undefined) {
      const wikiToken = parseIdentifier(parsed.wikiToken, "Wiki token");
      const response = await callSdk(wikiNodeMethod(client), {
        params: { token: wikiToken, obj_type: "wiki" },
      });
      const baseToken = normalizeWikiBase(response, wikiToken);
      return tableId ? { baseToken, tableId } : { baseToken };
    }
    throw baseLinkError();
  }

  async function readBase(baseToken) {
    const normalizedToken = identifier(baseToken, "Base token");
    const response = await callSdk(getApp, { path: { app_token: normalizedToken } });
    return normalizeApp(response, normalizedToken);
  }

  async function listTables(baseToken) {
    const normalizedToken = identifier(baseToken, "Base token");
    const items = await readAllPages(listTable, { path: { app_token: normalizedToken } });
    return items.map(normalizeTable);
  }

  async function listFields(baseToken, tableId) {
    const normalizedToken = identifier(baseToken, "Base token");
    const normalizedTableId = identifier(tableId, "table id");
    const items = await readAllPages(listField, {
      path: { app_token: normalizedToken, table_id: normalizedTableId },
    });
    return items.map(normalizeField);
  }

  async function preview(input) {
    const parsed = typeof input === "string" ? parseBaseLink(input) : input;
    const { baseToken, tableId } = await resolveSource(parsed);
    const base = await readBase(baseToken);
    const tables = await listTables(baseToken);
    const selected = tableId === undefined ? tables : tables.filter((table) => table.tableId === tableId);
    if (tableId !== undefined && selected.length === 0) {
      const error = new Error("Feishu table was not found");
      error.code = "FEISHU_TABLE_NOT_FOUND";
      throw error;
    }
    const resultTables = [];
    for (const table of selected) {
      resultTables.push({
        ...table,
        fields: await listFields(baseToken, table.tableId),
      });
    }
    return { ...base, tables: resultTables };
  }

  async function validateSubject(subject) {
    const baseToken = identifier(subject?.baseToken, "Base token");
    const tableId = identifier(subject?.tableId, "table id");
    const metadata = await preview({ baseToken, tableId });
    if (subject?.workflowTemplate !== undefined || subject?.vmWorkflow !== undefined) {
      assertVmSubjectMetadata(subject, metadata);
    } else if (subject?.statusField && subject?.stages) {
      assertPhasedSubjectMetadata(subject, metadata);
    } else {
      assertSubjectMetadata(subject, metadata);
    }
  }

  return Object.freeze({ readBase, listTables, listFields, preview, validateSubject });
}

function subjectCodeFieldName(subject) {
  const route = subject?.packageRoute;
  const fieldId = route?.subjectCodeFieldId ?? null;
  const metadataField = fieldId && Array.isArray(subject?.metadata?.fields)
    ? subject.metadata.fields.find((field) => (
      field?.fieldId === fieldId || field?.id === fieldId
    ))
    : null;
  return route?.subjectCodeFieldName
    ?? route?.fieldName
    ?? route?.subjectCodeField?.fieldName
    ?? route?.subjectCodeField?.name
    ?? subject?.subjectCodeFieldName
    ?? subject?.metadata?.subjectCodeFieldName
    ?? subject?.metadata?.subjectCode?.fieldName
    ?? subject?.metadata?.subjectCode?.name
    ?? metadataField?.fieldName
    ?? metadataField?.name
    ?? null;
}

function fieldBinding(subject, bindingName) {
  if (bindingName === "trigger") return subject?.trigger ?? null;
  if (bindingName === "title") return subject?.title ?? null;
  return {
    fieldId: subject?.packageRoute?.subjectCodeFieldId ?? null,
    fieldName: subjectCodeFieldName(subject),
  };
}

function metadataIssue(code, path, message, errorCode = code) {
  return { code, path, message, errorCode };
}

/**
 * Compare a saved subject snapshot with a normalized live metadata preview.
 * Both the enable path and share-import dry-run use this function so they
 * cannot silently diverge in what they consider a valid binding.
 */
export function compareSubjectMetadata(subject, metadata) {
  const issues = [];
  const basePath = `bases.${subject?.baseToken ?? "unknown"}`;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)
    || !Array.isArray(metadata.tables)) {
    return [metadataIssue(
      "FEISHU_METADATA_UNAVAILABLE",
      basePath,
      "Feishu returned unusable metadata for this Base",
      "FEISHU_METADATA_INVALID_RESPONSE",
    )];
  }
  if (metadata.baseToken !== subject?.baseToken) {
    issues.push(metadataIssue(
      "BASE_NOT_FOUND",
      basePath,
      "The configured Base is not present in the live metadata",
      "FEISHU_BASE_NOT_FOUND",
    ));
    return issues;
  }
  if (metadata.baseName !== subject?.baseName) {
    issues.push(metadataIssue(
      "BASE_NAME_MISMATCH",
      basePath,
      "The configured Base name no longer matches Feishu metadata",
    ));
  }

  const tableMatches = metadata.tables.filter((table) => table?.tableId === subject?.tableId);
  const subjectPath = `${basePath}.subjects.${subject?.tableId ?? "unknown"}`;
  if (tableMatches.length === 0) {
    issues.push(metadataIssue(
      "TABLE_NOT_FOUND",
      subjectPath,
      "The configured subject table is not present in this Base",
      "FEISHU_TABLE_NOT_FOUND",
    ));
    return issues;
  }
  if (tableMatches.length !== 1) {
    issues.push(metadataIssue(
      "FEISHU_METADATA_INVALID_RESPONSE",
      subjectPath,
      "Feishu returned ambiguous table metadata",
      "FEISHU_METADATA_INVALID_RESPONSE",
    ));
    return issues;
  }
  const [table] = tableMatches;
  if (table.tableName !== subject?.tableName) {
    issues.push(metadataIssue(
      "TABLE_NAME_MISMATCH",
      subjectPath,
      "The configured table name no longer matches Feishu metadata",
    ));
  }
  if (!Array.isArray(table.fields)) {
    issues.push(metadataIssue(
      "FEISHU_METADATA_UNAVAILABLE",
      `${subjectPath}.fields`,
      "Field metadata is unavailable for this table",
      "FEISHU_METADATA_INVALID_RESPONSE",
    ));
    return issues;
  }

  for (const bindingName of ["trigger", "title", "subjectCode"]) {
    const binding = fieldBinding(subject, bindingName);
    if (!binding?.fieldId) {
      if (bindingName === "trigger") {
        issues.push(metadataIssue(
          "FIELD_NOT_FOUND",
          `${subjectPath}.trigger.fieldId`,
          "The configured trigger field is missing",
          "INVALID_FIELD",
        ));
      }
      continue;
    }
    const fieldMatches = table.fields.filter((field) => field?.fieldId === binding.fieldId);
    const fieldPath = `${subjectPath}.${bindingName}.fieldId`;
    if (fieldMatches.length === 0) {
      issues.push(metadataIssue(
        "FIELD_NOT_FOUND",
        fieldPath,
        `The configured ${bindingName} field is not present in this table`,
        "INVALID_FIELD",
      ));
      continue;
    }
    if (fieldMatches.length !== 1) {
      issues.push(metadataIssue(
        "FEISHU_METADATA_INVALID_RESPONSE",
        fieldPath,
        `Feishu returned ambiguous ${bindingName} field metadata`,
        "FEISHU_METADATA_INVALID_RESPONSE",
      ));
      continue;
    }
    const [field] = fieldMatches;
    if (binding.fieldName && field.fieldName !== binding.fieldName) {
      issues.push(metadataIssue(
        "FIELD_NAME_MISMATCH",
        `${subjectPath}.${bindingName}.fieldName`,
        `The configured ${bindingName} field name no longer matches Feishu metadata`,
      ));
    }
    if (bindingName !== "trigger") continue;

    const startValue = subject?.trigger?.startValue;
    const optionId = subject?.trigger?.optionId === "" || subject?.trigger?.optionId === undefined
      ? null
      : subject?.trigger?.optionId;
    const options = Array.isArray(field.options) ? field.options : [];
    const select = isSelectField(field) || options.length > 0;
    if (!select) {
      if (optionId !== null) {
        issues.push(metadataIssue(
          "OPTION_NOT_FOUND",
          `${subjectPath}.trigger.optionId`,
          "A text trigger field cannot use a select option",
        ));
      }
      continue;
    }
    const matches = optionId === null
      ? options.filter((option) => option?.name === startValue)
      : options.filter((option) => option?.id === optionId && option?.name === startValue);
    if (matches.length !== 1) {
      issues.push(metadataIssue(
        matches.length === 0 ? "OPTION_NOT_FOUND" : "OPTION_AMBIGUOUS",
        `${subjectPath}.trigger.startValue`,
        optionId === null
          ? "The configured trigger start option is missing or ambiguous"
          : "The configured trigger option ID and name no longer match Feishu metadata",
      ));
    }
  }
  return issues;
}

export function assertSubjectMetadata(subject, metadata) {
  const baseToken = identifier(subject?.baseToken, "Base token");
  displayName(subject?.baseName, "configured Base name");
  identifier(subject?.tableId, "table id");
  displayName(subject?.tableName, "configured table name");
  identifier(subject?.trigger?.fieldId, "trigger field id");
  displayName(subject?.trigger?.fieldName, "configured trigger field name");
  displayName(subject?.trigger?.startValue, "configured start value");
  if (subject?.trigger?.optionId !== null
    && subject?.trigger?.optionId !== undefined
    && subject?.trigger?.optionId !== "") {
    identifier(subject.trigger.optionId, "trigger option id");
  }
  for (const bindingName of ["title", "subjectCode"]) {
    const binding = fieldBinding(subject, bindingName);
    if (bindingName === "title" && Boolean(binding?.fieldId) !== Boolean(binding?.fieldName)) {
      throw configurationChanged("Configured title field ID and name must be provided together");
    }
    if (bindingName === "subjectCode" && binding?.fieldName && !binding?.fieldId) {
      throw configurationChanged("Configured subject-code field name requires a field ID");
    }
    if (binding?.fieldId) identifier(binding.fieldId, `${bindingName} field id`);
    if (binding?.fieldName) displayName(binding.fieldName, `configured ${bindingName} field name`);
  }
  const issue = compareSubjectMetadata(subject, metadata)[0];
  if (!issue) return;
  const error = configurationChanged(issue.message);
  error.code = issue.errorCode === "FEISHU_TABLE_NOT_FOUND" ? "FEISHU_TABLE_NOT_FOUND" : "INVALID_FIELD";
  error.metadataCode = issue.code;
  error.path = issue.path;
  if (issue.errorCode === "FEISHU_METADATA_INVALID_RESPONSE") error.code = issue.errorCode;
  if (issue.errorCode === "FEISHU_BASE_NOT_FOUND") error.code = issue.errorCode;
  // Keep the validated token available only to local callers; it is not part
  // of serialized HTTP errors.
  void baseToken;
  throw error;
}

function configurationChanged(message) {
  const error = fail(message, "INVALID_FIELD");
  error.status = 409;
  return error;
}

function isSelectField(field) {
  if (field.type === 3 || field.type === 4) return true;
  const uiType = typeof field.uiType === "string"
    ? field.uiType.replace(/[^A-Za-z]/gu, "").toLowerCase()
    : "";
  return uiType === "singleselect" || uiType === "multiselect" || uiType === "multipleselect";
}

function normalizedMetadataType(value) {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/u.test(value)) return Number(value);
  return null;
}

function normalizedMetadataUiType(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  return value.replace(/[^A-Za-z]/gu, "").toLowerCase();
}

function strictMetadataFieldType(field, numericType, uiTypes) {
  const hasType = field?.type !== null && field?.type !== undefined && field?.type !== "";
  const hasUiType = field?.uiType !== null && field?.uiType !== undefined && field?.uiType !== "";
  if (!hasType || normalizedMetadataType(field.type) !== numericType) return false;
  if (hasUiType && !uiTypes.has(normalizedMetadataUiType(field.uiType))) return false;
  return true;
}

function isSingleSelectField(field) {
  return strictMetadataFieldType(field, 3, new Set(["singleselect", "select"]));
}

function isMultiSelectField(field) {
  return strictMetadataFieldType(field, 4, new Set(["multiselect", "multipleselect"]));
}

function isCourseNamingField(field) {
  return strictMetadataFieldType(field, 1, new Set(["text"]))
    || strictMetadataFieldType(field, 20, new Set(["formula"]));
}

function phasedField(subject, metadata, descriptor, pathName) {
  const table = metadata.tables?.find((candidate) => candidate?.tableId === subject.tableId);
  const fieldId = descriptor?.fieldId ?? descriptor?.field_id;
  const matches = table?.fields?.filter((candidate) => candidate?.fieldId === fieldId) ?? [];
  if (matches.length === 0) {
    const error = configurationChanged(`${pathName} is not present in Feishu metadata`);
    error.code = "INVALID_FIELD";
    error.path = `${pathName}.fieldId`;
    throw error;
  }
  if (matches.length !== 1) {
    throw phasedValidationError(
      `Feishu returned ambiguous metadata for ${pathName}`,
      "FEISHU_METADATA_INVALID_RESPONSE",
      `${pathName}.fieldId`,
    );
  }
  const [field] = matches;
  const expectedName = descriptor?.fieldName ?? descriptor?.name;
  if (expectedName && field.fieldName !== expectedName) {
    const error = configurationChanged(`${pathName} name no longer matches Feishu metadata`);
    error.path = `${pathName}.fieldName`;
    throw error;
  }
  return field;
}

function isAttachmentField(field) {
  return strictMetadataFieldType(field, 17, new Set(["attachment", "attachments"]));
}

function phasedAttachmentField(subject, metadata, source, pathName) {
  if (!source || source.kind !== "base_attachment") return;
  const table = metadata.tables?.find((candidate) => candidate?.tableId === subject.tableId);
  const fieldId = source.fieldId ?? source.field_id;
  const matches = table?.fields?.filter((candidate) => candidate?.fieldId === fieldId) ?? [];
  if (matches.length === 0) {
    const error = configurationChanged(`${pathName} is not present in Feishu metadata`);
    error.code = "FIELD_NOT_FOUND";
    error.path = pathName;
    throw error;
  }
  if (matches.length !== 1) {
    throw phasedValidationError(
      `Feishu returned ambiguous metadata for ${pathName}`,
      "FEISHU_METADATA_INVALID_RESPONSE",
      pathName,
    );
  }
  const [field] = matches;
  if (!isAttachmentField(field)) {
    const error = configurationChanged(`${pathName} must identify an attachment field`);
    error.code = "FIELD_TYPE_INVALID";
    error.path = pathName;
    throw error;
  }
}

function phasedAttachmentErrors(subject, metadata) {
  const errors = [];
  const check = (source, pathName) => {
    try {
      phasedAttachmentField(subject, metadata, source, pathName);
    } catch (error) {
      errors.push(error);
    }
  };
  for (const [stageId, stage] of Object.entries(subject.stages ?? {})) {
    if (!stage || typeof stage !== "object") continue;
    check(
      stage.videoSource ?? stage.video_source,
      `stages.${stageId}.videoSource.fieldId`,
    );
    const audio = stage.audio;
    if (audio?.mode === "replace_original") {
      check(audio.source, `stages.${stageId}.audio.source.fieldId`);
    }
  }
  return errors;
}

function phasedValidationError(message, code, path) {
  const error = new Error(message);
  error.code = code;
  error.status = 409;
  error.path = path;
  return error;
}

function phasedSubjectPaths(subject) {
  const basePath = `bases.${subject?.baseToken ?? "unknown"}`;
  return { basePath, subjectPath: `${basePath}.subjects.${subject?.tableId ?? "unknown"}` };
}

function metadataObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function vmField(table, fieldId, pathName, type) {
  if (typeof fieldId !== "string" || !BASE_ID_PATTERN.test(fieldId)) {
    throw phasedValidationError(`${pathName} is missing or invalid`, "INVALID_FIELD", pathName);
  }
  const matches = table.fields.filter((field) => field.fieldId === fieldId);
  if (matches.length !== 1) {
    throw phasedValidationError(`${pathName} is not present in Feishu metadata`, "INVALID_FIELD", pathName);
  }
  const field = matches[0];
  const validType = type === "text"
    ? strictMetadataFieldType(field, 1, new Set(["text"]))
    : type === "naming"
      ? isCourseNamingField(field)
      : type === "attachment"
        ? isAttachmentField(field)
        : isSingleSelectField(field);
  if (!validType) {
    throw phasedValidationError(`${pathName} has an incompatible field type`, "FIELD_TYPE_INVALID", pathName);
  }
  return field;
}

function vmOption(field, optionId, pathName) {
  if (typeof optionId !== "string" || !BASE_ID_PATTERN.test(optionId)) {
    throw phasedValidationError(`${pathName} is missing or invalid`, "INVALID_FIELD", pathName);
  }
  if (!Array.isArray(field.options) || !field.options.every((option) => (
    metadataObject(option) && typeof option.id === "string" && BASE_ID_PATTERN.test(option.id)
    && typeof option.name === "string" && option.name.trim() !== ""
  ))) {
    throw phasedValidationError(`${pathName} has unusable option metadata`, "FEISHU_METADATA_INVALID_RESPONSE", pathName);
  }
  const optionIds = field.options.map((option) => option.id);
  if (new Set(optionIds).size !== optionIds.length) {
    throw phasedValidationError(`${pathName} has ambiguous option metadata`, "FEISHU_METADATA_INVALID_RESPONSE", pathName);
  }
  const matches = field.options.filter((option) => option.id === optionId);
  if (matches.length !== 1) {
    throw phasedValidationError(`${pathName} is not present in Feishu metadata`, "INVALID_FIELD", pathName);
  }
  return matches[0];
}

function assertVmSubjectMetadata(subject, metadata) {
  const table = phasedMetadataTable(subject, metadata);
  const template = subject?.workflowTemplate;
  const config = subject?.vmWorkflow;
  if (!metadataObject(template) || template.id !== "vm_pmo_review_video" || template.version !== 1
    || !metadataObject(config) || config.stages?.initial?.enabled !== true
    || ![true, false].includes(config.stages?.review?.enabled)
    || !metadataObject(config.finalArchive) || typeof config.finalArchive.enabled !== "boolean") {
    throw phasedValidationError("VM workflow declaration is unsupported", "INVALID_FIELD", "workflowTemplate");
  }
  if (metadata.baseName !== subject.baseName || table.tableName !== subject.tableName) {
    throw phasedValidationError("Configured Base or table name no longer matches Feishu metadata", "INVALID_FIELD", "tableName");
  }
  const fieldIds = table.fields.map((field) => field.fieldId);
  if (new Set(fieldIds).size !== fieldIds.length) {
    throw phasedValidationError("Feishu returned ambiguous field metadata", "FEISHU_METADATA_INVALID_RESPONSE", "fields");
  }
  const fields = config.fields;
  vmField(table, fields?.vmidFieldId, "vmWorkflow.fields.vmidFieldId", "text");
  const naming = vmField(table, fields?.namingFieldId, "vmWorkflow.fields.namingFieldId", "naming");
  vmField(table, fields?.outputAttachmentFieldId, "vmWorkflow.fields.outputAttachmentFieldId", "attachment");
  if (fields?.aiNotesFieldId) vmField(table, fields.aiNotesFieldId, "vmWorkflow.fields.aiNotesFieldId", "text");
  if (subject?.title?.fieldId !== naming.fieldId || subject.title.fieldName !== naming.fieldName) {
    throw phasedValidationError("VM naming field no longer matches Feishu metadata", "INVALID_FIELD", "title");
  }
  const status = vmField(table, subject?.statusField?.fieldId, "statusField.fieldId", "select");
  if (subject.statusField.fieldName !== status.fieldName) {
    throw phasedValidationError("VM status field name no longer matches Feishu metadata", "INVALID_FIELD", "statusField.fieldName");
  }
  const savedOptions = subject.statusField.options;
  if (!Array.isArray(savedOptions) || savedOptions.length < 2
    || savedOptions.some((option) => !metadataObject(option) || typeof option.optionId !== "string"
      || typeof option.value !== "string")
    || new Set(savedOptions.map((option) => option.optionId)).size !== savedOptions.length) {
    throw phasedValidationError("VM status options are invalid", "INVALID_FIELD", "statusField.options");
  }
  const triggers = new Set();
  for (const stageId of ["initial", "review"]) {
    const stage = config.stages[stageId];
    if (stage.enabled !== true) continue;
    const prefix = `vmWorkflow.stages.${stageId}`;
    if (stage.statusFieldId !== subject.statusField.fieldId) {
      throw phasedValidationError("VM stage status field does not match its binding", "INVALID_FIELD", `${prefix}.statusFieldId`);
    }
    vmField(table, stage.instructionFieldId, `${prefix}.instructionFieldId`, "text");
    if (stageId === "review" && stage.instructionAttachmentsFieldId) {
      vmField(table, stage.instructionAttachmentsFieldId, `${prefix}.instructionAttachmentsFieldId`, "attachment");
    }
    const trigger = vmOption(status, stage.triggerOptionId, `${prefix}.triggerOptionId`);
    const savedTrigger = savedOptions.filter((option) => option.optionId === trigger.id && option.value === trigger.name);
    if (savedTrigger.length !== 1 || !savedOptions.some((option) => option.optionId !== trigger.id)) {
      throw phasedValidationError("VM trigger option no longer matches Feishu metadata", "INVALID_FIELD", `${prefix}.triggerOptionId`);
    }
    const key = JSON.stringify([stage.statusFieldId, stage.triggerOptionId]);
    if (triggers.has(key)) throw phasedValidationError("VM stage trigger options must be distinct", "INVALID_FIELD", `${prefix}.triggerOptionId`);
    triggers.add(key);
    for (const moment of ["processing", "completed"]) {
      const binding = stage.writeback?.[moment];
      const pathName = `${prefix}.writeback.${moment}`;
      const writebackField = vmField(table, binding?.fieldId, `${pathName}.fieldId`, "select");
      vmOption(writebackField, binding?.optionId, `${pathName}.optionId`);
    }
    // Optional source-result options must still exist live on the initial status field.
    for (const moment of stageId === "initial" ? ["materialsReady", "downloadFailed"] : []) {
      const binding = stage.writeback?.[moment];
      if (binding === undefined) continue;
      vmOption(status, binding?.optionId, `${prefix}.writeback.${moment}.optionId`);
    }
  }
  const archive = config.finalArchive;
  if (archive.enabled) {
    const pathName = "vmWorkflow.finalArchive";
    const fieldMatches = table.fields.filter((field) => field.fieldId === archive.statusFieldId);
    if (!BASE_ID_PATTERN.test(archive.statusFieldId ?? "") || fieldMatches.length !== 1
      || !(isSingleSelectField(fieldMatches[0]) || isMultiSelectField(fieldMatches[0]))) {
      throw phasedValidationError(`${pathName}.statusFieldId has an incompatible field type`, "FIELD_TYPE_INVALID", `${pathName}.statusFieldId`);
    }
    vmOption(fieldMatches[0], archive.triggerOptionId, `${pathName}.triggerOptionId`);
    if (triggers.has(JSON.stringify([archive.statusFieldId, archive.triggerOptionId]))) {
      throw phasedValidationError(`${pathName} must use a different option from editing stages`, "INVALID_FIELD", `${pathName}.triggerOptionId`);
    }
    if (archive.pathSource === "pmo_field") vmField(table, archive.pathFieldId, `${pathName}.pathFieldId`, "naming");
    else if (archive.pathSource !== "manual") {
      throw phasedValidationError(`${pathName}.pathSource is invalid`, "INVALID_FIELD", `${pathName}.pathSource`);
    }
  }
  return true;
}

function phasedDiagnosticCode(errorCode) {
  if (errorCode === "FEISHU_BASE_NOT_FOUND") return "BASE_NOT_FOUND";
  if (errorCode === "FEISHU_TABLE_NOT_FOUND") return "TABLE_NOT_FOUND";
  if (errorCode === "FEISHU_METADATA_INVALID_RESPONSE") return "FEISHU_METADATA_UNAVAILABLE";
  return errorCode ?? "FEISHU_METADATA_INVALID_RESPONSE";
}

function phasedMetadataTable(subject, metadata) {
  const { basePath, subjectPath } = phasedSubjectPaths(subject);
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)
    || !Array.isArray(metadata.tables)) {
    throw phasedValidationError(
      "Feishu returned unusable metadata for this Base",
      "FEISHU_METADATA_INVALID_RESPONSE",
      basePath,
    );
  }
  if (typeof metadata.baseName !== "string" || metadata.baseName.trim() === ""
    || !metadata.tables.every((table) => (
      metadataObject(table)
      && typeof table.tableId === "string"
      && table.tableId.trim() !== ""
      && typeof table.tableName === "string"
      && table.tableName.trim() !== ""
    ))) {
    throw phasedValidationError(
      "Feishu returned unusable metadata for this Base",
      "FEISHU_METADATA_INVALID_RESPONSE",
      basePath,
    );
  }
  if (metadata.baseToken !== subject?.baseToken) {
    throw phasedValidationError("Feishu Base metadata does not match subject", "FEISHU_BASE_NOT_FOUND", basePath);
  }
  const tableIds = metadata.tables.map((candidate) => candidate.tableId);
  if (new Set(tableIds).size !== tableIds.length) {
    throw phasedValidationError(
      "Feishu returned ambiguous table metadata",
      "FEISHU_METADATA_INVALID_RESPONSE",
      basePath,
    );
  }
  const tables = metadata.tables.filter((candidate) => candidate?.tableId === subject?.tableId);
  if (tables.length === 0) {
    throw phasedValidationError("Feishu subject table was not found", "FEISHU_TABLE_NOT_FOUND", subjectPath);
  }
  if (tables.length !== 1 || !Array.isArray(tables[0]?.fields)
    || !tables[0].fields.every((field) => (
      metadataObject(field)
      && typeof field.fieldId === "string"
      && field.fieldId.trim() !== ""
      && typeof field.fieldName === "string"
      && field.fieldName.trim() !== ""
    ))) {
    throw phasedValidationError(
      "Feishu returned unusable metadata for this subject table",
      "FEISHU_METADATA_INVALID_RESPONSE",
      subjectPath,
    );
  }
  const fieldIds = tables[0].fields.map((field) => field.fieldId);
  if (new Set(fieldIds).size !== fieldIds.length) {
    throw phasedValidationError(
      "Feishu returned ambiguous field metadata",
      "FEISHU_METADATA_INVALID_RESPONSE",
      `${subjectPath}.fields`,
    );
  }
  return tables[0];
}

function phasedSubjectErrors(subject, metadata, table) {
  const errors = [];
  const { basePath, subjectPath } = phasedSubjectPaths(subject);
  if (metadata.baseName !== subject?.baseName) {
    errors.push(phasedValidationError(
      "The configured Base name no longer matches Feishu metadata",
      "BASE_NAME_MISMATCH",
      basePath,
    ));
  }
  if (table.tableName !== subject?.tableName) {
    errors.push(phasedValidationError(
      "The configured table name no longer matches Feishu metadata",
      "TABLE_NAME_MISMATCH",
      subjectPath,
    ));
  }

  const readField = (descriptor, pathName) => {
    try {
      return phasedField(subject, metadata, descriptor, pathName);
    } catch (error) {
      errors.push(error);
      return null;
    }
  };
  const statusFields = new Map();
  for (const descriptorName of ["statusField", ...(subject?.reviewStatusField == null ? [] : ["reviewStatusField"])]) {
    const field = readField(subject?.[descriptorName], descriptorName);
    if (field && !isSingleSelectField(field)) {
      errors.push(phasedValidationError(
        `${descriptorName} must be a single-select field`,
        "FIELD_TYPE_INVALID",
        `${descriptorName}.fieldId`,
      ));
    }
    statusFields.set(descriptorName, { field, options: [], optionsUsable: false });
  }
  readField(subject?.documentField, "documentField");
  const naming = readField(subject?.namingField, "namingField");
  if (naming && !isCourseNamingField(naming)) {
    errors.push(phasedValidationError(
      "namingField must be a text or formula field",
      "FIELD_TYPE_INVALID",
      "namingField.fieldId",
    ));
  }

  for (const [descriptorName, entry] of statusFields) {
    const { field } = entry;
    if (field && Array.isArray(field.options)
      && field.options.every((option) => (
        metadataObject(option)
        && typeof option.id === "string"
        && option.id.trim() !== ""
        && typeof option.name === "string"
        && option.name.trim() !== ""
      ))) {
      entry.options = field.options;
      const optionIds = entry.options.map((option) => option.id);
      if (new Set(optionIds).size === optionIds.length) {
        entry.optionsUsable = true;
      } else {
        errors.push(phasedValidationError(
          `Feishu returned ambiguous options for ${descriptorName}`,
          "FEISHU_METADATA_INVALID_RESPONSE",
          `${descriptorName}.options`,
        ));
      }
    } else if (field) {
      errors.push(phasedValidationError(
        `Feishu returned unusable metadata for ${descriptorName}`,
        "FEISHU_METADATA_INVALID_RESPONSE",
        `${descriptorName}.options`,
      ));
    }
  }

  const enabled = Object.entries(subject?.stages ?? {}).filter(([, stage]) => stage?.enabled);
  if (enabled.length === 0) {
    const error = configurationChanged("at least one stage must be enabled");
    error.path = "stages";
    errors.push(error);
  }
  const seen = new Set();
  for (const [stageId, stage] of enabled) {
    const trigger = stage.trigger ?? {};
    const descriptorName = stageId === "initial" || subject?.reviewStatusField == null ? "statusField" : "reviewStatusField";
    const { field: status, options, optionsUsable } = statusFields.get(descriptorName);
    if (trigger.fieldId !== subject?.[descriptorName]?.fieldId) {
      const error = configurationChanged(`${stageId}.trigger.fieldId must match ${descriptorName}.fieldId`);
      error.path = `stages.${stageId}.trigger.fieldId`;
      errors.push(error);
    }
    if (status && trigger.fieldName && trigger.fieldName !== status.fieldName) {
      const error = configurationChanged(`${stageId}.trigger.fieldName no longer matches Feishu metadata`);
      error.path = `stages.${stageId}.trigger.fieldName`;
      errors.push(error);
    }
    const triggerKey = JSON.stringify([trigger.fieldId, trigger.optionId]);
    if (seen.has(triggerKey)) {
      const error = configurationChanged("enabled stage trigger options must be unique");
      error.path = `stages.${stageId}.trigger.optionId`;
      errors.push(error);
    }
    seen.add(triggerKey);
    if (optionsUsable) {
      const matches = options.filter((option) => (
        option.id === trigger.optionId && option.name === trigger.value
      ));
      if (matches.length !== 1) {
        const error = configurationChanged(`${stageId}.trigger option is missing or changed`);
        error.path = `stages.${stageId}.trigger.optionId`;
        errors.push(error);
      }
    }
    // Validate the optional reviseTrigger on the initial stage.
    if (stageId === "initial" && stage.reviseTrigger !== undefined) {
      const revise = stage.reviseTrigger;
      const reviseKey = JSON.stringify([revise.fieldId, revise.optionId]);
      if (seen.has(reviseKey)) {
        const error = configurationChanged("initial stage reviseTrigger must use a unique option");
        error.path = "stages.initial.reviseTrigger.optionId";
        errors.push(error);
      }
      seen.add(reviseKey);
      if (optionsUsable) {
        const reviseMatches = options.filter((option) => (
          option.id === revise.optionId && option.name === revise.value
        ));
        if (reviseMatches.length !== 1) {
          const error = configurationChanged("initial.reviseTrigger option is missing or changed");
          error.path = "stages.initial.reviseTrigger.optionId";
          errors.push(error);
        }
      }
    }
  }
  errors.push(...phasedAttachmentErrors(subject, metadata));
  return errors;
}

function phasedErrorPath(error, subjectPath) {
  if (typeof error?.path !== "string" || error.path === "") return subjectPath;
  if (error.path.startsWith("bases.")) return error.path;
  return `${subjectPath}.${error.path}`;
}

function phasedIssue(error, subjectPath) {
  return {
    code: phasedDiagnosticCode(error?.code),
    path: phasedErrorPath(error, subjectPath),
    message: error?.message ?? "Feishu metadata validation failed",
    errorCode: error?.code ?? "FEISHU_METADATA_INVALID_RESPONSE",
  };
}

/** Validate the fixed three-stage subject against a live metadata snapshot. */
export function assertPhasedSubjectMetadata(subject, metadata) {
  const table = phasedMetadataTable(subject, metadata);
  const [error] = phasedSubjectErrors(subject, metadata, table);
  if (error) throw error;
  return true;
}

export function comparePhasedSubjectMetadata(subject, metadata) {
  const { subjectPath } = phasedSubjectPaths(subject);
  let table;
  try {
    table = phasedMetadataTable(subject, metadata);
  } catch (error) {
    return [phasedIssue(error, subjectPath)];
  }
  return phasedSubjectErrors(subject, metadata, table)
    .map((error) => phasedIssue(error, subjectPath));
}
