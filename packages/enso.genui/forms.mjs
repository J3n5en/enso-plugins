export const CATALOG_ID = 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json';

export const ALLOWED_COMPONENTS = Object.freeze([
  'Card',
  'Column',
  'Row',
  'Text',
  'TextField',
  'ChoicePicker',
  'CheckBox',
  'Button',
  'Divider',
]);

/** Basic v1 functions except openUrl. `@index` ships with every catalog. */
export const ALLOWED_FUNCTIONS = Object.freeze([
  'required',
  'regex',
  'length',
  'numeric',
  'email',
  'formatString',
  'formatNumber',
  'formatCurrency',
  'formatDate',
  'pluralize',
  'and',
  'or',
  'not',
  '@index',
]);

export const LIMITS = Object.freeze({
  messages: 50,
  messageBytes: 32 * 1024,
  title: 120,
  pending: 20,
  records: 50,
  action: 200,
  submitBytes: 32 * 1024,
  injectChars: 32 * 1024,
  summary: 200,
  payloadChars: 32 * 1024,
});

const OPS = new Set(['createSurface', 'updateComponents', 'updateDataModel']);
const ALLOWED_FUNCTION_SET = new Set(ALLOWED_FUNCTIONS);

function fail(message) {
  throw new Error(message);
}

function componentList(list, path) {
  if (!Array.isArray(list)) fail(`${path} must be an array of components`);
  return list.map((component, index) => {
    const at = `${path}[${index}]`;
    if (!component || typeof component !== 'object' || Array.isArray(component)) {
      fail(`${at} must be an object with string id and component`);
    }
    if (typeof component.id !== 'string' || component.id.length === 0) fail(`${at}.id must be a non-empty string`);
    if (!ALLOWED_COMPONENTS.includes(component.component)) {
      fail(`${at}.component ${JSON.stringify(component.component)} is not allowed; allowed: ${ALLOWED_COMPONENTS.join(', ')}`);
    }
    if (component.component === 'Button') assertServerAction(component.action, `${at}.action`);
    return component;
  });
}

function assertServerAction(action, path) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) {
    fail(`${path} must be a server event {"event":{"name":"<event name>"}}; client functionCall actions are rejected`);
  }
  if ('functionCall' in action) {
    fail(`${path} is a client functionCall; use a server event {"event":{"name":"<event name>"}} so the secretary receives the click`);
  }
  const extra = Object.keys(action).filter((key) => key !== 'event');
  if (extra.length > 0 || !action.event || typeof action.event !== 'object' || Array.isArray(action.event)) {
    fail(`${path} must be a server event {"event":{"name":"<event name>"}} and must not be a client functionCall`);
  }
  const name = action.event.name;
  if (typeof name !== 'string' || name.length < 1 || name.length > LIMITS.action) {
    fail(`${path}.event.name must be a string of 1 to ${LIMITS.action} characters`);
  }
  const eventExtra = Object.keys(action.event).filter((key) => key !== 'name' && key !== 'context' && key !== 'userMessage');
  if (eventExtra.length > 0) fail(`${path}.event only allows name, context, and userMessage; remove ${eventExtra.join(', ')}`);
  const context = action.event.context;
  if (context != null && (typeof context !== 'object' || Array.isArray(context))) {
    fail(`${path}.event.context must be an object of key-value pairs`);
  }
}

function walkCalls(value, path) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkCalls(item, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== 'object') return;
  if ('@call' in value || 'call' in value) {
    const key = '@call' in value ? '@call' : 'call';
    const name = value[key];
    if (typeof name !== 'string' || !ALLOWED_FUNCTION_SET.has(name)) {
      fail(`${path}.${key} ${JSON.stringify(name)} is not allowed; allowed functions: ${ALLOWED_FUNCTIONS.join(', ')}`);
    }
  }
  for (const [key, child] of Object.entries(value)) walkCalls(child, `${path}.${key}`);
}

function opOf(message) {
  return message.createSurface ?? message.updateComponents ?? message.updateDataModel;
}

/**
 * @param {unknown} args
 * @returns {{ title: string, messages: object[], replaceFormId: string }}
 */
export function validateShow(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) fail('ui_show arguments must be an object with title and messages');
  const title = typeof args.title === 'string' ? args.title.trim() : '';
  if (title.length < 1 || title.length > LIMITS.title) fail(`title must be 1 to ${LIMITS.title} characters after trim`);
  let replaceFormId = '';
  if (args.replaceFormId != null && args.replaceFormId !== '') {
    if (typeof args.replaceFormId !== 'string') fail('replaceFormId must be a string form id');
    replaceFormId = args.replaceFormId;
  }
  return { title, messages: normalizeMessages(args.messages), replaceFormId };
}

function normalizeMessages(input) {
  if (!Array.isArray(input) || input.length === 0) fail('messages must be a non-empty array of A2UI v1.0 messages');
  if (input.length > LIMITS.messages) fail(`messages must contain at most ${LIMITS.messages} items; split or drop updates`);
  let raw;
  try {
    raw = JSON.stringify(input);
  } catch {
    fail('messages must be JSON data; remove functions, undefined, or cycles');
  }
  if (Buffer.byteLength(raw, 'utf8') > LIMITS.messageBytes) fail('messages JSON is larger than 32KB; shorten the messages');
  const messages = JSON.parse(raw);

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      fail(`messages[${index}] must be an object with version and one A2UI operation`);
    }
    if (message.version == null) message.version = '1.0';
    else if (message.version !== '1.0') fail(`messages[${index}].version must be "1.0"`);
    const rest = Object.keys(message).filter((key) => key !== 'version');
    const ops = rest.filter((key) => OPS.has(key));
    if (ops.length !== 1 || rest.length !== 1) {
      fail(
        `messages[${index}] must have version and exactly one of createSurface, updateComponents, or updateDataModel; other keys such as deleteSurface are not allowed`,
      );
    }
  }

  if (!messages[0].createSurface) fail('messages[0] must be a createSurface message');
  const second = messages.findIndex((message, index) => index > 0 && message.createSurface);
  if (second !== -1) {
    fail(`messages[${second}] has another createSurface; keep exactly one createSurface at messages[0]`);
  }

  const create = messages[0].createSurface;
  if (typeof create.surfaceId !== 'string' || create.surfaceId.length === 0) {
    fail('messages[0].createSurface.surfaceId must be a non-empty string');
  }
  if (create.catalogId == null || create.catalogId === '') create.catalogId = CATALOG_ID;
  else if (create.catalogId !== CATALOG_ID) {
    fail(`messages[0].createSurface.catalogId ${JSON.stringify(create.catalogId)} is not allowed; omit it or use ${CATALOG_ID}`);
  }

  const byId = new Map();
  const absorb = (list, path) => {
    if (list == null) return;
    for (const component of componentList(list, path)) byId.set(component.id, component);
  };
  absorb(create.components, 'messages[0].createSurface.components');
  for (let index = 1; index < messages.length; index += 1) {
    const op = opOf(messages[index]);
    if (op.surfaceId !== create.surfaceId) {
      fail(`messages[${index}] surfaceId must be ${JSON.stringify(create.surfaceId)}`);
    }
    if (messages[index].updateComponents) {
      if (op.components == null) fail(`messages[${index}].updateComponents.components must be an array`);
      absorb(op.components, `messages[${index}].updateComponents.components`);
    }
  }
  if (!byId.has('root')) fail('messages have no component with id "root"; add a component whose id is "root"');
  walkCalls(messages, 'messages');
  return messages;
}

function fitInject(text) {
  if (text.length <= LIMITS.injectChars) return text;
  const mark = '…（已截断）';
  return text.slice(0, LIMITS.injectChars - mark.length) + mark;
}

export function buildSubmitText(form, submission) {
  const context = submission.context == null ? '无' : JSON.stringify(submission.context);
  const header = [
    `[GenUI] 用户提交了表单「${form.title}」`,
    `formId: ${form.id}`,
    `按钮: ${submission.action}`,
    `按钮上下文: ${context}`,
    '表单数据:',
  ].join('\n');
  let text = `${header}\n${JSON.stringify(submission.dataModel, null, 2)}`;
  if (text.length > LIMITS.injectChars) text = `${header}\n${JSON.stringify(submission.dataModel)}`;
  return fitInject(text);
}

export function buildDismissText(form) {
  return `[GenUI] 用户忽略了表单「${form.title}」（formId: ${form.id}），没有提交数据。`;
}

export function buttonLabel(messages, sourceComponentId, action) {
  if (typeof sourceComponentId !== 'string' || sourceComponentId.length === 0) return action;
  const byId = new Map();
  for (const message of messages) {
    const list = message?.createSurface?.components ?? message?.updateComponents?.components;
    if (!Array.isArray(list)) continue;
    for (const component of list) {
      if (component && typeof component.id === 'string') byId.set(component.id, component);
    }
  }
  const button = byId.get(sourceComponentId);
  if (!button || button.component !== 'Button' || typeof button.child !== 'string') return action;
  const label = byId.get(button.child);
  if (!label || label.component !== 'Text' || typeof label.text !== 'string') return action;
  return label.text;
}

export function ownerSummary(title, button) {
  const head = '提交表单「';
  const mid = '」：点了「';
  const tail = '」';
  const room = LIMITS.summary - head.length - mid.length - tail.length;
  let titleText = typeof title === 'string' ? title : '';
  let buttonText = typeof button === 'string' ? button : '';
  if (titleText.length + buttonText.length > room) {
    titleText = titleText.slice(0, Math.max(0, room - buttonText.length));
    if (titleText.length + buttonText.length > room) buttonText = buttonText.slice(0, room - titleText.length);
  }
  return `${head}${titleText}${mid}${buttonText}${tail}`;
}
