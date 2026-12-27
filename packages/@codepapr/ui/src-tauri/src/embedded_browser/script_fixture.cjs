// No browser, timers, or network. Each context is a separate document.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const scripts = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));

function page() {
  let now = 0;
  const event = class { constructor(type) { this.type = type; } };
  const element = {
    value: '前', textContent: '前', clicks: 0,
    scrollIntoView() {},
    append(text) { this.textContent += text; },
    dispatchEvent(e) { if (e.type === 'click') this.clicks++; },
  };
  const document = { title: 'Fixture', readyState: 'complete', querySelector: () => element };
  const context = vm.createContext({
    window: {}, document, location: { href: 'about:blank' },
    Event: event, MouseEvent: event, KeyboardEvent: event,
    Date: { now: () => now }, setTimeout() {},
  });
  const run = key => vm.runInContext(scripts[key], context);
  run('helper');
  return { run, document, element, advance() { now += 2000; } };
}

const cases = {
  append() {
    const p = page();
    p.run('append');
    assert.equal(p.element.value, '前末');
    p.run('replace');
    assert.equal(p.element.value, '新');
  },
  editable() {
    const p = page();
    p.element.isContentEditable = true;
    p.run('append');
    assert.equal(p.element.textContent, '前末');
    p.run('replace');
    assert.equal(p.element.textContent, '新');
  },
  immediate() {
    const p = page();
    assert.equal(p.run('click').result.ok, true);
    p.run('poll');
    assert.equal(p.element.clicks, 1);
  },
  delayed() {
    const p = page();
    p.document.querySelector = () => null;
    assert.equal(p.run('click').done, false);
    p.document.querySelector = () => p.element;
    assert.equal(p.run('poll').result.ok, true);
    p.run('poll');
    assert.equal(p.element.clicks, 1);
  },
  replaced() {
    const old = page();
    old.document.querySelector = () => null;
    old.run('click');
    const fresh = page();
    assert.equal(fresh.run('poll').result.ok, false);
    assert.equal(fresh.element.clicks, 0);
  },
  expired() {
    const p = page();
    p.document.querySelector = () => null;
    p.run('click');
    p.advance();
    p.document.querySelector = () => p.element;
    assert.equal(p.run('poll').result.ok, false);
    assert.equal(p.element.clicks, 0);
  },
  ready() { assert.equal(page().run('ready'), 'complete'); },
};
for (const [name, check] of Object.entries(cases)) {
  try { check(); } catch (error) {
    console.error(name, error.message);
    process.exitCode = 1;
  }
}
