// Intro video.
// The first time someone opens the game: 2 seconds of black with "Audio warning (music)", then
// media/intro.mp4 plays over the game (with sound). After that it only plays again from the
// "Replay intro" button in the top left of the main menu.
// Browsers won't play sound before the player has clicked something on the page, so if the video
// is blocked it waits for a click. Skip with the button in the corner or Esc.
// Open the game with ?intro to force it to play.
"use strict";
{
    const SEEN_KEY = "tagIntroSeen";
    const WARNING_SECONDS = 2;
    const VIDEO = "media/intro.mp4";

    const css = `
#tagIntro{position:fixed;inset:0;z-index:100000;background:#000;display:flex;align-items:center;
  justify-content:center;font:600 28px system-ui,sans-serif;color:#fff;user-select:none}
#tagIntro video{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000}
#tagIntro .msg{position:relative;text-align:center;line-height:1.5}
#tagIntro .msg small{display:block;font-size:17px;font-weight:500;color:#aaa}
#tagIntro .skip{position:absolute;right:18px;bottom:18px;padding:7px 16px;border:1px solid #fff6;
  border-radius:6px;background:#0008;color:#fff;font:500 15px system-ui,sans-serif;cursor:pointer;z-index:1}
#tagIntro .skip:hover{background:#fff2}
#tagReplayIntro{position:fixed;left:10px;top:10px;z-index:99998;padding:6px 12px;border:none;
  border-radius:6px;background:#000a;color:#fff;font:600 14px system-ui,sans-serif;cursor:pointer;display:none}
#tagReplayIntro:hover{background:#000d}`;

    let overlay = null;
    let replayBtn = null;

    function seen() {
        try { return localStorage.getItem(SEEN_KEY) === "1"; } catch { return false; }
    }
    function markSeen() {
        try { localStorage.setItem(SEEN_KEY, "1"); } catch { /* private mode: it just plays again */ }
    }

    // the game's own sound (menu music etc.) is muted while the intro plays
    function gameAudio() {
        const ri = self.c3_runtimeInterface;
        return ri && (ri._domHandlers || []).find(h => h._destinationNode && "_masterVolume" in h);
    }
    let muteTimer = 0;
    function muteGame(on) {
        clearInterval(muteTimer);
        const apply = () => {
            const a = gameAudio();
            if (a) a._destinationNode.gain.value = on ? 0 : a._masterVolume;
        };
        apply();
        if (on) muteTimer = setInterval(apply, 100);  // the game's audio may not be set up yet
    }

    // keys go to the intro, not the game underneath (Esc skips)
    function onKey(e) {
        if (!overlay) return;
        e.stopImmediatePropagation();
        e.preventDefault();
        if (e.type === "keydown" && e.key === "Escape") close();
    }

    function close() {
        if (!overlay) return;
        const v = overlay.querySelector("video");
        if (v) { v.pause(); v.removeAttribute("src"); v.load(); }
        overlay.remove();
        overlay = null;
        removeEventListener("keydown", onKey, true);
        removeEventListener("keyup", onKey, true);
        muteGame(false);
        updateReplay();
    }

    function play() {
        if (overlay) return;
        overlay = document.createElement("div");
        overlay.id = "tagIntro";
        overlay.innerHTML = `<div class="msg">Audio warning (music)</div>`;
        const skip = document.createElement("button");
        skip.className = "skip";
        skip.textContent = "Skip intro";
        skip.onclick = e => { e.stopPropagation(); close(); };
        overlay.appendChild(skip);
        for (const type of ["pointerdown", "pointerup", "pointermove", "mousedown", "mouseup", "touchstart", "touchend", "wheel"])
            overlay.addEventListener(type, e => e.stopPropagation());  // not for the game's menu underneath
        document.body.appendChild(overlay);
        addEventListener("keydown", onKey, true);
        addEventListener("keyup", onKey, true);
        muteGame(true);
        updateReplay();

        const video = document.createElement("video");
        video.src = VIDEO;
        video.preload = "auto";
        video.playsInline = true;
        video.addEventListener("ended", close);
        video.addEventListener("error", close);  // couldn't load it: just let them play

        const me = overlay;
        setTimeout(() => {
            if (overlay !== me) return;  // skipped during the warning
            const msg = overlay.querySelector(".msg");
            const start = () => {
                if (overlay !== me) return;
                overlay.insertBefore(video, msg);
                msg.remove();
                markSeen();
            };
            video.play().then(start, () => {
                // the browser wants a click before it plays sound
                msg.innerHTML = "Audio warning (music)<small>click anywhere to play the intro</small>";
                overlay.style.cursor = "pointer";
                overlay.addEventListener("click", () => {
                    overlay.style.cursor = "";
                    video.play().then(start, close);
                }, { once: true });
            });
        }, WARNING_SECONDS * 1000);
    }

    // "Replay intro" button: only on the main menu
    function updateReplay() {
        if (!replayBtn) return;
        const ri = self.c3_runtimeInterface;
        const runtime = ri && ri._localRuntime;
        const layout = runtime && runtime.GetMainRunningLayout && runtime.GetMainRunningLayout();
        replayBtn.style.display = !overlay && layout && layout.GetName() === "menu" ? "block" : "none";
    }

    function setup() {
        const style = document.createElement("style");
        style.textContent = css;
        document.head.appendChild(style);
        replayBtn = document.createElement("button");
        replayBtn.id = "tagReplayIntro";
        replayBtn.textContent = "▶ Replay intro";
        replayBtn.onclick = e => { e.stopPropagation(); replayBtn.blur(); play(); };
        // don't let clicks on it reach the game's menu buttons underneath
        for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend"])
            replayBtn.addEventListener(type, e => e.stopPropagation());
        document.body.appendChild(replayBtn);
        setInterval(updateReplay, 250);
        if (!seen() || new URLSearchParams(location.search).has("intro")) play();
    }

    if (document.body) setup(); else addEventListener("DOMContentLoaded", setup);
}
