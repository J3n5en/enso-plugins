import { MessageProcessor } from '@a2ui/web_core';
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
import { registerUniversalElement } from '@a2ui/web_core/universal';
import { A2uiSurface } from '@a2ui/lit';

const ALLOWED = Object.freeze([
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

const allowed = new Set(ALLOWED);
const components = ALLOWED.map((name) => {
  const component = basicCatalog.components.get(name);
  if (!component) throw new Error(`basic catalog is missing ${name}`);
  return component;
});

for (const component of components) registerUniversalElement(component);

const functions = [...basicCatalog.functions.values()].filter((fn) => fn.name !== 'openUrl');
const catalog = basicCatalog.withEntries(components, functions);

if (catalog.id !== basicCatalog.id) throw new Error('whitelist catalog changed the basic v1 id');
if (catalog.functions.has('openUrl')) throw new Error('openUrl leaked into the catalog');
if (functions.length !== basicCatalog.functions.size - 1) {
  throw new Error('expected to remove exactly openUrl');
}
for (const name of catalog.components.keys()) {
  if (!allowed.has(name)) throw new Error(`component ${name} is not allowed`);
}
if (!customElements.get('a2ui-surface')) throw new Error('a2ui-surface was not registered');

export { catalog, MessageProcessor, A2uiSurface };
