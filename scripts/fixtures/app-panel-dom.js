'use strict';
/*
 * 最小 DOM 桩：只实现 ios/runtime/app-panel.js 和 scripts/test-app-selftest.js 用到的那部分，不追求规范完整。
 *   节点：appendChild / removeChild / firstChild / parentNode / textContent / id / className / classList /
 *         setAttribute / getAttribute / disabled / type / addEventListener / removeEventListener / click()
 *   查询：querySelector / querySelectorAll / closest，只支持单个复合选择器（不支持空格、> 等组合符），
 *         例如 `.tab[data-tab="appinfo"]`、`[data-ap-state="loading"]`、`button[data-ap-snapshot]`、`#feat-appinfo`
 *   文档：createElement / createTextNode / getElementById / head / body / readyState / 事件（fire(type) 触发）
 * querySelectorAll 返回真数组，方便测试里直接 map。
 */

class Node {
  constructor(doc) {
    this.ownerDocument = doc;
    this.parentNode = null;
    this.childNodes = [];
    this.listeners = {};
  }

  get firstChild() {
    return this.childNodes[0] || null;
  }

  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild(child) {
    const index = this.childNodes.indexOf(child);
    if (index < 0) throw new Error('removeChild：不是子节点');
    this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  get textContent() {
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(value) {
    this.childNodes.slice().forEach((c) => this.removeChild(c));
    const text = value == null ? '' : String(value);
    if (text) this.appendChild(new TextNode(this.ownerDocument, text));
  }

  addEventListener(type, fn, options) {
    (this.listeners[type] = this.listeners[type] || []).push({ fn, once: !!(options && options.once) });
  }

  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] || []).filter((l) => l.fn !== fn);
  }

  fire(type) {
    const event = { type, target: this };
    (this.listeners[type] || []).slice().forEach((l) => {
      if (l.once) this.removeEventListener(type, l.fn);
      l.fn.call(this, event);
    });
  }
}

class TextNode extends Node {
  constructor(doc, text) {
    super(doc);
    this.nodeType = 3;
    this.data = text;
  }

  get textContent() {
    return this.data;
  }

  set textContent(value) {
    this.data = String(value);
  }
}

class Element extends Node {
  constructor(doc, tagName) {
    super(doc);
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.attributes = {};
    this.style = {};
    this.disabled = false;
    this.type = '';
    const self = this;
    this.classList = {
      add: (...names) => names.forEach((n) => self._setClasses(self._classes().concat(n))),
      remove: (...names) => self._setClasses(self._classes().filter((c) => !names.includes(c))),
      contains: (name) => self._classes().includes(name),
      toggle: (name, force) => {
        const on = force === undefined ? !self._classes().includes(name) : !!force;
        if (on) self.classList.add(name);
        else self.classList.remove(name);
        return on;
      },
    };
  }

  _classes() {
    return (this.attributes.class || '').split(/\s+/).filter(Boolean);
  }

  _setClasses(list) {
    this.attributes.class = Array.from(new Set(list)).join(' ');
  }

  get className() {
    return this.attributes.class || '';
  }

  set className(value) {
    this.attributes.class = String(value);
  }

  get id() {
    return this.attributes.id || '';
  }

  set id(value) {
    this.attributes.id = String(value);
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }

  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name);
  }

  click() {
    if (this.disabled) return;
    this.fire('click');
  }

  get children() {
    return this.childNodes.filter((c) => c.nodeType === 1);
  }

  querySelectorAll(selector) {
    const test = compile(selector);
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (test(child)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  closest(selector) {
    const test = compile(selector);
    for (let node = this; node && node.nodeType === 1; node = node.parentNode) {
      if (test(node)) return node;
    }
    return null;
  }
}

/** 编译单个复合选择器：tag、#id、.class、[attr]、[attr="v"] 的任意组合 */
function compile(selector) {
  const source = String(selector).trim();
  if (/[\s>+~,]/.test(source.replace(/\[[^\]]*\]/g, ''))) {
    throw new Error(`DOM 桩不支持组合选择器：${selector}`);
  }
  const parts = [];
  const re = /([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g;
  let consumed = 0;
  let match;
  while ((match = re.exec(source))) {
    if (match.index !== consumed) break;
    consumed = re.lastIndex;
    parts.push(match);
  }
  if (consumed !== source.length) throw new Error(`DOM 桩不认识的选择器：${selector}`);
  return (el) =>
    parts.every(([, tag, id, cls, attr, value]) => {
      if (tag) return el.tagName === tag.toUpperCase();
      if (id) return el.id === id;
      if (cls) return el.classList.contains(cls);
      if (value === undefined) return el.hasAttribute(attr);
      return el.getAttribute(attr) === value;
    });
}

function createDocument({ readyState = 'loading' } = {}) {
  const doc = new Node(null);
  doc.ownerDocument = doc;
  doc.nodeType = 9;
  doc.readyState = readyState;
  doc.createElement = (tag) => new Element(doc, tag);
  doc.createTextNode = (text) => new TextNode(doc, text);
  const html = new Element(doc, 'html');
  doc.appendChild(html);
  doc.documentElement = html;
  doc.head = html.appendChild(new Element(doc, 'head'));
  doc.body = html.appendChild(new Element(doc, 'body'));
  doc.querySelectorAll = (selector) => html.querySelectorAll(selector).concat(compile(selector)(html) ? [html] : []);
  doc.querySelector = (selector) => doc.querySelectorAll(selector)[0] || null;
  doc.getElementById = (id) => doc.querySelector('#' + id);
  return doc;
}

module.exports = { createDocument };
