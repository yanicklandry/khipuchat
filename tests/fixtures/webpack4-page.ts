// Test fixture: a page realm (Node vm) with a minimal copy of the webpack 4 JSONP runtime
// and a stub of Zalo PC's store module, so renderer expressions really execute.
import { createContext, runInContext } from 'node:vm'

// Mirrors webpack 4's JsonpMainTemplatePlugin: push is a plain Array push until boot; boot replaces
// it and replays earlier entries; executeModules go through the deferred list; a module's cache
// entry is created before its factory runs (no try) and `l` is set only after the factory returns.
// The completion value is the require function, kept on the test side (no window property).
const RUNTIME = `(function (modules) {
  var installed = {}, chunks = {}, deferred = [];
  function req(id) {
    if (installed[id]) return installed[id].exports;
    var module = installed[id] = { i: id, l: false, exports: {} };
    modules[id].call(module.exports, module, module.exports, req);
    module.l = true;
    return module.exports;
  }
  req.m = modules;
  req.c = installed;
  function checkDeferred() {
    var result;
    for (var i = 0; i < deferred.length; i++) {
      var entry = deferred[i];
      if (entry.slice(1).every(function (dep) { return chunks[dep] === 0; })) {
        deferred.splice(i--, 1);
        result = req(req.s = entry[0]);
      }
    }
    return result;
  }
  var parentPush;
  function callback(data) {
    data[0].forEach(function (id) { chunks[id] = 0; });
    for (var id in data[1]) modules[id] = data[1][id];
    if (parentPush) parentPush(data);
    deferred.push.apply(deferred, data[2] || []);
    return checkDeferred();
  }
  var jsonp = window.webpackJsonp = window.webpackJsonp || [];
  var oldPush = jsonp.push.bind(jsonp);
  jsonp.push = callback;
  jsonp.slice().forEach(callback);
  parentPush = oldPush;
  return req;
})({})`

export interface StoreShape {
  /** Names defined as functions on the default export. */
  functions?: readonly string[]
  /** false: the module loads but exports no default. */
  defaultExport?: boolean
}

type ModuleCache = Record<string, { l: boolean }>

export function createWebpack4Page() {
  const context = createContext({})
  const run = <T = unknown>(code: string): T => runInContext(code, context) as T
  run('var window = globalThis')
  let cache: ModuleCache = {}

  return {
    evaluate: (expression: string): string => run<string>(expression),
    /** A chunk script that ran, before or after boot (before boot, webpackJsonp is a plain array). */
    loadChunk(id = 1): void {
      run(`(window.webpackJsonp = window.webpackJsonp || []).push([[${id}], {}])`)
    },
    boot(): void {
      cache = run<{ c: ModuleCache }>(RUNTIME).c
    },
    /** The chunk holding the store arrives: its factory is registered but not run. */
    defineStore({ functions = [], defaultExport = true }: StoreShape = {}): void {
      const members = functions.map((f) => `${JSON.stringify(f)}: function () {}`).join(', ')
      const body = defaultExport ? `exports.default = { ${members} }` : ''
      run(`window.webpackJsonp.push([[7], { XS0u: function (module, exports) { ${body} } }])`)
    },
    /** The app itself requires the store module. */
    appRequiresStore(): void {
      run("window.webpackJsonp.push([[8], {}, [['XS0u']]])")
    },
    /** Entries in webpackJsonp, or null when it does not exist. */
    jsonpLength: (): number | null => run<number | null>('window.webpackJsonp ? window.webpackJsonp.length : null'),
    cachedModules: (): string[] => Object.keys(cache),
    windowKeys: (): string[] => run<string[]>('Object.keys(window)'),
  }
}
