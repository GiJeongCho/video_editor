import {$, app, clock} from "./util.js";
import {change, state, total} from "./model.js";
import {captureFrame} from "./playback.js";

const dialog = $("thumbnail-dialog");
let saving = false;

function render() {
  const at = state.thumbnail;
  $("thumbnail-time").textContent = at === null ? "지정된 위치 없음" : `지정한 위치 ${clock(at)}`;
  $("thumbnail-set").disabled = saving || !state.clips.length;
  for (const id of ["thumbnail-jump", "thumbnail-clear", "thumbnail-download"]) {
    $(id).disabled = at === null || saving;
  }
}

export function openThumbnail() {
  app.pause();
  $("thumbnail-status").textContent = "";
  render();
  dialog.showModal();
}

$("thumbnail-set").addEventListener("click", () => {
  const position = Math.min(state.playhead, total() - 1);
  if (position < 0) return;
  change(() => { state.thumbnail = position; });
  $("thumbnail-status").textContent = "썸네일 위치를 지정했습니다.";
  render();
});

$("thumbnail-jump").addEventListener("click", () => {
  app.seek(state.thumbnail);
  dialog.close();
});

$("thumbnail-clear").addEventListener("click", () => {
  change(() => { state.thumbnail = null; });
  $("thumbnail-status").textContent = "썸네일 지정을 해제했습니다.";
  render();
});

$("thumbnail-download").addEventListener("click", async () => {
  if (saving || state.thumbnail === null) return;
  saving = true;
  $("thumbnail-status").textContent = "지정한 프레임을 준비하는 중입니다…";
  render();
  try {
    app.seek(state.thumbnail);
    const first = state.clips.find(clip => clip.source);
    const name = (state.projectPath?.split(/[\\/]/).pop() || state.sources[first?.source]?.name || "영상")
      .replace(/\.[^.]+$/, "");
    const png = await captureFrame();
    const url = URL.createObjectURL(png), link = document.createElement("a");
    link.href = url;
    link.download = `${name}-썸네일.png`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    $("thumbnail-status").textContent = "썸네일 PNG를 저장했습니다.";
  } catch (error) {
    $("thumbnail-status").textContent = error.message;
  } finally {
    saving = false;
    render();
  }
});
