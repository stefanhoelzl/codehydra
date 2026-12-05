/**
 * The main process's part of CodeHydra's browser (`extensions/browser`).
 *
 * A browser tab's page is an iframe inside the tab's webview, cross-origin to
 * it, so the webview cannot see where the page went, read its title, or reload
 * it in place — Simple Browser's failings. The main process can reach into any
 * frame, so it injects {@link BROWSER_PAGE_SCRIPT} into each browser page,
 * which reports to the webview and acts on its commands over `postMessage`.
 *
 * It also enforces the tab's system-browser patterns
 * ({@link systemBrowserTarget}): a navigation the page starts, or a server
 * redirect, only the main process sees before it happens.
 *
 * Browser pages are recognized by their iframe's name (see `shared/browser.ts`).
 */

import {
  BROWSER_FRAME_NAME_PREFIX,
  BROWSER_MESSAGE_KEY,
  browserFramePatterns,
  matchesAnyBrowserPattern,
} from "../../shared/browser";

/**
 * Injected into every child frame once it loads; does nothing outside a
 * browser page. Inside one it:
 *
 * - reports the page's URL, title and favicon, again on every in-page
 *   navigation (`pushState`, `popstate`, `hashchange`) and title change;
 * - turns `window.open`, `target=_blank` links and Ctrl/middle clicks into
 *   requests for a new tab (VS Code's webview sandbox forbids popups anyway);
 * - turns Ctrl +, Ctrl - and Ctrl 0 into zoom requests;
 * - reloads the page and applies the tab's zoom when the webview asks.
 *
 * Only the webview, its parent, may command it.
 */
export const BROWSER_PAGE_SCRIPT = `
  (function(){
    var PREFIX = ${JSON.stringify(BROWSER_FRAME_NAME_PREFIX)};
    var KEY = ${JSON.stringify(BROWSER_MESSAGE_KEY)};
    var name = String(window.name || "");
    if (name !== PREFIX && name.indexOf(PREFIX + ":") !== 0) return;
    if (window.parent === window) return;
    // The empty document a frame starts with is not a page the tab went to.
    if (location.protocol === "about:") return;
    if (window.__chBrowserPage) return;
    window.__chBrowserPage = true;

    function post(message){
      message[KEY] = 1;
      try { window.parent.postMessage(message, "*"); } catch (e) {}
    }
    function absolute(url){
      try { return new URL(url, document.baseURI).href; } catch (e) { return null; }
    }
    function favicon(){
      var link = document.querySelector('link[rel~="icon"][href]');
      return link ? absolute(link.getAttribute("href")) : null;
    }
    var last = "";
    function report(){
      var state = { type: "state", url: location.href, title: document.title || "", favicon: favicon() };
      var key = state.url + "\\n" + state.title + "\\n" + state.favicon;
      if (key === last) return;
      last = key;
      post(state);
    }

    ["pushState", "replaceState"].forEach(function(method){
      var original = history[method];
      history[method] = function(){
        var result = original.apply(this, arguments);
        report();
        return result;
      };
    });
    window.addEventListener("popstate", report);
    window.addEventListener("hashchange", report);
    var pending = false;
    new MutationObserver(function(){
      if (pending) return;
      pending = true;
      setTimeout(function(){ pending = false; report(); }, 50);
    }).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["href", "rel"] });

    window.open = function(url){
      var target = absolute(url === undefined || url === null || url === "" ? "about:blank" : url);
      if (target && target !== "about:blank") post({ type: "open", url: target });
      return null;
    };
    function linkFor(event){
      var node = event.target;
      return node && node.closest ? node.closest("a[href]") : null;
    }
    function opensNewTab(link, event){
      var target = (link.getAttribute("target") || "").toLowerCase();
      if (target && target !== "_self" && target !== "_parent" && target !== "_top") return true;
      return event.ctrlKey || event.metaKey || event.button === 1;
    }
    function onClick(event){
      if (event.defaultPrevented) return;
      var link = linkFor(event);
      if (!link || !opensNewTab(link, event)) return;
      var target = absolute(link.getAttribute("href"));
      if (!target || target.indexOf("javascript:") === 0) return;
      event.preventDefault();
      post({ type: "open", url: target });
    }
    document.addEventListener("click", onClick);
    document.addEventListener("auxclick", function(event){ if (event.button === 1) onClick(event); });

    document.addEventListener("keydown", function(event){
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      var step = event.key === "=" || event.key === "+" ? 1 : event.key === "-" || event.key === "_" ? -1 : event.key === "0" ? 0 : null;
      if (step === null) return;
      event.preventDefault();
      post({ type: "zoom", step: step });
    }, true);

    window.addEventListener("message", function(event){
      if (event.source !== window.parent) return;
      var message = event.data;
      if (!message || message[KEY] !== 1) return;
      if (message.type === "reload") location.reload();
      else if (message.type === "zoom" && typeof message.level === "number") {
        document.documentElement.style.zoom = message.level === 1 ? "" : String(message.level);
      }
    });

    report();
  })();
`;

/**
 * Where a child frame's navigation must go instead: the URL itself, to the
 * system browser, when the frame is a browser page and the URL matches one of
 * its patterns; `null` to let it proceed.
 */
export function systemBrowserTarget(url: string, frameName: string): string | null {
  const patterns = browserFramePatterns(frameName);
  if (patterns === null || patterns.length === 0) return null;
  return matchesAnyBrowserPattern(url, patterns) ? url : null;
}
