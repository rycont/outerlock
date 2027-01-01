/* Runs on the extension login page. The page asks this browser for the passkey
 * and then rewrites its own fragment with the answer; this hands that answer to
 * the background page, which turns it into a session. A fragment-only change
 * does not reload the document, so the listener matters as much as the first
 * look. */
"use strict";

(() => {
  const PREFIX = "#response=";

  const forward = () => {
    if (!location.hash.startsWith(PREFIX)) return;
    const answer = location.hash.slice(PREFIX.length);
    if (answer === "") return;
    browser.runtime.sendMessage({ type: "outerlock-login-answer", answer }).then((result) => {
      const status = document.querySelector("#status");
      if (!status) return;
      status.textContent = result?.ok
        ? "로그인했습니다. 이 창은 닫아도 됩니다."
        : "로그인하지 못했습니다. 앱에서 다시 시도해 주세요.";
    }).catch(() => { /* the background page decides what a failed hand-off means */ });
  };

  forward();
  window.addEventListener("hashchange", forward);
})();
